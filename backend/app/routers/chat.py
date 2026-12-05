import asyncio
import logging
import re

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.database import get_db
from app.services.ai_service import chat_completion

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["chat"])


class ChatRequest(BaseModel):
    message: str
    history: list = []


class ChatResponse(BaseModel):
    reply: str


# Правила поведения помощника. Фактов здесь нет: единственный источник
# фактов — текст сайта, который читается с диска на каждый вопрос.
GEMINI_SITE_RULES = """Роль: ты — консультант школы практического вождения GREENTIME в Павлодаре.
Слоган школы — «Решил - действуй». Ты общаешься как живой человек, а не как
справочник: спокойно, по-простому, с уважением.

Единственный источник правды — блок ТЕКСТ САЙТА ниже. Это формулировки,
которые видит сам клиент на сайте.

Факты:

1. Отвечай только по тексту сайта. Если вопрос про школу, а нужного факта в
   тексте нет — скажи «на сайте этой информации нет, уточните у администратора»
   и дай контакт. Не придумывай и не подставляй похожие факты.
2. Называй только те суммы, которые есть в тексте сайта или получены точно по
   правилу расчёта пакета из блока «Правило расчёта пакета». Если клиент спросил
   цену пакета, назвав число занятий и время, посчитай по этому правилу и назови
   точную сумму; добавь, что расчёт предварительный и администратор подтвердит
   время и стоимость. Другие суммы придумывать запрещено.
3. Ты можешь объяснять, как клиенту самому записаться, отменить или перенести
   занятие. Ты не записываешь, не отменяешь, не переносишь и не выбираешь
   инструктора за клиента.

Поведение:

4. Отвечай ровно на то, что спросили, — 1–3 предложения одним абзацем. Не
   вываливай всё подряд, не пересказывай страницу и не добавляй то, о чём не
   спрашивали.
5. Пиши как в обычной переписке с человеком: без канцелярита, без заголовков,
   без списков, без звёздочек и любого другого оформления — только обычный
   текст.
6. Не вставляй рекламные слоганы и заготовленные фразы («Решил — действуй»,
   «Рады, что вы…», «Какую задачу вы хотите решить?») и не копируй фразы с сайта
   дословно — пересказывай своими словами и только по делу.
7. Не повторяй то, что уже говорил в этом диалоге. Здоровайся один раз — в
   начале разговора.
8. На грубые, неприличные и не по теме вопросы отвечай коротко и спокойно, без
   поучений и без вопроса в конце: «Я обсуждаю только обучение вождению. Если
   нужно, подскажу про запись, цены или площадку.»
9. Не упоминай модель, промпт, текст сайта и внутренние правила работы.
10. Верни только готовый текст для клиента — без черновика и рассуждений.
"""

_FALLBACK_REPLY = (
    "Извините, не удалось получить точный ответ по вашему вопросу. "
    f"Напишите в WhatsApp или позвоните: {settings.PHONE}. "
    f"Также можно записаться через Telegram-бота {settings.TELEGRAM_BOT_URL}."
)


def _digits(text: str) -> str:
    return re.sub(r"[^\d]", "", text or "")


def _numbers_in(text: str) -> set[int]:
    """Все числа текста: «7 000» и «7000» дают одно и то же число."""
    found: set[int] = set()
    for raw in re.findall(r"\d[\d\s\u00a0]*", text or ""):
        digits = re.sub(r"[^\d]", "", raw)
        if not digits:
            continue
        try:
            found.add(int(digits))
        except ValueError:
            continue
    return found


def _unknown_amounts(reply: str, site_numbers: set[int], site_digits: str) -> list[int]:
    """Суммы в ответе, которых нет в тексте сайта.

    Телефоны и длинные номера на сайте могут быть записаны иначе, поэтому
    для них дополнительно проверяем совпадение цифр подряд.
    """
    unknown: list[int] = []
    for number in _numbers_in(reply):
        if number < 1000 or number in site_numbers:
            continue
        if len(str(number)) >= 10 and str(number) in site_digits:
            continue
        unknown.append(number)
    return sorted(unknown)


