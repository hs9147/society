import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { config } from './config.js'
import { pool, transaction } from './db.js'
import { verifyToken } from './auth.js'
import { findByIdentity, resolveEndpoint } from './directory.js'
import { DomainError } from './errors.js'
import type { ChannelKind } from './messaging.js'
import { enqueue } from './outbox.js'
import { SOLO_ROLE_KEY, assertSpendable } from './party.js'
import { pid } from './pseudonym.js'
import { uuidv5 } from './uuidv5.js'

/**
 * S-7 Agent Gateway — C3 자문의 A2A 클라이언트.
 *
 * **경계:** society 채널에서 출발한 자문만 다룬다. 외부 에이전트 간 호출을
 * 통과시키면 ANS 설계 §5.1이 금지한 중계자 지위가 된다.
 *
 * **하지 않는 것:** 에이전트 응답 내용을 변형하지 않는다. 출처·버전은
 * 본문에 섞지 않고 `consult`에 따로 남긴다 — 표기는 slime이 한다(I-1).
 */
export type ConsultState = 'working' | 'input-required' | 'completed' | 'failed' | 'safety-limited'

/**
 * 경로별 정책. **Directory의 데이터가 아니라 society가 소유하는 규칙이다.**
 *
 * mentor행이 서비스 신원인 이유는 사용자 토큰을 넘기면 mentor가 사용자를
 * 식별하게 되어 무프로파일링 경계가 깨지기 때문이다(결정서 §9.4-3).
 */
type Route = {
  identity: 'service' | 'delegated'
  deidentify: boolean
  /**
   * 본문 형태. **"하나의 봉투"는 없다** — 규격이 메시지 본문 형태를 정하지
   * 않고 각 카드가 선언하므로 상대마다 다르다(5차 답변 Q5-1).
   *
   * `text`  발화 텍스트 하나만 보낸다. 구조화 페이로드를 받는 자리가 없다
   * `data`  `{ skill, input }` 래퍼를 data part에 싣는다
   */
  wire: 'text' | 'data'
  /**
   * skill을 지목하는 자리. 없으면 이 상대는 skill을 쓰지 않는다.
   *
   * mentor가 본문에서 skill을 추측하지 않는 이유는 **skill마다 인가가 달라
   * 휴리스틱에 보안 결정을 넘기지 않기 위해서다**(5차 답변 보론).
   */
  skillIn?: 'metadata' | 'data'
}

/**
 * **방언이 셋이라는 것이 최종 상태다**(5차 답변 Q5-1 + 보론).
 * 세 상대 모두 코드에서 읽어 확인된 형태다.
 */
// IR-11 ① — 등재 전 임시 이름(`*.chofam.ans`)에서 등재된 ANS 이름으로 옮긴다.
// `INFRA-11`이 네 이름을 `registered`로 세웠다(2026-08-20).
const ROUTES: Record<string, Route> = {
  // text parts + params.metadata.skillId. 없으면 INVALID_PARAMS다
  'mentor.knowledge.v1': {
    identity: 'service',
    deidentify: true,
    wire: 'text',
    skillIn: 'metadata',
  },
  // parts[].kind가 z.literal('text')다 — data를 보내면 -32600이다
  'ethos.decision.v1': { identity: 'delegated', deidentify: false, wire: 'text' },
  'afo.finance.v1': { identity: 'delegated', deidentify: false, wire: 'data', skillIn: 'data' },
}

/**
 * D-16 ① — 에이전트는 **호명된 발화만** 본다.
 *
 * 방 전체를 보게 하는 안(②)은 mentor의 무프로파일링을 society가 완화하는
 * 형태라 I-3에 의해 society가 고를 수 있는 선택지가 아니었다. 전달 단위는
 * 멘션된 **그 발화 하나**이며, 필요한 맥락은 호명한 사람이 발화에 담는다.
 *
 * **C2(파티 간 채널)에도 같다** — A 파티의 에이전트는 B 파티의 발화를
 * 멘션 없이 보지 못한다. 적어 두지 않으면 M3에서 다시 열린다.
 */
export type ConsultRequest = {
  utterance: string
  channelKind: ChannelKind
  /** 비식별 경로에는 아예 없다. 나머지 경로도 가명이며 실명은 어디에도 없다 */
  participantPid?: string
  partyPid?: string
  /** `skill` 방언에서만. 카드의 skill id가 호출 키다 */
  skill?: string
  /**
   * `skill` 방언에서만 — skill이 구조화 입력을 요구할 때 호출자가 준다(예: afo
   * `settlement-draft`의 정산 요청). 없으면 발화·맥락이 input이 된다. 발화 표면이
   * 못 나르는 입력을 나르는 통로이며, D-16 ①(발화 하나)은 text 방언의 규칙이라
   * 여기 걸리지 않는다
   */
  input?: Record<string, unknown>
}

/** 방언에 맞는 A2A part를 만든다. `text`는 발화만 나가므로 식별자가 원천적으로 없다 */
const toParts = (route: Route, request: ConsultRequest): unknown[] => {
  if (route.wire === 'text') return [{ kind: 'text', text: request.utterance }]

  const { skill, utterance, input, ...context } = request
  return [{ kind: 'data', data: { skill, input: input ?? { utterance, ...context } } }]
}

/**
 * 재시도 창. **이 안에서 같은 방·같은 사람·같은 발화면 재시도로 본다** (G1).
 *
 * 창이 없으면 안 되는 이유: ethos의 멱등 키는 **만료가 없다**(차감 행의 수명
 * 전체). 창 없이 키를 뽑으면 한 달 뒤 같은 고민을 다시 꺼내는 것이 영구히
 * 옛 세션으로 돌아간다 — 그것은 재시도가 아니라 새 자문이다.
 *
 * 10분은 **실측이 아니라 첫 값이다**(6차 답변 Q6-1). 관측 후 조정한다.
 */
export const IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000

