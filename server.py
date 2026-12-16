#!/usr/bin/env python3
"""Local HTTP + SSE server for inspecting Antigravity conversation token usage.

The dashboard is a single-page, local-only app: it scans Antigravity transcript
logs on disk, aggregates token usage per conversation / model / time bucket and
streams updates to the browser over SSE.
"""

from __future__ import annotations

import argparse
import errno
import json
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from dataclasses import dataclass
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

APP_ID = "antigravity-token-panel"
APP_VERSION = "2.2.0"

USER_TAG_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
DEFAULT_PORT = 18920
DEFAULT_HOST = "127.0.0.1"

# A scan is allowed to be reused for this long, so several browser tabs (and the
# SSE loop) never trigger more than roughly one disk scan per second.
SCAN_TTL_SECONDS = 0.7
PORT_FALLBACK_TRIES = 12

# (bucket size in ms, label used by the frontend)
TREND_BUCKETS: tuple[tuple[int, str], ...] = (
    (3600_000, "hour"),
    (6 * 3600_000, "6h"),
    (12 * 3600_000, "12h"),
    (86400_000, "day"),
    (7 * 86400_000, "week"),
)
TREND_MAX_POINTS = 30  # keep the line chart sparse (<= ~32 points)

# ---------------------------------------------------------------------------
# Estimated price table: USD per 1,000,000 tokens.
# Source: Gemini Developer API pricing (https://ai.google.dev/gemini-api/docs/pricing)
# Checked 2026-11-28. Cache reads use the cached-input rate.
# Edit this table if Google changes prices; no other code needs to change.
# ---------------------------------------------------------------------------
PRICING_TIERS: dict[str, dict[str, Any]] = {
    "hydrogen": {
        "label": "Gemini 4 Hydrogen",
        "input": 1.50,
        "cache_read": 0.075,
        "output": 7.50,
    },
    "flash": {
        "label": "Gemini 3.8 Flash (intro price until 2026-12-31)",
        "input": 0.75,
        "cache_read": 0.075,
        "output": 3.75,
    },
}
DEFAULT_PRICING_TIER = "hydrogen"
# Converted estimate for display: edit this if the exchange rate changes.
USD_TO_CNY = 7.10
PRICING_MODEL_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"flash", re.I), "flash"),
    (re.compile(r"hydrogen|hydro|pro|carbon|argon|neon", re.I), "hydrogen"),
)


def default_data_roots() -> list[Path]:
    home = Path.home()
    roots = [
        home / ".gemini" / "antigravity",
        home / ".gemini" / "antigravity-cli",
    ]
    env_roots = os.environ.get("ANTIGRAVITY_DATA_DIRS")
    if env_roots:
        roots = [Path(p.strip()) for p in env_roots.split(os.pathsep) if p.strip()]
    return roots


def _as_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def pricing_for_model(model: str) -> dict[str, Any]:
    for pattern, tier in PRICING_MODEL_RULES:
        if pattern.search(model or ""):
            return {**PRICING_TIERS[tier], "tier": tier}
    return {**PRICING_TIERS[DEFAULT_PRICING_TIER], "tier": DEFAULT_PRICING_TIER}


def model_cost_usd(model: str, stat: dict[str, int]) -> float:
    rate = pricing_for_model(model)
    return (
        stat["input"] * rate["input"]
        + stat["cache_read"] * rate["cache_read"]
        + stat["output"] * rate["output"]
    ) / 1_000_000


def attach_costs(
    models: dict[str, dict[str, int]]
) -> tuple[dict[str, dict[str, Any]], float, float]:
    """Return (models_with_cost, cost_usd, cost_cny) without mutating the cache."""
    priced: dict[str, dict[str, Any]] = {}
    total = 0.0
    for model, stat in models.items():
        cost = model_cost_usd(model, stat)
        total += cost
        priced[model] = {**stat, "cost_usd": round(cost, 6)}
    return priced, round(total, 6), round(total * USD_TO_CNY, 6)


def _local_offset_ms() -> int:
    try:
        offset = datetime.now().astimezone().utcoffset()
    except Exception:
        return 0
    return int(offset.total_seconds() * 1000) if offset else 0


