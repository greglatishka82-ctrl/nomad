import asyncio
import base64
import email.utils
import json
import os
import subprocess
import tempfile
import time

import httpx
from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import text

from app.database import async_session, get_db
from app.routers.admin import check_session

router = APIRouter(prefix="/api/admin/site-traffic", tags=["site-traffic"])

YANDEX_SOURCE_NAMES = {
    "Direct traffic": "Прямые заходы",
    "Internal traffic": "Внутренние переходы",
    "Link traffic": "Переходы по ссылкам",
    "Search engine traffic": "Поисковые системы",
    "Messenger traffic": "Мессенджеры",
    "Social network traffic": "Соцсети",
    "Advertising traffic": "Реклама",
    "Email traffic": "Email",
    "Recommendation traffic": "Рекомендации",
    "Saved page traffic": "Закладки",
    "Undefined": "Не определено",
}
YANDEX_DEVICE_NAMES = {
    "PC": "Компьютеры",
    "Smartphones": "Смартфоны",
    "Tablets": "Планшеты",
    "TV": "Телевизоры",
    "Game consoles": "Игровые консоли",
}
GOOGLE_SOURCE_NAMES = {
    "(direct)": "Прямые заходы",
    "(not set)": "Не определено",
    "google": "Google",
    "yandex": "Яндекс",
    "instagram": "Instagram",
    "telegram": "Telegram",
    "whatsapp": "WhatsApp",
    "2gis": "2ГИС",
}
GOOGLE_DEVICE_NAMES = {
    "desktop": "Компьютеры",
    "mobile": "Смартфоны",
    "tablet": "Планшеты",
    "smart tv": "Телевизоры",
    "console": "Игровые консоли",
}


def _int(value) -> int:
    try:
        return int(round(float(value or 0)))
    except (TypeError, ValueError):
        return 0


async def _yandex_report(days: int) -> dict:
    token = (os.getenv("YANDEX_METRIKA_TOKEN") or "").strip()
    counter = (os.getenv("YANDEX_METRIKA_COUNTER_ID") or "114750567").strip()
    if not token:
        return {"available": False, "error": "Не задан токен Яндекс Метрики"}

    url = "https://api-metrika.yandex.net/stat/v1/data"
    headers = {"Authorization": f"OAuth {token}"}
    date1 = f"{days}daysAgo"
    date2 = "today"

    async def fetch(params: dict) -> dict:
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.get(url, params=params, headers=headers)
            response.raise_for_status()
            return response.json()

    base = {"id": counter, "date1": date1, "date2": date2}
    try:
        totals_data, daily_data, sources_data, pages_data, devices_data = await asyncio.gather(
            fetch({**base, "metrics": "ym:s:visits,ym:s:users,ym:s:pageviews", "limit": 1}),
            fetch(
                {
                    **base,
                    "metrics": "ym:s:visits,ym:s:users,ym:s:pageviews",
                    "dimensions": "ym:s:date",
                    "sort": "ym:s:date",
                    "limit": 400,
                }
            ),
            fetch(
                {
                    **base,
                    "metrics": "ym:s:visits",
                    "dimensions": "ym:s:lastTrafficSource",
                    "sort": "-ym:s:visits",
                    "limit": 12,
                }
            ),
            fetch(
                {
                    **base,
                    "metrics": "ym:s:pageviews",
                    "dimensions": "ym:s:startURLPath",
                    "sort": "-ym:s:pageviews",
                    "limit": 15,
                }
            ),
            fetch(
                {
                    **base,
                    "metrics": "ym:s:visits",
                    "dimensions": "ym:s:deviceCategory",
                    "sort": "-ym:s:visits",
                    "limit": 10,
                }
            ),
        )
    except Exception as exc:
        return {
            "available": False,
            "error": f"Яндекс Метрика не ответила: {str(exc)[:180]}",
        }

    totals = totals_data.get("totals") or [0, 0, 0]
    daily = []
    for row in daily_data.get("data") or []:
        values = row.get("metrics") or [0, 0, 0]
        daily.append(
            {
                "day": (row.get("dimensions") or [{}])[0].get("name", ""),
                "visits": _int(values[0] if len(values) > 0 else 0),
                "users": _int(values[1] if len(values) > 1 else 0),
                "views": _int(values[2] if len(values) > 2 else 0),
            }
        )

    def rows(data: dict, names: dict | None = None) -> list[dict]:
        result = []
        for row in data.get("data") or []:
            dimensions = row.get("dimensions") or [{}]
            metrics = row.get("metrics") or [0]
            name = dimensions[0].get("name", "")
            result.append(
                {
                    "name": (names or {}).get(name, name),
                    "value": _int(metrics[0] if metrics else 0),
                }
            )
        return result

    return {
        "available": True,
        "totals": {
            "visits": _int(totals[0] if len(totals) > 0 else 0),
            "users": _int(totals[1] if len(totals) > 1 else 0),
            "views": _int(totals[2] if len(totals) > 2 else 0),
        },
        "daily": daily,
        "sources": rows(sources_data, YANDEX_SOURCE_NAMES),
        "pages": rows(pages_data),
        "devices": rows(devices_data, YANDEX_DEVICE_NAMES),
    }


