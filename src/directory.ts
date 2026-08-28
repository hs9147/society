import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { config } from './config.js'
import { pool, transaction } from './db.js'
import { DomainError } from './errors.js'
import { joinChannel, openChannel } from './messaging.js'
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
 * (결정서 §9.4-4).
 *
 * **`IR-11` ② — `resolve` 호출로 바꾸지 않는다. 고정 목록을 유지한다.** 이 주석은
 * 원래 "등재 후에는 바뀐다"고 적어 뒀지만, 그 뒤 [`R-4` 회신](https://github.com/hs9147/chofam/blob/main/docs/society-answer-10.md)이
 * *"과금 경로가 외부 조회에 의존하게 된다"*를 기각 사유로 썼다 — **같은 논리가 여기도
 * 걸린다.** 매 자문마다 `resolve`를 부르면 자체 서버가 GCP 왕복에 그만큼 묶이고,
 * ANS가 잠깐 흔들리면 endpoint 조회부터 막힌다. `IR-11`이 실제로 고친 것은 **이름**
 * (`*.chofam.ans` → 등재된 ANS 이름)이지 조회 경로가 아니다 — `ROUTES`·
 * `CONSULT_SHAPES`와 이 함수의 키가 등재 이름으로 맞춰졌으면 그것으로 이음매가
 * 닫힌다. `ANS` 경로로 전환하는 결정은 별도다(`D-15(ANS)`).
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
    if (row.kind === 'person') {
      await createSoloParty(client, row.id)
      await openDefaultChannels(client, row.id)
    }

    return toParticipant(row)
  })
}

/**
 * 그 사람의 **기본 채널** — 등재된 에이전트마다 `C3` 하나.
 *
 * **파티가 선택되지 않은 상태가 이 자리다**(주관자 확정). 메뉴는 «내가 속한 채널»이고
 * (`listMyChannels`), 파티에 들기 전에도 사람은 어딘가에 있어야 한다 — 종전에는
 * 솔로 파티 `C1` 하나뿐이라 **파티를 고르지 않으면 갈 곳이 없었다.**
 *
 * **목록을 박아 두지 않는다.** «에이전트마다 하나»가 규칙이고, 넷이라는 수는 지금
 * Directory에 넷이 등재돼 있다는 사실일 뿐이다. 표를 들면 에이전트가 늘 때 두 곳이
 * 갈린다 — `AGENT_ENDPOINTS`가 이미 그 목록의 자리다.
 *
 * **이름은 저절로 붙는다.** `labelOf`가 *«에이전트가 하나면 그 이름»*을 이미 갖고
 * 있어(`planner.ts`) 여기서 라벨을 짓지 않는다 — 표면이 사용자 언어를 만들지
 * 않는다는 `V-4`가 여기서도 그대로다.
 *
 * **이미 등록된 사람에게는 소급되지 않는다.** 등록 시점에 없던 에이전트도 마찬가지다 —
 * 채우는 절차는 배포 문서에 있다(멱등한 SQL 한 조각이다).
 */
const openDefaultChannels = async (client: PoolClient, personId: string): Promise<void> => {
  const { rows } = await client.query<{ id: string }>(
    "select id from participant where kind = 'agent' order by ans_name",
  )
  for (const agent of rows) {
    const channelId = await openChannel('C3', client)
    await joinChannel(channelId, 'person', personId, client)
    await joinChannel(channelId, 'agent', agent.id, client)
  }

  // **길드 방은 만들지 않고 들어간다.** 하나뿐이고 모두가 있는 방이라
  // (`027_guild_channel.sql`), 사람마다 열면 그것은 모집단이 아니라 개인 서랍이다.
  // 없으면 넘어간다 — 마이그레이션이 아직 안 돈 배포에서도 등록은 되어야 한다
  const { rows: guild } = await client.query<{ id: string }>(
    "select id from channel where kind = 'C4' limit 1",
  )
  const guildChannel = guild[0]
  if (guildChannel !== undefined) await joinChannel(guildChannel.id, 'person', personId, client)

  // **society 자신의 방도 같다** — 하나뿐이고 모두가 들어간다
  // (`030_society_channel.sql`). 여기서 파티가 생기고 사람이 차므로,
  // **등록한 사람이 가장 먼저 들어가야 하는 방**이다.
  const { rows: home } = await client.query<{ id: string }>(
    "select id from channel where kind = 'C0' limit 1",
  )
  const homeChannel = home[0]
  if (homeChannel !== undefined) await joinChannel(homeChannel.id, 'person', personId, client)
}

/**
 * 그 신원에 이미 이어진 참여자. 없으면 `undefined`다.
 *
 * `resolveActor`와 다른 자리다 — 그쪽은 **없으면 던진다**(연결이 전제인
 * 경로들이 쓴다). 여기는 «있으면 그것, 없으면 만든다»를 판단하려는 쪽이
 * 부르므로 없음이 오류가 아니다.
 */
