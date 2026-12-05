"""Знания о школе GREENTIME для ИИ-помощника.

Два источника:
  1. Справочник (FACTS) — цифры и условия: цены, пакеты, инструкторы, машины,
     контакты, часы работы, адрес. Собирается из базы и констант проекта.
  2. Тексты страниц сайта — читаются из той же папки, которую отдаёт клиенту
     nginx, поэтому помощник видит ровно те формулировки, которые видит человек.

Помощник не должен знать больше, чем есть в этих двух источниках.
"""
from __future__ import annotations

import html
import json
import re
import time
from pathlib import Path
from typing import Iterable

from sqlalchemy import select

from app.config import settings
from app.database import async_session
from app.models.models import Instructor, Package, Vehicle

SITE_ROOT = Path(settings.SITE_CONTENT_PATH)
CACHE_TTL_SECONDS = 60

# Русские страницы сайта. Ключ — адрес, значение — подсказки для подбора.
SITE_PAGES: dict[str, tuple[str, tuple[str, ...]]] = {
    "/": ("Главная: программы, цены, запись, инструкторы", (
        "записаться", "цена", "инструктор", "адрес", "телефон", "кабинет",
    )),
    "/avtodrom-pavlodar/": ("Площадка (автодром): упражнения и адрес", (
        "площадка", "автодром", "упражнение", "змейка", "парковка", "горка",
        "разворот", "экзаменационн", "старт", "остановка",
    )),
    "/avtoinstruktor-pavlodar/": ("Автоинструктор: как проходит занятие и как выбрать инструктора", (
        "инструктор", "автоинструктор", "выбрать", "как проходит", "плюсы", "минусы",
    )),
    "/avtomat-i-mehanika/": ("Автомат или механика: сравнение коробок", (
        "автомат", "механика", "акпп", "мкпп", "коробк", "сцеплен",
    )),
    "/ceny/": ("Цены: стоимость часа, скидки, пакеты, калькулятор", (
        "цена", "стоимост", "цены", "скидк", "пакет", "калькулятор", "оплат",
        "₸", "тенге", "дешевле", "рассрочк",
    )),
    "/drift-control/": ("Дрифт и контраварийная подготовка: форматы, цены, запись", (
        "дрифт", "контраварийн", "занос", "закрытая площадка", "e36", "bmw",
    )),
    "/kontr-avariynoe-i-drift/": ("Контраварийная подготовка и дрифт: условия и запись", (
        "контраварийн", "дрифт", "своей машине", "техническ", "запись",
    )),
    "/kak-poluchit-prava/": ("Как получить права: теория, документы, экзамен", (
        "права", "теори", "автошкол", "документ", "экзамен", "закон", "обучени",
    )),
    "/obuchenie-vozhdeniyu-s-nulya/": ("Обучение вождению с нуля: первое занятие", (
        "с нуля", "начинающ", "перв", "педал", "посадк", "коробк",
    )),
    "/payment/": ("Оплата, перенос и возврат: правила и сроки", (
        "оплат", "перенос", "отмен", "возврат", "не пришл", "отменя", "перенес",
        "предоплат", "наличн", "kaspi", "погод", "болезн",
    )),
    "/podgotovka-k-ekzamenu/": ("Подготовка к экзамену: упражнения, город, чек-лист", (
        "экзамен", "готовност", "чек-лист", "упражнени", "площадк", "город",
        "сколько занятий", "минимум",
    )),
    "/privacy/": ("Конфиденциальность: какие данные собираем", (
        "данные", "конфиденциальн", "персональн", "cookie", "паспорт", "карт",
        "защит", "хран",
    )),
    "/profile.html": ("Личный кабинет: код доступа, карта навыков, оценки", (
        "личный кабинет", "кабинет", "код", "навык", "оценк", "карта", "динамик",
        "прогресс", "истори",
    )),
    "/terms/": ("Условия: запись, отмена, правила", (
        "услови", "заявк", "правил", "трезв", "подтвержд", "оферт",
    )),
    "/vozhdenie-po-gorodu/": ("Городская практика: цена, маршрут, запись", (
        "город", "маршрут", "поток", "перестроен", "рядност", "перекресток",
        "пешеход", "парковк",
    )),
}

