import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { after, before, test } from 'node:test'
import { pool, transaction } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { EVENT_TYPES, type Envelope, drainOutbox, enqueue, replayRejected } from '../src/outbox.js'
import { pepperFingerprint, pid } from '../src/pseudonym.js'
import { buildServer } from '../src/server.js'
import { type Actor, ensurePepper, makeActor, startIssuer, stopIssuer } from './support.js'

const app = buildServer()

/** terra 대역 — T-M1이 아직 없으므로 A2A 수신측을 세워 발신을 검증한다 */
type Received = { messageId: string; envelope: Envelope }
const received: Received[] = []
let rejectNext = false
let terra: Server
let endpoint = ''

let alice: Actor

before(async () => {
  await ensurePepper()
  await startIssuer()
  await migrate()
  alice = await makeActor(app, 'alice')
  // drainOutbox는 배치(기본 50건)로 나간다. 이전 실행이 남긴 pending이 앞자리를
  // 차지하면 이번 실행의 이벤트가 배치에 들어오지 못한다
  await pool.query('truncate outbox')

  terra = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', () => {
      const call = JSON.parse(raw) as {
        id: string
        method: string
        params: { message: { messageId: string; parts: { kind: string; data: Envelope }[] } }
      }
      assert.equal(call.method, 'message/send')

      response.setHeader('content-type', 'application/json')
      if (rejectNext) {
        rejectNext = false
        response.end(
          JSON.stringify({ jsonrpc: '2.0', id: call.id, error: { code: -32600, message: '스키마 위반' } }),
        )
        return
      }

      const part = call.params.message.parts[0]
      assert.ok(part)
      received.push({ messageId: call.params.message.messageId, envelope: part.data })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: { kind: 'task' } }))
    })
  })

  await new Promise<void>((resolve) => terra.listen(0, '127.0.0.1', resolve))
  const address = terra.address()
  endpoint = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`
})

after(async () => {
  await stopIssuer()
  await new Promise<void>((resolve) => terra.close(() => resolve()))
  await app.close()
  await pool.end()
})

const runParty = async (): Promise<string> => {
  const created = (
    await app.inject({ method: 'POST', url: '/parties', payload: { roles: [{ key: 'design', label: '도안' }] } })
  ).json() as { partyId: string; channelId: string }

  await app.inject({
    method: 'POST',
    url: `/parties/${created.partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Recruiting' },
  })
  await app.inject({
    method: 'PUT',
    url: `/parties/${created.partyId}/roles/design`,
    headers: alice.auth,
    payload: { filledBy: alice.participantId },
  })
  return created.partyId
}

test('계약은 5종을 정의하고 M1은 2종을 발신한다', async () => {
  assert.equal(EVENT_TYPES.length, 5)
  for (const type of EVENT_TYPES) assert.match(type, /^society\./)

  await runParty()
  const { rows } = await pool.query<{ type: string }>('select distinct type from outbox')
  assert.deepEqual(
    rows.map((row) => row.type).sort(),
    ['society.party.membership', 'society.party.transition'],
  )
})

test('전이 1건이 CloudEvents 봉투로 terra에 도착한다', async () => {
  received.length = 0
  const partyId = await runParty()

  const result = await drainOutbox(endpoint)
  assert.ok(result.sent > 0)
  assert.equal(result.rejected, 0)

  // drainOutbox는 pending 전부를 비우므로 이 파티의 봉투를 subject로 고른다
  const transition = received.find(
    (item) =>
      item.envelope.type === 'society.party.transition' &&
      item.envelope.subject === pid('party', partyId),
  )?.envelope
  assert.ok(transition)

  assert.equal(transition.specversion, '1.0')
  assert.equal(transition.source, 'society')
  assert.equal(transition.dataschema, 'society.event/1.0')
  assert.equal(transition.datacontenttype, 'application/json')
  assert.equal(transition.subject, pid('party', partyId))
  assert.deepEqual(transition.data, {
    partyPid: pid('party', partyId),
    from: 'Draft',
    to: 'Recruiting',
    roleCount: 1,
    evidenceAttached: false,
  })
})

