import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { decodeEnvelope, encodeEnvelope, type Envelope } from '../src/hub.js'
import { migrate } from '../src/migrate.js'
import { buildServer } from '../src/server.js'
import { type Actor, ensurePepper, makeActor, operatorAuth, startIssuer, stopIssuer } from './support.js'

/**
 * Hub 시험 — **§56 완료 기준 다섯을 여기서 고정한다.**
 *
 * `hub-dev`에 없던 셋(인증·영속화·다중 사용자)이 실제로 생겼는지를 본다.
 * 셋 다 **없어도 화면은 그려지므로**, 시험이 없으면 되돌아가도 아무도 모른다.
 */

const app = buildServer()
let alice: Actor
let bob: Actor
let origin: string

before(async () => {
  await ensurePepper()
  await startIssuer()
  await migrate()
  alice = await makeActor(app, 'alice')
  bob = await makeActor(app, 'bob')
  // WebSocket은 inject로 못 탄다 — 실제로 듣는 서버가 있어야 한다
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  assert.ok(address !== null && typeof address === 'object')
  origin = `ws://127.0.0.1:${address.port}`
})

after(async () => {
  await stopIssuer()
  await app.close()
  await pool.end()
})

/** 열린 소켓 하나. 받은 봉투를 순서대로 쌓아 두고 기다릴 수 있게 한다 */
type Client = {
  socket: WebSocket
  next(type: string): Promise<Envelope>
  send(envelope: Envelope): void
  close(): void
}

const connect = async (token: string | null): Promise<Client> => {
  const socket =
    token === null
      ? new WebSocket(`${origin}/channel`)
      : new WebSocket(`${origin}/channel`, ['bearer', token])

  const received: Envelope[] = []
  const waiters: { type: string; resolve: (envelope: Envelope) => void }[] = []

  socket.addEventListener('message', (event: { data: unknown }) => {
    const envelope = decodeEnvelope(String(event.data))
    if (envelope === null) return
    const index = waiters.findIndex((waiter) => waiter.type === envelope.type)
    if (index >= 0) waiters.splice(index, 1)[0]?.resolve(envelope)
    else received.push(envelope)
  })

  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve())
    socket.addEventListener('error', () => reject(new Error('열리지 않았다')))
    socket.addEventListener('close', () => reject(new Error('닫혔다')))
  })

  return {
    socket,
    next: (type) => {
      const index = received.findIndex((envelope) => envelope.type === type)
      if (index >= 0) return Promise.resolve(received.splice(index, 1)[0] as Envelope)
      return new Promise((resolve) => waiters.push({ type, resolve }))
    },
    send: (envelope) => socket.send(encodeEnvelope(envelope)),
    close: () => socket.close(),
  }
}

const dataOf = (envelope: Envelope): Record<string, unknown> =>
  envelope.data as Record<string, unknown>

let seq = 0
const outgoing = (type: string, data: unknown): Envelope => ({
  id: `t-${++seq}`,
  type,
  source: 'test.device',
  data,
})

