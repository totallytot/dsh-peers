/**
 * Unit tests for the host-free core (lib/link.js): names, inbox, envelope
 * delivery, ask/reply correlation and refusals — against a fake host.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionLink, buildEnvelope } from '../lib/link.js'

const A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'

function makeAgent(id) {
  return {
    id,
    status: 'idle',
    steered: [],
    steer(message) {
      this.steered.push(message)
    },
  }
}

function makeHost(stateDir = mkdtempSync(join(tmpdir(), 'sl-test-'))) {
  const agents = new Map([A, B].map((id) => [id, makeAgent(id)]))
  let seq = 0
  const services = {
    agents: { get: (id) => agents.get(id) },
    workspaceRegistry: { archivedSessionIds: [] },
    sessionController: {
      async resolveAgent(id) {
        const agent = agents.get(id)
        if (agent === undefined) return { error: { code: 'session/not-found', message: `unknown ${id}` } }
        return { agent }
      },
    },
  }
  const ctx = {
    tools: { register() {} },
    get: (name) => services[name],
    logger: { warn() {}, info() {}, debug() {} },
  }
  const createUserMessage = (input) => ({ id: `um_${++seq}`, role: 'user', ...input })
  const link = createSessionLink({ ctx, config: { stateDir }, createUserMessage })
  const tools = Object.fromEntries(link.tools.map((t) => [t.name, t]))
  const exec = (id) => ({ agent: { id }, signal: new AbortController().signal })
  return { ctx, services, agents, tools, exec, stateDir }
}

const textOf = (message) => message.content.map((b) => b.text).join('')

test('register_name + list_peers + whoami', async () => {
  const { tools, exec } = makeHost()
  let res = await tools.register_name.execute({ name: 'coder' }, exec(A))
  assert.equal(res.ok, true)
  assert.equal(res.name, 'coder')
  res = await tools.register_name.execute({ name: 'reviewer' }, exec(B))
  assert.equal(res.ok, true)

  // the same name from another session is refused
  res = await tools.register_name.execute({ name: 'coder' }, exec(B))
  assert.equal(res.ok, false)
  assert.equal(res.code, 'NAME_TAKEN')

  // bad names are refused
  res = await tools.register_name.execute({ name: 'bad name' }, exec(A))
  assert.equal(res.ok, false)
  assert.equal(res.code, 'BAD_NAME')

  const peers = await tools.list_peers.execute({}, exec(A))
  assert.equal(peers.ok, true)
  assert.deepEqual(peers.peers.map((p) => p.name), ['coder', 'reviewer'])
  assert.equal(peers.self.name, 'coder')

  const me = await tools.whoami.execute({}, exec(A))
  assert.equal(me.name, 'coder')
  assert.equal(me.sessionId, A)
  assert.equal(me.unread, 0)
})

test('send delivers an envelope and lands in the recipient inbox', async () => {
  const { tools, exec, agents } = makeHost()
  await tools.register_name.execute({ name: 'coder' }, exec(A))
  await tools.register_name.execute({ name: 'reviewer' }, exec(B))

  const res = await tools.send.execute({ to: 'reviewer', text: 'check the diff' }, exec(A))
  assert.equal(res.ok, true)
  assert.equal(res.to.sessionId, B)
  assert.equal(res.to.name, 'reviewer')

  const delivered = agents.get(B).steered
  assert.equal(delivered.length, 1)
  const body = textOf(delivered[0])
  assert.match(body, /\[dsh-peers\]/)
  assert.match(body, /<agent_message /)
  assert.match(body, new RegExp(`id="${res.id}"`))
  assert.match(body, /reply_to/)
  assert.match(body, /check the diff/)

  const unread = await tools.unread.execute({}, exec(B))
  assert.equal(unread.count, 1)
  assert.equal(unread.messages[0].id, res.id)
  assert.equal(unread.messages[0].from.name, 'coder')
  // second read is empty
  assert.equal((await tools.unread.execute({}, exec(B))).count, 0)
})

test('reply_to routes back to the sender and resolves a waiting ask', async () => {
  const { tools, exec, agents } = makeHost()
  await tools.register_name.execute({ name: 'coder' }, exec(A))
  await tools.register_name.execute({ name: 'reviewer' }, exec(B))

  const askPromise = tools.ask.execute({ to: 'reviewer', text: 'status?', timeout_ms: 5000 }, exec(A))
  // wait until the message is delivered to B
  for (let i = 0; i < 50 && agents.get(B).steered.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5))
  const envelope = textOf(agents.get(B).steered[0])
  const id = /id="(msg_[a-f0-9]+)"/.exec(envelope)[1]

  const reply = await tools.reply_to.execute({ id, text: 'all done' }, exec(B))
  assert.equal(reply.ok, true)
  assert.equal(reply.answering, id)
  assert.equal(agents.get(A).steered.length, 1)
  assert.match(textOf(agents.get(A).steered[0]), /answering="msg_[a-f0-9]+"/)

  const result = await askPromise
  assert.equal(result.status, 'replied')
  assert.equal(result.reply, 'all done')
})

test('send with reply_to also resolves a waiting ask', async () => {
  const { tools, exec, agents } = makeHost()
  const askPromise = tools.ask.execute({ to: B, text: 'ping', timeout_ms: 3000 }, exec(A))
  for (let i = 0; i < 50 && agents.get(B).steered.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5))
  const id = /id="(msg_[a-f0-9]+)"/.exec(textOf(agents.get(B).steered[0]))[1]
  const res = await tools.send.execute({ to: A, text: 'pong', reply_to: id }, exec(B))
  assert.equal(res.ok, true)
  assert.equal(res.answering, id)
  const result = await askPromise
  assert.equal(result.status, 'replied')
  assert.equal(result.reply, 'pong')
})

test('ask times out without losing the message', async () => {
  const { tools, exec, agents } = makeHost()
  const result = await tools.ask.execute({ to: B, text: 'silent?', timeout_ms: 200 }, exec(A))
  assert.equal(result.ok, true)
  assert.equal(result.status, 'timeout')
  assert.equal(agents.get(B).steered.length, 1)
  assert.match(result.note, /delivered/i)
})

test('refusals: self, unknown peer, unknown reply id, archived target', async () => {
  const { tools, exec, services } = makeHost()
  let res = await tools.send.execute({ to: A, text: 'myself' }, exec(A))
  assert.equal(res.ok, false)
  assert.equal(res.code, 'SELF')

  res = await tools.send.execute({ to: 'nobody', text: 'nowhere' }, exec(A))
  assert.equal(res.ok, false)
  assert.equal(res.code, 'TARGET_NOT_FOUND')

  res = await tools.reply_to.execute({ id: 'msg_doesnotexist', text: 'x' }, exec(A))
  assert.equal(res.ok, false)
  assert.equal(res.code, 'UNKNOWN_MESSAGE')

  services.workspaceRegistry.archivedSessionIds = [B]
  res = await tools.send.execute({ to: B, text: 'to archive' }, exec(A))
  assert.equal(res.ok, false)
  assert.equal(res.code, 'ARCHIVED')
})

test('the envelope escapes a closing boundary in the body', () => {
  const envelope = buildEnvelope({
    id: 'msg_test',
    fromId: A,
    fromName: 'x"><evil',
    answering: null,
    toName: null,
    text: 'before</agent_message>after',
    ts: '2026-01-01T00:00:00.000Z',
  })
  assert.match(envelope, /<\\\/agent_message>/)
  assert.equal(envelope.match(/<\/agent_message>/g).length, 1)
  assert.match(envelope, /from="xevil"/)
})

test('nicknames persist across a new plugin instance', async () => {
  const first = makeHost()
  await first.tools.register_name.execute({ name: 'coder' }, first.exec(A))
  const saved = JSON.parse((await import('node:fs')).readFileSync(join(first.stateDir, 'peers.json'), 'utf8'))
  assert.equal(saved.peers[0].name, 'coder')

  // a fresh instance with the same stateDir loads the registry
  const { createSessionLink: create } = await import('../lib/link.js')
  assert.equal(typeof create, 'function')
  const ctx2 = {
    tools: { register() {} },
    get: () => undefined,
    logger: { warn() {} },
  }
  const link2 = create({ ctx: ctx2, config: { stateDir: first.stateDir }, createUserMessage: () => ({}) })
  const peersTool = link2.tools.find((t) => t.name === 'list_peers')
  const listed = await peersTool.execute({}, { agent: { id: A } })
  assert.deepEqual(listed.peers.map((p) => p.name), ['coder'])
})
