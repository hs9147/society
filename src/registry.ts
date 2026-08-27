import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool, transaction } from './db.js'
import { DomainError } from './errors.js'
import { spend } from './ledger.js'
import { joinChannel } from './messaging.js'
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
  /**
   * **묶인 견적서.** *"고용 계약을 하고 견적서를 묶는다"*(주관자) — 계약이
   * 먼저 서고 뒤에 묶이므로 **아직 안 묶인 계약은 `null`이다.**
   * 그 상태로는 확인도 고용도 열리지 않는다.
   */
  quoteRef: string | null
  quoteHash: string | null
  /** 고용 단가(팸). 계약의 필수 항목이나 종전 계약에는 없다 */
  unitPrice: number | null
  /** 이 계약이 들이는 에이전트. `null`이면 파티 자신의 계약이다 */
  agentRef: string | null
  /** D-9의 확인 기록에서 읽는다 — 서명 상태를 따로 저장하지 않는다 */
  confirmedBy: string[]
  pending: string[]
}

/**
 * **값은 카드에서 읽는 것이 아니라 합의한 것이다** (카드 규격 v1.6 정정).
 * 결정하는 쪽은 파티와 에이전트이고 society는 기록하고 집행한다.
 */
export const registerContract = async (
  partyId: string,
  documentRef: string,
  documentHash: string,
  unitPrice?: number,
  agentRef?: string,
  quote?: { ref: string; hash: string },
  actorRef?: string,
): Promise<string> =>
  transaction(async (client) => {
    const id = randomUUID()
    const { rowCount } = await client.query('select 1 from party where id = $1', [partyId])
    if (rowCount === 0) throw new DomainError('파티가 없다', 404)
    if (unitPrice !== undefined && (!Number.isInteger(unitPrice) || unitPrice <= 0)) {
      throw new DomainError('단가는 양의 정수(팸)다', 400)
    }
    // **고용 계약에는 견적서가 있어야 한다** — *"견적을 보고 계약한다"*(주관자).
    // 견적서 없이 세운 계약은 **아직 보지 않은 값에 대한 계약**이다
    if (agentRef && !quote) {
      throw new DomainError('고용 계약에는 견적서가 필요하다 — 견적을 보고 계약한다', 400)
    }
    // 파티 자신의 계약에는 묶을 것이 없다. 견적서는 고용의 값에 대한 근거다
    if (!agentRef && quote) {
      throw new DomainError('고용 계약이 아니다 — 견적서를 묶을 자리가 없다', 400)
    }

    await client.query(
      `insert into contract_ref (id, party_id, document_ref, document_hash, unit_price, agent_ref)
       values ($1, $2, $3, $4, $5, $6)`,
      [id, partyId, documentRef, documentHash, unitPrice ?? null, agentRef ?? null],
    )
    if (quote) {
      // **같은 트랜잭션이다.** 나누면 견적서 없는 고용 계약이 잠깐 존재하고,
      // 그 사이에 확인이 들어오면 근거 없는 상태를 덮는다
      await client.query(
        `insert into contract_quote (contract_id, quote_ref, quote_hash, bound_by)
         values ($1, $2, $3, $4)`,
        [id, quote.ref, quote.hash, actorRef ?? ''],
      )
    }
    return id
  })

export type Employment = { id: string; partyId: string; agentRef: string; charged: number }

/**
 * 고용 개시 — **계약 단가만큼 파티 잔고가 줄고, 모자라면 시작되지 않는다**
 * (IR-2 §3 완료 기준).
 *
 * 고용 기록과 차감이 **같은 트랜잭션**이다. 나누면 잔고가 없는데 고용이
 * 열려 있거나 그 반대인 상태가 생긴다.
 *
 * **고용 개시는 계약 확인의 실행이다**(9차 답변 `Q9-3` ①). `D-9`가 확인 기록을
 * 계약의 정본으로 정했고 계약에 단가가 적혀 있으므로, **전원이 그 계약을
 * 확인했다면 얼마를 쓸지에 이미 동의한 것이다.** 새 승인을 또 요구하면 계약
 * 확인이 아무 뜻도 갖지 않는다.
 *
 * **에이전트는 계약에서 나온다** — 부르는 쪽이 따로 주지 않는다. 주게 두면
 * 전원이 확인한 계약 하나로 아무도 확인하지 않은 에이전트를 들일 수 있다.
 */
