/**
 * ①-3 원장 수신 4경로 (IR-2 §2).
 *
 * **왕복 검증은 `B5`(Dex 서비스 계정 축) 뒤다.** 여기서 닫는 것은 받는 쪽의
 * 계산과 계약이다 — 무엇을 받고 무엇을 받지 않는지, lot이 어떻게 갈리고
 * 어떻게 되돌아오는지.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { SESSION_COST } from '../src/ledger.js'
import { migrate } from '../src/migrate.js'
import { buildServer } from '../src/server.js'
import { type Actor, ensurePepper, makeActor, operatorAuth, startIssuer, stopIssuer } from './support.js'

const TOKEN = 'ledger-secret'
const service = { authorization: `Bearer ${TOKEN}` }

const app = buildServer()
let alice: Actor
let aliceSubject: string
let issuerUrl: string

/** makeActor가 만든 subject를 되읽는다 — 원장의 접합 키가 그것이다 */
const subjectOf = async (participantId: string): Promise<string> => {
  const { rows } = await pool.query<{ subject: string }>(
    'select subject from identity where participant_id = $1',
    [participantId],
  )
  return rows[0]?.subject as string
}

const soloPartyOf = async (participantId: string): Promise<string> => {
  const { rows } = await pool.query<{ party_id: string }>(
    "select party_id from party_role where filled_by = $1 and role_key = 'solo'",
    [participantId],
  )
  return rows[0]?.party_id as string
}

const post = async (
  url: string,
  payload: Record<string, unknown>,
  headers: Record<string, string> = service,
): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
  const response = await app.inject({ method: 'POST', url, headers, payload })
  return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
}

before(async () => {
  await ensurePepper()
  process.env['LEDGER_INGEST_TOKEN'] = TOKEN
  issuerUrl = await startIssuer()
  await migrate()
  await pool.query('truncate participant cascade')
  alice = await makeActor(app, 'ledger-alice')
  aliceSubject = await subjectOf(alice.participantId)
})

after(async () => {
  await stopIssuer()
  await app.close()
  await pool.end()
})

test('발행 통지는 수량만 받고 12개월 만료를 붙인다 (S-4)', async () => {
  const granted = await post('/ledger/purchase', {
    issuer: issuerUrl,
    subject: aliceSubject,
    credits: 10,
  })
  assert.equal(granted.statusCode, 201)
  assert.equal(granted.body['partyId'], await soloPartyOf(alice.participantId))

  // 적립자를 남긴다 — 적립 시점에만 알 수 있고 사후에 복원되지 않는다.
  // afo 입력 계약(`CreditLot.participantPid`)이 요구하는 값이다 (9차 답변 Q9-1)
  const { rows: lot } = await pool.query<{ accrued_by: string }>(
    'select accrued_by from credit_lot where id = $1',
    [granted.body['lotId']],
  )
  assert.equal(lot[0]?.accrued_by, alice.participantId)

  // 만료는 society가 붙인다 — chofam은 수량만 준다
  const expires = new Date(granted.body['expiresAt'] as string)
  const months = (expires.getTime() - Date.now()) / (1000 * 60 * 60 * 24 * 30)
  assert.ok(months > 11 && months < 13, `12개월이 아니다: ${months}`)

  // 금액(원화)을 받는 자리가 없다 — 결제는 chofam의 일이다
  const withAmount = await post('/ledger/purchase', {
    issuer: issuerUrl,
    subject: aliceSubject,
    credits: 1,
    amountKrw: 10_000,
  })
  assert.equal(withAmount.statusCode, 201)
  const { rows } = await pool.query('select * from credit_lot limit 1')
  assert.ok(!Object.keys(rows[0] as object).some((key) => /krw|amount_krw|price/.test(key)))
})