_google_token_cache = {"token": "", "expires_at": 0.0}
_google_token_lock = asyncio.Lock()


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


async def _google_access_token() -> str:
    if _google_token_cache["token"] and _google_token_cache["expires_at"] > time.time() + 60:
        return _google_token_cache["token"]

    async with _google_token_lock:
        if _google_token_cache["token"] and _google_token_cache["expires_at"] > time.time() + 60:
            return _google_token_cache["token"]

        credentials_path = (
            os.getenv("GOOGLE_ANALYTICS_CREDENTIALS") or "/secrets/google-analytics.json"
        )
        with open(credentials_path, encoding="utf-8") as handle:
            credentials = json.load(handle)

        # Google проверяет время выпуска JWT. Берём время с сервера Google,
        # чтобы не зависеть от часов контейнера.
        now = time.time()
        try:
            async with httpx.AsyncClient(timeout=10) as client:
                response = await client.get("https://www.google.com")
                now = email.utils.parsedate_to_datetime(response.headers["date"]).timestamp()
        except Exception:
            pass

        header = {"alg": "RS256", "typ": "JWT"}
        claims = {
            "iss": credentials["client_email"],
            "scope": "https://www.googleapis.com/auth/analytics.readonly",
            "aud": credentials["token_uri"],
            "iat": int(now) - 60,
            "exp": int(now) + 3300,
        }
        signing_input = (
            f"{_b64url(json.dumps(header, separators=(',', ':')).encode())}."
            f"{_b64url(json.dumps(claims, separators=(',', ':')).encode())}"
        )

        with tempfile.NamedTemporaryFile(
            "w", suffix=".pem", delete=False, encoding="utf-8"
        ) as pem:
            pem.write(credentials["private_key"])
            pem_path = pem.name

        try:
            process = subprocess.run(
                ["openssl", "dgst", "-sha256", "-sign", pem_path],
                input=signing_input.encode(),
                capture_output=True,
                check=True,
            )
        finally:
            os.unlink(pem_path)

        assertion = signing_input + "." + _b64url(process.stdout)
        async with httpx.AsyncClient(timeout=25) as client:
            response = await client.post(
                credentials["token_uri"],
                data={
                    "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                    "assertion": assertion,
                },
            )
            response.raise_for_status()
            payload = response.json()

        token = payload["access_token"]
        _google_token_cache["token"] = token
        _google_token_cache["expires_at"] = time.time() + int(payload.get("expires_in", 3600))
        return token


