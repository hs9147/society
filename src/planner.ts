import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { config } from './config.js'
import { framable, readCard } from './gateway.js'
import type { ChannelKind, ChannelSummary } from './messaging.js'
import {
  getParty,
  listMyParties,
  listOpenParties,
  listPendingConfirmations,
  type PartyCard,
  type PartyState,
} from './party.js'
import { listScoutable } from './directory.js'
import { choFam } from './display.js'
import { balanceOf, partyAccrued, personalBalance } from './ledger.js'
import { buildTransitionIntents } from './ui-intent.js'

/**
 * 계획 산출 — slime `core`를 부른다 (`ADR-1` 안 A).
 *
 * **계획을 여기서 만들지 않는다.** `VariantPlanner`가 만들고 여기는 **재료를 모아
 * 넘기고 결과를 받을** 뿐이다 — 그래야 **계획을 내는 곳이 하나로 남는다.**
 * society가 TypeScript로 다시 구현하지 않은 이유가 그것이다(`§52`의 모양을 피한다).
 *
 * ## 없으면 계획 없이 돈다
 *
 * `SLIME_CORE_PATH`가 없으면 **Hub는 그대로 뜨고 계획만 안 나간다.**
 * afo가 `web` 없이 A2A만 세운 것과 같은 판단이다(`INFRA-13`) — **있던 것이
 * 새 의존을 요구하게 되면 배포가 조용히 깨진다.**
 */

/** `core`의 JS 표면. `@JsExport`된 것만 여기 적는다 */
type SlimeCore = {
  plan(policyJson: string, requestJson: string): string
}

let cached: SlimeCore | null | undefined

/**
 * **한 번만 로드하고 결과를 기억한다** — 실패도 기억한다.
 * 매 요청마다 없는 파일을 찾으면 그 비용이 채널마다 붙는다.
 */
const core = (): SlimeCore | null => {
  if (cached !== undefined) return cached
  const path = process.env['SLIME_CORE_PATH']
  if (path === undefined || path.trim() === '') {
    cached = null
    return cached
  }
  try {
    // `core`는 UMD로 나온다 — ESM에서 부르려면 `createRequire`가 필요하다
    const required = createRequire(import.meta.url)(path) as {
      slime?: { core?: { js?: { SlimeCore?: SlimeCore } } }
    }
    cached = required.slime?.core?.js?.SlimeCore ?? null
  } catch {
    // **던지지 않는다.** 계획이 없으면 화면이 덜 그려질 뿐이고,
    // 여기서 던지면 채널 자체가 열리지 않는다
    cached = null
  }
  return cached
}

/**
 * 정책 표가 없을 때.
 *
 * **빈 규칙 표로도 계획이 난다** — 다만 **판정이 늘 `allow`다.**
 * 그것이 무엇을 뜻하는지는 [policy] 참조.
 */
const EMPTY_POLICY = JSON.stringify({ gateVersion: 'society/none', rules: [] })

let cachedPolicy: string | undefined

/**
 * 컴파일된 규칙 표. **slime의 산출물을 읽는다** — 사본을 지니지 않는다.
 *
 * 정본은 slime의 `policy.yaml`이고 `:core:compilePolicy`가 JSON으로 낸다.
 * YAML 파서는 `jvmMain`에만 있고 **그것이 맞다** — 디바이스도 컴파일된 테이블만
 * 받는다(slime 아키텍처 §5.1). society도 Node이므로 같은 처지다.
 *
 * ## 없으면 확인 관문이 없다
 *
 * `core`가 없을 때와 다르다. **표가 없으면 계획은 그대로 나지만 `verdict`가 늘
 * `allow`이고, 렌더러는 `policyDecision.verdict`만 보므로 고위험 행동이 확인 없이
 * 눌린다.** society가 보내는 `constraints.requiresConfirmation`은 **거기까지 가지
 * 않는다** — 실측으로 확인했다.
 *
 * 그래도 던지지 않는다. **표가 없다고 채널이 안 열리면 그것대로 못 쓴다**(`INFRA-13`).
 */
const policy = (): string => {
  if (cachedPolicy !== undefined) return cachedPolicy
  const path = process.env['SLIME_POLICY_PATH']
  if (path === undefined || path.trim() === '') {
    cachedPolicy = EMPTY_POLICY
    return cachedPolicy
  }
  try {
    cachedPolicy = readFileSync(path, 'utf8')
  } catch {
    cachedPolicy = EMPTY_POLICY
  }
  return cachedPolicy
}

/**
 * Hub가 붙이는 사람의 말. **계약 밖이다** — `semanticComponents[]`가
 * `additionalProperties: false`라 이 칸들이 없다.
 */
type ComponentLabel = { name: string; summary?: string; actions?: Record<string, string> }

/**
 * 전이 묶음의 제목.
 *
 * **화면 낱말이지 용어가 아니다.** `semanticRole`은 기계가 읽는 값이라
 * 그대로 두면 화면에 `party.transition`이 제목으로 뜬다.
 *
 * **«체결»·«정산»은 이미 `ui-intent.ts`의 `LABEL`에 있는 낱말이다** — 새로 짓지 않았다.
 * 모르는 역할이 오면 `role`을 그대로 쓴다: **지어낸 이름보다 기계값이 낫다**
 * (`022_role_label.sql`과 같은 판단).
 */
const GROUP_NAME: Record<string, string> = {
  'party.transition': '다음 단계',
  'contract.confirm': '체결 확인',
  'payment.confirm': '정산 확인',
}

/**
 * **방이 그 조각을 기다리지 않는다.** 에이전트가 죽어 있거나 느리면 조각만 빠지고
 * 방은 그대로 열린다 — `INFRA-13`이 *"`core`가 없으면 계획이 없다. 그래도 채널은
 * 열린다"*로 정한 그 자리다. 시한을 짧게 두는 것이 그 약속의 실체다.
 */
const READ_TIMEOUT_MS = 2000

/**
 * 그 조각의 역할 이름. **`C3`는 에이전트 하나짜리 방이라 한 계획에 하나뿐이므로**
 * 에이전트별로 이름을 가르지 않는다. 제목은 `labels`가 나른다.
 */
const AGENT_READ_ROLE = 'agent.read'

/** 들인 화면 조각. 여럿이면 뒤에 번호가 붙는다 */
const AGENT_EMBED_ROLE = 'agent.embed'

/** 상대가 요청한 입력이 놓이는 자리 */
const AGENT_INPUT_ROLE = 'agent.input'
/** 그 입력을 보내는 행동. **화면이 실행한다** — 상대의 자격이 필요하다 */
const AGENT_SUBMIT_ROLE = 'agent.submit'
const AGENT_SUBMIT_ACTION = 'submit'

/** society 자신의 방(`C0`)이 쓰는 조각 이름들. */
const PARTY_CREATE_ROLE = 'party.create'
const PARTY_CREATE_SUBMIT_ROLE = 'party.create.submit'
const PARTY_CREATE_ACTION = 'create'
const MY_PARTIES_ROLE = 'party.mine'
const OPEN_PARTIES_ROLE = 'party.open'
const PARTY_JOIN_ROLE = 'party.join'

/** 확인 대기 — 고용이 열리려면 역할 보유자 전원이 눌러야 한다. */
const CONFIRM_ROLE = 'contract.pending'
const CONFIRM_ACTION = 'confirm'

/** society가 «무엇을 반영했는지» 답하는 자리 — 카드 위. */
const ASK_ECHO_ROLE = 'ask.echo'

/** 팸 잔고 — 개인 공간에는 내 것, 파티 방에는 그 파티의 적립. */
const CREDIT_ROLE = 'credit'

/**
 * 잔고를 낼 만한 표면인가.
 *
 * **잔고는 행동이 아니라 참고다.** 자리가 좁은 표면에서는 참고 하나가 행동을
 * 밀어낸다 — 워치는 1차 행동 하나만 받고 글래스는 행동이 없다(`VariantPlanner`).
 * 실측으로 워치의 유일한 버튼이 사라졌다.
 *
 * **자를지는 화면이 정하는 것이 맞지만**, 그 판단은 «무엇을 뺄까»이지 «무엇을
 * 낼까»가 아니다 — 애초에 낼 필요가 없는 것은 여기서 안 낸다.
 */
const roomyEnough = (device: DeviceView): boolean =>
  device.surface !== 'watch' && device.surface !== 'glasses'  

