import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool, transaction } from './db.js'
import { DomainError } from './errors.js'
import { appendSystemMessage, joinChannel, type Message, openChannel } from './messaging.js'
import { enqueue } from './outbox.js'
import { evaluateTransition } from './policy-gate.js'
import { pid } from './pseudonym.js'

export type PartyState =
  | 'Draft'
  | 'Recruiting'
  | 'Contracting'
  | 'Executing'
  | 'Delivered'
  | 'Evaluating'
  | 'Settling'
  | 'Completed'
  | 'Cancelled'

/** 증적은 참조·해시만 담는다 — 원본은 보관하지 않는다 (I-2) */
export type Evidence = { ref: string; hash: string }

/**
 * 아키텍처 §4의 전이. 취소·검수 반려 경로를 포함한다.
 * Delivered → Executing(검수 반려)은 terra의 검수 반려율이 산출되는 유일한 근거다.
 */
export const ALLOWED_TRANSITIONS: Record<PartyState, PartyState[]> = {
  Draft: ['Recruiting', 'Cancelled'],
  Recruiting: ['Contracting', 'Cancelled'],
  Contracting: ['Executing'],
  Executing: ['Delivered'],
  Delivered: ['Evaluating', 'Executing'],
  Evaluating: ['Settling'],
  Settling: ['Completed'],
  Completed: [],
  Cancelled: [],
}

/**
 * 역할 키 형식 — **terra `ROLE_KEY_PATTERN`의 복제본이다. 정본은 terra에 있다.**
 *
 * `SUBJECT_RULE`(`outbox.ts`)과 같은 성격이고 같은 이유로 여기 둔다 — **어기면
 * terra가 `ROLE_KEY_FORMAT`으로 버리는데 society 쪽에서는 성공으로 보인다.**
 * 한글 역할명으로 만든 파티는 `society.party.membership`이 통째로 사라졌다.
 *
 * **입구에서 막는다**(`R8`). 발신 자리에 얹으면 **파티는 만들어지고 지표만
 * 사라진다** — 고치기 전과 같은 상태다.
 */
export const ROLE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** 화면에 낼 이름의 상한. 키가 아니므로 형식은 보지 않는다 */
const MAX_LABEL = 64

export const assertRoleKey = (value: unknown): string => {
  if (typeof value !== 'string' || !ROLE_KEY_PATTERN.test(value)) {
    throw new DomainError(
      `역할 키는 소문자 영숫자로 시작하고 '-'·'_'만 쓰며 32자 이하다 — terra가 그 밖의 값을 거부한다`,
      400,
    )
  }
  return value
}

/** `{ key, label }` 또는 키 문자열 하나. 라벨은 선택이다 */
export type RoleInput = string | { key: string; label?: string }

const normalizeRole = (input: RoleInput): { key: string; label: string | null } => {
  if (typeof input === 'string') return { key: assertRoleKey(input), label: null }
  if (input === null || typeof input !== 'object') {
    throw new DomainError('역할은 문자열이거나 { key, label }이다', 400)
  }
  const label = input.label
  if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.length > MAX_LABEL)) {
    throw new DomainError(`역할 라벨은 1~${MAX_LABEL}자 문자열이다`, 400)
  }
  return { key: assertRoleKey(input.key), label: label === undefined ? null : label.trim() }
}

export const createParty = async (
  roles: RoleInput[],
): Promise<{ partyId: string; channelId: string }> =>
  transaction(async (client) => {
    if (roles.length === 0) throw new DomainError('역할이 최소 1개 필요하다', 400)
    const normalized = roles.map(normalizeRole)
    // 솔로 파티를 찾는 유일한 단서라 예약한다 — 다인 파티가 같은 이름을 쓰면
    // "이 사람의 솔로 파티"가 둘이 되어 부담 파티 기본값이 정해지지 않는다 (G-8)
    if (normalized.some((role) => role.key === SOLO_ROLE_KEY)) {
      throw new DomainError(`'${SOLO_ROLE_KEY}'는 예약된 역할 이름이다`, 400)
    }

    const partyId = randomUUID()
    await client.query("insert into party (id, state) values ($1, 'Draft')", [partyId])

    for (const role of normalized) {
      await client.query(
        'insert into party_role (party_id, role_key, label) values ($1, $2, $3)',
        [partyId, role.key, role.label],
      )
    }

    // 파티 생성 시 C1 채널이 자동 개설되고 파티와 1:1 대응한다 (개발 기획서 §3)
    const channelId = await openChannel('C1', client, partyId)
    return { partyId, channelId }
  })