test('같은 id를 다시 보내도 terra가 받는 멱등 키는 같다', async () => {
  received.length = 0
  await runParty()
  await drainOutbox(endpoint)

  const first = received.map((item) => item.messageId)
  assert.ok(first.length > 0)
  for (const item of received) assert.equal(item.messageId, item.envelope.id)

  // 이미 sent인 행은 다시 나가지 않는다
  received.length = 0
  assert.deepEqual(await drainOutbox(endpoint), { sent: 0, rejected: 0, deferred: 0 })
  assert.deepEqual(received, [])

  // 강제로 되돌려 재전송해도 id가 그대로다 — terra가 중복 제거할 수 있다
  await pool.query("update outbox set status = 'pending' where id = any($1)", [first])
  await drainOutbox(endpoint)
  assert.deepEqual(
    received.map((item) => item.messageId).sort(),
    [...first].sort(),
  )
})

test('terra의 거부는 재시도하지 않고 영구 실패 큐로 간다', async () => {
  await runParty()
  await drainOutbox(endpoint)

  const id = await transaction((client) =>
    enqueue(client, 'society.party.transition', 'PID', { partyPid: 'PID', from: 'Draft', to: 'Recruiting' }),
  )

  rejectNext = true
  const rejected = await drainOutbox(endpoint)
  assert.equal(rejected.rejected, 1)

  const { rows } = await pool.query<{ status: string; last_error: string }>(
    'select status, last_error from outbox where id = $1',
    [id],
  )
  assert.equal(rows[0]?.status, 'rejected')
  assert.equal(rows[0]?.last_error, '스키마 위반')

  // 다음 주기에 다시 나가지 않는다
  assert.deepEqual(await drainOutbox(endpoint), { sent: 0, rejected: 0, deferred: 0 })
})

test('거부된 행은 같은 id로 재생된다 — 새 id를 쓰지 않는다', async () => {
  const id = await transaction((client) =>
    enqueue(client, 'society.party.transition', 'PID', { partyPid: 'PID', from: 'Draft', to: 'Recruiting' }),
  )

  rejectNext = true
  await drainOutbox(endpoint)
  const rejected = await pool.query<{ status: string }>('select status from outbox where id = $1', [
    id,
  ])
  assert.equal(rejected.rows[0]?.status, 'rejected')

  // 원인을 고쳤다고 보고 같은 행을 되돌린다
  assert.equal(await replayRejected(id), true)

  received.length = 0
  await drainOutbox(endpoint)

  const replayed = received.find((item) => item.envelope.id === id)
  assert.ok(replayed, '재생된 이벤트가 도착하지 않았다')
  assert.equal(replayed.messageId, id, '재생에 새 id가 쓰였다')

  const sent = await pool.query<{ status: string }>('select status from outbox where id = $1', [id])
  assert.equal(sent.rows[0]?.status, 'sent')

  // rejected가 아닌 행은 되돌리지 않는다
  assert.equal(await replayRejected(id), false)
})

test('pepper 지문이 같은 pepper에서 재현된다 (K2)', () => {
  const first = pepperFingerprint()
  assert.equal(pepperFingerprint(), first, '같은 pepper인데 지문이 달라졌다')
  assert.match(first, /^[A-Z2-7]{26}$/)
})

test('일시 오류는 pending으로 남아 다음 주기에 다시 나간다', async () => {
  await runParty()
  const unreachable = 'http://127.0.0.1:1/'

  const deferred = await drainOutbox(unreachable)
  assert.ok(deferred.deferred > 0)
  assert.equal(deferred.sent, 0)

  const { rows } = await pool.query<{ count: string }>(
    "select count(*) as count from outbox where status = 'pending' and attempts > 0",
  )
  assert.ok(Number(rows[0]?.count) > 0)

  assert.ok((await drainOutbox(endpoint)).sent > 0)
})

test('Outbox 적재는 트랜잭션에 묶인다 — 롤백하면 행이 남지 않는다', async () => {
  let id = ''
  await assert.rejects(
    transaction(async (client) => {
      id = await enqueue(client, 'society.party.transition', 'PID', { partyPid: 'PID' })
      throw new Error('강제 실패')
    }),
  )

  const { rowCount } = await pool.query('select 1 from outbox where id = $1', [id])
  assert.equal(rowCount, 0)
})