/**
 * 멱등 키 (G1) — 규격 v1.3 E4가 정한 자리는 `params.message.messageId`다.
 * **HTTP 헤더가 아니다.**
 *
 * 무엇을 "같은 요청"으로 볼지는 상대가 정할 수 없는 발신 측 지식이다.
 * `consultId`로는 안 된다 — 사용자가 화면에서 다시 누르면 새 행이 열려
 * 키가 매번 달라진다. 그래서 행이 아니라 **요청의 내용**에서 뽑는다.
 *
 * 창 경계에 걸친 재시도는 새 자문이 된다. 반대 방향(창을 키워 새 자문이
 * 재시도로 삼켜지는 것)이 훨씬 나쁘다 — 사용자는 답을 받았다고 믿는데
 * 옛 세션이 돌아온다.
 */
const idempotencyOf = (
  channelId: string,
  actorRef: string,
  utterance: string,
): { key: string; digest: string } => {
  // 발화는 손대지 않는다 — 앞뒤 공백 제거조차. "같은 발화"의 정의를 society가
  // 갖기 시작하면 어디서 멈출지가 다시 결정 사항이 된다. 재시도는 화면의
  // "다시 보내기"이므로 문자열이 그대로 온다 (7차 답변 Q7-5)
  const digest = createHash('sha256').update(utterance, 'utf8').digest('hex')
  const window = Math.floor(Date.now() / IDEMPOTENCY_WINDOW_MS)
  return { key: uuidv5(`${channelId}:${actorRef}:${digest}:${window}`), digest }
}

/** skill을 params에 싣는 상대(mentor)만 metadata를 갖는다 */
const toMetadata = (route: Route, request: ConsultRequest): object | undefined =>
  route.skillIn === 'metadata' ? { skillId: request.skill } : undefined

export type ConsultResult = {
  consultId: string
  taskId: string
  state: ConsultState
  /** 발의자에게만 보일 상세. 채널에는 싣지 않는다 (ethos 의무 1) */
  privateDetail?: string
  /** 채널에 게시된 메시지 id. 게시하지 않았으면 null */
  messageId: string | null
  /** 이 자문의 크레딧이 빠질 파티 (G-8). 응답에 실어 호출자가 확인하게 한다 */
  bearingPartyId: string
}

type ChannelFacts = { kind: ChannelKind; partyId: string | null }

const channelFacts = async (client: PoolClient, channelId: string): Promise<ChannelFacts> => {
  const { rows } = await client.query<{ kind: ChannelKind; party_id: string | null }>(
    'select kind, party_id from channel where id = $1',
    [channelId],
  )
  const row = rows[0]
  if (!row) throw new DomainError('채널이 없다', 404)
  return { kind: row.kind, partyId: row.party_id }
}

const requireMember = async (
  client: PoolClient,
  channelId: string,
  memberRef: string,
): Promise<void> => {
  const { rowCount } = await client.query(
    'select 1 from channel_member where channel_id = $1 and member_ref = $2 and left_at is null',
    [channelId, memberRef],
  )
  if (rowCount === 0) throw new DomainError('채널 구성원이 아니다', 403)
}

/** 에이전트도 Directory 참여자다 — 메시지 작성자로 남는 것은 그 참여자 id다 */
const requireAgent = async (client: PoolClient, ansName: string): Promise<string> => {
  const { rows } = await client.query<{ id: string }>(
    "select id from participant where kind = 'agent' and ans_name = $1",
    [ansName],
  )
  const id = rows[0]?.id
  if (!id) throw new DomainError('Directory에 없는 에이전트다', 404)
  return id
}

const routeFor = (ansName: string): Route => {
  const route = ROUTES[ansName]
  if (!route) throw new DomainError(`${ansName}의 호출 정책이 없다`, 400)
  return route
}

/**
 * 서비스 신원은 배포 설정의 공유 비밀이고, 사용자 대리는 호출자가 준 토큰이다.
 * 대리 경로에 토큰이 없으면 부르지 않는다 — 신원 없이 사용자를 대리할 수 없다.
 *
 * **대리 토큰은 society로 온 토큰과 다른 것이다.** `aud` 축을 가른 뒤로 상대는
 * 자기 이름이 실린 토큰만 받는다(`ethos.decision.v1`·`afo.finance.v1`). 종전에는
 * 요청의 토큰을 그대로 넘겼고 그것은 `aud: society`라 **상대가 «대상이 다르다»로
 * 거절한다** — 축을 가르기 전에 맞던 코드가 조용히 낡은 자리다.
 *
 * **society가 대신 발급받지 않는다.** 그러려면 발급자가 society에게 «아무 사용자나
 * 대리하라»를 허용해야 하고, 그 신뢰는 이 기능이 요구하는 것보다 훨씬 크다.
 * 화면이 상대별 토큰을 받아 함께 보낸다 — 짧고, 그 요청에만 쓰인다.
 */
/**
 * 그 대리 토큰이 **정말 이 사람의 것인가.**
 *
 * 안 보면 남의 토큰을 실어 그 사람으로 자문을 열 수 있고, 그때 **비용과 증적은
 * 발의자에게 붙는다** — 원장과 감사가 서로 다른 사람을 가리키는 상태가 만들어진다.
 *
 * 대상까지 함께 본다. 상대의 이름으로 검증하므로 **`aud`가 다른 토큰은 여기서
 * 걸린다** — 상대에게 보내 거절당하는 것보다 앞이고, 사유가 또렷하다.
 */
/**
 * 사람이 방에서 쓴 것을 그 상대에게 보낸다 — **같은 경로에 `PUT`**(규격 §3.1).
 *
 * **읽는 곳과 쓰는 곳이 같다.** 경로를 따로 선언하면 둘이 어긋날 자리가 생기고,
 * 그때 «읽히는데 저장이 안 된다»가 난다.
 *
 * **방향은 카드가 정하지 못한다.** 경로는 카드를 읽은 오리진에 붙고 절대 URL은
 * 거부되므로(`readCard`), 사람이 쓴 글도 대리 토큰도 **그 상대 밖으로 나가지
 * 않는다.**
 *
 * 실패해도 던지지 않는다 — 부르는 쪽이 이어서 재계획하고, **상대가 거절했으면
 * 그 사유가 다음 화면의 `text`로 온다.** 여기서 던지면 화면이 아무것도 못 받는다.
 */
