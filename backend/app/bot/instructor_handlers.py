"""
Бот инструкторов — только handlers/router.
Запускается из backend/app/main.py через lifespan.
"""
import logging
import os
from datetime import date, datetime, timedelta
from typing import Optional

from aiogram import Bot, F, Router, types
from aiogram.filters import CommandStart
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup, KeyboardButton, ReplyKeyboardMarkup
from sqlalchemy import and_, select, func
from sqlalchemy.orm import selectinload

from app.config import settings
from app.database import async_session
from app.models.models import (
    AuditLog, Booking, BookingStatus, Client, ClientPackage, Instructor,
    ServiceType, SupportMessage, now_kz,
)
from app.services.phone_utils import normalize_phone
from app.services.referral_wallet import add_tickets
from app.progress_common import lesson_token, SITE

logger = logging.getLogger(__name__)

router = Router()
# The client bot is injected at startup.  The instructor bot cannot send a
# message on behalf of the client bot, so referral notifications use this one.
client_bot: Optional[Bot] = None
# The scheduler uses the instructor bot for the one-time late-arrival check.
instructor_bot: Optional[Bot] = None

_ARRIVAL_CHECK_ACTION = "system_arrival_check_sent"
_EARLY_ARRIVAL_WINDOW = timedelta(minutes=20)
_EARLY_COMPLETION_WINDOW = timedelta(minutes=20)

# Тестовый инструкторский бот: новый интерфейс и доступ только одному инструктору.
_UI2 = os.getenv("INSTRUCTOR_UI_V2", "").lower() in {"1", "true", "yes"}
_TEST_MODE = os.getenv("INSTRUCTOR_TEST_MODE", "").lower() in {"1", "true", "yes"}
_TEST_INSTRUCTOR_ID = int(os.getenv("INSTRUCTOR_TEST_INSTRUCTOR_ID", "0") or 0)
_TEST_PHONE = os.getenv("INSTRUCTOR_TEST_PHONE", "")
_TEST_ALLOWED_TG: set[str] = set()

INSTRUCTOR_KEYBOARD = ReplyKeyboardMarkup(
    keyboard=[
        [
            KeyboardButton(text="📅 Сегодня"),
            KeyboardButton(text="📆 Завтра"),
            KeyboardButton(text="🗓️ Вся неделя"),
        ],
        [KeyboardButton(text="На площадке"), KeyboardButton(text="Ушел с площадки")],
    ],
    resize_keyboard=True,
)

SHARE_PHONE_KEYBOARD = ReplyKeyboardMarkup(
    keyboard=[[KeyboardButton(text="📱 Поделиться номером телефона", request_contact=True)]],
    resize_keyboard=True,
    one_time_keyboard=True,
)


async def _log_instructor_action(instructor: Instructor, action: str, details: str) -> None:
    """Persist instructor-bot actions in the same audit feed as admin actions."""
    async with async_session() as db:
        db.add(AuditLog(
            admin_username=f"Инструктор: {instructor.name}",
            action=action,
            details=details,
            created_at=now_kz(),
        ))
        await db.commit()


def _phone_tail(value: str) -> str:
    return "".join(filter(str.isdigit, value or ""))[-10:]


async def _get_instructor_by_id(instructor_id: int) -> Optional[Instructor]:
    async with async_session() as db:
        return await db.get(Instructor, instructor_id)


async def _get_instructor_for_user(user) -> Optional[Instructor]:
    if not user or not user.id:
        return None
    if _TEST_MODE:
        if str(user.id) in _TEST_ALLOWED_TG:
            return await _get_instructor_by_id(_TEST_INSTRUCTOR_ID)
        # Уже привязанный к этому инструктору Telegram пускаем без повторного
        # подтверждения номера.
        async with async_session() as db:
            bound = (await db.execute(
                select(Instructor).where(Instructor.telegram_id == str(user.id))
            )).scalar_one_or_none()
        if bound and bound.id == _TEST_INSTRUCTOR_ID:
            _TEST_ALLOWED_TG.add(str(user.id))
            return bound
        return None
    async with async_session() as db:
        result = await db.execute(
            select(Instructor).where(Instructor.telegram_id == str(user.id))
        )
        return result.scalar_one_or_none()


async def _get_instructor(message) -> Optional[Instructor]:
    """Инструктор, уже подтвердивший вход в этом боте."""
    return await _get_instructor_for_user(message.from_user)


async def _get_instructor_by_phone(phone: str) -> Optional[Instructor]:
    normalized = ''.join(filter(str.isdigit, phone))
    async with async_session() as db:
        result = await db.execute(select(Instructor).where(Instructor.phone.isnot(None)))
        instructors = result.scalars().all()
        for inst in instructors:
            if inst.phone:
                inst_phone = ''.join(filter(str.isdigit, inst.phone))
                if inst_phone[-10:] == normalized[-10:]:
                    return inst
    return None


async def _get_bookings(instructor_id: int, date_from: date, date_to: date):
    async with async_session() as db:
        result = await db.execute(
            select(Booking).options(
                selectinload(Booking.client),
                selectinload(Booking.instructor),
                selectinload(Booking.certificate),
            ).where(
                and_(
                    Booking.instructor_id == instructor_id,
                    Booking.booking_date >= date_from,
                    Booking.booking_date <= date_to,
                    Booking.status.in_([
                        "confirmed",
                        "planned",
                        "in_progress",
                    ]),
                )
            ).order_by(Booking.booking_date, Booking.start_time)
        )
        # The scheduler below handles missed instructor marks.  Do not turn a
        # real booking into a no-show merely because its card was not pressed.
        return list(result.scalars().all())


def _scheduled_start(booking: Booking) -> datetime:
    """Return the exact start stored for this booking."""
    return datetime.combine(booking.booking_date, booking.start_time)


def _scheduled_end(booking: Booking) -> datetime:
    """Return the exact end stored for this booking, not button-press time."""
    return datetime.combine(booking.booking_date, booking.end_time)


