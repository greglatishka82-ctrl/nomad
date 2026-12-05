"""Провайдер NVIDIA для ИИ-помощника: OpenAI-совместимый API, цепочка моделей.

Цепочка: основная модель → резервная → аварийная. Следующая модель
используется, если предыдущая ошиблась, не уложилась в время, ответила
отказом там, где ответ есть, или назвала сумму, которой нет в источниках.
"""
from __future__ import annotations

import logging
import re
from typing import Optional

import httpx

from app.config import settings

logger = logging.getLogger(__name__)

# Фразы отказа: ответ «не знаю» вместо ответа.
REFUSAL_MARKERS = (
    "уточните у администратора",
    "нет точной информации",
    "нет точных сведений",
    "нет опубликованной информации",
    "не опубликовано",
    "нет информации",
    "нет подтверждённой информации",
    "у нас нет информации",
)

# Ответ «на сайте этого нет» — честный, его не отклоняем.
HONEST_ABSENCE_MARKERS = (
    "на сайте нет",
    "на сайте такого",
    "на сайте не указано",
    "не опубликован",
    "не опубликовано",
    "на сайте такой информации нет",
)


def _numbers_in(text: str) -> set[int]:
    found: set[int] = set()
    for raw in re.findall(r"\d[\d\s ]*", text or ""):
        digits = re.sub(r"[^\d]", "", raw)
        if digits:
            try:
                found.add(int(digits))
            except ValueError:
                continue
    return found


