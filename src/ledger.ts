import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool, transaction } from './db.js'
import { DomainError } from './errors.js'
import { SOLO_ROLE_KEY, assertSpendable } from './party.js'
import { pid } from './pseudonym.js'

/**
 * `①-3` 크레딧 원장 — **society가 받는 쪽이다** (IR-2 §2).
 *
 * ethos가 호출자이고 chofam이 발행 통지를 보낸다. 네 경로가 전부 여기 닿는다.
 *
 * **하지 않는 것:** 금액(원화)을 보지 않는다. chofam이 수량만 주고 만료는
 * society가 붙인다 — 돈을 보는 곳과 크레딧을 세는 곳을 겹치지 않는다.
 */

/**
 * 가격표. **society가 가진다** — 부르는 쪽이 값을 정하면 원장이 자기가 모르는
 * 금액을 찍는다(IR-2 계약).
 *
 * ethos `credit.service.ts`의 `SESSION_COST`를 그대로 옮긴 값이다
 * ([8차 답변 Q8-1](../docs/work-order-answer-8.md)). **틀렸던 것은 값이 아니라
 * 어휘였다** — `family`가 빠져 있어 가장 비싼 모드가 통째로 막혀 있었다.
 *
 * **가격표가 이리로 오면 ethos의 상수는 지운다**(`R8` ①) — 두 곳이 같은 사실을
 * 말하면 반드시 어긋난다. 어휘가 늘면 아래 `costOf`가 `400`으로 잡는다(`R8` ②).
 *
 * ---
 * **자리가 옮겨졌다.** 주관자가 *"가격은 에이전트에 등재"*로 정했고 `IR-9`가
 * `R-4` 권장 넷을 그대로 수용했다 — **가격은 `agent_price(에이전트, mode)`에
 * 있다.** `R8` ①의 전제(가격표가 society로 온다)는 뒤집혔다.
 *
 * **이 표는 그대로 둔다 (`IR-9` ③이 지시다).** `consume`에 `agentRef`가 오면
 * 등재 가격이 이기고, **안 오면 여기로 떨어진다** — 부르는 쪽(ethos)이 아직
 * 넘기지 않으므로 **지우면 차감이 멈춘다.**
 *
 * **지우는 시점은 ethos가 `agentRef`를 넘기기 시작한 뒤다.** 그때 `R8` ①의
 * 나머지(ethos 상수 제거)도 함께 닫힌다.
 */
export const SESSION_COST: Record<string, number> = { quick: 1, deep: 5, family: 20 }

/** 발행 크레딧의 수명. chofam은 수량만 주므로 만료는 여기서 붙는다 */
export const LOT_LIFETIME_MONTHS = 12

const costOf = (mode: string): number => {
  const cost = SESSION_COST[mode]
  // 모르는 mode에 값을 지어내지 않는다 — 지어낸 값으로 찍은 차감은 되돌릴 근거가 없다
  if (cost === undefined) throw new DomainError(`가격표에 없는 mode다: ${mode}`, 400)
  return cost
}

/**
 * `(issuer, subject)` → 부담 파티.
 *
 * **접합 키가 `(issuer, subject)`인 이유:** 파티를 아는 곳이 둘이 되면
 * `①-3`이 없애려던 것이 축에서 다시 생긴다. 부르는 쪽은 `party_id`를 주지
 * 않고, 파티로 푸는 것이 society 몫이다(IR-2 계약).
 */
const bearingPartyOf = async (
  client: PoolClient,
  issuer: string,
  subject: string,
): Promise<{ participantId: string; partyId: string }> => {
  const { rows } = await client.query<{ participant_id: string; party_id: string | null }>(
    `select i.participant_id, r.party_id
       from identity i
       left join party_role r on r.filled_by = i.participant_id::text and r.role_key = $3
      where i.issuer = $1 and i.subject = $2`,
    [issuer, subject, SOLO_ROLE_KEY],
  )
  const row = rows[0]
  if (!row) throw new DomainError('연결된 신원이 없다', 404)
  // G-7 이후로는 사람에게 반드시 있다. 없으면 등록 경로가 깨진 것이라 숨기지 않는다
  if (!row.party_id) throw new DomainError('그 참여자의 솔로 파티가 없다', 409)
  return { participantId: row.participant_id, partyId: row.party_id }
}