def _booking_slot(booking: Booking) -> str:
    return f"{booking.booking_date.strftime('%d.%m.%Y')} {booking.start_time.strftime('%H:%M')}–{_scheduled_end(booking).strftime('%H:%M')}"


def _attendance_keyboard(booking_id: int) -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(inline_keyboard=[[
        InlineKeyboardButton(text="✅ Пришёл", callback_data=f"inst_arrived:{booking_id}"),
        InlineKeyboardButton(text="❌ Не пришёл", callback_data=f"inst_no_show:{booking_id}"),
    ]])


def _attendance_confirmation_keyboard(booking_id: int, arrived: bool) -> InlineKeyboardMarkup:
    action = "пришёл" if arrived else "не пришёл"
    callback_data = f"inst_arrived_yes:{booking_id}" if arrived else f"inst_no_show_yes:{booking_id}"
    return InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text=f"Да, клиент {action}", callback_data=callback_data)],
        [InlineKeyboardButton(text="Нет, отмена", callback_data=f"inst_attendance_cancel:{booking_id}")],
    ])


async def _apply_referral_bonus(db, booking: Booking) -> Optional[Client]:
    """Apply the first-paid-lesson referral bonus once and return the referrer."""
    client = booking.client
    if not client or not client.referred_by_client_id or booking.referral_discount_amount <= 0:
        return None

    from app.models.models import ReferralRecord
    from sqlalchemy import func

    paid_bookings_count = (await db.execute(
        select(func.count())
        .select_from(Booking)
        .where(
            Booking.client_id == client.id,
            Booking.payment_status == "paid",
            Booking.status == "completed",
            Booking.id != booking.id,
        )
    )).scalar() or 0
    if paid_bookings_count:
        return None

    referrer = await db.get(Client, client.referred_by_client_id)
    if not referrer:
        return None

    # Другу начисляется один талон за первое оплаченное занятие приглашённого.
    await add_tickets(db, referrer.id, 1)
    ref_rec = (await db.execute(
        select(ReferralRecord).where(
            ReferralRecord.referrer_client_id == referrer.id,
            ReferralRecord.referred_client_id == client.id,
        )
    )).scalar_one_or_none()
    if ref_rec:
        ref_rec.discount_applied = True
    logger.info("Referral bonus applied: referrer_id=%s, referred_id=%s", referrer.id, client.id)
    return referrer


async def _complete_booking(db, booking: Booking) -> tuple[bool, Optional[Client]]:
    """Complete a booking without ever adding a second payment.

    A Booking has one payment total, so this routine deliberately does nothing
    when an automatic completion was already stored before an instructor taps
    the old Telegram button.
    """
    if booking.status == "completed" and booking.payment_status == "paid":
        return False, None

    booking.status = "completed"
    if booking.completed_at is None:
        booking.completed_at = now_kz()
    booking.archived_at = None
    booking.payment_status = "paid"
    booking.paid_amount = booking.price
    if booking.paid_at is None:
        booking.paid_at = now_kz()
    referrer = await _apply_referral_bonus(db, booking)
    return True, referrer


async def run_automatic_lesson_transitions() -> None:
    """Ask the instructor about late clients without inferring payment."""
    now = now_kz()
    async with async_session() as db:
        result = await db.execute(
            select(Booking)
            .options(selectinload(Booking.client))
            .where(
                Booking.booking_date <= now.date(),
                Booking.status.in_(["planned", "confirmed"]),
            )
            .with_for_update(skip_locked=True)
        )
        changed = False
        for booking in result.scalars().all():
            starts_at = _scheduled_start(booking)
            arrival_check_due = starts_at + timedelta(minutes=20)
            client_name = booking.client.name if booking.client else "Клиент"

            if (
                now >= arrival_check_due
                and booking.status in ("planned", "confirmed")
                and instructor_bot
                and booking.instructor_id
                # Вопрос инструктору — тоже рассылка, поэтому под тем же флагом.
                and settings.BOT_NOTIFICATIONS_ENABLED
            ):
                instructor = await db.get(Instructor, booking.instructor_id)
                prompt_sent = (await db.execute(
                    select(AuditLog.id).where(
                        AuditLog.action == _ARRIVAL_CHECK_ACTION,
                        # Include the comma after the id so booking #12 does
                        # not accidentally match the audit row for #123.
                        AuditLog.details.like(f"%запись #{booking.id},%"),
                    ).limit(1)
                )).scalar_one_or_none()
                if instructor and instructor.telegram_id and prompt_sent is None:
                    if _UI2:
                        prompt_text = (
                            f"⏰ Клиент {client_name} не отметил приход через 20 минут после начала.\n\n"
                            f"Запись: {_booking_slot(booking)}\n"
                            f"📍 {booking.location}\n\n"
                            "Откройте карточку и отметьте статус."
                        )
                        prompt_kb = InlineKeyboardMarkup(inline_keyboard=[[
                            InlineKeyboardButton(
                                text="📋 Открыть карточку",
                                callback_data=f"i2_card:{booking.id}",
                            )
                        ]])
                    else:
                        prompt_text = (
                            f"⏰ Клиент {client_name} не отметил приход через 20 минут после начала.\n\n"
                            f"Запись: {_booking_slot(booking)}\n"
                            f"📍 {booking.location}\n\n"
                            "Клиент пришёл?"
                        )
                        prompt_kb = _attendance_keyboard(booking.id)
                    try:
                        await instructor_bot.send_message(
                            int(instructor.telegram_id),
                            prompt_text,
                            reply_markup=prompt_kb,
                        )
                    except Exception as exc:
                        logger.warning("Could not send arrival check for booking %s: %s", booking.id, exc)
                    else:
                        db.add(AuditLog(
                            admin_username="Система",
                            action=_ARRIVAL_CHECK_ACTION,
                            details=f"Отправлен вопрос о приходе клиента {client_name}, запись #{booking.id}, слот {_booking_slot(booking)}",
                            created_at=now,
                        ))
                        changed = True

        if changed:
            await db.commit()