/** 솔로 파티의 역할 이름. terra `ROLE_KEY_PATTERN`을 만족한다 */
export const SOLO_ROLE_KEY = 'solo'

/**
 * 솔로 파티 — 개인 자신이다 (`G-7`).
 *
 * 개인과 파티를 같은 개념으로 취급하므로 참여자에게는 등록과 동시에 자기 파티가
 * 선다. **소비 주체는 파티다** — 잔고는 개인과 파티 양쪽에 있고 적립이 개인에서
 * 파티로 옮긴다(`S⑨`가 총괄의 `P-2` 요약을 정정했다). **개인 잔고가 곧 솔로 파티
 * 잔고이므로**, 파티 없는 참여자는 잔고를 둘 자리가 없다.
 *
 * **`Draft`에서 시작해 `Recruiting`으로 전이를 태운다**(8차 답변 Q8-3). 종전에는
 * `Recruiting`으로 바로 태어나 **terra가 이 파티의 존재를 볼 길이 없었다** —
 * 전이가 없으니 `society.party.transition`도 없고, 나중의 전이는 terra가 한 번도
 * 본 적 없는 `partyPid`로 도착한다. 전이를 태우면 **계약을 하나도 안 바꾸고**
 * 파티의 존재가 관측된다.
 *
 * **`membership`도 낸다** — `whitelist/1.3`이 `reason`에 **`enrolled`**를 들였다
 * (`S⑩`). society가 청한 낱말은 `registered`였으나 그것이 ANS `tier`의 값이기도
 * 해서 terra가 뜻은 두고 낱말만 비켰다.
 *
 * **terra는 `enrolled`를 참여로 세지 않는다** — `action='joined'`로 세는 지표들이
 * 등록을 신규 참여자로 잡지 않고, 그 판정이 `definitionHash`에 묶였다. 즉
 * **파티는 늘고 참여자는 안 느는 구간이 의도된 것이다.**
 */
export const createSoloParty = async (
  client: PoolClient,
  participantRef: string,
): Promise<string> => {
  const partyId = randomUUID()
  await client.query("insert into party (id, state) values ($1, 'Draft')", [partyId])
  await client.query(
    'insert into party_role (party_id, role_key, filled_by) values ($1, $2, $3)',
    [partyId, SOLO_ROLE_KEY, participantRef],
  )
  const channelId = await openChannel('C1', client, partyId)
  await joinChannel(channelId, 'person', participantRef, client)

  // 게이트도 같은 트랜잭션에서 돈다. 전이 밖에서 돌리는 이유(판정 기록이 롤백에
  // 함께 사라지는 것)가 여기서는 걸리지 않는다 — 거부되면 파티 자체가 안 생기므로
  // 남길 판정 대상이 없다. 게이트가 보는 사실(역할·채널)은 바로 위에서 만들었다
  const decision = await evaluateTransition(client, partyId, 'Draft', 'Recruiting')
  if (!decision.allowed) throw new DomainError('솔로 파티가 게이트를 통과하지 못했다', 500)
  await applyTransition(client, partyId, 'Recruiting', participantRef)

  // 역할을 위에서 직접 채웠으므로 fillRole을 지나지 않는다 — 발신은 여기서 한다.
  // `selected`가 아니라 `enrolled`다: 뽑힌 것이 아니라 등록으로 선 자리다
  await enqueue(client, 'society.party.membership', pid('party', partyId), {
    partyPid: pid('party', partyId),
    participantPid: pid('participant', participantRef),
    roleKey: SOLO_ROLE_KEY,
    action: 'joined',
    reason: 'enrolled',
  })

  return partyId
}