test('subject가 금지된 유형은 적재 자체가 막힌다 (X-1 · R8)', async () => {
  // 시험이 아니라 적재 자리에서 막는다 — 부르는 자리를 하나 놓치면 시험은
  // 조용하지만 이 자리를 지나지 않고 나가는 이벤트는 없다.
  // 조용히 나가면 terra가 버리고 society는 emitted_at을 찍어 성공으로 읽는다
  await assert.rejects(
    transaction((client) =>
      enqueue(client, 'society.agent.consult', pid('party', 'p1'), { channelKind: 'C1' }),
    ),
    /forbidden/,
  )

  // 반대 방향도 막는다 — 파티 단위 유형을 비우면 terra가 같은 이유로 거부한다
  await assert.rejects(
    transaction((client) => enqueue(client, 'society.party.transition', null, {})),
    /파티 subject/,
  )

  const id = await transaction((client) =>
    enqueue(client, 'society.agent.consult', null, { channelKind: 'C1' }),
  )
  const { rows } = await pool.query<{ subject: string | null }>(
    'select subject from outbox where id = $1',
    [id],
  )
  assert.equal(rows[0]?.subject, null)
})

test('전이 건수와 Outbox 적재 건수가 일치한다', async () => {
  const partyId = await runParty()

  const transitions = await pool.query<{ count: string }>(
    'select count(*) as count from transition_event where party_id = $1',
    [partyId],
  )
  const events = await pool.query<{ count: string }>(
    "select count(*) as count from outbox where type = 'society.party.transition' and subject = $1",
    [pid('party', partyId)],
  )
  assert.equal(events.rows[0]?.count, transitions.rows[0]?.count)
})

test('메시지 본문이 어떤 이벤트에도 실리지 않는다', async () => {
  const created = (
    await app.inject({ method: 'POST', url: '/parties', payload: { roles: [{ key: 'design', label: '도안' }] } })
  ).json() as { partyId: string; channelId: string }

  await app.inject({
    method: 'POST',
    url: `/parties/${created.partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Recruiting' },
  })
  await app.inject({
    method: 'PUT',
    url: `/parties/${created.partyId}/roles/design`,
    headers: alice.auth,
    payload: { filledBy: alice.participantId },
  })

  const secret = '기밀한대화내용NEVER_IN_EVENTS'
  await app.inject({
    method: 'POST',
    url: `/channels/${created.channelId}/messages`,
    headers: alice.auth,
    payload: { body: secret },
  })
  await app.inject({
    method: 'DELETE',
    url: `/channels/${created.channelId}/members`,
    headers: alice.auth,
  })

  const { rows } = await pool.query<{ payload: string }>('select data::text as payload from outbox')
  for (const row of rows) assert.ok(!row.payload.includes(secret), '이벤트에 메시지 본문이 실렸다')
})

test('참여자 식별자는 가명으로만 나간다', async () => {
  received.length = 0
  const partyId = await runParty()
  await drainOutbox(endpoint)

  const membership = received.find(
    (item) =>
      item.envelope.type === 'society.party.membership' &&
      item.envelope.subject === pid('party', partyId),
  )?.envelope
  assert.ok(membership)

  const payload = JSON.stringify(membership)
  assert.ok(!payload.includes(alice.participantId), '원본 참여자 id가 이벤트에 실렸다')
  assert.ok(!payload.includes(partyId), '원본 파티 id가 이벤트에 실렸다')
  assert.equal(membership.data['participantPid'], pid('participant', alice.participantId))
  assert.match(membership.data['participantPid'] as string, /^[A-Z2-7]+$/)
})


/**
 * **`subject`는 있거나 없다. `null`이 아니다.**
 *
 * `INFRA-9` 리허설에서 `society.agent.consult`가 terra에 `SUBJECT_RULE`로 전부
 * 거부됐다. terra는 **키의 존재**로 판정하는데(`env['subject'] !== undefined`)
 * `JSON.stringify`가 `null`을 그대로 실어 보냈다.
 *
 * 종전 시험 셋(`party.transition`·`membership`·`recruitment`)은 전부 subject를
 * **싣는** 유형이라 이것을 잡을 수 없었다.
 */
test('subject가 없는 유형은 키 자체를 싣지 않는다', async () => {
  await transaction(async (client) => {
    await enqueue(client, 'society.agent.consult', null, {
      channelKind: 'C1',
      agentId: null,
      agentVersion: null,
      adopted: false,
      consultedAt: new Date().toISOString(),
    })
  })

  received.length = 0
  await drainOutbox(endpoint)

  const consult = received.find((r) => r.envelope.type === 'society.agent.consult')
  assert.ok(consult, 'agent.consult가 나가지 않았다')
  assert.ok(
    !('subject' in consult.envelope),
    'subject 키가 실렸다 — terra가 forbidden 유형으로 거부한다',
  )
  // 직렬화까지 확인한다. 형만 보면 `undefined`가 남아 있어도 통과한다
  assert.ok(!JSON.stringify(consult.envelope).includes('"subject"'))
})