/** alice가 혼자 있는 채널 하나 */
const openChannelFor = async (actor: Actor): Promise<string> => {
  const created = await app.inject({ method: 'POST', url: '/channels', payload: {} })
  const channelId = created.json().id as string
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/members`,
    headers: actor.auth,
    payload: {},
  })
  return channelId
}

// ── ① 토큰 없이는 열리지 않는다 ────────────────────────────────────────

test('토큰이 없으면 소켓이 열리지 않는다', async () => {
  await assert.rejects(connect(null))
})

test('토큰이 틀리면 소켓이 열려도 곧 닫힌다', async () => {
  // 서브프로토콜 형식은 맞으므로 핸드셰이크는 통과하고, **`resolveActor`가 거절한다.**
  // `connect`를 쓰지 않는다 — 거절이 워낙 빨라 `open`보다 `close`가 먼저 올 수 있고,
  // 그 헬퍼는 그것을 실패로 읽는다. 여기서 보려는 것은 **닫힌다는 사실**이다
  // **서브프로토콜 값은 HTTP 토큰 문자만 담는다** — 아무 문자열이나 넣으면 `WebSocket`
  // 생성자가 먼저 던져 서버에 닿지도 않는다. JWT는 base64url과 점뿐이라 이 조건을 만족한다
  const socket = new WebSocket(`${origin}/channel`, ['bearer', 'not.a.real.token'])
  const code = await new Promise<number>((resolve) => {
    socket.addEventListener('close', (event: { code: number }) => resolve(event.code))
  })
  assert.equal(code, 1008, '틀린 토큰으로 연결이 살아 있다')
})

test('업그레이드 전에 거절한다 — 401이지 소켓이 아니다', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/channel',
    headers: { connection: 'upgrade', upgrade: 'websocket' },
  })
  assert.equal(response.statusCode, 401)
})

// ── ② 메뉴는 그 사람의 채널이다 ────────────────────────────────────────

test('메뉴가 내 채널만 담는다 — participantId를 받지 않는다', async () => {
  const mine = await openChannelFor(alice)
  const theirs = await openChannelFor(bob)

  const client = await connect(alice.token)
  const menu = await client.next('slime.channel.list')
  const channels = dataOf(menu)['channels'] as { channelId: string }[]
  const ids = channels.map((channel) => channel.channelId)

  assert.ok(ids.includes(mine))
  assert.ok(!ids.includes(theirs), '남의 채널이 메뉴에 있다')
  client.close()
})

// ── ③ 끊었다 붙어도 남아 있다 ─────────────────────────────────────────

test('재접속하면 주고받은 것이 그대로 있다', async () => {
  const channelId = await openChannelFor(alice)

  const first = await connect(alice.token)
  await first.next('slime.channel.list')
  first.send(outgoing('slime.channel.select', { channelId }))
  await first.next('slime.channel.messages')
  first.send(outgoing('slime.channel.message', { channelId, body: '끊기기 전에 적은 것' }))
  const appended = await first.next('slime.channel.message')
  const firstSeq = (dataOf(appended)['message'] as { seq: number }).seq
  first.close()

  const again = await connect(alice.token)
  await again.next('slime.channel.list')
  again.send(outgoing('slime.channel.select', { channelId }))
  const replay = await again.next('slime.channel.messages')
  const messages = dataOf(replay)['messages'] as { seq: number; body: string }[]

  assert.ok(
    messages.some((message) => message.body === '끊기기 전에 적은 것'),
    '재접속에서 사라졌다',
  )

  // 커서를 주면 그 뒤부터만 온다 — 처음부터 다시 받지 않는다
  again.send(outgoing('slime.channel.select', { channelId, after: firstSeq }))
  const tail = await again.next('slime.channel.messages')
  const after = dataOf(tail)['messages'] as { seq: number }[]
  assert.ok(after.every((message) => message.seq > firstSeq))
  again.close()
})

// ── ④ 두 사람이 같은 Hub에 붙어도 서로의 것을 보지 않는다 ──────────────

test('남의 채널은 고를 수 없다', async () => {
  const theirs = await openChannelFor(bob)

  const client = await connect(alice.token)
  await client.next('slime.channel.list')
  client.send(outgoing('slime.channel.select', { channelId: theirs }))

  const error = await client.next('slime.channel.error')
  assert.match(String(dataOf(error)['message']), /구성원이 아니다/)
  client.close()
})

test('남의 채널에는 적을 수 없다', async () => {
  const theirs = await openChannelFor(bob)

  const client = await connect(alice.token)
  await client.next('slime.channel.list')
  client.send(outgoing('slime.channel.message', { channelId: theirs, body: '남의 방' }))

  const error = await client.next('slime.channel.error')
  assert.match(String(dataOf(error)['message']), /구성원이 아니다/)
  client.close()
})

test('같은 채널의 다른 기기에는 가고, 다른 채널에는 가지 않는다', async () => {
  const shared = await openChannelFor(alice)
  await app.inject({
    method: 'POST',
    url: `/channels/${shared}/members`,
    headers: bob.auth,
    payload: {},
  })
  const other = await openChannelFor(alice)

  const listener = await connect(bob.token)
  await listener.next('slime.channel.list')
  listener.send(outgoing('slime.channel.select', { channelId: shared }))
  await listener.next('slime.channel.messages')

  // alice의 다른 기기는 **다른 채널**을 보고 있다 — 여기로는 가면 안 된다
  const elsewhere = await connect(alice.token)
  await elsewhere.next('slime.channel.list')
  elsewhere.send(outgoing('slime.channel.select', { channelId: other }))
  await elsewhere.next('slime.channel.messages')

  const writer = await connect(alice.token)
  await writer.next('slime.channel.list')
  writer.send(outgoing('slime.channel.select', { channelId: shared }))
  await writer.next('slime.channel.messages')
  writer.send(outgoing('slime.channel.message', { channelId: shared, body: '같은 방 사람에게' }))

  const heard = await listener.next('slime.channel.message')
  assert.equal((dataOf(heard)['message'] as { body: string }).body, '같은 방 사람에게')

  const leaked = await Promise.race([
    elsewhere.next('slime.channel.message').then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 300)),
  ])
  assert.equal(leaked, false, '다른 채널을 보고 있는 기기로 건너갔다')

  listener.close()
  elsewhere.close()
  writer.close()
})

// ── ⑤ 계약을 그대로 쓴다 ──────────────────────────────────────────────

test('봉투가 slime EnvelopeCodec의 와이어 형식이다', () => {
  const wire = JSON.parse(
    encodeEnvelope({
      id: 'e1',
      type: 'slime.channel.list',
      source: 'hub.society',
      taskId: 'task-1',
      stateVersion: 3,
      data: { channels: [] },
    }),
  ) as Record<string, unknown>

  // 확장 속성은 CloudEvents가 소문자만 허용한다 — 이름이 바뀌면 렌더러가 버린다
  assert.equal(wire['specversion'], '1.0')
  assert.equal(wire['slimetaskid'], 'task-1')
  assert.equal(wire['slimestateversion'], 3)
  assert.ok(!('taskId' in wire) && !('stateVersion' in wire))
})

test('필수 필드가 빠진 봉투는 폐기한다', () => {
  assert.equal(decodeEnvelope('{'), null)
  assert.equal(decodeEnvelope('"문자열"'), null)
  assert.equal(decodeEnvelope(JSON.stringify({ id: 'a', type: 'b' })), null)
  assert.ok(decodeEnvelope(JSON.stringify({ id: 'a', type: 'b', source: 'c' })) !== null)
})

test('메뉴 이름을 지어내지 않는다 — 에이전트 방만 이름을 갖는다', async () => {
  const channelId = await openChannelFor(alice)
  const created = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: {
        kind: 'agent',
        displayName: '멘토',
        // **다른 시험과 겹치지 않는 이름을 쓴다** — `ans_name`은 고유하고,
        // 전체 스위트는 DB 하나를 나눠 쓴다
        ansName: 'hub-menu.probe.v1',
        trustTier: 'domain',
      },
    })
  ).json() as { id: string }
  await pool.query(
    `insert into channel_member (channel_id, member_kind, member_ref) values ($1, 'agent', $2)`,
    [channelId, created.id],
  )

  const client = await connect(alice.token)
  const menu = await client.next('slime.channel.list')
  const channels = dataOf(menu)['channels'] as { channelId: string; label?: string }[]

  const agentRoom = channels.find((channel) => channel.channelId === channelId)
  assert.equal(agentRoom?.label, '멘토', 'Directory 표시 이름이 그대로 와야 한다')

  // 사람만 있는 방에는 이름 자리가 스키마에 없다 — 비어 있어야 한다
  const plain = channels.find((channel) => channel.channelId !== channelId)
  assert.equal(plain?.label, undefined, '없는 이름을 지어냈다')
  client.close()
})