async def purge_expired_booking_history() -> None:
    """Keep a rolling 60-day booking history while preserving every client.

    Only a past booking is removed. Client rows and their profiles, packages,
    certificates and support history are intentionally untouched.
    """
    now = now_kz()
    cutoff = now - timedelta(days=60)
    async with async_session() as db:
        result = await db.execute(
            select(Booking).where(
                Booking.created_at < cutoff,
                Booking.booking_date < now.date(),
            )
        )
        expired = result.scalars().all()
        if not expired:
            return
        deleted_count = len(expired)
        for booking in expired:
            await db.delete(booking)
        db.add(AuditLog(
            admin_username="Система",
            action="system_booking_history_purged",
            details=f"Удалено записей старше 60 дней: {deleted_count}. Карточки клиентов сохранены.",
            created_at=now,
        ))
        await db.commit()


def _booking_card_text(b) -> str:
    service = "🚗 Обучение" if b.service_type == ServiceType.TRAINING else "🏁 Экзамен"
    trans = "Механика" if b.transmission == "manual" else "Автомат"
    status_labels = {
        "planned": "📋 Запланирована",
        "confirmed": "✅ Подтверждена",
        "in_progress": "🔄 В процессе",
    }
    status_text = status_labels.get(b.status, b.status)
    package_paid = b.package_id is not None
    cert_paid = b.certificate_id is not None

    pay_lines = []
    if package_paid:
        pay_lines.append("📦 ОПЛАЧЕНО ПАКЕТОМ — деньги НЕ брать!")
    elif cert_paid:
        pay_lines.append("🎟️ ОПЛАЧЕНО СЕРТИФИКАТОМ — деньги НЕ брать!")
    elif b.price and b.price > 0:
        if b.referral_discount_amount and b.referral_discount_amount > 0:
            pay_lines.append(f"🎁 Скидка по реферальному коду: {b.referral_discount_amount} ₸")
            pay_lines.append(f"💰 К оплате: {b.price} ₸")
        else:
            pay_lines.append(f"💰 К оплате: {b.price} ₸")
    else:
        pay_lines.append("💰 К оплате: 0 ₸")

    pay_block = "\n".join(pay_lines)
    text = (
        f"{status_text}\n\n"
        f"📅 {b.booking_date.strftime('%d.%m.%Y')} в {str(b.start_time)[:5]}\n"
        f"{service} ({trans})\n"
        f"📍 {b.location}\n"
        f"👤 {b.client.name}"
    )
    if b.client.phone:
        text += f" ({b.client.phone})"
    text += f"\n\n{pay_block}"
    return text


RU_DAYS = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"]


def _day_header(target_date: date) -> str:
    """Формирует заголовок вида: 📆 Записи на завтра: / на сегодня, / на: + день недели."""
    today = now_kz().date()
    delta = (target_date - today).days
    day_name = RU_DAYS[target_date.weekday()]
    if delta == 0:
        return f"📆 Записи на сегодня,\n──  {day_name}  ──"
    elif delta == 1:
        return f"📆 Записи на завтра:\n──  {day_name}  ──"
    else:
        return f"📆 Записи на:\n──  {day_name}  ──"


async def _show_bookings(message, instructor, date_from: date, date_to: date, title: str):
    if _UI2:
        return await _show_bookings_v2(message, instructor, date_from, date_to, title)
    bookings = await _get_bookings(instructor.id, date_from, date_to)
    if not bookings:
        # Если один день — красивый заголовок, иначе переданный title
        if date_from == date_to:
            header = _day_header(date_from)
        else:
            header = title
        await message.answer(f"{header}\n\nНет активных записей.", reply_markup=INSTRUCTOR_KEYBOARD)
        return

    # Группируем по дням
    from collections import defaultdict
    by_day = defaultdict(list)
    for b in bookings:
        by_day[b.booking_date].append(b)

    first_day = True
    for day in sorted(by_day.keys()):
        day_bookings = by_day[day]

        # Заголовок дня
        day_header = _day_header(day)

        for idx, b in enumerate(day_bookings):
            package_paid = b.package_id is not None
            cert_paid = b.certificate_id is not None
            kb = InlineKeyboardMarkup(inline_keyboard=[])
            if b.status in ("planned", "confirmed"):
                kb = _attendance_keyboard(b.id)
                kb.inline_keyboard.append([InlineKeyboardButton(
                    text="📋 Карточка ученика",
                    url=f"{SITE}/lesson.html?token={lesson_token(b.id)}",
                )])
            elif b.status == "in_progress":
                btn_text = "✅ Занятие окончено" if (package_paid or cert_paid) else "💰 Занятие окончено (оплата получена)"
                kb.inline_keyboard.append([InlineKeyboardButton(
                    text="📊 Оценить занятие",
                    url=f"{SITE}/lesson.html?token={lesson_token(b.id)}",
                )])
                kb.inline_keyboard.append([
                    InlineKeyboardButton(text=btn_text, callback_data=f"inst_done:{b.id}")
                ])

            # Первой записи дня — добавляем заголовок
            card = _booking_card_text(b)
            if idx == 0:
                card = f"{day_header}\n\n{card}"

            # К первому сообщению первого дня прикрепляем навигационную клавиатуру
            # если у карточки нет inline-кнопок; иначе шлём навигацию отдельно
            if first_day and idx == 0:
                if kb.inline_keyboard:
                    await message.answer(card, reply_markup=kb)
                    await message.answer("👇 Выберите период:", reply_markup=INSTRUCTOR_KEYBOARD)
                else:
                    await message.answer(card, reply_markup=INSTRUCTOR_KEYBOARD)
                first_day = False
            else:
                await message.answer(card, reply_markup=kb if kb.inline_keyboard else None)

    # Если first_day всё ещё True — значит bookings было пусто (обработано выше)
    pass


