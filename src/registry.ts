import { randomUUID } from 'node:crypto'
import { pool, transaction } from './db.js'
import { DomainError } from './errors.js'
import { spend } from './ledger.js'
import { assertSpendable } from './party.js'

/**
 * S-10 Contract Registry · Reputation.
 *
 * 계약 문서의 참조·해시와 서명 상태만 다룬다. 체결을 실행하지 않고(I-4)
 * 자금을 옮기지 않는다(I-5).
 *
 * **고용 과금이 여기 선다**(IR-2 §3) — 종전에 비워 뒀던 자리다. 다만 **옮기는
 * 것은 크레딧이지 자금이 아니다**. I-5는 그대로다.
 */
export type ContractView = {
  id: string
  documentRef: string
  documentHash: string
  /** 고용 단가(크레딧). 계약의 필수 항목이나 종전 계약에는 없다 */
  unitPrice: number | null
  /** D-9의 확인 기록에서 읽는다 — 서명 상태를 따로 저장하지 않는다 */
  confirmedBy: string[]
  pending: string[]
}

export const registerContract = async (
  partyId: string,
  documentRef: string,
  documentHash: string,
  unitPrice?: number,
): Promise<string> => {
  const id = randomUUID()
  const { rowCount } = await pool.query('select 1 from party where id = $1', [partyId])
  if (rowCount === 0) throw new DomainError('파티가 없다', 404)
  if (unitPrice !== undefined && (!Number.isInteger(unitPrice) || unitPrice <= 0)) {
    throw new DomainError('단가는 양의 정수(크레딧)다', 400)
  }

  await pool.query(
    `insert into contract_ref (id, party_id, document_ref, document_hash, unit_price)
     values ($1, $2, $3, $4, $5)`,
    [id, partyId, documentRef, documentHash, unitPrice ?? null],
  )
  return id
}

export type Employment = { id: string; partyId: string; agentRef: string; charged: number }

/**
 * 고용 개시 — **계약 단가만큼 파티 잔고가 줄고, 모자라면 시작되지 않는다**
 * (IR-2 §3 완료 기준).
 *
 * 고용 기록과 차감이 **같은 트랜잭션**이다. 나누면 잔고가 없는데 고용이
 * 열려 있거나 그 반대인 상태가 생긴다.
 *
 * **누가 들일 수 있는가는 `D-18`이고 아직 열려 있다.** 그때까지 **역할
 * 보유자**로 둔다 — 파티의 비용을 쓰는 일이므로 파티에 속한 사람이라는 것이
 * 가장 좁은 가정이다. `D-18`이 정해지면 이 한 줄이 Policy Gate 호출로 바뀐다.
 */
export const hire = async (
  partyId: string,
  agentRef: string,
  contractId: string,
  actorRef: string,
): Promise<Employment> =>
  transaction(async (client) => {
    const { rows } = await client.query<{ party_id: string; unit_price: number | null }>(
      'select party_id, unit_price from contract_ref where id = $1',
      [contractId],
    )
    const contract = rows[0]
    if (!contract) throw new DomainError('계약이 없다', 404)
    if (contract.party_id !== partyId) throw new DomainError('그 파티의 계약이 아니다', 400)
    // 값이 없는 채로 고용이 열리면 얼마를 받기로 했는지가 사후에 정해진다
    if (contract.unit_price === null) {
      throw new DomainError('계약에 단가가 없다 — 단가는 계약의 필수 항목이다', 409)
    }

    const { rowCount } = await client.query(
      'select 1 from party_role where party_id = $1 and filled_by = $2',
      [partyId, actorRef],
    )
    if (rowCount === 0) throw new DomainError('그 파티의 역할 보유자가 아니다', 403)

    // 끝난 파티에는 새 비용을 붙이지 않는다 (8차 답변 Q8-4 ③)
    await assertSpendable(client, partyId)

    const id = randomUUID()
    await client
      .query(
        `insert into employment (id, party_id, agent_ref, contract_id, unit_price, started_by)
         values ($1, $2, $3, $4, $5, $6)`,
        [id, partyId, agentRef, contractId, contract.unit_price, actorRef],
      )
      .catch((error: { code?: string }) => {
        if (error.code === '23505') throw new DomainError('이미 고용된 계약이다', 409)
        throw error
      })

    // 모자라면 402가 올라오고 위 insert도 함께 되돌아간다
    const { charged } = await spend(client, partyId, contract.unit_price, {
      reason: `employment:${id}`,
    })
    return { id, partyId, agentRef, charged }
  })

