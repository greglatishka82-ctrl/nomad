"""Реферальные скидки как талоны.

Один талон = 1 000 ₸ на одно занятие. Талонов может быть много, но за одно
занятие списывается только один. Старое поле clients.referral_discount_available
держим синхронным, чтобы прежний код и админка не разъехались.
"""

from datetime import datetime

from sqlalchemy import text

REFERRAL_DISCOUNT = 1000


async def ensure_wallet_table(db) -> None:
    await db.execute(text("""
        CREATE TABLE IF NOT EXISTS referral_wallet (
            client_id INTEGER PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
            tickets INTEGER NOT NULL DEFAULT 0,
            updated_at TIMESTAMP
        )
    """))


async def get_tickets(db, client_id: int) -> int:
    await ensure_wallet_table(db)
    value = (await db.execute(
        text("SELECT tickets FROM referral_wallet WHERE client_id = :cid"),
        {"cid": client_id},
    )).scalar()
    return int(value or 0)


async def _sync_flag(db, client_id: int) -> None:
    await db.execute(text("""
        UPDATE clients SET referral_discount_available = (COALESCE((
            SELECT tickets FROM referral_wallet WHERE client_id = :cid), 0) > 0)
        WHERE id = :cid
    """), {"cid": client_id})


async def add_tickets(db, client_id: int, amount: int = 1) -> int:
    await ensure_wallet_table(db)
    await db.execute(text("""
        INSERT INTO referral_wallet(client_id, tickets, updated_at)
        VALUES (:cid, :amount, :now)
        ON CONFLICT (client_id) DO UPDATE SET
            tickets = referral_wallet.tickets + EXCLUDED.tickets,
            updated_at = EXCLUDED.updated_at
    """), {"cid": client_id, "amount": amount, "now": datetime.utcnow()})
    await _sync_flag(db, client_id)
    return await get_tickets(db, client_id)


async def spend_ticket(db, client_id: int) -> bool:
    """Списывает один талон. Возвращает False, если талонов не было."""
    await ensure_wallet_table(db)
    updated = (await db.execute(text("""
        UPDATE referral_wallet SET tickets = tickets - 1, updated_at = :now
        WHERE client_id = :cid AND tickets > 0
    """), {"cid": client_id, "now": datetime.utcnow()})).rowcount
    await _sync_flag(db, client_id)
    return bool(updated)


async def has_completed_lesson(db, client_id: int) -> bool:
    """Право давать ссылку: у клиента есть хотя бы одно пройденное занятие."""
    return bool((await db.execute(
        text("SELECT 1 FROM bookings WHERE client_id = :cid AND status = 'completed' LIMIT 1"),
        {"cid": client_id},
    )).scalar())