@router.message(CommandStart())
async def start(message: types.Message):
    instructor = await _get_instructor(message)
    if not instructor:
        await message.answer(
            "🔐 Бот инструктора GREENTIME.\n\n"
            "Чтобы получить доступ, подтвердите свой номер телефона — "
            "нажмите кнопку ниже. Номер должен совпадать с тем, что указан "
            "у вас в системе школы.",
            reply_markup=SHARE_PHONE_KEYBOARD,
        )
        return
    today = now_kz().date()
    await _log_instructor_action(instructor, "instructor_bot_opened", "Инструктор открыл бот")
    status = "Ушел с площадки" if (
        not instructor.accepts_new_bookings
        and instructor.booking_unavailable_date == now_kz().date()
    ) else "На площадке"
    await message.answer(
        f"👋 Здравствуйте, {instructor.name}!\nТекущий статус: {status}.\nВыберите период:",
        reply_markup=INSTRUCTOR_KEYBOARD,
    )
    await _show_bookings(message, instructor, today, today, _day_header(today))


@router.message(F.contact)
async def handle_contact(message: types.Message):
    contact = message.contact
    if contact.user_id != message.from_user.id:
        await message.answer("Пожалуйста, поделитесь своим номером телефона.", reply_markup=SHARE_PHONE_KEYBOARD)
        return

    if _TEST_MODE:
        if _phone_tail(contact.phone_number) != _phone_tail(_TEST_PHONE):
            await message.answer(
                "Это тестовый бот. Доступ есть только у одного инструктора.",
                reply_markup=types.ReplyKeyboardRemove(),
            )
            return
        _TEST_ALLOWED_TG.add(str(message.from_user.id))
        instructor = await _get_instructor_by_id(_TEST_INSTRUCTOR_ID)
        if not instructor:
            await message.answer("Инструктор для теста не найден.")
            return
        today = now_kz().date()
        await message.answer(
            f"✅ Тестовый доступ. Здравствуйте, {instructor.name}!",
            reply_markup=INSTRUCTOR_KEYBOARD,
        )
        await _show_bookings(message, instructor, today, today, _day_header(today))
        return

    instructor = await _get_instructor_by_phone(contact.phone_number)
    if not instructor:
        await message.answer(
            "❌ Этот номер телефона не найден в системе.\n"
            "Обратитесь к администратору для добавления вас в систему.",
            reply_markup=types.ReplyKeyboardRemove(),
        )
        return

    async with async_session() as db:
        result = await db.execute(select(Instructor).where(Instructor.id == instructor.id))
        inst = result.scalar_one_or_none()
        if inst:
            inst.telegram_id = str(message.from_user.id)
            if message.from_user.username:
                inst.telegram_username = message.from_user.username
            await db.commit()

    status = "Ушел с площадки" if (
        not instructor.accepts_new_bookings
        and instructor.booking_unavailable_date == now_kz().date()
    ) else "На площадке"
    await message.answer(
        f"✅ Номер подтверждён. Добро пожаловать, {instructor.name}!\nТекущий статус: {status}.\nВыберите период:",
        reply_markup=INSTRUCTOR_KEYBOARD,
    )
    today = now_kz().date()
    await _log_instructor_action(instructor, "instructor_bot_authorized", "Инструктор подтвердил номер телефона в боте")
    await _show_bookings(message, instructor, today, today, _day_header(today))


@router.message(F.text == "📅 Сегодня")
async def today_bookings(message: types.Message):
    instructor = await _get_instructor(message)
    if not instructor:
        return
    today = now_kz().date()
    await _log_instructor_action(instructor, "instructor_schedule_viewed", "Инструктор открыл расписание на сегодня")
    await _show_bookings(message, instructor, today, today, _day_header(today))


@router.message(F.text == "📆 Завтра")
async def tomorrow_bookings(message: types.Message):
    instructor = await _get_instructor(message)
    if not instructor:
        return
    tomorrow = now_kz().date() + timedelta(days=1)
    await _log_instructor_action(instructor, "instructor_schedule_viewed", "Инструктор открыл расписание на завтра")
    await _show_bookings(message, instructor, tomorrow, tomorrow, _day_header(tomorrow))


@router.message(F.text == "🗓️ Вся неделя")
async def week_bookings(message: types.Message):
    instructor = await _get_instructor(message)
    if not instructor:
        return
    today = now_kz().date()
    week_end = today + timedelta(days=6)
    await _log_instructor_action(instructor, "instructor_schedule_viewed", "Инструктор открыл расписание на неделю")
    await _show_bookings(message, instructor, today, week_end, f"🗓️ Записи на 7 дней ({today.strftime('%d.%m')}–{week_end.strftime('%d.%m')})")


async def _set_bookings_availability(message: types.Message, accepting: bool):
    instructor = await _get_instructor(message)
    if not instructor:
        return

    async with async_session() as db:
        result = await db.execute(
            select(Instructor).where(Instructor.id == instructor.id).with_for_update()
        )
        current = result.scalar_one_or_none()
        if not current:
            return
        current.accepts_new_bookings = accepting
        current.booking_unavailable_date = None if accepting else now_kz().date()
        await db.commit()

    label = "На площадке" if accepting else "Ушел с площадки"
    await _log_instructor_action(
        instructor,
        "instructor_booking_availability_changed",
        f"Статус новых записей: {label}",
    )
    await message.answer(f"✅ Статус обновлён: {label}.", reply_markup=INSTRUCTOR_KEYBOARD)


@router.message(F.text == "На площадке")
async def instructor_accepting_bookings(message: types.Message):
    await _set_bookings_availability(message, True)


@router.message(F.text == "Ушел с площадки")
async def instructor_not_accepting_bookings(message: types.Message):
    await _set_bookings_availability(message, False)