type LotBalance = { id: string; remaining: number; expiresAt: Date }

/**
 * lot에서 빠져나간 몫. **`refund`만 되돌아오고 나머지는 나간다.**
 *
 * `accrue`(다른 파티로 옮김)를 `consume`으로 적지 않는 이유는 소비 지표가
 * 이동을 소비로 세게 되기 때문이다 — 방향이 셋이면 `kind`도 셋이다.
 */
const OUTFLOW = "case when e.kind = 'refund' then -e.amount else e.amount end"

/**
 * 살아 있는 lot을 **만료가 이른 순으로** 준다.
 *
 * 늦게 만료되는 것부터 쓰면 이른 것이 만료로 사라진다 — 사용자가 조용히
 * 잃는다. 잔량은 저장하지 않고 원장에서 계산한다(추가 전용).
 */
const liveLots = async (client: PoolClient, partyId: string): Promise<LotBalance[]> => {
  const { rows } = await client.query<{ id: string; remaining: string; expires_at: Date }>(
    `select l.id, l.expires_at, l.amount - coalesce(sum(${OUTFLOW}), 0) as remaining
       from credit_lot l
       left join credit_entry e on e.lot_id = l.id
      where l.party_id = $1 and l.expires_at > now()
      group by l.id, l.amount, l.expires_at
     having l.amount - coalesce(sum(${OUTFLOW}), 0) > 0
      order by l.expires_at, l.id`,
    [partyId],
  )
  return rows.map((row) => ({
    id: row.id,
    remaining: Number(row.remaining),
    expiresAt: row.expires_at,
  }))
}

export const balanceOf = async (partyId: string): Promise<number> =>
  transaction(async (client) => {
    const lots = await liveLots(client, partyId)
    return lots.reduce((sum, lot) => sum + lot.remaining, 0)
  })

export type LotView = {
  lotId: string
  remaining: number
  expiresAt: Date
  expired: boolean
  /** 누가 적립한 몫인가 (`017` 이전 lot에는 없다) */
  accruedBy: string | null
}
export type CreditView = { partyId: string; balance: number; expired: number; lots: LotView[] }

/**
 * `(issuer, subject)`로 잔고를 본다 — **부르는 쪽이 파티를 모른다.**
 *
 * `X-4`의 크레딧 API 셋째 항목이다. 차감·환원과 같은 접합 키를 쓴다 —
 * 조회만 `party_id`를 받게 하면 **파티를 아는 곳이 둘이 되어** `①-3`이
 * 없애려던 것이 축에서 다시 생긴다.
 */
export const creditsFor = async (issuer: string, subject: string): Promise<CreditView> => {
  const partyId = await transaction(async (client) => {
    const resolved = await bearingPartyOf(client, issuer, subject)
    return resolved.partyId
  })
  return creditsOf(partyId)
}

/**
 * 잔고와 **만료된 몫**을 함께 준다 — *"언제 얼마가 만료됐는가"*에 답하는 자리다.
 *
 * **만료를 쓸어 담는 배치를 두지 않는다.** 만료된 lot에서는 차감이 일어날 수
 * 없으므로(`liveLots`가 거른다) **만료 시점의 잔량이 곧 지금의 잔량이다.**
 * 파생되는 값을 원장에 또 적으면 정본이 둘이 되어 반드시 어긋난다.
 *
 * 여기 걸리는 미결 하나: **만료된 lot으로 환원이 들어오면 그 크레딧은 되살아나지
 * 않는다.** 계약이 *"빠져나간 lot 그대로"*이므로 그렇게 되는데, 사용자 쪽에서는
 * 조용히 잃는 것이다 — 8차 질의서 `Q8-2`.
 */
