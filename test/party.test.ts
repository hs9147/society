import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { buildServer } from '../src/server.js'
import { type Actor, ensurePepper, makeActor, startIssuer, stopIssuer } from './support.js'

const app = buildServer()
let alice: Actor
let bob: Actor
let mallory: Actor

before(async () => {
  await ensurePepper()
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
  const party = await createParty(['design', 'coloring'])
  assert.equal((await move(party.partyId, 'Recruiting')).statusCode, 200)
  await fillRole(party.partyId, 'design', alice)
  await fillRole(party.partyId, 'coloring', bob)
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
  const { partyId } = await createParty(['design', 'coloring'])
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

/**
 * `roleKey` 슬러그 제한 (IR-7 §26.3).
 *
 * terra가 `/^[a-z0-9][a-z0-9_-]{0,31}$/`를 요구한다. 한글 역할명으로 만든 파티는
 * `society.party.membership`이 `ROLE_KEY_FORMAT`으로 통째로 거부되는데
 * **society 쪽에서는 성공으로 보였다.**
 */
test('terra 형식을 벗어난 역할 키는 파티가 만들어지지 않는다', async () => {
  for (const bad of ['리허설', 'Design', 'design lead', '-lead', 'a'.repeat(33)]) {
    const created = await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [bad] },
    })
    assert.equal(created.statusCode, 400, `'${bad}'가 통과했다`)
  }
})

test('키는 슬러그로, 사람이 읽을 이름은 라벨로 간다', async () => {
  const created = await app.inject({
    method: 'POST',
    url: '/parties',
    payload: { roles: [{ key: 'design', label: '도안' }, 'planning'] },
  })
  assert.equal(created.statusCode, 201)
  const { partyId } = created.json<{ partyId: string }>()

  const party = (await app.inject({ method: 'GET', url: `/parties/${partyId}` })).json<{
    roles: { roleKey: string; label: string }[]
  }>()

  const design = party.roles.find((role) => role.roleKey === 'design')
  assert.equal(design?.label, '도안')

  // 라벨이 없으면 키를 그대로 보인다 — 화면이 빈칸을 만나지 않는다
  const planning = party.roles.find((role) => role.roleKey === 'planning')
  assert.equal(planning?.label, 'planning')
})

// 이 문으로는 역할이 생기지 않는다(`fillRole`은 `update`다). 형식을 보는 것은
// `404 역할이 없다`가 아니라 형식 오류라고 말하기 위해서다
test('충원 경로도 형식을 본다 — 404가 아니라 400이다', async () => {
  const created = await app.inject({
    method: 'POST',
    url: '/parties',
    payload: { roles: ['design'] },
  })
  const { partyId } = created.json<{ partyId: string }>()

  const filled = await app.inject({
    method: 'PUT',
    url: `/parties/${partyId}/roles/${encodeURIComponent('도안')}`,
    headers: alice.auth,
    payload: { filledBy: alice.participantId },
  })
  assert.equal(filled.statusCode, 400)
})