test('같은 멱등 키의 재전송은 lot을 하나 더 만들지 않는다 (S⑫)', async () => {
  const key = `order-${randomUUID()}`
  const first = await post('/ledger/purchase', {
    issuer: issuerUrl,
    subject: aliceSubject,
    credits: 7,
    idempotencyKey: key,
  })
  const second = await post('/ledger/purchase', {
    issuer: issuerUrl,
    subject: aliceSubject,
    credits: 7,
    idempotencyKey: key,
  })

  assert.equal(first.statusCode, 201)
  assert.equal(second.statusCode, 201)

  // ① 행이 하나이고 두 응답의 lotId가 같다
  const { rows } = await pool.query<{ count: string }>(
    'select count(*) from credit_lot where idempotency_key = $1',
    [key],
  )
  assert.equal(rows[0]?.count, '1')
  assert.equal(second.body['lotId'], first.body['lotId'])

  // ② 만료도 같다 — 저장된 값을 돌려주지 않고 `now() + interval`을 다시
  //    계산하면 행은 하나인데 두 응답이 서로 다른 만료를 말한다
  assert.equal(second.body['expiresAt'], first.body['expiresAt'])

  // 재전송이었다는 것이 응답에 보인다 (`consume`과 대칭)
  assert.equal(first.body['replayed'], false)
  assert.equal(second.body['replayed'], true)
})

test('멱등 키를 보내지 않으면 종전대로 lot이 둘 선다 (S⑫ 회귀)', async () => {
  const before = await pool.query<{ count: string }>('select count(*) from credit_lot')
  await post('/ledger/purchase', { issuer: issuerUrl, subject: aliceSubject, credits: 3 })
  await post('/ledger/purchase', { issuer: issuerUrl, subject: aliceSubject, credits: 3 })
  const after_ = await pool.query<{ count: string }>('select count(*) from credit_lot')

  // 키를 보내는 쪽만 보호받는다 — 필수로 만들면 지금 도는 호출자가 깨진다
  assert.equal(Number(after_.rows[0]?.count) - Number(before.rows[0]?.count), 2)
})

test('차감은 가격표로 금액을 정한다 — 부르는 쪽은 금액을 주지 않는다 (S-1)', async () => {
  const actor = await makeActor(app, 'ledger-bob')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 10 })

  const charged = await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'quick',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  })
  assert.equal(charged.statusCode, 200)
  assert.equal(charged.body['charged'], SESSION_COST['quick'])
  assert.equal(charged.body['balance'], 10 - (SESSION_COST['quick'] as number))
  assert.equal(charged.body['partyId'], partyId)

  // 가격표에 없는 mode에 값을 지어내지 않는다
  const unknown = await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'telepathy',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  })
  assert.equal(unknown.statusCode, 400)
})

test('같은 멱등 키는 두 번 차감하지 않는다 — 키는 하나다 (S-1)', async () => {
  const actor = await makeActor(app, 'ledger-carol')
  const subject = await subjectOf(actor.participantId)
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 10 })

  const body = {
    issuer: issuerUrl,
    subject,
    mode: 'deep',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  }
  const first = await post('/ledger/consume', body)
  const again = await post('/ledger/consume', body)

  assert.equal(first.body['replayed'], false)
  assert.equal(again.body['replayed'], true)
  assert.equal(again.body['charged'], first.body['charged'])
  assert.equal(again.body['balance'], first.body['balance'], '두 번째가 또 깎였다')
})

test('모자라면 402이고 원장에 아무것도 남지 않는다 (S-1)', async () => {
  const actor = await makeActor(app, 'ledger-dave')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 1 })

  const denied = await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'deep', // 5 > 1
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  })
  assert.equal(denied.statusCode, 402)

  const { rows } = await pool.query('select 1 from credit_entry where party_id = $1', [partyId])
  assert.equal(rows.length, 0, '거부됐는데 원장에 행이 남았다')
})