export const submitToSurface = async (
  ansName: string,
  delegatedToken: string,
  input: string,
): Promise<void> => {
  const endpoint = config.agentEndpoints[ansName]
  if (endpoint === undefined) return
  const card = await readCard(endpoint).catch(() => null)
  if (card?.surfacePath == null || card.surfaceAuth !== 'delegated') return

  const origin = (() => {
    try {
      return new URL(endpoint).origin
    } catch {
      return null
    }
  })()
  if (origin === null) return

  await fetch(`${origin}${card.surfacePath}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${delegatedToken}` },
    body: input,
    signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
  }).catch(() => undefined)
}

/**
 * 제출은 읽기보다 넉넉히 준다. 읽기는 **없으면 조각만 빠지지만**, 제출은 사람이
 * 쓴 것이라 잃으면 다시 써야 한다.
 */
const SUBMIT_TIMEOUT_MS = 10_000

export const assertDelegate = async (
  ansName: string,
  delegatedToken: string,
  participantRef: string,
): Promise<void> => {
  const identity = await verifyToken(delegatedToken, ansName).catch(() => {
    throw new DomainError(`대리 토큰이 ${ansName}의 것이 아니다`, 401)
  })
  const owner = await findByIdentity(identity)
  if (owner?.id !== participantRef) {
    throw new DomainError('대리 토큰의 주인이 요청자와 다르다', 403)
  }
}

const credentialFor = (route: Route, delegatedToken?: string): string => {
  if (route.identity === 'service') {
    const token = config.agentServiceToken
    if (!token) throw new DomainError('서비스 신원 토큰이 설정되지 않았다', 503)
    return token
  }
  if (!delegatedToken) throw new DomainError('사용자 대리 경로에는 그 상대의 토큰이 필요하다', 401)
  return delegatedToken
}

/**
 * 부담 파티 — 이 자문의 크레딧이 어느 파티에서 빠지는가 (`G-8`).
 *
 * **다중 소속이 가능하므로 "그 사람의 파티"가 유일하지 않다.** 규칙 셋:
 *
 * ① **채널에 파티가 있으면 그 파티다**(C1). 다른 파티를 지정하면 거부한다 —
 *    파티 채널의 자문은 그 파티의 것이다.
 * ② **없으면 발의자가 명시한다. 명시하지 않으면 발의자의 솔로 파티가 낸다.**
 *    society가 소속 중에서 골라 주지 않는다 — 그것은 채널 맥락을 읽어 채우는
 *    것이고 `G2`가 막은 동작이다. **기본값이 개인 부담이라 남의 파티에 비용을
 *    떠넘기지 않는다.**
 * ③ **명시한 파티의 역할 보유자가 아니면 거부한다.**
 * ④ **종단 상태 파티는 어느 경로로도 거부한다** — 끝난 파티에 새 비용이 붙으면
 *    정산이 끝난 뒤에 비용이 생겨 기여도 산식의 입력이 사후에 바뀐다.
 */
const resolveBearingParty = async (
  client: PoolClient,
  facts: ChannelFacts,
  initiatorRef: string,
  declared?: string,
): Promise<string> => {
  const bearing = async (): Promise<string> => {
    if (facts.partyId) {
      if (declared && declared !== facts.partyId) {
        throw new DomainError('파티 채널의 자문은 그 파티가 낸다', 400)
      }
      return facts.partyId
    }

    if (declared) {
      const { rowCount } = await client.query(
        'select 1 from party_role where party_id = $1 and filled_by = $2',
        [declared, initiatorRef],
      )
      if (rowCount === 0) throw new DomainError('그 파티의 역할 보유자가 아니다', 403)
      return declared
    }

    const { rows } = await client.query<{ party_id: string }>(
      'select party_id from party_role where filled_by = $1 and role_key = $2',
      [initiatorRef, SOLO_ROLE_KEY],
    )
    const solo = rows[0]?.party_id
    if (!solo) throw new DomainError('발의자의 솔로 파티가 없다', 409)
    return solo
  }

  const partyId = await bearing()
  // ④ 끝난 파티에는 새 비용을 붙이지 않는다 (8차 답변 Q8-4 ③)
  await assertSpendable(client, partyId)
  return partyId
}

export const buildRequest = (
  route: Route,
  facts: ChannelFacts,
  initiatorRef: string,
  utterance: string,
  skill?: string,
  input?: Record<string, unknown>,
): ConsultRequest => {
  // 호명된 발화 하나만 싣는다 (D-16 ①)
  const request: ConsultRequest = { utterance, channelKind: facts.kind }

  if (route.skillIn) {
    // 본문에서 추측하지 않는다 — skill마다 인가가 다르다
    if (!skill) throw new DomainError('이 에이전트는 skill을 지정해야 부른다', 400)
    request.skill = skill
    if (input) {
      // text 방언은 발화만 나르므로 input을 실을 자리가 없다. 조용히 버리면
      // 호출자는 전달됐다고 믿는다 — 못 나르는 것은 못 나른다고 답한다
      if (route.wire !== 'data') {
        throw new DomainError('이 에이전트는 구조화 입력을 받지 않는다', 400)
      }
      request.input = input
    }
  }

  // 비식별 경로에는 참여자·파티 참조를 어떤 형태로도 넣지 않는다
  if (route.deidentify) return request

  request.participantPid = pid('participant', initiatorRef)
  if (facts.partyId) request.partyPid = pid('party', facts.partyId)
  return request
}

type TaskResponse = {
  /** 상대가 발급한 Task/세션 id — 이어지는 턴·재시도가 이 값을 쓴다 */
  id?: string
  state: ConsultState
  text: string | null
  privateDetail?: string
}

