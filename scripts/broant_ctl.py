#!/usr/bin/env python3
"""
BroAnt CLI Control Helper (broant_ctl.py)
Canonical helper script to interact with BroAnt Agent Bridge via WebSocket (ws://127.0.0.1:8765).
Usage:
    python scripts/broant_ctl.py status [--active-only] [--query KEYWORD] [--domain DOMAIN] [--limit N]
    python scripts/broant_ctl.py read [--tab-id ID] [--position {top,viewport,bottom}] [--find QUERY] [--max-chars N] [--ephemeral]
    python scripts/broant_ctl.py close [--session-id ID]
"""

import sys
import os
import json
import base64
import argparse
import asyncio
import mimetypes
from pathlib import Path

MAX_ATTACHMENT_COUNT = 5
MAX_TOTAL_ATTACHMENT_BYTES = 8 * 1024 * 1024
MAX_ATTACHMENT_NAME_LEN = 180
RELAY_META_PREFIXES = ("protocol:", "direction:", "task_id:", "hop:", "repo:", "branch:", "commit:")


def sanitize_attachment_name(raw: str) -> str:
    clean = "".join(ch for ch in raw if ord(ch) >= 0x20 and ord(ch) != 0x7F)
    parts = [p for p in clean.replace("\\", "/").split("/") if p]
    base = parts[-1].strip() if parts else ""
    if not base or base in (".", ".."):
        raise ValueError(f"Invalid attachment filename: {raw!r}")
    if len(base) > MAX_ATTACHMENT_NAME_LEN:
        raise ValueError(f"Attachment filename exceeds {MAX_ATTACHMENT_NAME_LEN} chars")
    return base


def _guess_mime(name: str) -> str:
    if name.lower().endswith(".md"):
        return "text/markdown"
    mime, _ = mimetypes.guess_type(name)
    return mime or "application/octet-stream"


def _decoded_b64_size(b64: str) -> int:
    cleaned = "".join(b64.split())
    if not cleaned:
        return 0
    return len(base64.b64decode(cleaned, validate=True))


def build_attachment_from_path(path: str | Path) -> dict[str, str]:
    p = Path(path)
    raw_bytes = p.read_bytes()
    name = sanitize_attachment_name(p.name)
    return {
        "name": name,
        "mimeType": _guess_mime(name),
        "base64": base64.b64encode(raw_bytes).decode("ascii"),
    }


def extract_relay_cue(payload: str, filename: str = "relay_payload.md") -> str:
    meta_lines: list[str] = []
    for ln in payload.splitlines()[:15]:
        stripped = ln.strip()
        if any(stripped.startswith(prefix) for prefix in RELAY_META_PREFIXES):
            meta_lines.append(stripped)
    cue = f"Attached: {filename}. Process the full attached file as the complete message and respond accordingly."
    if meta_lines:
        return "\n".join(meta_lines) + "\n\n" + cue
    return cue


def prepare_call_args(
    tool: str,
    args: dict,
    attach_paths: list[str] | tuple[str, ...] = (),
    auto_attach_bytes: int = 8192,
) -> tuple[dict, bool, str | None]:
    """Prepare tool call args, encoding explicit --attach files or auto-attaching large run_shortcut payloads.

    Returns (prepared_args, did_auto_attach, original_payload).
    """
    out = dict(args)
    did_auto_attach = False
    original_payload: str | None = None

    attachments = list(out.get("attachments") or [])
    if attach_paths:
        for p in attach_paths:
            attachments.append(build_attachment_from_path(p))

    if (
        tool == "run_shortcut"
        and not attachments
        and auto_attach_bytes > 0
        and isinstance(out.get("payload"), str)
        and len(out["payload"].encode("utf-8")) > auto_attach_bytes
    ):
        original_payload = out["payload"]
        raw_bytes = original_payload.encode("utf-8")
        attachments.append(
            {
                "name": "relay_payload.md",
                "mimeType": "text/markdown",
                "base64": base64.b64encode(raw_bytes).decode("ascii"),
            }
        )
        out["payload"] = extract_relay_cue(original_payload, "relay_payload.md")
        did_auto_attach = True

    if attachments:
        if len(attachments) > MAX_ATTACHMENT_COUNT:
            raise ValueError(f"Too many attachments: {len(attachments)} (max {MAX_ATTACHMENT_COUNT})")
        total_bytes = 0
        normalized: list[dict[str, str]] = []
        for item in attachments:
            name = sanitize_attachment_name(str(item["name"]))
            b64 = str(item["base64"])
            total_bytes += _decoded_b64_size(b64)
            if total_bytes > MAX_TOTAL_ATTACHMENT_BYTES:
                raise ValueError(
                    f"Total attachment size ({total_bytes} bytes) exceeds limit ({MAX_TOTAL_ATTACHMENT_BYTES} bytes)"
                )
            normalized.append(
                {
                    "name": name,
                    "mimeType": str(item.get("mimeType") or _guess_mime(name)),
                    "base64": "".join(b64.split()),
                }
            )
        out["attachments"] = normalized

    return out, did_auto_attach, original_payload

