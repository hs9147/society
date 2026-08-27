import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { pid } from '../src/pseudonym.js'
import { MINIMUM_DISCLOSURE } from '../src/registry.js'
import { buildServer } from '../src/server.js'
import { type Actor, ensurePepper, makeActor, operatorAuth, startIssuer, stopIssuer } from './support.js'

const app = buildServer()
let members: Actor[] = []

before(async () => {
  await ensurePepper()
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
  // 키는 슬러그다(terra `ROLE_KEY_PATTERN`). 사람이 읽을 이름은 라벨이 든다
  const roles = Array.from({ length: count }, (_, index) => `role-${index}`)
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

  // 확인은 D-9 경로로만 들어온다 — 계약에 별도 서명 테이블을 두지 않았다.
  // **계약을 지목한다** — 파티 단위 확인은 그 계약을 확인한 것이 아니다 (Q9-3 ⓐ)
  const contractId = (created.json() as { id: string }).id
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/confirmations`,
    headers: lead().auth,
    payload: { contractId },
  })

  const after = (
    await app.inject({ method: 'GET', url: `/parties/${partyId}/contracts` })
  ).json() as { confirmedBy: string[]; pending: string[] }[]

  assert.deepEqual(after[0]?.confirmedBy, [lead().participantId])
  assert.equal(after[0]?.pending.length, 1)

  // **두 번째 계약은 아무도 확인하지 않았다.** 종전에는 파티당 한 번 계산해
  // 모든 계약에 붙였고, 그래서 여기서 전원이 확인한 것으로 보였다 (9차 답변 §4.3)
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/contracts`,
    headers: lead().auth,
    payload: { document: { ref: 'a_guild://contracts/10', hash: 'sha256:3c4d' } },
  })
  const both = (
    await app.inject({ method: 'GET', url: `/parties/${partyId}/contracts` })
  ).json() as { confirmedBy: string[]; pending: string[] }[]

  assert.equal(both.length, 2)
  assert.deepEqual(both[1]?.confirmedBy, [], '확인하지 않은 계약이 확인된 것으로 나온다')
  assert.equal(both[1]?.pending.length, 2)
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
  // 목록을 통째로 못박는다 — 새 칸이 들어오면 여기서 걸려 "이것이 원본을
  // 담을 자리인가"를 한 번 보게 된다. unit_price는 고용 단가(팸)다.
  // 견적서는 여기 없다 — 계약이 먼저 서고 뒤에 묶이므로 contract_quote가 갖는다
  assert.deepEqual(
    rows.map((row) => row.column_name).sort(),
    ['agent_ref', 'created_at', 'document_hash', 'document_ref', 'id', 'party_id', 'unit_price'],
  )

  // 견적서 표도 참조·해시만 갖는다 (I-2)
  const { rows: quote } = await pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'contract_quote'`,
  )
  assert.deepEqual(
    quote.map((row) => row.column_name).sort(),
    ['bound_at', 'bound_by', 'contract_id', 'quote_hash', 'quote_ref'],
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

test('평가가 0건이어도 침묵하지 않는다 — 방에 무슨 일이 있었는지 남는다', async () => {
  const channelOf = async (partyId: string): Promise<string> => {
    const { rows } = await pool.query<{ id: string }>(
      'select id from channel where party_id = $1',
      [partyId],
    )
    return rows[0]?.id as string
  }
  const bodiesOf = async (partyId: string): Promise<string[]> => {
    const messages = (
      await app.inject({ method: 'GET', url: `/channels/${await channelOf(partyId)}/messages` })
    ).json() as { body: string }[]
    return messages.map((message) => message.body)
  }
  const close = async (partyId: string): Promise<void> => {
    const response = await app.inject({
      method: 'POST',
      url: `/parties/${partyId}/transitions`,
      headers: lead().auth,
      payload: { to: 'Settling' },
    })
    assert.equal(response.statusCode, 200)
  }

  // n≥2인데 아무도 제출하지 않았다 — 넘어가되 넘어갔다는 것이 보인다.
  // 막지 않는 이유: 막으면 아무도 평가하지 않을 때 Evaluating에 갇힌다
  const skipped = await partyWith(2, 'Evaluating')
  await close(skipped)
  assert.ok((await bodiesOf(skipped)).includes('상호평가 0/2명 제출'))

  // 1인 파티는 상호평가가 성립하지 않는다 — 그것도 적는다
  const alone = await partyWith(1, 'Evaluating')
  await close(alone)
  assert.ok(
    (await bodiesOf(alone)).includes('상호평가 대상이 아니다 — 역할 보유자가 2명 미만이다'),
  )
})

test('고용은 계약 단가만큼 잔고를 줄이고, 모자라면 시작되지 않는다 (IR-2 §3)', async () => {
  const partyId = await partyWith(2, 'Contracting')
  const agent = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      // ANS 이름은 유일하다 — 반복 실행에 걸리지 않게 실행마다 다르게 둔다
      payload: {
        kind: 'agent',
        displayName: 'hire',
        ansName: `hire-${randomUUID()}.chofam.ans`,
        trustTier: 'domain',
      },
    })
  ).json() as { id: string }

  // 계약서와 견적서는 세트다(주관자 확정) — withQuote를 끄면 세트가 깨진 계약이다
  const contractWith = async (unitPrice?: number, withQuote = true): Promise<string> => {
    const id = (
      (
        await app.inject({
          method: 'POST',
          url: `/parties/${partyId}/contracts`,
          headers: lead().auth,
          payload: {
            document: { ref: `a_guild://contracts/${unitPrice ?? 'none'}`, hash: 'sha256:99' },
            agentRef: agent.id,
            ...(unitPrice === undefined ? {} : { unitPrice }),
            ...(withQuote ? { quote: { ref: 'a_guild://quotes/1', hash: 'sha256:q1' } } : {}),
          },
        })
      ).json() as { id: string }
    ).id
    // 역할 보유자 전원이 그 계약을 확인한다 — 고용은 그 확인의 실행이다 (Q9-3 ①)
    for (const index of [0, 1]) {
      await app.inject({
        method: 'POST',
        url: `/parties/${partyId}/confirmations`,
        headers: (members[index] as Actor).auth,
        payload: { contractId: id },
      })
    }
    return id
  }

  const hire = async (contractId: string, actor: Actor = lead()) =>
    app.inject({
      method: 'POST',
      url: `/parties/${partyId}/employments`,
      headers: actor.auth,
      payload: { contractId },
    })

  // 단가 없는 계약으로는 열리지 않는다 — 얼마를 받기로 했는지가 사후에 정해진다
  assert.equal((await hire(await contractWith())).statusCode, 409)

  // 견적서 없는 고용 계약은 **등록 자체가 막힌다** — 견적을 보고 계약하므로
  // 견적서 없이 선 계약은 아직 보지 않은 값에 대한 계약이다.
  // (`hire`의 견적서 검사는 020 이전에 선 계약을 위해 남아 있다)
  const noQuote = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/contracts`,
    headers: lead().auth,
    payload: {
      document: { ref: 'a_guild://contracts/noquote', hash: 'sha256:99' },
      unitPrice: 7,
      agentRef: agent.id,
    },
  })
  assert.equal(noQuote.statusCode, 400)

  // 잔고가 없으면 시작되지 않는다
  const paid = await contractWith(7)
  assert.equal((await hire(paid)).statusCode, 402)
  const { rowCount: nothing } = await pool.query(
    'select 1 from employment where party_id = $1',
    [partyId],
  )
  assert.equal(nothing, 0, '차감이 막혔는데 고용이 열렸다')

  // 파티 잔고를 채우면 단가만큼 줄고 고용이 선다
  await pool.query(
    "insert into credit_lot (id, party_id, amount, expires_at) values (gen_random_uuid(), $1, 10, now() + interval '1 month')",
    [partyId],
  )
  const hired = await hire(paid)
  assert.equal(hired.statusCode, 201)
  assert.equal((hired.json() as { charged: number }).charged, 7)

  // **고용하면 그 방에 들어온다** — 주관자 확정: *"채팅 내용은 파티 내 사용자와
  // 파티에 고용된 에이전트가 공유"*. 고용이 `employment`에만 남으면 «고용된
  // 에이전트»와 «그 방에 있는 에이전트»가 갈리고, 파티가 무엇을 말하는지
  // 그 에이전트는 알 길이 없다.
  {
    const { rows } = await pool.query<{ member_kind: string }>(
      `select m.member_kind
         from channel c join channel_member m on m.channel_id = c.id
        where c.party_id = $1 and c.kind = 'C1' and m.member_ref = $2 and m.left_at is null`,
      [partyId, agent.id],
    )
    assert.equal(rows.length, 1, '고용된 에이전트가 파티 방에 없다')
    assert.equal(rows[0]?.member_kind, 'agent')
  }

  const balance = (
    await app.inject({
      method: 'GET',
      url: `/parties/${partyId}/balance`,
      headers: lead().auth,
    })
  ).json() as { balance: number }
  assert.equal(balance.balance, 3)

  // 역할 보유자가 아니면 남의 파티 비용을 쓸 수 없다 (D-18 전까지의 가장 좁은 가정)
  const outsider = members[5] as Actor
  assert.equal((await hire(await contractWith(1), outsider)).statusCode, 403)

  // **확인하지 않은 계약으로는 열리지 않는다.** 파티 단위 확인은 그 계약의
  // 확인이 아니다 — 그것으로 막으면 막는 시늉이 된다 (9차 답변 Q9-3 ⓐ)
  const unconfirmed = (
    (
      await app.inject({
        method: 'POST',
        url: `/parties/${partyId}/contracts`,
        headers: lead().auth,
        payload: {
          document: { ref: 'a_guild://contracts/unconfirmed', hash: 'sha256:77' },
          agentRef: agent.id,
          unitPrice: 1,
          quote: { ref: 'a_guild://quotes/unconfirmed', hash: 'sha256:qu' },
        },
      })
    ).json() as { id: string }
  ).id
  assert.equal((await hire(unconfirmed)).statusCode, 409)
})

test('Q8-4 — 끝난 파티에는 새 비용을 붙이지 않는다', async () => {
  const partyId = await partyWith(2, 'Evaluating')
  const contractId = (
    (
      await app.inject({
        method: 'POST',
        url: `/parties/${partyId}/contracts`,
        headers: lead().auth,
        payload: {
          document: { ref: 'a_guild://contracts/end', hash: 'sha256:aa' },
          unitPrice: 1,
          agentRef: (members[1] as Actor).participantId,
          quote: { ref: 'a_guild://quotes/end', hash: 'sha256:qe' },
        },
      })
    ).json() as { id: string }
  ).id
  await pool.query(
    "insert into credit_lot (id, party_id, amount, expires_at) values (gen_random_uuid(), $1, 10, now() + interval '1 month')",
    [partyId],
  )

  // 끝까지 몬다
  for (const [to, evidence] of [
    ['Settling', undefined],
    ['Completed', { ref: 'bank://tx/1', hash: 'sha256:bb' }],
  ] as const) {
    const response = await app.inject({
      method: 'POST',
      url: `/parties/${partyId}/transitions`,
      headers: lead().auth,
      payload: evidence ? { to, evidence } : { to },
    })
    assert.equal(response.statusCode, 200, `${to} 전이 실패`)
  }

  // 정산이 끝난 뒤에 비용이 생기면 기여도 산식의 입력이 사후에 바뀐다
  const hired = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/employments`,
    headers: lead().auth,
    payload: { contractId },
  })
  assert.equal(hired.statusCode, 409)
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