/** 상대가 돌려준 것을 읽기만 한다. 판정하거나 고쳐 쓰지 않는다 */
const readTask = (body: {
  result?: {
    id?: string
    status?: { state?: string; message?: { parts?: { text?: string }[] } }
    artifacts?: { parts?: { text?: string; data?: unknown }[] }[]
  }
  error?: { code?: number; message?: string; data?: { code?: string } }
}): TaskResponse => {
  if (body.error) {
    // 잔액 부족은 개인의 재무 상태다. 채널이 아니라 발의자에게만 간다.
    // 상대는 message에 안전한 문장만 싣고 잔액 같은 detail은 의도적으로 넣지 않는다
    if (body.error.data?.code === 'INSUFFICIENT_CREDITS') {
      return {
        state: 'failed',
        text: null,
        privateDetail: body.error.message ?? '크레딧이 부족하다',
      }
    }
    return { state: 'failed', text: body.error.message ?? null }
  }

  // 안전 게이트 종료는 `error`로 오지 않는다 — 상대가 그것을 잡아 `completed`
  // Task의 status.message에 안내 원문을 실어 돌려준다(5차 답변 Q5-1-5).
  // 종전의 error → safety-limited 되읽기는 아무것도 오지 않는 경로였다.
  const status = body.result?.status
  const state = (status?.state ?? 'failed') as ConsultState

  // 본문은 status.message에 오거나(ethos) artifacts에 온다(afo)
  const fromStatus = status?.message?.parts?.map((part) => part.text ?? '').join('') || null
  const fromArtifacts =
    body.result?.artifacts
      ?.flatMap((artifact) => artifact.parts ?? [])
      .map((part) => part.text ?? (part.data ? JSON.stringify(part.data) : ''))
      .join('') || null

  return {
    ...(typeof body.result?.id === 'string' ? { id: body.result.id } : {}),
    state,
    text: fromStatus ?? fromArtifacts,
  }
}

/**
 * `agent.id`·`version`은 **응답에 없다 — 양쪽 다.** 카드에서 읽는다(5차 답변 Q5-1-3).
 * 표시는 slime이 하므로 society는 값을 옮겨 담기만 한다(I-1).
 */
type Card = {
  id: string | null
  version: string | null
  /**
   * 그 에이전트가 **방에 낼 한 줄**을 어디서 읽는지. 카드가 선언하지 않으면 `null`.
   *
   * **URL이 아니라 경로다.** 카드의 `url`은 공개 주소(`https://…cho-fam.com/a2a`)인데
   * 지금 인증서가 내부 CA라 society가 신뢰하지 않는다 — 실측으로
   * `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`가 났다. 경로로 두면 **카드를 읽은 그
   * 오리진에 붙여** 풀리므로 안에서도 밖에서도 같은 카드가 맞는다.
   */
  surfacePath: string | null
  /**
   * 그 표면을 **무엇으로 부르는가**(규격 §3.1 `params.auth`).
   *
   * - `public` — 선언이 없다. 인증 없이 부른다
   * - `delegated` — 그 사람의 토큰이 있을 때만 부른다
   * - `unknown` — **이 판이 모르는 요구다. 부르지 않는다**
   *
   * 셋째가 중요하다. 모르는 값을 공개로 떨어뜨리면 **상대가 지키라고 한 것을
   * 무시하는 것**이고, 대리로 읽으면 **모르는 요구에 사용자 토큰을 보내는 것**이다.
   * 둘 다 틀렸으므로 부르지 않는다 — 조각이 빠지고 방은 열린다.
   */
  surfaceAuth: 'public' | 'delegated' | 'unknown'
  /**
   * 방에 들일 그 에이전트의 화면 조각(규격 §3.1 `embed`). 없으면 `null`.
   *
   * **경로다.** `surfacePath`와 같은 규칙 — 절대 URL은 거부한다. 카드가 society를
   * 다른 호스트로 보내지 못하게 하는 그 규칙이 여기서도 값을 한다.
   */
  /**
   * 방에 들일 그 에이전트의 화면 **조각들**(규격 §3.1 `embed`).
   *
   * **여럿일 수 있다.** 한 방에 입력 자리와 출력 자리가 따로 필요할 수 있고, 그것을
   * 하나로 합치면 «둘 중 무엇을 보는 중인지»가 흐려진다. **slime 계약은 그대로다** —
   * society가 조각마다 제안 하나씩을 내므로 «조각 하나에 프레임 하나»가 유지되고,
   * 조각 단위 브라우징도 그대로 걸린다.
   *
   * `frameable`은 **미리 본 결과**다. 아래 참조.
   */
  embed: {
    path: string
    height?: number
    name?: string
    frameable: boolean
    /**
     * 프레임을 못 들일 때 대신 보일 그림의 경로.
     *
     * **`<img src>`로 두지 않는다** — 브라우저가 다시 부르는데 그 요청에는 자격이
     * 실리지 않아 사용자별 그림이 열리지 않는다. society가 받아 와 계획에 박는다.
     */
    image?: string
  }[]
  /**
   * 카드가 밝힌 **공개 주소의 오리진**. 없으면 `null`.
   *
   * **`AGENT_ENDPOINTS`의 내부 주소와 다른 것이다.** 읽기는 society가 서버에서
   * 부르므로 내부 이름(`http://afo:8730`)이 맞지만, **프레임은 브라우저가
   * 부른다** — 도커 내부 이름은 브라우저에게 존재하지 않는 주소다.
   */
  publicOrigin: string | null
  /**
   * 그 에이전트가 자기를 소개하는 한 줄.
   *
   * **에이전트가 쓴 말을 그대로 쓴다.** society가 «이 방은 무엇을 하는 곳인가»를
   * 지어내면 그것은 표면이 사용자 언어를 만드는 것이고(`V-4`), 무엇보다 **그
   * 에이전트가 스스로 밝힌 것과 다른 말이 화면에 뜬다.**
   */
  description: string | null
  /**
   * **그 표면이 사람의 말을 읽는가**(규격 §3.1 `params.ask`).
   *
   * society는 방에서 한 말을 `?ask=`로 표면에 넘기고, 그 사실을 **화면에도
   * 적는다**(「…를 전했습니다」). 그런데 **읽지 않는 표면이 섞여 있었다** —
   * 규격이 이 인자를 적기 전에 society와 길드에만 들어왔기 때문이다. 그 방에서는
   * **아무것도 안 달라지는데 society만 무언가 한 것처럼 말했다.**
   *
   * **선언이 없으면 «안 읽는다»다.** 규격 §3.1이 이미 그 모양이다 — 선언하지
   * 않은 에이전트는 조용히 종전대로 돌고, 한 줄 적으면 그날 켜진다.
   */
  surfaceAsk: boolean
}
/**
 * 카드 캐시 — **영원하지 않다.**
 *
 * 종전에는 한 번 읽으면 끝이었다. 그러면 **에이전트가 카드를 고쳐도 society가
 * 영영 모른다** — 표면 경로가 바뀌어도, 조각 선언이 늘어도, society를 다시
 * 띄우기 전에는 옛 카드를 쓴다. 실제로 오늘 길드 카드를 고치면서 그 자리를
 * 밟았고, society를 재기동했기 때문에 드러나지 않았을 뿐이다.
 *
 * **수명은 상대가 말한다.** 카드 응답이 `cache-control: max-age`를 싣는다
 * (길드가 300초를 싣는 것을 실측했다) — 그 값을 지킨다. society가 임의로
 * 정하면 상대가 «자주 바뀐다»고 말해도 소용이 없다.
 */