/** 스카웃 넷 — 계약할 수 있는 에이전트와 그 단가. */
const SCOUT_ROLE = 'scout'
const HIRE_ROLE = 'scout.hire'
const PARTY_SELECT_ROLE = 'party.select'
/**
 * 들어가기 버튼의 행동 이름 — **버튼마다 다르다.**
 *
 * slime이 `actionId`를 **행동 이름에서** 만든다(`join` → `act.join`). 모든
 * 버튼에 같은 이름을 주면 다섯 버튼이 `act.join` 하나를 공유하고, 행동 표는
 * **마지막 것만** 남긴다 — 화면에는 다섯이 보이는데 어느 것을 눌러도 같은
 * 파티에 들어간다. 시험이 그것을 잡았다.
 */
const joinAction = (index: number, at: number): string => `join${index}_${at}`

/** 파티 한 줄 — 상태와 «몇 자리 중 몇 자리»가 한눈에 읽혀야 한다. */
const partyLine = (party: PartyCard): string =>
  `· ${party.title ?? '이름 없는 파티'} — ${party.state} · 역할 ${party.filledCount}/${party.roleCount}`

/**
 * 그 에이전트의 오리진. `AGENT_ENDPOINTS`는 A2A 주소(`…/a2a`)를 들고 있고
 * 공개 읽기는 같은 오리진의 다른 경로에 있다 — 카드의 `url`이 «오리진 + /a2a»라
 * 셋 다 그렇다.
 *
 * **A2A를 다른 호스트에 두는 에이전트가 생기면 여기가 틀린다.** 그때는 조용히
 * 틀리지 않는다 — 부르지 못해 조각이 빠지고, 방은 열린 채로 남는다.
 */
const agentOrigin = (ansName: string): string | undefined => {
  const endpoint = config.agentEndpoints[ansName]
  if (endpoint === undefined) return undefined
  try {
    return new URL(endpoint).origin
  } catch {
    return undefined
  }
}

/**
 * 계획에 박을 수 있는 그림의 상한.
 *
 * **계획이 커지면 화면이 늦게 뜬다.** 조각 하나가 없는 것보다 방 전체가 늦는 것이
 * 나쁘다 — 넘으면 그 조각을 내지 않는다.
 */
const MAX_IMAGE_BYTES = 256 * 1024

/**
 * 그림을 받아 **data URI로** 돌려준다. 못 받으면 `null` — 오류가 아니다.
 *
 * **주소를 화면에 넘기지 않는 이유** — `<img src>`로 두면 브라우저가 다시 부르는데
 * 그 요청에는 자격이 실리지 않는다. 사용자별 그림이면 그때 열리지 않고, 열린다면
 * 그것대로 **자격 없이 열리는 그림**이라는 뜻이다.
 *
 * **그림이 아닌 것을 박지 않는다.** `content-type`을 보고 아니면 버린다 — 계획에
 * 실린 data URI를 화면이 `<img>`로 그리므로, 다른 것이 오면 깨진 그림만 남는다.
 */
const fetchImage = async (url: string, bearer?: string): Promise<string | null> => {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      ...(bearer === undefined ? {} : { headers: { authorization: `Bearer ${bearer}` } }),
    })
    if (!response.ok) return null
    const type = response.headers.get('content-type') ?? ''
    if (!type.startsWith('image/')) return null

    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > MAX_IMAGE_BYTES) return null
    return `data:${type.split(';')[0]};base64,${Buffer.from(bytes).toString('base64')}`
  } catch {
    return null
  }
}

/**
 * 그 방 에이전트의 소개문. 없으면 `null`.
 *
 * 카드는 이미 읽혀 캐시돼 있으므로 요청이 늘지 않는다(`readCard`).
 */
const agentIntro = async (channel: ChannelSummary): Promise<string | null> => {
  if (channel.kind !== 'C3' || channel.agents.length !== 1) return null
  const ansName = channel.agents[0]?.ansName
  if (typeof ansName !== 'string') return null
  const endpoint = config.agentEndpoints[ansName]
  if (endpoint === undefined) return null
  return await readCard(endpoint)
    .then((card) => card.description)
    .catch(() => null)
}

/**
 * 그 에이전트가 방에 내는 **카드 하나.**
 *
 * **카드 하나가 API 하나다.** 에이전트가 그때그때 낼 것을 정한다 — 작품이 없으면
 * 그 카드를 안 내면 되고, 그 판단은 상대의 것이다. 정적으로 선언해 두면 «있는데
 * 안 보인다»와 «없는데 빈 카드가 있다»를 가릴 수 없다.
 */
type SurfaceCard = {
  name: string
  text: string
  /** 그 에이전트가 받아야 답할 수 있다고 말한 것(규격 §3.1 `need`) */
  need?: { name: string; hint?: string }
  /**
   * 이 카드에 들일 화면 조각들. 대리 토큰이 조각(`#`)으로 붙는다.
   *
   * **프레임이 거부되는 것은 여기 오지 않는다** — 미리 보고 걸렀다.
   */
  embeds: { url: string; height?: number; name?: string; image?: { src: string; alt: string } }[]
}

/**
 * 이 방의 표면이 **누구의 것이고 그가 무엇을 할 수 있다고 적었는가.**
 *
 * **`readAgentSurface`에서 뽑아냈다.** 조각을 읽기 **전에** 알아야 하는 것이
 * 생겼기 때문이다 — 「말한 것을 전했다」고 화면에 적을지가 카드에 달려 있고,
 * 그 문구는 조각보다 **위에** 서야 한다(조각의 순서가 곧 화면의 순서다).
 *
 * **왕복이 늘지 않는다.** `readCard`가 캐시하므로 같은 방에서 두 번 불러도
 * 나가는 요청은 하나다.
 */
const surfaceOf = async (
  channel: ChannelSummary,
): Promise<{ card: Awaited<ReturnType<typeof readCard>>; endpoint: string; origin: string } | null> => {
  // **표면의 출처는 둘이다.**
  //
  //   구성원이 낸다   `C3` — «나와 그 에이전트»의 방. 상대가 곧 구성원이다
  //   방이 낸다       `C4` — 모두가 있는 방. 구성원이 아니라 방이 어디에 묻는지
  //                   말한다. *"길드는 앱 및 기능 이름이지 참가자가 아니다"*
  //                   (주관자 확정)이므로 길드를 구성원으로 넣을 수 없다 —
  //                   넣으면 «나와 길드» 방이 하나 더 생긴다.
  //
  // **방이 말한 것이 먼저다.** 둘이 함께 있는 방은 지금 없지만, 있게 된다면
  // «이 방은 여기서 온다»가 «여기 누가 있다»보다 곧은 말이다.
  const ansName =
    channel.surfaceAnsName ??
    // `C3`는 에이전트 하나짜리 방이다. 둘 이상이면 어느 쪽 표면인지 정해지지 않는다
    (channel.kind === 'C3' && channel.agents.length === 1
      ? channel.agents[0]?.ansName
      : undefined)
  if (typeof ansName !== 'string') return null

  const endpoint = config.agentEndpoints[ansName]
  const origin = agentOrigin(ansName)
  if (endpoint === undefined || origin === undefined) return null

  const card = await readCard(endpoint).catch(() => null)
  if (card === null) return null
  return { card, endpoint, origin }
}