async def _google_report(days: int) -> dict:
    property_id = (os.getenv("GOOGLE_ANALYTICS_PROPERTY_ID") or "").strip()
    if not property_id:
        return {"available": False, "error": "Не задан ID ресурса Google Analytics"}

    try:
        token = await _google_access_token()
    except Exception as exc:
        return {
            "available": False,
            "error": f"Google Analytics не ответил: {str(exc)[:180]}",
        }

    url = f"https://analyticsdata.googleapis.com/v1beta/properties/{property_id}:runReport"
    headers = {"Authorization": f"Bearer {token}"}
    date_range = {"startDate": f"{days}daysAgo", "endDate": "today"}

    async def report(body: dict) -> dict:
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.post(url, headers=headers, json=body)
            response.raise_for_status()
            return response.json()

    try:
        totals_data, daily_data, sources_data, pages_data, devices_data = await asyncio.gather(
            report(
                {
                    "dateRanges": [date_range],
                    "metrics": [
                        {"name": "sessions"},
                        {"name": "totalUsers"},
                        {"name": "screenPageViews"},
                    ],
                }
            ),
            report(
                {
                    "dateRanges": [date_range],
                    "dimensions": [{"name": "date"}],
                    "metrics": [
                        {"name": "sessions"},
                        {"name": "totalUsers"},
                        {"name": "screenPageViews"},
                    ],
                    "orderBys": [{"dimension": {"dimensionName": "date"}}],
                    "limit": 400,
                }
            ),
            report(
                {
                    "dateRanges": [date_range],
                    "dimensions": [{"name": "sessionSource"}],
                    "metrics": [{"name": "sessions"}],
                    "orderBys": [{"metric": {"metricName": "sessions"}, "desc": True}],
                    "limit": 12,
                }
            ),
            report(
                {
                    "dateRanges": [date_range],
                    "dimensions": [{"name": "pagePath"}],
                    "metrics": [{"name": "screenPageViews"}],
                    "orderBys": [
                        {"metric": {"metricName": "screenPageViews"}, "desc": True}
                    ],
                    "limit": 15,
                }
            ),
            report(
                {
                    "dateRanges": [date_range],
                    "dimensions": [{"name": "deviceCategory"}],
                    "metrics": [{"name": "sessions"}],
                    "orderBys": [{"metric": {"metricName": "sessions"}, "desc": True}],
                    "limit": 10,
                }
            ),
        )
    except Exception as exc:
        return {
            "available": False,
            "error": f"Google Analytics не ответил: {str(exc)[:180]}",
        }

    totals_row = (totals_data.get("rows") or [{}])[0]
    totals_values = [
        item.get("value") for item in (totals_row.get("metricValues") or [])
    ]
    daily = []
    for row in daily_data.get("rows") or []:
        dimensions = row.get("dimensionValues") or [{}]
        values = [item.get("value") for item in (row.get("metricValues") or [])]
        raw_day = dimensions[0].get("value", "")
        day = f"{raw_day[:4]}-{raw_day[4:6]}-{raw_day[6:8]}" if len(raw_day) == 8 else raw_day
        daily.append(
            {
                "day": day,
                "visits": _int(values[0] if len(values) > 0 else 0),
                "users": _int(values[1] if len(values) > 1 else 0),
                "views": _int(values[2] if len(values) > 2 else 0),
            }
        )

    def rows(data: dict, names: dict | None = None) -> list[dict]:
        result = []
        for row in data.get("rows") or []:
            dimensions = row.get("dimensionValues") or [{}]
            metrics = [item.get("value") for item in (row.get("metricValues") or [])]
            name = dimensions[0].get("value", "")
            result.append(
                {
                    "name": (names or {}).get(name, name),
                    "value": _int(metrics[0] if metrics else 0),
                }
            )
        return result

    return {
        "available": True,
        "totals": {
            "visits": _int(totals_values[0] if len(totals_values) > 0 else 0),
            "users": _int(totals_values[1] if len(totals_values) > 1 else 0),
            "views": _int(totals_values[2] if len(totals_values) > 2 else 0),
        },
        "daily": daily,
        "sources": rows(sources_data, GOOGLE_SOURCE_NAMES),
        "pages": rows(pages_data),
        "devices": rows(devices_data, GOOGLE_DEVICE_NAMES),
    }