def _pick_bucket(span_ms: int) -> tuple[int, str]:
    for bucket_ms, unit in TREND_BUCKETS:
        if span_ms <= bucket_ms * TREND_MAX_POINTS:
            return bucket_ms, unit
    return TREND_BUCKETS[-1]


def build_trend(rows: list[tuple[int, int, int, int]], min_ms: int) -> dict[str, Any]:
    """Aggregate (created_ms, input, cache_read, output) rows into time buckets."""
    now_ms = int(time.time() * 1000)
    usable = [
        row for row in rows if row[0] > 0 and (min_ms <= 0 or row[0] >= min_ms)
    ]

    if min_ms > 0:
        start = min_ms
    elif usable:
        start = min(row[0] for row in usable)
    else:
        start = now_ms - 86400_000

    span = max(now_ms - start, 3600_000)
    bucket_ms, unit = _pick_bucket(span)

    # Align bucket boundaries to local wall-clock time, so "per day" buckets
    # really start at local midnight.
    offset = _local_offset_ms()
    start_aligned = offset + ((start - offset) // bucket_ms) * bucket_ms
    count = int((now_ms - start_aligned) // bucket_ms) + 1
    count = max(1, min(count, 400))

    points = [
        {
            "t": start_aligned + index * bucket_ms,
            "input": 0,
            "cache": 0,
            "output": 0,
            "steps": 0,
        }
        for index in range(count)
    ]
    for ms, inp, cache, out in usable:
        index = (ms - start_aligned) // bucket_ms
        if 0 <= index < count:
            point = points[index]
            point["input"] += inp
            point["cache"] += cache
            point["output"] += out
            point["steps"] += 1

    for point in points:
        point["total"] = point["input"] + point["cache"] + point["output"]

    return {
        "granularity": unit,
        "bucket_ms": bucket_ms,
        "start_ms": start_aligned,
        "end_ms": points[-1]["t"] + bucket_ms,
        "points": points,
    }


@dataclass
class CachedTranscript:
    mtime_ns: int
    size: int
    data: dict[str, Any]


class TranscriptStore:
    """Thread-safe, mtime-cached scanner for Antigravity local transcript logs."""

    def __init__(self, roots: list[Path] | None = None) -> None:
        self.roots = roots or default_data_roots()
        self._lock = threading.RLock()
        self._scan_lock = threading.Lock()
        self._cache: dict[str, CachedTranscript] = {}
        self._db_meta_cache: dict[str, tuple[int, dict[str, dict[str, str]]]] = {}
        self._scan_cache: dict[int, tuple[float, list[dict[str, Any]], str]] = {}

    # ------------------------------------------------------------------ metadata
    def _read_db_metadata(self, root: Path) -> dict[str, dict[str, str]]:
        db_path = root / "conversation_summaries.db"
        if not db_path.exists():
            return {}
        try:
            stat = db_path.stat()
            wal_path = root / "conversation_summaries.db-wal"
            wal_mtime = wal_path.stat().st_mtime_ns if wal_path.exists() else 0
            sig = stat.st_mtime_ns ^ wal_mtime
        except OSError:
            return {}

        key = str(db_path)
        with self._lock:
            cached = self._db_meta_cache.get(key)
            if cached and cached[0] == sig:
                return cached[1]

        result: dict[str, dict[str, str]] = {}
        try:
            uri = f"file:{db_path.as_posix()}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=0.8)
            try:
                tables = [
                    row[0]
                    for row in conn.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    ).fetchall()
                ]
                for table in tables:
                    cols_info = conn.execute(f'PRAGMA table_info("{table}")').fetchall()
                    cols = [c[1] for c in cols_info]
                    id_col = next(
                        (
                            c
                            for c in cols
                            if c.lower() in ("conversation_id", "id", "conversationid")
                        ),
                        None,
                    )
                    if not id_col:
                        continue
                    title_col = next(
                        (
                            c
                            for c in cols
                            if c.lower() in ("title", "summary", "name", "display_title")
                        ),
                        None,
                    )
                    ws_col = next(
                        (
                            c
                            for c in cols
                            if c.lower() in ("workspace", "workspace_path", "project", "cwd")
                        ),
                        None,
                    )
                    select_cols = [f'"{id_col}"']
                    if title_col:
                        select_cols.append(f'"{title_col}"')
                    if ws_col:
                        select_cols.append(f'"{ws_col}"')
                    if len(select_cols) == 1:
                        continue
                    rows = conn.execute(
                        f'SELECT {", ".join(select_cols)} FROM "{table}"'
                    ).fetchall()
                    for row in rows:
                        cid = row[0]
                        if not isinstance(cid, str) or not cid:
                            continue
                        entry = result.setdefault(cid, {})
                        idx = 1
                        if title_col:
                            val = row[idx]
                            idx += 1
                            if isinstance(val, str) and val.strip() and "title" not in entry:
                                entry["title"] = val.strip()
                        if ws_col:
                            val = row[idx]
                            if isinstance(val, str) and val.strip() and "workspace" not in entry:
                                entry["workspace"] = val.strip()
            finally:
                conn.close()
        except Exception:
            return {}

        with self._lock:
            self._db_meta_cache[key] = (sig, result)
        return result

    # ------------------------------------------------------------------ parsing
    @staticmethod
    def _extract_prompt_title(content: Any) -> str:
        if not isinstance(content, str):
            return ""
        m = USER_TAG_RE.search(content)
        text = m.group(1) if m else content
        text = " ".join(text.split())
        if len(text) > 72:
            return text[:72] + "…"
        return text

    @staticmethod
    def _parse_iso_ms(ts: str | None) -> int:
        if not ts:
            return 0
        try:
            dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
            return int(dt.timestamp() * 1000)
        except Exception:
            return 0

    def _parse_transcript(
        self, path: Path, conv_id: str, source_label: str
    ) -> dict[str, Any]:
        steps: list[dict[str, Any]] = []
        models: dict[str, dict[str, int]] = {}
        first_prompt = ""
        created_at = ""
        updated_at = ""
        user_turns = 0

        total_input = 0
        total_cache = 0
        total_output = 0

        try:
            with path.open("r", encoding="utf-8", errors="replace") as f:
                for raw in f:
                    raw = raw.strip()
                    if not raw:
                        continue
                    try:
                        obj = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(obj, dict):
                        continue

                    ts = obj.get("created_at") or ""
                    if ts and not created_at:
                        created_at = ts
                    if ts:
                        updated_at = ts

                    msg_type = obj.get("type")
                    if msg_type == "USER_INPUT":
                        user_turns += 1
                        if not first_prompt:
                            first_prompt = self._extract_prompt_title(obj.get("content"))
                        continue

                    if msg_type != "PLANNER_RESPONSE":
                        continue

                    inp = _as_int(obj.get("input_tokens"))
                    cache = _as_int(obj.get("cache_read_tokens"))
                    out = _as_int(obj.get("output_tokens"))
                    model = str(obj.get("model") or "unknown")
                    tool_names = [
                        str(tc.get("name"))
                        for tc in (obj.get("tool_calls") or [])
                        if isinstance(tc, dict) and tc.get("name")
                    ]

                    total_input += inp
                    total_cache += cache
                    total_output += out

                    m_stat = models.setdefault(
                        model,
                        {"steps": 0, "input": 0, "cache_read": 0, "output": 0, "total": 0},
                    )
                    m_stat["steps"] += 1
                    m_stat["input"] += inp
                    m_stat["cache_read"] += cache
                    m_stat["output"] += out
                    m_stat["total"] += inp + cache + out

                    steps.append(
                        {
                            "step_index": obj.get("step_index"),
                            "created_at": ts,
                            "created_ms": self._parse_iso_ms(ts),
                            "model": model,
                            "input_tokens": inp,
                            "cache_read_tokens": cache,
                            "output_tokens": out,
                            "total_tokens": inp + cache + out,
                            "tools": tool_names,
                        }
                    )
        except OSError:
            pass

        try:
            stat = path.stat()
        except OSError:
            stat = None
        mtime = stat.st_mtime if stat else 0.0
        mtime_ns = stat.st_mtime_ns if stat else 0
        mtime_ms = int(mtime * 1000)
        updated_ms = max(self._parse_iso_ms(updated_at), mtime_ms)
        total_all = total_input + total_cache + total_output
        prompt_all = total_input + total_cache
        cache_rate = (total_cache / prompt_all) if prompt_all > 0 else 0.0
        primary_model = (
            max(models.items(), key=lambda kv: kv[1]["total"])[0] if models else "-"
        )

        return {
            "id": conv_id,
            "source": source_label,
            "path": str(path),
            "fallback_title": first_prompt or conv_id,
            "created_at": created_at,
            "updated_at": updated_at
            or datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat(),
            "updated_ms": updated_ms,
            "mtime_ns": mtime_ns,
            "user_turns": user_turns,
            "steps_count": len(steps),
            "primary_model": primary_model,
            "models": models,
            "input_tokens": total_input,
            "cache_read_tokens": total_cache,
            "output_tokens": total_output,
            "total_tokens": total_all,
            "cache_hit_rate": round(cache_rate, 4),
            "last_step": steps[-1] if steps else None,
            "steps": steps,
        }

    @staticmethod
    def _summarize_for_range(
        parsed: dict[str, Any], title: str, workspace: str, min_ms: int
    ) -> dict[str, Any] | None:
        if min_ms <= 0:
            priced_models, cost, cost_cny = attach_costs(parsed["models"])
            return {
                "id": parsed["id"],
                "title": title,
                "workspace": workspace,
                "source": parsed["source"],
                "created_at": parsed["created_at"],
                "updated_at": parsed["updated_at"],
                "updated_ms": parsed["updated_ms"],
                "user_turns": parsed["user_turns"],
                "steps_count": parsed["steps_count"],
                "primary_model": parsed["primary_model"],
                "models": priced_models,
                "input_tokens": parsed["input_tokens"],
                "cache_read_tokens": parsed["cache_read_tokens"],
                "output_tokens": parsed["output_tokens"],
                "total_tokens": parsed["total_tokens"],
                "cache_hit_rate": parsed["cache_hit_rate"],
                "last_step": parsed["last_step"],
                "estimated_cost_usd": cost,
                "estimated_cost_cny": cost_cny,
            }

        steps = [
            s
            for s in parsed["steps"]
            if (s.get("created_ms") or parsed["updated_ms"]) >= min_ms
        ]
        if not steps:
            return None

        total_input = 0
        total_cache = 0
        total_output = 0
        models: dict[str, dict[str, int]] = {}
        max_step_ms = 0
        last_ts = parsed["updated_at"]

        for s in steps:
            inp = s["input_tokens"]
            cache = s["cache_read_tokens"]
            out = s["output_tokens"]
            total_input += inp
            total_cache += cache
            total_output += out
            model = s["model"]
            m_stat = models.setdefault(
                model,
                {"steps": 0, "input": 0, "cache_read": 0, "output": 0, "total": 0},
            )
            m_stat["steps"] += 1
            m_stat["input"] += inp
            m_stat["cache_read"] += cache
            m_stat["output"] += out
            m_stat["total"] += inp + cache + out

            sms = s.get("created_ms") or 0
            if sms >= max_step_ms:
                max_step_ms = sms
                if s.get("created_at"):
                    last_ts = s["created_at"]

        total_all = total_input + total_cache + total_output
        prompt_all = total_input + total_cache
        cache_rate = (total_cache / prompt_all) if prompt_all > 0 else 0.0
        primary_model = (
            max(models.items(), key=lambda kv: kv[1]["total"])[0] if models else "-"
        )
        priced_models, cost, cost_cny = attach_costs(models)

        return {
            "id": parsed["id"],
            "title": title,
            "workspace": workspace,
            "source": parsed["source"],
            "created_at": parsed["created_at"],
            "updated_at": last_ts,
            "updated_ms": max_step_ms or parsed["updated_ms"],
            "user_turns": parsed["user_turns"],
            "steps_count": len(steps),
            "primary_model": primary_model,
            "models": priced_models,
            "input_tokens": total_input,
            "cache_read_tokens": total_cache,
            "output_tokens": total_output,
            "total_tokens": total_all,
            "cache_hit_rate": round(cache_rate, 4),
            "last_step": steps[-1],
            "estimated_cost_usd": cost,
            "estimated_cost_cny": cost_cny,
        }

    # ------------------------------------------------------------------ scanning
    def scan(self, min_ms: int = 0) -> tuple[list[dict[str, Any]], str]:
        """Return (summaries, fingerprint), reusing a very recent scan if possible."""
        now = time.monotonic()
        cached = self._scan_cache.get(min_ms)
        if cached and cached[0] >= now:
            return cached[1], cached[2]

        with self._scan_lock:
            cached = self._scan_cache.get(min_ms)
            if cached and cached[0] >= time.monotonic():
                return cached[1], cached[2]

            summaries, fingerprint = self._scan_uncached(min_ms)
            expires = time.monotonic() + SCAN_TTL_SECONDS
            self._scan_cache[min_ms] = (expires, summaries, fingerprint)
            if len(self._scan_cache) > 8:
                for key in list(self._scan_cache):
                    if key != min_ms and self._scan_cache[key][0] < time.monotonic():
                        self._scan_cache.pop(key, None)
            return summaries, fingerprint

    def _scan_uncached(self, min_ms: int) -> tuple[list[dict[str, Any]], str]:
        summaries: list[dict[str, Any]] = []
        fp_parts: list[str] = []
        seen: set[str] = set()

        for root in self.roots:
            brain = root / "brain"
            if not brain.is_dir():
                continue
            source_label = "CLI" if root.name.endswith("-cli") else "Desktop/IDE"
            db_meta = self._read_db_metadata(root)

            try:
                conv_dirs = list(brain.iterdir())
            except OSError:
                continue

            for conv_dir in conv_dirs:
                if not conv_dir.is_dir() or conv_dir.name == "tempmediaStorage":
                    continue
                transcript = conv_dir / ".system_generated" / "logs" / "transcript.jsonl"
                if not transcript.is_file():
                    continue
                try:
                    st = transcript.stat()
                except OSError:
                    continue

                key = str(transcript)
                seen.add(key)
                fp_parts.append(f"{conv_dir.name}:{st.st_mtime_ns}:{st.st_size}")

                with self._lock:
                    cached = self._cache.get(key)
                    if (
                        cached
                        and cached.mtime_ns == st.st_mtime_ns
                        and cached.size == st.st_size
                    ):
                        parsed = cached.data
                    else:
                        parsed = None

                if parsed is None:
                    parsed = self._parse_transcript(
                        transcript, conv_dir.name, source_label
                    )
                    with self._lock:
                        self._cache[key] = CachedTranscript(
                            mtime_ns=st.st_mtime_ns, size=st.st_size, data=parsed
                        )

                meta = db_meta.get(conv_dir.name, {})
                title = meta.get("title") or parsed["fallback_title"]
                workspace = meta.get("workspace") or ""

                item = self._summarize_for_range(parsed, title, workspace, min_ms)
                if item is not None:
                    summaries.append(item)

        # Drop cache entries for transcripts that no longer exist.
        with self._lock:
            stale = [k for k in self._cache if k not in seen]
        for key in stale:
            try:
                if not Path(key).is_file():
                    with self._lock:
                        self._cache.pop(key, None)
            except OSError:
                pass

        summaries.sort(key=lambda c: c["updated_ms"], reverse=True)
        fp_parts.sort()
        fingerprint = f"min={min_ms}|" + "|".join(fp_parts)
        return summaries, fingerprint

    def get_detail(
        self, conv_id: str, summaries: list[dict[str, Any]] | None = None
    ) -> dict[str, Any] | None:
        if summaries is None:
            summaries, _ = self.scan()
        summary = next((c for c in summaries if c["id"] == conv_id), None)
        if not summary:
            return None
        with self._lock:
            for cached in self._cache.values():
                if cached.data["id"] == conv_id:
                    steps = []
                    for step in cached.data["steps"]:
                        cost = model_cost_usd(
                            step["model"],
                            {
                                "input": step["input_tokens"],
                                "cache_read": step["cache_read_tokens"],
                                "output": step["output_tokens"],
                            },
                        )
                        steps.append(
                            {
                                **step,
                                "estimated_cost_usd": round(cost, 6),
                                "estimated_cost_cny": round(cost * USD_TO_CNY, 6),
                            }
                        )
                    return {
                        **summary,
                        "steps": steps,
                        "path": cached.data["path"],
                    }
        return None

    def insights(self) -> dict[str, Any]:
        """Factual token increments, independent of the range filter.

        Today / yesterday use local calendar days; last_hour is a rolling
        60-minute window. Token facts only -- no estimated-money fields.
        by_model lets the frontend follow the model filter.
        """
        now = datetime.now().astimezone()
        today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        today_ms = int(today_start.timestamp() * 1000)
        yesterday_ms = today_ms - 86400_000
        last_hour_ms = int(now.timestamp() * 1000) - 3600_000

        def blank() -> dict[str, int]:
            return {"tokens": 0, "input": 0, "cache": 0, "output": 0, "steps": 0}

        buckets = {"today": blank(), "yesterday": blank(), "last_hour": blank()}
        by_model: dict[str, dict[str, dict[str, int]]] = {}

        with self._lock:
            entries = list(self._cache.values())
        for entry in entries:
            for step in entry.data.get("steps") or ():
                ms = step.get("created_ms") or 0
                if ms <= 0:
                    continue
                targets = []
                if ms >= today_ms:
                    targets.append("today")
                elif ms >= yesterday_ms:
                    targets.append("yesterday")
                if ms >= last_hour_ms:
                    targets.append("last_hour")
                if not targets:
                    continue
                model_buckets = by_model.setdefault(
                    step["model"],
                    {"today": blank(), "yesterday": blank(), "last_hour": blank()},
                )
                for name in targets:
                    for bucket in (buckets[name], model_buckets[name]):
                        bucket["tokens"] += step["total_tokens"]
                        bucket["input"] += step["input_tokens"]
                        bucket["cache"] += step["cache_read_tokens"]
                        bucket["output"] += step["output_tokens"]
                        bucket["steps"] += 1

        return {**buckets, "by_model": by_model}

    def trend(self, min_ms: int = 0) -> dict[str, Any]:
        rows: list[tuple[int, int, int, int]] = []
        with self._lock:
            for entry in self._cache.values():
                for step in entry.data.get("steps") or ():
                    ms = step.get("created_ms") or 0
                    if ms > 0:
                        rows.append(
                            (
                                ms,
                                step["input_tokens"],
                                step["cache_read_tokens"],
                                step["output_tokens"],
                            )
                        )
        return build_trend(rows, min_ms)


def compute_overview(conversations: list[dict[str, Any]]) -> dict[str, Any]:
    total_input = sum(c["input_tokens"] for c in conversations)
    total_cache = sum(c["cache_read_tokens"] for c in conversations)
    total_output = sum(c["output_tokens"] for c in conversations)
    total_steps = sum(c["steps_count"] for c in conversations)
    total_tokens = total_input + total_cache + total_output
    prompt_all = total_input + total_cache
    cache_rate = (total_cache / prompt_all) if prompt_all > 0 else 0.0

    by_model: dict[str, dict[str, Any]] = {}
    for c in conversations:
        for model, m in c["models"].items():
            agg = by_model.setdefault(
                model,
                {
                    "conversations": 0,
                    "steps": 0,
                    "input": 0,
                    "cache_read": 0,
                    "output": 0,
                    "total": 0,
                    "cost_usd": 0.0,
                },
            )
            agg["conversations"] += 1
            agg["steps"] += m["steps"]
            agg["input"] += m["input"]
            agg["cache_read"] += m["cache_read"]
            agg["output"] += m["output"]
            agg["total"] += m["total"]
            agg["cost_usd"] += m.get("cost_usd", 0.0)

    return {
        "conversations_count": len(conversations),
        "steps_count": total_steps,
        "input_tokens": total_input,
        "cache_read_tokens": total_cache,
        "output_tokens": total_output,
        "total_tokens": total_tokens,
        "cache_hit_rate": round(cache_rate, 4),
        "estimated_cost_usd": round(
            sum(c.get("estimated_cost_usd", 0.0) for c in conversations), 6
        ),
        "estimated_cost_cny": round(
            sum(c.get("estimated_cost_cny", 0.0) for c in conversations), 6
        ),
        "by_model": by_model,
    }


class DashboardHandler(BaseHTTPRequestHandler):
    server_version = f"AntigravityTokenPanel/{APP_VERSION}"

    store: TranscriptStore
    public_dir: Path
    app_port: int = DEFAULT_PORT
    started_at: float = time.time()

    def log_message(self, format: str, *args: Any) -> None:
        # Keep console output clean.
        return

    def _send_headers(self, status: int, content_type: str, length: int) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(length))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()

    def _send_json(self, payload: Any, status: int = HTTPStatus.OK) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_headers(status, "application/json; charset=utf-8", len(body))
        self.wfile.write(body)

    def _send_file(self, file_path: Path, content_type: str) -> None:
        if not file_path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "Not Found")
            return
        data = file_path.read_bytes()
        self._send_headers(HTTPStatus.OK, content_type, len(data))
        self.wfile.write(data)

    def _payload(self, min_ms: int, selected_id: str = "") -> dict[str, Any]:
        conversations, fingerprint = self.store.scan(min_ms=min_ms)
        payload: dict[str, Any] = {
            "server_time_ms": int(time.time() * 1000),
            "server": {
                "app": APP_ID,
                "version": APP_VERSION,
                "pid": os.getpid(),
                "port": self.app_port,
            },
            "min_ms": min_ms,
            "fingerprint": f"{fingerprint}|m={int(time.time() // 60)}",
            "overview": compute_overview(conversations),
            "conversations": conversations,
            "trend": self.store.trend(min_ms=min_ms),
            "insights": self.store.insights(),
        }
        if selected_id:
            payload["selected"] = self.store.get_detail(
                selected_id, summaries=conversations
            )
        return payload

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path in ("/", "/index.html"):
            self._send_file(self.public_dir / "index.html", "text/html; charset=utf-8")
            return

        if path == "/styles.css":
            self._send_file(self.public_dir / "styles.css", "text/css; charset=utf-8")
            return

        if path == "/app.js":
            self._send_file(self.public_dir / "app.js", "text/javascript; charset=utf-8")
            return

        if path in ("/favicon.ico", "/Google-Antigravity-Icon-Full-Color.ico"):
            self._send_file(
                self.public_dir / "Google-Antigravity-Icon-Full-Color.ico",
                "image/x-icon",
            )
            return

        if path == "/api/health":
            self._send_json(
                {
                    "ok": True,
                    "app": APP_ID,
                    "version": APP_VERSION,
                    "pid": os.getpid(),
                    "port": self.app_port,
                    "uptime_seconds": round(time.time() - self.started_at, 1),
                    "roots": [str(r) for r in self.store.roots],
                    "server_time_ms": int(time.time() * 1000),
                }
            )
            return

        try:
            min_ms = max(0, int((query.get("min_ms") or ["0"])[0]))
        except ValueError:
            min_ms = 0

        if path == "/api/summary":
            self._send_json(self._payload(min_ms))
            return

        if path == "/api/trend":
            self._send_json(
                {
                    "server_time_ms": int(time.time() * 1000),
                    "min_ms": min_ms,
                    "trend": self.store.trend(min_ms=min_ms),
                }
            )
            return

        if path.startswith("/api/conversations/"):
            conv_id = urllib.parse.unquote(path[len("/api/conversations/") :]).strip("/")
            detail = self.store.get_detail(conv_id)
            if detail is None:
                self._send_json({"error": "Conversation not found"}, HTTPStatus.NOT_FOUND)
                return
            self._send_json(
                {"server_time_ms": int(time.time() * 1000), "conversation": detail}
            )
            return

        if path == "/api/events":
            selected_id = (query.get("id") or [""])[0].strip()

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            last_fp: str | None = None
            last_heartbeat = time.monotonic()
            try:
                self.wfile.write(b"retry: 1500\n\n")
                while True:
                    payload = self._payload(min_ms, selected_id)
                    fp = payload["fingerprint"]
                    if fp != last_fp:
                        last_fp = fp
                        msg = f"event: update\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
                        self.wfile.write(msg.encode("utf-8"))
                        self.wfile.flush()
                        last_heartbeat = time.monotonic()
                    elif time.monotonic() - last_heartbeat >= 15:
                        self.wfile.write(b": heartbeat\n\n")
                        self.wfile.flush()
                        last_heartbeat = time.monotonic()
                    time.sleep(1.0)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                return

        self.send_error(HTTPStatus.NOT_FOUND, "Not Found")


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = os.name != "nt"
    daemon_threads = True
    request_queue_size = 32