const loadParty = async (
  client: PoolClient,
  partyId: string,
): Promise<{ state: PartyState; channelId: string }> => {
  const { rows } = await client.query<{ state: PartyState; channel_id: string }>(
    `select p.state, c.id as channel_id
       from party p join channel c on c.party_id = p.id
      where p.id = $1
      for update of p`,
    [partyId],
  )
  const row = rows[0]
  if (!row) throw new DomainError('파티가 없다', 404)
  return { state: row.state, channelId: row.channel_id }
}

export const fillRole = async (
  partyId: string,
  roleKey: string,
  filledBy: string,
): Promise<void> =>
  transaction(async (client) => {
    const party = await loadParty(client, partyId)
    if (party.state !== 'Recruiting') {
      throw new DomainError('역할 충원은 Recruiting에서만 가능하다', 409)
    }

    const { rowCount } = await client.query(
      'update party_role set filled_by = $1 where party_id = $2 and role_key = $3',
      [filledBy, partyId, roleKey],
    )
    if (rowCount === 0) throw new DomainError('역할이 없다', 404)

    // 선발자가 파티 채널에 합류한다 (개발 기획서 F4)
    await joinChannel(party.channelId, 'person', filledBy, client)

    await enqueue(client, 'society.party.membership', pid('party', partyId), {
      partyPid: pid('party', partyId),
      participantPid: pid('participant', filledBy),
      roleKey,
      action: 'joined',
      reason: 'selected',
    })
  })

/**
 * `D-9` 체결 확인 — 채널 내 참여자별 명시적 확인이다.
 *
 * **`contractId`를 주면 그 계약에 대한 확인이고, 없으면 파티 단위 확인이다**
 * (9차 답변 `Q9-3` ⓐ). 종전에는 후자뿐이라 사람당 파티당 한 번이고 영구여서,
 * 그것을 고용이 보면 *"이 계약을 확인했는가"*가 아니라 **"언젠가 무언가를
 * 확인했는가"**가 됐다.
 *
 * **`Contracting → Executing` 게이트는 파티 단위 확인을 그대로 본다.** 그 전이가
 * 계약 등록을 요구해야 하는지는 정해지지 않았고, 여기서 바꾸면 코드가 그것을
 * 먼저 주장하는 셈이다.
 */
/**
 * 파티 이름을 정한다 — 주관자 확정(2026-08-24).
 *
 * *"Guild에서 파티명을 정함"*의 **Guild는 화면이지 참가자가 아니다**
 * (*"길드는 앱 및 기능 이름이지 참가자가 아니다. **파티도 사용자들의 집합이다**"*).
 * 그래서 **정하는 것은 그 집합의 사용자**이고, society는 길드를 참조하지 않는다.
 *
 * **역할 보유자만 정한다.** `confirm`·`transition`이 쓰는 것과 같은 판정이다 —
 * 이름은 그 방에 있는 사람들이 서로를 부르는 말이므로, **밖에서 붙일 것이 아니다.**
 *
 * **지우는 경로는 두지 않는다.** 비우면 이름이 사라지는 것이 아니라
 * **한 사람일 때만 닉네임으로 돌아가고 여럿이면 이름 없는 방이 된다** — 그 상태를
 * 사용자가 의도할 이유가 없고, 필요해지면 그때 연다.
 */
export const setPartyTitle = async (
  partyId: string,
  title: string,
  participantRef: string,
): Promise<void> =>
  transaction(async (client) => {
    await loadParty(client, partyId)

    const { rowCount } = await client.query(
      'select 1 from party_role where party_id = $1 and filled_by = $2',
      [partyId, participantRef],
    )
    if (rowCount === 0) throw new DomainError('역할 보유자가 아니다', 403)

    await client.query('update party set title = $1 where id = $2', [title, partyId])
  })

