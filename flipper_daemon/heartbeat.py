"""
Anonymous daily "I'm running" ping — the only way to count active users.

Before this the app sent nothing anywhere, so GitHub download counts were the
only signal, and those mix new people with auto-updates and test installs.

What is sent (once per UTC day, at most, per install):
    os   — "mac" / "windows" / "linux"
    v    — app version
    pro  — whether a licence is cached as valid (read locally, no network call)
    new  — True only on the very first ping this install ever sends

What is NOT sent: no install ID, no username, no text, no flip contents, no
counts. Two pings from the same machine on different days cannot be linked by
the server, which is the point — it can count "how many installs ran today",
never "who". The server stores only per-day totals (see site/worker/ping.ts).

Fails silently by design (the app must never break over telemetry), but logs
the outcome to $TMPDIR/lf-ping.log so a broken ping is not invisible — the
lesson of Key Past Bug #2.

Opt-out: set "telemetry_off": true in ~/.config/language-flipper/data.json,
or LF_NO_PING=1 in the environment. Never runs from source (python run.py).
"""

import datetime
import json
import os
import platform
import sys
import tempfile
import threading
import urllib.request

from . import storage
from .certs import SSL_CONTEXT
from .version import VERSION

_ENDPOINT = "https://languageflipper.com/api/ping"
# Wake hourly; the once-per-day check is what limits sending. A machine that
# sleeps through midnight still pings the day it next runs.
_POLL_SECONDS = 60 * 60
_TIMEOUT_SECONDS = 10

_stop = threading.Event()
_LOG = os.path.join(tempfile.gettempdir(), "lf-ping.log")


def _log(msg: str) -> None:
    try:
        with open(_LOG, "a", encoding="utf-8") as f:
            f.write(f"{datetime.datetime.now().isoformat(timespec='seconds')} {msg}\n")
    except Exception:
        pass


def _os_name() -> str:
    return {"Darwin": "mac", "Windows": "windows"}.get(platform.system(), "linux")


def _today() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")


def _is_pro() -> bool:
    info = storage.get_license_info()
    return bool(info and info.get("success"))


def build_payload(state: dict) -> dict:
    return {
        "os": _os_name(),
        "v": VERSION,
        "pro": _is_pro(),
        "new": not state.get("last_ping_day"),
    }


def _send(payload: dict) -> bool:
    req = urllib.request.Request(
        _ENDPOINT,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "User-Agent": "LanguageFlipper"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=_TIMEOUT_SECONDS, context=SSL_CONTEXT) as r:
        return 200 <= r.status < 300


def ping_if_due(send=_send) -> bool:
    """Send today's ping unless already sent today or disabled. Returns True if sent."""
    if os.environ.get("LF_NO_PING"):
        return False
    state = storage.get_ping_state()
    if state.get("telemetry_off"):
        return False
    today = _today()
    if state.get("last_ping_day") == today:
        return False
    payload = build_payload(state)
    try:
        ok = send(payload)
    except Exception as e:
        _log(f"ping failed: {type(e).__name__}: {e}")
        return False
    if ok:
        storage.set_last_ping_day(today)
        _log(f"ping sent: {payload}")
    else:
        _log("ping rejected by server")
    return ok


def start() -> None:
    # Only real installs count. `python run.py` (development) would otherwise
    # add the developer to the numbers every day.
    if not getattr(sys, "frozen", False):
        _log("not a frozen build; ping disabled")
        return

    def _loop():
        while True:
            try:
                ping_if_due()
            except Exception as e:  # never let telemetry kill the thread
                _log(f"ping loop error: {type(e).__name__}: {e}")
            if _stop.wait(_POLL_SECONDS):
                return

    threading.Thread(target=_loop, name="lf-heartbeat", daemon=True).start()


def stop() -> None:
    _stop.set()
