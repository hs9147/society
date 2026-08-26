import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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

/**
 * 매번 다른 ANS 이름. **`ans_name`은 고유 제약이라 고정 문자열을 쓰면 시험이
 * 한 번만 돈다** — 같은 DB에 두 번째 실행이 들어오면 등록이 실패한다
 */
const probeName = (): string => `probe-${randomUUID().slice(0, 8)}.v1`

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

test('고르면 메뉴가 그 칸을 표시한다 — 첫 목록에는 선택이 없다', async () => {
  const channelId = await openChannelFor(alice)

  const client = await connect(alice.token)
  const first = await client.next('slime.channel.list')
  // **파티 미선택이 기본이다.** 처음부터 하나가 골라져 있으면 사용자가 고른
  // 적 없는 방이 열린 것이 된다.
  assert.equal(dataOf(first)['selected'], undefined, '첫 목록에 선택이 있다')

  client.send(outgoing('slime.channel.select', { channelId }))
  const again = await client.next('slime.channel.list')

  // slime `MenuShell`이 이 값으로 aria-selected·aria-current를 붙인다.
  // 안 보내면 role="tablist"에 현재 탭이 영영 없다 — 브라우저 검증에서 잡혔다.
  assert.equal(dataOf(again)['selected'], channelId)
  client.close()
})

test('렌더러가 보내는 채널 밖 봉투를 거부하지 않는다', async () => {
  const channelId = await openChannelFor(alice)
  const client = await connect(alice.token)
  await client.next('slime.channel.list')
  client.send(outgoing('slime.channel.select', { channelId }))
  await client.next('slime.channel.messages')

  // **렌더러가 실제로 보내는 것들이다**(slime `Main.kt`). 넷 다 `channelId`를
  // 싣지 않는다 — 종전에는 전부 «channelId가 없다»로 되돌아왔고, 하트비트가
  // 주기적이라 오류가 끝없이 쌓였다.
  client.send(outgoing('slime.continuity.heartbeat', {}))
  client.send(outgoing('slime.render.focus', { componentId: 'party.transition' }))
  client.send(outgoing('slime.draft.checkpoint', { text: '초안' }))
  client.send(outgoing('slime.user.override', { fixedLayout: true }))

  // **오류와 정상 응답을 함께 기다려 먼저 오는 것을 본다.** 시간으로 재면
  // «아직 안 온 것»과 «오지 않는 것»이 구별되지 않는다 — 봉투는 순서대로
  // 오므로, 뒤에 보낸 것이 먼저 도착했다면 그 앞에 오류가 없었던 것이다.
  client.send(outgoing('slime.channel.message', { channelId, body: '뒤에 온다' }))

  const first = await Promise.race([
    client.next('slime.channel.message').then((envelope) => ({ kind: 'message', envelope })),
    client.next('slime.channel.error').then((envelope) => ({ kind: 'error', envelope })),
  ])

  assert.equal(
    first.kind,
    'message',
    `거부가 먼저 왔다: ${JSON.stringify(dataOf(first.envelope))}`,
  )
  assert.equal((dataOf(first.envelope)['message'] as { body: string }).body, '뒤에 온다')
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
        ansName: probeName(),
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

  // **파티가 없는 방**에는 이름의 출처가 없다 — 비어 있어야 한다.
  // 솔로 파티를 집지 않도록 방을 명시한다: 그쪽은 닉네임이 이름이다(아래 시험)
  const plainId = await openChannelFor(alice)
  client.close()

  const after = await connect(alice.token)
  const menu2 = await after.next('slime.channel.list')
  const plain = (dataOf(menu2)['channels'] as { channelId: string; label?: string }[]).find(
    (channel) => channel.channelId === plainId,
  )
  assert.equal(plain?.label, undefined, '없는 이름을 지어냈다')
  after.close()
})

// ── 한 사람 파티의 이름 — 주관자 확정 (2026-08-24) ─────────────────────
//
// *"솔로 파티는 사용자 닉네임이 기본값"* · ***"솔로는 1명 파티이고 구분 불필요"***
// 그래서 `role_key='solo'`가 아니라 **인원**으로 판정한다.

test('한 사람 파티의 메뉴 이름이 그 사람 닉네임이다', async () => {
  // 등록과 동시에 자동으로 선 파티다 — 아무도 이름을 적지 않았는데 이름이 있어야 한다
  const client = await connect(alice.token)
  const menu = await client.next('slime.channel.list')
  const channels = dataOf(menu)['channels'] as { channelId: string; kind: string; label?: string }[]

  const mine = channels.filter((channel) => channel.kind === 'C1' && channel.label === 'alice')
  assert.equal(mine.length, 1, '한 사람 파티가 닉네임으로 불리지 않는다')
  client.close()
})