export const confirm = async (
  partyId: string,
  participantRef: string,
  contractId?: string,
): Promise<void> =>
  transaction(async (client) => {
    const party = await loadParty(client, partyId)
    if (party.state !== 'Contracting') {
      throw new DomainError('체결 확인은 Contracting에서만 가능하다', 409)
    }

    const { rowCount } = await client.query(
      'select 1 from party_role where party_id = $1 and filled_by = $2',
      [partyId, participantRef],
    )
    if (rowCount === 0) throw new DomainError('역할 보유자가 아니다', 403)

    if (contractId) {
      // 견적서를 여기서 다시 보지 않는다 — *"견적을 보고 계약한다"*(주관자)이므로
      // **견적서 없는 고용 계약은 애초에 서지 않는다**(`registerContract`).
      // 확인이 덮는 세트는 계약이 선 순간 이미 정해져 있다
      const { rowCount: found } = await client.query(
        'select 1 from contract_ref where id = $1 and party_id = $2',
        [contractId, partyId],
      )
      if (found === 0) throw new DomainError('그 파티의 계약이 아니다', 400)
    }

    await client.query(
      `insert into party_confirmation (party_id, participant_ref, contract_id)
       values ($1, $2, $3) on conflict do nothing`,
      [partyId, participantRef, contractId ?? null],
    )
    await appendSystemMessage(
      client,
      party.channelId,
      'transition',
      contractId ? `${participantRef} 계약 ${contractId} 확인` : `${participantRef} 체결 확인`,
    )
  })

const assertGuard = async (
  client: PoolClient,
  partyId: string,
  from: PartyState,
  to: PartyState,
  evidence?: Evidence,
): Promise<void> => {
  // Draft → Recruiting은 M1에서 무판정 통과다. Policy Gate는 S-8(M2)에서 삽입한다.
  if (from === 'Recruiting' && to === 'Contracting') {
    const { rows } = await client.query<{ unfilled: string }>(
      'select count(*) as unfilled from party_role where party_id = $1 and filled_by is null',
      [partyId],
    )
    if (Number(rows[0]?.unfilled) > 0) throw new DomainError('역할이 충원되지 않았다', 409)
  }

  if (from === 'Contracting' && to === 'Executing') {
    const { rows } = await client.query<{ pending: string }>(
      `select count(*) as pending
         from party_role r
    left join party_confirmation c
           on c.party_id = r.party_id and c.participant_ref = r.filled_by
          and c.contract_id is null
        where r.party_id = $1 and c.participant_ref is null`,
      [partyId],
    )
    if (Number(rows[0]?.pending) > 0) throw new DomainError('전 참여자의 확인이 없다', 409)
  }

  // 인간이 외부 채널에서 실행한 확인 증적이 제출되어야 전이한다
  if (from === 'Settling' && to === 'Completed' && !evidence) {
    throw new DomainError('정산 실행 확인 증적이 필요하다', 409)
  }

  /**
   * **개인 파티는 끝나지 않는다** (8차 답변 Q8-4).
   *
   * 솔로 파티가 곧 그 사람이므로, 종단 상태로 가면 **그 사람의 잔고가 갇힌다** —
   * `ALLOWED_TRANSITIONS`의 종단 상태는 나가는 전이가 없어 **영구**이고, 푸는
   * 방법은 스키마를 손대는 것뿐이다. **계정을 끝내는 경로는 파기(`S-3`)이지
   * 파티 전이가 아니다.**
   *
   * 파티가 *"목표를 수행하는 활동 단위"*이고 개인은 지속하므로, 같은 표·같은
   * FSM을 쓰되 끝나지 않는 것이 개인의 성질이다.
   */
  if (TERMINAL_STATES.includes(to)) {
    const { rowCount } = await client.query(
      'select 1 from party_role where party_id = $1 and role_key = $2',
      [partyId, SOLO_ROLE_KEY],
    )
    if (rowCount) {
      throw new DomainError('개인 파티는 종단 상태로 가지 않는다 — 계정 종료는 파기 경로다', 409)
    }
  }
}

/** 나가는 전이가 없는 상태. 여기 들어가면 되돌릴 수 없다 */
export const TERMINAL_STATES: PartyState[] = ['Completed', 'Cancelled']