@router.get("/overview")
async def overview(
    request: Request,
    days: int = Query(30, ge=1, le=365),
    db=Depends(get_db),
):
    await check_session(request, Response(), db)
    async with async_session() as db:
        where = "created_at >= now() - (:days * interval '1 day')"
        async def rows(sql: str):
            return [
                dict(row._mapping)
                for row in (await db.execute(text(sql), {"days": days})).all()
            ]

        totals = (
            await rows(
                f"""SELECT count(*) FILTER (WHERE kind='pageview') AS views,count(DISTINCT visitor) FILTER (WHERE kind='pageview') AS visitors,count(DISTINCT session_id) FILTER (WHERE kind='pageview') AS sessions,count(*) FILTER (WHERE kind='click' AND target='whatsapp') AS whatsapp,count(*) FILTER (WHERE kind='click' AND target='telegram') AS telegram,coalesce(sum(value) FILTER (WHERE kind='heartbeat'),0) AS active_seconds FROM site_traffic_events WHERE {where} AND path != '/direct'"""
            )
        )[0]

        async def groups(column: str, cond: str = "kind='pageview'"):
            return await rows(
                f"SELECT coalesce(nullif({column},''),'direct') AS name,count(*) AS count,count(DISTINCT session_id) AS sessions FROM site_traffic_events WHERE {where} AND {cond} GROUP BY 1 ORDER BY count DESC LIMIT 20"
            )

        sources = await rows(
            f"""WITH events AS (SELECT *,lower(coalesce(nullif(source,''),nullif(referrer,''),'direct')) AS raw_source FROM site_traffic_events WHERE {where} AND path != '/direct'), normalized AS (SELECT *, CASE WHEN raw_source LIKE '%2gis%' THEN '2gis' WHEN raw_source LIKE '%instagram%' OR raw_source='ig' THEN 'instagram' WHEN raw_source LIKE '%yandex%' OR raw_source LIKE '%ya.ru%' THEN 'yandex' WHEN raw_source LIKE '%tiktok%' THEN 'tiktok' WHEN raw_source LIKE '%google%' THEN 'google' WHEN raw_source LIKE '%telegram%' OR raw_source='t.me' THEN 'telegram' WHEN raw_source LIKE '%whatsapp%' OR raw_source='wa.me' THEN 'whatsapp' ELSE raw_source END AS normalized_source FROM events) SELECT normalized_source AS name,count(DISTINCT session_id) FILTER (WHERE kind='pageview') AS sessions,count(*) FILTER (WHERE kind='click' AND target='whatsapp') AS whatsapp,count(*) FILTER (WHERE kind='click' AND target='telegram') AS telegram FROM normalized GROUP BY 1 ORDER BY sessions DESC LIMIT 30"""
        )
        daily = await rows(
            f"""SELECT to_char(created_at AT TIME ZONE 'Asia/Almaty','YYYY-MM-DD') AS day,count(DISTINCT visitor) AS visitors,count(DISTINCT session_id) AS sessions,count(*) AS views FROM site_traffic_events WHERE {where} AND kind='pageview' GROUP BY 1 ORDER BY 1"""
        )
        clicks = await rows(
            f"""SELECT label,target,count(*) AS count FROM site_traffic_events WHERE {where} AND kind='click' AND path NOT IN ('/direct','/profile.html') GROUP BY 1,2 ORDER BY count DESC LIMIT 30"""
        )
        cabinet = (
            await rows(
                f"""SELECT count(*) FILTER (WHERE kind='click') AS clicks,count(DISTINCT session_id) FILTER (WHERE kind='click') AS sessions,count(*) FILTER (WHERE kind='click' AND target='whatsapp') AS whatsapp,count(*) FILTER (WHERE kind='click' AND target='telegram') AS telegram,count(*) FILTER (WHERE kind='click' AND (label='Карточка: Telegram' OR label='Карточка: WhatsApp' OR label='Карточка: Instagram' OR label LIKE 'Карточка: Поделиться%')) AS share FROM site_traffic_events WHERE {where} AND path='/profile.html'"""
            )
        )[0]
        clicks_cabinet = await rows(
            f"""SELECT label,target,count(*) AS count FROM site_traffic_events WHERE {where} AND kind='click' AND path='/profile.html' GROUP BY 1,2 ORDER BY count DESC LIMIT 50"""
        )
        scroll = await rows(
            f"""SELECT value,count(DISTINCT session_id) AS sessions FROM site_traffic_events WHERE {where} AND kind='scroll' GROUP BY 1 ORDER BY 1"""
        )
        device = await groups("device")
        browser = await groups("browser")
        os = await groups("os")
        screen = await groups("screen")
        language = await groups("language")
        pages = await groups("path")

    return {
        "totals": totals,
        "daily": daily,
        "sources": sources,
        "device": device,
        "browser": browser,
        "os": os,
        "screen": screen,
        "language": language,
        "pages": pages,
        "clicks": clicks,
        "clicks_cabinet": clicks_cabinet,
        "cabinet": cabinet,
        "scroll": scroll,
    }


@router.get("/yandex")
async def yandex(
    request: Request,
    days: int = Query(30, ge=1, le=365),
    db=Depends(get_db),
):
    await check_session(request, Response(), db)
    return await _yandex_report(days)


@router.get("/google")
async def google(
    request: Request,
    days: int = Query(30, ge=1, le=365),
    db=Depends(get_db),
):
    await check_session(request, Response(), db)
    return await _google_report(days)
