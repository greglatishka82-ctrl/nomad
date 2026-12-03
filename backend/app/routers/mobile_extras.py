"""
Мобильное API - FAQ, пакеты, сертификаты, конфиг, реферал, отзывы
GET  /api/mobile/faq
GET  /api/mobile/packages
GET  /api/mobile/my-packages
POST /api/mobile/packages/{id}/request
GET  /api/mobile/certificates
POST /api/mobile/certificates/activate
GET  /api/mobile/config
GET  /api/mobile/referral
POST /api/mobile/app-review
"""
import uuid
from datetime import datetime, timedelta

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings, TIMEZONE
from app.database import get_db
from app.models.models import (
    FAQ, Package, Certificate, CertificateRequest, Client,
    ClientPackage, MobileAppReview, Event, ReferralRecord,
)
from app.routers.mobile_auth import get_current_user
from app.services.referral_wallet import REFERRAL_DISCOUNT, get_tickets, has_completed_lesson

router = APIRouter(prefix="/api/mobile", tags=["mobile-extras"])


@router.get("/config")
async def get_config():
    return {
        "brand_name": settings.BRAND_NAME,
        "brand_tagline": settings.BRAND_TAGLINE,
        "brand_subtitle": settings.BRAND_SUBTITLE,
        "exam_enabled": settings.EXAM_ENABLED,
        "price_training": settings.PRICE_TRAINING,
        "price_training_new": settings.PRICE_TRAINING_NEW,
        "price_exam": settings.PRICE_EXAM,
        "training_duration_minutes": settings.TRAINING_DURATION_MINUTES,
        "exam_duration_minutes": settings.EXAM_DURATION_MINUTES,
        "location_main": settings.LOCATION_MAIN,
        "location_exam": settings.LOCATION_EXAM,
        "working_hours_start": settings.WORKING_HOURS_START,
        "working_hours_end": settings.WORKING_HOURS_END,
        # Пробный экзамен клиент начинает не позже 20:00, даже если
        # инструктор работает до 23:00.
        "exam_last_slot_hour": settings.EXAM_LAST_SLOT_HOUR,
        "phone": settings.PHONE,
        "payment_method": "Наличными или через Kaspi QR",
        "car_model_manual": "Chevrolet Cobalt",
        "car_model_automatic": "Chevrolet Cobalt",
    }


@router.get("/faq")
async def get_faq(db: AsyncSession = Depends(get_db)):
    result = await db.execute(
        select(FAQ).where(FAQ.is_active == True).order_by(FAQ.sort_order)
    )
    faqs = result.scalars().all()
    return [{"id": f.id, "question": f.question, "answer": f.answer} for f in faqs]


@router.get("/packages")
async def get_packages(db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(Package).where(Package.is_active == True).order_by(Package.sessions_count))
    packages = result.scalars().all()
    return [
        {
            "id": p.id,
            "name": p.name,
            "sessions_count": p.sessions_count,
            "price": p.price,
            "description": p.description,
        }
        for p in packages
    ]


@router.get("/my-packages")
async def get_my_packages(
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(ClientPackage)
        .where(ClientPackage.client_id == user.id)
        .order_by(ClientPackage.purchased_at.desc())
    )
    user_packages = result.scalars().all()

    items = []
    for up in user_packages:
        if up.expires_at and up.expires_at < datetime.now(TIMEZONE).replace(tzinfo=None):
            up.is_active = False
        package = await db.get(Package, up.package_id)
        items.append({
            "id": up.id,
            "package_id": up.package_id,
            "name": package.name if package else "Пакет",
            "sessions_count": package.sessions_count if package else 0,
            "remaining_sessions": up.remaining_sessions,
            "is_active": up.is_active,
            "purchased_at": up.purchased_at.isoformat(),
            "expires_at": up.expires_at.isoformat() if up.expires_at else None,
            "bonus_exam": package.bonus_exam if package else False,
            "code": package.code if package else None,
            "remaining_bonus_exams": up.remaining_bonus_exams,
        })
    await db.commit()
    return items


class PackageRequestRequest(BaseModel):
    name: str = ""
    phone: str = ""


