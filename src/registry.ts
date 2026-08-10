import { randomUUID } from 'node:crypto'
import { pool, transaction } from './db.js'
import { DomainError } from './errors.js'
import { enqueue } from './outbox.js'
import { pid } from './pseudonym.js'

/**
 * S-10 Contract Registry · Reputation — **종전 범위**.
 *
 * 계약 문서의 참조·해시와 서명 상태만 다룬다. 체결을 실행하지 않고(I-4)
 * 자금을 옮기지 않는다(I-5).
 *
 * 고용·과금은 만들지 않는다 — 3차 답변 Q3-1이 채널 에이전트 §5·§6을
 * 확정이 아니라 조건부 구상으로 판정했고, 비추진 세 곳이 지금도 정본이다.
 */
export type ContractView = {
  id: string
  documentRef: string
  documentHash: string
  /** D-9의 확인 기록에서 읽는다 — 서명 상태를 따로 저장하지 않는다 */
  confirmedBy: string[]
  pending: string[]
}

export const registerContract = async (
  partyId: string,
  documentRef: string,
  documentHash: string,
): Promise<string> => {
  const id = randomUUID()
  const { rowCount } = await pool.query('select 1 from party where id = $1', [partyId])
  if (rowCount === 0) throw new DomainError('파티가 없다', 404)

  await pool.query(
    'insert into contract_ref (id, party_id, document_ref, document_hash) values ($1, $2, $3, $4)',
    [id, partyId, documentRef, documentHash],
  )
  return id
}

export const listContracts = async (partyId: string): Promise<ContractView[]> => {
  const contracts = await pool.query<{ id: string; document_ref: string; document_hash: string }>(
    'select id, document_ref, document_hash from contract_ref where party_id = $1 order by created_at, id',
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

    await enqueue(client, 'society.evaluation.completed', pid('party', partyId), {
      partyPid: pid('party', partyId),
      evaluatorPid: pid('participant', evaluatorRef),
      subjectPid: pid('participant', subjectRef),
      score,
    })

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