export const creditsOf = async (partyId: string): Promise<CreditView> =>
  transaction(async (client) => {
    const { rows } = await client.query<{
      id: string
      remaining: string
      expires_at: Date
      expired: boolean
      accrued_by: string | null
    }>(
      `select l.id, l.expires_at, l.accrued_by, l.expires_at <= now() as expired,
              l.amount - coalesce(sum(${OUTFLOW}), 0) as remaining
         from credit_lot l
         left join credit_entry e on e.lot_id = l.id
        where l.party_id = $1
        group by l.id, l.amount, l.expires_at, l.accrued_by
        order by l.expires_at, l.id`,
      [partyId],
    )

    const lots = rows.map((row) => ({
      lotId: row.id,
      remaining: Number(row.remaining),
      expiresAt: row.expires_at,
      expired: row.expired,
      accruedBy: row.accrued_by,
    }))
    const sum = (only: boolean): number =>
      lots.filter((lot) => lot.expired === only).reduce((total, lot) => total + lot.remaining, 0)

    return { partyId, balance: sum(false), expired: sum(true), lots }
  })

export type ConsumeInput = {
  issuer: string
  subject: string
  mode: string
  sessionId: string
  idempotencyKey: string
  /**
   * **어느 에이전트로 불렸는가**(`IR-9` ②). 주면 그 에이전트의 등재 가격을 쓰고,
   * 없으면 종전 `SESSION_COST`로 떨어진다 — **`IR-9` ③이 그 표를 지우지 말라고
   * 정했다.** 부르는 쪽(ethos)이 아직 넘기지 않으므로 지우면 차감이 멈춘다.
   */
  agentRef?: string
}

/**
 * `(에이전트, mode)` 등재 가격. **없으면 지어내지 않고 거절한다**(`IR-9` ① 완료 기준).
 *
 * **`kind = 'agent'`로 좁힌다.** `agent_price`의 외래 키는 존재만 보므로 사람 id에
 * 붙은 행이 있을 수 있고, **그런 행은 여기서 걸러져 절대 쓰이지 않는다** — 과금은
 * **에이전트로 불린 몫**만이라는 경계(주관자 확정)가 지켜지는 자리다.
 *
 * **`agentRef`는 등재된 ANS 이름이지 `participant.id`가 아니다**(`IR-12`). 등재
 * (`registerPrice`)는 운영자가 Directory 목록에서 아는 UUID로 남지만, 부르는 쪽
 * (ethos `agentRef()`)은 자기 ANS 이름밖에 모른다 — `a.ans_name = $1`로 조회하는
 * 이유가 그것이다. 스키마(`agent_price.agent_ref`가 UUID를 참조하는 것)는 그대로다.
 */
const registeredPrice = async (
  client: PoolClient,
  agentRef: string,
  mode: string,
): Promise<number> => {
  const { rows } = await client.query<{ unit_price: number }>(
    `select p.unit_price from agent_price p
       join participant a on a.id = p.agent_ref and a.kind = 'agent'
      where a.ans_name = $1 and p.mode = $2`,
    [agentRef, mode],
  )
  const price = rows[0]
  // 지어낸 값으로 찍은 차감은 되돌릴 근거가 없다 — `costOf`가 선 자리와 같다
  if (!price) throw new DomainError(`등재된 가격이 없다: ${agentRef} / ${mode}`, 409)
  return Number(price.unit_price)
}

export type ConsumeResult = {
  partyId: string
  charged: number
  balance: number
  /** 같은 멱등 키가 다시 왔다 — 새로 차감하지 않고 그때 것을 돌려준다 */
  replayed: boolean
}

