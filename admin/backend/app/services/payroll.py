"""Расчёт зарплаты инструкторов по системе визитов.

Правила (согласованы с Витязем):
* отсчёт начинается 1 декабря 2026 в 07:00 по времени Павлодара;
* всё, что было раньше, не учитывается;
* серия — это подряд идущие завершённые занятия с одним инструктором;
* состоявшееся занятие с другим инструктором начинает новую серию, поэтому
  возврат к прежнему инструктору снова считается первым визитом;
* отмена, неявка и перенос занятия серию не прерывают;
* 1-й визит — 1500 ₸, 2-й — 2000 ₸, 3-й — 2500 ₸, 4-й и далее — 3000 ₸;
* выплата фиксирует все неоплаченные занятия и обнуляет баланс, но не серию.
"""

from __future__ import annotations

from datetime import date, datetime, time
from typing import Optional
from zoneinfo import ZoneInfo

from sqlalchemy import and_, case, distinct, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.models import (
    Booking,
    Client,
    Instructor,
    InstructorPayout,
    InstructorPayoutItem,
)

KZ_TZ = ZoneInfo("Asia/Almaty")


def now_kz() -> datetime:
    return datetime.now(KZ_TZ).replace(tzinfo=None)

# Единственная точка, где задано начало новой системы.
PAYROLL_START_DATE = date(2026, 12, 1)
PAYROLL_START_TIME = time(7, 0)


class PayrollError(Exception):
    status_code = 400


class PayrollStageError(PayrollError):
    """Кнопка нажата не в той фазе цикла выплат."""

    status_code = 409

    def __init__(self, expected_stage: str):
        self.expected_stage = expected_stage
        label = "1/2 ЗП" if expected_stage == "first_half" else "Остаток ЗП"
        super().__init__(f"Сейчас доступна кнопка «{label}»")


class PayrollEmptyError(PayrollError):
    def __init__(self):
        super().__init__("Нет неоплаченных занятий")


def stage_label(stage: str) -> str:
    return "1/2 ЗП" if stage == "first_half" else "Остаток ЗП"


def _cutoff_condition():
    """Завершённые занятия начиная с 01.12.2026 07:00 по Павлодару."""
    return or_(
        Booking.booking_date > PAYROLL_START_DATE,
        and_(
            Booking.booking_date == PAYROLL_START_DATE,
            Booking.start_time >= PAYROLL_START_TIME,
        ),
    )


def _ranked_bookings():
    """Каждое занятие с номером визита внутри непрерывной серии.

    Серия — это подряд идущие завершённые занятия с одним инструктором.
    Состоявшееся занятие с другим инструктором начинает новую серию, поэтому
    возврат к прежнему инструктору снова считается первым визитом.
    Отмена, неявка или перенос занятия в выборку не попадают и серию не рвут:
    учитываются только реально состоявшиеся занятия.
    """
    base = (
        select(
            Booking.id.label("booking_id"),
            Booking.client_id.label("client_id"),
            Booking.instructor_id.label("instructor_id"),
            Booking.booking_date.label("booking_date"),
            Booking.start_time.label("start_time"),
            Booking.price.label("price"),
            Booking.certificate_id.label("certificate_id"),
            Booking.package_id.label("package_id"),
        )
        .where(
            Booking.status == "completed",
            Booking.service_type == "training",
            Booking.instructor_id.isnot(None),
            _cutoff_condition(),
        )
        .subquery()
    )
    order_by = [base.c.booking_date, base.c.start_time, base.c.booking_id]

    # Отдельный уровень: PostgreSQL не разрешает вкладывать оконные функции
    # друг в друга, поэтому lag() считается здесь, а sum() — ниже.
    with_previous = select(
        *base.c,
        func.lag(base.c.instructor_id).over(
            partition_by=base.c.client_id,
            order_by=order_by,
        ).label("previous_instructor"),
    ).subquery()
    previous_order = [
        with_previous.c.booking_date,
        with_previous.c.start_time,
        with_previous.c.booking_id,
    ]

    # 1 — начало новой серии, 0 — продолжение той же серии.
    new_run = case(
        (with_previous.c.instructor_id == with_previous.c.previous_instructor, 0),
        else_=1,
    )

    # Накопительная сумма даёт одинаковый run_id всем занятиям одной серии.
    runs = select(
        *with_previous.c,
        func.sum(new_run).over(
            partition_by=with_previous.c.client_id,
            order_by=previous_order,
        ).label("run_id"),
    ).subquery()

    return select(
        *runs.c,
        func.row_number().over(
            partition_by=[runs.c.client_id, runs.c.run_id],
            order_by=[runs.c.booking_date, runs.c.start_time, runs.c.booking_id],
        ).label("visit_no"),
    ).subquery()