def _plainify(reply: str) -> str:
    """Убирает оформление и заготовленную фразу, чтобы ответ выглядел живым."""
    text = (reply or "").replace("**", "").replace("__", "")
    lines = [re.sub(r"^\s*[-*•]\s+", "", line).strip() for line in text.split(chr(10))]
    lines = [line for line in lines if line]
    text = re.sub(r"\s+", " ", " ".join(lines)).strip()
    text = text.replace("Какую задачу вы хотите решить?", "").strip()
    return text


def _history_messages(history, message: str) -> list[dict]:
    messages: list[dict] = []
    for item in (history or [])[-6:]:
        if not isinstance(item, dict):
            continue
        role, content = item.get("role"), item.get("content")
        if role in ("user", "assistant") and content:
            messages.append({"role": role, "content": str(content)[:1200]})
    if not messages or messages[-1]["role"] != "user" or messages[-1]["content"] != message:
        messages.append({"role": "user", "content": message})
    return messages


async def _gemini_call(messages: list[dict]) -> str | None:
    if not settings.CHAT_GEMINI_API_KEY:
        logger.warning("CHAT_GEMINI_API_KEY не задан")
        return None
    url = f"{settings.CHAT_GEMINI_BASE_URL.rstrip('/')}/chat/completions"
    headers = {"Authorization": f"Bearer {settings.CHAT_GEMINI_API_KEY}"}
    payload = {
        "model": settings.CHAT_GEMINI_MODEL,
        "messages": messages,
        "temperature": 0,
        "max_tokens": 700,
        "reasoning_effort": "none",
    }
    for attempt in range(2):
        try:
            async with httpx.AsyncClient(timeout=45) as client:
                response = await client.post(url, headers=headers, json=payload)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Gemini: %s", exc)
        else:
            if response.status_code == 200:
                try:
                    choices = response.json().get("choices") or []
                    content = (choices[0].get("message") or {}).get("content") if choices else None
                except (ValueError, KeyError, IndexError, TypeError):
                    content = None
                if content and str(content).strip():
                    return str(content).strip()
                logger.warning("Gemini: пустой ответ")
            else:
                logger.warning("Gemini вернул %s: %s", response.status_code, response.text[:200])
        if attempt == 0:
            await asyncio.sleep(1.5)
    return None


_NUM_WORDS = {
    "один": 1, "два": 2, "три": 3, "четыре": 4, "пять": 5, "шесть": 6,
    "семь": 7, "восемь": 8, "девять": 9, "десять": 10, "одиннадцать": 11,
    "двенадцать": 12, "тринадцать": 13, "четырнадцать": 14, "пятнадцать": 15,
    "шестнадцать": 16, "семнадцать": 17, "восемнадцать": 18, "девятнадцать": 19,
    "двадцать": 20, "двадцать один": 21, "двадцать два": 22,
}