/**
 * 파티 잔고에서 뺀다. **차감 단위는 하나다** — 자문이든 고용이든 파티가
 * 유일한 소비 주체이므로 가르지 않는다(IR-2 §3).
 *
 * 부르는 쪽이 트랜잭션을 준다. 고용은 고용 기록과 차감이 같은 트랜잭션이어야
 * "모자라면 고용이 시작되지 않는다"가 성립한다.
 */
export const spend = async (
  client: PoolClient,
  partyId: string,
  amount: number,
  meta: { sessionId?: string; idempotencyKey?: string; reason?: string },
): Promise<{ charged: number; balance: number; replayed: boolean }> => {
  // 같은 파티의 동시 차감을 줄 세운다 — 두 소비가 같은 lot의 잔량을 함께 읽으면
  // 합쳐서 잔량보다 많이 나갈 수 있다
  await client.query('select 1 from party where id = $1 for update', [partyId])

  if (meta.idempotencyKey) {
    const { rows } = await client.query<{ amount: string }>(
      "select amount from credit_entry where idempotency_key = $1 and kind = 'consume'",
      [meta.idempotencyKey],
    )
    if (rows.length > 0) {
      const charged = rows.reduce((sum, row) => sum + Number(row.amount), 0)
      const lots = await liveLots(client, partyId)
      return {
        charged,
        balance: lots.reduce((sum, lot) => sum + lot.remaining, 0),
        replayed: true,
      }
    }
  }

  const lots = await liveLots(client, partyId)
  const available = lots.reduce((sum, lot) => sum + lot.remaining, 0)
  if (available < amount) throw new DomainError('크레딧이 부족하다', 402)

  let left = amount
  for (const lot of lots) {
    if (left === 0) break
    const take = Math.min(left, lot.remaining)
    await client.query(
      `insert into credit_entry
         (id, party_id, lot_id, kind, amount, session_id, idempotency_key, reason)
       values ($1, $2, $3, 'consume', $4, $5, $6, $7)`,
      [
        randomUUID(),
        partyId,
        lot.id,
        take,
        meta.sessionId ?? null,
        meta.idempotencyKey ?? null,
        meta.reason ?? null,
      ],
    )
    left -= take
  }

  return { charged: amount, balance: available - amount, replayed: false }
}

/**
 * `S-1` 차감 — ethos 세션 시작 하나가 부르는 자리다(`L-1`).
 *
 * 멱등 키는 **하나**로 온다. `:index` 접미는 lot 분할의 일부이고 그 분할은
 * 이제 society 안의 일이므로, 여러 행이 같은 키를 공유한다.
 *
 * **`mode`를 `reason`에 남긴다.** 주관자가 가격을 *"호출 원가 · 운영 비용 배분 ·
 * 이윤"*으로 계산하기로 정했고, **그 계산이 맞았는지는 모드별 호출 수를 세어야
 * 볼 수 있다.** 원장이 그것을 아는 유일한 곳이다.
 *
 * **금액에서 모드를 되짚을 수 있다고 두면 가격이 바뀌는 날 끊긴다** — 값이
 * 서로 달라 지금은 되짚이지만, 값이 바뀌면 같은 금액이 시기마다 다른 모드가
 * 된다. **원장은 추가 전용이라 지난 행에 모드를 뒤늦게 붙일 수 없다.**
 */
export const consume = async (input: ConsumeInput): Promise<ConsumeResult> => {
  return transaction(async (client) => {
    // 에이전트를 알면 등재 가격이 이긴다. 모르면 종전 표다(`IR-9` ③)
    const cost = input.agentRef
      ? await registeredPrice(client, input.agentRef, input.mode)
      : costOf(input.mode)

    const { partyId } = await bearingPartyOf(client, input.issuer, input.subject)
    const spent = await spend(client, partyId, cost, {
      sessionId: input.sessionId,
      idempotencyKey: input.idempotencyKey,
      reason: `session:${input.mode}`,
    })
    return { partyId, ...spent }
  })
}