/** 그 방의 에이전트가 내는 카드들. 못 읽으면 빈 배열 — **오류가 아니다** */
const readAgentSurface = async (
  channel: ChannelSummary,
  /**
   * 그 방 상대의 **대리 토큰.** 화면이 사람이 방을 연 뒤에 보내 준다.
   *
   * **어디에도 저장되지 않는다** — 이 호출의 인자로만 살고 응답과 함께 사라진다.
   * 「쓰고 버린다」가 아니라 **둘 곳이 없다**는 편이 잊을 자리가 없다.
   */
  delegatedToken?: string,
  /** 그 사람이 방금 한 말. **카드 선정의 입력이지 자문이 아니다.** */
  ask?: string,
): Promise<{ personal: boolean; cards: SurfaceCard[]; reached: boolean }> => {
  // **«못 읽었다»와 «낼 것이 없다»는 다른 말이다.** 사람에게 그 둘은 전혀 다른
  // 상황이고(고장인가 / 없는 건가), 화면이 같은 말을 하면 어느 쪽인지 모른다.
  const none = { personal: false, cards: [] as SurfaceCard[], reached: false }
  const resolved = await surfaceOf(channel)
  if (resolved === null) return none
  const { card, origin } = resolved
  if (card.surfacePath === null) return none

  // **모르는 요구에는 부르지 않는다.** `auth`에 이 판이 모르는 낱말이 오면 공개로
  // 떨어뜨리는 것도 대리로 읽는 것도 틀렸다
  if (card.surfaceAuth === 'unknown') return none
  // 대리인데 토큰이 없으면 부르지 않는다 — 무인증으로 던져 401을 받는 것은 상대의
  // 로그를 더럽히고 얻는 것이 없다
  const delegated = card.surfaceAuth === 'delegated'
  if (delegated && delegatedToken === undefined) return none

  // **방이 파티의 것이면 그 파티를 함께 묻는다.**
  //
  // 상대는 그 사람이 든 파티를 여럿 알 수 있고, 그중 **이 방의 것**만 내야
  // 한다. 방이 이미 아는 사실이라 society가 짐작하지 않는다.
  //
  // 카드가 밝힌 경로에 질의를 얹는다 — 경로 자체를 바꾸지 않으므로 이 인자를
  // 모르는 상대는 종전대로 전부 낸다.
  const surfaceUrl = new URL(`${origin}${card.surfacePath}`)
  if (channel.partyId !== null) surfaceUrl.searchParams.set('party', channel.partyId)

  // **채팅이 카드 선정의 입력이다**(주관자 확정, 2026-08-28) — *"채팅은 해당
  // 채널의 카드 선택에 대한 내용"*.
  //
  // **자문이 아니다.** 자문은 에이전트에게 일을 시키고 값을 치르는 것이고,
  // 이것은 «무엇을 보여 달라»다 — 그 방에서 이미 볼 수 있는 것 중에서 고르는
  // 일이라 **에이전트의 과금이 없다.**
  //
  // **society가 해석하지 않는다.** 사람이 쓴 말을 그대로 넘기고, 무엇을 낼지는
  // 상대가 정한다(그쪽에 선정 알고리즘이 있다). society가 낱말을 골라 읽으면
  // 그 해석이 상대의 것과 갈린다.
  //
  // **읽는다고 적은 상대에게만 붙인다**(규격 §3.1 `params.ask`). 안 적은 상대에게
  // 보내도 조용히 무시될 뿐이지만, **그러면 society가 「전했다」고 적을 근거가
  // 생긴다** — 실제로는 아무것도 안 달라지는데. 보내는 자리와 말하는 자리가
  // 같은 조건을 봐야 둘이 갈리지 않는다.
  if (card.surfaceAsk && ask !== undefined && ask.trim() !== '')
    surfaceUrl.searchParams.set('ask', ask.trim())

  const body = await fetchJson(
    surfaceUrl.toString(),
    delegated ? delegatedToken : undefined,
  )
  if (body === null) return none

  // **하나로 답해도 받는다.** 규격은 목록으로 적지만 카드를 고치는 것은 상대의
  // 일이라, 옛 모양이 오면 한 장짜리 목록으로 읽는다
  const raw = Array.isArray(body) ? body : [body]

  // **프레임을 낼 수 있는 오리진인가.** 카드는 상대가 쓰는 것이라 정직하다고
  // 전제하지 않는다 — 악의적 카드가 이 화면의 주소를 선언하면 `allow-same-origin`
  // 프레임이 **부모의 오리진으로 빠져나온다.** 우리 주소를 모르면 아무것도
  // 들이지 않는다: 모르면 거부한다.
  const publicOrigin =
    card.publicOrigin !== null &&
    config.publicOrigin !== undefined &&
    card.publicOrigin !== config.publicOrigin
      ? card.publicOrigin
      : null

  const cards: SurfaceCard[] = []
  for (const entry of raw) {
    const one = entry as {
      title?: unknown
      text?: unknown
      need?: { kind?: unknown; name?: unknown; hint?: unknown }
      embed?: unknown
    }
    // **모양이 계약으로 고정돼 있다.** society가 남의 JSON을 해석하지 않는다 —
    // 해석 규칙을 카드에 실으면 그 문제가 카드로 옮겨갈 뿐 사라지지 않는다
    if (typeof one.title !== 'string' || typeof one.text !== 'string') continue
    if (one.text.trim().length === 0) continue

    // **`kind`가 `text`인 것만 받는다.** 모르는 종류를 입력칸으로 만들면 사용자가
    // 넣은 것을 상대가 못 읽고, 그 실패는 제출한 뒤에 나타난다
    const need =
      one.need?.kind === 'text' && typeof one.need.name === 'string'
        ? {
            name: one.need.name,
            ...(typeof one.need.hint === 'string' ? { hint: one.need.hint } : {}),
          }
        : undefined

    // **조각 선언은 두 곳에 있을 수 있다.**
    //
    //   카드가 선언   «이 에이전트에게는 화면이 있다» — afo·mentor·ethos가 그렇다.
    //                 표면이 무엇을 내든 같은 화면이 딸린다.
    //   응답이 선언   «이 카드에는 이 화면이 딸린다» — 카드마다 다를 때.
    //
    // **응답이 말했으면 그것이 먼저다.** 카드 것은 응답이 한 장일 때만 쓴다 —
    // 여러 장에 같은 화면을 전부 붙이면 **한 화면이 방에 여러 번** 뜬다.
    // 이 규칙이 없으면 배포된 셋의 프레임이 조용히 사라진다(실측으로 그랬다).
    const declaredEmbed =
      one.embed !== undefined ? one.embed : raw.length === 1 ? card.embed : []
    const embeds = await embedsOf(declaredEmbed, publicOrigin, delegated ? delegatedToken : undefined, one.title)
    cards.push({ name: one.title, text: one.text, ...(need === undefined ? {} : { need }), embeds })
  }

  return { personal: delegated, cards, reached: true }
}

/**
 * 카드가 말한 화면 조각들을 **낼 수 있는 것만** 추린다.
 *
 * **프레임은 공개 주소여야 한다.** 읽기는 society가 서버에서 부르므로 내부
 * 이름(`http://afo:8730`)이 맞지만 **프레임은 브라우저가 부른다** — 도커 내부
 * 이름은 브라우저에게 존재하지 않는 주소이고, 그때 화면에는 **빈 칸만 남는다.**
 *
 * 프레임이 거부되면 그림으로 내려가고, 그림도 없으면 그 조각을 내지 않는다.
 */