test('만료가 이른 lot부터 쓰고 여러 lot에 걸쳐 갈린다 (S-1)', async () => {
  const actor = await makeActor(app, 'ledger-erin')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)

  // 이른 만료 3 + 늦은 만료 10. deep(5)은 둘에 걸친다
  const soon = randomUUID()
  await pool.query(
    "insert into credit_lot (id, party_id, amount, expires_at) values ($1, $2, 3, now() + interval '1 month')",
    [soon, partyId],
  )
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 10 })

  await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'deep',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  })

  const { rows } = await pool.query<{ lot_id: string; amount: number }>(
    "select lot_id, amount from credit_entry where party_id = $1 and kind = 'consume'",
    [partyId],
  )
  // 이른 것을 먼저 비운다 — 늦은 것부터 쓰면 이른 것이 만료로 사라진다
  assert.equal(rows.find((row) => row.lot_id === soon)?.amount, 3)
  assert.equal(
    rows.reduce((sum, row) => sum + Number(row.amount), 0),
    SESSION_COST['deep'],
  )
})

test('만료된 lot은 잔고에 들어가지 않는다 (S-1)', async () => {
  const actor = await makeActor(app, 'ledger-frank')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)
  await pool.query(
    "insert into credit_lot (id, party_id, amount, expires_at) values ($1, $2, 99, now() - interval '1 day')",
    [randomUUID(), partyId],
  )

  const denied = await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'quick',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  })
  assert.equal(denied.statusCode, 402, '만료된 lot으로 차감이 통과했다')
})

test('환원은 금액을 받지 않고 빠져나간 lot 그대로 되돌린다 (S-2)', async () => {
  const actor = await makeActor(app, 'ledger-grace')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)

  const soon = randomUUID()
  await pool.query(
    "insert into credit_lot (id, party_id, amount, expires_at) values ($1, $2, 3, now() + interval '1 month')",
    [soon, partyId],
  )
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 10 })

  const sessionId = randomUUID()
  await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'deep',
    sessionId,
    idempotencyKey: randomUUID(),
  })

  const restored = await post('/ledger/refund', { sessionId, reason: 'safety_halt' })
  assert.equal(restored.statusCode, 200)
  assert.equal(restored.body['restored'], SESSION_COST['deep'])

  // 이른 만료 lot으로 3이 그대로 돌아갔다 — 금액만 받으면 여기가 어긋나 사용자가
  // 만료를 조용히 벌거나 잃는다
  const { rows } = await pool.query<{ amount: number }>(
    "select amount from credit_entry where kind = 'refund' and lot_id = $1",
    [soon],
  )
  assert.equal(Number(rows[0]?.amount), 3)

  const balance = await app.inject({
    method: 'GET',
    url: `/parties/${partyId}/balance`,
    headers: actor.auth,
  })
  assert.equal((balance.json() as { balance: number }).balance, 13)
  assert.equal((balance.json() as { expired: number }).expired, 0)

  // 두 번 청해도 두 번 돌아가지 않는다
  const twice = await post('/ledger/refund', { sessionId, reason: 'safety_halt' })
  assert.equal(twice.body['restored'], 0)
  assert.equal(twice.body['replayed'], true)
})

test('환원 사유는 둘뿐이다 (S-2)', async () => {
  const bad = await post('/ledger/refund', { sessionId: randomUUID(), reason: '그냥' })
  assert.equal(bad.statusCode, 400)
  const missing = await post('/ledger/refund', {
    sessionId: randomUUID(),
    reason: 'safety_halt',
  })
  assert.equal(missing.statusCode, 404, '차감이 없는 세션을 환원했다')
})

