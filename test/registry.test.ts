import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { pid } from '../src/pseudonym.js'
import { MINIMUM_DISCLOSURE } from '../src/registry.js'
import { buildServer } from '../src/server.js'
import { type Actor, makeActor, startIssuer, stopIssuer } from './support.js'

const app = buildServer()
let members: Actor[] = []

before(async () => {
  await startIssuer()
  await migrate()
  members = []
  for (let index = 0; index < 6; index += 1) {
    members.push(await makeActor(app, `member-${index}`))
  }
})

after(async () => {
  await stopIssuer()
  await app.close()
  await pool.end()
})

const lead = (): Actor => members[0] as Actor

/** 지정한 인원으로 파티를 만들고 원하는 상태까지 몬다 */
const partyWith = async (count: number, upTo: 'Contracting' | 'Evaluating'): Promise<string> => {
  const roles = Array.from({ length: count }, (_, index) => `역할${index}`)
  const partyId = (
    (await app.inject({ method: 'POST', url: '/parties', payload: { roles } })).json() as {
      partyId: string
    }
  ).partyId

  const move = async (to: string, evidence?: object): Promise<void> => {
    const response = await app.inject({
      method: 'POST',
      url: `/parties/${partyId}/transitions`,
      headers: lead().auth,
      payload: evidence ? { to, evidence } : { to },
    })
    assert.equal(response.statusCode, 200, `${to} 전이 실패`)
  }

  await move('Recruiting')
  for (const [index, role] of roles.entries()) {
    await app.inject({
      method: 'PUT',
      url: `/parties/${partyId}/roles/${role}`,
      headers: lead().auth,
      payload: { filledBy: (members[index] as Actor).participantId },
    })
  }
  await move('Contracting')
  if (upTo === 'Contracting') return partyId

  for (let index = 0; index < count; index += 1) {
    await app.inject({
      method: 'POST',
      url: `/parties/${partyId}/confirmations`,
      headers: (members[index] as Actor).auth,
    })
  }
  await move('Executing')
  await move('Delivered')
  await move('Evaluating')
  return partyId
}

test('계약은 참조·해시만 등록되고 서명 상태는 D-9 확인에서 읽는다', async () => {
  const partyId = await partyWith(2, 'Contracting')

  const document = { ref: 'a_guild://contracts/9', hash: 'sha256:1a2b' }
  const created = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/contracts`,
    headers: lead().auth,
    payload: { document },
  })
  assert.equal(created.statusCode, 201)

  const before = (
    await app.inject({ method: 'GET', url: `/parties/${partyId}/contracts` })
  ).json() as { documentRef: string; confirmedBy: string[]; pending: string[] }[]

  assert.equal(before[0]?.documentRef, document.ref)
  assert.deepEqual(before[0]?.confirmedBy, [])
  assert.equal(before[0]?.pending.length, 2)

  // 확인은 D-9 경로로만 들어온다 — 계약에 별도 서명 테이블을 두지 않았다
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/confirmations`,
    headers: lead().auth,
  })

  const after = (
    await app.inject({ method: 'GET', url: `/parties/${partyId}/contracts` })
  ).json() as { confirmedBy: string[]; pending: string[] }[]

  assert.deepEqual(after[0]?.confirmedBy, [lead().participantId])
  assert.equal(after[0]?.pending.length, 1)
})

test('계약 문서에 원본 바이트를 담을 자리가 없다', async () => {
  const partyId = await partyWith(2, 'Contracting')
  const rejected = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/contracts`,
    headers: lead().auth,
    payload: { document: { ref: 'a_guild://contracts/9' } },
  })
  assert.equal(rejected.statusCode, 400)

  const { rows } = await pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'contract_ref'`,
  )
  assert.deepEqual(
    rows.map((row) => row.column_name).sort(),
    ['created_at', 'document_hash', 'document_ref', 'id', 'party_id'],
  )
})

test('상호평가는 Evaluating에서만, 역할 보유자끼리만 수집된다', async () => {
  const early = await partyWith(2, 'Contracting')
  const tooEarly = await app.inject({
    method: 'POST',
    url: `/parties/${early}/evaluations`,
    headers: lead().auth,
    payload: { subjectRef: (members[1] as Actor).participantId, score: 4 },
  })
  assert.equal(tooEarly.statusCode, 409)

  const partyId = await partyWith(2, 'Evaluating')
  const ok = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/evaluations`,
    headers: lead().auth,
    payload: { subjectRef: (members[1] as Actor).participantId, score: 4 },
  })
  assert.equal(ok.statusCode, 201)

  // 같은 상대를 두 번 평가하지 않는다
  const twice = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/evaluations`,
    headers: lead().auth,
    payload: { subjectRef: (members[1] as Actor).participantId, score: 5 },
  })
  assert.equal(twice.statusCode, 409)

  // 자기 자신은 평가하지 않는다
  const self = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/evaluations`,
    headers: lead().auth,
    payload: { subjectRef: lead().participantId, score: 5 },
  })
  assert.equal(self.statusCode, 400)

  // 역할 보유자가 아니면 참여하지 못한다
  const outsider = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/evaluations`,
    headers: (members[5] as Actor).auth,
    payload: { subjectRef: (members[1] as Actor).participantId, score: 5 },
  })
  assert.equal(outsider.statusCode, 403)
})

