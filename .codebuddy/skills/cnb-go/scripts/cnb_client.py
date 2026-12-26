#!/usr/bin/env python3
"""Stdlib-only local client for testing the CNB in-network AI model endpoint.

Design constraints:
- Only ever connects to https://api.cnb.cool/<repo>/-/ai/chat/completions.
- Uses the platform-injected CNB_TOKEN from the environment; never prints it.
- Does not honor HTTP(S)_PROXY env vars (http.client direct connection).
- Probe sends one minimal request per model (max_tokens=16), stops after the
  first token, and closes the connection immediately.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import ssl
import sys
import time

ALLOWED_HOST = "api.cnb.cool"
DEFAULT_MODELS = [
    "hy4std",
    "hy4.1-flash",
    "hy4.1-flash-paid",
    "deepseek-v4.1-flash",
    "glm-5.3-flash",
    "glm-5.3-flashx",
    "mimo-v2.6-pro",
]
MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
BEARER_RE = re.compile(r"Bearer\s+\S+", re.IGNORECASE)


def eprint(*args):
    print(*args, file=sys.stderr)


def sanitize(value, limit=300):
    text = BEARER_RE.sub("Bearer ***", str(value or ""))
    text = " ".join(text.split())
    return text[:limit]


def require_env(repo_override=None):
    repo = (repo_override or os.environ.get("CNB_REPO_SLUG") or "").strip()
    token = os.environ.get("CNB_TOKEN") or ""
    if not repo:
        raise SystemExit("[cnb-client] CNB_REPO_SLUG is missing; run inside a CNB workspace or pass --repo org/repo.")
    if not REPO_RE.fullmatch(repo):
        raise SystemExit("[cnb-client] CNB_REPO_SLUG must look like org/repo.")
    if not token:
        raise SystemExit("[cnb-client] CNB_TOKEN is missing; it is injected by the CNB workspace/pipeline.")
    return repo, token


def upstream_path(repo):
    # The host is fixed to the CNB intranet allowlist; only the path varies.
    return f"/{repo}/-/ai/chat/completions"


def open_stream(repo, token, payload, timeout):
    conn = http.client.HTTPSConnection(
        ALLOWED_HOST,
        port=443,
        timeout=timeout,
        context=ssl.create_default_context(),
    )
    try:
        conn.request(
            "POST",
            upstream_path(repo),
            body=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            },
        )
        resp = conn.getresponse()
        return conn, resp
    except Exception:
        try:
            conn.close()
        except Exception:
            pass
        raise


def parse_sse(line):
    text = line.strip()
    if not text.startswith("data:"):
        return None
    data = text[5:].strip()
    if not data or data == "[DONE]":
        return None
    try:
        obj = json.loads(data)
    except Exception:
        return None
    return obj if isinstance(obj, dict) else None


def extract_error(status, raw_text):
    detail = ""
    try:
        obj = json.loads(raw_text)
        if isinstance(obj, dict):
            err = obj.get("error")
            detail = str((err or {}).get("message") if isinstance(err, dict) else (err or obj.get("message") or ""))
    except Exception:
        detail = ""
    detail = sanitize(detail, 240)
    lowered = str(raw_text or "").lower()
    if status == 402:
        return "CNB quota/credits unavailable or restricted (HTTP 402)"
    if status in (401, 403):
        return "upstream auth failed; CNB_TOKEN may be missing, expired or forbidden"
    if status == 429:
        return "rate limited or quota restricted (HTTP 429)"
    if status == 400 and (
        "11128" in str(raw_text or "")
        or "unapproved channel" in lowered
        or "illegal api invocation" in lowered
    ):
        return "blocked by upstream fingerprint moderation (HTTP 400 / code 11128); simplify system/assistant text"
    if detail:
        return f"upstream HTTP {status}: {detail}"
    return f"upstream HTTP {status}"


def probe_one(repo, token, model, timeout):
    started = time.monotonic()
    result = {
        "id": model,
        "ok": False,
        "status": None,
        "latency_ms": 0,
        "actual_model": None,
        "error": None,
    }
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": "ping"}],
        "stream": True,
        "max_tokens": 16,
        "temperature": 0,
    }
    conn = None
    try:
        conn, resp = open_stream(repo, token, payload, timeout)
        result["status"] = resp.status
        if resp.status != 200:
            raw = resp.read(4096).decode("utf-8", "replace")
            result["error"] = extract_error(resp.status, raw)
            return result
        saw_token = False
        while True:
            line = resp.readline()
            if not line:
                break
            obj = parse_sse(line.decode("utf-8", "replace"))
            if not obj:
                continue
            model_name = obj.get("model")
            if isinstance(model_name, str) and model_name and model_name != "unknown":
                result["actual_model"] = model_name
            choices = obj.get("choices") or []
            if choices:
                choice = choices[0] or {}
                delta = choice.get("delta") or {}
                if delta.get("content") or delta.get("reasoning_content") or choice.get("finish_reason"):
                    saw_token = True
            if result["actual_model"] and saw_token:
                break
        if result["actual_model"] or saw_token:
            result["ok"] = True
        else:
            result["error"] = "no model chunk received"
    except Exception as exc:
        result["error"] = sanitize(f"{type(exc).__name__}: {exc}", 200)
    finally:
        result["latency_ms"] = int((time.monotonic() - started) * 1000)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
    return result


def run_check_env(args):
    repo = (os.environ.get("CNB_REPO_SLUG") or "").strip()
    token = os.environ.get("CNB_TOKEN") or ""
    ready = bool(repo and REPO_RE.fullmatch(repo) and token)
    info = {
        "CNB_REPO_SLUG": repo or "(missing)",
        "CNB_TOKEN": "present" if token else "missing",
        "upstream_host": ALLOWED_HOST,
        "upstream_path": upstream_path(repo) if REPO_RE.fullmatch(repo) else "(invalid repo slug)",
        "mode": "CNB intranet only; token value is never printed",
        "ready": ready,
    }
    print(json.dumps(info, ensure_ascii=False, indent=2))
    if not ready:
        eprint("[cnb-client] environment not ready")
        return 1
    return 0


def run_probe(args):
    repo, token = require_env(args.repo)
    raw_models = args.models.split(",") if args.models else DEFAULT_MODELS
    models = []
    for item in raw_models:
        model = item.strip()
        if not model:
            continue
        if not MODEL_RE.fullmatch(model):
            raise SystemExit(f"[cnb-client] invalid model id: {model}")
        if model not in models:
            models.append(model)
    if not models:
        raise SystemExit("[cnb-client] no models to probe")
    if len(models) > 8:
        raise SystemExit("[cnb-client] probe at most 8 models per run")

    results = []
    for index, model in enumerate(models):
        if index:
            time.sleep(1.2)
        result = probe_one(repo, token, model, args.timeout)
        results.append(result)
        if not args.json:
            actual = f" actual={result['actual_model']}" if result["actual_model"] else ""
            error = f" error={result['error']}" if result["error"] else ""
            print(
                f"{model:22} ok={str(result['ok']).lower():5} "
                f"http={result['status']} latency_ms={result['latency_ms']}{actual}{error}"
            )
    if args.json:
        print(json.dumps({"object": "list", "data": results}, ensure_ascii=False, indent=2))
    return 0 if all(r["ok"] for r in results) else 1


def run_chat(args):
    repo, token = require_env(args.repo)
    model = args.model.strip()
    if not MODEL_RE.fullmatch(model):
        raise SystemExit(f"[cnb-client] invalid model id: {model}")
    if not args.prompt.strip():
        raise SystemExit("[cnb-client] --prompt must not be empty")
    if not 16 <= args.max_tokens <= 32768:
        raise SystemExit("[cnb-client] --max-tokens must be between 16 and 32768")
    if not 0 <= args.temperature <= 2:
        raise SystemExit("[cnb-client] --temperature must be between 0 and 2")
    if not 1 <= args.timeout <= 600:
        raise SystemExit("[cnb-client] --timeout must be between 1 and 600 seconds")

    messages = []
    if args.system.strip():
        messages.append({"role": "system", "content": args.system})
    messages.append({"role": "user", "content": args.prompt})
    payload = {
        "model": model,
        "messages": messages,
        "stream": True,
        "max_tokens": args.max_tokens,
        "temperature": args.temperature,
    }

    started = time.monotonic()
    conn = None
    content_parts = []
    reasoning_parts = []
    tool_call_count = 0
    usage = None
    finish_reason = None
    actual_model = None
    first_token_ms = None
    try:
        conn, resp = open_stream(repo, token, payload, args.timeout)
        if resp.status != 200:
            raw = resp.read(65536).decode("utf-8", "replace")
            error = extract_error(resp.status, raw)
            if args.no_stream:
                print(json.dumps({"ok": False, "status": resp.status, "error": error}, ensure_ascii=False, indent=2))
            else:
                eprint(f"[cnb-client] HTTP {resp.status}: {error}")
            return 1

        while True:
            line = resp.readline()
            if not line:
                break
            obj = parse_sse(line.decode("utf-8", "replace"))
            if not obj:
                continue
            model_name = obj.get("model")
            if isinstance(model_name, str) and model_name and model_name != "unknown":
                actual_model = model_name
            if isinstance(obj.get("usage"), dict):
                usage = obj["usage"]
            choices = obj.get("choices") or []
            if not choices:
                continue
            choice = choices[0] or {}
            if choice.get("finish_reason"):
                finish_reason = choice["finish_reason"]
            delta = choice.get("delta") or {}
            reasoning = delta.get("reasoning_content")
            if isinstance(reasoning, str) and reasoning:
                reasoning_parts.append(reasoning)
                if first_token_ms is None:
                    first_token_ms = int((time.monotonic() - started) * 1000)
                if args.show_reasoning and not args.no_stream:
                    sys.stderr.write(reasoning)
                    sys.stderr.flush()
            content = delta.get("content")
            if isinstance(content, str) and content:
                content_parts.append(content)
                if first_token_ms is None:
                    first_token_ms = int((time.monotonic() - started) * 1000)
                if not args.no_stream:
                    sys.stdout.write(content)
                    sys.stdout.flush()
            tool_calls = delta.get("tool_calls")
            if isinstance(tool_calls, list) and tool_calls:
                tool_call_count += len(tool_calls)
        if not args.no_stream:
            sys.stdout.write("\n")
            sys.stdout.flush()
    except KeyboardInterrupt:
        eprint("\n[cnb-client] interrupted; request aborted")
        return 130
    except Exception as exc:
        message = sanitize(f"{type(exc).__name__}: {exc}", 240)
        if args.no_stream:
            print(json.dumps({"ok": False, "error": message}, ensure_ascii=False, indent=2))
        else:
            eprint(f"[cnb-client] request failed: {message}")
        return 1
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    duration_ms = int((time.monotonic() - started) * 1000)
    content = "".join(content_parts)
    reasoning = "".join(reasoning_parts)
    summary = {
        "ok": True,
        "requested_model": model,
        "actual_model": actual_model or model,
        "finish_reason": finish_reason,
        "content": content,
        "reasoning_chars": len(reasoning),
        "usage": usage,
        "latency_ms": duration_ms,
        "first_token_ms": first_token_ms,
        "tool_calls": tool_call_count,
    }
    if args.show_reasoning and args.no_stream:
        summary["reasoning"] = reasoning

    if args.no_stream:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        if finish_reason == "length" and not content:
            eprint("[cnb-client] warning: finish_reason=length with empty content; raise --max-tokens")
        return 0

    if args.show_reasoning:
        eprint("\n")
    meta = (
        f"[cnb-client] model={summary['actual_model']} finish={finish_reason or '-'} "
        f"latency_ms={duration_ms} first_token_ms={first_token_ms if first_token_ms is not None else '-'}"
    )
    if usage:
        meta += f" tokens={usage.get('total_tokens', '-')}"
    if reasoning:
        meta += f" reasoning_chars={len(reasoning)}"
    eprint(meta)
    if finish_reason == "length" and not content:
        eprint("[cnb-client] warning: finish_reason=length with empty content; raise --max-tokens (reasoning may consume the budget)")
    return 0


def build_parser():
    parser = argparse.ArgumentParser(
        description="Test the CNB in-network AI model endpoint (api.cnb.cool only; never prints CNB_TOKEN).",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_env = sub.add_parser("check-env", help="check CNB_TOKEN / CNB_REPO_SLUG presence without printing secrets")
    p_env.set_defaults(func=run_check_env)

    p_probe = sub.add_parser("probe", help="probe models with one minimal request each (max_tokens=16, early abort)")
    p_probe.add_argument("--models", default="", help="comma-separated model ids (default: current catalog ids)")
    p_probe.add_argument("--repo", default=None, help="override CNB_REPO_SLUG (org/repo)")
    p_probe.add_argument("--timeout", type=float, default=20, help="per-model timeout in seconds (default: 20)")
    p_probe.add_argument("--json", action="store_true", help="print machine-readable JSON")
    p_probe.set_defaults(func=run_probe)

    p_chat = sub.add_parser("chat", help="send a chat test request to the CNB in-network model endpoint")
    p_chat.add_argument("--prompt", required=True, help="user message (keep it short and synthetic)")
    p_chat.add_argument("--model", default="hy4.1-flash", help="model id (default: hy4.1-flash, the live catalog default model)")
    p_chat.add_argument("--system", default="", help="optional short system prompt (avoid large/agent-like system text)")
    p_chat.add_argument("--max-tokens", type=int, default=1024, help="max output tokens, 16-32768 (default: 1024)")
    p_chat.add_argument("--temperature", type=float, default=0, help="sampling temperature, 0-2 (default: 0)")
    p_chat.add_argument("--timeout", type=float, default=60, help="request timeout in seconds (default: 60)")
    p_chat.add_argument("--no-stream", action="store_true", help="aggregate the SSE stream and print JSON summary")
    p_chat.add_argument("--show-reasoning", action="store_true", help="include/surface reasoning_content")
    p_chat.add_argument("--repo", default=None, help="override CNB_REPO_SLUG (org/repo)")
    p_chat.set_defaults(func=run_chat)

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()
    sys.exit(args.func(args))


if __name__ == "__main__":
    main()