export const findByIdentity = async (identity: {
  issuer: string
  subject: string
}): Promise<Participant | undefined> => {
  const { rows } = await pool.query<ParticipantRow>(
    `select p.id, p.kind, p.display_name, p.org_ref, p.profile_ref, p.ans_name, p.trust_tier
       from identity i
       join participant p on p.id = i.participant_id
      where i.issuer = $1 and i.subject = $2`,
    [identity.issuer, identity.subject],
  )
  const row = rows[0]
  return row ? toParticipant(row) : undefined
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

/**
 * `(에이전트, mode)` 가격 등재 — **주관자 확정 *"가격은 에이전트에 등재"***.
 *
 * **Directory가 자리다**(`S-6` — *"Directory가 참여자를 소유한다"*). 집행하는 곳과
 * 등재하는 곳이 같으면 **읽으러 나갈 일이 없다** — 1차가 *"ANS를 런타임 경로로
 * 쓰지 않는다"*(설계 §11.4)로 정한 것과 맞는다.
 *
 * **카드의 `unitPrice`는 호가로 남는다.** 카드는 내거는 값, 등재는 집행하는
 * 값이다 — 둘이 같은 사실을 말하지 않으므로 어긋날 것이 없다(`V-1`).
 *
 * **값은 팸이다**(`AP-4`). 정수이고, `R-3`(가격이 바뀌는 절차)이 이 표 위에 온다.
 */
export const registerPrice = async (
  agentRef: string,
  mode: string,
  unitPrice: number,
  registeredBy: string,
): Promise<void> => {
  if (!Number.isInteger(unitPrice) || unitPrice <= 0) {
    throw new DomainError('단가는 양의 정수(팸)다', 400)
  }

  const { rows } = await pool.query<{ kind: string }>('select kind from participant where id = $1', [
    agentRef,
  ])
  const participant = rows[0]
  if (!participant) throw new DomainError('Directory에 없는 참여자다', 404)
  // 과금은 **에이전트로 불린 몫**만이다(주관자 경계 확정) — mentor 구독과
  // ethos 크레딧은 자체 앱 사용자용이고 society 원장을 지나지 않는다
  if (participant.kind !== 'agent') throw new DomainError('에이전트가 아니다', 400)

  // 값이 바뀌면 덮는다. **이력은 `R-3`이 정해질 때 온다** — 지금 이력 표를
  // 미리 세우면 어떻게 바꾸는지 정해지기 전에 그 모양이 굳는다
  await pool.query(
    `insert into agent_price (agent_ref, mode, unit_price, registered_by)
     values ($1, $2, $3, $4)
     on conflict (agent_ref, mode)
     do update set unit_price = excluded.unit_price,
                   registered_by = excluded.registered_by,
                   registered_at = now()`,
    [agentRef, mode, unitPrice, registeredBy],
  )
}

/**
 * 그 에이전트가 파는 것 한 줄 — **견적서가 이것들의 표다**(주관자 확정).
 */
export type AgentPrice = { mode: string; unitPrice: number; registeredAt: string }

/**
 * 계약할 수 있는 에이전트 — **단가가 등재된 것만.**
 *
 * 계약에는 단가가 필수다(`hire`가 없으면 409). 등재되지 않은 에이전트를
 * 목록에 내면 **보이는데 안 되는 버튼**이 되고, 사람이 그것을 눌러 봐야 안다.
 *
 * **인위적 상한을 두지 않는다** — 목록의 크기는 운영자가 등재한 만큼이고,
 * 그것이 자연스러운 경계다.
 */
export type ScoutEntry = {
  agentRef: string
  displayName: string
  mode: string
  unitPrice: number
  registeredAt: string
}

export const listScoutable = async (): Promise<ScoutEntry[]> => {
  const { rows } = await pool.query<{
    agent_ref: string
    display_name: string
    mode: string
    unit_price: number
    registered_at: Date
  }>(
    `select a.agent_ref, p.display_name, a.mode, a.unit_price, a.registered_at
       from agent_price a
       join participant p on p.id = a.agent_ref and p.kind = 'agent'
      order by p.display_name, a.mode`,
  )
  return rows.map((row) => ({
    agentRef: row.agent_ref,
    displayName: row.display_name,
    mode: row.mode,
    unitPrice: Number(row.unit_price),
    registeredAt: row.registered_at.toISOString(),
  }))
}

export const listPrices = async (agentRef: string): Promise<AgentPrice[]> => {
  const { rows } = await pool.query<{ mode: string; unit_price: number; registered_at: Date }>(
    'select mode, unit_price, registered_at from agent_price where agent_ref = $1 order by mode',
    [agentRef],
  )
  return rows.map((row) => ({
    mode: row.mode,
    unitPrice: Number(row.unit_price),
    // **견적서가 이 값을 든다** — 무엇을 보고 계약했는지가 그 시각이다.
    registeredAt: row.registered_at.toISOString(),
  }))
}
