"""Новый режим ИИ-помощника: отвечает по страницам сайта и справочнику.

Старый режим (Groq + 15 вопросов из базы) остаётся доступен по флагу
CHAT_MODE=faq, но по умолчанию не используется: в нём часть ответов
не соответствует сайту.
"""
from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Optional

from app.config import settings
from app.services import nvidia_provider, site_knowledge

logger = logging.getLogger(__name__)

POLICY_PATH = Path(__file__).with_name("landing_chat_policy_v3.md")
_HISTORY_LIMIT = 6


def _build_system_prompt(context: dict) -> str:
    policy = POLICY_PATH.read_text(encoding="utf-8")
    return (
        f"{policy}\n\n"
        f"REFERENCE:\n{json.dumps(context['reference'], ensure_ascii=False)}\n\n"
        f"PAGES:\n{json.dumps(context['pages'], ensure_ascii=False)}"
    )


def _history_messages(history: Optional[list], message: str) -> list[dict]:
    messages: list[dict] = []
    for item in (history or [])[-_HISTORY_LIMIT:]:
        if not isinstance(item, dict):
            continue
        role, content = item.get("role"), item.get("content")
        if role in ("user", "assistant") and content:
            messages.append({"role": role, "content": str(content)[:1200]})
    if not messages or messages[-1]["role"] != "user" or messages[-1]["content"] != message:
        messages.append({"role": "user", "content": message})
    return messages


async def chat_answer(message: str, history: Optional[list] = None) -> str:
    history_messages = _history_messages(history, message)

    # Первый проход: три лучшие страницы по теме вопроса.
    context = await site_knowledge.build_context(message)
    messages = [{"role": "system", "content": _build_system_prompt(context)}] + history_messages
    reply, model = await nvidia_provider.call_chain(messages, context, message)
    if reply:
        logger.info("Chat answered by %s", model)
        return reply

    # Второй проход: отдаём больше страниц — тема могла быть не в первой тройке.
    logger.info("Chat: первый проход без ответа, расширяем подборку страниц")
    wide_context = await site_knowledge.build_context(message, limit=7)
    wide_messages = [
        {"role": "system", "content": _build_system_prompt(wide_context)}
    ] + history_messages
    reply, model = await nvidia_provider.call_chain(wide_messages, wide_context, message)
    if reply:
        logger.info("Chat answered by %s (wide pages)", model)
        return reply

    logger.warning("Chat: ни одна модель не ответила")
    return (
        "Извините, не удалось получить точный ответ по вашему вопросу. "
        f"Напишите в WhatsApp или позвоните: {settings.PHONE}. "
        f"Также можно записаться через Telegram-бота {settings.TELEGRAM_BOT_URL}."
    )
