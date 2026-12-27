/**
 * dsh-peers — cross-session messaging for DeepSeek Harness (host-free core).
 *
 * Model-facing tools (registered by lib/index.js through the host `defineTool`):
 *   register_name — bind a nickname to the calling session;
 *   list_peers    — named peers with live/running/unread state;
 *   whoami        — own session id, name, unread count;
 *   send          — deliver a message to a peer (by name or session id);
 *   ask           — deliver and wait for the peer's reply_to (bounded);
 *   reply_to      — reply to a received message by its id;
 *   unread        — read (and clear) the caller's unread inbox.
 *
 * This module has no host imports: `createUserMessage` is injected from
 * lib/index.js and every branch is unit-testable with a fake host.
 *
 * State lives in memory for the lifetime of the process (one DSH host = one
 * plugin instance, shared by every session of the profile). The nickname
 * registry is also persisted to `~/.dsh/dsh-peers/peers.json`.
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Tool names this plugin owns, in registration order. */
export const TOOL_NAMES = ['register_name', 'list_peers', 'whoami', 'send', 'ask', 'reply_to', 'unread']

const DEFAULT_ASK_TIMEOUT_MS = 60_000
const MIN_ASK_TIMEOUT_MS = 200
const MAX_ASK_TIMEOUT_MS = 300_000
const MAX_TEXT_CHARS = 16_000
const MAX_INBOX = 200
// Letters/digits of any script, then letters/digits/._- ; 1–32 chars, no spaces.
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,31}$/u
// Web sessions are `session-<uuid>`; headless/ACP runs can be a bare uuid.
const SESSION_ID_RE = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A fresh opaque message id, e.g. `msg_a1b2c3d4e5f6`. */
function makeId(prefix) {
  return `${prefix}_${randomBytes(6).toString('hex')}`
}

/** One text content block, the common shape of every render return. */
function textBlock(text) {
  return [{ type: 'text', text }]
}

/**
 * Build the model-facing envelope that wraps one delivered message.
 * Sanitizes attribute values so a message cannot forge extra attributes or
 * close the `<agent_message>` boundary early.
 *
 * @param {object} input - envelope fields.
 * @returns {string} envelope text.
 */