test('닉네임을 고치면 파티 이름이 따라간다 — 복사가 아니라 유도다', async () => {
  await pool.query('update participant set display_name = $1 where id = $2', [
    '앨리스',
    alice.participantId,
  ])

  const client = await connect(alice.token)
  const menu = await client.next('slime.channel.list')
  const channels = dataOf(menu)['channels'] as { kind: string; label?: string }[]

  assert.ok(
    channels.some((channel) => channel.kind === 'C1' && channel.label === '앨리스'),
    '닉네임이 파티에 복사돼 있어 따라가지 않는다',
  )
  assert.ok(
    !channels.some((channel) => channel.label === 'alice'),
    '옛 닉네임이 남아 있다 — 같은 것을 둘이 가지면 갈린다',
  )
  client.close()

  await pool.query('update participant set display_name = $1 where id = $2', [
    'alice',
    alice.participantId,
  ])
})

test('한 사람 파티에 에이전트가 들어와도 그 방은 내 방이다', async () => {
  const menu0 = await (async () => {
    const c = await connect(alice.token)
    const m = await c.next('slime.channel.list')
    c.close()
    return m
  })()
  const soloId = (dataOf(menu0)['channels'] as { channelId: string; kind: string; label?: string }[])
    .find((channel) => channel.kind === 'C1' && channel.label === 'alice')?.channelId
  assert.ok(soloId !== undefined)

  const agent = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: {
        kind: 'agent',
        displayName: '끼어든 에이전트',
        ansName: probeName(),
        trustTier: 'domain',
      },
    })
  ).json() as { id: string }
  await pool.query(
    `insert into channel_member (channel_id, member_kind, member_ref) values ($1, 'agent', $2)`,
    [soloId, agent.id],
  )

  const client = await connect(alice.token)
  const menu = await client.next('slime.channel.list')
  const channels = dataOf(menu)['channels'] as { channelId: string; label?: string }[]
  const solo = channels.find((channel) => channel.channelId === soloId)

  assert.equal(solo?.label, 'alice', '에이전트 이름이 내 방 이름을 덮었다')
  client.close()
})

test('두 사람이 찬 파티는 아직 이름이 없다 — 길드가 서기 전이다', async () => {
  const created = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: ['cook', 'photographer'] },
    })
  ).json() as { partyId: string; channelId: string }
  await pool.query('update party_role set filled_by = $1 where party_id = $2 and role_key = $3', [
    alice.participantId,
    created.partyId,
    'cook',
  ])
  await pool.query('update party_role set filled_by = $1 where party_id = $2 and role_key = $3', [
    bob.participantId,
    created.partyId,
    'photographer',
  ])
  await app.inject({
    method: 'POST',
    url: `/channels/${created.channelId}/members`,
    headers: alice.auth,
    payload: {},
  })

  const client = await connect(alice.token)
  const menu = await client.next('slime.channel.list')
  const channels = dataOf(menu)['channels'] as { channelId: string; label?: string }[]
  const party = channels.find((channel) => channel.channelId === created.channelId)

  assert.equal(party?.label, undefined, '이름을 지어냈다 — 정하는 것은 길드다')
  client.close()
})

test('다인 파티라도 찬 사람이 하나면 그 사람 이름이다 — 구분을 두지 않는다', async () => {
  // **`role_key='solo'`로 판정하면 이 경우가 이름 없이 남는다.** 인원으로 판정하면
  // 같은 규칙 하나가 둘 다 답한다 — *"솔로는 1명 파티이고 구분 불필요"*가 이 뜻이다
  const created = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: ['cook', 'photographer'] },
    })
  ).json() as { partyId: string; channelId: string }
  await pool.query('update party_role set filled_by = $1 where party_id = $2 and role_key = $3', [
    alice.participantId,
    created.partyId,
    'cook',
  ])
  await app.inject({
    method: 'POST',
    url: `/channels/${created.channelId}/members`,
    headers: alice.auth,
    payload: {},
  })

  const client = await connect(alice.token)
  const menu = await client.next('slime.channel.list')
  const channels = dataOf(menu)['channels'] as { channelId: string; label?: string }[]
  const party = channels.find((channel) => channel.channelId === created.channelId)

  assert.equal(party?.label, 'alice', '한 사람만 찬 다인 파티가 이름 없이 남았다')
  client.close()
})