def _rate_expr(ranked):
    return case(
        (ranked.c.visit_no == 1, 1500),
        (ranked.c.visit_no == 2, 2000),
        (ranked.c.visit_no == 3, 2500),
        else_=3000,
    )


def _covered_expr(ranked):
    """Занятие оплачено сертификатом или пакетом, а не деньгами сейчас."""
    return or_(
        ranked.c.certificate_id.isnot(None),
        ranked.c.package_id.isnot(None),
    )


def _count_if(condition):
    return func.coalesce(func.sum(case((condition, 1), else_=0)), 0)


def _money_if(condition, value):
    return func.coalesce(func.sum(case((condition, value), else_=0)), 0)


async def _latest_stages(db: AsyncSession) -> dict[int, str]:
    rows = (await db.execute(
        select(
            InstructorPayout.instructor_id,
            InstructorPayout.stage,
        ).order_by(
            InstructorPayout.instructor_id,
            InstructorPayout.created_at.desc(),
            InstructorPayout.id.desc(),
        )
    )).all()
    latest: dict[int, str] = {}
    for instructor_id, stage in rows:
        latest.setdefault(int(instructor_id), stage)
    return latest


def _expected_stage(last_stage: Optional[str]) -> str:
    return "remainder" if last_stage == "first_half" else "first_half"


