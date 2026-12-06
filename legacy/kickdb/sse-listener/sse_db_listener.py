"""
SSE listener v2 — DB buffer mode.

On each KicksDB SSE price-change event:
  1. Dedup: skip if this product UUID was *successfully upserted* within
     --min-refetch-interval (default 12h). Failures do NOT start the 12h window.
  2. Cheap exists check on :3002 — known product with rawJson → skinny KickDB
     fetch (variants+prices+ids, no gallery/360). Unknown → full fetch once.
  3. POST payload to /api/kickdb/upsert (:3002), which writes SupplierVariant
     prices. priceOnly=true merges into existing rawJson (keeps gallery).

Do not mark a UUID "fetched" until upsert returns 200. Marking on enqueue/timeout
was dropping live StockX prices for 12h (Galaxus kept selling stale buy).

Usage:
    python3 sse_db_listener.py --topics price:stockx:ch \
        --upsert-url http://127.0.0.1:3002/api/kickdb/upsert

Env:
    KICKSDB_API_KEY         KicksDB API key
    KICKSDB_SSE_URL         SSE endpoint (default https://sse.kicks.dev/v1/stream)
    KICKSDB_SSE_TOPICS      default topics
    KICKDB_INTERNAL_TOKEN   shared secret forwarded to the upsert route
"""

import argparse
import json
import os
import queue
import sys
import threading
import time
import datetime
from pathlib import Path

import requests

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_SSE_URL = "https://sse.kicks.dev/v1/stream"
DEFAULT_TOPICS = os.environ.get("KICKSDB_SSE_TOPICS", "price:stockx:ch")
DEFAULT_UPSERT_URL = "http://127.0.0.1:3002/api/kickdb/upsert"
DEFAULT_REFETCH_INTERVAL = 1 * 3600  # 1h after successful upsert. Poll covers 48h/5d; SSE must not swallow the next ask move.
DEFAULT_WORKERS = 4
DEFAULT_QUEUE_SIZE = 1000
DEFAULT_UPSERT_TIMEOUT = 180
DEFAULT_UPSERT_RETRIES = 4
IN_FLIGHT_STALE_S = 600

LOG_FILE = BASE_DIR / "sse_db_listener.log"
LAST_EVENT_ID_FILE = BASE_DIR / "sse_db_last_event_id.txt"
UUID_CACHE_FILE = BASE_DIR / "sse_uuid_cache.jsonl"

KICKS_PRODUCT_URL = "https://api.kicks.dev/v3/stockx/products/{id}"
KICKS_FULL_PARAMS = {
    "currency": "CHF",
    "market": "CH",
    "display[variants]": "true",
    "display[traits]": "true",
    "display[identifiers]": "true",
    "display[prices]": "true",
    "display[gallery]": "true",
    "display[gallery_360]": "true",
}
# Known products: price tick only — skip heavy gallery/360 payloads.
KICKS_PRICE_PARAMS = {
    "currency": "CHF",
    "market": "CH",
    "display[variants]": "true",
    "display[traits]": "true",
    "display[identifiers]": "true",
    "display[prices]": "true",
}

_cache_lock = threading.Lock()
_uuid_cache = {}  # uuid -> last SUCCESSFUL upsert ts
_in_flight = {}  # uuid -> enqueue ts
_stats_lock = threading.Lock()
_stats = {
    "events": 0,
    "dedup_skips": 0,
    "in_flight_skips": 0,
    "queue_full": 0,
    "fetched": 0,
    "fetched_skinny": 0,
    "fetched_full": 0,
    "upserted": 0,
    "errors": 0,
    "upsert_retries": 0,
}


def log(msg):
    ts = datetime.datetime.now().isoformat(timespec="seconds")
    line = f"[{ts}] {msg}"
    print(line, flush=True)
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def bump(key, n=1):
    with _stats_lock:
        _stats[key] += n


def read_last_event_id():
    try:
        return LAST_EVENT_ID_FILE.read_text(encoding="utf-8").strip()
    except Exception:
        return ""


def write_last_event_id(event_id):
    tmp = str(LAST_EVENT_ID_FILE) + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(str(event_id))
        os.replace(tmp, LAST_EVENT_ID_FILE)
    except Exception:
        pass