def _all_numbers(value) -> set[int]:
    numbers: set[int] = set()
    if isinstance(value, bool):
        return numbers
    if isinstance(value, (int, float)):
        numbers.add(int(value))
    elif isinstance(value, str):
        numbers |= _numbers_in(value)
    elif isinstance(value, dict):
        for item in value.values():
            numbers |= _all_numbers(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            numbers |= _all_numbers(item)
    return numbers


def _calculator_amounts() -> set[int]:
    """Суммы, которые калькулятор на сайте может показать.

    Инструктор: 7 000 ₸ за занятие, каждое следующее в пакете на 500 ₸ дешевле.
    Владелец: 10 000 ₸ за занятие, каждое третье в пакете на 1 000 ₸ дешевле.
    """
    amounts: set[int] = set()
    for count in range(1, 31):
        # Калькулятор: каждое следующее занятие дешевле на 500 ₸.
        amounts.add(7000 * count - 500 * (count - 1))
        # Текст страницы «Цены»: каждое третье занятие дешевле на 500 ₸.
        amounts.add(7000 * count - 500 * (count // 3))
        # С владельцем школы: каждое третье занятие дешевле на 1 000 ₸.
        amounts.add(10000 * count - 1000 * (count // 3))
        # С владельцем в свободное время: каждое третье на 1 000, остальные на 500.
        amounts.add(10000 * count - 1000 * (count // 3) - 500 * max(0, (count - 1) // 3))
    return amounts


def assess_reply(reply: str, question: str, context: dict) -> tuple[bool, str]:
    """Проверяет ответ на типовые дефекты. Возвращает (годен, причина)."""
    if not reply or not reply.strip():
        return False, "пустой ответ"

    lowered = reply.lower()
    pages = context.get("pages") or []
    reference = context.get("reference") or {}

    refusal = next((marker for marker in REFUSAL_MARKERS if marker in lowered), None)
    honest = any(marker in lowered for marker in HONEST_ABSENCE_MARKERS)
    topic_found = bool(context.get("topic_found_on_site"))
    absence_expected = context.get("absence_expected") or ""
    if refusal and not honest:
        # Отказ оправдан, только когда этой темы на сайте действительно нет.
        if absence_expected:
            return True, f"честный отказ: темы «{absence_expected}» на сайте нет"
        if topic_found:
            return False, f"отказ вместо ответа, хотя тема есть на сайте ({refusal})"
        return True, "честный отказ: темы нет на сайте"

    allowed = _all_numbers(reference)
    for page in pages:
        allowed |= _numbers_in(page.get("text", ""))
    allowed |= _calculator_amounts()
    mentioned = _numbers_in(reply)
    unknown = {number for number in mentioned if number >= 1000 and number not in allowed}
    if unknown:
        return False, f"названы суммы, которых нет в источниках: {sorted(unknown)}"

    # Суммы из записей, которых нет на сайте, выдавать как опубликованные нельзя.
    unpublished: set[int] = set()
    for package in reference.get("packages") or []:
        if isinstance(package, dict) and package.get("published_on_site") is False:
            price = package.get("price_kzt")
            if isinstance(price, (int, float)):
                unpublished.add(int(price))
    leaked = {number for number in mentioned if number in unpublished}
    if leaked:
        return False, f"названа сумма, которой нет на сайте: {sorted(leaked)}"

    question_lower = question.lower()
    if "город" in question_lower:
        if "10 000" not in reply and "10000" not in reply.replace(" ", "") and re.search(r"7\s*000", reply):
            return False, "городская практика названа по цене обычного занятия"

    if len(reply.strip()) < 20:
        return False, "ответ слишком короткий"

    return True, "ok"


async def call_model(model: str, messages: list, timeout: float) -> Optional[str]:
    if not settings.NVIDIA_API_KEY:
        return None
    url = f"{settings.NVIDIA_BASE_URL.rstrip('/')}/chat/completions"
    headers = {"Authorization": f"Bearer {settings.NVIDIA_API_KEY}"}
    max_tokens = settings.NVIDIA_MAX_TOKENS
    for attempt in range(2):
        payload = {
            "model": model,
            "messages": messages,
            "temperature": 0.0,
            "max_tokens": max_tokens,
            "stream": False,
        }
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                response = await client.post(url, headers=headers, json=payload)
        except httpx.TimeoutException:
            logger.warning("NVIDIA %s: timeout after %ss", model, timeout)
            return None
        except Exception as exc:  # noqa: BLE001
            logger.warning("NVIDIA %s: %s", model, exc)
            return None
        if response.status_code != 200:
            logger.warning("NVIDIA %s returned %s: %s", model, response.status_code, response.text[:200])
            return None
        try:
            payload_json = response.json()
            choices = payload_json.get("choices") or []
            message = choices[0].get("message", {}) if choices else {}
            content = message.get("content")
            reasoning = message.get("reasoning_content") or ""
            finish = choices[0].get("finish_reason") if choices else None
        except (ValueError, KeyError, IndexError, TypeError):
            return None
        if content and str(content).strip():
            return str(content).strip()
        # Модель потратила лимит на рассуждение и не выдала текст — пробуем
        # ещё раз с увеличенным лимитом.
        logger.warning(
            "NVIDIA %s: пустой ответ (finish=%s, reasoning=%s симв.) — повтор с лимитом %s",
            model, finish, len(reasoning), max_tokens * 2,
        )
        if attempt == 0:
            max_tokens *= 2
            continue
        return None
    return None


async def call_chain(messages: list, context: dict, question: str) -> tuple[Optional[str], Optional[str]]:
    """Перебирает модели цепочки. Возвращает (ответ, модель)."""
    chain = [item.strip() for item in settings.NVIDIA_MODEL_CHAIN.split(",") if item.strip()]
    if not chain:
        return None, None
    last_reason = "нет моделей в цепочке"
    for model in chain:
        try:
            reply = await call_model(model, messages, settings.NVIDIA_TIMEOUT_SECONDS)
        except Exception as exc:  # noqa: BLE001
            logger.warning("NVIDIA %s: непредвиденная ошибка %s", model, exc)
            reply = None
        if not reply:
            last_reason = "модель не ответила"
            continue
        ok, reason = assess_reply(reply, question, context)
        if ok:
            logger.info("NVIDIA %s: ответ принят", model)
            return reply, model
        last_reason = reason
        logger.warning("NVIDIA %s: ответ отклонён — %s", model, reason)
    logger.warning("NVIDIA: ни одна модель не дала приемлемый ответ (%s)", last_reason)
    return None, None