# Синонимы: слово из вопроса -> слово, которое ищем в тексте страницы.
SYNONYMS: dict[str, tuple[str, ...]] = {
    "город": ("город", "городск", "в городе"),
    "владелец": ("владелец", "владельца"),
    "инструктор": ("инструктор",),
    "цена": ("цена", "стоимост", "₸", "тенге"),
    "цены": ("цена", "стоимост", "₸", "тенге"),
    "стоимость": ("стоимост", "цена", "₸"),
    "скидка": ("скидк", "дешевле", "дешевле на"),
    "пакет": ("пакет", "пакеты"),
    "оплата": ("оплат", "платёж", "каспи", "наличн"),
    "отмена": ("отмен", "отмени", "отмена"),
    "перенос": ("перенос", "перенес", "перенести"),
    "возврат": ("возврат", "возвращ", "вернут"),
    "экзамен": ("экзамен", "экзаменацион"),
    "теория": ("теори", "билет"),
    "документ": ("документ", "удостоверен"),
    "автошкола": ("автошкол",),
    "права": ("прав", "водительск"),
    "кабинет": ("кабинет", "личн"),
    "оценка": ("оценк", "оцени"),
    "навык": ("навык",),
    "дрифт": ("дрифт", "занос"),
    "контраварийная": ("контраварийн",),
    "машина": ("автомобил", "cobalt", "cobalt", "машин"),
    "автомобиль": ("автомобил", "cobalt"),
    "механика": ("механик", "мкпп"),
    "автомат": ("автомат", "акпп"),
    "рассрочка": ("рассрочк", "частями"),
    "приложение": ("приложени",),
    "запись": ("запис",),
    "записаться": ("запис",),
    "адрес": ("дюсембин", "адрес"),
    "телефон": ("телефон",),
    "чат": ("чат",),
    "бот": ("бот", "telegram"),
}

_page_cache: dict[str, object] = {"at": 0.0, "pages": {}}


def _strip_html(raw: str) -> str:
    raw = re.sub(r"<script.*?</script>", " ", raw, flags=re.S | re.I)
    raw = re.sub(r"<style.*?</style>", " ", raw, flags=re.S | re.I)
    raw = re.sub(r"<!--.*?-->", " ", raw, flags=re.S)
    raw = re.sub(r"<[^>]+>", "\n", raw)
    text = html.unescape(raw)
    lines = [l.strip() for l in text.split("\n")]
    # Меню, кнопки и подписи короче 30 символов — это навигация, а не содержание.
    # Строки с суммами оставляем: они часть содержания.
    kept = [l for l in lines if len(l) >= 30 or "₸" in l or "тенге" in l.lower()]
    text = "\n".join(kept)
    text = re.sub(r"[ \t\xa0]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n", text)
    return text.strip()


def _page_file(url: str) -> Path | None:
    if url == "/":
        return SITE_ROOT / "index.html"
    if url.endswith(".html"):
        return SITE_ROOT / url.lstrip("/")
    return SITE_ROOT / url.strip("/") / "index.html"


def _load_pages() -> dict[str, dict]:
    now = time.time()
    if now - float(_page_cache.get("at", 0.0)) < CACHE_TTL_SECONDS and _page_cache.get("pages"):
        return _page_cache["pages"]  # type: ignore[return-value]
    pages: dict[str, dict] = {}
    for url, (title, hints) in SITE_PAGES.items():
        path = _page_file(url)
        if not path or not path.is_file():
            continue
        try:
            raw = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        text = _strip_html(raw)
        # Хвост страницы (футер) повторяется на всех страницах — убираем,
        # чтобы не путать с содержимым конкретной страницы.
        marker = "Расскажите, чего вам хочется достичь"
        if marker in text:
            text = text.split(marker)[0]
        pages[url] = {
            "url": url,
            "title": title,
            "hints": hints,
            "text": text,
            "tokens": set(re.findall(r"[а-яёa-z0-9]{3,}", text.lower())),
        }
    _page_cache["at"] = now
    _page_cache["pages"] = pages
    return pages


def _question_tokens(question: str) -> list[str]:
    tokens = re.findall(r"[а-яёa-z0-9]{3,}", question.lower())
    expanded: list[str] = []
    for token in tokens:
        expanded.append(token)
        for synonym in SYNONYMS.get(token, ()):  # noqa: PERF401
            expanded.extend(re.findall(r"[а-яёa-z0-9]{3,}", synonym))
    return expanded


