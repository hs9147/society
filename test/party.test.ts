import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { pid } from '../src/pseudonym.js'
import { buildServer } from '../src/server.js'
import { type Actor, makeActor, startIssuer, stopIssuer } from './support.js'

const app = buildServer()
let alice: Actor
let bob: Actor
let mallory: Actor

before(async () => {
  await startIssuer()
  await migrate()
  alice = await makeActor(app, 'alice')
  bob = await makeActor(app, 'bob')
  mallory = await makeActor(app, 'mallory')
})

after(async () => {
  await stopIssuer()
  await app.close()
  await pool.end()
})

const createParty = async (roles: string[]): Promise<{ partyId: string; channelId: string }> => {
  const response = await app.inject({ method: 'POST', url: '/parties', payload: { roles } })
  assert.equal(response.statusCode, 201)
  return response.json() as { partyId: string; channelId: string }
}

const fillRole = async (partyId: string, roleKey: string, actor: Actor): Promise<void> => {
  const response = await app.inject({
    method: 'PUT',
    url: `/parties/${partyId}/roles/${roleKey}`,
    headers: alice.auth,
    payload: { filledBy: actor.participantId },
  })
  assert.equal(response.statusCode, 204)
}

const move = async (
  partyId: string,
  to: string,
  evidence?: { ref: string; hash: string },
): Promise<{ statusCode: number; body: unknown }> => {
  const response = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: alice.auth,
    payload: evidence ? { to, evidence } : { to },
  })
  return { statusCode: response.statusCode, body: response.json() }
}