/**
 * 그 파티의 방에 에이전트를 넣는다. 방이 없으면 아무것도 하지 않는다.
 *
 * **`agent_ref`도 `member_ref`도 참여자 id다** — 계약이 든 값을 그대로 쓴다.
 * 옮길 것이 없으므로 옮기지 않는다(ANS 이름을 거쳐 가는 길을 한 번 짓다가
 * 시험이 잡았다 — 계약은 `agent.id`를 든다).
 *
 * **사람이 든 계약에는 아무것도 하지 않는다.** `agent_ref`가 늘 에이전트인 것은
 * 아니다 — 시험이 사람의 참여자 id로 계약을 세우는 자리가 있다. 그때 방에
 * `agent`로 넣으면 **사람 하나가 두 종류로 방에 있게 된다.**
 */
const joinPartyChannel = async (
  client: PoolClient,
  partyId: string,
  agentRef: string,
): Promise<void> => {
  const { rows } = await client.query<{ channel_id: string }>(
    `select c.id as channel_id
       from channel c
      where c.party_id = $1 and c.kind = 'C1'
        and exists (select 1 from participant p where p.id::text = $2 and p.kind = 'agent')
      limit 1`,
    [partyId, agentRef],
  )
  const found = rows[0]
  if (!found) return
  await joinChannel(found.channel_id, 'agent', agentRef, client)
}

export const hire = async (
  partyId: string,
  contractId: string,
  actorRef: string,
): Promise<Employment> =>
  transaction(async (client) => {
    const { rows } = await client.query<{
      party_id: string
      unit_price: number | null
      agent_ref: string | null
      quote_ref: string | null
    }>(
      `select c.party_id, c.unit_price, c.agent_ref, q.quote_ref
         from contract_ref c left join contract_quote q on q.contract_id = c.id
        where c.id = $1`,
      [contractId],
    )
    const contract = rows[0]
    if (!contract) throw new DomainError('계약이 없다', 404)
    if (contract.party_id !== partyId) throw new DomainError('그 파티의 계약이 아니다', 400)
    if (!contract.agent_ref) throw new DomainError('고용 계약이 아니다 — 에이전트가 없다', 400)
    // 값이 없는 채로 고용이 열리면 얼마를 받기로 했는지가 사후에 정해진다
    if (contract.unit_price === null) {
      throw new DomainError('계약에 단가가 없다 — 단가는 계약의 필수 항목이다', 409)
    }
    // **세트가 아니면 열지 않는다.** 근거 없이 값만 있는 계약을 전원이 확인해도
    // 무엇에 동의한 것인지가 사후에 정해진다 — `unit_price`가 선 자리와 같다
    if (!contract.quote_ref) {
      throw new DomainError('계약에 견적서가 없다 — 계약서와 견적서는 세트다', 409)
    }

    const { rowCount } = await client.query(
      'select 1 from party_role where party_id = $1 and filled_by = $2',
      [partyId, actorRef],
    )
    if (rowCount === 0) throw new DomainError('그 파티의 역할 보유자가 아니다', 403)

    // **그 계약을 확인하지 않은 역할 보유자가 있으면 열지 않는다.** 파티 단위
    // 확인으로는 이것을 못 본다 — 그것은 "언젠가 무언가를 확인했는가"다
    const { rows: pending } = await client.query<{ count: string }>(
      `select count(*) as count
         from party_role r
    left join party_confirmation c
           on c.party_id = r.party_id and c.participant_ref = r.filled_by
          and c.contract_id = $2
        where r.party_id = $1 and r.filled_by is not null and c.participant_ref is null`,
      [partyId, contractId],
    )
    if (Number(pending[0]?.count) > 0) {
      throw new DomainError('그 계약을 확인하지 않은 역할 보유자가 있다', 409)
    }

    // 끝난 파티에는 새 비용을 붙이지 않는다 (8차 답변 Q8-4 ③)
    await assertSpendable(client, partyId)

    const id = randomUUID()
    await client
      .query(
        `insert into employment (id, party_id, agent_ref, contract_id, unit_price, started_by)
         values ($1, $2, $3, $4, $5, $6)`,
        [id, partyId, contract.agent_ref, contractId, contract.unit_price, actorRef],
      )
      .catch((error: { code?: string }) => {
        if (error.code === '23505') throw new DomainError('이미 고용된 계약이다', 409)
        throw error
      })

    // 모자라면 402가 올라오고 위 insert도 함께 되돌아간다
    const { charged } = await spend(client, partyId, contract.unit_price, {
      reason: `employment:${id}`,
    })

    // **고용하면 그 방에 들어온다.** 주관자 확정 — *"채팅 내용은 파티 내
    // 사용자와 파티에 고용된 에이전트가 공유"*.
    //
    // 종전에는 고용이 `employment`에만 남고 방은 그대로였다 — 그래서 «고용된
    // 에이전트»와 «그 방에 있는 에이전트»가 갈렸고, 파티가 무엇을 말하는지
    // 그 에이전트는 알 길이 없었다.
    //
    // **같은 트랜잭션이다.** 잔고가 모자라 고용이 되돌아가면 참여도 함께
    // 되돌아간다 — 둘을 나누면 «돈은 안 냈는데 방에는 있는» 상태가 생긴다.
    //
    // 파티에 방이 없을 수도 있다(솔로 파티는 등록이 함께 열지만, 그것은 다른
    // 경로다). 없으면 넣을 자리가 없을 뿐 고용은 유효하다.
    await joinPartyChannel(client, partyId, contract.agent_ref)

    return { id, partyId, agentRef: contract.agent_ref, charged }
  })