def _score_page(question: str, page: dict) -> float:
    tokens = _question_tokens(question)
    if not tokens:
        return 0.0
    page_tokens = page["tokens"]
    title_tokens = set(re.findall(r"[а-яёa-z0-9]{3,}", page["title"].lower()))
    score = 0.0
    for token in tokens:
        if token in title_tokens:
            score += 3.0
        elif token in page_tokens:
            score += 1.0
        for hint in page["hints"]:
            if token in hint:
                score += 2.0
                break
    return score / max(len(tokens), 1)


def select_pages(question: str, limit: int = 3) -> tuple[list[dict], bool, float]:
    """Отбирает релевантные страницы.

    Возвращает (страницы, есть_содержание_по_теме, лучший_score).
    Если по теме ничего не нашлось — содержания нет, и честный ответ
    «на сайте этого нет» будет правильным.
    """
    pages = _load_pages()
    scored = []
    for url, page in pages.items():
        score = _score_page(question, page)
        if score > 0.02:
            scored.append((score, page))
    scored.sort(key=lambda pair: -pair[0])
    if not scored:
        # Ничего не подошло — отдаём главную и цены, чтобы не молчать.
        fallback = [pages[url] for url in ("/", "/ceny/") if url in pages]
        return fallback, False, 0.0
    top = scored[0][0]
    matched = top >= 0.12
    return [page for _, page in scored[:limit]], matched, top


def _compact_text(text: str, limit: int = 9000) -> str:
    if len(text) <= limit:
        return text
    return text[:limit].rsplit("\n", 1)[0] + "\n…"