export type AccrueResult = {
  fromPartyId: string
  toPartyId: string
  moved: number
  /** 옮긴 몫이 나뉜 lot들. 만료일이 원래 것을 그대로 따라간다 */
  lots: { originLotId: string; lotId: string; amount: number; expiresAt: Date }[]
}

/**
 * `S⑨` 적립 — **개인 잔고에서 파티 잔고로 옮긴다.**
 *
 * ```
 * 구입 ──▶ [개인 잔고] ──적립──▶ [파티 잔고] ──지급──▶ 에이전트
 *           발행 통지 S-4         여기          spend / hire
 * ```
 *
 * **개인 잔고는 솔로 파티 잔고다.** `P-1`(개인 = 솔로 파티)이 확정이고 발행
 * 통지가 이미 솔로 파티에 lot을 단다 — 개인 잔고를 별도 축으로 만들면
 * **`X-4`에서 없애려는 것을 society 안에 다시 만든다.**
 *
 * **원래 lot을 나눠 옮긴다.** 원장은 추가 전용이라 `party_id`를 고쳐 옮길 수
 * 없고, 고칠 수 있어도 lot 전체가 통째로 움직인다. 그래서 옮긴 몫만큼 자lot을
 * 세우고 `origin_lot_id`로 원래 것을 가리킨다.
 *
 * **만료일은 원래 lot을 따라간다.** 옮겼다고 유효기간이 늘면 **적립이 만료를
 * 우회하는 통로**가 된다 — 만료가 임박한 몫을 파티에 넣었다 되받는 것으로
 * 수명을 늘릴 수 있게 된다.
 *
 * **회수는 만들지 않는다**(요구 ⑥). `D-21` ②가 *"적립분 소비"*를 정하기 전에
 * 되돌리는 길을 내면 코드가 그 답을 먼저 주장한다.
 */
export const accrue = async (
  toPartyId: string,
  amount: number,
  actorRef: string,
): Promise<AccrueResult> => {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new DomainError('적립 수량은 양의 정수다', 400)
  }

  return transaction(async (client) => {
    const { rows: solo } = await client.query<{ party_id: string }>(
      'select party_id from party_role where filled_by = $1 and role_key = $2',
      [actorRef, SOLO_ROLE_KEY],
    )
    const fromPartyId = solo[0]?.party_id
    if (!fromPartyId) throw new DomainError('적립할 개인 잔고가 없다', 409)
    if (fromPartyId === toPartyId) throw new DomainError('자기 잔고로는 적립하지 않는다', 400)

    // 남의 파티에 넣을 수 없다 (요구 ④)
    const { rowCount } = await client.query(
      'select 1 from party_role where party_id = $1 and filled_by = $2',
      [toPartyId, actorRef],
    )
    if (rowCount === 0) throw new DomainError('그 파티의 역할 보유자가 아니다', 403)

    // 끝난 파티에는 넣지 않는다 (요구 ⑤ — 새 비용을 붙이지 않는 것과 같은 자리)
    await assertSpendable(client, toPartyId)

    // 양쪽을 줄 세운다. 잠금 순서를 id로 고정해 서로 마주 보는 적립이 엉키지 않게 한다
    for (const id of [fromPartyId, toPartyId].sort()) {
      await client.query('select 1 from party where id = $1 for update', [id])
    }

    const lots = await liveLots(client, fromPartyId)
    const available = lots.reduce((sum, lot) => sum + lot.remaining, 0)
    if (available < amount) throw new DomainError('적립할 크레딧이 부족하다', 402)

    const moved: AccrueResult['lots'] = []
    let left = amount
    for (const lot of lots) {
      if (left === 0) break
      const take = Math.min(left, lot.remaining)

      // 원래 lot에서 나간다
      await client.query(
        `insert into credit_entry (id, party_id, lot_id, kind, amount, reason)
         values ($1, $2, $3, 'accrue', $4, $5)`,
        [randomUUID(), fromPartyId, lot.id, take, `accrue:${toPartyId}`],
      )

      // 받는 파티에 자lot이 선다. **만료일과 출처를 함께 물려받는다**
      const lotId = randomUUID()
      await client.query(
        `insert into credit_lot (id, party_id, amount, expires_at, accrued_by, origin_lot_id)
         values ($1, $2, $3, $4, $5, $6)`,
        [lotId, toPartyId, take, lot.expiresAt, actorRef, lot.id],
      )

      moved.push({ originLotId: lot.id, lotId, amount: take, expiresAt: lot.expiresAt })
      left -= take
    }

    return { fromPartyId, toPartyId, moved: amount, lots: moved }
  })
}

