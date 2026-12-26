# Changelog

## 0.1.0 — 2026-12-26

- First public version, named **dsh-peers** (worked in-house as `dsh-session-link`).
- Tools: `register_name`, `list_peers`, `whoami`, `send`, `ask`, `reply_to`, `unread`.
- Envelope `<agent_message id/from/from_session/answering/to/sent_at>`, sanitized attributes,
  escaped closing boundary.
- Delivery via `ctx.sessionController.resolveAgent()` → `agent.steer()` (same path as built-in
  `session_send_message`); archived / self / unknown targets are refusal values.
- `ask` waits for `reply_to` / `send(reply_to=…)` (default 60 s, max 300 s); timeout keeps the message.
- Nickname registry persisted to `~/.dsh/dsh-peers/peers.json`; inbox/ledger/pending in memory.
- 8 unit tests against a fake host.
- Verified live in the web profile against deepseek-v4.1-flash:1214-cloud (register_name → list_peers →
  send → reply_to → ask → whoami/unread).
