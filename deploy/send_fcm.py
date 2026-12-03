#!/usr/bin/env python3
"""Отправка FCM-уведомления без сторонних SDK.

Использование:
  python3 send_fcm.py "Заголовок" "Текст" [topic]
По умолчанию topic=all — все устройства, подписанные на рассылку.
Ключ сервисного аккаунта: /opt/nomad/deploy/secrets/firebase-service-account.json
"""
import base64
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

SA_PATH = os.environ.get(
    "FIREBASE_SERVICE_ACCOUNT",
    "/opt/nomad/deploy/secrets/firebase-service-account.json",
)


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def access_token(sa: dict) -> str:
    now = int(time.time())
    header = {"alg": "RS256", "typ": "JWT"}
    claims = {
        "iss": sa["client_email"],
        "scope": "https://www.googleapis.com/auth/firebase.messaging",
        "aud": "https://oauth2.googleapis.com/token",
        "iat": now,
        "exp": now + 3600,
    }
    signing_input = f"{b64(json.dumps(header, separators=(',', ':')).encode())}." \
                    f"{b64(json.dumps(claims, separators=(',', ':')).encode())}"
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
    assertion = f"{signing_input}.{b64(signature)}"
    body = urllib.parse.urlencode({
        "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
        "assertion": assertion,
    }).encode()
    req = urllib.request.Request(
        "https://oauth2.googleapis.com/token",
        data=body,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read())["access_token"]


def send(title: str, text: str, topic: str = "all") -> dict:
    with open(SA_PATH, encoding="utf-8") as f:
        sa = json.load(f)
    token = access_token(sa)
    payload = {
        "message": {
            "topic": topic,
            "notification": {"title": title, "body": text},
            "android": {
                "priority": "high",
                "notification": {"sound": "default"},
            },
        }
    }
    req = urllib.request.Request(
        f"https://fcm.googleapis.com/v1/projects/{sa['project_id']}/messages:send",
        data=json.dumps(payload).encode(),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json; charset=utf-8",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read())


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("usage: send_fcm.py TITLE TEXT [TOPIC]", file=sys.stderr)
        raise SystemExit(2)
    print(json.dumps(send(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "all"), ensure_ascii=False))