export type RefundReason = 'safety_halt' | 'session_creation_failed'

export type RefundResult = {
  partyId: string
  restored: number
  /**
   * 되돌아갔으나 그 lot이 이미 만료되어 **쓸 수 없는 몫** (8차 답변 Q8-2).
   *
   * **결과 자체는 옳다** — 차감이 아예 없었어도 그 크레딧은 같은 날 만료됐을
   * 것이므로, 만료된 lot으로의 환원은 *"차감이 없었을 때와 같은 결과"*다.
   * 만료일을 되살리는 쪽이 오히려 차감했다는 이유로 면제를 주는 것이 된다.
   *
   * **다만 조용하면 안 된다.** `restored`만 답하면 부르는 쪽은 사용자에게
   * "돌려받았다"고만 말하게 되고 그것은 사실과 다르다.
   */
  unusable: number
  replayed: boolean
}

/**
 * `S-2` 환원 — **금액을 받지 않는다.**
 *
 * 금액만 받으면 어느 lot으로 되돌릴지가 정해지지 않아 **만료일이 어긋난다** —
 * 사용자가 만료를 조용히 벌거나 잃는다(IR-2 계약). 그래서 **빠져나간 lot
 * 그대로** 되돌린다.
 */
export const refund = async (sessionId: string, reason: RefundReason): Promise<RefundResult> =>
  transaction(async (client) => {
    const { rows } = await client.query<{
      party_id: string
      lot_id: string
      kind: string
      amount: string
      expired: boolean
    }>(
      `select e.party_id, e.lot_id, e.kind, e.amount, l.expires_at <= now() as expired
         from credit_entry e join credit_lot l on l.id = e.lot_id
        where e.session_id = $1`,
      [sessionId],
    )
    if (rows.length === 0) throw new DomainError('그 세션의 차감이 없다', 404)

    const partyId = rows[0]?.party_id as string
    await client.query('select 1 from party where id = $1 for update', [partyId])

    // lot마다 아직 안 돌아간 만큼만 되돌린다. 두 번 청해도 두 번 돌아가지 않는다
    const outstanding = new Map<string, { amount: number; expired: boolean }>()
    for (const row of rows) {
      const signed = row.kind === 'consume' ? Number(row.amount) : -Number(row.amount)
      const seen = outstanding.get(row.lot_id)
      outstanding.set(row.lot_id, {
        amount: (seen?.amount ?? 0) + signed,
        expired: row.expired,
      })
    }

    let restored = 0
    let unusable = 0
    for (const [lotId, lot] of outstanding) {
      if (lot.amount <= 0) continue
      await client.query(
        `insert into credit_entry
           (id, party_id, lot_id, kind, amount, session_id, reason)
         values ($1, $2, $3, 'refund', $4, $5, $6)`,
        [randomUUID(), partyId, lotId, lot.amount, sessionId, reason],
      )
      restored += lot.amount
      // 되돌아간 자리가 이미 죽어 있다. 부르는 쪽이 이것을 사용자에게 전한다
      if (lot.expired) unusable += lot.amount
    }

    return { partyId, restored, unusable, replayed: restored === 0 }
  })

