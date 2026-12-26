# BroAnt Communication & Architecture Protocol

This document defines the two-layer communication architecture of the **BroAnt Agent Bridge**:
1. **Transport Layer (L1):** `broant-mcp` ↔ `BroAnt Extension` (WebSocket + Chrome DevTools Protocol).
2. **Application Relay Layer (L2):** `broant-relay/v1` (Local Agent ↔ Remote Web Architect).

---

## 1. Transport Layer (L1): broant-mcp ↔ BroAnt Extension

The transport layer provides a secure, low-latency bridge between local MCP clients (Antigravity, Claude Desktop, Cursor, Python scripts) and the user's real browser session (Opera GX / Google Chrome).

| Parameter | Specification & Invariant |
| :--- | :--- |
| **Address** | Strictly loopback: `ws://127.0.0.1:8765` (overridable via `BROANT_BRIDGE_PORT`). |
| **Authentication** | Shared secret token (`BROANT_BRIDGE_TOKEN` or `~/.broant/bridge.token`). Verified with constant-time comparison (`crypto.timingSafeEqual`) and strict `chrome-extension://*` Origin validation. |
| **Multiplexing** | **Auto-Electing Leader/Relay Hub:** The first process binding port 8765 acts as Leader; subsequent processes catching `EADDRINUSE` transparently operate as Relays to the existing Hub. |
| **Keep-Alive (MV3)** | Heartbeat ping/pong every 20s + `chrome.alarms` watchdog every 30s to prevent Manifest V3 background service worker termination. |
| **Session Lifecycle** | Sticky CDP sessions with idle TTL (60s). Instant disconnection and release when `ephemeral: true` or upon client socket closure (`ws.onclose`). |
| **Timeout Notification** | Before evicting expired `pendingRelay` entries, `bridge-hub.ts` emits an explicit `{ type: 'error', ok: false, correlation_id, request_id, error: '...' }` frame to open relay WebSockets so clients never stall silently. |
| **File Upload Gate** | Both `call_tool:upload` and `run_shortcut` `attachments` are gated behind `bridgeAllowFileUploads` (default `false` in **Options → Bridge & MCP → Allow File Uploads**). When disabled, the dispatcher rejects with `file_uploads_disabled`. |
| **Injection Defense** | All web DOM content returned to AI models is wrapped in `<untrusted_browser_content source="...">...</untrusted_browser_content>`. |

### Defense-in-Depth Security Invariants
1. **Physical Session-Only Arming:**
   - The browser extension's physical toggle switch (`Agent Bridge: ON/OFF`) strictly resets to `OFF` whenever the browser starts (`chrome.runtime.onStartup.addListener(...)`).
   - Browser automation cannot be triggered passively or persistently across browser restarts without explicit user enablement in the current browser session.
2. **Daemon Air-Gap Protection:**
   - If port 8765 is closed, local agents must **never** silently spawn the background bridge daemon without user consent. The agent must prompt the user for permission.
3. **Loopback Only:**
   - The WebSocket server strictly binds to `127.0.0.1`. Remote network interfaces are never bound.

---

## 2. Application Relay Layer (L2): broant-relay/v1

The `broant-relay/v1` protocol enables structured, high-speed, two-way collaboration between the local execution layer (Antigravity / local LLMs) and high-parameter remote Web Architects (**Google Gemini, Anthropic Claude, OpenAI ChatGPT, DeepSeek**).

### High-Speed Atomic Dispatch & Integrity Verification
To eliminate UI latency and text scrambling in rich-text editors (ProseMirror, Quill, contenteditable):
- `run_shortcut` (`web-reasoning-relay`) uses an atomic insertion chain in `src/bridge/shortcut-runner.ts` (`paste` → `execCommand_atomic` → `native_setter` → `textContent_atomic`) without synchronous `2000`-char chunking.
- After each attempt, `src/bridge/text-integrity.ts` verifies the read-back text using FNV-1a hash + normalized comparison (`strict` or `collapsed_newlines` after CRLF/NBSP/ZWSP normalization).
- **Fail-closed gate:** If verification fails, execution halts immediately with `payload_integrity_mismatch` (never submits / presses Enter).
- For direct CDP typing (`src/browser-control/core/tools/text.ts`), chunking thresholds are `16000` / `8000` with `collapseToEnd` before subsequent chunks.

### Large Context Transport (`attachments` & `pack_context.py`)
- **Caps & sanitization** (shared by `src/bridge/shortcut-runner.ts`, `packages/mcp/src/server.ts`, and `scripts/broant_ctl.py`): max **5** files, max **8 MiB** (`8388608` B) total decoded size, strict base64, basename-only sanitized filenames (`<= 180` chars, control chars stripped).
- **`browser_upload`** accepts strictly one of `paths` or `attachments`.
- **`run_shortcut`** uploads `attachments` before filling the composer via `input[type="file"]` → `ClipboardEvent('paste')` → `DragEvent('drop')` (`DataTransfer`), returning `attachments_uploaded` and `attachment_method` (`file_input` / `composer_paste` / `composer_drop`). Fails closed with `attachment_upload_failed` on error (never submits).
- **`scripts/broant_ctl.py call`**: supports repeatable `--attach <file>` and `--auto-attach-bytes` (default `8192`, `0` disables). Auto-attached oversized `run_shortcut` payloads are sent as `relay_payload.md` with a short metadata cue; on `file_uploads_disabled`, **only** auto-attached payloads retry inline once (explicit `--attach` always fails loudly).
- **`scripts/pack_context.py`** (stdlib Python 3.11+, works on any repo via `--root`):
  - `pack`: packs repo files into `<= 280 KiB` (`286720` B) `.md` shards with dynamic backtick fences, secret/binary/lockfile exclusion (retaining `.env.example`/`.sample`/`.template`), overlap split for oversized single files, `<!-- EOF: part X/Y, files=N, bytes=B -->`, and `manifest.json`.
  - `map`: builds a Python `ast` + TS/JS symbol repo-map ending with `<!-- EOF: repo-map, ... -->`.