const cards = new Map<string, { card: Card; until: number }>()

/** 상대가 말하지 않았을 때. **길게 두지 않는다** — 모르면 자주 묻는 편이 낫다. */
const CARD_TTL_DEFAULT_MS = 5 * 60 * 1000
/** 상대가 아주 짧게·아주 길게 말해도 이 사이로 접는다. */
const CARD_TTL_MIN_MS = 60 * 1000
const CARD_TTL_MAX_MS = 15 * 60 * 1000

/** `cache-control: public, max-age=300` → 300초. 없으면 `undefined`. */
const maxAgeOf = (header: string | null): number | undefined => {
  const found = /max-age\s*=\s*(\d+)/i.exec(header ?? '')
  const seconds = found?.[1]
  return seconds === undefined ? undefined : Number(seconds) * 1000
}

/** 방에 낼 한 줄을 선언하는 확장. `params.path`가 그 경로다 */
const SURFACE_EXTENSION = 'https://cho-fam.com/channel-surface/v1'

/**
 * 그 엔드포인트의 카드. **`planner`도 이것을 쓴다** — 카드를 두 번 읽으면 캐시도
 * 둘이 되고, 한쪽만 갱신되는 상태가 만들어진다.
 */
export const readCard = async (endpoint: string): Promise<Card> => {
  const cached = cards.get(endpoint)
  if (cached !== undefined && cached.until > Date.now()) return cached.card

  const url = new URL('/.well-known/agent-card.json', endpoint).toString()
  // 상대가 말한 수명. 못 읽으면 캐시하지 않으므로 기본값만 들고 간다.
  let ttl = CARD_TTL_DEFAULT_MS

  const card = await fetch(url)
    .then(async (response) => {
      if (!response.ok) return { id: null, version: null, surfacePath: null, surfaceAuth: 'public' as const, embed: [], publicOrigin: null, description: null, surfaceAsk: false }
      const said = maxAgeOf(response.headers.get('cache-control'))
      if (said !== undefined) ttl = Math.min(Math.max(said, CARD_TTL_MIN_MS), CARD_TTL_MAX_MS)
      const body = (await response.json()) as {
        name?: string
        version?: string
        url?: string
        description?: string
        capabilities?: {
          extensions?: {
            uri?: string
            params?: {
              name?: string
              path?: string
              auth?: string
              ask?: unknown
              embed?: unknown
            }
          }[]
        }
      }
      const extensions = body.capabilities?.extensions
      // ANS 확장이 실린 이름이 곧 식별자다. 없으면 카드 이름으로 떨어진다
      const ans = extensions?.find((extension) => extension.uri?.includes('/ans/'))
      const surface = extensions?.find((extension) => extension.uri === SURFACE_EXTENSION)
      // **`/`로 시작하는 경로만 받는다.** 절대 URL이 오면 오리진을 갈아탈 수 있고,
      // 그것은 카드가 society를 **다른 호스트로 보내는** 자리가 된다
      const path = surface?.params?.path
      return {
        id: ans?.params?.name ?? body.name ?? null,
        version: body.version ?? null,
        surfacePath: typeof path === 'string' && path.startsWith('/') ? path : null,
        // **모르는 값은 공개로 읽지 않는다.** `delegated`가 아닌 낱말이 오면
        // 그것은 이 판이 모르는 요구이고, 공개로 떨어뜨리면 **상대가 지키라고 한
        // 것을 무시하는 것**이 된다 — 부르지 않는 편이 맞다
        description: typeof body.description === 'string' ? body.description : null,
        // 카드의 `url`은 «바깥에서 이 에이전트를 부르는 주소»다. 그 오리진이 곧
        // 브라우저가 볼 수 있는 자리다
        publicOrigin: (() => {
          try {
            return typeof body.url === 'string' ? new URL(body.url).origin : null
          } catch {
            return null
          }
        })(),
        // **하나로 적어도 받는다.** 규격은 배열로 적지만 카드를 고치는 것은 상대의
        // 일이라, 옛 모양이 오면 한 칸짜리 배열로 읽는다 — 받는 쪽이 너그러운 편이
        // «규격을 고쳤더니 남의 카드가 깨졌다»보다 낫다
        embed: (Array.isArray(surface?.params?.embed)
          ? surface.params.embed
          : surface?.params?.embed === undefined
            ? []
            : [surface.params.embed]
        ).flatMap((raw) => {
          const declared = raw as {
            path?: unknown
            height?: unknown
            name?: unknown
            image?: unknown
          }
          // **`/`로 시작하는 경로만.** 절대 URL이면 카드가 프레임의 목적지를
          // 정하게 되고, 그러면 사용자의 자격이 실린 프레임이 아무 데나 열린다
          if (typeof declared.path !== 'string' || !declared.path.startsWith('/')) return []
          return [
            {
              path: declared.path,
              ...(typeof declared.height === 'number' ? { height: declared.height } : {}),
              ...(typeof declared.name === 'string' ? { name: declared.name } : {}),
              // 그림도 경로다 — 절대 URL이면 카드가 목적지를 정하게 된다
              ...(typeof declared.image === 'string' && declared.image.startsWith('/')
                ? { image: declared.image }
                : {}),
              // 카드를 읽는 시점에는 모른다 — 아래에서 채운다
              frameable: true,
            },
          ]
        }),
        // **`true` 하나만 받는다.** 모르는 값을 «읽는다»로 떨어뜨리면 다시
        // 거짓말이 서고, 「읽는다고 적었는데 안 읽는다」는 아무 데도 안 나타난다
        surfaceAsk: surface?.params?.ask === true,
        surfaceAuth: (surface?.params?.auth === undefined
          ? 'public'
          : surface.params.auth === 'delegated'
            ? 'delegated'
            : 'unknown') as Card['surfaceAuth'],
      }
    })
    .catch(() => ({ id: null, version: null, surfacePath: null, surfaceAuth: 'public' as const, embed: [], publicOrigin: null, description: null, surfaceAsk: false }))

  // **못 읽은 것을 캐시하지 않는다.** 카드가 잠깐 안 열렸다고 그 값을 기억하면
  // 프로세스가 살아 있는 내내 `agentId`·`agentVersion`이 `null`로 남고, 그 자문의
  // 지표는 terra 규격상 절대 통과하지 못한다(둘 다 nullable이 아니다).
  // **프레임이 거부될지 미리 본다.** 브라우저가 막으면 화면에 **빈 칸만 남고**,
  // 무엇이 잘못됐는지 어디에도 나타나지 않는다 — 오늘 그 실패를 한 번 겪었다.
  // 서버에서 헤더를 보면 그 전에 안다.
  //
  // **카드와 함께 캐시된다.** 방을 열 때마다 묻지 않는다.
  if (card.embed.length > 0 && card.publicOrigin !== null) {
    await Promise.all(
      card.embed.map(async (part) => {
        part.frameable = await framable(`${card.publicOrigin}${part.path}`)
      }),
    )
  }

  // **못 읽은 것은 캐시하지 않는다.** 잠깐 죽은 상대를 5분간 «카드 없음»으로
  // 기억하면 살아난 뒤에도 방이 빈다.
  if (card.id !== null || card.version !== null) {
    cards.set(endpoint, { card, until: Date.now() + ttl })
  }
  return card
}