async def overview(db: AsyncSession, start: date, end: date) -> dict:
    """Аналитика за период + текущие балансы к выплате."""
    ranked = _ranked_bookings()
    rate = _rate_expr(ranked)
    covered = _covered_expr(ranked)
    in_period = and_(
        ranked.c.booking_date >= start,
        ranked.c.booking_date <= end,
    )

    rows = (await db.execute(
        select(
            Instructor.id.label("instructor_id"),
            Instructor.name.label("name"),
            func.count(ranked.c.booking_id).label("lessons"),
            _count_if(ranked.c.visit_no == 1).label("first"),
            _count_if(ranked.c.visit_no == 2).label("second"),
            _count_if(ranked.c.visit_no == 3).label("third"),
            _count_if(ranked.c.visit_no >= 4).label("fourth_plus"),
            func.coalesce(func.sum(rate), 0).label("payout"),
            func.coalesce(func.sum(ranked.c.price), 0).label("revenue"),
            _count_if(covered).label("covered_lessons"),
            _money_if(covered, ranked.c.price).label("covered_value"),
            _money_if(covered, rate).label("covered_payout"),
            func.count(distinct(ranked.c.client_id)).label("clients"),
            _count_if(ranked.c.visit_no >= 2).label("repeat_lessons"),
        )
        .join(Instructor, Instructor.id == ranked.c.instructor_id)
        .where(in_period)
        .group_by(Instructor.id, Instructor.name)
        .order_by(func.count(ranked.c.booking_id).desc(), Instructor.name)
    )).all()

    # Неоплаченные занятия — за всё время с начала системы, без привязки
    # к выбранному периоду. Это и есть сумма «на руки».
    unpaid_rows = (await db.execute(
        select(
            ranked.c.instructor_id.label("instructor_id"),
            func.count(ranked.c.booking_id).label("lessons"),
            func.coalesce(func.sum(rate), 0).label("amount"),
            _count_if(ranked.c.visit_no == 1).label("first"),
            _count_if(ranked.c.visit_no == 2).label("second"),
            _count_if(ranked.c.visit_no == 3).label("third"),
            _count_if(ranked.c.visit_no >= 4).label("fourth_plus"),
            _count_if(covered).label("covered_lessons"),
            _money_if(covered, rate).label("covered_payout"),
        )
        .outerjoin(
            InstructorPayoutItem,
            InstructorPayoutItem.booking_id == ranked.c.booking_id,
        )
        .where(InstructorPayoutItem.id.is_(None))
        .group_by(ranked.c.instructor_id)
    )).all()
    unpaid = {int(r.instructor_id): r for r in unpaid_rows}
    latest = await _latest_stages(db)

    instructors = []
    for row in rows:
        unpaid_row = unpaid.get(int(row.instructor_id))
        last_stage = latest.get(int(row.instructor_id))
        next_stage = _expected_stage(last_stage)
        lessons = int(row.lessons or 0)
        first = int(row.first or 0)
        instructors.append({
            "instructor_id": int(row.instructor_id),
            "name": row.name or "Без имени",
            "lessons": lessons,
            "first": first,
            "second": int(row.second or 0),
            "third": int(row.third or 0),
            "fourth_plus": int(row.fourth_plus or 0),
            "covered_lessons": int(row.covered_lessons or 0),
            "covered_value": int(row.covered_value or 0),
            "covered_payout": int(row.covered_payout or 0),
            "payout": int(row.payout or 0),
            "revenue": int(row.revenue or 0),
            "margin": int(row.revenue or 0) - int(row.payout or 0),
            "clients": int(row.clients or 0),
            "repeat_lessons": int(row.repeat_lessons or 0),
            "repeat_share": round((lessons - first) * 100 / lessons, 1) if lessons else 0,
            "unpaid_lessons": int(unpaid_row.lessons or 0) if unpaid_row else 0,
            "unpaid_amount": int(unpaid_row.amount or 0) if unpaid_row else 0,
            "unpaid_first": int(unpaid_row.first or 0) if unpaid_row else 0,
            "unpaid_second": int(unpaid_row.second or 0) if unpaid_row else 0,
            "unpaid_third": int(unpaid_row.third or 0) if unpaid_row else 0,
            "unpaid_fourth_plus": int(unpaid_row.fourth_plus or 0) if unpaid_row else 0,
            "unpaid_covered": int(unpaid_row.covered_lessons or 0) if unpaid_row else 0,
            "unpaid_covered_payout": int(unpaid_row.covered_payout or 0) if unpaid_row else 0,
            "last_stage": last_stage,
            "next_stage": next_stage,
        })

    # Инструкторы без занятий в выбранном периоде, но с неоплаченным
    # остатком, тоже должны быть видны в блоке выплат.
    known = {row["instructor_id"] for row in instructors}
    missing = [iid for iid in unpaid if iid not in known]
    if missing:
        extra = (await db.execute(
            select(Instructor.id, Instructor.name).where(Instructor.id.in_(missing))
        )).all()
        for instructor_id, name in extra:
            unpaid_row = unpaid[int(instructor_id)]
            last_stage = latest.get(int(instructor_id))
            instructors.append({
                "instructor_id": int(instructor_id),
                "name": name or "Без имени",
                "lessons": 0, "first": 0, "second": 0, "third": 0,
                "fourth_plus": 0, "covered_lessons": 0, "covered_value": 0, "covered_payout": 0,
                "payout": 0, "revenue": 0, "margin": 0, "clients": 0,
                "repeat_lessons": 0, "repeat_share": 0,
                "unpaid_lessons": int(unpaid_row.lessons or 0),
                "unpaid_amount": int(unpaid_row.amount or 0),
                "unpaid_first": int(unpaid_row.first or 0),
                "unpaid_second": int(unpaid_row.second or 0),
                "unpaid_third": int(unpaid_row.third or 0),
                "unpaid_fourth_plus": int(unpaid_row.fourth_plus or 0),
                "unpaid_covered": int(unpaid_row.covered_lessons or 0),
                "unpaid_covered_payout": int(unpaid_row.covered_payout or 0),
                "last_stage": last_stage,
                "next_stage": _expected_stage(last_stage),
            })

    # Дни: для ежедневной сверки кассы.
    day_rows = (await db.execute(
        select(
            ranked.c.booking_date.label("day"),
            func.count(ranked.c.booking_id).label("lessons"),
            func.coalesce(func.sum(rate), 0).label("payout"),
            func.coalesce(func.sum(ranked.c.price), 0).label("revenue"),
            _count_if(covered).label("covered_lessons"),
            _money_if(covered, ranked.c.price).label("covered_value"),
        )
        .where(in_period)
        .group_by(ranked.c.booking_date)
        .order_by(ranked.c.booking_date)
    )).all()

    clients = (await db.execute(
        select(
            func.count(distinct(ranked.c.client_id)),
            func.count(distinct(
                case((ranked.c.visit_no >= 2, ranked.c.client_id))
            )),
        ).where(in_period)
    )).one()

    multi = (await db.execute(
        select(func.count()).select_from(
            select(ranked.c.client_id)
            .where(in_period)
            .group_by(ranked.c.client_id)
            .having(func.count(distinct(ranked.c.instructor_id)) > 1)
            .subquery()
        )
    )).scalar() or 0

    total_paid = (await db.execute(
        select(func.coalesce(func.sum(InstructorPayout.amount), 0))
    )).scalar() or 0

    total_lessons = sum(row["lessons"] for row in instructors)
    total_payout = sum(row["payout"] for row in instructors)
    total_revenue = sum(row["revenue"] for row in instructors)
    total_first = sum(row["first"] for row in instructors)
    total_covered = sum(row["covered_lessons"] for row in instructors)
    total_unpaid_lessons = sum(row["unpaid_lessons"] for row in instructors)
    total_unpaid = sum(row["unpaid_amount"] for row in instructors)

    return {
        "start": start.isoformat(),
        "end": end.isoformat(),
        "payroll_start": f"{PAYROLL_START_DATE.isoformat()}T{PAYROLL_START_TIME.strftime('%H:%M')}",
        "generated_at": now_kz().isoformat(timespec="seconds"),
        "totals": {
            "lessons": total_lessons,
            "payout": total_payout,
            "revenue": total_revenue,
            "margin": total_revenue - total_payout,
            "avg_rate": round(total_payout / total_lessons) if total_lessons else 0,
            "first": total_first,
            "second": sum(row["second"] for row in instructors),
            "third": sum(row["third"] for row in instructors),
            "fourth_plus": sum(row["fourth_plus"] for row in instructors),
            "covered_lessons": total_covered,
            "covered_value": sum(row["covered_value"] for row in instructors),
            "covered_payout": sum(row["covered_payout"] for row in instructors),
            "clients": int(clients[0] or 0),
            "repeat_clients": int(clients[1] or 0),
            "repeat_share": round((total_lessons - total_first) * 100 / total_lessons, 1) if total_lessons else 0,
            "multi_instructor_clients": int(multi),
            "unpaid_lessons": total_unpaid_lessons,
            "unpaid_amount": total_unpaid,
            "unpaid_covered": sum(row["unpaid_covered"] for row in instructors),
            "unpaid_covered_payout": sum(row["unpaid_covered_payout"] for row in instructors),
            "paid_total": int(total_paid),
        },
        "instructors": instructors,
        "days": [
            {
                "date": row.day.isoformat(),
                "lessons": int(row.lessons or 0),
                "payout": int(row.payout or 0),
                "revenue": int(row.revenue or 0),
                "margin": int(row.revenue or 0) - int(row.payout or 0),
                "covered_lessons": int(row.covered_lessons or 0),
                "covered_value": int(row.covered_value or 0),
            }
            for row in day_rows
        ],
        "history": await history(db, limit=40),
    }