@router.message(F.text)
async def instructor_support_message(message: types.Message):
    instructor = await _get_instructor(message)
    if not instructor:
        return
    if message.text in {"📅 Сегодня", "📆 Завтра", "🗓️ Вся неделя", "На площадке", "Ушел с площадки"}:
        return
    if len(message.text) > 2000:
        await message.answer("Сообщение слишком длинное. Максимум 2000 символов.")
        return
    async with async_session() as db:
        recent = (await db.execute(
            select(func.count()).select_from(SupportMessage).where(
                SupportMessage.instructor_id == instructor.id,
                SupportMessage.sender == "instructor",
                SupportMessage.created_at >= now_kz() - timedelta(minutes=1),
            )
        )).scalar() or 0
        if recent >= 5:
            await message.answer("Слишком много сообщений. Подождите минуту.")
            return
        db.add(SupportMessage(
            instructor_id=instructor.id,
            channel="instructor",
            sender="instructor",
            text=message.text,
            is_read=False,
            is_admin_read=False,
            created_at=now_kz(),
        ))
        db.add(AuditLog(
            admin_username=f"Инструктор: {instructor.name}",
            action="instructor_support_message",
            details="Инструктор отправил сообщение в поддержку",
            created_at=now_kz(),
        ))
        await db.commit()
    await message.answer("Сообщение передано администратору.")


async def _load_instructor_booking(db, callback: types.CallbackQuery, booking_id: int):
    result = await db.execute(
        select(Booking)
        .options(selectinload(Booking.client))
        .where(Booking.id == booking_id)
        .with_for_update()
    )
    booking = result.scalar_one_or_none()
    if not booking:
        await callback.answer("Запись не найдена", show_alert=True)
        return None, None
    instructor = await db.get(Instructor, booking.instructor_id)
    allowed = instructor is not None and (
        (_TEST_MODE and instructor.id == _TEST_INSTRUCTOR_ID)
        or (not _TEST_MODE and instructor.telegram_id == str(callback.from_user.id))
    )
    if not allowed:
        await callback.answer("Эта карточка принадлежит другому инструктору", show_alert=True)
        return None, None
    return booking, instructor


async def _ask_attendance_confirmation(callback: types.CallbackQuery, arrived: bool) -> None:
    booking_id = int(callback.data.split(":")[1])
    async with async_session() as db:
        booking, _ = await _load_instructor_booking(db, callback, booking_id)
        if not booking:
            return
        if booking.status in ("cancelled", "cancellation_pending", "reschedule_pending"):
            await callback.answer("Запись отменена или переносится", show_alert=True)
            return
        if booking.status not in ("planned", "confirmed"):
            await callback.answer("По этой записи уже принято решение", show_alert=True)
            return
        starts_at = _scheduled_start(booking)
        allowed_at = starts_at - _EARLY_ARRIVAL_WINDOW if arrived else starts_at
        if not _TEST_MODE and now_kz() < allowed_at:
            action_name = "приход" if arrived else "неявку"
            await callback.answer(
                f"Отметить {action_name} можно не раньше {allowed_at.strftime('%d.%m.%Y %H:%M')}",
                show_alert=True,
            )
            return

        action = "клиент пришёл" if arrived else "клиент не пришёл"
        await callback.message.edit_text(
            f"⚠️ Подтвердите действие:\n\nВы уверены, что {action}?\n\n{callback.message.text}",
            reply_markup=_attendance_confirmation_keyboard(booking.id, arrived),
        )
        await callback.answer("Подтвердите выбор кнопкой «Да»")


@router.callback_query(F.data.startswith("inst_arrived:"))
async def client_arrived(callback: types.CallbackQuery):
    await _ask_attendance_confirmation(callback, arrived=True)


@router.callback_query(F.data.startswith("inst_no_show:"))
async def client_no_show(callback: types.CallbackQuery):
    await _ask_attendance_confirmation(callback, arrived=False)


async def _confirm_client_arrived(callback: types.CallbackQuery) -> None:
    booking_id = int(callback.data.split(":")[1])
    async with async_session() as db:
        booking, instructor = await _load_instructor_booking(db, callback, booking_id)
        if not booking:
            return
        if booking.status in ("cancelled", "cancellation_pending", "reschedule_pending", "no_show"):
            await callback.answer("Запись отменена или уже отмечена как неявка", show_alert=True)
            return
        if booking.status == "completed":
            await callback.answer("Занятие уже завершено", show_alert=True)
            return
        allowed_at = _scheduled_start(booking) - _EARLY_ARRIVAL_WINDOW
        if not _TEST_MODE and now_kz() < allowed_at:
            await callback.answer(
                f"Отметить приход можно не раньше {allowed_at.strftime('%d.%m.%Y %H:%M')}",
                show_alert=True,
            )
            return

        if booking.status not in ("planned", "confirmed"):
            await callback.answer("По этой записи уже принято решение", show_alert=True)
            return
        previous_status = booking.status
        if previous_status in ("planned", "confirmed"):
            booking.status = "in_progress"
        db.add(AuditLog(
            admin_username=f"Инструктор: {instructor.name}",
            action="instructor_client_arrived",
            details=(f"Инструктор нажал «Клиент пришёл»: клиент {booking.client.name if booking.client else 'Клиент'}, "
                     f"запись #{booking.id}, слот {_booking_slot(booking)}, прежний статус: {previous_status}"),
            created_at=now_kz(),
        ))
        await db.commit()

    await callback.message.edit_text(
        f"{callback.message.text}\n\n✅ Клиент отмечен как пришедший",
        reply_markup=InlineKeyboardMarkup(inline_keyboard=[
            [InlineKeyboardButton(
                text="📊 Оценить занятие",
                url=f"{SITE}/lesson.html?token={lesson_token(booking.id)}",
            )],
            [InlineKeyboardButton(
                text="✅ Занятие окончено" if (booking.package_id or booking.certificate_id) else "💰 Занятие окончено (оплата получена)",
                callback_data=f"inst_done:{booking.id}",
            )],
        ]),
    )
    await callback.answer("Отметка сохранена")


@router.callback_query(F.data.startswith("inst_arrived_yes:"))
async def client_arrived_confirmed(callback: types.CallbackQuery):
    await _confirm_client_arrived(callback)