test('파기 통지는 원장을 가명으로 남기고 신원을 끊은 뒤 200을 준다 (S-3)', async () => {
  const actor = await makeActor(app, 'ledger-heidi')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 4 })
  await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'quick',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  })

  const erased = await post('/ledger/erasure', { issuer: issuerUrl, subject })
  assert.equal(erased.statusCode, 200, 'ethos는 200을 받기 전에는 users를 지우지 못한다')
  assert.equal(erased.body['held'], 2, 'lot 1 + consume 1이 보존되지 않았다')

  // 금전 기록은 법정 보존 대상이라 남는다 — 다만 가명으로만
  const { rows: held } = await pool.query<{ party_pid: string }>(
    'select party_pid from credit_legal_hold where party_pid = $1',
    [erased.body['partyPid']],
  )
  assert.equal(held.length, 2)
  assert.ok(!JSON.stringify(held).includes(partyId), '보존분에 원본 파티 id가 남았다')

  // 되돌아갈 길이 끊긴다 — 매핑이 사라지고 표시 이름도 남지 않는다
  const { rows: identity } = await pool.query('select 1 from identity where subject = $1', [subject])
  assert.equal(identity.length, 0)
  const { rows: person } = await pool.query<{ display_name: string }>(
    'select display_name from participant where id = $1',
    [actor.participantId],
  )
  assert.ok(!person[0]?.display_name.includes('heidi'))

  // 같은 신원으로 다시 부르면 풀 수 없다
  const again = await post('/ledger/erasure', { issuer: issuerUrl, subject })
  assert.equal(again.statusCode, 404)
})

test('mode 어휘는 셋이다 — family가 빠지면 가장 비싼 경로가 막힌다 (Q8-1)', async () => {
  assert.deepEqual(Object.keys(SESSION_COST).sort(), ['deep', 'family', 'quick'])
  assert.equal(SESSION_COST['family'], 20)

  const actor = await makeActor(app, 'ledger-judy')
  const subject = await subjectOf(actor.participantId)
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 25 })

  const charged = await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'family',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  })
  assert.equal(charged.statusCode, 200, 'family 경로가 막혀 있다')
  assert.equal(charged.body['charged'], 20)
})

test('만료된 lot으로 되돌아간 몫을 따로 답한다 (Q8-2)', async () => {
  const actor = await makeActor(app, 'ledger-kim')
  const partyId = await soloPartyOf(actor.participantId)

  // **살아 있을 때 차감했고 그 사이 lot이 만료됐다**는 상태를 세운다. 원장은
  // append-only라 만료일을 나중에 밀 수 없으므로 결과 상태를 직접 적는다
  const lot = randomUUID()
  const sessionId = randomUUID()
  await pool.query(
    "insert into credit_lot (id, party_id, amount, expires_at) values ($1, $2, 5, now() - interval '1 day')",
    [lot, partyId],
  )
  await pool.query(
    `insert into credit_entry (id, party_id, lot_id, kind, amount, session_id)
     values (gen_random_uuid(), $1, $2, 'consume', 3, $3)`,
    [partyId, lot, sessionId],
  )

  const restored = await post('/ledger/refund', { sessionId, reason: 'safety_halt' })
  assert.equal(restored.body['restored'], 3)
  // 결과 자체는 옳다 — 차감이 없었어도 그 크레딧은 같은 날 만료됐다.
  // 다만 "돌려받았다"고만 답하면 사실과 다르므로 쓸 수 없는 몫을 구분한다
  assert.equal(restored.body['unusable'], 3)
})

test('만료된 몫이 얼마인지 답할 수 있다 — 쓸어 담는 배치 없이', async () => {
  const actor = await makeActor(app, 'ledger-ivan')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)

  const dead = randomUUID()
  await pool.query(
    "insert into credit_lot (id, party_id, amount, expires_at) values ($1, $2, 6, now() - interval '1 day')",
    [dead, partyId],
  )
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 4 })
  await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'quick',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  })

  const view = (
    await app.inject({
      method: 'GET',
      url: `/parties/${partyId}/balance`,
      headers: actor.auth,
    })
  ).json() as { balance: number; expired: number; lots: { lotId: string; expired: boolean }[] }

  // 만료된 lot은 잔고에 안 들어가되 사라지지도 않는다 — 얼마가 만료됐는지 답한다
  assert.equal(view.balance, 4 - (SESSION_COST['quick'] as number))
  assert.equal(view.expired, 6)
  assert.equal(view.lots.find((lot) => lot.lotId === dead)?.expired, true)
})