export type GrantResult = {
  partyId: string
  lotId: string
  expiresAt: Date
  /** 같은 `idempotencyKey`로 이미 선 lot을 돌려준 것인가 (`consume`과 대칭) */
  replayed: boolean
}


/**
 * `S-4` 발행 통지(`E⑥`) — **chofam에서 온다. 참여자와 크레딧 수량뿐이다.**
 *
 * **금액을 보지 않는다.** 결제는 chofam의 일이고 원장은 크레딧을 센다.
 *
 * **`idempotencyKey`는 선택이다**(`S⑫`). 보내면 같은 키의 재전송이 이미 선 lot을
 * 그대로 돌려주고, 보내지 않으면 종전대로 새 lot이 선다 — **필수로 바꾸면 지금
 * 도는 호출자를 깨뜨린다.** chofam은 이미 `orderId`를 보내고 있다.
 */
export const grant = async (
  issuer: string,
  subject: string,
  credits: number,
  idempotencyKey?: string,
): Promise<GrantResult> => {
  if (!Number.isInteger(credits) || credits <= 0) {
    throw new DomainError('크레딧 수량은 양의 정수다', 400)
  }

  return transaction(async (client) => {
    // 적립자를 여기서 남긴다 — 적립 시점에만 알 수 있고 사후에 복원되지 않는다.
    // ②(공통 비용)와 무관하게 afo 입력 계약이 `participantPid`를 요구한다
    const { partyId, participantId } = await bearingPartyOf(client, issuer, subject)
    const lotId = randomUUID()
    // 조회 후 삽입이 아니라 삽입 후 충돌이다 — 두 재전송이 동시에 와도
    // 유니크 인덱스가 하나만 통과시킨다. 파티를 잠글 필요가 없다
    const { rows } = await client.query<{ expires_at: Date }>(
      `insert into credit_lot (id, party_id, amount, expires_at, accrued_by, idempotency_key)
       values ($1, $2, $3, now() + make_interval(months => $4), $5, $6)
       on conflict (idempotency_key) where idempotency_key is not null do nothing
       returning expires_at`,
      [lotId, partyId, credits, LOT_LIFETIME_MONTHS, participantId, idempotencyKey ?? null],
    )
    if (rows.length > 0) {
      return { partyId, lotId, expiresAt: rows[0]?.expires_at as Date, replayed: false }
    }

    // 이미 선 lot을 **저장된 값 그대로** 돌려준다. `expires_at`을 다시 계산하면
    // `now() + interval`이라 값이 갈리고, 행은 하나인데 두 응답이 서로 다른
    // 만료를 말하게 된다
    const prior = await client.query<{
      id: string
      party_id: string
      amount: string
      expires_at: Date
    }>('select id, party_id, amount, expires_at from credit_lot where idempotency_key = $1', [
      idempotencyKey,
    ])
    const row = prior.rows[0]
    if (!row) throw new DomainError('멱등 키 충돌인데 이전 lot을 찾지 못했다', 500)

    // **같은 키인데 대상이나 수량이 다르면 재전송이 아니라 키 재사용이다.**
    // 유니크 인덱스가 키 하나에만 걸려 있어 발급자를 가르지 않으므로, 그대로
    // 돌려주면 *"당신 크레딧이 저 파티에 들어갔다"*고 조용히 답하게 된다 —
    // 돈이 느는 쪽이라 조용한 오배정보다 시끄러운 오류가 낫다
    if (row.party_id !== partyId || Number(row.amount) !== credits) {
      throw new DomainError('같은 멱등 키로 다른 발행이 왔다', 409)
    }

    return {
      partyId: row.party_id,
      lotId: row.id,
      expiresAt: row.expires_at,
      replayed: true,
    }
  })
}