if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
try:
    import websockets
except ImportError:
    print(json.dumps({"ok": False, "error": "websockets package required: pip install websockets"}))
    sys.exit(1)

DEFAULT_URL = "ws://127.0.0.1:8765/mcp-client"
DEFAULT_TOKEN = "broant-secret-key"


def resolve_auth_token() -> str:
    for env_key in ("BROANT_BRIDGE_TOKEN", "NANOBROWSER_BRIDGE_TOKEN"):
        val = os.environ.get(env_key, "").strip()
        if val:
            return val
    for folder in (".broant", ".nanobrowser"):
        token_file = Path.home() / folder / "bridge.token"
        if token_file.is_file():
            try:
                val = token_file.read_text(encoding="utf-8").strip()
                if val:
                    return val
            except OSError:
                pass
    return DEFAULT_TOKEN


async def send_command(payload: dict, expect_terminal: str, url: str = DEFAULT_URL, token: str | None = None, timeout: float = 15.0):
    auth_token = token or resolve_auth_token()
    try:
        async with websockets.connect(
            url,
            ping_interval=None,
            additional_headers={"x-bridge-token": auth_token},
        ) as ws:
            payload["auth_token"] = auth_token
            if "request_id" not in payload:
                payload["request_id"] = "ctl-" + str(asyncio.get_event_loop().time())
            req_id = payload["request_id"]

            envelope = {
                "__relay": True,
                "correlation_id": req_id,
                "expect_terminal": expect_terminal,
                "payload": payload,
            }
            await ws.send(json.dumps(envelope))

            while True:
                raw = await asyncio.wait_for(ws.recv(), timeout=timeout)
                msg = json.loads(raw)
                if msg.get("type") in ("status_result", "tool_result", "task_result", "session_closed", "error"):
                    return msg
    except Exception as e:
        return {"ok": False, "error": f"Bridge error ({type(e).__name__}): {str(e) or repr(e)}"}