/**
 * **끝난 파티에는 새 비용을 붙이지 않는다** (8차 답변 Q8-4 ③).
 *
 * 정산이 끝난 뒤에 비용이 생기면 기여도 산식(`PB-2`)의 입력이 **사후에 바뀐다.**
 * 부담 파티(`G-8`)와 고용이 같은 자리에서 이것을 본다.
 */
export const assertSpendable = async (client: PoolClient, partyId: string): Promise<void> => {
  const { rows } = await client.query<{ state: PartyState }>(
    'select state from party where id = $1',
    [partyId],
  )
  const state = rows[0]?.state
  if (!state) throw new DomainError('파티가 없다', 404)
  if (TERMINAL_STATES.includes(state)) {
    throw new DomainError(`${state} 파티에는 새 비용을 붙이지 않는다`, 409)
  }
}

/**
 * 정책 게이트를 전이 트랜잭션 **밖에서** 먼저 돌린다 (S-8).
 * 거부되면 전이 트랜잭션은 롤백되는데, 판정 기록이 그 안에 있으면 함께
 * 사라져 "판정 기록이 남는다"가 성립하지 않는다.
 *
 * 상태 기계가 애초에 막는 전이는 판정 대상이 아니다 — 그건 정책이 아니라
 * 구조의 문제다. 전이 트랜잭션이 파티 행을 잠그고 상태를 다시 확인하므로
 * 판정과 적용 사이에 상태가 바뀌면 거기서 걸린다.
 */
const runGate = async (partyId: string, to: PartyState): Promise<void> => {
  const { rows } = await pool.query<{ state: PartyState }>(
    'select state from party where id = $1',
    [partyId],
  )
  const from = rows[0]?.state
  if (!from || !ALLOWED_TRANSITIONS[from].includes(to)) return

  const decision = await transaction((client) => evaluateTransition(client, partyId, from, to))
  if (decision.allowed) return

  const reasons = decision.findings
    .filter((finding) => !finding.passed)
    .map((finding) => `${finding.rule}(${finding.detail})`)
    .join(', ')
  throw new DomainError(`정책 게이트가 전이를 막았다 — ${reasons}`, 409)
}

/**
 * `Evaluating → Settling`에 붙는 평가 집계 1건.
 *
 * 종전에는 `submitEvaluation`이 제출마다 `evaluatorPid`·`subjectPid`·`score`를 실어
 * 보냈는데, terra 계약은 **집계 형태이고 참여자 ID를 아예 받지 않는다**(terra 2차 답변
 * R-1). 허용되지 않은 키를 보내고 필수 키를 빠뜨려 **모든 평가 이벤트가 거부되고 있었다.**
 *
 * `expectedCount`는 **평가해야 할 사람 수**다 — 역할 보유자 n명이면 n이고,
 * 상호평가가 성립하지 않는 n<2에서는 0이다. 참여율은 파티별 비율의 평균이 아니라
 * 합의 비이므로(terra `evaluation.participation_rate`) 0인 파티가 비율을 흔들지 않는다.
 */
const enqueueEvaluationSummary = async (
  client: PoolClient,
  partyId: string,
  channelId: string,
): Promise<void> => {
  const { rows } = await client.query<{ score: number; evaluator_ref: string }>(
    'select score, evaluator_ref from evaluation where party_id = $1 order by score',
    [partyId],
  )
  const { rows: holders } = await client.query<{ count: string }>(
    'select count(*) as count from party_role where party_id = $1 and filled_by is not null',
    [partyId],
  )
  const holderCount = Number(holders[0]?.count ?? 0)

  const evaluatorCount = new Set(rows.map((row) => row.evaluator_ref)).size
  const expectedCount = holderCount < 2 ? 0 : holderCount

  await enqueue(client, 'society.evaluation.completed', pid('party', partyId), {
    partyPid: pid('party', partyId),
    scores: rows.map((row) => row.score),
    evaluatorCount,
    expectedCount,
  })

  // **침묵을 없앤다**(IR-2 §4). 평가 0건에도 전이가 열리므로 솔로 파티는
  // 아무 흔적 없이 지나갔다. 막지 않는 이유는 막으면 아무도 평가하지 않을 때
  // 파티가 Evaluating에 갇히고 빠져나올 길이 없기 때문이다 — 대신 무슨 일이
  // 있었는지를 방에 남긴다. terra는 위 두 수로 이미 본다
  await appendSystemMessage(
    client,
    channelId,
    'transition',
    expectedCount === 0
      ? '상호평가 대상이 아니다 — 역할 보유자가 2명 미만이다'
      : `상호평가 ${evaluatorCount}/${expectedCount}명 제출`,
  )
}