test('잔고 조회도 (issuer, subject)로 통한다 — 부르는 쪽이 파티를 모른다 (X-4)', async () => {
  const actor = await makeActor(app, 'ledger-liam')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 8 })

  const view = (
    await app.inject({
      method: 'GET',
      url: `/ledger/balance?issuer=${encodeURIComponent(issuerUrl)}&subject=${subject}`,
      headers: service,
    })
  ).json() as { partyId: string; balance: number }

  // 조회만 party_id를 받게 하면 파티를 아는 곳이 둘이 된다 — ①-3이 없앤 형태다
  assert.equal(view.partyId, partyId)
  assert.equal(view.balance, 8)

  // 서비스 자격이 없으면 열리지 않는다
  assert.equal(
    (
      await app.inject({
        method: 'GET',
        url: `/ledger/balance?issuer=${encodeURIComponent(issuerUrl)}&subject=${subject}`,
      })
    ).statusCode,
    401,
  )
})

test('원장은 추가 전용이다 — 잔고를 고쳐 쓰는 경로가 없다', async () => {
  for (const table of ['credit_lot', 'credit_entry', 'credit_legal_hold']) {
    await assert.rejects(
      () => pool.query(`update ${table} set amount = amount + 1`),
      /append-only/,
      `${table}이 수정된다`,
    )
    await assert.rejects(() => pool.query(`delete from ${table}`), /append-only/)
  }
})

test('원장 표면은 서비스 자격이 없으면 열리지 않는다', async () => {
  const body = { issuer: issuerUrl, subject: aliceSubject, credits: 1 }
  assert.equal((await post('/ledger/purchase', body, { authorization: 'Bearer 아무거나' })).statusCode, 403)
  assert.equal(
    (await app.inject({ method: 'POST', url: '/ledger/purchase', payload: body })).statusCode,
    401,
  )

  // 사용자 토큰으로도 열리지 않는다 — 부르는 쪽에 사용자가 없다
  assert.equal((await post('/ledger/purchase', body, alice.auth)).statusCode, 403)

  // 비밀이 설정되지 않은 배포에는 표면이 서 있지 않는다
  process.env['LEDGER_INGEST_TOKEN'] = ''
  assert.equal((await post('/ledger/purchase', body)).statusCode, 503)
  process.env['LEDGER_INGEST_TOKEN'] = TOKEN
})

test('솔로 파티가 없는 신원은 차감할 자리가 없다', async () => {
  // 에이전트는 역할을 채우지 않고 잔고도 갖지 않는다 (G-7)
  const created = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: {
        kind: 'agent',
        displayName: 'ledger.chofam.ans',
        ansName: 'ledger.chofam.ans',
        trustTier: 'domain',
      },
    })
  ).json() as { id: string }

  const subject = `agent-${created.id}`
  await app.inject({
    method: 'POST',
    url: '/identities',
    headers: operatorAuth(),
    payload: { issuer: issuerUrl, subject, participantId: created.id },
  })

  const denied = await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 1 })
  assert.equal(denied.statusCode, 409)
})