def load_uuid_cache(min_interval):
    """Load cache and compact the file: keep only entries still inside the dedup window."""
    if not UUID_CACHE_FILE.exists():
        return
    cutoff = time.time() - min_interval
    try:
        with open(UUID_CACHE_FILE, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                ts = obj.get("lastFetchTs", 0)
                if ts >= cutoff:
                    _uuid_cache[obj["uuid"]] = ts
        tmp = str(UUID_CACHE_FILE) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            for uuid, ts in _uuid_cache.items():
                f.write(json.dumps({"uuid": uuid, "lastFetchTs": ts}) + "\n")
        os.replace(tmp, UUID_CACHE_FILE)
        log(f"uuid cache loaded: {len(_uuid_cache)} entries within {min_interval}s window")
    except Exception as e:
        log(f"cache load error: {e}")


def is_in_flight(uuid):
    with _cache_lock:
        ts = _in_flight.get(uuid)
        if ts is None:
            return False
        if time.time() - ts > IN_FLIGHT_STALE_S:
            _in_flight.pop(uuid, None)
            return False
        return True


def mark_in_flight(uuid):
    with _cache_lock:
        _in_flight[uuid] = time.time()


def clear_in_flight(uuid):
    with _cache_lock:
        _in_flight.pop(uuid, None)


def should_fetch(uuid, min_interval):
    if is_in_flight(uuid):
        return False
    with _cache_lock:
        ts = _uuid_cache.get(uuid)
        return ts is None or (time.time() - ts) >= min_interval


def mark_upserted(uuid):
    """Dedup window starts only after SupplierVariant actually wrote."""
    now = time.time()
    with _cache_lock:
        _uuid_cache[uuid] = now
        _in_flight.pop(uuid, None)
    try:
        with open(UUID_CACHE_FILE, "a", encoding="utf-8") as f:
            f.write(json.dumps({"uuid": uuid, "lastFetchTs": now}) + "\n")
    except Exception:
        pass


def derive_exists_url(upsert_url):
    if upsert_url.endswith("/upsert"):
        return upsert_url[: -len("/upsert")] + "/exists"
    return upsert_url.rstrip("/") + "/exists"


def auth_headers():
    headers = {}
    token = os.environ.get("KICKDB_INTERNAL_TOKEN", "").strip()
    if token:
        headers["x-internal-token"] = token
    return headers


def should_price_only(uuid, exists_url):
    """True when KickDBProduct already has rawJson — skinny KickDB fetch."""
    try:
        r = requests.get(
            exists_url,
            params={"id": uuid},
            headers=auth_headers(),
            timeout=5,
        )
        if r.status_code != 200:
            return False
        body = r.json()
        return bool(body.get("priceOnly"))
    except Exception:
        return False


def fetch_product(uuid, api_key, price_only):
    url = KICKS_PRODUCT_URL.format(id=uuid)
    params = KICKS_PRICE_PARAMS if price_only else KICKS_FULL_PARAMS
    try:
        r = requests.get(url, headers={"Authorization": api_key},
                         params=params, timeout=25)
        if r.status_code == 404:
            return None, "http_404"
        if r.status_code != 200:
            return None, f"http_{r.status_code}"
        body = r.json()
        if not body or not body.get("data"):
            return None, "empty_body"
        return body, None
    except requests.Timeout:
        return None, "timeout"
    except Exception as e:
        return None, f"error:{e}"


def upsert_to_db(payload, upsert_url, timeout_s, retries):
    headers = {"Content-Type": "application/json", **auth_headers()}
    last_err = None
    attempts = max(1, retries)
    for attempt in range(1, attempts + 1):
        try:
            r = requests.post(upsert_url, json=payload, timeout=timeout_s, headers=headers)
            if r.status_code == 200:
                body = {}
                try:
                    body = r.json()
                except Exception:
                    body = {}
                if body.get("ok", False):
                    return True, None
                last_err = f"http_200_not_ok:{r.text[:200]}"
            elif r.status_code in (429, 502, 503, 504):
                last_err = f"http_{r.status_code}:{r.text[:200]}"
                bump("upsert_retries")
                time.sleep(min(8, attempt * 2))
                continue
            else:
                return False, f"http_{r.status_code}:{r.text[:200]}"
        except Exception as e:
            last_err = f"error:{e}"
            bump("upsert_retries")
            time.sleep(min(8, attempt * 2))
            continue
        bump("upsert_retries")
        time.sleep(min(8, attempt * 2))
    return False, last_err


def worker_loop(q, api_key, upsert_url, exists_url, timeout_s, retries):
    while True:
        item = q.get()
        if item is None:
            q.task_done()
            return
        uuid, event_id = item
        try:
            price_only = should_price_only(uuid, exists_url)
            payload, err = fetch_product(uuid, api_key, price_only)
            if err:
                if err == "http_404":
                    ok, derr = upsert_to_db(
                        {"data": {"id": uuid}, "notFound": True},
                        upsert_url,
                        timeout_s,
                        retries,
                    )
                    if ok:
                        bump("upserted")
                        mark_upserted(uuid)
                    else:
                        bump("errors")
                        log(f"uuid={uuid} delist FAILED: {derr}")
                else:
                    bump("errors")
                    log(f"uuid={uuid} fetch error: {err}")
                continue
            bump("fetched")
            bump("fetched_skinny" if price_only else "fetched_full")
            data = payload.get("data", {})
            upsert_body = dict(payload)
            if price_only:
                upsert_body["priceOnly"] = True
            ok, err = upsert_to_db(upsert_body, upsert_url, timeout_s, retries)
            if ok:
                bump("upserted")
                mark_upserted(uuid)
            else:
                bump("errors")
                log(
                    f"uuid={uuid} slug={data.get('slug')} "
                    f"mode={'skinny' if price_only else 'full'} upsert FAILED: {err}"
                )
        except Exception as e:
            bump("errors")
            log(f"uuid={uuid} worker error: {e}")
        finally:
            clear_in_flight(uuid)
            q.task_done()


def parse_sse_stream(response):
    event_id = ""
    event_name = ""
    data_lines = []
    for raw in response.iter_lines(decode_unicode=True):
        if raw is None:
            continue
        line = raw.rstrip("\r")
        if line == "":
            if data_lines:
                data_str = "\n".join(data_lines)
                try:
                    yield event_id, event_name, json.loads(data_str)
                except json.JSONDecodeError:
                    yield event_id, event_name, {"_raw": data_str}
            event_id = ""
            event_name = ""
            data_lines = []
            continue
        if line.startswith("id:"):
            event_id = line[3:].strip()
        elif line.startswith("event:"):
            event_name = line[6:].strip()
        elif line.startswith("data:"):
            data_lines.append(line[5:].lstrip())


def enqueue_fetch(q, uuid, event_id):
    mark_in_flight(uuid)
    try:
        q.put_nowait((uuid, event_id))
        return True
    except queue.Full:
        clear_in_flight(uuid)
        bump("queue_full")
        return False


def stream_once(api_key, topics, q, min_interval, last_event_id):
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Topics": topics,
        "Accept": "text/event-stream",
    }
    if last_event_id:
        headers["Last-Event-ID"] = last_event_id

    log(f"Connecting SSE: topics={topics!r} last_event_id={last_event_id!r}")
    try:
        response = requests.get(
            os.environ.get("KICKSDB_SSE_URL", DEFAULT_SSE_URL),
            headers=headers,
            stream=True,
            timeout=(30, 600),
        )
    except Exception as e:
        log(f"SSE connect error: {e}")
        return False
    if response.status_code != 200:
        log(f"SSE HTTP {response.status_code}: {response.text[:200]}")
        response.close()
        return False

    log("SSE connected. Streaming...")
    connected = True
    last_stats = time.time()
    try:
        for event_id, _event_name, data in parse_sse_stream(response):
            if event_id:
                write_last_event_id(event_id)
            uuid = (data.get("product_id") or "").strip().lower()
            if not uuid:
                continue
            bump("events")
            if is_in_flight(uuid):
                bump("in_flight_skips")
            elif should_fetch(uuid, min_interval):
                if not enqueue_fetch(q, uuid, event_id):
                    log(f"uuid={uuid} queue full — will retry on next SSE event")
            else:
                bump("dedup_skips")

            if time.time() - last_stats >= 300:
                with _stats_lock:
                    snapshot = dict(_stats)
                log(f"stats: {snapshot} queue={q.qsize()} in_flight={len(_in_flight)}")
                last_stats = time.time()
    except Exception as e:
        log(f"SSE stream error: {e}")
        return connected
    finally:
        response.close()
    return True