/**
 * 그 주소를 프레임에 넣을 수 있는가.
 *
 * **`X-Frame-Options`와 `frame-ancestors`가 막는다.** 계열 밖 에이전트는 대개 막아
 * 두고 **그것이 정상적인 보안 설정**이다 — 우리가 그것을 뚫을 수도 없고 뚫어서도
 * 안 된다. 알아보고 다른 칸으로 내려가는 것이 맞다.
 *
 * **못 물어보면 «막힌 것»으로 본다.** 확인하지 못한 것을 «열려 있다»로 읽으면
 * 빈 칸이 뜨고, 빈 칸은 아무것도 말하지 않는다.
 */
/**
 * 프레임 검사 결과 — **계획마다 다시 묻지 않는다.**
 *
 * 종전에는 캐시가 없어 방을 열 때마다, 말을 걸 때마다 `HEAD`를 다시 보냈다.
 * 그런데 «이 주소가 프레임을 허용하는가»는 **그 사이트의 성질**이고 초 단위로
 * 바뀌지 않는다 — 상대의 로그를 우리 렌더 횟수만큼 더럽히는 셈이었다.
 *
 * **카드와 달리 상대가 수명을 말해 주지 않는다**(HTML 페이지의 `HEAD`다).
 * 그래서 우리가 정하고, 짧게 둔다 — 막았다가 푼 것을 오래 기억하면 그 화면이
 * 그만큼 안 뜬다.
 */
const FRAME_TTL_MS = 5 * 60 * 1000
const frames = new Map<string, { allowed: boolean; until: number }>()

export const framable = async (url: string): Promise<boolean> => {
  const remembered = frames.get(url)
  if (remembered !== undefined && remembered.until > Date.now()) return remembered.allowed
  const allowed = await probeFrame(url)
  frames.set(url, { allowed, until: Date.now() + FRAME_TTL_MS })
  return allowed
}

const probeFrame = async (url: string): Promise<boolean> => {
  try {
    // **`HEAD`를 안 받는 서버가 흔하다.** 실제로 afo가 `405`를 냈고, 그것을
    // «막혔다»로 읽어 **막은 적 없는 화면이 방에 안 떴다.** 거절이면 `GET`으로
    // 다시 묻는다 — 헤더를 보는 것이 목적이지 본문이 필요한 것이 아니다.
    let response = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(FRAME_PROBE_TIMEOUT_MS),
    })
    if (response.status === 405 || response.status === 501) {
      response = await fetch(url, { signal: AbortSignal.timeout(FRAME_PROBE_TIMEOUT_MS) })
    }
    if (!response.ok) return false
    const xfo = response.headers.get('x-frame-options')?.toLowerCase() ?? ''
    if (xfo.includes('deny') || xfo.includes('sameorigin')) return false
    const csp = response.headers.get('content-security-policy')?.toLowerCase() ?? ''
    // `frame-ancestors`가 있으면 우리를 허용했는지 알 수 없다 — 목록을 해석하지
    // 않고 «막혔다»로 본다. 허용됐는데 안 들이는 대가가, 막혔는데 들이는 대가보다 작다
    if (csp.includes('frame-ancestors')) return false
    return true
  } catch {
    return false
  }
}

/** 프레임 확인은 계획을 막지 않는다 — 짧게 묻고 모르면 «막힘»으로 둔다 */
const FRAME_PROBE_TIMEOUT_MS = 2_000

/** 발급자를 바꿔 가며 도는 테스트를 위해 비운다 */
/**
 * 기억한 것을 통째로 버린다 — 시험이 쓴다.
 *
 * **프레임 검사도 함께 버린다.** 카드만 비우면 같은 주소의 옛 판정이 남아,
 * 시험이 «카드를 바꿨는데 프레임이 그대로»인 상태를 본다.
 */
export const forgetCards = (): void => {
  cards.clear()
  frames.clear()
}

