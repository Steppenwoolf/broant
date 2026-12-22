---
name: web-reasoning-relay
description: Send a message to an open web AI chat tab (Google AI Mode, Gemini, Claude, ChatGPT, DeepSeek), wait pause-safely for completion, and extract the latest reply in 1 MCP call.
disable-model-invocation: true
user-invocable: true
metadata:
  nanobrowser:
    kind: recipe
    zero-tool: true
    domains-json: ["google.com", "gemini.google.com", "claude.ai", "chatgpt.com", "chat.deepseek.com"]
    locators-json: {"composer":[{"role":"textbox","name":"ask|prompt|message|поставте запитання|написати|send a message"},{"attr":{"contenteditable":"true","role":"textbox"}},{"css":"rich-textarea [contenteditable=true], textarea"}],"response_containers":[{"css":"[data-message-author-role='assistant'], message-content, .ds-markdown, main article, [role='article']"}]}
    wait-policy-json: {"pollMs":7000,"stabilityMs":15000,"maxWaitMs":420000,"minInitialGraceMs":2500,"requireNotBusy":true,"sentinelOptional":true}
---
Reference declarative skill for two-way collaboration with web reasoning models via `browser_run_shortcut`.
Arguments:
- `payload` (required string): message text to fill and submit.
- `sentinel` (optional string): fast-path completion marker (e.g. `BROANT_DISPATCH_END`).
- `timeout_ms` (optional number): overrides `waitPolicy.maxWaitMs` (up to `420000`).