async def build_reference() -> dict:
    """Справочник: цифры и условия из базы и констант проекта."""
    packages: list[dict] = []
    instructors: list[dict] = []
    vehicles: list[dict] = []
    try:
        async with async_session() as session:
            package_rows = (await session.execute(
                select(Package).where(Package.is_active.is_(True)).order_by(Package.price)
            )).scalars().all()
            # Одинаковые записи в базе (три пакета по 55 000 ₸) — это дубли.
            # Клиенту показываем один вариант, без цены: на сайте пакетов нет.
            seen_packages: set[tuple[str, int]] = set()
            for row in package_rows:
                key = (row.name, row.sessions_count)
                if key in seen_packages:
                    continue
                seen_packages.add(key)
                packages.append({
                    "name": row.name,
                    "sessions_count": row.sessions_count,
                    "published_on_site": False,
                    "note": (
                        "на сайте такого пакета нет и его цена на сайте не опубликована; "
                        "название дано только чтобы не выдумывать. Цену называет администратор."
                    ),
                })
            instructor_rows = (await session.execute(
                select(Instructor).where(Instructor.is_active.is_(True)).order_by(Instructor.name)
            )).scalars().all()
            instructors = [
                {
                    "name": row.name,
                    "transmission": row.transmission,
                    "experience_years": row.experience_years,
                    "rating": row.rating,
                }
                for row in instructor_rows
            ]
            vehicle_rows = (await session.execute(
                select(Vehicle).where(Vehicle.is_under_repair.is_(False)).order_by(Vehicle.name)
            )).scalars().all()
            vehicles = [
                {"name": row.name, "transmission": row.transmission}
                for row in vehicle_rows
            ]
    except Exception:  # noqa: BLE001 - база недоступна — справочник без этих данных
        pass

    return {
        "prices": {
            "lesson_with_instructor_kzt": 7000,
            "lesson_with_owner_kzt": 10000,
            "city_practice_kzt": 10000,
            "city_practice_who": "только владелец школы, не инструктор",
            "drift_kzt": 45000,
            "drift_format": "2 часа, закрытая площадка",
            "contr_avariynoe_kzt": 72000,
            "contr_avariynoe_format": "6 часов, разбитых на 2–3 занятия за 2–3 дня",
        },
        "lesson_duration_minutes": 60,
        "lesson_includes": ["учебный автомобиль", "инструктор", "топливо", "разбор ошибок"],
        "car": "Chevrolet Cobalt, механика и автомат, коробка выбирается при записи",
        "discounts": {
            "every_third_lesson_in_package_kzt": 500,
            "off_peak_extra_kzt": 500,
            "off_peak_hours": "08:00–11:00 и 17:00–21:00",
            "package_example": "9 занятий с инструктором = 61 500 ₸, в свободное время = 60 000 ₸",
            "referral_kzt": 1000,
            "referral_note": "1 000 ₸ пришедшему по ссылке и 1 000 ₸ пригласившему, по одному разу",
        },
        "payment": {
            "methods": "наличные или Kaspi QR",
            "order": "порядок (до или после) согласуется при записи",
            "drift_and_contr_avariynoe": "оплачиваются полностью до первого занятия",
        },
        "cancel_rules": {
            "client_no_show": "если не пришли без предупреждения — оплаченные часы не переносятся и не возвращаются",
            "school_cancels": "болезнь инструктора, погода, поломка машины, состояние площадки — оплата переносится или возвращается",
            "how": "через бота в разделе «Мои записи» или через администратора, лучше заранее",
        },
        "limits": {
            "max_active_bookings": 2,
            "max_bookings_per_day": 2,
        },
        "contacts": {
            "phone_and_whatsapp": settings.PHONE,
            "drift_phone_and_whatsapp": "+7 747 565 50 04",
            "telegram_bot": "@green_time_drive_bot",
            "address": "учебная площадка: Братьев Дюсембиновых, 5, Павлодар",
        },
        "working_hours": "ежедневно с 8:00 до 22:00, включая выходные и праздники",
        "theory_and_documents": (
            "теорию, оформление документов и программу обучения даёт автошкола; "
            "GREENTIME даёт практику вождения. Теория проходится в личном кабинете курсанта. "
            "Документ об окончании выдаёт автошкола, GREENTIME такой документ не выдаёт."
        ),
        "exam": (
            "экзамен включает площадку и город, требования устанавливает уполномоченный орган; "
            "мы даём практику и честную оценку готовности, гарантировать сдачу нельзя. "
            "Ориентир — минимум 9 занятий."
        ),
        "packages": packages,
        "site_packages": (
            "на сайте готовых пакетов нет: пакет собирается калькулятором на странице «Цены» — "
            "выбираешь количество занятий и сразу видишь сумму. Цена пакета считается так: "
            "каждое следующее занятие на 500 ₸ дешевле"
        ),
        "instructors": instructors,
        "vehicles": vehicles,
        "personal_cabinet": (
            "личный кабинет ученика: код выдаётся после записи, там карта навыков, динамика, "
            "история занятий и оценки инструктора, а также теория и регистрация курсанта"
        ),
        "season": (
            "зимой занятия идут как обычные, с усиленным акцентом на торможение, дистанцию "
            "и сцепление с дорогой; отдельной услуги «зимнее вождение» нет"
        ),
        "own_car": (
            "на обычных занятиях используются только машины школы; на дрифте и контраварийной "
            "подготовке можно приехать на своей машине — инструктор сначала оценит её состояние"
        ),
        "drift_and_contr_avariynoe": (
            "дрифт: 45 000 ₸ за 2 часа на закрытой площадке; контраварийная подготовка: 72 000 ₸ "
            "за 6 часов, 2–3 занятия за 2–3 дня; инструктор — владелец школы; закрытая площадка "
            "с разметкой и машина BMW E36 школы либо своя машина после оценки; запись через "
            "WhatsApp или телефон +7 747 565 50 04"
        ),
        "privacy": (
            "собираем минимум данных — только чтобы связаться и подтвердить запись; "
            "не продаём и не передаём; паспортные данные и номера карт не спрашиваем; "
            "cookie — только для работы сайта и обезличенной статистики"
        ),
        "calculator": {
            "base_price_kzt": 7000,
            "step_discount_kzt": 500,
            "note": (
                "на сайте есть калькулятор пакета: выбираешь количество занятий и сразу "
                "видишь сумму. Правило скидки: каждое третье занятие в пакете на 500 ₸ "
                "дешевле, в свободное время (08:00–11:00 и 17:00–21:00) ещё на 500 ₸. "
                "Точную итоговую сумму считает калькулятор на странице «Цены» и "
                "подтверждает администратор — называть свою сумму не нужно."
            ),
        },
    }


