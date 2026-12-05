import asyncio
import sys

sys.path.insert(0, "/app")
from app.services import site_knowledge  # noqa: E402

QUESTIONS = [
    "Сколько записей можно иметь одновременно?",
    "Сколько стоит пакет из 9 занятий с инструктором?",
    "Какие данные о клиенте вы собираете и как вы их защищаете?",
    "Где проходит экзамен и какие документы нужно взять с собой?",
    "Что показывает личный кабинет — карта навыков, динамика, оценки?",
]

for q in QUESTIONS:
    pages, matched, top = site_knowledge.select_pages(q)
    print("=" * 70)
    print("ВОПРОС:", q)
    print("matched:", matched, "top_score:", round(top, 3))
    for page in pages:
        print("   ->", page["url"], "|", page["title"])