// ── 파티 이름 — 주관자 확정 (2026-08-24) ───────────────────────────────
//
// *"Guild에서 파티명을 정함"* · *"길드는 **앱 및 기능 이름이지 참가자가 아니다.**
// 파티도 사용자들의 집합이다"* — 그래서 **정하는 것은 그 집합의 사용자**이고
// society는 길드를 참조하지 않는다.

const partyWith = async (roles: string[], fills: [string, string][]): Promise<{
  partyId: string
  channelId: string
}> => {
  const created = (
    await app.inject({ method: 'POST', url: '/parties', payload: { roles } })
  ).json() as { partyId: string; channelId: string }
  for (const [roleKey, ref] of fills) {
    await pool.query(
      'update party_role set filled_by = $1 where party_id = $2 and role_key = $3',
      [ref, created.partyId, roleKey],
    )
  }
  return created
}

test('이름을 정하면 메뉴에 그 이름이 나온다', async () => {
  const party = await partyWith(
    ['cook', 'photographer'],
    [['cook', alice.participantId], ['photographer', bob.participantId]],
  )
  await app.inject({
    method: 'POST',
    url: `/channels/${party.channelId}/members`,
    headers: alice.auth,
    payload: {},
  })

  const set = await app.inject({
    method: 'PUT',
    url: `/parties/${party.partyId}/title`,
    headers: alice.auth,
    payload: { title: '주말 촬영팀' },
  })
  assert.equal(set.statusCode, 204)

  const client = await connect(alice.token)
  const menu = await client.next('slime.channel.list')
  const channels = dataOf(menu)['channels'] as { channelId: string; label?: string }[]
  assert.equal(
    channels.find((channel) => channel.channelId === party.channelId)?.label,
    '주말 촬영팀',
  )
  client.close()
})

test('이름이 닉네임을 이긴다 — 한 사람 파티라도 붙인 이름이 먼저다', async () => {
  const party = await partyWith(['cook'], [['cook', alice.participantId]])
  await app.inject({
    method: 'POST',
    url: `/channels/${party.channelId}/members`,
    headers: alice.auth,
    payload: {},
  })
  await app.inject({
    method: 'PUT',
    url: `/parties/${party.partyId}/title`,
    headers: alice.auth,
    payload: { title: '내 작업실' },
  })

  const client = await connect(alice.token)
  const menu = await client.next('slime.channel.list')
  const channels = dataOf(menu)['channels'] as { channelId: string; label?: string }[]
  assert.equal(
    channels.find((channel) => channel.channelId === party.channelId)?.label,
    '내 작업실',
    '닉네임이 붙인 이름을 덮었다',
  )
  client.close()
})

test('그 파티 사람이 아니면 이름을 정할 수 없다', async () => {
  const party = await partyWith(['cook'], [['cook', alice.participantId]])

  const denied = await app.inject({
    method: 'PUT',
    url: `/parties/${party.partyId}/title`,
    headers: bob.auth,
    payload: { title: '남의 방 이름' },
  })
  assert.equal(denied.statusCode, 403, '밖에서 이름을 붙일 수 있다')
})

test('빈 이름은 받지 않는다 — 지우는 경로를 두지 않았다', async () => {
  const party = await partyWith(['cook'], [['cook', alice.participantId]])
  const empty = await app.inject({
    method: 'PUT',
    url: `/parties/${party.partyId}/title`,
    headers: alice.auth,
    payload: { title: '' },
  })
  assert.equal(empty.statusCode, 400)
})

// ── 계획 산출 — slime `core`를 부른다 (`ADR-1` 안 A) ────────────────────
//
// **`SLIME_CORE_PATH`가 없으면 계획이 없다.** 그래도 채널은 열린다 —
// afo가 `web` 없이 A2A만 세운 것과 같은 판단이다(`INFRA-13`).

test('core가 없으면 계획 없이 채널이 열린다', async (t) => {
  // **`core`가 있으면 이 시험은 뒤집힌다** — 그때는 계획이 오는 것이 맞고,
  // `test/planner.test.ts`가 그쪽을 본다. 둘은 짝이고 조건이 서로 반대다
  if (process.env['SLIME_CORE_PATH'] !== undefined && process.env['SLIME_CORE_PATH'] !== '') {
    t.skip('SLIME_CORE_PATH 있음 — 계획이 오는 쪽은 planner.test.ts가 본다')
    return
  }
  const channelId = await openChannelFor(alice)

  const client = await connect(alice.token)
  await client.next('slime.channel.list')
  client.send(outgoing('slime.channel.select', { channelId }))
  await client.next('slime.channel.messages')

  const planned = await Promise.race([
    client.next('slime.ui-plan').then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 300)),
  ])
  assert.equal(planned, false, 'core 없이 계획이 나왔다')
  client.close()
})