async def instructor_details(db: AsyncSession, instructor_id: int) -> dict:
    """Неоплаченные занятия инструктора: клиент, номер визита, ставка."""
    ranked = _ranked_bookings()
    rate = _rate_expr(ranked)
    covered = _covered_expr(ranked)
    rows = (await db.execute(
        select(
            ranked.c.booking_id,
            ranked.c.booking_date,
            ranked.c.start_time,
            ranked.c.visit_no,
            rate.label("rate"),
            ranked.c.price,
            Client.name.label("client_name"),
            Client.phone.label("client_phone"),
            covered.label("covered"),
        )
        .join(Client, Client.id == ranked.c.client_id)
        .outerjoin(
            InstructorPayoutItem,
            InstructorPayoutItem.booking_id == ranked.c.booking_id,
        )
        .where(
            ranked.c.instructor_id == instructor_id,
            InstructorPayoutItem.id.is_(None),
        )
        .order_by(ranked.c.booking_date, ranked.c.start_time, ranked.c.booking_id)
    )).all()

    items = [
        {
            "booking_id": int(row.booking_id),
            "date": row.booking_date.isoformat(),
            "time": row.start_time.strftime("%H:%M"),
            "visit_no": int(row.visit_no),
            "rate": int(row.rate),
            "price": int(row.price or 0),
            "client_name": row.client_name or "Без имени",
            "client_phone": row.client_phone or "",
            "covered": bool(row.covered),
        }
        for row in rows
    ]
    return {
        "instructor_id": instructor_id,
        "lessons": len(items),
        "amount": sum(item["rate"] for item in items),
        "items": items,
    }