def _is_addr_in_use(exc: OSError) -> bool:
    if getattr(exc, "winerror", None) == 10048:
        return True
    return exc.errno in (errno.EADDRINUSE, errno.EACCES)


def _probe_running_panel(host: str, port: int, timeout: float = 1.0) -> dict[str, Any] | None:
    probe_host = "127.0.0.1" if host in ("0.0.0.0", "::", "") else host
    url = f"http://{probe_host}:{port}/api/health"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            if resp.status != HTTPStatus.OK:
                return None
            raw = resp.read(65536)
        data = json.loads(raw.decode("utf-8"))
        if isinstance(data, dict) and data.get("app") == APP_ID:
            return data
    except Exception:
        return None
    return None


def _open_browser(url: str, delay: float = 0.8) -> None:
    def worker() -> None:
        time.sleep(delay)
        try:
            webbrowser.open(url)
        except Exception:
            pass

    threading.Thread(target=worker, name="open-browser", daemon=True).start()


def _configure_console() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def main() -> None:
    _configure_console()
    parser = argparse.ArgumentParser(description="Antigravity Token Usage Web Dashboard")
    parser.add_argument(
        "--host", default=DEFAULT_HOST, help=f"Bind host (default {DEFAULT_HOST})"
    )
    parser.add_argument(
        "--port",
        type=int,
        default=_as_int(os.environ.get("PORT"), DEFAULT_PORT),
        help=f"Bind port (default {DEFAULT_PORT}); falls back to the next free port",
    )
    parser.add_argument("--open", action="store_true", help="Open the browser automatically")
    parser.add_argument(
        "--no-browser", action="store_true", help="Never open a browser window"
    )
    parser.add_argument(
        "--port-tries",
        type=int,
        default=PORT_FALLBACK_TRIES,
        help="How many consecutive ports to try when the requested one is busy",
    )
    parser.add_argument(
        "--strict-port",
        action="store_true",
        help="Fail instead of falling back to the next free port",
    )
    args = parser.parse_args()

    public_dir = Path(__file__).resolve().parent / "public"

    # If the panel is already serving on the requested port, just reuse it
    # instead of crashing with WinError 10048.
    existing = _probe_running_panel(args.host, args.port)
    if existing is not None:
        url = f"http://{args.host}:{args.port}"
        print(f"面板已在运行：{url} (PID {existing.get('pid')})，直接复用。")
        if not args.no_browser:
            _open_browser(url, delay=0.1)
        return

    store = TranscriptStore()

    class BoundHandler(DashboardHandler):
        pass

    BoundHandler.store = store
    BoundHandler.public_dir = public_dir

    tries = 1 if args.strict_port else max(1, args.port_tries)
    server: ReusableThreadingHTTPServer | None = None
    last_error: OSError | None = None
    chosen_port = args.port

    candidates = [0] if args.port == 0 else range(args.port, args.port + tries)
    for candidate in candidates:
        try:
            server = ReusableThreadingHTTPServer((args.host, candidate), BoundHandler)
            chosen_port = int(server.server_address[1])
            break
        except OSError as exc:
            last_error = exc
            if not _is_addr_in_use(exc):
                raise
            if candidate == args.port:
                print(f"端口 {candidate} 已被占用，正在寻找可用端口…")
            continue

    if server is None:
        print(
            f"无法启动：{args.port}-{args.port + tries - 1} 端口都被占用。\n"
            f"请关闭占用端口的程序，或使用 --port 指定其它端口。\n"
            f"最后错误：{last_error}"
        )
        sys.exit(1)

    BoundHandler.app_port = chosen_port
    url = f"http://{args.host}:{chosen_port}"
    print(f"Antigravity Token Panel {APP_VERSION} 已启动：{url}")
    print("数据目录：", ", ".join(str(r) for r in store.roots))
    if chosen_port != args.port:
        print(f"提示：原端口 {args.port} 不可用，已自动切换到 {chosen_port}。")
    print("按 Ctrl+C 停止。")

    if args.open and not args.no_browser:
        _open_browser(url)

    try:
        server.serve_forever(poll_interval=0.4)
    except KeyboardInterrupt:
        print("\n正在停止…")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