export const listContracts = async (partyId: string): Promise<ContractView[]> => {
  const contracts = await pool.query<{
    id: string
    document_ref: string
    document_hash: string
    unit_price: number | null
    agent_ref: string | null
    quote_ref: string | null
    quote_hash: string | null
  }>(
    `select c.id, c.document_ref, c.document_hash, c.unit_price, c.agent_ref,
            q.quote_ref, q.quote_hash
       from contract_ref c left join contract_quote q on q.contract_id = c.id
      where c.party_id = $1 order by c.created_at, c.id`,
    [partyId],
  )

  // **계약마다 센다.** 종전에는 파티당 한 번 계산해 모든 계약에 붙였고, 그래서
  // 첫 계약을 확인하면 **두 번째 계약도 전원이 확인한 것으로 보였다** — 서명
  // 상태를 묻는 화면이 거짓을 답했다 (9차 답변 §4.3)
  const holders = await pool.query<{ filled_by: string }>(
    'select filled_by from party_role where party_id = $1 and filled_by is not null',
    [partyId],
  )
  const confirmations = await pool.query<{ participant_ref: string; contract_id: string | null }>(
    'select participant_ref, contract_id from party_confirmation where party_id = $1',
    [partyId],
  )

  const byContract = new Map<string, Set<string>>()
  for (const row of confirmations.rows) {
    if (!row.contract_id) continue
    const seen = byContract.get(row.contract_id) ?? new Set<string>()
    seen.add(row.participant_ref)
    byContract.set(row.contract_id, seen)
  }

  return contracts.rows.map((row) => {
    const confirmed = byContract.get(row.id) ?? new Set<string>()
    const refs = holders.rows.map((holder) => holder.filled_by)
    return {
      id: row.id,
      documentRef: row.document_ref,
      documentHash: row.document_hash,
      quoteRef: row.quote_ref,
      quoteHash: row.quote_hash,
      unitPrice: row.unit_price === null ? null : Number(row.unit_price),
      agentRef: row.agent_ref,
      confirmedBy: refs.filter((ref) => confirmed.has(ref)),
      pending: refs.filter((ref) => !confirmed.has(ref)),
    }
  })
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