export const listContracts = async (partyId: string): Promise<ContractView[]> => {
  const contracts = await pool.query<{
    id: string
    document_ref: string
    document_hash: string
    unit_price: number | null
  }>(
    `select id, document_ref, document_hash, unit_price
       from contract_ref where party_id = $1 order by created_at, id`,
    [partyId],
  )

  // 서명 상태를 계산한다. 정본은 party_confirmation이다 (D-9)
  const holders = await pool.query<{ filled_by: string }>(
    'select filled_by from party_role where party_id = $1 and filled_by is not null',
    [partyId],
  )
  const confirmations = await pool.query<{ participant_ref: string }>(
    'select participant_ref from party_confirmation where party_id = $1',
    [partyId],
  )

  const confirmed = new Set(confirmations.rows.map((row) => row.participant_ref))
  const confirmedBy = holders.rows.map((row) => row.filled_by).filter((ref) => confirmed.has(ref))
  const pending = holders.rows.map((row) => row.filled_by).filter((ref) => !confirmed.has(ref))

  return contracts.rows.map((row) => ({
    id: row.id,
    documentRef: row.document_ref,
    documentHash: row.document_hash,
    unitPrice: row.unit_price === null ? null : Number(row.unit_price),
    confirmedBy,
    pending,
  }))
}

/**
 * 상호평가 수집. 파티가 `Evaluating`일 때만 받는다.
 * 평가자·대상 모두 역할 보유자여야 하고 자기 자신은 평가하지 않는다.
 */
export const submitEvaluation = async (
  partyId: string,
  evaluatorRef: string,
  subjectRef: string,
  score: number,
): Promise<string> =>
  transaction(async (client) => {
    if (!Number.isInteger(score) || score < 1 || score > 5) {
      throw new DomainError('점수는 1~5의 정수다', 400)
    }
    if (evaluatorRef === subjectRef) throw new DomainError('자기 자신은 평가하지 않는다', 400)

    const { rows } = await client.query<{ state: string }>(
      'select state from party where id = $1',
      [partyId],
    )
    if (!rows[0]) throw new DomainError('파티가 없다', 404)
    if (rows[0].state !== 'Evaluating') {
      throw new DomainError('상호평가는 Evaluating에서만 수집한다', 409)
    }

    const holders = await client.query<{ filled_by: string }>(
      'select filled_by from party_role where party_id = $1 and filled_by = any($2)',
      [partyId, [evaluatorRef, subjectRef]],
    )
    const found = new Set(holders.rows.map((row) => row.filled_by))
    if (!found.has(evaluatorRef) || !found.has(subjectRef)) {
      throw new DomainError('역할 보유자만 평가에 참여한다', 403)
    }

    const id = randomUUID()
    await client
      .query(
        'insert into evaluation (id, party_id, evaluator_ref, subject_ref, score) values ($1, $2, $3, $4, $5)',
        [id, partyId, evaluatorRef, subjectRef, score],
      )
      .catch((error: { code?: string }) => {
        if (error.code === '23505') throw new DomainError('이미 평가했다', 409)
        throw error
      })

    // 여기서 발신하지 않는다 — terra 계약이 집계 형태이고 참여자 ID를 받지 않는다.
    // `Evaluating → Settling`에서 파티 단위 1건으로 나간다 (party.ts)
    return id
  })

/**
 * 공개 범위 — **n<5 구간은 비공개**다(결정서 §5.3, terra P-1과 같은 규칙).
 * 소규모에서는 집계가 개별 평가의 역추적 통로가 된다.
 *
 * **집계 점수는 내지 않는다.** 평판 집계식은 D-8이고 아직 열려 있다 —
 * 평균을 임시로 내면 그것이 사실상의 집계식이 되어 결정을 앞지른다.
 */
export const MINIMUM_DISCLOSURE = 5

export type Reputation = { disclosed: boolean; sampleSize: number | null; score: null }

export const reputationOf = async (participantRef: string): Promise<Reputation> => {
  const { rows } = await pool.query<{ count: string }>(
    'select count(*) as count from evaluation where subject_ref = $1',
    [participantRef],
  )
  const sampleSize = Number(rows[0]?.count ?? 0)

  if (sampleSize < MINIMUM_DISCLOSURE) return { disclosed: false, sampleSize: null, score: null }
  return { disclosed: true, sampleSize, score: null }
}
