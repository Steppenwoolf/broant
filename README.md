<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/banner-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="public/brand/banner-light.webp">
    <img src="public/brand/banner-dark.webp" alt="BroAnt" width="100%">
  </picture>
</div>

# BroAnt 🐜

> **Hardworking AI Browser Worker & Native MCP Bridge**  
> *Local-First Headful AI Browser Runtime for Claude Code, Cursor, Antigravity, and Local LLMs.*

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Tests: 983 Passed](https://img.shields.io/badge/Vitest-983%20passed-brightgreen.svg)]()
[![MCP: Native](https://img.shields.io/badge/MCP-Native%20Stdio%20%2B%20Hub-orange.svg)]()
[![Platform: Chrome MV3](https://img.shields.io/badge/Platform-Chrome%20MV3-yellow.svg)]()

---

## 🌟 What is BroAnt?

**BroAnt** (Browser + Worker Ant 🐜) turns your everyday Google Chrome into an industrious, autonomous browser runtime for external AI coding assistants and local LLMs.

Unlike headless tools (Playwright/Puppeteer) that launch empty profiles and trigger anti-bot challenges, BroAnt works directly inside your **real, authenticated browser sessions**. External AI agents can inspect pages, fill forms, click buttons, take screenshots, and run autonomous tasks through a standardized **Model Context Protocol (MCP)** server.

---

## ⚡ Core Capabilities

### 1. Native MCP Server (`broant-mcp`)
- **14 Core Browser Tools**:
  - `browser_navigate`: Navigate active or new tabs cleanly.
  - `browser_click`: Click, double-click, hover, press Enter, or focus interactive elements using element refs (`ref: "e12"`).
  - `browser_fill`: Single or multi-field form completion (`fields: { e1: "user", e2: "pass" }`).
  - `browser_observe`: Accessibility-tree DOM snapshot with interactive refs (pre-slice URL compaction; set `include_full_urls: true` to disable).
  - `browser_read`: Extract text content or articles with pagination offsets, `tab_id`, shadow-DOM-aware `selector`, and `tail_items` extraction.
  - `browser_screenshot`: Multimodal vision returning native MCP image content (`ref` crop, `full_page`, bounding box `labels`, `tab_id` supported).
  - `browser_upload`: Attach local files to `<input type="file">` elements via strictly one of `paths` or base64 `attachments` (max 5 files, 8 MiB decoded total, basename-only sanitization; opt-in via Settings → `1. Bridge & MCP` → **Allow File Uploads**, otherwise returns `file_uploads_disabled`).
  - `browser_list_tabs`: Query open tabs and active debugging sessions with compact URLs/titles and optional `workspace_only: true` filtering.
  - `browser_bind_workspace`: Explicitly bind a working tab into an isolated `WorkspaceLease` (`primaryTabId`, `memberTabIds`, `fingerprints`) without auto-hijacking unrelated user tabs.
  - `browser_wait`: Extension-local, pause-safe 3-gate wait loop (`poll_interval_ms: 5000..15000`, default `7000`, `stability_ms: 15000`, `timeout_ms` up to `420000` ms) with zero-reflow probing, ancestor visibility/`inert`/`aria-hidden` filtering, separate strong busy vs ambient `aria-busy="true"` baseline tracking, and `require_change` / sentinel counting.
  - `browser_list_shortcuts`: List declarative `SKILL.md` Shortcuts exposed to the bridge.
  - `browser_run_shortcut`: Execute a declarative 1-call `[upload] → fill (atomic + FNV-1a verified) → wait → extract` shortcut against a bound tab.
  - `browser_close_session`: Detach CDP debugger cleanly.
  - `browser_run_agent_task`: Delegate complex, multi-step autonomous browsing tasks.
- **Resource `browser://tabs`**: Instant list of open tabs and debugging sessions without burning LLM tool turns.

### 2. BroAnt v1.0.0: Workspace Isolation, Pause-Safe Wait & Shortcuts
- **Explicit `WorkspaceLease`**: Bind the exact tab an agent owns via `browser_bind_workspace({ tab_id })` so you can freely browse in other tabs while the agent stays scoped to its workspace.
- **Pause-Safe `browser_wait` & Ambient `aria-busy` Baseline**: Built for long-running web tasks and reasoning models that pause mid-output. Uses a zero-reflow `pageDomProbe` (`textContent` + `childElementCount` + tail-16KB FNV-1a hash), filters hidden/`inert`/`aria-hidden` ancestors, scans strong busy signals (`button:Stop/Cancel`, `progressbar`, `data-streaming`) independently from ambient `aria-busy="true"`, and compares against a pre-submit `baseline_aria_busy_count` in `run_shortcut` so permanent SPA wrappers cannot stall completion at the deadline. Tracks `everSawBusy`, `initial_change_timeout_ms` (`45s`), and `sentinelCount > initialSentinelCount` to avoid self-matching tokens inside the sent prompt.
- **Atomic Integrity-Verified Text Dispatch & Large-Context Attachments**: `run_shortcut` inserts text atomically (`paste` → `execCommand_atomic` → `native_setter` → `textContent_atomic`) without synchronous `2000`-char chunking and verifies read-back via `src/bridge/text-integrity.ts` (FNV-1a hash, `strict` or `collapsed_newlines`), failing closed with `payload_integrity_mismatch` before submit. Optional `attachments` upload before fill (`file_input` → `composer_paste` → `composer_drop`, returning `attachments_uploaded` and `attachment_method`; gated by `bridgeAllowFileUploads`, fail-closed with `attachment_upload_failed`).
- **Context Packer & CLI Helper (`scripts/`)**: `scripts/pack_context.py` (stdlib Python 3.11+, any repo via `--root`) creates `<= 280 KiB` `.md` shards (`pack`, with `<!-- EOF: part X/Y, ... -->` & `manifest.json`) and Python/TS/JS symbol maps (`map`). `scripts/broant_ctl.py call run_shortcut` adds `--attach` (repeatable, max 5) and `--auto-attach-bytes` (default `8192`, single inline retry on `file_uploads_disabled` only when auto-attached), with dynamic `ws_timeout`.
- **URL & Title Compaction**: `compactUrl(url, 160)` and `compactTitle(title, 140)` run **before** `bottom` slicing in `observe` and `scoped-read`, dramatically cutting token overhead on pages with huge tracking/query URLs. Pass `include_full_urls: true` when raw URLs are needed.
- **Declarative `SKILL.md` Shortcuts**: Extend YAML frontmatter in `SKILL.md` with `domains`, `locators` (`LocatorSpec[]`), and `waitPolicy`. Includes the reference [`skills/web-reasoning-relay/SKILL.md`](skills/web-reasoning-relay/SKILL.md) for `google.com`, `gemini.google.com`, `claude.ai`, `chatgpt.com`, and `chat.deepseek.com` (`.ds-markdown` + fallback extraction).
- **Hardened Domain Policy Gate**: `assertTabAllowedForBridge` enforces `http:`/`https:`, user `allowedDomains`, and `shortcut.domains` (`SHORTCUT_DOMAIN_MISMATCH`) before script injection. Locators and matchers are validated (`isValidLocatorSpec`, `sanitizeWaitPolicy`, ReDoS-safe `compileSafeMatcher`).

### 3. Auto-Electing Hub (`127.0.0.1:8765`)
- Run multiple IDE instances simultaneously (Cursor + Claude Code + Antigravity) with zero `EADDRINUSE` conflicts.
- First process auto-elects as **Leader**; subsequent processes automatically connect as **Relays**.
- Automatic leader re-election with random jitter if the active Leader terminates.
- Emits explicit `{ type: 'error', ok: false, correlation_id, request_id }` frames to open relay WebSockets when `pendingRelay` requests time out (no silent hangs).

### 4. Real Browser Sessions — Zero Bans & No Captchas
- Operates inside your existing Chrome window with all your active logins (Google, GitHub, trading portals, internal VPN intranets).
- Bypasses Cloudflare Turnstile and bot-checks naturally without fake fingerprints.

### 5. Local LLM Optimization & Zero-Tool Recipes
- **Smart DOM Pruning**: Prunes noise attributes, repetitive lists, and SVG bloat to compress page representation under 14,000 characters.
- **Compact Tool Mode & KV-Cache Preservation**: Automatically trims rarely used tools (`LOCAL_COMPACT_OFF`) and delays context elision (`0.85 × threshold`) for local servers (LM Studio, Ollama) to preserve prompt prefix caching.
- **Zero-Tool Recipes**: Deterministic 1-click pipelines (`extract → llm → act/notify`) without tool-schema overhead, including built-in `/summarize-fast`, `/extract-table`, and `/draft-reply` actions.

### 6. Floating Mini-Rail HUD, Page Monitors & Safety
- **Floating Mini-Rail HUD**: Shadow-DOM overlay on web pages with 1-click Quick Actions, `+ Watch this page`, DOM pruning toggle (`14k` / `standard`), and live MCP/Agent status LEDs.
- **Background Page Monitors**: Scheduled `chrome.alarms` watchers using line-diff detection (`diffLines`) that skip LLM calls when page content has not changed.
- **Visual Safety & Hardened Permissions**: Border indicators on tabs under active MCP control, nonce-bounded untrusted content isolation, opt-in file uploads (`bridgeAllowFileUploads: false` by default), and a persistent 200-entry Diagnostic Log viewer in Settings → Data (with analytics disabled by default).

---

## 🚀 Quick Start

### 1. Build & Load the Extension
```bash
# Clone the repository
git clone https://github.com/Steppenwoolf/broant.git
cd broant

# Install dependencies and build extension
pnpm install --no-engine-strict
pnpm run build
```
1. Open Chrome and go to `chrome://extensions/`.
2. Turn ON **Developer mode** (top right).
3. Click **Load unpacked** and select the `dist/` directory.

### 2. Enable Agent Bridge
1. Open BroAnt Settings → **Agent Bridge**.
2. Switch **Agent Bridge** ON (default port: `8765`).
3. Click **Copy Config** to copy your tailored MCP setup with your unique token.

### 3. Connect Your AI Assistant

Add BroAnt to your AI client configuration:

#### Claude Desktop / Claude Code (`claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "broant": {
      "command": "npx",
      "args": ["-y", "broant-mcp"],
      "env": {
        "BROANT_BRIDGE_TOKEN": "your-auth-token-from-settings"
      }
    }
  }
}
```

#### Cursor (`.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "broant": {
      "command": "npx",
      "args": ["-y", "broant-mcp"],
      "env": {
        "BROANT_BRIDGE_TOKEN": "your-auth-token-from-settings"
      }
    }
  }
}
```

---

## 🏗️ Monorepo Structure

```text
broant/
├── packages/
│   └── mcp/                  # Standalone MCP server package (broant-mcp)
│       ├── src/
│       │   ├── bridge-hub.ts # Auto-Electing Leader/Relay WebSocket Hub & WorkspaceLease
│       │   ├── cli.ts        # CLI entrypoint & stdio transport
│       │   ├── protocol.ts   # Protocol definitions, token auto-gen & auth guards
│       │   ├── server.ts     # 14 MCP tools & browser://tabs resource
│       │   └── url-compact.ts # URL/title compaction utilities
│       └── package.json
├── scripts/
│   ├── broant_ctl.py         # CLI WebSocket helper (--attach, --auto-attach-bytes, dynamic ws_timeout)
│   ├── pack_context.py       # Reusable <= 280 KiB .md shard packer & Python/TS/JS repo-map generator
│   └── test_relay_tools.py   # Python unit tests for relay CLI & context packer
├── skills/
│   └── web-reasoning-relay/  # Reference declarative SKILL.md shortcut
├── src/
│   ├── bridge/               # Bridge client, dispatcher, wait-idle, text-integrity, scoped-read, shortcut-runner
│   ├── browser-control/      # CDP controller, DOM pruning & perception
│   ├── extension/            # Chrome MV3 background service worker
│   ├── options/              # Settings & Agent Bridge configuration UI
│   ├── side-panel/           # Built-in chat & copilot side panel
│   └── store/                # State & SKILL.md shortcut parsing/validation
├── NOTICE                    # Apache-2.0 fork attribution
└── wxt.config.ts             # Chrome extension build configuration
```

---

## 🧪 Testing & Verification

```bash
# Run unit & integration tests (82 files: 983 passed, 6 skipped)
npx vitest run

# Typecheck and build standalone MCP server
# Note: packages/mcp/tsconfig.json uses "noEmit": true; use tsup to emit dist/cli.js
cd packages/mcp
pnpm run typecheck
pnpm run build
```

---

## 📄 License & Attribution

- Licensed under the [Apache License, Version 2.0](LICENSE).
- Originally forked from [Nanobrowser](https://github.com/nanobrowser/nanobrowser).
- See [NOTICE](NOTICE) for full attribution details.