async def pay(
    db: AsyncSession,
    instructor_id: int,
    stage: str,
    admin_username: str,
) -> dict:
    """Зафиксировать выплату всего неоплаченного остатка инструктору.

    Блокировка строки инструктора не даёт двум администраторам одновременно
    выдать одну и ту же сумму.
    """
    instructor = (await db.execute(
        select(Instructor).where(Instructor.id == instructor_id).with_for_update()
    )).scalar_one_or_none()
    if not instructor:
        raise PayrollError("Инструктор не найден")

    last = (await db.execute(
        select(InstructorPayout)
        .where(InstructorPayout.instructor_id == instructor_id)
        .order_by(InstructorPayout.created_at.desc(), InstructorPayout.id.desc())
        .limit(1)
    )).scalar_one_or_none()
    expected = _expected_stage(last.stage if last else None)
    if stage != expected:
        raise PayrollStageError(expected)

    ranked = _ranked_bookings()
    rate = _rate_expr(ranked)
    rows = (await db.execute(
        select(
            ranked.c.booking_id,
            ranked.c.booking_date,
            rate.label("rate"),
        )
        .outerjoin(
            InstructorPayoutItem,
            InstructorPayoutItem.booking_id == ranked.c.booking_id,
        )
        .where(
            ranked.c.instructor_id == instructor_id,
            InstructorPayoutItem.id.is_(None),
        )
        .order_by(ranked.c.booking_date, ranked.c.start_time, ranked.c.booking_id)
    )).all()
    if not rows:
        raise PayrollEmptyError()

    amount = sum(int(row.rate) for row in rows)
    dates = [row.booking_date for row in rows]
    payout = InstructorPayout(
        instructor_id=instructor_id,
        instructor_name=instructor.name,
        amount=amount,
        stage=stage,
        lessons_count=len(rows),
        period_start=min(dates),
        period_end=max(dates),
        created_by=admin_username,
    )
    db.add(payout)
    await db.flush()
    for row in rows:
        db.add(InstructorPayoutItem(
            payout_id=payout.id,
            booking_id=int(row.booking_id),
            rate=int(row.rate),
        ))
    await db.commit()

    return {
        "ok": True,
        "payout_id": payout.id,
        "amount": amount,
        "lessons": len(rows),
        "stage": stage,
        "stage_label": stage_label(stage),
        "next_stage": _expected_stage(stage),
        "paid_at": now_kz().isoformat(timespec="seconds"),
    }


async def history(db: AsyncSession, limit: int = 40) -> list[dict]:
    limit = max(1, min(int(limit or 40), 200))
    rows = (await db.execute(
        select(InstructorPayout)
        .order_by(InstructorPayout.created_at.desc(), InstructorPayout.id.desc())
        .limit(limit)
    )).scalars().all()
    return [
        {
            "id": row.id,
            "instructor_id": row.instructor_id,
            "instructor_name": row.instructor_name or "—",
            "amount": int(row.amount or 0),
            "stage": row.stage,
            "stage_label": stage_label(row.stage),
            "lessons_count": int(row.lessons_count or 0),
            "period_start": row.period_start.isoformat() if row.period_start else None,
            "period_end": row.period_end.isoformat() if row.period_end else None,
            "created_at": row.created_at.isoformat(timespec="seconds") if row.created_at else None,
            "created_by": row.created_by or "—",
        }
        for row in rows
    ]
