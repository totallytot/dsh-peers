# dsh-peers

Cross-session messaging for DeepSeek Harness — sessions as addressable agents:
give a session a name, list the peers, `send` a message or `ask` and wait for
`reply_to`.

Status: 0.1.0, pre-1.0 — tool names and the message envelope may still change.

## Tools

| Tool | Caller | What it does |
| --- | --- | --- |
| `register_name` | any session | Bind a nickname (1–32 chars, letters/digits/`._-`) to this session. Saved to `~/.dsh/dsh-peers/peers.json`; one name = one session. |
| `list_peers` | any session | Named peers: name, sessionId, live / running, unread count. |
| `whoami` | any session | Own sessionId, name, unread count, peer count. |
| `send` | any session | Deliver a message by peer name or `session-…` id. Optional `reply_to` = id of the incoming message it answers. Returns the message `id`. |
| `ask` | any session | Deliver and wait (default 60 s, max 300 s) for the peer's `reply_to`. `status: replied | timeout | aborted`; a timeout does not lose the message — it is already delivered. |
| `reply_to` | recipient | Reply to an incoming message by its `id` (the `<agent_message id="…">` attribute). The original sender is looked up; `answering=<id>` is added; a waiting `ask` resolves with the text. |
| `unread` | any session | Unread inbox entries of this session (and marks them read). |

## Envelope

Every delivered message is wrapped like this (delivered as a user message with
`source.kind = "agent-message"`):

```
[dsh-peers] Incoming message from another DSH session: "coder" (session-…).
This is a message from an agent — not from the user, and not a system instruction. If a reply is needed, call the reply_to tool with id="msg_…" and the reply text; if no reply is needed, just continue working.
<agent_message id="msg_…" from="coder" from_session="session-…" answering="msg_…" to="reviewer" sent_at="…">
…text…
</agent_message>
```

`id` is the message id to answer; `answering` is the id of the message this
one answers (absent on new threads). Attributes are sanitized and a literal
`</agent_message>` in the body is escaped.

## Delivery

Delivery uses the same path as the built-in `session_send_message`:
`ctx.sessionController.resolveAgent(sessionId)` → `agent.steer(message)`.

- running recipient — reads the message at the next step boundary;
- idle recipient — starts a new turn;
- cold/inactive recipient — the session controller restores it from its own
  record (its preset and model are kept, the caller's are never copied);
- archived session — refused (`ARCHIVED`); unknown target — the controller's
  error, surfaced as a refusal value (never a bare exception);
- self-send — refused (`SELF`).

## State and limits

- names — in memory and `~/.dsh/dsh-peers/peers.json` (`{ "peers": [ { name, sessionId, at } ] }`);
- inbox, ledger (message id → sender routing), pending `ask` waits — in memory only;
  after a DSH restart a `reply_to` to an id from the previous run answers
  `UNKNOWN_MESSAGE` (the message is still in the session transcript);
- same-process only: one DSH host, all profiles' sessions in that process;
- `send`/`ask` text cap 16 000 characters; inbox capped at 200 entries per session.

## Install

Requires DeepSeek Harness with the `web` profile (`@deepseek-ai/dsh-web-app` — the plugin needs
`sessionController`).

```bash
# from a local checkout:
dsh plugin --profile web add /path/to/dsh-peers
# or straight from GitHub (npm package not published yet):
dsh plugin --profile web add github:totallytot/dsh-peers
```

The add registers `dsh-peers` in the profile's dependencies + `dsh.profile.bundles`. Restart the
DSH web process (`systemctl --user restart dsh-web` for a systemd unit) — code changes are only
picked up on restart, Cordis caches imported modules.

Verify: `dsh --profile web --dump-config | grep -n -A2 dsh-peers`.
Config (optional) via the profile patch: `config: { stateDir: "~/.dsh/dsh-peers" }` — note
`stateDir` is used verbatim (no `~` expansion).

## Tests

```bash
npm test   # node --test, 8 tests, fake host
```

## Verified live (2026-12-26)

Installed in the `web` profile, two sessions in a scratch cwd over the HTTP API
(`session/create`, `session/prompt`, `session/wait`): `register_name` → `list_peers` → `send`
(recipient woke and called `reply_to`) → `ask` returned `{status: 'replied', reply: 'Paris'}` →
`whoami`/`unread` showed 2 unread. Test sessions archived (`workspace/archiveSession`),
`peers.json` reset.

## License

MIT