export type ErasureResult = { partyPid: string; held: number }

/**
 * `S-3` 파기 통지 — **늦는 것 자체가 위반이다.**
 *
 * ethos는 `200`을 받기 전에는 `users`를 지우지 못하고, 지우면 `identity_links`가
 * 사라져 `(issuer, subject)` 복원이 불가능해진다. 계정 파기에 법정 기한이
 * 걸려 있으므로 **가용성이 완료 기준에 든다.**
 *
 * **원장은 남기고 사람은 지운다.** 금전 기록은 법정 보존 대상이므로 가명으로
 * 옮기고, 신원 매핑과 표시 이름을 없앤다 — 그 시점부터 되돌아갈 길이 끊긴다.
 *
 * **참여자 행 자체는 지우지 않는다.** 메시지·전이 증적이 그것을 참조하고,
 * 증적은 append-only다. 지우면 증적이 증적 구실을 못 한다.
 */
export const erase = async (issuer: string, subject: string): Promise<ErasureResult> =>
  transaction(async (client) => {
    const { participantId, partyId } = await bearingPartyOf(client, issuer, subject)
    const partyPid = pid('party', partyId)

    const { rowCount: lots } = await client.query(
      `insert into credit_legal_hold (id, party_pid, kind, amount, occurred_at)
       select gen_random_uuid(), $2, 'purchase', amount, created_at
         from credit_lot where party_id = $1`,
      [partyId, partyPid],
    )
    const { rowCount: entries } = await client.query(
      `insert into credit_legal_hold (id, party_pid, kind, amount, occurred_at)
       select gen_random_uuid(), $2, kind, amount, created_at
         from credit_entry where party_id = $1`,
      [partyId, partyPid],
    )

    await client.query('delete from identity where issuer = $1 and subject = $2', [issuer, subject])
    await client.query('update participant set display_name = $2 where id = $1', [
      participantId,
      pid('participant', participantId),
    ])

    return { partyPid, held: (lots ?? 0) + (entries ?? 0) }
  })

/**
 * 그 사람의 **개인 크레딧** — 곧 솔로 파티의 잔고다.
 *
 * **새 축을 만들지 않는다.** 계열 확정이 *"크레딧 잔고를 가질 수 있는 것은 …
 * 한 값 — `party`"*이고 *"개인 = 솔로 파티"*다(chofam §14.1). `credit_lot`에
 * 사람 축을 더하면 값 소유자가 둘이 되어 그 정정을 되돌린다.
 *
 * **솔로 파티가 없으면 `null`이다.** 등록이 함께 여는 것이라 사람에게는 늘
 * 있지만, 없는 것을 0으로 내면 «없다»와 «비었다»가 같아 보인다.
 */
export const personalBalance = async (participantId: string): Promise<number | null> => {
  const { rows } = await pool.query<{ party_id: string }>(
    'select party_id from party_role where filled_by = $1 and role_key = $2',
    [participantId, SOLO_ROLE_KEY],
  )
  const solo = rows[0]?.party_id
  if (solo === undefined) return null
  return balanceOf(solo)
}

/**
 * 그 파티에 **적립된** 몫 — 지금 잔고와 다르다.
 *
 * 잔고는 «쓸 수 있는 것»이고 적립은 «들어온 것»이다. 쓴 만큼 잔고는 줄지만
 * 적립은 줄지 않는다 — 파티 화면이 물어야 하는 것은 «이 파티가 얼마를
 * 벌었는가»이므로 둘을 갈라 낸다.
 *
 * **만료된 것도 센다.** 들어온 사실은 만료로 사라지지 않는다.
 */
export const partyAccrued = async (partyId: string): Promise<number> => {
  const { rows } = await pool.query<{ total: string | null }>(
    'select sum(amount)::text as total from credit_lot where party_id = $1',
    [partyId],
  )
  return Number(rows[0]?.total ?? 0)
}