test('평가는 제출마다가 아니라 닫힐 때 집계 1건으로 나간다 — terra 계약 형태', async () => {
  const partyId = await partyWith(2, 'Evaluating')
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/evaluations`,
    headers: lead().auth,
    payload: { subjectRef: (members[1] as Actor).participantId, score: 3 },
  })

  // 제출만으로는 나가지 않는다
  const { rowCount: beforeClose } = await pool.query(
    "select 1 from outbox where type = 'society.evaluation.completed' and subject = $1",
    [pid('party', partyId)],
  )
  assert.equal(beforeClose, 0, '제출 시점에 발신하면 terra가 거부한다')

  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: lead().auth,
    payload: { to: 'Settling' },
  })

  const { rows } = await pool.query<{ data: Record<string, unknown> }>(
    "select data from outbox where type = 'society.evaluation.completed' and subject = $1",
    [pid('party', partyId)],
  )
  assert.equal(rows.length, 1, '닫힐 때 정확히 1건이어야 한다')

  const data = rows[0]?.data
  assert.ok(data)
  // terra `EVENT_SPECS`의 허용 키 전부이자 필수 키 전부다
  assert.deepEqual(Object.keys(data).sort(), [
    'evaluatorCount',
    'expectedCount',
    'partyPid',
    'scores',
  ])
  assert.deepEqual(data['scores'], [3])
  assert.equal(data['evaluatorCount'], 1)
  assert.equal(data['expectedCount'], 2)

  const wire = JSON.stringify(data)
  assert.ok(!wire.includes(lead().participantId), '원본 참여자 id가 실렸다')
  assert.ok(!wire.includes(partyId), '원본 파티 id가 실렸다')
  assert.ok(!/PID|Pid/.test(wire.replace('partyPid', '')), '참여자 가명도 실리지 않는다')
})

test(`평판은 n<${MINIMUM_DISCLOSURE} 구간에서 비공개다`, async () => {
  // 앞선 테스트가 손대지 않은 대상을 쓴다 — 표본이 섞이면 문턱 검증이 흐려진다
  const subject = members[4] as Actor
  const partyId = await partyWith(5, 'Evaluating')

  // 셋이 평가한다 — 아직 문턱 아래다
  for (const index of [0, 1, 2]) {
    const response = await app.inject({
      method: 'POST',
      url: `/parties/${partyId}/evaluations`,
      headers: (members[index] as Actor).auth,
      payload: { subjectRef: subject.participantId, score: 4 },
    })
    assert.equal(response.statusCode, 201)
  }

  const hidden = (
    await app.inject({ method: 'GET', url: `/participants/${subject.participantId}/reputation` })
  ).json() as { disclosed: boolean; sampleSize: number | null }
  assert.equal(hidden.disclosed, false)
  assert.equal(hidden.sampleSize, null, '표본 수 자체가 역추적 통로가 된다')

  // 다른 파티에서 둘이 더 평가하면 문턱을 넘는다
  const second = await partyWith(5, 'Evaluating')
  for (const index of [0, 3]) {
    await app.inject({
      method: 'POST',
      url: `/parties/${second}/evaluations`,
      headers: (members[index] as Actor).auth,
      payload: { subjectRef: subject.participantId, score: 5 },
    })
  }

  const shown = (
    await app.inject({ method: 'GET', url: `/participants/${subject.participantId}/reputation` })
  ).json() as { disclosed: boolean; sampleSize: number | null; score: number | null }
  assert.equal(shown.disclosed, true)
  assert.equal(shown.sampleSize, 5)

  // 집계식은 D-8이다. 평균을 임시로 내면 그것이 사실상의 집계식이 된다
  assert.equal(shown.score, null)
})

test('평가와 계약 참조는 append-only다', async () => {
  const partyId = await partyWith(2, 'Evaluating')
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/evaluations`,
    headers: lead().auth,
    payload: { subjectRef: (members[1] as Actor).participantId, score: 2 },
  })

  await assert.rejects(
    pool.query('update evaluation set score = 5 where party_id = $1', [partyId]),
    /append-only/,
  )
  await assert.rejects(
    pool.query('delete from evaluation where party_id = $1', [partyId]),
    /append-only/,
  )
})