test('같은 멱등 키로 다른 대상·다른 수량이 오면 조용히 돌려주지 않는다 (S⑫ 보강)', async () => {
  // 유니크 인덱스가 idempotency_key 하나에만 걸려 있어 **발급자를 가르지 않는다.**
  // 키가 겹쳤을 때 그대로 돌려주면 "당신 크레딧이 저 파티에 들어갔다"고 조용히
  // 답한다 — 돈이 느는 쪽이라 조용한 오배정보다 시끄러운 오류가 낫다
  const key = `order-${randomUUID()}`
  const other = await makeActor(app, 'ledger-carol')
  const otherSubject = await subjectOf(other.participantId)

  const first = await post('/ledger/purchase', {
    issuer: issuerUrl,
    subject: aliceSubject,
    credits: 7,
    idempotencyKey: key,
  })
  assert.equal(first.statusCode, 201)

  // ① 같은 키, 다른 사람 — 남의 lot을 자기 것으로 받지 않는다
  const crossed = await post('/ledger/purchase', {
    issuer: issuerUrl,
    subject: otherSubject,
    credits: 7,
    idempotencyKey: key,
  })
  assert.equal(crossed.statusCode, 409)

  // ② 같은 키, 다른 수량 — 재전송이 아니라 키 재사용이다
  const changed = await post('/ledger/purchase', {
    issuer: issuerUrl,
    subject: aliceSubject,
    credits: 8,
    idempotencyKey: key,
  })
  assert.equal(changed.statusCode, 409)

  // ③ 막은 뒤에도 원래 재전송은 그대로 통한다
  const replayed = await post('/ledger/purchase', {
    issuer: issuerUrl,
    subject: aliceSubject,
    credits: 7,
    idempotencyKey: key,
  })
  assert.equal(replayed.statusCode, 201)
  assert.equal(replayed.body['replayed'], true)
  assert.equal(replayed.body['lotId'], first.body['lotId'])

  // 어느 경우에도 행은 하나다
  const { rows } = await pool.query<{ count: string }>(
    'select count(*) from credit_lot where idempotency_key = $1',
    [key],
  )
  assert.equal(rows[0]?.count, '1')
})

test('차감이 어느 모드였는지 원장에 남는다 — 가격 계산을 사후에 볼 수 있다', async () => {
  // 가격이 "호출 원가 · 운영 비용 배분 · 이윤"으로 계산되면 그 계산이 맞았는지는
  // 모드별 호출 수를 세어야 본다. 금액에서 되짚는 것은 값이 바뀌는 날 끊긴다 —
  // 같은 금액이 시기마다 다른 모드가 되고, 원장은 추가 전용이라 지난 행에
  // 모드를 뒤늦게 붙일 수 없다
  const actor = await makeActor(app, 'ledger-dave')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 30 })

  for (const mode of ['quick', 'deep']) {
    const charged = await post('/ledger/consume', {
      issuer: issuerUrl,
      subject,
      mode,
      sessionId: randomUUID(),
      idempotencyKey: randomUUID(),
    })
    assert.equal(charged.statusCode, 200)
  }

  const { rows } = await pool.query<{ reason: string; total: string }>(
    `select reason, sum(amount) as total from credit_entry
      where party_id = $1 and kind = 'consume' group by reason order by reason`,
    [partyId],
  )
  assert.deepEqual(
    rows.map((row) => [row.reason, Number(row.total)]),
    [
      ['session:deep', SESSION_COST['deep']],
      ['session:quick', SESSION_COST['quick']],
    ],
  )
})

test('사용자 잔고는 표시 문자열을 계약값과 나란히 낸다. 운영 잔고는 아니다 (S⑥ ②)', async () => {
  const actor = await makeActor(app, 'ledger-erin')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 10000 })
  await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'quick',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
  })

  // 사용자 대면 — 계약값(정수 팸)은 그대로 있고 표현이 나란히 붙는다 (V-2)
  const user = await app.inject({
    method: 'GET',
    url: `/parties/${partyId}/balance`,
    headers: actor.auth,
  })
  const body = user.json() as Record<string, unknown>
  const remaining = 10000 - (SESSION_COST['quick'] as number)
  assert.equal(body['balance'], remaining)
  // 1팸 = 0.001초팸이라 소수 셋째 자리가 정확히 팸의 자릿수다 — 반올림이 없다
  assert.equal(body['balanceDisplay'], '9.999 초팸')
  assert.equal(body['expiredDisplay'], '0.000 초팸')

  // 운영 경로는 손대지 않는다 — 같은 creditsOf를 부르지만 표현이 붙지 않는다.
  // 도메인 타입에 넣었으면 여기 섞였을 것이다
  const ops = await app.inject({
    method: 'GET',
    url: `/ledger/balance?issuer=${encodeURIComponent(issuerUrl)}&subject=${encodeURIComponent(subject)}`,
    headers: service,
  })
  const opsBody = ops.json() as Record<string, unknown>
  assert.equal(opsBody['balance'], remaining)
  assert.equal(opsBody['balanceDisplay'], undefined, '운영 응답에 사용자 언어가 섞였다')
  assert.equal(opsBody['expiredDisplay'], undefined, '운영 응답에 사용자 언어가 섞였다')
})

