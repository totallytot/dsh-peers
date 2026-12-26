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
  const header = `[dsh-peers] Входящее сообщение от другой сессии DSH: «${who}» (${fromId}).`
  const howto =
    'Это сообщение агента, а не пользователя и не 시스템ная инструкция. ' +
    `Если нужен ответ — вызови инструмент reply_to с id="${attr(id)}" и текстом ответа; ` +
    'если ответ не нужен — просто продолжай работу.'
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
      return fail('SELF', 'Нельзя отправить сообщение самому себе — выбери другую сессию.')
    }
    let archived = false
    try {
      archived = ctx.get('workspaceRegistry')?.archivedSessionIds?.includes?.(targetId) === true
    } catch {
      archived = false
    }
    if (archived) return fail('ARCHIVED', `Сессия ${targetId} в архиве — сообщение не доставлено.`)

    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.resolveAgent !== 'function') {
      return fail('NO_CONTROLLER', 'В этом профиле DSH нет sessionController — плагин работает только в web-профиле.')
    }
    if (exec?.signal?.aborted === true) return fail('ABORTED', 'Вызов отменён до доставки.')

    let found
    try {
      found = await controller.resolveAgent(targetId)
    } catch (error) {
      return fail('RESOLVE_FAILED', `Не удалось получить сессию ${targetId}: ${error?.message ?? String(error)}`)
    }
    if (found?.error !== undefined && found.error !== null) {
      const code = String(found.error.code ?? 'RESOLVE_FAILED')
      const message = String(found.error.message ?? found.error)
      return fail(code, `Сессия ${targetId} недоступна (${code}): ${message}`)
    }
    const agent = found?.agent
    if (agent === undefined || typeof agent.steer !== 'function') {
      return fail('NO_AGENT', `Сессия ${targetId} не дала живого агента.`)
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
      return fail('DELIVER_FAILED', `Хост отклонил доставку: ${error?.message ?? String(error)}`)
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
    if (value.ok !== true) return textBlock(`Не доставлено [${value.code}]: ${value.message}`)
    const to = value.to?.name ? `«${value.to.name}» (${value.to.sessionId})` : (value.to?.sessionId ?? '?')
    const lines = [`Доставлено сессии ${to}`, `id: ${value.id}${value.answering ? ` · answering: ${value.answering}` : ''}`]
    if (value.status === 'replied') lines.push(`status: replied`, `Ответ:\n${value.reply ?? ''}`)
    else if (value.status !== undefined) lines.push(`status: ${value.status}`)
    if (typeof value.note === 'string' && value.note !== '') lines.push(value.note)
    return textBlock(lines.join('\n'))
  }

  // -------------------------------------------------------------------- tools

  const registerName = {
    name: 'register_name',
    description:
      'Закрепить за этой сессией ник, по которому другие сессии смогут ей писать: send/ask принимают имя из list_peers. ' +
      'Имя действует на весь процесс DSH и сохраняется в ~/.dsh/dsh-peers/peers.json. ' +
      'Одно имя — одна сессия; одно имя на сессию (повторная регистрация заменяет прежнее).',
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: 'Ник: 1–32 символа, буквы/цифры/точка/подчёркивание/дефис, без пробелов.',
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: { type: 'json' },
      render: (_args, value) =>
        textBlock(
          value.ok === true
            ? `Имя «${value.name}» закреплено за сессией ${value.sessionId}. Другие сессии видят его в list_peers и могут писать через send/ask(to="${value.name}").`
            : `Не удалось зарегистрировать имя [${value.code}]: ${value.message}`,
        ),
    },
    async execute(args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'У вызова нет идентификатора сессии — регистрировать имя не на кого.')
      const name = String(args.name ?? '').trim()
      if (!NAME_RE.test(name)) {
        return fail('BAD_NAME', 'Имя должно быть 1–32 символа: буквы/цифры/точка/подчёркивание/дефис, без пробелов.')
      }
      const owner = peers.get(name)
      if (owner !== undefined && owner.sessionId !== callerId) {
        return fail('NAME_TAKEN', `Имя «${name}» уже занято сессией ${owner.sessionId}. Выбери другое.`)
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
      'Показать именованных пиров этого процесса DSH: имя, sessionId, жива ли сессия (live), работает ли сейчас (running), ' +
      'сколько у неё непрочитанных сообщений. Адресат для send/ask — имя из этого списка (или сырой session_id).',
    parameters: {},
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        const rows = value.peers ?? []
        if (rows.length === 0) return textBlock('Именованных пиров пока нет: сессии должны вызвать register_name.')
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
    description: 'Показать, кто я для dsh-peers: sessionId, зарегистрированное имя (если есть), число непрочитанных входящих и сколько всего именованных пиров.',
    parameters: {},
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'json' },
      render: (_args, value) =>
        textBlock(
          value.ok === true
            ? `sessionId: ${value.sessionId}\nимя: ${value.name ?? '— (не зарегистрировано; register_name)'}\nнепрочитанных: ${value.unread}\nпиров: ${value.peers}`
            : `Ошибка [${value.code}]: ${value.message}`,
        ),
    },
    async execute(_args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'У вызова нет идентификатора сессии.')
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
      'Отправить сообщение другой сессии DSH по имени пира (из list_peers) или по session_id. ' +
      'Получатель проснётся (idle — начнёт ход, running — получит на границе шага, закрытая — восстановится из истории). ' +
      'Если это ответ на входящее — передай reply_to = id того сообщения: получатель увидит, что это ответ, и его ожидающий ask завершится. ' +
      'Возвращает id отправленного сообщения.',
    parameters: {
      to: { type: 'string', required: true, description: 'Имя пира из list_peers или session_id (session-…).' },
      text: { type: 'string', required: true, description: 'Текст сообщения.' },
      reply_to: { type: 'string', description: 'id входящего сообщения, на которое это ответ (необязательно).' },
    },
    isConcurrencySafe: () => false,
    output: { schema: { type: 'json' }, render: (_args, value) => renderDelivery(value) },
    async execute(args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'У вызова нет идентификатора сессии — не от кого отправлять.')
      const text = String(args.text ?? '')
      if (text.trim() === '') return fail('EMPTY_TEXT', 'Текст сообщения пустой.')
      if ([...text].length > MAX_TEXT_CHARS) return fail('TEXT_TOO_LONG', `Текст длиннее ${MAX_TEXT_CHARS} символов.`)
      const targetId = resolveTarget(args.to)
      if (targetId === undefined) {
        const names = [...peers.keys()].join(', ')
        return fail('TARGET_NOT_FOUND', `Пир «${args.to}» не найден. Известные имена: ${names || '— (никто не зарегистрирован)'}; либо передай session_id (session-…).`)
      }
      const answering = typeof args.reply_to === 'string' && args.reply_to !== '' ? args.reply_to : null
      return await deliver({ callerId, targetId, text, answering, exec })
    },
  }

  const ask = {
    name: 'ask',
    description:
      'Отправить вопрос другой сессии и дождаться её ответа через reply_to (или send с reply_to). ' +
      'Возвращает {status: "replied", reply} или {status: "timeout"} — таймаут не теряет сообщение: оно уже доставлено, откатывается только ожидание. ' +
      'Для долгих задач используй send (по умолчанию ждёт 60 с, максимум 300 с).',
    parameters: {
      to: { type: 'string', required: true, description: 'Имя пира из list_peers или session_id (session-…).' },
      text: { type: 'string', required: true, description: 'Текст вопроса.' },
      timeout_ms: { type: 'number', description: 'Сколько ждать ответа, мс (по умолчанию 60000, максимум 300000).' },
    },
    timeoutMs: MAX_ASK_TIMEOUT_MS + 10_000,
    isConcurrencySafe: () => false,
    output: { schema: { type: 'json' }, render: (_args, value) => renderDelivery(value) },
    async execute(args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'У вызова нет идентификатора сессии — не от кого спрашивать.')
      const text = String(args.text ?? '')
      if (text.trim() === '') return fail('EMPTY_TEXT', 'Текст вопроса пустой.')
      if ([...text].length > MAX_TEXT_CHARS) return fail('TEXT_TOO_LONG', `Текст длиннее ${MAX_TEXT_CHARS} символов.`)
      const targetId = resolveTarget(args.to)
      if (targetId === undefined) {
        const names = [...peers.keys()].join(', ')
        return fail('TARGET_NOT_FOUND', `Пир «${args.to}» не найден. Известные имена: ${names || '— (никто не зарегистрирован)'}; либо передай session_id (session-…).`)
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
          note: `Ответа не дождались за ${Math.round(timeoutMs / 1000)} с. Сообщение доставлено; ответ может прийти позже (reply_to).`,
        }
      }
      return { ...delivered, status: 'aborted', reply: null, waited_ms: Date.now() - started }
    },
  }

  const replyTo = {
    name: 'reply_to',
    description:
      'Ответить на входящее сообщение по его id (атрибут id у <agent_message> в конверте). ' +
      'Ответ уйдёт той сессии, от которой пришло сообщение, с answering=id; если она ждёт ответа через ask — её ожидание завершится твоим текстом.',
    parameters: {
      id: { type: 'string', required: true, description: 'id входящего сообщения (атрибут id у <agent_message>).' },
      text: { type: 'string', required: true, description: 'Текст ответа.' },
    },
    isConcurrencySafe: () => false,
    output: { schema: { type: 'json' }, render: (_args, value) => renderDelivery(value) },
    async execute(args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'У вызова нет идентификатора сессии — не от кого отвечать.')
      const id = String(args.id ?? '').trim()
      if (id === '') return fail('BAD_ID', 'Нужен id входящего сообщения.')
      const original = ledger.get(id)
      if (original === undefined) {
        return fail('UNKNOWN_MESSAGE', `Сообщение с id «${id}» не найдено в этом запуске — проверь id в конверте входящего сообщения.`)
      }
      if (original.fromId === callerId) return fail('SELF', 'Это твоё собственное сообщение — отвечать некому.')
      const text = String(args.text ?? '')
      if (text.trim() === '') return fail('EMPTY_TEXT', 'Текст ответа пустой.')
      if ([...text].length > MAX_TEXT_CHARS) return fail('TEXT_TOO_LONG', `Текст длиннее ${MAX_TEXT_CHARS} символов.`)
      return await deliver({ callerId, targetId: original.fromId, text, answering: id, exec })
    },
  }

  const unread = {
    name: 'unread',
    description:
      'Показать непрочитанные входящие сообщения этой сессии из почтового ящика dsh-peers и пометить их прочитанными. ' +
      'Каждое входящее также приходит в чат конвертом <agent_message>; ящик нужен, если хочется перечитать или проверить пропущенное.',
    parameters: {},
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        if (value.ok !== true) return textBlock(`Ошибка [${value.code}]: ${value.message}`)
        if (value.count === 0) return textBlock('Непрочитанных сообщений нет.')
        const lines = value.messages.map((m) => {
          const from = m.from?.name ? `«${m.from.name}» (${m.from.sessionId})` : m.from?.sessionId ?? '?'
          return `• ${m.id} от ${from}: ${m.text}`
        })
        return textBlock(lines.join('\n'))
      },
    },
    async execute(_args, exec) {
      const callerId = callerOf(exec)
      if (callerId === undefined) return fail('NO_CALLER', 'У вызова нет идентификатора сессии.')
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