const call = async (
  endpoint: string,
  credential: string,
  taskId: string | undefined,
  messageId: string,
  route: Route,
  request: ConsultRequest,
): Promise<TaskResponse> => {
  const metadata = toMetadata(route, request)
  const envelope = JSON.stringify({
    jsonrpc: '2.0',
    id: randomUUID(),
    method: 'message/send',
    params: {
      ...(metadata && { metadata }),
      message: {
        role: 'user',
        // 멱등 키다 (G1). 재시도마다 새로 만들면 상대는 새 자문으로 연다 —
        // ethos에서는 크레딧이 두 번 나간다
        messageId,
        // 첫 호출에는 싣지 않는다 — "이어지는 턴에만 있다. 없으면 새 자문이다"
        // (5차 답변 Q5-1 ethos). 있으면 상대가 기존 세션 조회로 읽어 실패한다
        ...(taskId ? { taskId } : {}),
        parts: toParts(route, request),
      },
    },
  })

  // 상대에 닿지 못한 것과 상대가 거절한 것은 다르다. 뭉개면 리허설에서
  // "내부 오류"만 남아 무엇이 막혔는지 알 수 없다
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
    body: envelope,
  }).catch((error: Error) => {
    throw new DomainError(`상대에 닿지 못했다 — ${endpoint} (${error.message})`, 502)
  })

  if (!response.ok) throw new DomainError(`상대가 거절했다 — HTTP ${response.status}`, 502)
  return readTask((await response.json()) as Parameters<typeof readTask>[0])
}

const logExchange = async (
  client: PoolClient,
  consultId: string,
  direction: 'request' | 'response',
  payload: unknown,
): Promise<void> => {
  await client.query(
    'insert into consult_exchange (id, consult_id, direction, payload) values ($1, $2, $3, $4)',
    [randomUUID(), consultId, direction, JSON.stringify(payload)],
  )
}

/** 에이전트 응답을 채널에 게시한다. 내용을 변형하지 않는다 */
const postAgentMessage = async (
  client: PoolClient,
  channelId: string,
  agentParticipantId: string,
  body: string,
): Promise<string> => {
  const id = randomUUID()
  await client.query(
    `insert into message (id, channel_id, author_kind, author_ref, body)
     values ($1, $2, 'agent', $3, $4)`,
    [id, channelId, agentParticipantId, body],
  )
  return id
}

const finish = async (
  client: PoolClient,
  consultId: string,
  channelId: string,
  agentParticipantId: string,
  card: Card,
  task: TaskResponse,
): Promise<string | null> => {
  await client.query(
    `update consult
        set state = $2, agent_id = $3, agent_version = $4,
            task_id = coalesce($5, task_id), updated_at = now()
      where id = $1`,
    [consultId, task.state, card.id, card.version, task.id ?? null],
  )

  // 지표 이벤트는 여기서 내지 않는다. C1은 72시간 판정을 기다리고 C2~C4는
  // 판정 대상이 아니다 — 둘 다 judgeConsults가 낸다 (5차 답변 Q5-3)
  return task.text ? postAgentMessage(client, channelId, agentParticipantId, task.text) : null
}

export const startConsult = async (
  channelId: string,
  initiatorRef: string,
  ansName: string,
  utterance: string,
  userToken?: string,
  skill?: string,
  input?: Record<string, unknown>,
  declaredBearingPartyId?: string,
): Promise<ConsultResult> => {
  const route = routeFor(ansName)
  const endpoint = resolveEndpoint(ansName)
  if (route.identity === 'delegated' && userToken !== undefined) {
    await assertDelegate(ansName, userToken, initiatorRef)
  }
  const credential = credentialFor(route, userToken)
  const idempotency = idempotencyOf(channelId, initiatorRef, utterance)

  const prepared = await transaction(async (client) => {
    const facts = await channelFacts(client, channelId)
    await requireMember(client, channelId, initiatorRef)
    const agentParticipantId = await requireAgent(client, ansName)

    const consultId = randomUUID()
    const taskId = randomUUID()
    const request = buildRequest(route, facts, initiatorRef, utterance, skill, input)
    const bearingPartyId = await resolveBearingParty(
      client,
      facts,
      initiatorRef,
      declaredBearingPartyId,
    )

    await client.query(
      `insert into consult
         (id, channel_id, initiator_ref, agent_ans_name, task_id, state, skill,
          idempotency_key, utterance_digest, bearing_party_id)
       values ($1, $2, $3, $4, $5, 'working', $6, $7, $8, $9)`,
      [
        consultId,
        channelId,
        initiatorRef,
        ansName,
        taskId,
        skill ?? null,
        idempotency.key,
        idempotency.digest,
        bearingPartyId,
      ],
    )
    await logExchange(client, consultId, 'request', request)
    return { consultId, taskId, facts, request, agentParticipantId, bearingPartyId }
  })

  // 첫 호출 — taskId 없이 보낸다. 상대가 돌려준 id가 이 자문의 Task id다
  const task = await call(endpoint, credential, undefined, idempotency.key, route, prepared.request)
  const card = await readCard(endpoint)

  return transaction(async (client) => {
    await logExchange(client, prepared.consultId, 'response', task)
    const messageId = await finish(
      client,
      prepared.consultId,
      channelId,
      prepared.agentParticipantId,
      card,
      task,
    )
    return {
      consultId: prepared.consultId,
      // 상대가 발급한 id가 이 자문의 Task id다. 안 돌려준 상대면 자체 발급분을 유지한다
      taskId: task.id ?? prepared.taskId,
      state: task.state,
      ...(task.privateDetail !== undefined && { privateDetail: task.privateDetail }),
      messageId,
      bearingPartyId: prepared.bearingPartyId,
    }
  })
}

/**
 * `input-required`를 이어받는다. **최초 발의자만** 할 수 있다.
 *
 * `task_id`를 그대로 다시 보내므로 상대가 같은 세션을 돌려준다. 새 Task를
 * 만들면 세션이 새로 열려 맥락이 끊긴다(ethos 2차 답변 R-1).
 */