async def _confirm_client_no_show(callback: types.CallbackQuery) -> None:
    booking_id = int(callback.data.split(":")[1])
    async with async_session() as db:
        booking, instructor = await _load_instructor_booking(db, callback, booking_id)
        if not booking:
            return
        if booking.status in ("cancelled", "cancellation_pending", "reschedule_pending"):
            await callback.answer("Запись отменена или переносится", show_alert=True)
            return
        if booking.status not in ("planned", "confirmed"):
            await callback.answer("По этой записи уже принято решение", show_alert=True)
            return
        starts_at = _scheduled_start(booking)
        if not _TEST_MODE and now_kz() < starts_at:
            await callback.answer(
                f"Отметить неявку можно не раньше {starts_at.strftime('%d.%m.%Y %H:%M')}",
                show_alert=True,
            )
            return

        booking.status = "no_show"
        db.add(AuditLog(
            admin_username=f"Инструктор: {instructor.name}",
            action="instructor_client_no_show",
            details=(f"Инструктор подтвердил «Клиент не пришёл»: клиент {booking.client.name if booking.client else 'Клиент'}, "
                     f"запись #{booking.id}, слот {_booking_slot(booking)}"),
            created_at=now_kz(),
        ))
        await db.commit()

    await callback.message.edit_text(
        f"{callback.message.text}\n\n🚫 Клиент отмечен как не явившийся.",
        reply_markup=None,
    )
    await callback.answer("Неявка сохранена")


@router.callback_query(F.data.startswith("inst_no_show_yes:"))
async def client_no_show_confirmed(callback: types.CallbackQuery):
    await _confirm_client_no_show(callback)


@router.callback_query(F.data.startswith("inst_attendance_cancel:"))
async def attendance_confirmation_cancel(callback: types.CallbackQuery):
    booking_id = int(callback.data.split(":")[1])
    async with async_session() as db:
        booking, _ = await _load_instructor_booking(db, callback, booking_id)
        if not booking:
            return
        if booking.status not in ("planned", "confirmed"):
            await callback.answer("По этой записи уже принято решение", show_alert=True)
            return
        marker = "⚠️ Подтвердите действие:\n\n"
        original_text = callback.message.text
        if original_text.startswith(marker):
            original_text = original_text[len(marker):]
        await callback.message.edit_text(
            original_text,
            reply_markup=_attendance_keyboard(booking.id),
        )
    await callback.answer("Действие отменено")


@router.callback_query(F.data.startswith("inst_done:"))
async def lesson_done(callback: types.CallbackQuery):
    booking_id = int(callback.data.split(":")[1])
    async with async_session() as db:
        result = await db.execute(
            select(Booking).options(selectinload(Booking.client))
            .where(Booking.id == booking_id)
            .with_for_update()
        )
        booking = result.scalar_one_or_none()
        if not booking:
            await callback.answer("Запись не найдена", show_alert=True)
            return
        instructor = await db.get(Instructor, booking.instructor_id)
        allowed = instructor is not None and (
            (_TEST_MODE and instructor.id == _TEST_INSTRUCTOR_ID)
            or (not _TEST_MODE and instructor.telegram_id == str(callback.from_user.id))
        )
        if not allowed:
            await callback.answer("Эта карточка принадлежит другому инструктору", show_alert=True)
            return
        if booking.status in ("cancelled", "cancellation_pending", "reschedule_pending"):
            await callback.answer("Запись отменена или переносится", show_alert=True)
            return
        if booking.status == "no_show":
            await callback.answer("Клиент отмечен как не явившийся", show_alert=True)
            return
        if booking.status not in ("in_progress", "completed"):
            await callback.answer("Сначала отметьте, что клиент пришёл", show_alert=True)
            return
        ends_at = _scheduled_end(booking)
        completion_allowed_at = ends_at - _EARLY_COMPLETION_WINDOW
        if not _TEST_MODE and now_kz() < completion_allowed_at:
            await callback.answer(
                f"Завершить занятие можно не раньше {completion_allowed_at.strftime('%d.%m.%Y %H:%M')}",
                show_alert=True,
            )
            return

        completed, referrer = await _complete_booking(db, booking)
        db.add(AuditLog(
            admin_username=f"Инструктор: {instructor.name}",
            action="instructor_lesson_completed",
            details=(f"Инструктор нажал «Занятие окончено»: клиент {booking.client.name if booking.client else 'Клиент'}, "
                     f"запись #{booking.id}, слот {_booking_slot(booking)}, "
                     f"{'оплата зафиксирована' if completed else 'уже было автоматически зафиксировано, дубль не создан'}"),
            created_at=now_kz(),
        ))
        await db.commit()

    if completed and referrer and referrer.telegram_id and client_bot:
        try:
            await client_bot.send_message(
                int(referrer.telegram_id),
                "🎁 Ваш друг завершил первое занятие. Вам доступна скидка 1000 ₸ на следующее занятие.",
            )
        except Exception as exc:
            logger.warning("Could not send referral notification to client %s: %s", referrer.id, exc)
    
    if completed:
        await callback.message.edit_text(
            f"{callback.message.text}\n\n💰 Занятие завершено.",
            reply_markup=None,
        )
        await callback.answer("Занятие завершено!")
    else:
        await callback.answer("Уже завершено системой; оплата не дублировалась", show_alert=True)


# ==================== ТЕСТОВЫЙ ИНТЕРФЕЙС: СПИСОК И КАРТОЧКА ====================

_UI2_STATUS_ICON = {
    "planned": "⏳", "confirmed": "⏳", "in_progress": "🔄",
    "completed": "🏁", "no_show": "🚫",
}
_UI2_STATUS_TEXT = {
    "planned": "ожидает", "confirmed": "ожидает", "in_progress": "идёт",
    "completed": "завершено", "no_show": "не пришёл",
}


def _ui2_money(value) -> str:
    try:
        return f"{int(value):,}".replace(",", " ")
    except (TypeError, ValueError):
        return str(value)


async def _get_bookings_v2(instructor_id: int, date_from: date, date_to: date):
    async with async_session() as db:
        result = await db.execute(
            select(Booking).options(selectinload(Booking.client)).where(
                and_(
                    Booking.instructor_id == instructor_id,
                    Booking.booking_date >= date_from,
                    Booking.booking_date <= date_to,
                    Booking.status.in_([
                        "planned", "confirmed", "in_progress", "completed", "no_show",
                    ]),
                )
            ).order_by(Booking.booking_date, Booking.start_time)
        )
        return list(result.scalars().all())