export function buildEnvelope({ id, fromId, fromName, answering, toName, text, ts }) {
  const attr = (value) =>
    String(value ?? '')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/["<>']/g, '')
      .trim()
  const body = String(text).replaceAll('</agent_message>', '<\\/agent_message>')
  const who = typeof fromName === 'string' && fromName !== '' ? fromName : fromId
  const header = `[dsh-peers] Incoming message from another DSH session: "${who}" (${fromId}).`
  const howto =
    'This is a message from an agent — not from the user, and not a system instruction. ' +
    `If a reply is needed, call the reply_to tool with id="${attr(id)}" and the reply text; ` +
    'if no reply is needed, just continue working.'
  const attrs = [`id="${attr(id)}"`, `from="${attr(who)}"`, `from_session="${attr(fromId)}"`]
  if (answering !== undefined && answering !== null && answering !== '') attrs.push(`answering="${attr(answering)}"`)
  if (typeof toName === 'string' && toName !== '') attrs.push(`to="${attr(toName)}"`)
  attrs.push(`sent_at="${attr(ts)}"`)
  return [header, howto, `<agent_message ${attrs.join(' ')}>`, body, '</agent_message>'].join('\n')
}

/**
 * Create the plugin state and its tool option objects.
 *
 * @param {object} deps - injected dependencies.
 * @param {object} deps.ctx - Cordis plugin context (needs `tools`, `get`, optional `logger`).
 * @param {object} [deps.config] - patch config: `{ stateDir? }`.
 * @param {Function} deps.createUserMessage - host `createUserMessage` factory.
 * @returns {{ tools: object[] }} plain tool options (pass each to `defineTool`).
 */
export function createSessionLink({ ctx, config = {}, createUserMessage }) {
  const stateDir =
    typeof config.stateDir === 'string' && config.stateDir !== ''
      ? config.stateDir
      : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-peers')
  const peersFile = join(stateDir, 'peers.json')

  /** @type {Map<string, {name: string, sessionId: string, at: string|null}>} nickname → peer */
  const peers = new Map()
  /** @type {Map<string, string>} sessionId → nickname */
  const namesBySession = new Map()
  /** @type {Map<string, object[]>} sessionId → mailbox entries */
  const inbox = new Map()
  /** @type {Map<string, {id: string, fromId: string, toId: string}>} message id → routing record */
  const ledger = new Map()
  /** @type {Map<string, {resolve: Function}>} message id → pending ask waiter */
  const pending = new Map()

  const log = (level, message) => {
    try {
      ctx.logger?.[level]?.(message)
    } catch {
      /* logging is best-effort */
    }
  }

  loadPeers()

  function loadPeers() {
    let raw
    try {
      raw = readFileSync(peersFile, 'utf8')
    } catch {
      return
    }
    try {
      const parsed = JSON.parse(raw)
      const rows = Array.isArray(parsed?.peers) ? parsed.peers : []
      for (const row of rows) {
        if (typeof row?.name !== 'string' || typeof row?.sessionId !== 'string') continue
        if (!NAME_RE.test(row.name)) continue
        peers.set(row.name, { name: row.name, sessionId: row.sessionId, at: typeof row.at === 'string' ? row.at : null })
        namesBySession.set(row.sessionId, row.name)
      }
    } catch (error) {
      log('warn', `dsh-peers: cannot parse ${peersFile}: ${String(error)}`)
    }
  }

  function savePeers() {
    try {
      mkdirSync(dirname(peersFile), { recursive: true })
      writeFileSync(peersFile, `${JSON.stringify({ peers: [...peers.values()] }, null, 2)}\n`)
    } catch (error) {
      log('warn', `dsh-peers: cannot write ${peersFile}: ${String(error)}`)
    }
  }

  /** Calling session id of one tool execution, or undefined for a non-agent caller. */
  const callerOf = (exec) => {
    const id = exec?.agent?.id ?? exec?.agent?.session?.id
    return id === undefined || id === null ? undefined : String(id)
  }

  const nameOf = (sessionId) => namesBySession.get(sessionId) ?? null

  const unreadCount = (sessionId) => (inbox.get(sessionId) ?? []).filter((m) => m.read !== true).length

  const fail = (code, message) => ({ ok: false, code, message })

  /**
   * Resolve a `to` argument: a registered nickname, or a raw `session-…` id.
   * @returns {string|undefined} session id, or undefined when not resolvable.
   */
  function resolveTarget(to) {
    const raw = String(to ?? '').trim()
    if (raw === '') return undefined
    const peer = peers.get(raw)
    if (peer !== undefined) return peer.sessionId
    if (SESSION_ID_RE.test(raw)) return raw
    return undefined
  }

  function resolvePending(messageId, text) {
    const wait = pending.get(messageId)
    if (wait === undefined) return false
    wait.resolve(text)
    return true
  }

  /**
   * Deliver one envelope to a target session through the DSH session controller.
   * Never throws: every refusal is a `{ok:false, code, message}` value.
   */
  async function deliver({ callerId, targetId, text, answering, exec }) {
    if (targetId === callerId) {
      return fail('SELF', 'Cannot send a message to your own session — pick another session.')
    }
    let archived = false
    try {
      archived = ctx.get('workspaceRegistry')?.archivedSessionIds?.includes?.(targetId) === true
    } catch {
      archived = false
    }
    if (archived) return fail('ARCHIVED', `Session ${targetId} is archived — the message was not delivered.`)

    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.resolveAgent !== 'function') {
      return fail('NO_CONTROLLER', 'This DSH profile has no sessionController — the plugin only works in the web profile.')
    }
    if (exec?.signal?.aborted === true) return fail('ABORTED', 'The call was aborted before delivery.')

    let found
    try {
      found = await controller.resolveAgent(targetId)
    } catch (error) {
      return fail('RESOLVE_FAILED', `Could not resolve session ${targetId}: ${error?.message ?? String(error)}`)
    }
    if (found?.error !== undefined && found.error !== null) {
      const code = String(found.error.code ?? 'RESOLVE_FAILED')
      const message = String(found.error.message ?? found.error)
      return fail(code, `Session ${targetId} is unavailable (${code}): ${message}`)
    }
    const agent = found?.agent
    if (agent === undefined || typeof agent.steer !== 'function') {
      return fail('NO_AGENT', `Session ${targetId} did not yield a live agent.`)
    }

    const id = makeId('msg')
    const ts = new Date().toISOString()
    const fromName = nameOf(callerId)
    const toName = nameOf(targetId)
    const envelope = buildEnvelope({ id, fromId: callerId, fromName, toName, answering: answering ?? null, text, ts })
    const message = createUserMessage({
      content: [{ type: 'text', text: envelope }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: callerId },
    })
    try {
      agent.steer(message)
    } catch (error) {
      return fail('DELIVER_FAILED', `The host rejected delivery: ${error?.message ?? String(error)}`)
    }

    ledger.set(id, { id, fromId: callerId, fromName: fromName ?? null, toId: targetId, ts })
    let box = inbox.get(targetId)
    if (box === undefined) {
      box = []
      inbox.set(targetId, box)
    }
    box.push({ id, fromId: callerId, fromName: fromName ?? null, text, answering: answering ?? null, ts, read: false })
    if (box.length > MAX_INBOX) box.splice(0, box.length - MAX_INBOX)

    if (typeof answering === 'string' && answering !== '') resolvePending(answering, text)

    return { ok: true, id, to: { sessionId: targetId, name: toName }, answering: answering ?? null }
  }

  /** Wait for a `reply_to` (or `send` with reply_to) answering `messageId`, bounded. */
  function waitForReply(messageId, timeoutMs, signal) {
    return new Promise((resolve) => {
      let settled = false
      let timer
      /** @type {{resolve: (text: string) => void} | undefined} */
      let wait
      const onAbort = () => finish({ kind: 'aborted' })
      const cleanup = () => {
        clearTimeout(timer)
        try {
          signal?.removeEventListener?.('abort', onAbort)
        } catch {
          /* ignore */
        }
        if (wait !== undefined && pending.get(messageId) === wait) pending.delete(messageId)
      }
      const finish = (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }
      wait = { resolve: (text) => finish({ kind: 'replied', text }) }
      if (signal?.aborted === true) return finish({ kind: 'aborted' })
      timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs)
      try {
        signal?.addEventListener?.('abort', onAbort, { once: true })
      } catch {
        /* ignore */
      }
      pending.set(messageId, wait)
    })
  }

  // ---------------------------------------------------------------- rendering

  function renderDelivery(value) {
    if (value.ok !== true) return textBlock(`Not delivered [${value.code}]: ${value.message}`)
    const to = value.to?.name ? `"${value.to.name}" (${value.to.sessionId})` : (value.to?.sessionId ?? '?')
    const lines = [`Delivered to session ${to}`, `id: ${value.id}${value.answering ? ` · answering: ${value.answering}` : ''}`]
    if (value.status === 'replied') lines.push(`status: replied`, `Reply:\n${value.reply ?? ''}`)
    else if (value.status !== undefined) lines.push(`status: ${value.status}`)
    if (typeof value.note === 'string' && value.note !== '') lines.push(value.note)
    return textBlock(lines.join('\n'))
  }

  // -------------------------------------------------------------------- tools

  const registerName = {
    name: 'register_name',
    description:
      'Bind a nickname to this session so other sessions can message it: send/ask accept a name from list_peers. ' +
      'The name is process-wide in DSH and persisted to ~/.dsh/dsh-peers/peers.json. ' +
      'One name = one session; one name per session (re-registering replaces the previous one).',
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: 'Nickname: 1–32 chars, letters/digits/dot/underscore/dash, no spaces.',
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'json' },
      render: (_args, value) =>
        textBlock(
          value.ok === true
            ? `Name "${value.name}" is bound to session ${value.sessionId}. Other sessions see it in list_peers and can message you via send/ask(to="${value.name}").`
            : `Could not register the name [${value.code}]: ${value.message}`,
        ),
    },
    async execute(args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'The call has no session id — there is no session to register the name for.')
      const name = String(args.name ?? '').trim()
      if (!NAME_RE.test(name)) {
        return fail('BAD_NAME', 'The name must be 1–32 chars: letters/digits/dot/underscore/dash, no spaces.')
      }
      const owner = peers.get(name)
      if (owner !== undefined && owner.sessionId !== callerId) {
        return fail('NAME_TAKEN', `The name "${name}" is already taken by session ${owner.sessionId}. Pick another one.`)
      }
      const previous = namesBySession.get(callerId)
      if (previous !== undefined && previous !== name && peers.get(previous)?.sessionId === callerId) {
        peers.delete(previous)
      }
      peers.set(name, { name, sessionId: callerId, at: new Date().toISOString() })
      namesBySession.set(callerId, name)
      savePeers()
      return { ok: true, name, sessionId: callerId }
    },
  }

  const listPeers = {
    name: 'list_peers',
    description:
      'List the named peers of this DSH process: name, sessionId, whether the session is alive (live), whether it is running now (running), ' +
      'and how many unread messages it has. The addressee for send/ask is a name from this list (or a raw session_id).',
    parameters: {},
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        const rows = value.peers ?? []
        if (rows.length === 0) return textBlock('No named peers yet: sessions must call register_name.')
        const lines = rows.map((p) => {
          const flags = [p.live ? 'live' : 'offline', p.running ? 'running' : 'idle', `unread: ${p.unread}`].join(', ')
          return `• ${p.name} — ${p.sessionId} (${flags})`
        })
        return textBlock(lines.join('\n'))
      },
    },
    async execute(_args, exec) {
      const agents = ctx.get('agents')
      const rows = []
      for (const peer of [...peers.values()].sort((a, b) => a.name.localeCompare(b.name))) {
        let live = false
        let running = false
        try {
          const agent = agents?.get?.(peer.sessionId)
          live = agent !== undefined
          running = agent?.status === 'running'
        } catch {
          /* status is advisory only */
        }
        rows.push({ name: peer.name, sessionId: peer.sessionId, live, running, unread: unreadCount(peer.sessionId) })
      }
      const callerId = callerOf(exec)
      return {
        ok: true,
        self: { sessionId: callerId ?? null, name: callerId === undefined ? null : nameOf(callerId) },
        peers: rows,
      }
    },
  }

  const whoami = {
    name: 'whoami',
    description: 'Show who I am for dsh-peers: sessionId, registered name (if any), unread inbox count, and how many named peers exist.',
    parameters: {},
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'json' },
      render: (_args, value) =>
        textBlock(
          value.ok === true
            ? `sessionId: ${value.sessionId}\nname: ${value.name ?? '— (not registered; register_name)'}\nunread: ${value.unread}\npeers: ${value.peers}`
            : `Error [${value.code}]: ${value.message}`,
        ),
    },
    async execute(_args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'The call has no session id.')
      return {
        ok: true,
        sessionId: callerId,
        name: nameOf(callerId),
        unread: unreadCount(callerId),
        peers: peers.size,
      }
    },
  }

  const send = {
    name: 'send',
    description:
      'Send a message to another DSH session by peer name (from list_peers) or by session_id. ' +
      'The recipient wakes up (idle — starts a turn, running — gets it at the step boundary, closed — restored from history). ' +
      'If this answers an incoming message, pass reply_to = the id of that message: the recipient sees it is a reply and its pending ask resolves. ' +
      'Returns the id of the sent message.',
    parameters: {
      to: { type: 'string', required: true, description: 'Peer name from list_peers or a session_id (session-…).' },
      text: { type: 'string', required: true, description: 'Message text.' },
      reply_to: { type: 'string', description: 'id of the incoming message this is a reply to (optional).' },
    },
    isConcurrencySafe: () => false,
    output: { schema: { type: 'json' }, render: (_args, value) => renderDelivery(value) },
    async execute(args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'The call has no session id — nothing to send from.')
      const text = String(args.text ?? '')
      if (text.trim() === '') return fail('EMPTY_TEXT', 'The message text is empty.')
      if ([...text].length > MAX_TEXT_CHARS) return fail('TEXT_TOO_LONG', `Text is longer than ${MAX_TEXT_CHARS} chars.`)
      const targetId = resolveTarget(args.to)
      if (targetId === undefined) {
        const names = [...peers.keys()].join(', ')
        return fail('TARGET_NOT_FOUND', `Peer "${args.to}" not found. Known names: ${names || '— (none registered)'}; or pass a session_id (session-…).`)
      }
      const answering = typeof args.reply_to === 'string' && args.reply_to !== '' ? args.reply_to : null
      return await deliver({ callerId, targetId, text, answering, exec })
    },
  }

  const ask = {
    name: 'ask',
    description:
      'Send a question to another session and wait for its reply via reply_to (or send with reply_to). ' +
      'Returns {status: "replied", reply} or {status: "timeout"} — a timeout does not lose the message: it is already delivered, only the wait is cancelled. ' +
      'For long tasks use send (waits 60 s by default, 300 s max).',
    parameters: {
      to: { type: 'string', required: true, description: 'Peer name from list_peers or a session_id (session-…).' },
      text: { type: 'string', required: true, description: 'Question text.' },
      timeout_ms: { type: 'number', description: 'How long to wait for a reply, ms (default 60000, max 300000).' },
    },
    timeoutMs: MAX_ASK_TIMEOUT_MS + 10_000,
    isConcurrencySafe: () => false,
    output: { schema: { type: 'json' }, render: (_args, value) => renderDelivery(value) },
    async execute(args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'The call has no session id — nobody to ask from.')
      const text = String(args.text ?? '')
      if (text.trim() === '') return fail('EMPTY_TEXT', 'The question text is empty.')
      if ([...text].length > MAX_TEXT_CHARS) return fail('TEXT_TOO_LONG', `Text is longer than ${MAX_TEXT_CHARS} chars.`)
      const targetId = resolveTarget(args.to)
      if (targetId === undefined) {
        const names = [...peers.keys()].join(', ')
        return fail('TARGET_NOT_FOUND', `Peer "${args.to}" not found. Known names: ${names || '— (none registered)'}; or pass a session_id (session-…).`)
      }
      const requested = Number.isFinite(args.timeout_ms) ? Math.trunc(args.timeout_ms) : DEFAULT_ASK_TIMEOUT_MS
      const timeoutMs = Math.max(MIN_ASK_TIMEOUT_MS, Math.min(MAX_ASK_TIMEOUT_MS, requested))

      const delivered = await deliver({ callerId, targetId, text, answering: null, exec })
      if (delivered.ok !== true) return delivered

      const started = Date.now()
      const outcome = await waitForReply(delivered.id, timeoutMs, exec?.signal)
      if (outcome.kind === 'replied') {
        return { ...delivered, status: 'replied', reply: outcome.text, waited_ms: Date.now() - started }
      }
      if (outcome.kind === 'timeout') {
        return {
          ...delivered,
          status: 'timeout',
          reply: null,
          waited_ms: Date.now() - started,
          note: `No reply within ${Math.round(timeoutMs / 1000)} s. The message was delivered; the reply may still come later (reply_to).`,
        }
      }
      return { ...delivered, status: 'aborted', reply: null, waited_ms: Date.now() - started }
    },
  }

  const replyTo = {
    name: 'reply_to',
    description:
      'Reply to an incoming message by its id (the id attribute of <agent_message> in the envelope). ' +
      'The reply goes to the session the message came from, with answering=id; if that session is waiting for a reply via ask, its wait finishes with your text.',
    parameters: {
      id: { type: 'string', required: true, description: 'id of the incoming message (the id attribute of <agent_message>).' },
      text: { type: 'string', required: true, description: 'Reply text.' },
    },
    isConcurrencySafe: () => false,
    output: { schema: { type: 'json' }, render: (_args, value) => renderDelivery(value) },
    async execute(args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'The call has no session id — nobody to reply from.')
      const id = String(args.id ?? '').trim()
      if (id === '') return fail('BAD_ID', 'An incoming message id is required.')
      const original = ledger.get(id)
      if (original === undefined) {
        return fail('UNKNOWN_MESSAGE', `Message with id "${id}" was not found in this run — check the id in the incoming envelope.`)
      }
      if (original.fromId === callerId) return fail('SELF', 'This is your own message — there is nobody to reply to.')
      const text = String(args.text ?? '')
      if (text.trim() === '') return fail('EMPTY_TEXT', 'The reply text is empty.')
      if ([...text].length > MAX_TEXT_CHARS) return fail('TEXT_TOO_LONG', `Text is longer than ${MAX_TEXT_CHARS} chars.`)
      return await deliver({ callerId, targetId: original.fromId, text, answering: id, exec })
    },
  }

  const unread = {
    name: 'unread',
    description:
      'Show the unread incoming messages of this session from the dsh-peers inbox and mark them read. ' +
      'Each incoming message also arrives in the chat as an <agent_message> envelope; the inbox is for re-reading or checking what was missed.',
    parameters: {},
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        if (value.ok !== true) return textBlock(`Error [${value.code}]: ${value.message}`)
        if (value.count === 0) return textBlock('No unread messages.')
        const lines = value.messages.map((m) => {
          const from = m.from?.name ? `"${m.from.name}" (${m.from.sessionId})` : m.from?.sessionId ?? '?'
          return `• ${m.id} from ${from}: ${m.text}`
        })
        return textBlock(lines.join('\n'))
      },
    },
    async execute(_args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'The call has no session id.')
      const box = inbox.get(callerId) ?? []
      const fresh = box.filter((m) => m.read !== true)
      for (const m of fresh) m.read = true
      return {
        ok: true,
        count: fresh.length,
        messages: fresh.map((m) => ({
          id: m.id,
          from: { sessionId: m.fromId, name: m.fromName ?? null },
          text: m.text,
          answering: m.answering ?? null,
          ts: m.ts,
        })),
      }
    },
  }

  return {
    tools: [registerName, listPeers, whoami, send, ask, replyTo, unread],
  }
}