const embedsOf = async (
  declared: unknown,
  publicOrigin: string | null,
  delegatedToken: string | undefined,
  fallbackName: string,
): Promise<SurfaceCard['embeds']> => {
  if (publicOrigin === null) return []
  const parts = (Array.isArray(declared) ? declared : declared === undefined ? [] : [declared])
    .flatMap((raw) => {
      const one = raw as { path?: unknown; height?: unknown; name?: unknown; image?: unknown }
      // **`/`로 시작하는 경로만.** 절대 URL이면 카드가 프레임의 목적지를 정하게
      // 되고, 그러면 사용자의 자격이 실린 프레임이 아무 데나 열린다
      if (typeof one.path !== 'string' || !one.path.startsWith('/')) return []
      return [
        {
          path: one.path,
          ...(typeof one.height === 'number' ? { height: one.height } : {}),
          ...(typeof one.name === 'string' ? { name: one.name } : {}),
          ...(typeof one.image === 'string' && one.image.startsWith('/')
            ? { image: one.image }
            : {}),
        },
      ]
    })

  const out: SurfaceCard['embeds'] = []
  for (const part of parts) {
    const url = `${publicOrigin}${part.path}${
      delegatedToken === undefined ? '' : `#token=${encodeURIComponent(delegatedToken)}`
    }`
    if (await framable(`${publicOrigin}${part.path}`)) {
      out.push({
        url,
        ...(part.height === undefined ? {} : { height: part.height }),
        ...(part.name === undefined ? {} : { name: part.name }),
      })
      continue
    }
    // 프레임이 막혔다 — 사다리의 둘째 칸으로 내려간다
    if (part.image === undefined) continue
    const picture = await fetchImage(`${publicOrigin}${part.image}`, delegatedToken)
    if (picture === null) continue
    out.push({
      url,
      ...(part.height === undefined ? {} : { height: part.height }),
      ...(part.name === undefined ? {} : { name: part.name }),
      image: { src: picture, alt: part.name ?? fallbackName },
    })
  }
  return out
}

/**
 * 한 번 읽어 JSON으로 푼다. **못 읽으면 `null`이고 그것이 오류가 아니다.**
 *
 * **404를 고장과 가르지 않는다.** ethos 저장소가 *"빈 DB에서 정상"*이라 적어 두었고,
 * mentor의 빈 스포트라이트도 *"not a failure to report to a reader"*다. 부르는 쪽이
 * 할 일은 둘 다 «조각 없음»으로 다루는 것이다.
 */
const fetchJson = async (url: string, bearer?: string): Promise<unknown> => {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      ...(bearer === undefined ? {} : { headers: { authorization: `Bearer ${bearer}` } }),
    })
    if (!response.ok) return null
    return await response.json()
  } catch {
    // 시한 초과·연결 거부·JSON 아님 — 전부 같다
    return null
  }
}

/**
 * 그 방의 이름 — **메뉴가 쓰는 것과 같은 값이다.**
 *
 * 같은 방이 메뉴에서와 화면에서 다르게 불리면 사용자는 두 방으로 읽는다.
 * 그래서 계산을 한 곳에 두고 `hub.ts`가 여기서 가져다 쓴다.
 */
export const labelOf = (channel: ChannelSummary): string | undefined =>
  channel.title ??
  channel.soleMemberName ??
  (channel.agents.length === 1 ? channel.agents[0]?.displayName : undefined)

/**
 * 그 연결이 붙어 있는 기기. `surface`는
 * slime `contracts/common.schema.json#/$defs/surface`의 낱말이다.
 *
 * **검사는 slime이 한다** — 어휘의 정본이 거기이고, society가 목록을 복사해 두면
 * 낱말이 늘 때 두 곳이 갈린다. 모르는 낱말이면 `core`가 던지고 계획이 `null`이 된다.
 */
export type DeviceView = { deviceRef: string; surface: string }

/** 말하지 않은 연결. **종전에는 모든 연결이 이것이었다** */
const WEB: DeviceView = { deviceRef: 'device:web', surface: 'web' }

/**
 * 그 버튼이 무엇을 뜻하는지.
 *
 * **종전에는 파티 전이 하나뿐이었다.** society 자신의 방(`C0`)이 생기면서
 * 방이 내는 행동이 여러 종류가 됐다 — 파티를 만들고, 빈 역할에 들어가고,
 * 에이전트를 계약한다.
 *
 * **꼬리표를 붙인다.** 문자열 하나로 두고 모양으로 가르면(«`:`가 들어 있으면
 * 파티 합류») 새 행동이 늘 때마다 그 규칙이 늘고, 그 규칙은 낸 쪽과 받는 쪽
 * 두 곳에 있게 된다. 여기서 한 번 정하고 Hub는 `kind`만 본다.
 */
export type ChannelAction =
  /** 그 파티를 그 상태로 옮긴다. `C1`의 것이고 종전부터 있던 유일한 종류다. */
  | { kind: 'transition'; to: PartyState }
  /** 파티를 새로 연다. 이름과 역할은 작성 칸에서 온다. */
  | { kind: 'party.create' }
  /** 그 파티의 그 빈 역할에 **자기가** 들어간다. 남을 넣는 길은 두지 않는다. */
  | { kind: 'party.join'; partyId: string; roleKey: string }
  /** 그 파티를 «지금 파티»로 삼는다. 연결에만 남고 저장되지 않는다. */
  | { kind: 'party.select'; partyId: string }
  /** 그 계약을 확인한다. **고용이 열리려면 역할 보유자 전원이 눌러야 한다.** */
  | { kind: 'contract.confirm'; partyId: string; contractId: string }
  /**
   * 그 에이전트와 계약한다 — **고용이 아니다.**
   *
   * 계약이 서고, 전원이 확인하고, 그다음에 고용이 열린다. 셋을 하나로 합치지
   * 않는다: 가운데 확인이 **다인 파티에서는 다른 사람의 행동**이다.
   */
  | { kind: 'contract.create'; partyId: string; agentRef: string; mode: string }

/** 계획과, 그 계획이 그린 버튼이 무엇을 뜻하는지 */
export type ChannelPlan = { plan: unknown; actions: Map<string, ChannelAction> }

/**
 * 그 채널의 계획 하나.
 *
 * **파티 채널이면 전이 명령이 조각으로 들어간다** — `ui-intent.ts`의 `F6`.
 *
 * **`UiIntentProposal`을 그대로 보내지 않고 변환한다.** 그 타입은 society의 REST 소비자를
 * 위한 것이고(`action.href`로 실제 전이를 구동한다 — 시험이 그것을 쓴다), 계약의
 * `semanticComponents`는 **화면에 그릴 조각**이다. **둘은 다른 일을 하므로 둘 다 남는다.**
 *
 * **한글 이름은 `actionLabels`로 따로 간다.** 계약의 `semanticComponents[]`는
 * `additionalProperties: false`라 **이름 칸이 없다** — Kotlin 타입의 `label`은
 * **Hub가 채우는 자리**이고, `AgentFusion`이 `sourceAgent`를 채우는 것과 같은 계열이다.
 * **제출된 것과 Hub가 붙인 것을 섞지 않는다** — 섞으면 감사에서 가릴 수 없다.
 *
 * **증적이 필요한 전이는 버튼이 되지 않는다.** 아래 참조.
 *
 * @returns 계획(`contracts/ui-plan.schema.json`)과 `actionId → 전이 대상` 표.
 *          `core`가 없거나 막히면 `null`
 */
/**
 * **그 방이 개인 공간인가 공동 공간인가**(주관자 확정, 2026-08-28 —
 * *"기본 채널은 개인 공간. 파티 채널은 공동 공간으로 한다."*).
 *
 *   개인 공간   `C0` society 자신의 방 · `C3` 나와 그 에이전트
 *   공동 공간   `C1` 파티 방 · `C4` 길드 방
 *
 * **이 값이 화면의 취급을 가른다** — `personal`이면 렌더러가 가릴 수 있는
 * 것으로 다루고 공유를 막는다.
 *
 * **읽은 방법이 아니라 방의 성격에서 온다.** 종전에는 «대리로 읽었으면
 * personal»이었는데, 파티 방에서는 그것이 틀린다 — 두 사람이 각자의 자격으로
 * 읽어도 **나오는 것은 그 파티의 것**이지 각자의 것이 아니다. 공동 공간에서
 * 그 자료를 personal로 표시하면 **같이 보라고 만든 방의 내용을 가려 버린다.**
 */
const isShared = (kind: ChannelKind): boolean => kind === 'C1' || kind === 'C4'

export const planForChannel = async (
  channel: ChannelSummary,
  device: DeviceView = WEB,
  /** 그 방 상대의 대리 토큰. 저장하지 않고 이 호출로만 흐른다 */
  delegatedToken?: string,
  /**
   * 보고 있는 사람. **`C0`이 이 값으로 갈린다** — 방은 하나인데 «내 파티»와
   * «들어갈 파티»가 사람마다 다르다.
   *
   * 다른 방은 이 값을 쓰지 않는다. 그쪽은 방 자체가 이미 그 사람의 것이다.
   */
  viewer?: string,
  /**
   * **지금 파티** — 스카웃 넷이 어느 파티로 계약할지.
   *
   * 연결에만 산다(`hub.ts`). 저장하지 않는 이유는 그것이 «고른 상태»이지
   * 사실이 아니기 때문이다 — 다른 기기에서 열면 거기서 다시 고른다.
   */
  chosenParty?: string,
  /**
   * 그 사람이 이 방에서 방금 한 말 — **카드를 무엇으로 볼지의 입력.**
   *
   * 연결에만 산다(`hub.ts`). 저장하지 않는 이유는 그것이 «지금 보고 싶은
   * 것»이지 사실이 아니기 때문이다 — 다시 열면 그 방의 기본 카드로 돌아온다.
   */
  ask?: string,
): Promise<ChannelPlan | null> => {
  const slime = core()
  if (slime === null) return null

  // **사람이 읽을 말은 `labels`로 따로 간다** — 계약에 그 칸이 없다.
  // 모양은 `{ role: { name, summary, actions } }`
  const labels: Record<string, ComponentLabel> = {}
  const components: Record<string, unknown>[] = []

  // **그 방의 이름을 못 내면 조각도 내지 않는다.** 종전에는 늘 냈고, 그 결과
  // 화면에 `<h3>channel</h3>`짜리 **빈 상자**가 떴다 — 이름 없는 빈 상자는
  // 아무것도 말하지 않으면서 자리만 차지한다. 메뉴가 쓰는 그 이름을 그대로 쓴다
  const channelName = labelOf(channel)
  if (channelName !== undefined) {
    components.push({
      role: 'channel',
      contentRef: `artifact://society/channel/${channel.channelId}`,
      // **계약이 둘을 필수로 둔다.** 채널 자체는 금액도 자산도 담지 않는다
      risk: 'low',
      privacy: 'personal',
    })
    // **에이전트가 자기를 소개한 한 줄을 함께 낸다.** 방 이름만 있으면 «여기서
    // 무엇을 할 수 있는지»를 사람이 알 길이 없다 — 특히 아직 아무것도 안 뜬 방에서.
    //
    // **에이전트가 쓴 말을 그대로 쓴다.** society가 지어내면 그 에이전트가 스스로
    // 밝힌 것과 다른 말이 화면에 뜬다(`V-4`).
    const intro = await agentIntro(channel)

    // **잔액은 타이틀에 붙는다**(주관자 확정, 2026-08-29).
    //
    // 종전에는 조각 하나를 따로 냈다. 그러면 **얼마가 있는지가 지나가는
    // 조각 중 하나**가 되어 스크롤 밖으로 나가고, 정작 돈이 나가는 버튼을
    // 누를 때는 안 보인다 — 타이틀은 늘 맨 위에 있다.
    //
    // 그리고 조각 하나를 돌려받는다: 자리가 좁은 표면에서 참고가 행동을
    // 밀어내던 문제가 사라진다.
    // `mineHere`는 아래에서 정해진다 — 여기서는 그 조건을 그대로 다시 쓴다.
    // 「기본 채널이면서 보는 사람이 있다」가 개인 지갑을 낼 조건이다.
    const purse =
      channel.kind === 'C0' && viewer !== undefined ? await personalBalance(viewer) : null
    const wallet =
      channel.partyId !== null
        ? choFam(await balanceOf(channel.partyId))
        : purse === null
          ? null
          : choFam(purse)

    labels['channel'] = {
      // **이름과 잔액을 가운뎃점으로 잇는다** — 프레임 카드 제목이
      // «사이트 · 조각»인 것과 같은 모양이다.
      name: wallet === null ? channelName : `${channelName} · ${wallet}`,
      ...(intro === null ? {} : { summary: intro }),
    }
  }

  // **society가 답한다 — 카드 위에서**(주관자 확정, 2026-08-28).
  //
  // 말한 것이 카드를 바꾸는데, **바뀐 화면만으로는 왜 바뀌었는지 알 수 없다.**
  // 무엇을 반영했는지 society가 그 자리에서 말한다.
  //
  // **내용을 해석하지 않는다.** 무엇이 골라졌는지는 상대가 카드로 말하고,
  // society는 «당신이 한 말을 이 방에 반영했다»까지만 말한다 — 두 곳이 같은
  // 것을 말하면 곧 갈린다.
  //
  // 표면이 없는 방에서는 내지 않는다 — 반영할 곳이 없다.
  const hasSurface =
    channel.surfaceAnsName !== null ||
    (channel.kind === 'C3' && channel.agents.length === 1)
  const said = ask?.trim()
  // **읽는다고 적은 상대의 방에서만 말한다**(규격 §3.1 `params.ask`).
  //
  // 종전에는 표면이 있기만 하면 적었다. 그런데 **`ask`를 읽는 표면은 하나뿐이고**
  // 나머지는 인자를 받지도 않는다 — 그 방들에서 society는 *"전했습니다.
  // 카드 1장이 왔습니다"*라고 적었고, **카드는 늘 같은 것이었다.** 사람은
  // 「말이 반영된다」고 배우는데 반영된 적이 없다.
  //
  // **못 읽은 카드는 침묵이 아니다.** 선언은 있는데 상대에 닿지 못한 것이라
  // 그 사실을 말한다 — 아래 `outcome`의 첫 갈래가 그 자리다.
  //
  // **말이 없으면 묻지도 않는다.** 카드는 캐시되지만 첫 방문에는 왕복이 있고,
  // 아무 말도 안 한 방에서 그 값을 치를 이유가 없다.
  const declared = said === undefined || said === '' ? null : await surfaceOf(channel)
  const answering =
    hasSurface && said !== undefined && said !== '' && (declared === null || declared.card.surfaceAsk)
  if (answering) {
    // **자리는 지금 잡고 말은 나중에 채운다.** 결과를 알려면 표면을 읽어야
    // 하는데, 그 뒤에 밀면 답이 카드 아래로 내려간다 — 조각의 순서가 곧
    // 화면의 순서다. `labels`는 표라서 순서와 무관하다.
    components.push({
      role: ASK_ECHO_ROLE,
      contentRef: `artifact://society/channel/${channel.channelId}/ask`,
      risk: 'low',
      // 그 사람이 한 말이고 그 사람의 화면에만 반영된다
      privacy: 'personal',
    })
  }

  // **그 에이전트가 연 읽기를 한 줄 얹는다.** 못 읽으면 조각이 빠질 뿐 방은 열린다
  const surface = await readAgentSurface(channel, delegatedToken, ask)

  if (answering) {
    // **무엇을 했고 어떻게 되었는지**(주관자 확정, 2026-08-28).
    //
    // society는 자기가 한 일을 안다 — 누구에게 전했고 무엇이 돌아왔는지.
    // **내용은 여전히 해석하지 않는다**: 몇 장이 왔는지는 사실이고, 그 카드가
    // 무엇인지는 카드가 스스로 말한다.
    // **메뉴가 쓰는 이름을 그대로 쓴다.** `guild.watch.v1` 같은 등록명은
    // 계약값이지 사람이 부르는 말이 아니고(`V-4`), 같은 방이 메뉴에서와
    // 여기서 다르게 불리면 사용자는 두 곳으로 읽는다.
    const to = channelName ?? '상대'
    const outcome = !surface.reached
      ? '답을 받지 못했습니다. 잠시 뒤 다시 말씀해 주세요.'
      : surface.cards.length === 0
        ? '낼 카드가 없다고 답했습니다.'
        : `카드 ${surface.cards.length}장이 왔습니다.`

    labels[ASK_ECHO_ROLE] = {
      name: 'society가 한 일',
      // **되돌리는 길을 함께 적는다.** 좁혀 놓고 푸는 법을 안 적으면 사람이
      // 방을 잘못 연 줄 안다.
      summary:
        `「${said}」를 ${to}에 전했습니다.\n` +
        `${outcome}\n` +
        '다른 것을 말하면 다시 고릅니다.',
    }
  }

  // **카드 하나가 API 하나다.** 에이전트가 그때그때 낼 것을 정하고, society는
  // 그것을 순서대로 조각으로 옮긴다 — 무엇을 낼지 짐작하지 않는다.
  surface.cards.forEach((entry, card) => {
    // 카드가 하나뿐이면 번호를 붙이지 않는다 — 없는 구분이 있는 것처럼 보인다
    const at = surface.cards.length > 1 ? `.${card}` : ''
    const readRole = `${AGENT_READ_ROLE}${at}`
    components.push({
      role: readRole,
      contentRef: `artifact://society/channel/${channel.channelId}/agent-read${at}`,
      // **이 칸이 화면의 취급을 가른다**(가림·공유 가능 여부). 대리로 읽은 것은
      // 그 사람의 것이므로 `personal`이고, 공개 표면은 `public`이다
      risk: 'low',
      privacy: isShared(channel.kind) ? 'public' : surface.personal ? 'personal' : 'public',
    })
    labels[readRole] = { name: entry.name, summary: entry.text }

    // **조각마다 제안 하나씩.** 여럿을 한 조각에 합치지 않는다 — 조각이 곧 읽는
    // 사람이 지나가는 단위이고(`Alt+↓`), 합치면 «둘 중 무엇을 보는 중인지»가
    // 흐려진다. **그래서 slime 계약은 «조각 하나에 프레임 하나»로 그대로다.**
    entry.embeds.forEach((part, index) => {
      const role = `${AGENT_EMBED_ROLE}${at}.${index}`
      components.push({
        role,
        contentRef: `artifact://society/channel/${channel.channelId}/agent-embed${at}/${index}`,
        risk: 'low',
        privacy: isShared(channel.kind) ? 'public' : surface.personal ? 'personal' : 'public',
        // **«들일 수 있다»만 말한다.** 실제로 들일지는 계획기가 정한다 —
        // 워치·글래스에 웹페이지를 띄우면 화면이 통째로 어긋난다.
        //
        // 프레임이 막힌 조각에는 `embed`가 없고 `image`만 있다
        ...(part.image === undefined ? { embed: part } : { image: part.image }),
      })
      // **제목은 «어느 사이트인가»다.** 조각 안에 그 화면 자신의 제목이 이미
      // 있으므로, 카드에 같은 말을 또 적으면 **한 화면에 같은 제목이 둘** 뜬다.
      //
      // 카드가 답해야 하는 것은 «이 안이 무엇인가»가 아니라 **«이것이 누구의
      // 화면인가»**다 — 그것은 안에서 알 수 없다.
      const site = new URL(part.url).host
      labels[role] = {
        name:
          entry.embeds.length > 1 && part.name !== undefined ? `${site} · ${part.name}` : site,
      }
    })

    // **실제 화면이 있으면 자체 카드를 내지 않는다.** 사다리의 칸은 **대안이지
    // 겹치는 것이 아니다** — 프레임 안에 이미 그 입력이 있는데 society가 같은
    // 입력을 또 그리면 **같은 일을 하는 곳이 둘**이 되고, 어느 쪽에 넣은 것이
    // 저장되는지 사람이 알 수 없다.
    if (entry.need === undefined || entry.embeds.length > 0) return

    const inputRole = `${AGENT_INPUT_ROLE}${at}`
    const submitRole = `${AGENT_SUBMIT_ROLE}${at}`
    components.push({
      role: inputRole,
      contentRef: `artifact://society/channel/${channel.channelId}/agent-input${at}`,
      // **초안을 보관하지 않는다.** `personal`한 입력이 `persisted`면 서버가
      // 24시간 들고 있게 되고, 대리 토큰조차 저장하지 않기로 한 자리에서
      // **초안으로는 저장하는** 모순이 된다
      compose: surface.personal ? 'notPersisted' : 'persisted',
      risk: 'low',
      privacy: isShared(channel.kind) ? 'public' : surface.personal ? 'personal' : 'public',
    })
    labels[inputRole] = {
      name: entry.need.name,
      ...(entry.need.hint === undefined ? {} : { summary: entry.need.hint }),
    }

    // **작성 영역은 행동이 아니다**(slime `IntentComponent.compose`) — 전송을
    // 따로 낸다. 그 행동은 **자격이 필요하므로 화면이 실행한다**
    components.push({
      role: submitRole,
      contentRef: `artifact://society/channel/${channel.channelId}/agent-input${at}`,
      actions: [AGENT_SUBMIT_ACTION],
      // Hub가 토큰을 들고 있으면 15분 뒤 조용히 낡는다
      byHost: true,
      risk: 'low',
      privacy: isShared(channel.kind) ? 'public' : surface.personal ? 'personal' : 'public',
    })
    labels[submitRole] = { name: '보내기', actions: { [AGENT_SUBMIT_ACTION]: '보내기' } }
  })

  let requiresConfirmation = false

  // **조각 id로 곧장 아는 행동.** society 자신의 방(`C0`)이 내는 것들이다 —
  // 파티 전이처럼 «역할.대상»으로 결정되지 않는다.
  const roomActions = new Map<string, ChannelAction>()

  // ── society 자신의 방 ────────────────────────────────────────────────────
  //
  // **여기서 파티가 생기고 사람이 찬다.** 주관자 확정 — *"society 자체도 채널에
  // 포함. society 내에서 파티 선택, 에이전트 계약(스카웃 넷)"* ·
  // ***"사람을 찾지 않고 파티를 만들거나 파티에 들어간다."***
  //
  // **사람 목록이 없다.** 파티가 목록에 서고 사람이 그 자리에 들어간다 — 그
  // 반대가 아니다. 그래서 이 방에는 남의 이름을 찾는 자리가 없고, 가명을 두기로
  // 한 판단(`pseudonym.ts`)과도 어긋나지 않는다.
  // **파티 창설·가입은 길드에서 한다**(주관자 확정, 2026-08-28). 길드는
  // *"파티 형성이 일어나는 모집단"*이고(chofam §14.2), 만들고 들어가는 것이
  // 곧 그 형성이다 — society 자신의 방에 두었던 것을 옮긴다.
  //
  // **내 파티는 남는다.** 그것은 결합이 아니라 «내가 어디에 속했는가»이고,
  // 기본 채널이 개인 공간이므로 그 자리다.
  const forming = channel.kind === 'C4' && viewer !== undefined
  const mineHere = channel.kind === 'C0' && viewer !== undefined

  if (forming) {
    // 1. 파티 만들기 — 이름을 적고 보낸다.
    components.push({
      role: PARTY_CREATE_ROLE,
      contentRef: `artifact://society/channel/${channel.channelId}/party-create`,
      // 작성 중인 이름은 그 사람의 것이지만 **보관할 이유가 없다** — 보내면
      // 파티가 되고, 안 보내면 없던 일이다
      compose: 'notPersisted',
      risk: 'low',
      privacy: 'personal',
    })
    labels[PARTY_CREATE_ROLE] = {
      name: '파티 만들기',
      summary: '이름을 적으면 그 이름으로 파티가 열립니다. 역할은 만든 뒤에 채웁니다.',
    }
    components.push({
      role: PARTY_CREATE_SUBMIT_ROLE,
      contentRef: `artifact://society/channel/${channel.channelId}/party-create`,
      actions: [PARTY_CREATE_ACTION],
      risk: 'low',
      privacy: 'personal',
    })
    // **조각 이름을 비운다.** 버튼의 말이 이미 «만들기»라, 조각에도 같은 이름을
    // 주면 화면에 「만들기 / 만들기」가 나란히 뜬다 — 프레임 카드에서 제목이
    // 둘 뜬 것과 같은 자리다(실측).
    labels[PARTY_CREATE_SUBMIT_ROLE] = {
      name: '',
      actions: { [PARTY_CREATE_ACTION]: '만들기' },
    }
    roomActions.set(`${PARTY_CREATE_SUBMIT_ROLE}.${PARTY_CREATE_ACTION}`, { kind: 'party.create' })

    // 2. 들어갈 파티 — 빈 역할마다 버튼 하나.
    //
    // **버튼이 역할 단위다.** 파티 단위로 두면 «어느 자리에 들어가는가»를
    // 사람이 고를 수 없고, 그것은 그 사람이 무엇을 맡는지가 사후에 정해진다는 뜻이다.
    // **자르고, 자른 것을 말한다.** 방은 버튼을 무한정 낼 수 있다 —
    // 시험 DB에 44개가 쌓여 있었고 그만큼의 버튼이 그려졌다. 조용히 자르면
    // 화면이 «이게 전부»로 읽히므로 «더 있다»를 함께 낸다.
    const OPEN_LIMIT = 5
    const found = await listOpenParties(viewer, OPEN_LIMIT)
    const open = found.slice(0, OPEN_LIMIT)
    const more = found.length > OPEN_LIMIT
    components.push({
      role: OPEN_PARTIES_ROLE,
      contentRef: `artifact://society/channel/${channel.channelId}/open-parties`,
      risk: 'low',
      privacy: 'public',
    })
    labels[OPEN_PARTIES_ROLE] = {
      name: '들어갈 파티',
      summary:
        open.length === 0
          ? '지금 모집 중인 파티가 없습니다.'
          : open.map(partyLine).join('\n') + (more ? '\n외 더 있습니다' : ''),
    }

    open.forEach((party: PartyCard, index: number) => {
      party.openRoles.forEach((role, at: number) => {
        const joinRole = `${PARTY_JOIN_ROLE}.${index}.${at}`
        const action = joinAction(index, at)
        components.push({
          role: joinRole,
          contentRef: `artifact://society/channel/${channel.channelId}/open-parties`,
          actions: [action],
          risk: 'low',
          privacy: 'public',
        })
        const name = party.title ?? '이름 없는 파티'
        labels[joinRole] = {
          name: `${name} · ${role.label}`,
          actions: { [action]: '들어가기' },
        }
        roomActions.set(`${joinRole}.${action}`, {
          kind: 'party.join',
          partyId: party.id,
          roleKey: role.roleKey,
        })
      })
    })
  }

  // **파티 방에는 그 파티가 적립한 몫을 낸다**(주관자 확정, 2026-08-29).
  //
  // **잔고와 적립은 다르다.** 잔고는 «쓸 수 있는 것»이고 적립은 «들어온 것»이다 —
  // 쓴 만큼 잔고는 줄지만 적립은 줄지 않는다. 파티 화면이 답해야 하는 것은
  // «이 파티가 얼마를 벌었는가»이므로 둘을 함께 낸다.
  // **쓸 수 있는 것은 타이틀에 있고, 여기는 «얼마를 벌었는가»다.**
  //
  // 잔고는 쓴 만큼 줄지만 적립은 줄지 않는다 — 둘을 한 줄에 두면 어느 쪽이
  // 준 것인지 읽는 사람이 매번 갈라 봐야 한다. 타이틀이 «지금»을 말하므로
  // 이 조각은 «그동안»만 말한다.
  if (channel.partyId !== null && roomyEnough(device)) {
    const accrued = await partyAccrued(channel.partyId)
    components.push({
      role: CREDIT_ROLE,
      contentRef: `artifact://society/party/${channel.partyId}/credit`,
      risk: 'low',
      // **공동 공간이다.** 파티의 것이지 개인의 것이 아니다
      privacy: 'public',
    })
    labels[CREDIT_ROLE] = {
      name: '파티 적립',
      summary: `그동안 ${choFam(accrued)}`,
    }
  }

  // **확인이 도착해야 흐름이 이어진다.**
  //
  // 고용은 *"역할 보유자 전원이 그 계약을 확인"*해야 열린다(`hire`). 그런데
  // 계약이 생겼다는 사실이 **다른 사람 화면에 뜨는 경로가 없었다** — 만든
  // 사람만 알고, 나머지는 모르고, 고용은 영영 409였다.
  //
  // **이것이 정확히 `action`이다** — 지금 사람이 해야 하는 일.
  if (channel.partyId !== null && viewer !== undefined) {
    const pending = await listPendingConfirmations(channel.partyId, viewer)
    pending.forEach((contract, index) => {
      const role = `${CONFIRM_ROLE}.${index}`
      const action = `${CONFIRM_ACTION}${index}`
      components.push({
        role,
        contentRef: `artifact://society/party/${channel.partyId}/contract/${contract.contractId}`,
        actions: [action],
        // **돈이 걸린 확인이다.** 이 확인이 모이면 고용이 열리고 잔고가 준다 —
        // 계획기가 확인 관문을 붙이는 자리다.
        risk: 'high',
        privacy: 'public',
      })
      requiresConfirmation = true
      // **견적서와 계약을 한 카드에 낸다**(주관자 확정, 2026-08-29).
      //
      // 둘로 나누면 «무엇에 동의하는가»가 두 조각에 흩어지고, 확인 버튼은
      // 그중 하나에만 붙는다 — 누르는 사람이 나머지 하나를 봤는지 알 수 없다.
      // **동의는 한 자리에서 일어나야 하므로 볼 것도 한 자리에 있다.**
      //
      // 해시를 **앞 열두 자만** 적는다. 64자를 그대로 두면 화면이 그것으로
      // 덮이고, 사람이 눈으로 대조하는 자리도 아니다 — 대조는 기계가 한다.
      const short = (hash: string): string => hash.slice(0, 12)
      const 무엇 =
        contract.agentName === null
          ? '계약'
          : `${contract.agentName}${contract.unitPrice === null ? '' : ` · ${choFam(contract.unitPrice)}`}`
      labels[role] = {
        name: '확인 대기',
        summary:
          `${무엇}\n` +
          (contract.quoteRef === null
            ? '견적서가 없는 계약입니다.\n'
            : `견적서 ${contract.quoteRef}\n  ${short(contract.quoteHash ?? '')}\n`) +
          `계약서 ${contract.documentRef}\n  ${short(contract.documentHash)}\n` +
          '전원이 확인해야 고용이 열립니다.',
        actions: { [action]: '확인' },
      }
      roomActions.set(`${role}.${action}`, {
        kind: 'contract.confirm',
        partyId: channel.partyId as string,
        contractId: contract.contractId,
      })
    })
  }

  // **기본 채널은 개인 공간이다**(주관자 확정, 2026-08-28). 그래서 «내가 어디에
  // 속했는가»가 여기 선다 — 결합은 길드에서 일어나고, 그 결과는 내 것이다.
  if (mineHere) {
    const mine = await listMyParties(viewer)
    components.push({
      role: MY_PARTIES_ROLE,
      contentRef: `artifact://society/channel/${channel.channelId}/my-parties`,
      risk: 'low',
      privacy: 'personal',
    })
    labels[MY_PARTIES_ROLE] = {
      name: '내 파티',
      summary:
        mine.length === 0
          ? '아직 든 파티가 없습니다. 길드에서 파티를 만들거나 모집 중인 파티에 들어갈 수 있습니다.'
          : mine.map(partyLine).join('\n'),
    }

    // **어느 파티로 계약할지 고른다.** 파티가 하나면 고를 것이 없으므로 그것이
    // 곧 지금 파티다 — 버튼 하나짜리 선택은 선택이 아니다.
    const only = mine.length === 1 ? mine[0]?.id : undefined
    const current = chosenParty ?? only

    if (mine.length > 1) {
      mine.forEach((party, index) => {
        const role = `${PARTY_SELECT_ROLE}.${index}`
        const action = `pick${index}`
        components.push({
          role,
          contentRef: `artifact://society/channel/${channel.channelId}/my-parties`,
          actions: [action],
          risk: 'low',
          privacy: 'personal',
        })
        labels[role] = {
          name: party.title ?? '이름 없는 파티',
          actions: { [action]: party.id === current ? '고른 파티' : '이 파티로' },
        }
        roomActions.set(`${role}.${action}`, { kind: 'party.select', partyId: party.id })
      })
    }

    // **스카웃 넷은 society에 있다**(주관자 확정, 2026-08-28).
    //
    // 계약은 파티가 맺지만 **찾는 일은 개인이 한다** — 어느 파티로 할지는
    // 고른 것에서 온다. 붙는 곳은 여전히 그 파티의 방이다.
    const scoutable = await listScoutable()
    components.push({
      role: SCOUT_ROLE,
      contentRef: `artifact://society/channel/${channel.channelId}/scout`,
      risk: 'low',
      privacy: 'personal',
    })
    labels[SCOUT_ROLE] = {
      name: '스카웃 넷',
      summary:
        scoutable.length === 0
          ? '계약할 수 있는 에이전트가 없습니다. 단가가 등재되면 여기에 섭니다.'
          : scoutable
              // **단가도 금액이다** — 표기는 `display.ts`가 정한다(확정 ②).
              .map((entry) => `· ${entry.displayName} — ${entry.mode} ${choFam(entry.unitPrice)}`)
              .join('\n') +
            (current === undefined ? '\n\n먼저 계약할 파티를 골라 주세요.' : ''),
    }

    // **파티가 정해져야 버튼이 뜬다.** 정해지지 않은 채로 그리면 누를 때
    // «어느 파티로?»가 되고, 그 물음은 화면이 아니라 코드가 답하게 된다.
    if (current !== undefined) {
      scoutable.forEach((entry, index) => {
        const role = `${HIRE_ROLE}.${index}`
        const action = `hire${index}`
        components.push({
          role,
          contentRef: `artifact://society/channel/${channel.channelId}/scout`,
          actions: [action],
          // **계약은 아직 돈이 나가지 않는다** — 고용이 그 자리다. 여기에
          // 고위험을 걸면 확인 관문이 두 번 붙고, 그 마찰이 지키는 것이 없다.
          risk: 'low',
          privacy: 'personal',
        })
        labels[role] = {
          name: `${entry.displayName} · ${entry.mode}`,
          actions: { [action]: `계약 (${choFam(entry.unitPrice)})` },
        }
        roomActions.set(`${role}.${action}`, {
          kind: 'contract.create',
          partyId: current,
          agentRef: entry.agentRef,
          mode: entry.mode,
        })
      })
    }
  }

  // **`semanticRole`별로 묶는다.** 위험도가 그 단위로 갈리기 때문이다 —
  // 전이마다 조각을 따로 두면 저위험 전이도 고위험 조각에 섞여 그렇게 그려지고,
  // 전부를 한 조각에 담으면 반대로 고위험이 낮게 그려진다
  const grouped = new Map<
    string,
    { actions: PartyState[]; labels: Record<string, string>; risk: string }
  >()

  if (channel.partyId !== null) {
    const party = await getParty(channel.partyId)

    for (const intent of buildTransitionIntents(party)) {
      // **증적이 필요한 전이는 버튼으로 내지 않는다.** `slime.user.action` 봉투는
      // `{ actionId }` 하나뿐이라 증적을 실을 자리가 **없다** — 그려도 누르면
      // 반드시 409다. 실측으로 확인했다: `Settling`에서 *정산 실행 확인*이
      // `risk: high`로 나오고 있었다 (그때는 정책 표가 없어 **확인 관문도 없었다** —
      // 고위험 버튼이 그냥 눌렸다).
      //
      // **판정이 아니라 데이터 읽기다.** `ui-intent.ts`가 이미 `requires`에
      // 적어 두었고 여기서 그것을 버리고 있었다. 가드를 복제하는 것이 아니다 —
      // 상황상 막힌 것(미충원·전원 미확인·솔로 종단)은 그대로 버튼으로 내고,
      // 누르면 `assertGuard`의 한글 사유가 화면에 뜬다
      if (intent.requires.length > 0) continue

      // **`action.body`가 `Record<string, unknown>`이라 타입이 지워졌다.**
      // `buildTransitionIntents`가 `ALLOWED_TRANSITIONS[party.state]`에서 채운 값이므로
      // 여기서 되살리는 것은 지어내기가 아니라 **같은 모듈이 지웠던 것의 복구**다
      const to = intent.action.body['to'] as PartyState | undefined
      if (typeof to !== 'string') continue
      // `adaptationCeiling: verified`가 곧 고위험이다 — 표현 변형을 막는 그 값이
      // 계약에서는 `risk`로 나타난다
      const verified = intent.adaptationCeiling === 'verified'
      if (verified) requiresConfirmation = true

      const group = grouped.get(intent.semanticRole) ?? {
        actions: [],
        labels: {},
        risk: verified ? 'high' : 'low',
      }
      group.actions.push(to)
      group.labels[to] = intent.label
      grouped.set(intent.semanticRole, group)
    }

    // **역할 충원 상태.** 이 조각이 담을 수 있는 유일한 사실이다 — 아래 참조.
    // 버튼이 왜 막히는지를 미리 말해 준다(`Recruiting → Contracting`은
    // 미충원이면 409다)
    const unfilled = party.roles.filter((role) => role.filledBy === null).length
    const summary =
      party.roles.length === 0
        ? undefined
        : unfilled === 0
          ? `역할 ${party.roles.length}자리 전원 충원`
          : `역할 ${party.roles.length}자리 중 ${unfilled}자리 비어 있음`

    for (const [role, group] of grouped) {
      components.push({
        role,
        contentRef: `artifact://society/party/${party.id}/transitions`,
        // 렌더러가 되돌려 보낼 행동 ID들. Hub가 `pairActions`의 표로 되짚는다
        actions: group.actions,
        risk: group.risk,
        privacy: 'personal',
      })
      labels[role] = {
        name: GROUP_NAME[role] ?? role,
        ...(summary === undefined ? {} : { summary }),
        actions: group.labels,
      }
    }
  }

  const request = {
    taskId: channel.channelId,
    // **채널마다 1로 시작한다.** 계획이 바뀔 때 올릴 값이고, 지금은 계획이
    // 채널당 하나뿐이라 늘 1이다 — 늘어나는 순간 이 자리가 그것을 나른다
    stateVersion: 1,
    // **정책 게이트가 보는 것은 이 값이다** — 조각의 `risk`가 아니다
    // (`VariantPlanner:244` — `risk = request.taskRisk`). 종전에는 보내지 않아
    // 파서가 `"low"`로 채웠고, **고위험이 게이트에 닿지 않았다.**
    //
    // **조각 중 최고를 싣는다.** `policyDecision`은 계획당 하나이고
    // **조각별 관문은 계약에 없다** — 그래서 고위험이 하나라도 있으면 그 화면의
    // 행동이 **전부** 확인 전까지 잠긴다.
    //
    // **오늘은 그 대가가 물리지 않는다.** 버튼이 되는 전이 중 고위험은
    // `Contracting → Executing` 하나뿐이고 그 상태에는 다른 전이가 없다
    // (`Settling → Completed`는 증적이 필요해 버튼이 아니다).
    // 고위험과 저위험이 한 상태에 섞이면 그때 물린다.
    taskRisk: requiresConfirmation ? 'high' : 'low',
    trigger: 'userAction',
    snapshotRef: `snapshot://society/channel/${channel.channelId}`,
    // **계약 형식이다** — slime `contracts/ui-intent-proposal.schema.json`.
    // Kotlin 내부 타입(`IntentProposal`)과 모양이 다르고, **보내는 쪽은 계약을 따른다.**
    proposal: {
      specVersion: 'slime.ui-intent/1.0',
      proposalId: `society-${channel.channelId}`,
      taskId: channel.channelId,
      agent: {
        // **society가 낸 것임을 밝힌다.** 감사에서 제안자를 가릴 수 있어야 한다
        id: 'agent:society',
        version: '1.0.0',
        trustTier: 'system',
      },
      // 관측이 아니라 society가 소유한 사실이므로 추정이 섞이지 않는다
      confidence: 1,
      expiresAt: '2099-01-01T00:00:00Z',
      semanticComponents: components,
      // 고위험 전이가 하나라도 있으면 확인을 요구한다 — `D-9`가 그 자리다
      ...(requiresConfirmation ? { constraints: { requiresConfirmation: true } } : {}),
    },
    // **제안 밖이다.** 계약에 사람이 읽을 말이 들어갈 칸이 없어 Hub가 붙이는 값으로
    // 나른다. 모양은 `{ role: { name, summary, actions } }`
    labels,
    // **렌더러가 말한 기기다.** 이 값으로 밀도·목표 크기·수단이 갈리고
    // **행동 개수가 잘린다**(워치 1·글래스 0). 말하지 않으면 웹으로 본다 —
    // 종전에는 늘 웹이었다
    target: device,
  }

  let out: string
  try {
    out = slime.plan(policy(), JSON.stringify(request))
  } catch {
    // 파서가 던진 것이다 — **재료가 계약과 어긋났다.** 채널은 그대로 열어 둔다
    return null
  }
  const parsed: unknown = JSON.parse(out)
  // 막힌 것은 계획이 아니다. 부르는 쪽이 봉투로 내보내지 않도록 여기서 가른다
  if (typeof parsed === 'object' && parsed !== null && 'blocked' in parsed) return null

  return { plan: parsed, actions: pairActions(parsed, grouped, roomActions) }
}

/**
 * `actionId → 전이 대상` 표.
 *
 * **여기서 만든다.** 후보(무엇을 보냈나)와 결과(무엇이 돌아왔나)가 **동시에 손에 있는
 * 유일한 자리**이기 때문이다. Hub로 미루면 계획을 다시 만들어야 한다.
 *
 * **쪼개지 않고 만들어서 견준다.** `VariantPlanner`가 `componentId`를
 * `"${role}.${action}"`으로 붙이는데 **역할 이름에도 점이 있다** —
 * `payment.confirm` + `Completed` → `payment.confirm.Completed`. `.`로 쪼개면
 * 여기서 깨진다. 후보를 놓고 만들어 견주면 안 깨진다.
 *
 * `actionId`(`act.…`)의 접두 규칙은 **몰라도 된다** — slime이 붙여 돌려준 값을
 * 그대로 열쇠로 쓴다.
 */
const pairActions = (
  plan: unknown,
  grouped: Map<string, { actions: PartyState[] }>,
  /**
   * 조각 id로 곧장 아는 행동. **파티 전이가 아닌 것들이 여기로 온다.**
   *
   * 전이는 `역할.대상상태`로 조각 id가 결정되지만, «이 파티의 이 역할에
   * 들어간다»는 그 모양에 담기지 않는다 — 담으려면 조각 id에 값을 인코딩하게
   * 되고, 그러면 **id의 모양이 계약**이 되어 낸 쪽과 받는 쪽 두 곳에 산다.
   */
  direct: Map<string, ChannelAction>,
): Map<string, ChannelAction> => {
  const paired = new Map<string, ChannelAction>()
  const components = (plan as { components?: unknown }).components
  if (!Array.isArray(components)) return paired

  for (const raw of components) {
    const component = raw as { componentId?: unknown; actionId?: unknown }
    const { componentId, actionId } = component
    if (typeof componentId !== 'string' || typeof actionId !== 'string') continue

    const known = direct.get(componentId)
    if (known !== undefined) {
      paired.set(actionId, known)
      continue
    }

    for (const [role, group] of grouped) {
      const to = group.actions.find((action) => `${role}.${action}` === componentId)
      if (to !== undefined) {
        paired.set(actionId, { kind: 'transition', to })
        break
      }
    }
  }
  return paired
}