const confirm = async (partyId: string, actor: Actor): Promise<number> => {
  const response = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/confirmations`,
    headers: actor.auth,
  })
  return response.statusCode
}

/** Draft에서 Contracting까지 — 여러 테스트가 공유하는 준비 과정 */
const upToContracting = async (): Promise<{ partyId: string; channelId: string }> => {
  const party = await createParty(['design', 'color'])
  assert.equal((await move(party.partyId, 'Recruiting')).statusCode, 200)
  await fillRole(party.partyId, 'design', alice)
  await fillRole(party.partyId, 'color', bob)
  assert.equal((await move(party.partyId, 'Contracting')).statusCode, 200)
  return party
}

test('파티 1개가 Draft → Completed 전 과정을 통과한다 — 검수 반려 1회 포함', async () => {
  const { partyId } = await upToContracting()

  assert.equal(await confirm(partyId, alice), 204)
  assert.equal(await confirm(partyId, bob), 204)

  assert.equal((await move(partyId, 'Executing')).statusCode, 200)
  assert.equal((await move(partyId, 'Delivered')).statusCode, 200)

  // 검수 반려 — terra의 검수 반려율이 산출되는 유일한 근거다
  assert.equal((await move(partyId, 'Executing')).statusCode, 200)
  assert.equal((await move(partyId, 'Delivered')).statusCode, 200)

  assert.equal((await move(partyId, 'Evaluating')).statusCode, 200)
  assert.equal((await move(partyId, 'Settling')).statusCode, 200)

  const evidence = { ref: 'bank://statement/2026-08', hash: 'sha256:aa11' }
  assert.equal((await move(partyId, 'Completed', evidence)).statusCode, 200)

  const party = (await app.inject({ method: 'GET', url: `/parties/${partyId}` })).json() as {
    state: string
  }
  assert.equal(party.state, 'Completed')

  const transitions = (
    await app.inject({ method: 'GET', url: `/parties/${partyId}/transitions` })
  ).json() as { from: string; to: string; evidence: unknown; actorRef: string }[]

  assert.deepEqual(
    transitions.map((event) => `${event.from}->${event.to}`),
    [
      'Draft->Recruiting',
      'Recruiting->Contracting',
      'Contracting->Executing',
      'Executing->Delivered',
      'Delivered->Executing',
      'Executing->Delivered',
      'Delivered->Evaluating',
      'Evaluating->Settling',
      'Settling->Completed',
    ],
  )
  assert.deepEqual(transitions.at(-1)?.evidence, evidence)

  // 증적의 주체가 검증된 신원으로 남는다 (S-5a)
  for (const event of transitions) assert.equal(event.actorRef, alice.participantId)
})

test('전이 증적이 무결하다 — 전이 1건마다 시스템 메시지 1건이 상호 참조된다', async () => {
  const { partyId, channelId } = await upToContracting()

  const transitions = (
    await app.inject({ method: 'GET', url: `/parties/${partyId}/transitions` })
  ).json() as { messageId: string; from: string; to: string }[]

  const messages = (
    await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  ).json() as { id: string; authorKind: string; systemEvent: string | null; body: string }[]

  const byId = new Map(messages.map((message) => [message.id, message]))
  for (const event of transitions) {
    const mirrored = byId.get(event.messageId)
    assert.ok(mirrored, `전이 ${event.from}->${event.to}의 시스템 메시지가 없다`)
    assert.equal(mirrored.authorKind, 'system')
    assert.equal(mirrored.systemEvent, 'transition')
    assert.equal(mirrored.body, `${event.from} → ${event.to}`)
  }

  const messageIds = new Set(transitions.map((event) => event.messageId))
  assert.equal(messageIds.size, transitions.length, '한 시스템 메시지가 두 전이에 쓰였다')
})

test('허용되지 않은 전이는 거부된다', async () => {
  const { partyId } = await createParty(['design'])
  const skipped = await move(partyId, 'Executing')
  assert.equal(skipped.statusCode, 409)
})

test('역할이 충원되지 않으면 Contracting으로 가지 못한다', async () => {
  const { partyId } = await createParty(['design', 'color'])
  assert.equal((await move(partyId, 'Recruiting')).statusCode, 200)
  await fillRole(partyId, 'design', alice)

  assert.equal((await move(partyId, 'Contracting')).statusCode, 409)
})

test('전 참여자의 확인이 없으면 Executing으로 가지 못한다 (D-9)', async () => {
  const { partyId } = await upToContracting()

  assert.equal((await move(partyId, 'Executing')).statusCode, 409)
  assert.equal(await confirm(partyId, alice), 204)
  assert.equal((await move(partyId, 'Executing')).statusCode, 409)
  assert.equal(await confirm(partyId, bob), 204)
  assert.equal((await move(partyId, 'Executing')).statusCode, 200)
})

test('역할 보유자가 아니면 체결 확인을 할 수 없다', async () => {
  const { partyId } = await upToContracting()
  assert.equal(await confirm(partyId, mallory), 403)
})

test('증적 없이는 Completed로 가지 못한다', async () => {
  const { partyId } = await upToContracting()
  await confirm(partyId, alice)
  await confirm(partyId, bob)
  await move(partyId, 'Executing')
  await move(partyId, 'Delivered')
  await move(partyId, 'Evaluating')
  await move(partyId, 'Settling')

  assert.equal((await move(partyId, 'Completed')).statusCode, 409)
  assert.equal(
    (await move(partyId, 'Completed', { ref: 'bank://statement', hash: 'sha256:bb22' })).statusCode,
    200,
  )
})

test('Draft·Recruiting에서 Cancelled로 갈 수 있다', async () => {
  const withdrawn = await createParty(['design'])
  assert.equal((await move(withdrawn.partyId, 'Cancelled')).statusCode, 200)

  const expired = await createParty(['design'])
  await move(expired.partyId, 'Recruiting')
  assert.equal((await move(expired.partyId, 'Cancelled')).statusCode, 200)

  // 종단 상태에서는 더 나가지 못한다
  assert.equal((await move(expired.partyId, 'Recruiting')).statusCode, 409)
})

test('전이 증적은 append-only다', async () => {
  const { partyId } = await createParty(['design'])
  await move(partyId, 'Recruiting')

  await assert.rejects(
    pool.query("update transition_event set to_state = 'Completed' where party_id = $1", [partyId]),
    /append-only/,
  )
  await assert.rejects(
    pool.query('delete from transition_event where party_id = $1', [partyId]),
    /append-only/,
  )
})

test('역할 키는 terra 형식만 받는다 — 사람이 지은 이름은 나란히 간다', async () => {
  // 종전에는 아무 문자열이나 받았고, 한글 키로 만든 파티는 membership이 terra에서
  // ROLE_KEY_FORMAT으로 전부 거부됐다. society 쪽에서는 성공으로 보인다 (X-1과 같은 모양)
  const rejected = await app.inject({
    method: 'POST',
    url: '/parties',
    payload: { roles: ['도안'] },
  })
  assert.equal(rejected.statusCode, 400)
  assert.match((rejected.json() as { error: string }).error, /역할 키는/)

  for (const bad of ['Design', 'de sign', '-design', 'a'.repeat(33), '']) {
    const response = await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: bad, name: '도안' }] },
    })
    assert.equal(response.statusCode, 400, `'${bad}'가 통과했다`)
  }

  // 슬러그와 이름이 나란히 간다 (V-2 — 값을 지우지 않는다)
  const created = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', name: '도안' }, 'color'] },
    })
  ).json() as { partyId: string }

  const party = (
    await app.inject({ method: 'GET', url: `/parties/${created.partyId}` })
  ).json() as { roles: { roleKey: string; displayName: string | null }[] }
  assert.deepEqual(party.roles, [
    { roleKey: 'color', displayName: null, filledBy: null },
    { roleKey: 'design', displayName: '도안', filledBy: null },
  ])
})

test('membership 이벤트는 슬러그만 싣는다 — 사람이 지은 이름은 나가지 않는다', async () => {
  // terra whitelist에 displayName 자리가 없다. 실으면 FIELD_NOT_ALLOWED로
  // 거부되고 society 쪽에서는 성공으로 보인다
  const created = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', name: '도안' }] },
    })
  ).json() as { partyId: string }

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

  const { rows } = await pool.query<{ data: Record<string, unknown> }>(
    "select data from outbox where type = 'society.party.membership' and subject = $1",
    [pid('party', created.partyId)],
  )
  assert.ok(rows.length > 0)
  for (const row of rows) {
    assert.equal(row.data['roleKey'], 'design')
    assert.equal(row.data['displayName'], undefined, '사람이 지은 이름이 이벤트에 실렸다')
    assert.ok(!JSON.stringify(row.data).includes('도안'), '사람이 지은 이름이 이벤트에 실렸다')
  }
})