/**
 * 전이의 트랜잭션 내부. **부르는 쪽이 트랜잭션을 준다.**
 *
 * 떼어 낸 이유는 솔로 파티가 `Draft`에서 태어나 등록과 같은 트랜잭션에서
 * `Recruiting`으로 가야 하기 때문이다 — `transition()`은 자기 트랜잭션을 열고
 * 게이트를 그 밖에서 돌리므로 아직 커밋되지 않은 파티를 보지 못한다.
 */
const applyTransition = async (
  client: PoolClient,
  partyId: string,
  to: PartyState,
  actorRef: string,
  evidence?: Evidence,
): Promise<{ from: PartyState; to: PartyState; message: Message }> => {
  {
    const party = await loadParty(client, partyId)
    const from = party.state

    if (!ALLOWED_TRANSITIONS[from].includes(to)) {
      throw new DomainError(`${from} → ${to} 전이는 허용되지 않는다`, 409)
    }
    await assertGuard(client, partyId, from, to, evidence)

    const message = await appendSystemMessage(
      client,
      party.channelId,
      'transition',
      `${from} → ${to}`,
    )
    await client.query(
      `insert into transition_event
         (id, party_id, from_state, to_state, evidence_ref, evidence_hash, message_id, actor_ref)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        randomUUID(),
        partyId,
        from,
        to,
        evidence?.ref ?? null,
        evidence?.hash ?? null,
        message.id,
        actorRef,
      ],
    )
    await client.query('update party set state = $1 where id = $2', [to, partyId])

    // 전이 기록과 Outbox 적재가 같은 트랜잭션이다 (아키텍처 §3)
    const { rows } = await client.query<{ role_count: string }>(
      'select count(*) as role_count from party_role where party_id = $1',
      [partyId],
    )
    await enqueue(client, 'society.party.transition', pid('party', partyId), {
      partyPid: pid('party', partyId),
      from,
      to,
      roleCount: Number(rows[0]?.role_count ?? 0),
      evidenceAttached: evidence !== undefined,
    })

    // 평가는 닫힐 때 한 번 집계로 나간다 — 제출마다가 아니다.
    // terra 계약이 집계 형태이고 평가자·피평가자 ID를 받지 않는다(terra 2차 답변 R-1)
    if (from === 'Evaluating' && to === 'Settling') {
      await enqueueEvaluationSummary(client, partyId, party.channelId)
    }

    // **넣은 줄을 함께 돌려준다.** Hub가 이 메시지를 화면에 밀어야 하는데,
    // 자리를 안 알려 주면 **방 전체를 읽어 끝줄을 집는 수밖에 없다**
    return { from, to, message }
  }
}

export const transition = async (
  partyId: string,
  to: PartyState,
  actorRef: string,
  evidence?: Evidence,
): Promise<{ from: PartyState; to: PartyState; message: Message }> => {
  await runGate(partyId, to)
  return transaction((client) => applyTransition(client, partyId, to, actorRef, evidence))
}

export type PartyView = {
  id: string
  state: PartyState
  channelId: string
  /**
   * `roleKey`는 계약값(terra 형식 슬러그)이고 `label`이 화면에 나갈 이름이다.
   * **라벨이 없으면 키를 그대로 담으므로 `null`이 아니다** — 응답에 나가는 값을
   * 타입이 모르면 읽는 쪽이 캐스팅해야 한다
   */
  roles: { roleKey: string; label: string; filledBy: string | null }[]
}

export const getParty = async (partyId: string): Promise<PartyView> => {
  const { rows } = await pool.query<{ state: PartyState; channel_id: string }>(
    'select p.state, c.id as channel_id from party p join channel c on c.party_id = p.id where p.id = $1',
    [partyId],
  )
  const party = rows[0]
  if (!party) throw new DomainError('파티가 없다', 404)

  const roles = await pool.query<{ role_key: string; label: string | null; filled_by: string | null }>(
    'select role_key, label, filled_by from party_role where party_id = $1 order by role_key',
    [partyId],
  )

  return {
    id: partyId,
    state: party.state,
    channelId: party.channel_id,
    // 라벨이 없으면 키를 그대로 보인다 — 화면이 빈칸을 만나지 않게 한다.
    // 변환은 사실을 소유한 쪽이 한다(`V-4`)이므로 그 판정이 여기 있다
    roles: roles.rows.map((row) => ({
      roleKey: row.role_key,
      label: row.label ?? row.role_key,
      filledBy: row.filled_by,
    })),
  }
}

export type TransitionRecord = {
  from: PartyState
  to: PartyState
  evidence: Evidence | null
  messageId: string
  actorRef: string | null
  occurredAt: Date
}

export const listTransitions = async (partyId: string): Promise<TransitionRecord[]> => {
  const { rows } = await pool.query<{
    from_state: PartyState
    to_state: PartyState
    evidence_ref: string | null
    evidence_hash: string | null
    message_id: string
    actor_ref: string | null
    occurred_at: Date
  }>(
    `select from_state, to_state, evidence_ref, evidence_hash, message_id, actor_ref, occurred_at
       from transition_event where party_id = $1 order by occurred_at, id`,
    [partyId],
  )

  return rows.map((row) => ({
    from: row.from_state,
    to: row.to_state,
    evidence:
      row.evidence_ref && row.evidence_hash
        ? { ref: row.evidence_ref, hash: row.evidence_hash }
        : null,
    messageId: row.message_id,
    actorRef: row.actor_ref,
    occurredAt: row.occurred_at,
  }))
}

/** society 자신의 방이 쓰는 요약 — 방 하나에 담을 만큼만 든다. */
export type PartyCard = {
  id: string
  title: string | null
  state: PartyState
  /** 아직 사람이 없는 역할. **`C0`에서 여기로 들어간다.** */
  openRoles: { roleKey: string; label: string }[]
  filledCount: number
  roleCount: number
}

/**
 * 그 사람이 든 파티들.
 *
 * **`party_role.filled_by`가 소속의 정본이다** — 채널 구성원으로 세면 고용된
 * 에이전트까지 섞이고, 그것은 파티의 사람이 아니다.
 */
export const listMyParties = async (participantId: string): Promise<PartyCard[]> =>
  listPartyCards(
    `select distinct p.id from party p
       join party_role r on r.party_id = p.id
      where r.filled_by = $1`,
    [participantId],
  )

/**
 * 들어갈 수 있는 파티 — **빈 역할이 있고 아직 내가 없는 것.**
 *
 * `Recruiting`으로 좁힌다: `fillRole`이 그 상태에서만 열린다. 다른 상태의
 * 파티를 목록에 내면 **누르면 반드시 409인 버튼**을 그리는 셈이다.
 *
 * **사람을 찾지 않는다**(주관자 확정). 파티가 목록에 서고 사람이 그 자리에
 * 들어간다 — 그 반대가 아니다. 그래서 이 표면에는 사람 이름이 없다.
 */
export const listOpenParties = async (
  participantId: string,
  /**
   * 최대 몇 개까지. **한 개 더 받아 온다** — 부르는 쪽이 «더 있다»를 말할 수
   * 있어야 한다. 조용히 자르면 화면이 «이게 전부»로 읽힌다.
   */
  limit = 5,
): Promise<PartyCard[]> =>
  listPartyCards(
    `select distinct p.id from party p
       join party_role r on r.party_id = p.id
      where p.state = 'Recruiting'
        and r.filled_by is null
        and not exists (
          select 1 from party_role mine
           where mine.party_id = p.id and mine.filled_by = $1
        )`,
    [participantId],
    limit + 1,
  )

const listPartyCards = async (
  where: string,
  params: unknown[],
  limit?: number,
): Promise<PartyCard[]> => {
  const { rows } = await pool.query<{
    id: string
    title: string | null
    state: PartyState
    roles: { roleKey: string; label: string; filledBy: string | null }[] | null
  }>(
    `select p.id, p.title, p.state,
            (select json_agg(json_build_object(
                      'roleKey', r.role_key,
                      'label', coalesce(r.label, r.role_key),
                      'filledBy', r.filled_by) order by r.role_key)
               from party_role r where r.party_id = p.id) as roles
       from party p
      where p.id in (${where})
      order by p.created_at desc, p.id
      ${limit === undefined ? '' : `limit ${Number(limit)}`}`,
    params,
  )

  return rows.map((row) => {
    const roles = row.roles ?? []
    return {
      id: row.id,
      title: row.title,
      state: row.state,
      openRoles: roles
        .filter((role) => role.filledBy === null)
        .map(({ roleKey, label }) => ({ roleKey, label })),
      filledCount: roles.filter((role) => role.filledBy !== null).length,
      roleCount: roles.length,
    }
  })
}

/**
 * **내가 아직 확인하지 않은 이 파티의 계약.**
 *
 * 고용은 *"역할 보유자 전원이 그 계약을 확인"*해야 열린다(`hire`). 그런데
 * **계약이 생겼다는 사실이 다른 사람 화면에 뜨는 경로가 없었다** — 만든 사람만
 * 알고, 나머지는 모르고, 고용은 영영 409였다. 이 조회가 그 자리다.
 *
 * **`Contracting`으로 좁힌다.** `confirm`이 그 상태에서만 열리므로, 다른
 * 상태에서 목록에 내면 **누르면 반드시 409인 버튼**을 그리는 셈이다.
 *
 * **역할 보유자가 아니면 빈 목록이다** — 확인은 역할 보유자의 것이고,
 * 그 판정은 `confirm`이 다시 한다. 여기서 거르는 것은 «보여줄 것»을 고르는
 * 일이지 권한 판정이 아니다.
 */
export type PendingConfirmation = {
  contractId: string
  agentRef: string | null
  agentName: string | null
  unitPrice: number | null
  /** 계약서 참조·해시. **견적서와 함께 한 카드에 낸다**(주관자 확정). */
  documentRef: string
  documentHash: string
  quoteRef: string | null
  quoteHash: string | null
}

export const listPendingConfirmations = async (
  partyId: string,
  participantId: string,
): Promise<PendingConfirmation[]> => {
  const { rows } = await pool.query<{
    id: string
    agent_ref: string | null
    agent_name: string | null
    unit_price: number | null
    document_ref: string
    document_hash: string
    quote_ref: string | null
    quote_hash: string | null
  }>(
    // **견적서를 함께 읽는다.** 확인하는 사람이 «무엇에 동의하는가»를 보려면
    // 계약서만으로는 부족하다 — 값이 어디서 왔는지가 견적서에 있다.
    `select c.id, c.agent_ref, a.display_name as agent_name, c.unit_price,
            c.document_ref, c.document_hash, q.quote_ref, q.quote_hash
       from contract_ref c
       join party p on p.id = c.party_id and p.state = 'Contracting'
       left join contract_quote q on q.contract_id = c.id
       left join participant a on a.id::text = c.agent_ref
      where c.party_id = $1
        and exists (
          select 1 from party_role r
           where r.party_id = c.party_id and r.filled_by = $2
        )
        and not exists (
          select 1 from party_confirmation f
           where f.party_id = c.party_id and f.participant_ref = $2
             and f.contract_id = c.id
        )
      order by c.created_at, c.id`,
    [partyId, participantId],
  )
  return rows.map((row) => ({
    contractId: row.id,
    agentRef: row.agent_ref,
    agentName: row.agent_name,
    unitPrice: row.unit_price,
    documentRef: row.document_ref,
    documentHash: row.document_hash,
    quoteRef: row.quote_ref,
    quoteHash: row.quote_hash,
  }))
}