export const continueConsult = async (
  consultId: string,
  participantRef: string,
  answer: string,
  userToken?: string,
): Promise<ConsultResult> => {
  const loaded = await transaction(async (client) => {
    const { rows } = await client.query<{
      channel_id: string
      initiator_ref: string
      agent_ans_name: string
      task_id: string
      state: ConsultState
      skill: string | null
      bearing_party_id: string
    }>(
      `select channel_id, initiator_ref, agent_ans_name, task_id, state, skill, bearing_party_id
         from consult where id = $1`,
      [consultId],
    )
    const consult = rows[0]
    if (!consult) throw new DomainError('자문이 없다', 404)
    if (consult.initiator_ref !== participantRef) {
      throw new DomainError('자문을 발의한 사람만 이어받을 수 있다', 403)
    }
    if (consult.state !== 'input-required') {
      throw new DomainError('이어받을 수 있는 상태가 아니다', 409)
    }

    const facts = await channelFacts(client, consult.channel_id)
    const route = routeFor(consult.agent_ans_name)
    const agentParticipantId = await requireAgent(client, consult.agent_ans_name)
    const request = buildRequest(route, facts, participantRef, answer, consult.skill ?? undefined)
    await logExchange(client, consultId, 'request', request)

    return { consult, facts, route, request, agentParticipantId }
  })

  const endpoint = resolveEndpoint(loaded.consult.agent_ans_name)
  if (loaded.route.identity === 'delegated' && userToken !== undefined) {
    await assertDelegate(loaded.consult.agent_ans_name, userToken, participantRef)
  }
  const task = await call(
    endpoint,
    credentialFor(loaded.route, userToken),
    loaded.consult.task_id,
    // 이어지는 턴도 재시도될 수 있다. 이번 턴의 내용은 답변이다.
    // consult 행에는 남기지 않는다 — 행에 적힌 키는 그 자문을 연 첫 호출의
    // 것이고, 창 관측이 세는 것도 새 자문이지 이어지는 턴이 아니다
    idempotencyOf(loaded.consult.channel_id, participantRef, answer).key,
    loaded.route,
    loaded.request,
  )
  const card = await readCard(endpoint)

  return transaction(async (client) => {
    await logExchange(client, consultId, 'response', task)
    const messageId = await finish(
      client,
      consultId,
      loaded.consult.channel_id,
      loaded.agentParticipantId,
      card,
      task,
    )
    return {
      consultId,
      taskId: loaded.consult.task_id,
      state: task.state,
      ...(task.privateDetail !== undefined && { privateDetail: task.privateDetail }),
      messageId,
      // 부담 파티는 자문을 열 때 정해진다 — 이어지는 턴이 바꾸지 않는다
      bearingPartyId: loaded.consult.bearing_party_id,
    }
  })
}

export type ExchangeRecord = { direction: 'request' | 'response'; payload: unknown; at: Date }

export const listExchanges = async (consultId: string): Promise<ExchangeRecord[]> => {
  const { rows } = await pool.query<{
    direction: 'request' | 'response'
    payload: unknown
    at: Date
  }>('select direction, payload, at from consult_exchange where consult_id = $1 order by at, id', [
    consultId,
  ])
  return rows
}

/**
 * `society.agent.consult`의 판정과 발행 (5차 답변 Q5-3, terra 3차 답변 R3-6·R3-1).
 *
 * **C1은 자문 후 72시간 창 안에 전이가 있었는지 판정한 뒤 1회 발행한다.**
 * 봉투 `time`은 판정 시점이고 자문 시각은 `data.consultedAt`에 싣는다 —
 * UUID v7 정합과 이용률 시간축을 함께 지키는 배선이다.
 *
 * **C2~C4는 판정 대상이 아니다.** 즉시 발행하고 `adopted`는 `null`이다.
 * 따라서 `null`의 뜻은 **"대상 밖" 하나뿐**이며 "시간 창 미경과"라는 상태는
 * 존재하지 않는다 — 발행이 판정 후라면 미경과 봉투는 나갈 수 없다.
 */
export const ADOPTION_WINDOW_MS = 72 * 60 * 60 * 1000

export const judgeConsults = async (now = Date.now()): Promise<number> => {
  const { rows } = await pool.query<{
    id: string
    created_at: Date
    agent_id: string | null
    agent_version: string | null
    kind: ChannelKind
    party_id: string | null
  }>(
    `select c.id, c.created_at, c.agent_id, c.agent_version, ch.kind, ch.party_id
       from consult c join channel ch on ch.id = c.channel_id
      where c.emitted_at is null
        and c.state in ('completed', 'failed', 'safety-limited')
      order by c.created_at`,
  )

  let emitted = 0
  for (const row of rows) {
    const consultedAt = row.created_at.getTime()
    const isJudged = row.kind === 'C1'

    // 창이 아직 안 닫혔으면 다음 주기로 미룬다 — 미경과 봉투는 내보내지 않는다
    if (isJudged && now - consultedAt < ADOPTION_WINDOW_MS) continue

    // **카드를 못 읽었으면 내보내지 않는다.** terra 규격에서 `agentId`·`agentVersion`은
    // nullable이 아니라 `null`로 나가면 `FIELD_TYPE`으로 **영구 거부**된다. 그런데
    // 발행은 1회뿐이라(`emitted_at`) 그 순간 지표가 조용히 사라진다 — 카드가 잠깐
    // 안 열렸다는 이유로. **미루면 다음 주기에 카드를 다시 읽고 나간다.**
    if (row.agent_id === null || row.agent_version === null) continue

    let adopted: boolean | null = null
    if (isJudged) {
      const { rowCount } = await pool.query(
        `select 1 from transition_event
          where party_id = $1 and occurred_at > $2 and occurred_at <= $3
          limit 1`,
        [row.party_id, row.created_at, new Date(consultedAt + ADOPTION_WINDOW_MS)],
      )
      adopted = (rowCount ?? 0) > 0
    }

    await transaction(async (client) => {
      await enqueue(
        client,
        'society.agent.consult',
        // **파티가 있어도 싣지 않는다** (`X-1`). terra 규격이 이 유형에
        // `subject: forbidden`이고 근거는 *"파티에 속하지 않는 채널에서도
        // 발생하므로"*다. 있을 때만 싣던 종전 처리로는 **C1 자문이 전부
        // 거부되면서 society 쪽에서는 성공으로 보였다.**
        // 파티는 잃지 않는다 — 자문 지표는 채널 종류로 나뉘고, 파티를 축으로
        // 쓰는 지표가 이 유형에 없다는 것이 terra의 판단이다 (6차 답변 T②)
        null,
        {
          channelKind: row.kind,
          agentId: row.agent_id,
          agentVersion: row.agent_version,
          adopted,
          consultedAt: row.created_at.toISOString(),
        },
      )
      await client.query('update consult set emitted_at = now() where id = $1', [row.id])
    })
    emitted += 1
  }

  return emitted
}
