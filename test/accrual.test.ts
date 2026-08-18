/**
 * `S⑨` 적립 — 개인(솔로 파티) 잔고에서 파티 잔고로 옮긴다.
 *
 * **이 연산이 없어서 다인 파티에는 크레딧이 들어갈 길이 없었다.** 발행 통지는
 * 솔로 파티에만 lot을 달고, 그래서 다인 파티는 고용도 세션도 시작하지 못했다 —
 * 종전 시험이 raw insert로 우회하고 있던 자리다.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { buildServer } from '../src/server.js'
import { type Actor, makeActor, operatorAuth, startIssuer, stopIssuer } from './support.js'

const LEDGER_TOKEN = 'accrual-secret'
const app = buildServer()
let issuerUrl = ''
let members: Actor[] = []

const soloPartyOf = async (participantId: string): Promise<string> => {
  const { rows } = await pool.query<{ party_id: string }>(
    "select party_id from party_role where filled_by = $1 and role_key = 'solo'",
    [participantId],
  )
  return rows[0]?.party_id as string
}

/** 발행 통지로 개인 잔고를 채운다 — 적립 이전에 사용자 손에 크레딧이 있다 */
const buy = async (actor: Actor, credits: number): Promise<void> => {
  const { rows } = await pool.query<{ subject: string }>(
    'select subject from identity where participant_id = $1',
    [actor.participantId],
  )
  const response = await app.inject({
    method: 'POST',
    url: '/ledger/purchase',
    headers: { authorization: `Bearer ${LEDGER_TOKEN}` },
    payload: { issuer: issuerUrl, subject: rows[0]?.subject, credits },
  })
  assert.equal(response.statusCode, 201, '발행 통지 실패')
}

const balanceOf = async (partyId: string, actor: Actor): Promise<number> =>
  (
    (
      await app.inject({
        method: 'GET',
        url: `/parties/${partyId}/balance`,
        headers: actor.auth,
      })
    ).json() as { balance: number }
  ).balance