@router.post("/packages/{package_id}/request", status_code=201)
async def request_package(
    package_id: int,
    body: Optional[PackageRequestRequest] = None,
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    package = await db.get(Package, package_id)
    if not package or not package.is_active:
        raise HTTPException(status_code=404, detail="Package not found")

    db.add(Event(
        event_type="package_requested",
        source="mobile",
        client_id=user.id,
        message=f"Клиент «{user.name}» оставил заявку на пакет «{package.name}» ({package.code}).",
    ))
    await db.commit()
    return {
        "id": package.id,
        "message": f"Заявка на пакет '{package.name}' создана. Оплатить можно наличными или через Kaspi QR."
    }


@router.get("/certificates")
async def get_my_certificates(
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Certificate).where(Certificate.used_by_user_id == user.id)
    )
    certs = result.scalars().all()

    return [
        {
            "id": c.id,
            "code": c.code,
            "nominal": c.nominal,
            "remaining": c.remaining,
            "is_spent": c.is_used or c.remaining <= 0,
            "activated_at": c.used_at.isoformat() if c.used_at else "",
        }
        for c in certs
    ]


class ActivateCertificateRequest(BaseModel):
    code: str


@router.post("/certificates/activate")
async def activate_certificate(
    body: ActivateCertificateRequest,
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(select(Certificate).where(Certificate.code == body.code))
    cert = result.scalar_one_or_none()

    if cert and cert.used_by_user_id:
        raise HTTPException(status_code=400, detail="Сертификат уже использован")
    existing = (await db.execute(select(CertificateRequest).where(
        CertificateRequest.client_id == user.id,
        CertificateRequest.code_entered == body.code,
        CertificateRequest.status == "pending",
    ))).scalar_one_or_none()
    if existing:
        return {"message": "Ваш код уже принят и находится в обработке.", "pending": True}
    db.add(CertificateRequest(
        client_id=user.id,
        code_entered=body.code,
        matched_certificate_id=cert.id if cert else None,
        status="pending",
    ))
    db.add(Event(
        event_type="certificate_activation_requested",
        source="mobile",
        client_id=user.id,
        message=f"Клиент {user.name} подал заявку на подтверждение сертификата. Код: {body.code}",
    ))
    await db.commit()
    return {"message": "Ваш код принят и находится в обработке.", "pending": True}


REFERRAL_REWARD = REFERRAL_DISCOUNT  # ₸, номинал одного талона скидки


@router.get("/referral")
async def get_referral(
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Реферальный код клиента, реально приведённые друзья и начисленная скидка."""
    code = (user.referral_code or "").strip().upper()
    if not code:
        # Раньше код только показывался, но не сохранялся — такой код нельзя ввести.
        code = f"GREEN-{user.id:04d}"
        taken = (await db.execute(
            select(Client.id).where(Client.referral_code == code, Client.id != user.id)
        )).scalar_one_or_none()
        if taken:
            code = f"GREEN-{user.id:04d}-{uuid.uuid4().hex[:4].upper()}"
        user.referral_code = code
        await db.commit()

    rows = (await db.execute(
        select(ReferralRecord, Client)
        .join(Client, Client.id == ReferralRecord.referred_client_id)
        .where(ReferralRecord.referrer_client_id == user.id)
        .order_by(ReferralRecord.created_at.desc())
    )).all()

    referred_users = []
    applied_count = 0
    for record, friend in rows:
        applied = bool(record.discount_applied)
        if applied:
            applied_count += 1
        referred_users.append({
            "id": friend.id,
            "name": friend.name,
            "joined_at": record.created_at.isoformat() if record.created_at else "",
            "discount_applied": applied,
            "status": "discount" if applied else "invited",
        })

    # Ссылку видит только тот, кто сам уже прошёл хотя бы одно занятие.
    eligible = await has_completed_lesson(db, user.id)
    tickets = await get_tickets(db, user.id)

    return {
        "eligible": eligible,
        "referral_code": code if eligible else None,
        "referral_link": f"{settings.PUBLIC_SITE_URL}/?ref={code}" if eligible else None,
        "referred_count": len(referred_users),
        "applied_count": applied_count,
        "reward_amount": REFERRAL_REWARD,
        "tickets": tickets,
        "discount_available": tickets > 0,
        "referred_users": referred_users,
    }


class PushTokenRequest(BaseModel):
    token: str = Field(min_length=20, max_length=4096)
    platform: str = Field(default="android", max_length=20)


@router.post("/push/register")
async def register_push_token(
    body: PushTokenRequest,
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Сохраняет FCM-токен устройства, чтобы сервер мог отправить push."""
    await db.execute(text("""
        INSERT INTO mobile_push_tokens(client_id, token, platform, updated_at)
        VALUES (:client_id, :token, :platform, (now() AT TIME ZONE 'Asia/Almaty'))
        ON CONFLICT (token) DO UPDATE SET
            client_id = EXCLUDED.client_id,
            platform = EXCLUDED.platform,
            updated_at = EXCLUDED.updated_at
    """), {"client_id": user.id, "token": body.token, "platform": body.platform})
    await db.commit()
    return {"ok": True}


class AppReviewRequest(BaseModel):
    stars: int


@router.post("/app-review", status_code=201)
async def submit_app_review(
    body: AppReviewRequest,
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    if body.stars < 1 or body.stars > 5:
        raise HTTPException(status_code=400, detail="Stars must be 1-5")

    review = MobileAppReview(
        client_id=user.id,
        stars=body.stars,
    )
    db.add(review)
    db.add(Event(
        event_type="app_rating_given",
        source="mobile",
        client_id=user.id,
        message=f"Клиент «{user.name}» оценил приложение на {body.stars} из 5.",
    ))
    await db.commit()

    return {"message": "Спасибо за оценку!"}


@router.get("/journey")
async def get_journey(
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Карта навыков и история занятий для мобильного личного кабинета."""
    from app.progress_common import profile_data

    return await profile_data(db, user)


# ─── Воронка «экзамен → результат → предложение» ─────────────────────────────
# Задача: не продавать «кучу тарифов», а вести клиента по одному сценарию.
# 1) нет даты экзамена — просим указать; 2) ждём экзамен — показываем счётчик;
# 3) экзамен прошёл — спрашиваем результат; 4) сдал — одно предложение со скидкой.

CITY_LESSON_PRICE = 10000          # ₸, городское занятие
EXAM_OFFER_SESSIONS = 3            # занятий в предложении «Город после экзамена»
EXAM_OFFER_DISCOUNT_PERCENT = 10   # скидка на пакет
EXAM_OFFER_VALID_DAYS = 14         # сколько дней действует предложение


async def _ensure_exam_table(db: AsyncSession) -> None:
    await db.execute(text("""
        CREATE TABLE IF NOT EXISTS client_exam (
            client_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
            exam_date DATE,
            result VARCHAR(20),
            result_at TIMESTAMP,
            offer_requested_at TIMESTAMP,
            offer_expires_at TIMESTAMP,
            updated_at TIMESTAMP
        )
    """))
    await db.commit()


async def _exam_row(db: AsyncSession, client_id: int):
    await _ensure_exam_table(db)
    result = await db.execute(
        text("""
            SELECT exam_date, result, result_at, offer_requested_at, offer_expires_at
            FROM client_exam WHERE client_id = :cid
        """),
        {"cid": client_id},
    )
    return result.mappings().first()


def _today():
    return datetime.now(TIMEZONE).date()


def _exam_offer(expires_at) -> dict:
    base = CITY_LESSON_PRICE * EXAM_OFFER_SESSIONS
    price = int(round(base * (100 - EXAM_OFFER_DISCOUNT_PERCENT) / 100))
    days_left = None
    if expires_at:
        days_left = max(0, (expires_at.date() - _today()).days)
    return {
        "id": "city_after_exam",
        "title": "Город после экзамена",
        "subtitle": "Парковка, перекрёстки, первый самостоятельный выезд",
        "sessions": EXAM_OFFER_SESSIONS,
        "base_price": base,
        "discount_percent": EXAM_OFFER_DISCOUNT_PERCENT,
        "price": price,
        "valid_until": expires_at.date().isoformat() if expires_at else None,
        "days_left": days_left,
    }


def _funnel_payload(row, has_history: bool = False) -> dict:
    if not row or not row["exam_date"]:
        return {
            # Клиент уже отъездил — не спрашиваем про экзамен, чтобы не выглядеть глупо.
            "stage": "alumni" if has_history else "no_exam_date",
            "exam_date": None,
            "days_left": None,
            "result": None,
            "offer": None,
        }

    exam_date = row["exam_date"]
    days_left = (exam_date - _today()).days
    result = row["result"]

    if not result:
        stage = "waiting_exam" if days_left >= 0 else "awaiting_result"
        return {
            "stage": stage,
            "exam_date": exam_date.isoformat(),
            "days_left": days_left,
            "result": None,
            "offer": None,
        }

    offer = None
    if result == "passed":
        expires_at = row["offer_expires_at"]
        if expires_at and expires_at.date() >= _today() and not row["offer_requested_at"]:
            offer = _exam_offer(expires_at)

    return {
        "stage": "passed" if result == "passed" else "failed",
        "exam_date": exam_date.isoformat(),
        "days_left": days_left,
        "result": result,
        "offer": offer,
    }


@router.get("/funnel")
async def get_funnel(
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Один шаг воронки для главного экрана приложения."""
    row = await _exam_row(db, user.id)
    if not row or not row["exam_date"]:
        completed = (await db.execute(
            text("SELECT count(*) FROM bookings WHERE client_id = :cid AND status = 'completed'"),
            {"cid": user.id},
        )).scalar() or 0
        return _funnel_payload(row, has_history=bool(completed))
    return _funnel_payload(row)


class ExamDateRequest(BaseModel):
    exam_date: str = Field(min_length=8, max_length=10)


@router.post("/funnel/exam-date")
async def set_exam_date(
    body: ExamDateRequest,
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    try:
        exam_date = datetime.strptime(body.exam_date.strip(), "%Y-%m-%d").date()
    except ValueError:
        raise HTTPException(status_code=400, detail="Неверный формат даты")

    today = _today()
    if exam_date < today:
        raise HTTPException(status_code=400, detail="Дата экзамена уже прошла")
    if (exam_date - today).days > 730:
        raise HTTPException(status_code=400, detail="Слишком далёкая дата")

    await _exam_row(db, user.id)  # гарантирует наличие таблицы
    await db.execute(text("""
        INSERT INTO client_exam(client_id, exam_date, updated_at)
        VALUES (:cid, :exam_date, :now)
        ON CONFLICT (client_id) DO UPDATE SET
            exam_date = EXCLUDED.exam_date,
            updated_at = EXCLUDED.updated_at
    """), {"cid": user.id, "exam_date": exam_date, "now": datetime.now(TIMEZONE).replace(tzinfo=None)})
    await db.commit()

    row = await _exam_row(db, user.id)
    return _funnel_payload(row)


class ExamResultRequest(BaseModel):
    passed: bool


@router.post("/funnel/exam-result")
async def set_exam_result(
    body: ExamResultRequest,
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    row = await _exam_row(db, user.id)
    if not row or not row["exam_date"]:
        raise HTTPException(status_code=400, detail="Сначала укажите дату экзамена")

    now = datetime.now(TIMEZONE).replace(tzinfo=None)
    result = "passed" if body.passed else "failed"
    expires_at = now + timedelta(days=EXAM_OFFER_VALID_DAYS) if body.passed else None

    await db.execute(text("""
        UPDATE client_exam SET
            result = :result,
            result_at = :now,
            offer_requested_at = NULL,
            offer_expires_at = :expires_at,
            updated_at = :now
        WHERE client_id = :cid
    """), {
        "cid": user.id, "result": result, "now": now,
        "expires_at": expires_at,
    })
    db.add(Event(
        event_type="exam_result_reported",
        source="mobile",
        client_id=user.id,
        message=(
            f"Клиент «{user.name}» сообщил результат экзамена: "
            + ("сдал" if body.passed else "не сдал")
        ),
    ))
    await db.commit()

    row = await _exam_row(db, user.id)
    return _funnel_payload(row)


@router.post("/funnel/offer/request", status_code=201)
async def request_exam_offer(
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    row = await _exam_row(db, user.id)
    payload = _funnel_payload(row)
    if not payload["offer"]:
        raise HTTPException(status_code=400, detail="Предложение недоступно")

    now = datetime.now(TIMEZONE).replace(tzinfo=None)
    await db.execute(text("""
        UPDATE client_exam SET offer_requested_at = :now, updated_at = :now
        WHERE client_id = :cid
    """), {"cid": user.id, "now": now})
    db.add(Event(
        event_type="exam_offer_requested",
        source="mobile",
        client_id=user.id,
        message=(
            f"Клиент «{user.name}» хочет пакет «{payload['offer']['title']}»: "
            f"{payload['offer']['sessions']} занятия за {payload['offer']['price']} ₸ "
            f"(скидка {payload['offer']['discount_percent']}%)."
        ),
    ))
    await db.commit()

    return {
        "message": "Заявка принята. Администратор свяжется с вами и подберёт время.",
        "offer": payload["offer"],
    }


# ─── Лента новостей из автопостинга ──────────────────────────────────────────

@router.get("/feed")
async def get_feed(
    limit: int = 20,
    offset: int = 0,
    user: Client = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Посты, которые автопостинг уже опубликовал в канале, — в приложении."""
    limit = max(1, min(limit, 50))
    offset = max(0, offset)
    rows = (await db.execute(text("""
        SELECT id, post_number, content, image_path, published_at
        FROM autopost_posts
        WHERE status = 'published'
        ORDER BY published_at DESC NULLS LAST, id DESC
        LIMIT :limit OFFSET :offset
    """), {"limit": limit, "offset": offset})).mappings().all()

    items = []
    for row in rows:
        image_url = None
        if row["image_path"]:
            image_url = f"{settings.PUBLIC_SITE_URL}/static/ig/post-{row['post_number']}.jpg"
        items.append({
            "id": row["id"],
            "number": row["post_number"],
            "text": row["content"] or "",
            "image_url": image_url,
            "published_at": row["published_at"].isoformat() if row["published_at"] else None,
        })
    return {"items": items, "has_more": len(items) == limit}