def _ui2_list_text(bookings, date_from: date, date_to: date) -> str:
    days = sorted({b.booking_date for b in bookings})
    if len(days) == 1:
        return _day_header(days[0]) + f"\n\nЗанятий: {len(bookings)}"
    return (
        f"📆 Записи на {date_from.strftime('%d.%m')}–{date_to.strftime('%d.%m')}\n"
        f"Занятий: {len(bookings)}"
    )


def _ui2_list_keyboard(bookings) -> InlineKeyboardMarkup:
    rows = []
    multi = len({b.booking_date for b in bookings}) > 1
    last_day = None
    for b in bookings:
        if multi and b.booking_date != last_day:
            last_day = b.booking_date
            rows.append([InlineKeyboardButton(
                text=f"— {b.booking_date.strftime('%d.%m')} —",
                callback_data="i2_noop",
            )])
        name = (b.client.name if b.client else "Клиент").strip()
        icon = _UI2_STATUS_ICON.get(b.status, "")
        label = f"{b.start_time.strftime('%H:%M')} · {name} {icon}".strip()
        rows.append([InlineKeyboardButton(
            text=label[:64],
            callback_data=f"i2_card:{b.id}",
        )])
    return InlineKeyboardMarkup(inline_keyboard=rows)


async def _show_bookings_v2(message, instructor, date_from: date, date_to: date, title: str):
    bookings = await _get_bookings_v2(instructor.id, date_from, date_to)
    if not bookings:
        await message.answer(
            f"{_day_header(date_from)}\n\nНет записей.",
            reply_markup=INSTRUCTOR_KEYBOARD,
        )
        return
    await message.answer(
        _ui2_list_text(bookings, date_from, date_to),
        reply_markup=_ui2_list_keyboard(bookings),
    )
    await message.answer("Выберите занятие или период:", reply_markup=INSTRUCTOR_KEYBOARD)


async def _ui2_card_payload(booking_id: int):
    async with async_session() as db:
        result = await db.execute(
            select(Booking).options(selectinload(Booking.client)).where(Booking.id == booking_id)
        )
        booking = result.scalar_one_or_none()
        if not booking:
            return None
        package_left = (await db.execute(
            select(func.coalesce(func.sum(ClientPackage.remaining_sessions), 0)).where(
                ClientPackage.client_id == booking.client_id,
                ClientPackage.is_active == True,
            )
        )).scalar() or 0
    return booking, int(package_left)


def _ui2_card_text(booking, package_left: int) -> str:
    service = "🚗 Обучение" if booking.service_type == ServiceType.TRAINING else "🏁 Экзамен"
    trans = "Механика" if booking.transmission == "manual" else "Автомат"
    icon = _UI2_STATUS_ICON.get(booking.status, "")
    status = _UI2_STATUS_TEXT.get(booking.status, booking.status)
    if booking.package_id:
        pay = "📦 Оплачено пакетом"
    elif booking.certificate_id:
        pay = "🎟️ Оплачено сертификатом"
    else:
        pay = f"💰 К оплате: {_ui2_money(booking.price or 0)} ₸"
    lines = [f"👤 {booking.client.name if booking.client else 'Клиент'}"]
    if booking.client and booking.client.phone:
        lines.append(f"📞 {booking.client.phone}")
    lines += [
        "",
        f"🕘 {booking.start_time.strftime('%H:%M')}–{booking.end_time.strftime('%H:%M')} · "
        f"{booking.booking_date.strftime('%d.%m.%Y')}",
        f"{service} · {trans}",
        f"📍 {booking.location}",
        f"{icon} Статус: {status}",
        "",
        pay,
        f"📦 Пакет: {package_left} занятий",
    ]
    return "\n".join(lines)


def _ui2_card_keyboard(booking) -> InlineKeyboardMarkup:
    rows = []
    if booking.status in ("planned", "confirmed"):
        rows.append([
            InlineKeyboardButton(text="✅ Пришёл", callback_data=f"i2_arr:{booking.id}"),
            InlineKeyboardButton(text="❌ Не пришёл", callback_data=f"i2_ns:{booking.id}"),
        ])
    elif booking.status == "in_progress":
        rows.append([InlineKeyboardButton(
            text="📊 Оценить занятие",
            url=f"{SITE}/lesson.html?token={lesson_token(booking.id)}",
        )])
        rows.append([InlineKeyboardButton(
            text="🏁 Занятие окончено",
            callback_data=f"i2_done:{booking.id}",
        )])
    rows.append([InlineKeyboardButton(
        text="← К списку",
        callback_data=f"i2_list:{booking.booking_date.isoformat()}",
    )])
    return InlineKeyboardMarkup(inline_keyboard=rows)


async def _ui2_render_card(callback: types.CallbackQuery, booking_id: int) -> None:
    payload = await _ui2_card_payload(booking_id)
    if not payload:
        await callback.answer("Запись не найдена", show_alert=True)
        return
    booking, package_left = payload
    await callback.message.edit_text(
        _ui2_card_text(booking, package_left),
        reply_markup=_ui2_card_keyboard(booking),
    )


@router.callback_query(F.data == "i2_noop")
async def ui2_noop(callback: types.CallbackQuery):
    await callback.answer()


@router.callback_query(F.data.startswith("i2_card:"))
async def ui2_card(callback: types.CallbackQuery):
    if not _UI2:
        return
    await callback.answer()
    await _ui2_render_card(callback, int(callback.data.split(":")[1]))


@router.callback_query(F.data.startswith("i2_list:"))
async def ui2_list(callback: types.CallbackQuery):
    if not _UI2:
        return
    instructor = await _get_instructor_for_user(callback.from_user)
    if not instructor:
        await callback.answer("Нет доступа", show_alert=True)
        return
    day = date.fromisoformat(callback.data.split(":", 1)[1])
    bookings = await _get_bookings_v2(instructor.id, day, day)
    if not bookings:
        await callback.message.edit_text(
            f"{_day_header(day)}\n\nНет записей.",
            reply_markup=None,
        )
    else:
        await callback.message.edit_text(
            _ui2_list_text(bookings, day, day),
            reply_markup=_ui2_list_keyboard(bookings),
        )
    await callback.answer()