test('등재된 (에이전트, mode) 가격이 이긴다 — 없는 쌍은 지어내지 않고 거절한다 (IR-9)', async () => {
  const actor = await makeActor(app, 'ledger-frank')
  const subject = await subjectOf(actor.participantId)
  const partyId = await soloPartyOf(actor.participantId)
  await post('/ledger/purchase', { issuer: issuerUrl, subject, credits: 500 })

  // IR-12 — 등재(registerPrice)는 participant.id(UUID)로, 소비(consume)는 등재된
  // ANS 이름으로 부른다. 부르는 쪽(ethos agentRef())이 실제로 아는 것은 UUID가
  // 아니라 자기 ANS 이름이다 — 그 값으로 부른 시험이 없던 것이 이 결함을 놓친 이유다.
  const agentOf = async (name: string): Promise<{ id: string; ansName: string }> => {
    const ansName = `${name}-${randomUUID()}.chofam.ans`
    const { id } = (
      await app.inject({
        method: 'POST',
        url: '/participants',
        headers: operatorAuth(),
        payload: { kind: 'agent', displayName: name, ansName, trustTier: 'domain' },
      })
    ).json() as { id: string }
    return { id, ansName }
  }

  const cheap = await agentOf('cheap')
  const dear = await agentOf('dear')

  // 등재는 그대로 UUID다 — 운영자가 Directory 목록에서 아는 값이다
  const priceOf = async (agentId: string, unitPrice: number) =>
    app.inject({
      method: 'PUT',
      url: `/agents/${agentId}/prices/quick`,
      headers: operatorAuth(),
      payload: { unitPrice },
    })
  assert.equal((await priceOf(cheap.id, 2)).statusCode, 204)
  assert.equal((await priceOf(dear.id, 40)).statusCode, 204)

  // 소비는 ANS 이름이다 — ethos가 실제로 보내는 값과 같은 모양으로 부른다
  const consumeWith = async (agentRef?: string) =>
    post('/ledger/consume', {
      issuer: issuerUrl,
      subject,
      mode: 'quick',
      sessionId: randomUUID(),
      idempotencyKey: randomUUID(),
      ...(agentRef === undefined ? {} : { agentRef }),
    })

  // 같은 (issuer, subject, mode)인데 에이전트가 다르면 다른 값이 찍힌다
  assert.equal((await consumeWith(cheap.ansName)).body['charged'], 2)
  assert.equal((await consumeWith(dear.ansName)).body['charged'], 40)

  // UUID로 부르면 등재된 가격을 못 찾는다 — agent_price는 이제 ans_name으로 조회한다
  const byId = await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'quick',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
    agentRef: cheap.id,
  })
  assert.equal(byId.statusCode, 409)

  // 등재되지 않은 쌍은 거절한다 — 지어낸 값으로 찍은 차감은 되돌릴 근거가 없다
  const noPrice = await post('/ledger/consume', {
    issuer: issuerUrl,
    subject,
    mode: 'deep',
    sessionId: randomUUID(),
    idempotencyKey: randomUUID(),
    agentRef: cheap.ansName,
  })
  assert.equal(noPrice.statusCode, 409)

  // 에이전트를 안 주면 종전 표로 떨어진다 (IR-9 ③ — 부르는 쪽이 아직 안 넘긴다)
  assert.equal((await consumeWith()).body['charged'], SESSION_COST['quick'])

  // 사람에게 붙은 가격 행은 쓰이지 않는다 — 등재 자체가 막힌다
  const person = await app.inject({
    method: 'PUT',
    url: `/agents/${actor.participantId}/prices/quick`,
    headers: operatorAuth(),
    payload: { unitPrice: 1 },
  })
  assert.equal(person.statusCode, 400)
})