test('견적을 보고 계약한다 — 고용 계약은 견적서 없이 서지 않는다', async () => {
  const partyId = await partyWith(2, 'Contracting')
  const agent = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: {
        kind: 'agent',
        displayName: '견적 에이전트',
        ansName: `quote-${randomUUID()}.chofam.ans`,
        trustTier: 'domain',
      },
    })
  ).json() as { id: string }

  const register = async (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/parties/${partyId}/contracts`,
      headers: lead().auth,
      payload: {
        document: { ref: `a_guild://contracts/${randomUUID()}`, hash: 'sha256:99' },
        unitPrice: 3,
        ...payload,
      },
    })

  const quote = { ref: 'a_guild://quotes/x', hash: 'sha256:qx' }

  // ① 고용 계약에 견적서가 없으면 서지 않는다
  assert.equal((await register({ agentRef: agent.id })).statusCode, 400)

  // ② 파티 자신의 계약에는 묶을 자리가 없다 — 견적서는 고용의 값에 대한 근거다
  assert.equal((await register({ quote })).statusCode, 400)

  // ③ 견적서를 보고 선 계약은 처음부터 세트다
  const created = await register({ agentRef: agent.id, quote })
  assert.equal(created.statusCode, 201)
  const contractId = (created.json() as { id: string }).id

  const listed = (
    await app.inject({ method: 'GET', url: `/parties/${partyId}/contracts` })
  ).json() as { id: string; quoteRef: string | null; quoteHash: string | null }[]
  const row = listed.find((item) => item.id === contractId)
  assert.equal(row?.quoteRef, quote.ref)
  assert.equal(row?.quoteHash, quote.hash)

  // ④ 묶은 사람과 시각이 남는다 — 칸으로 뒀을 때는 보이지 않던 것이다
  const { rows } = await pool.query<{ bound_by: string; bound_at: Date }>(
    'select bound_by, bound_at from contract_quote where contract_id = $1',
    [contractId],
  )
  assert.equal(rows[0]?.bound_by, lead().participantId)
  assert.ok(rows[0]?.bound_at instanceof Date)

  // ⑤ 확인은 그대로 열린다 — 세트가 계약이 선 순간 이미 정해졌다
  const confirmed = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/confirmations`,
    headers: lead().auth,
    payload: { contractId },
  })
  assert.equal(confirmed.statusCode, 204)
})
