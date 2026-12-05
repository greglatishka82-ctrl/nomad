#!/usr/bin/env bash
# Проверка инструкторского бота после правки instructor_handlers.py.
# Использование: check_instructor_bot.sh [--no-restart]
set -uo pipefail

FILE=/opt/nomad/backend/app/bot/instructor_handlers.py
MAIN=greentime-bot-worker-1
RESTART=1
[ "${1:-}" = "--no-restart" ] && RESTART=0
FAIL=0

echo "1/4 Синтаксис"
python3 - "$FILE" <<'PY' || { echo "   FAIL: syntax"; exit 1; }
import sys
src = open(sys.argv[1], encoding="utf-8").read()
compile(src, sys.argv[1], "exec")
print("   OK")
PY

if [ "$RESTART" = "1" ]; then
  echo "2/4 Перезапуск"
  docker restart "$MAIN" >/dev/null || { echo "   FAIL: restart"; exit 1; }
  echo "   OK"
  echo "3/4 Ожидание polling"
  ok=0
  for i in $(seq 1 40); do
    if docker logs --since 2m "$MAIN" 2>&1 | grep -q "Run polling"; then ok=1; break; fi
    sleep 1
  done
  if [ "$ok" = "1" ]; then echo "   $MAIN: OK"; else echo "   $MAIN: FAIL (no polling)"; FAIL=1; fi
else
  echo "2/4 Перезапуск: пропущен (--no-restart)"
  echo "3/4 Состояние контейнера"
  st=$(docker ps --filter "name=$MAIN" --format '{{.Status}}')
  case "$st" in Up*) echo "   $MAIN: $st" ;; *) echo "   $MAIN: FAIL ($st)"; FAIL=1 ;; esac
fi

echo "4/4 Модуль, клавиатура и логи"
if ! docker exec -i "$MAIN" python - <<'PY'
import sys
import app.bot.instructor_handlers as ih
rows = {b.text for row in ih.INSTRUCTOR_KEYBOARD.keyboard for b in row}
required = {"📅 Сегодня", "📆 Завтра", "🗓️ Вся неделя", "На площадке", "Ушел с площадки"}
missing = required - rows
if missing:
    print("   MISSING BUTTONS:", sorted(missing)); sys.exit(1)
for name in ("_set_bookings_availability", "_show_bookings_v2", "_ui2_card_payload", "_ui2_render_card"):
    if not hasattr(ih, name):
        print("   MISSING FUNCTION:", name); sys.exit(1)
if not ih._UI2:
    print("   UI2 IS OFF"); sys.exit(1)
if ih._TEST_MODE:
    print("   TEST MODE IS ON"); sys.exit(1)
import asyncio
from sqlalchemy import select
from app.database import async_session
from app.models.models import Booking

async def _render_check():
    async with async_session() as db:
        bid = (await db.execute(select(Booking.id).order_by(Booking.id.desc()).limit(1))).scalar()
    if not bid:
        print("   render: no bookings, skipped"); return
    payload = await ih._ui2_card_payload(bid)
    if not payload:
        print("   render FAIL: no payload"); sys.exit(1)
    text = ih._ui2_card_text(*payload)
    if "Статус:" not in text:
        print("   render FAIL: bad text"); sys.exit(1)
    print("   render OK (booking %s)" % bid)

asyncio.run(_render_check())
print("   module OK (ui2=%s test=%s)" % (ih._UI2, ih._TEST_MODE))
PY
then
  echo "   FAIL"; FAIL=1
fi
if docker logs --since 10m "$MAIN" 2>&1 | grep -qiE "traceback|critical"; then
  echo "   FAIL (error in log)"; FAIL=1
else
  echo "   logs clean"
fi

if [ "$FAIL" -eq 0 ]; then echo "RESULT: OK"; else echo "RESULT: FAIL"; fi
exit "$FAIL"