# Темы, которых на сайте действительно нет. Честный отказ по ним — правильный
# ответ, и модель не должна за это наказываться.
ABSENT_TOPICS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("номиналы подарочных сертификатов", ("номинал", "сертификат")),
    ("рассрочка или оплата частями", ("рассрочк", "частями")),
    ("мобильное приложение", ("мобильн", "приложени")),
    ("точное место и время экзамена в ЦОН", ("где проходит экзамен", "место экзамена", "цон")),
    ("документ об окончании обучения", ("документ об окончании", "документ об обучении")),
)


def _absence_expected(question: str) -> str:
    """Возвращает название темы, которой на сайте нет, иначе пустую строку."""
    lowered = question.lower()
    for title, markers in ABSENT_TOPICS:
        if any(marker in lowered for marker in markers):
            return title
    return ""


async def build_context(question: str, limit: int = 3) -> dict:
    """Полный контекст для модели: справочник + релевантные страницы сайта."""
    reference = await build_reference()
    pages, matched, top_score = select_pages(question, limit=limit)
    page_blocks = [
        {
            "url": page["url"],
            "title": page["title"],
            "text": _compact_text(page["text"]),
        }
        for page in pages
    ]
    return {
        "reference": reference,
        "pages": page_blocks,
        "topic_found_on_site": matched,
        "topic_score": round(top_score, 3),
        "absence_expected": _absence_expected(question),
    }


def full_site_text(limit_per_page: int = 20000) -> str:
    """Весь текст сайта целиком, прочитанный с диска прямо сейчас.

    Кэш страниц намеренно не используется: любая правка страницы видна
    уже в следующем вопросе клиента.
    """
    blocks: list[str] = []
    for url, (title, _hints) in SITE_PAGES.items():
        path = _page_file(url)
        if not path or not path.is_file():
            continue
        try:
            raw = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        text = _strip_html(raw)
        # Футер повторяется на всех страницах — не путаем его с содержимым.
        marker = "Расскажите, чего вам хочется достичь"
        if marker in text:
            text = text.split(marker)[0]
        blocks.append(f"### {url} — {title}\n{_compact_text(text, limit_per_page)}")
    return "\n\n".join(blocks)


def calculator_modes() -> list[dict]:
    """Форматы калькулятора, прочитанные из страницы «Цены»."""
    path = SITE_ROOT / "ceny" / "index.html"
    raw = path.read_text(encoding="utf-8", errors="replace")
    modes: list[dict] = []
    for tag in re.findall(r'<button[^>]*class="[^"]*pkg-mode[^"]*"[^>]*>', raw):
        def attr(name: str, default: str) -> str:
            found = re.search(name + '="([^"]*)"', tag)
            return found.group(1) if found else default
        modes.append({
            "label": attr("data-label", ""),
            "price": int(attr("data-price", "7000")),
            "max": int(attr("data-max", "21")),
            "has_time": attr("data-time", "1") != "0",
            "step": int(attr("data-step", "500")),
        })
    return modes


def calculator_context() -> tuple[str, set[int]]:
    """Правило расчёта пакета и все возможные суммы — из калькулятора сайта.

    Читаем 실제 кнопки калькулятора на странице «Цены»: цены, скидки и лимиты
    берутся оттуда, поэтому правка на сайте сразу меняет и правило для бота.
    """
    raw_modes = calculator_modes()
    modes = [(m["label"], m["price"], m["max"], m["has_time"], m["step"]) for m in raw_modes]

    totals: set[int] = set()
    lines = [
        "Правило расчёта пакета — точно как калькулятор на странице «Цены»:",
        "сумма = цена занятия × число занятий − число полных троек × (скидка на каждое третье занятие + 500 ₸ за свободное время, если время начала до 12:00 или с 17:00). Расчёт предварительный, администратор подтверждает время и стоимость.",
    ]
    for label, price, max_count, has_time, step in modes:
        lines.append(
            f"{label}: занятие {price} ₸, скидка {step} ₸ на каждое третье, максимум {max_count} занятий" +
            (", время влияет на цену." if has_time else ", время на цену не влияет.")
        )
        for count in range(1, max_count + 1):
            blocks = count // 3
            bonuses = [0, 500] if has_time else [0]
            for bonus in bonuses:
                totals.add(price * count - blocks * (step + bonus))
    return chr(10).join(lines), totals
