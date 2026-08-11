import { randomUUID } from 'node:crypto'
import { config } from './config.js'
import { pool, transaction } from './db.js'
import { DomainError } from './errors.js'
import { createSoloParty } from './party.js'

/**
 * S-6 Directory — 참여자를 소유한다. 에이전트는 참여자의 한 종류이며
 * 별도 레지스트리를 두지 않는다 (D-10).
 *
 * Directory가 보유하지 않는 것:
 * - 회원 저장소의 상세 데이터 (I-2) — 소속·프로파일은 참조 색인일 뿐이다
 * - Agent Card URL·endpoint — ANS 이름만 갖고 해석은 밖에 맡긴다
 *
 * `agent.id`·`version`은 카드에서 읽는다. society가 부여하는 것은
 * `trustTier`뿐이다 — ANS는 "믿을 만한가"를 답하지 않고 A2A에도 신뢰 등급
 * 개념이 없기 때문이다.
 */
export type ParticipantKind = 'person' | 'agent'

export type Participant = {
  id: string
  kind: ParticipantKind
  displayName: string
  orgRef: string | null
  profileRef: string | null
  ansName: string | null
  trustTier: string | null
}

export type RegisterInput = {
  kind: ParticipantKind
  displayName: string
  orgRef?: string
  profileRef?: string
  ansName?: string
  trustTier?: string
}

/**
 * 1차에는 endpoint를 배포 설정의 고정 목록으로 둔다 — ANS는 GCP에 있고
 * 1차는 자체 서버다. 고정 목록은 ANS 런타임 의존을 피하는 수단이기도 하다
 * (결정서 §9.4-4). ANS 등재 후에는 이 함수만 `resolve` 호출로 바뀐다.
 */
export const resolveEndpoint = (ansName: string): string => {
  const endpoint = config.agentEndpoints[ansName]
  if (!endpoint) throw new DomainError(`고정 목록에 ${ansName}의 endpoint가 없다`, 404)
  return endpoint
}

type ParticipantRow = {
  id: string
  kind: ParticipantKind
  display_name: string
  org_ref: string | null
  profile_ref: string | null
  ans_name: string | null
  trust_tier: string | null
}

const toParticipant = (row: ParticipantRow): Participant => ({
  id: row.id,
  kind: row.kind,
  displayName: row.display_name,
  orgRef: row.org_ref,
  profileRef: row.profile_ref,
  ansName: row.ans_name,
  trustTier: row.trust_tier,
})

export const register = async (input: RegisterInput): Promise<Participant> => {
  if (input.kind === 'agent' && (!input.ansName || !input.trustTier)) {
    throw new DomainError('에이전트는 ansName과 trustTier가 필요하다', 400)
  }
  if (input.kind === 'person' && (input.ansName || input.trustTier)) {
    throw new DomainError('사람에게는 ansName·trustTier를 두지 않는다', 400)
  }

  const id = randomUUID()
  return transaction(async (client) => {
    const { rows } = await client
      .query<ParticipantRow>(
        `insert into participant (id, kind, display_name, org_ref, profile_ref, ans_name, trust_tier)
       values ($1, $2, $3, $4, $5, $6, $7)
       returning id, kind, display_name, org_ref, profile_ref, ans_name, trust_tier`,
        [
          id,
          input.kind,
          input.displayName,
          input.orgRef ?? null,
          input.profileRef ?? null,
          input.ansName ?? null,
          input.trustTier ?? null,
        ],
      )
      .catch((error: { code?: string }) => {
        if (error.code === '23505') throw new DomainError('이미 등록된 ANS 이름이다', 409)
        throw error
      })

    const row = rows[0]
    if (!row) throw new DomainError('등록에 실패했다', 500)

    // 사람에게만 선다 — 에이전트는 역할을 채우지 않고 잔고도 갖지 않는다
    if (row.kind === 'person') await createSoloParty(client, row.id)

    return toParticipant(row)
  })
}

export const getParticipant = async (id: string): Promise<Participant> => {
  const { rows } = await pool.query<ParticipantRow>(
    'select id, kind, display_name, org_ref, profile_ref, ans_name, trust_tier from participant where id = $1',
    [id],
  )
  const row = rows[0]
  if (!row) throw new DomainError('참여자가 없다', 404)
  return toParticipant(row)
}

/** 에이전트 목록. endpoint는 저장된 값이 아니라 고정 목록에서 해석한 결과다 */
export const listAgents = async (): Promise<(Participant & { endpoint: string | null })[]> => {
  const { rows } = await pool.query<ParticipantRow>(
    "select id, kind, display_name, org_ref, profile_ref, ans_name, trust_tier from participant where kind = 'agent' order by ans_name",
  )

  return rows.map((row) => {
    const participant = toParticipant(row)
    let endpoint: string | null = null
    try {
      endpoint = participant.ansName ? resolveEndpoint(participant.ansName) : null
    } catch {
      endpoint = null
    }
    return { ...participant, endpoint }
  })
}