def main():
    parser = argparse.ArgumentParser(description="BroAnt CLI Control Helper")
    subparsers = parser.add_subparsers(dest="subcommand", required=True)

    # Status
    p_status = subparsers.add_parser("status", help="Get open tabs and status")
    p_status.add_argument("--active-only", action="store_true", help="Return active tab only (~10ms)")
    p_status.add_argument("--query", type=str, help="Search query in tab title or URL")
    p_status.add_argument("--domain", type=str, help="Domain filter")
    p_status.add_argument("--limit", type=int, default=20, help="Max tabs to return")

    # Read
    p_read = subparsers.add_parser("read", help="Read tab contents")
    p_read.add_argument("--tab-id", type=int, help="Target tab ID")
    p_read.add_argument("--session-id", type=str, help="Reuse sticky session ID")
    p_read.add_argument("--position", choices=["top", "viewport", "bottom"], default="top")
    p_read.add_argument("--find", type=str, help="Text to search on page")
    p_read.add_argument("--max-chars", type=int, default=20000)
    p_read.add_argument("--offset", type=int, default=0)
    p_read.add_argument("--ephemeral", action="store_true", default=True, help="Auto-close session after reading")

    # Close
    p_close = subparsers.add_parser("close", help="Close sticky session")
    p_close.add_argument("--session-id", type=str, default="", help="Session ID to close (blank closes all)")

    # Generic call
    p_call = subparsers.add_parser("call", help="Invoke any direct bridge tool")
    p_call.add_argument("tool", type=str, help="Tool name (observe, act, fill, upload, etc.)")
    p_call.add_argument("--tab-id", type=int, help="Target tab ID")
    p_call.add_argument("--session-id", type=str, help="Reuse sticky session ID")
    p_call.add_argument("--args-json", type=str, default="{}", help="JSON string of tool args")
    p_call.add_argument("--args-file", type=str, help="Path to JSON file of tool args")
    p_call.add_argument("--stdin", action="store_true", help="Read JSON tool args from UTF-8 stdin")
    p_call.add_argument("--attach", action="append", default=[], help="Attach local file(s) (repeatable, max 5)")
    p_call.add_argument(
        "--auto-attach-bytes",
        type=int,
        default=8192,
        help="Auto-attach run_shortcut payload as relay_payload.md above this UTF-8 byte size (0 disables)",
    )

    args = parser.parse_args()

    if args.subcommand == "status":
        cmd = {
            "type": "get_status",
            "active_only": args.active_only,
            "query": args.query,
            "domain": args.domain,
            "limit": args.limit
        }
        res = asyncio.run(send_command(cmd, expect_terminal="status_result"))
        print(json.dumps(res, indent=2, ensure_ascii=False))

    elif args.subcommand == "read":
        read_args = {
            "maxChars": args.max_chars,
            "offset": args.offset,
            "position": args.position,
            "ephemeral": args.ephemeral,
        }
        if args.find is not None:
            read_args["find"] = args.find
        cmd = {
            "type": "call_tool",
            "action": "call_tool",
            "tool": "text",
            "session_id": args.session_id or None,
            "target": {"mode": "tab_id", "tab_id": args.tab_id} if args.tab_id else {"mode": "active_tab"},
            "args": read_args,
        }
        res = asyncio.run(send_command(cmd, expect_terminal="tool_result"))
        print(json.dumps(res, indent=2, ensure_ascii=False))

    elif args.subcommand == "close":
        cmd = {
            "type": "close_session",
            "session_id": args.session_id
        }
        res = asyncio.run(send_command(cmd, expect_terminal="session_closed"))
        print(json.dumps(res, indent=2, ensure_ascii=False))

    elif args.subcommand == "call":
        if args.stdin:
            tool_args = json.loads(sys.stdin.read())
        elif args.args_file:
            tool_args = json.loads(Path(args.args_file).read_text(encoding="utf-8"))
        else:
            tool_args = json.loads(args.args_json)

        prepared_args, did_auto_attach, original_payload = prepare_call_args(
            args.tool,
            tool_args,
            attach_paths=args.attach,
            auto_attach_bytes=args.auto_attach_bytes,
        )

        def _build_cmd(call_args: dict) -> dict:
            if args.tool == "run_shortcut":
                shortcut_id = call_args.get("shortcut_id", "web-reasoning-relay")
                return {
                    "type": "run_shortcut",
                    "shortcut_id": shortcut_id,
                    "tab_id": args.tab_id,
                    "session_id": args.session_id or None,
                    "args": call_args,
                }
            return {
                "type": "call_tool",
                "action": "call_tool",
                "tool": args.tool,
                "session_id": args.session_id or None,
                "target": {"mode": "tab_id", "tab_id": args.tab_id} if args.tab_id else {"mode": "active_tab"},
                "args": call_args,
            }

        ws_timeout = (
            max(30.0, float(prepared_args.get("timeout_ms", 120_000)) / 1000.0 + 15.0)
            if args.tool == "run_shortcut"
            else 30.0
        )
        res = asyncio.run(send_command(_build_cmd(prepared_args), expect_terminal="tool_result", timeout=ws_timeout))
        err_blob = json.dumps(res.get("error", ""), ensure_ascii=False)
        if did_auto_attach and original_payload is not None and not res.get("ok", False) and "file_uploads_disabled" in err_blob:
            print(
                "[broant_ctl] WARN: file_uploads_disabled; retrying auto-attached payload inline once.",
                file=sys.stderr,
            )
            fallback_args = dict(prepared_args)
            fallback_args.pop("attachments", None)
            fallback_args["payload"] = original_payload
            res = asyncio.run(send_command(_build_cmd(fallback_args), expect_terminal="tool_result", timeout=ws_timeout))
        print(json.dumps(res, indent=2, ensure_ascii=False))

if __name__ == "__main__":
    main()