def main():
    parser = argparse.ArgumentParser(description="KicksDB SSE listener -> DB buffer")
    parser.add_argument("--topics", default=DEFAULT_TOPICS)
    parser.add_argument("--upsert-url", default=DEFAULT_UPSERT_URL)
    parser.add_argument("--exists-url", default="", help="defaults from --upsert-url")
    parser.add_argument("--min-refetch-interval", type=int, default=DEFAULT_REFETCH_INTERVAL)
    parser.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    parser.add_argument("--queue-size", type=int, default=DEFAULT_QUEUE_SIZE)
    parser.add_argument("--upsert-timeout", type=int, default=DEFAULT_UPSERT_TIMEOUT)
    parser.add_argument("--upsert-retries", type=int, default=DEFAULT_UPSERT_RETRIES)
    parser.add_argument("--once", action="store_true", help="single stream attempt (no reconnect loop)")
    args = parser.parse_args()

    api_key = os.environ.get("KICKSDB_API_KEY", "").strip()
    if not api_key:
        print("KICKSDB_API_KEY env required", file=sys.stderr)
        return 2

    exists_url = (args.exists_url or derive_exists_url(args.upsert_url)).strip()
    load_uuid_cache(args.min_refetch_interval)

    q = queue.Queue(maxsize=max(1, args.queue_size))
    for _ in range(max(1, args.workers)):
        t = threading.Thread(
            target=worker_loop,
            args=(
                q,
                api_key,
                args.upsert_url,
                exists_url,
                args.upsert_timeout,
                args.upsert_retries,
            ),
            daemon=True,
        )
        t.start()

    log(
        "listener config "
        f"workers={args.workers} queue={args.queue_size} "
        f"upsert_timeout={args.upsert_timeout}s retries={args.upsert_retries} "
        f"min_refetch={args.min_refetch_interval}s "
        f"exists_url={exists_url}"
    )

    backoff = 1
    while True:
        ok = stream_once(api_key, args.topics, q, args.min_refetch_interval, read_last_event_id())
        if args.once:
            q.join()
            with _stats_lock:
                log(f"final stats: {_stats}")
            return 0
        backoff = 1 if ok else min(backoff * 2, 300)
        log(f"reconnecting in {backoff}s")
        time.sleep(backoff)


if __name__ == "__main__":
    sys.exit(main())
