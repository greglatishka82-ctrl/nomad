"""Отправка push через Firebase Cloud Messaging (FCM HTTP v1).

Токены устройств хранятся в таблице mobile_push_tokens. OneSignal больше
не используется: приложение получает FCM-токен и присылает его на сервер.
"""
import base64
import json
import logging
import os
import subprocess
import tempfile
import time

import httpx
from sqlalchemy import text

from app.database import async_session

logger = logging.getLogger(__name__)

SA_PATH = os.environ.get(
    "FIREBASE_SERVICE_ACCOUNT",
    "/secrets/firebase-service-account.json",
)


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _access_token(sa: dict) -> str:
    now = int(time.time())
    header = {"alg": "RS256", "typ": "JWT"}
    claims = {
        "iss": sa["client_email"],
        "scope": "https://www.googleapis.com/auth/firebase.messaging",
        "aud": "https://oauth2.googleapis.com/token",
        "iat": now,
        "exp": now + 3600,
    }
    signing_input = (
        f"{_b64(json.dumps(header, separators=(',', ':')).encode())}."
        f"{_b64(json.dumps(claims, separators=(',', ':')).encode())}"
    )
    with tempfile.NamedTemporaryFile("w", suffix=".pem", delete=False) as f:
        f.write(sa["private_key"])
        key_path = f.name
    try:
        signature = subprocess.check_output(
            ["openssl", "dgst", "-sha256", "-sign", key_path],
            input=signing_input.encode(),
        )
    finally:
        os.unlink(key_path)
    assertion = f"{signing_input}.{_b64(signature)}"
    resp = httpx.post(
        "https://oauth2.googleapis.com/token",
        data={
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": assertion,
        },
        timeout=20,
    )
    resp.raise_for_status()
    return resp.json()["access_token"]


async def _send_to_tokens(
    tokens: list[str],
    title: str,
    body: str,
    data: dict | None = None,
) -> int:
    if not tokens:
        return 0
    try:
        with open(SA_PATH, encoding="utf-8") as f:
            sa = json.load(f)
    except Exception as e:
        logger.warning("FCM service account not available: %s", e)
        return 0

    try:
        access_token = _access_token(sa)
    except Exception as e:
        logger.error("FCM access token error: %s", e)
        return 0

    sent = 0
    async with httpx.AsyncClient(timeout=20.0) as client:
        for device_token in tokens:
            payload = {
                "message": {
                    "token": device_token,
                    "notification": {"title": title, "body": body},
                    "android": {
                        "priority": "high",
                        "notification": {
                            "channel_id": "greentime_push",
                            "sound": "default",
                        },
                    },
                    "data": {k: str(v) for k, v in (data or {}).items()},
                }
            }
            try:
                resp = await client.post(
                    f"https://fcm.googleapis.com/v1/projects/{sa['project_id']}/messages:send",
                    headers={
                        "Authorization": f"Bearer {access_token}",
                        "Content-Type": "application/json; charset=utf-8",
                    },
                    json=payload,
                )
                if resp.status_code == 200:
                    sent += 1
                else:
                    logger.warning(
                        "FCM push failed: HTTP %s %s",
                        resp.status_code, resp.text[:200],
                    )
            except Exception as e:
                logger.error("FCM push exception: %s", e)
    return sent


async def send_push_to_user(
    user_id: int,
    title: str,
    body: str,
    data: dict | None = None,
) -> bool:
    """Отправляет push на все FCM-токены клиента."""
    async with async_session() as db:
        tokens = (await db.execute(text(
            "SELECT token FROM mobile_push_tokens WHERE client_id = :client_id"
        ), {"client_id": user_id})).scalars().all()
    if not tokens:
        logger.info("No FCM tokens for user %s", user_id)
        return False
    return await _send_to_tokens(list(tokens), title, body, data) > 0


async def send_push_to_all(
    title: str,
    body: str,
    data: dict | None = None,
) -> int:
    """Отправляет push на все зарегистрированные устройства."""
    async with async_session() as db:
        tokens = (await db.execute(text(
            "SELECT DISTINCT token FROM mobile_push_tokens"
        ))).scalars().all()
    return await _send_to_tokens(list(tokens), title, body, data)