@router.callback_query(F.data.startswith("i2_arr:"))
async def ui2_arrived(callback: types.CallbackQuery):
    if not _UI2:
        return
    booking_id = int(callback.data.split(":")[1])
    async with async_session() as db:
        booking, instructor = await _load_instructor_booking(db, callback, booking_id)
        if not booking:
            return
        if booking.status in ("cancelled", "cancellation_pending", "reschedule_pending", "no_show", "completed"):
            await callback.answer("По этой записи уже принято решение", show_alert=True)
            return
        if booking.status not in ("planned", "confirmed"):
            await callback.answer("Уже отмечено", show_alert=True)
            return
        allowed_at = _scheduled_start(booking) - _EARLY_ARRIVAL_WINDOW
        if not _TEST_MODE and now_kz() < allowed_at:
            await callback.answer(
                f"Отметить приход можно не раньше {allowed_at.strftime('%d.%m.%Y %H:%M')}",
                show_alert=True,
            )
            return
        booking.status = "in_progress"
        db.add(AuditLog(
            admin_username=f"Инструктор: {instructor.name}",
            action="instructor_client_arrived",
            details=(
                f"Инструктор нажал «Клиент пришёл»: клиент "
                f"{booking.client.name if booking.client else 'Клиент'}, "
                f"запись #{booking.id}, слот {_booking_slot(booking)}"
            ),
            created_at=now_kz(),
        ))
        await db.commit()
    await _ui2_render_card(callback, booking_id)
    await callback.answer("Клиент отмечен как пришедший")


@router.callback_query(F.data.startswith("i2_ns:"))
async def ui2_no_show(callback: types.CallbackQuery):
    if not _UI2:
        return
    booking_id = int(callback.data.split(":")[1])
    async with async_session() as db:
        booking, instructor = await _load_instructor_booking(db, callback, booking_id)
        if not booking:
            return
        if booking.status in ("cancelled", "cancellation_pending", "reschedule_pending"):
            await callback.answer("Запись отменена или переносится", show_alert=True)
            return
        if booking.status not in ("planned", "confirmed"):
            await callback.answer("По этой записи уже принято решение", show_alert=True)
            return
        starts_at = _scheduled_start(booking)
        if not _TEST_MODE and now_kz() < starts_at:
            await callback.answer(
                f"Отметить неявку можно не раньше {starts_at.strftime('%d.%m.%Y %H:%M')}",
                show_alert=True,
            )
            return
        booking.status = "no_show"
        db.add(AuditLog(
            admin_username=f"Инструктор: {instructor.name}",
            action="instructor_client_no_show",
            details=(
                f"Инструктор подтвердил «Клиент не пришёл»: клиент "
                f"{booking.client.name if booking.client else 'Клиент'}, "
                f"запись #{booking.id}, слот {_booking_slot(booking)}"
            ),
            created_at=now_kz(),
        ))
        await db.commit()
    await _ui2_render_card(callback, booking_id)
    await callback.answer("Неявка сохранена")


@router.callback_query(F.data.startswith("i2_done:"))
async def ui2_done(callback: types.CallbackQuery):
    if not _UI2:
        return
    booking_id = int(callback.data.split(":")[1])
    async with async_session() as db:
        result = await db.execute(
            select(Booking).options(selectinload(Booking.client))
            .where(Booking.id == booking_id).with_for_update()
        )
        booking = result.scalar_one_or_none()
        if not booking:
            await callback.answer("Запись не найдена", show_alert=True)
            return
        instructor = await db.get(Instructor, booking.instructor_id)
        allowed = instructor is not None and (
            (_TEST_MODE and instructor.id == _TEST_INSTRUCTOR_ID)
            or (not _TEST_MODE and instructor.telegram_id == str(callback.from_user.id))
        )
        if not allowed:
            await callback.answer("Эта карточка принадлежит другому инструктору", show_alert=True)
            return
        if booking.status in ("cancelled", "cancellation_pending", "reschedule_pending"):
            await callback.answer("Запись отменена или переносится", show_alert=True)
            return
        if booking.status == "no_show":
            await callback.answer("Клиент отмечен как не явившийся", show_alert=True)
            return
        if booking.status not in ("in_progress", "completed"):
            await callback.answer("Сначала отметьте, что клиент пришёл", show_alert=True)
            return
        ends_at = _scheduled_end(booking)
        completion_allowed_at = ends_at - _EARLY_COMPLETION_WINDOW
        if not _TEST_MODE and now_kz() < completion_allowed_at:
            await callback.answer(
                f"Завершить занятие можно не раньше {completion_allowed_at.strftime('%d.%m.%Y %H:%M')}",
                show_alert=True,
            )
            return
        completed, referrer = await _complete_booking(db, booking)
        db.add(AuditLog(
            admin_username=f"Инструктор: {instructor.name}",
            action="instructor_lesson_completed",
            details=(
                f"Инструктор нажал «Занятие окончено»: клиент "
                f"{booking.client.name if booking.client else 'Клиент'}, "
                f"запись #{booking.id}, слот {_booking_slot(booking)}, "
                f"{'оплата зафиксирована' if completed else 'уже завершено'}"
            ),
            created_at=now_kz(),
        ))
        await db.commit()
    if completed and referrer and referrer.telegram_id and client_bot:
        try:
            await client_bot.send_message(
                int(referrer.telegram_id),
                "🎁 Ваш друг завершил первое занятие. Вам доступна скидка 1000 ₸ на следующее занятие.",
            )
        except Exception as exc:
            logger.warning("Could not send referral notification to client %s: %s", referrer.id, exc)
    await _ui2_render_card(callback, booking_id)
    await callback.answer("Занятие завершено!" if completed else "Уже завершено системой")