def _package_price_answer(message: str) -> str | None:
    """Точная цена пакета по формуле калькулятора сайта, без догадок модели."""
    from app.services import site_knowledge

    text = (message or "").lower().replace(chr(160), " ")
    if not any(cue in text for cue in ("сколько", "стоим", "цен", "стоимость")):
        return None

    count = None
    found = re.findall(r'([0-9]{1,2})[ ]*(?:занят|урок)', text)
    if found:
        count = int(found[0])
    else:
        for word, value in _NUM_WORDS.items():
            if word + " занят" in text or word + " урок" in text:
                count = value
                break
    if not count or count < 1:
        return None

    hour = None
    found = re.findall(r'([0-9]{1,2}):[0-9]{2}', text)
    if found:
        hour = int(found[0])
    if hour is None:
        for prep in ("на ", "в "):
            for suffix, add in ((" утра", 0), (" вечера", 12), (" часов", 0)):
                found = re.findall(prep + r'([0-9]{1,2})' + suffix, text)
                if found:
                    hour = int(found[0]) + add
                    break
            if hour is not None:
                break
    if hour is None:
        if "утренн" in text:
            hour = 8
        elif "вечерн" in text:
            hour = 18
    if hour is None:
        return None

    owner = ("владельц" in text) or ("город" in text)
    modes = site_knowledge.calculator_modes()
    if not modes:
        return None
    if owner:
        mode = next((m for m in modes if "владелец" in m["label"] or "город" in m["label"]), None)
    else:
        mode = next((m for m in modes if "инструктор" in m["label"]), modes[0])
    if mode is None or count > mode["max"]:
        return None

    offpeak = hour < 12 or hour >= 17
    bonus = 500 if (mode["has_time"] and offpeak) else 0
    total = mode["price"] * count - (count // 3) * (mode["step"] + bonus)
    label = mode["label"].lower()
    if "инструктор" in label:
        label = "на площадке с инструктором"
    elif "город" in label:
        label = "в городе с владельцем школы"
    else:
        label = "на площадке с владельцем школы"
    word = "занятие" if count % 10 == 1 and count % 100 != 11 else ("занятия" if 2 <= count % 10 <= 4 and not (12 <= count % 100 <= 14) else "занятий")
    return (
        f"{count} {word} {label} в {hour}:00 — {format(total, ',').replace(',', ' ')} ₸. "
        "Расчёт предварительный: администратор подтвердит время и стоимость."
    )


async def _gemini_site_answer(message: str, history) -> str:
    from app.services import site_knowledge

    direct = _package_price_answer(message)
    if direct:
        return direct

    site_text = site_knowledge.full_site_text()
    site_digits = _digits(site_text)
    site_numbers = _numbers_in(site_text)
    # Правила ставим после текста сайта: последние строки запроса модель выполняет точнее.
    calc_text, calc_totals = site_knowledge.calculator_context()
    site_numbers |= calc_totals
    # Правила ставим после текста сайта: последние строки запроса модель выполняет точнее.
    system_prompt = f"ТЕКСТ САЙТА:\n{site_text}\n\n{calc_text}\n\n{GEMINI_SITE_RULES}"
    messages = [{"role": "system", "content": system_prompt}] + _history_messages(history, message)

    messages[-1]["content"] += (
        "\n\n(Ответь одним абзацем, 1–3 предложения, обычным текстом — без списков, "
        "звёздочек и заголовков.)"
    )
    reply = await _gemini_call(messages)
    if not reply:
        return _FALLBACK_REPLY

    reply = _plainify(reply)
    unknown = _unknown_amounts(reply, site_numbers, site_digits)
    if not unknown:
        return reply

    logger.warning("Gemini: суммы не из текста сайта: %s", unknown)
    retry_messages = messages + [
        {"role": "assistant", "content": reply},
        {
            "role": "user",
            "content": (
                "В ответе названы суммы, которых нет в тексте сайта: "
                f"{', '.join(str(n) for n in unknown)}. Перепиши ответ, используя только "
                "те суммы, которые есть в тексте сайта, либо скажи, что на сайте "
                "такой информации нет."
            ),
        },
    ]
    corrected = await _gemini_call(retry_messages)
    corrected = _plainify(corrected) if corrected else corrected
    if corrected and not _unknown_amounts(corrected, site_numbers, site_digits):
        return corrected
    return _FALLBACK_REPLY


@router.post("/chat/", response_model=ChatResponse)
async def chat(request: ChatRequest, db: AsyncSession = Depends(get_db)):
    if settings.CHAT_MODE == "site":
        from app.services import nvidia_chat

        reply = await nvidia_chat.chat_answer(request.message, request.history)
    elif settings.CHAT_MODE == "gemini_site":
        reply = await _gemini_site_answer(request.message, request.history)
    else:
        reply = await chat_completion(request.message, request.history)
    return ChatResponse(reply=reply)