const accrue = async (
  partyId: string,
  amount: number,
  actor: Actor,
): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
  const response = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/accruals`,
    headers: actor.auth,
    payload: { amount },
  })
  return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
}

/** 두 사람이 역할을 채운 파티. 적립 없이는 잔고가 0이다 */
const teamParty = async (): Promise<string> => {
  const partyId = (
    (
      await app.inject({ method: 'POST', url: '/parties', payload: { roles: ['갑', '을'] } })
    ).json() as { partyId: string }
  ).partyId

  const move = async (to: string): Promise<void> => {
    const response = await app.inject({
      method: 'POST',
      url: `/parties/${partyId}/transitions`,
      headers: (members[0] as Actor).auth,
      payload: { to },
    })
    assert.equal(response.statusCode, 200, `${to} 전이 실패`)
  }

  await move('Recruiting')
  for (const [index, role] of ['갑', '을'].entries()) {
    await app.inject({
      method: 'PUT',
      url: `/parties/${partyId}/roles/${role}`,
      headers: (members[0] as Actor).auth,
      payload: { filledBy: (members[index] as Actor).participantId },
    })
  }
  return partyId
}

before(async () => {
  process.env['LEDGER_INGEST_TOKEN'] = LEDGER_TOKEN
  issuerUrl = await startIssuer()
  await migrate()
  await pool.query('truncate participant cascade')
  members = []
  for (let index = 0; index < 3; index += 1) {
    members.push(await makeActor(app, `accrual-${index}`))
  }
})

after(async () => {
  await stopIssuer()
  await app.close()
  await pool.end()
})

test('솔로 → 다인 파티로 옮기고 양쪽 잔고 합이 보존된다', async () => {
  const actor = members[0] as Actor
  const solo = await soloPartyOf(actor.participantId)
  const partyId = await teamParty()
  await buy(actor, 10)

  // 적립 전에는 다인 파티에 크레딧이 들어갈 길이 없다 — 그것이 이 연산의 이유다
  assert.equal(await balanceOf(partyId, actor), 0)
  assert.equal(await balanceOf(solo, actor), 10)

  const moved = await accrue(partyId, 4, actor)
  assert.equal(moved.statusCode, 201)
  assert.equal(moved.body['moved'], 4)

  assert.equal(await balanceOf(solo, actor), 6)
  assert.equal(await balanceOf(partyId, actor), 4)
  assert.equal((await balanceOf(solo, actor)) + (await balanceOf(partyId, actor)), 10, '합이 샜다')
})

test('만료가 임박한 lot을 옮겨도 만료일이 그대로다', async () => {
  const actor = members[1] as Actor
  const solo = await soloPartyOf(actor.participantId)
  const partyId = await teamParty()
  await app.inject({
    method: 'PUT',
    url: `/parties/${partyId}/roles/갑`,
    headers: (members[0] as Actor).auth,
    payload: { filledBy: actor.participantId },
  })

  // 이른 만료 3 + 발행 통지 10(12개월). 5를 옮기면 둘에 걸친다
  const soon = randomUUID()
  await pool.query(
    "insert into credit_lot (id, party_id, amount, expires_at) values ($1, $2, 3, now() + interval '1 month')",
    [soon, solo],
  )
  await buy(actor, 10)

  const moved = await accrue(partyId, 5, actor)
  assert.equal(moved.statusCode, 201)

  const lots = moved.body['lots'] as { originLotId: string; expiresAt: string; amount: number }[]
  assert.equal(lots.length, 2, '만료가 이른 것부터 나뉘어야 한다')

  const { rows } = await pool.query<{ expires_at: Date; origin_lot_id: string; amount: number }>(
    'select expires_at, origin_lot_id, amount from credit_lot where party_id = $1 order by expires_at',
    [partyId],
  )
  const { rows: origin } = await pool.query<{ expires_at: Date }>(
    'select expires_at from credit_lot where id = $1',
    [soon],
  )

  // **옮겼다고 유효기간이 늘면 적립이 만료를 우회하는 통로가 된다**
  assert.equal(rows[0]?.origin_lot_id, soon)
  assert.equal(Number(rows[0]?.amount), 3)
  assert.deepEqual(rows[0]?.expires_at, origin[0]?.expires_at, '만료일이 늘었다')
})

test('역할 보유자가 아니면 남의 파티에 적립하지 못한다', async () => {
  const outsider = members[2] as Actor
  const partyId = await teamParty()
  await buy(outsider, 5)

  const denied = await accrue(partyId, 1, outsider)
  assert.equal(denied.statusCode, 403)

  // 자기 잔고로는 적립하지 않는다 — 옮길 곳이 아니다
  const solo = await soloPartyOf(outsider.participantId)
  assert.equal((await accrue(solo, 1, outsider)).statusCode, 400)

  // 잔고보다 많이 옮기지 못한다
  const mine = await teamParty()
  await app.inject({
    method: 'PUT',
    url: `/parties/${mine}/roles/갑`,
    headers: (members[0] as Actor).auth,
    payload: { filledBy: outsider.participantId },
  })
  assert.equal((await accrue(mine, 999, outsider)).statusCode, 402)
})

test('종단 파티에는 적립하지 않는다', async () => {
  const actor = members[0] as Actor
  const partyId = await teamParty()
  await buy(actor, 3)

  const cancelled = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: actor.auth,
    payload: { to: 'Cancelled' },
  })
  assert.equal(cancelled.statusCode, 200)

  assert.equal((await accrue(partyId, 1, actor)).statusCode, 409)
})

test('적립 뒤 고용이 그 파티 잔고에서 차감한다', async () => {
  const actor = members[0] as Actor
  const solo = await soloPartyOf(actor.participantId)
  const partyId = await teamParty()
  await buy(actor, 12)
  // 앞선 시험이 남긴 잔고가 있으므로 절대값이 아니라 변화량으로 본다
  const soloBefore = await balanceOf(solo, actor)
  await accrue(partyId, 9, actor)
  assert.equal(await balanceOf(solo, actor), soloBefore - 9)

  const agent = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: {
        kind: 'agent',
        displayName: 'accrual-agent',
        ansName: `accrual-${randomUUID()}.chofam.ans`,
        trustTier: 'domain',
      },
    })
  ).json() as { id: string }

  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: actor.auth,
    payload: { to: 'Contracting' },
  })
  const contractId = (
    (
      await app.inject({
        method: 'POST',
        url: `/parties/${partyId}/contracts`,
        headers: actor.auth,
        payload: {
          document: { ref: 'a_guild://contracts/accrual', hash: 'sha256:ab' },
          unitPrice: 6,
          agentRef: agent.id,
        },
      })
    ).json() as { id: string }
  ).id

  // 계약을 하고 견적서를 묶는다 — 묶기 전에는 확인이 막힌다
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/contracts/${contractId}/quote`,
    headers: actor.auth,
    payload: { quote: { ref: 'a_guild://quotes/accrual', hash: 'sha256:qa' } },
  })

  for (const index of [0, 1]) {
    await app.inject({
      method: 'POST',
      url: `/parties/${partyId}/confirmations`,
      headers: (members[index] as Actor).auth,
      payload: { contractId },
    })
  }

  const hired = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/employments`,
    headers: actor.auth,
    payload: { contractId },
  })
  assert.equal(hired.statusCode, 201)
  assert.equal((hired.json() as { charged: number }).charged, 6)

  // **적립분에서 나갔다** — 개인 잔고는 고용에 손대지 않는다
  assert.equal(await balanceOf(partyId, actor), 3)
  assert.equal(await balanceOf(solo, actor), soloBefore - 9, '고용이 개인 잔고를 깎았다')
})