### 3-Gate Pause-Safe Waiting (`wait-idle.ts`)
- **Gate A (Busy Signals):** Scans strong signals (`button:Stop/Cancel`, `[role="progressbar"]`, `[data-streaming="true"]`, `[data-is-streaming="true"]`) separately from ambient `[aria-busy="true"]` so permanent SPA wrappers can never mask a real Stop button. Skips elements inside hidden/inert/`aria-hidden="true"`/`opacity: 0` ancestors.
- **Pre-submit baseline:** `executeBridgeShortcut` records the idle `ariaBusyCount` before upload/fill (when no strong busy signal is active) and passes it as `baseline_aria_busy_count`; only **new** `aria-busy="true"` nodes above baseline or any strong busy signal block Gate B/Gate C.
- **Gate B (Sentinel):** Exits immediately when a new `until_text` occurrence appears and Gate A is clear.
- **Gate C (Quiescence):** Exits `done` (`quiescent`) once text length, child count, and tail FNV-1a hash stay unchanged for `stability_ms`.

---

### Request Wire Format (`local_to_architect`)

Sent as a single payload consisting of a YAML header followed by three mandatory Markdown sections (or a short header + cue referencing attached `.md` shard(s) generated by `pack_context.py`):

```yaml
protocol: broant-relay/v1
direction: local_to_architect
task_id: "<unique-task-id>"
hop: 1/3 # default circuit breaker <= 3 (may be overridden by explicit user instruction)
repo: "RepoName"
branch: "current-branch"
```

```markdown
## Goal
1-2 concise sentences defining what needs to be solved, reviewed, or designed.

## Execution Report
- Status: Git status (branch, modified files, last commit).
- Test / Build Suite: Passing count, failing assertions, clean error stack traces (no raw noise).
- Diff / Evidence: Minimal relevant code snippets and exact line numbers.

## Requested From Architect
Numbered list of specific architectural questions, patch reviews, or design decisions.
```

---

### Response Wire Format (`architect_to_local`)

The remote Architect returns a **single valid JSON code block** (`json`) immediately followed on a new line by the completion sentinel `<!-- BROANT_DISPATCH_END -->`. No conversational filler outside the JSON block is permitted.

```json
{
  "protocol": "broant-relay/v1",
  "task_id": "<matching-task-id>",
  "status": "continue | done | need_user",
  "summary": "Concise technical evaluation and verdict.",
  "assessment": {
    "working_tree": "healthy | needs_attention",
    "notes": "Key observations or architectural suggestions"
  },
  "actions": [
    {
      "tier": 1,
      "type": "read_files | apply_patch | run_cmd",
      "cmd": "optional shell command",
      "file": "optional target file path",
      "instructions": "optional exact patch instructions",
      "reason": "Why this action is needed"
    }
  ],
  "report_back": false
}
```
`<!-- BROANT_DISPATCH_END -->`

---

## 3. Security Execution Matrix (`actions[].tier`)

Every action returned by the Architect is categorized into one of three permission tiers:

| Tier | Category | Allowed Operations | Execution Policy |
| :---: | :--- | :--- | :--- |
| **Tier 1** | **Read / Test** | `git status`, `git diff`, reading repository files, running unit tests and linters. | **Automatic:** Local agent executes without pausing. |
| **Tier 2** | **Edit / Build** | Code modifications, refactoring, and local builds on a non-main branch or clean revertible working tree. | **Automatic:** Safe to execute automatically. |
| **Tier 3** | **Approval Required** | Commits directly to `master`/`main`, `git push`, deleting files, installing new dependencies, accessing `.env` or tokens, any action outside the active project workspace. | **Mandatory Pause:** Local agent must display the exact command and obtain explicit user approval. |

---

## 4. Multi-Provider Provider Matrix

The protocol is agnostic of the remote LLM provider. The local agent discovers the active chat tab via `browser_list_tabs({ active_only: true })`:

| Provider | Web URL Pattern | Context Window | Best Use Case |
| :--- | :--- | :--- | :--- |
| **Google Gemini** | `gemini.google.com` | 1M – 2M tokens | Large codebase dumps, full backtest logs, multimodal visual diffs. |
| **Anthropic Claude** | `claude.ai` | 200k tokens | Complex architectural refactoring, deep code reviews, precise typing. |
| **OpenAI ChatGPT** | `chatgpt.com` | 128k tokens | o1 / o3-mini reasoning, mathematical verification, logic puzzles. |
| **DeepSeek** | `chat.deepseek.com` | 64k – 128k tokens | DeepSeek-R1 open weights reasoning, algorithmic optimization. |
