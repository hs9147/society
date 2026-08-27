import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { config } from './config.js'
import { readCard } from './gateway.js'
import type { ChannelSummary } from './messaging.js'
import { getParty, type PartyState } from './party.js'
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

/** 그 방의 에이전트에게서 한 줄을 읽어 온다. 못 읽으면 `null` — **오류가 아니다** */
const readAgentSurface = async (
  channel: ChannelSummary,
  /**
   * 그 방 상대의 **대리 토큰.** 화면이 사람이 방을 연 뒤에 보내 준다.
   *
   * **어디에도 저장되지 않는다** — 이 호출의 인자로만 살고 응답과 함께 사라진다.
   * 「쓰고 버린다」가 아니라 **둘 곳이 없다**는 편이 잊을 자리가 없다.
   */
  delegatedToken?: string,
): Promise<{
  name: string
  text: string
  personal: boolean
  /** 그 에이전트가 받아야 답할 수 있다고 말한 것(규격 §3.1 `need`) */
  need?: { name: string; hint?: string }
  /**
   * 방에 들일 그 에이전트의 화면 **조각들**. 대리 토큰이 조각(`#`)으로 붙는다.
   *
   * **프레임이 거부되는 것은 여기 오지 않는다** — `readCard`가 미리 보고 걸렀다.
   */
  embeds: { url: string; height?: number; name?: string; image?: { src: string; alt: string } }[]
} | null> => {
  if (channel.kind !== 'C3') return null
  // `C3`는 에이전트 하나짜리 방이다. 둘 이상이면 어느 쪽 표면인지 정해지지 않으므로 내지 않는다
  if (channel.agents.length !== 1) return null
  const ansName = channel.agents[0]?.ansName
  if (typeof ansName !== 'string') return null

  const endpoint = config.agentEndpoints[ansName]
  const origin = agentOrigin(ansName)
  if (endpoint === undefined || origin === undefined) return null

  // **카드가 선언했으면 그것을 쓴다.** 그러면 에이전트가 늘어도 society는 그대로다 —
  // 아래 표는 **아직 선언하지 않은 에이전트를 위한 대비책**으로만 남는다
  const card = await readCard(endpoint).catch(() => null)
  const declared = card?.surfacePath ?? null

  if (declared !== null && card !== null) {
    // **모르는 요구에는 부르지 않는다.** `auth`에 이 판이 모르는 낱말이 오면
    // 공개로 떨어뜨리는 것도 대리로 읽는 것도 틀렸다
    if (card.surfaceAuth === 'unknown') return null
    // 대리인데 토큰이 없으면 **부르지 않는다.** 무인증으로 던져 401을 받는 것은
    // 상대의 로그를 더럽히고 얻는 것이 없다
    if (card.surfaceAuth === 'delegated' && delegatedToken === undefined) return null
    const body = await fetchJson(
      `${origin}${declared}`,
      card.surfaceAuth === 'delegated' ? delegatedToken : undefined,
    )
    // **모양이 계약으로 고정돼 있다.** society가 남의 JSON을 해석하지 않는다 —
    // 해석 규칙을 카드에 실으면 그 문제가 카드로 옮겨갈 뿐 사라지지 않는다
    const surface = body as {
      title?: unknown
      text?: unknown
      need?: { kind?: unknown; name?: unknown; hint?: unknown }
    } | null
    if (typeof surface?.title === 'string' && typeof surface.text === 'string') {
      const title = surface.title
      if (surface.text.trim().length > 0) {
        // **`kind`가 `text`인 것만 받는다.** 모르는 종류를 입력칸으로 만들면
        // 사용자가 넣은 것을 상대가 못 읽고, 그 실패는 제출한 뒤에 나타난다
        const need =
          surface.need?.kind === 'text' && typeof surface.need.name === 'string'
            ? {
                name: surface.need.name,
                ...(typeof surface.need.hint === 'string' ? { hint: surface.need.hint } : {}),
              }
            : undefined
        // **프레임은 공개 주소여야 한다.** 읽기는 society가 서버에서 부르므로
        // 내부 이름(`http://afo:8730`)이 맞지만, **프레임은 브라우저가 부른다** —
        // 도커 내부 이름은 브라우저에게 존재하지 않는 주소이고, 그때 화면에는
        // **빈 칸만 남는다.** 카드의 `url`이 바깥에서 부르는 주소를 이미 말한다.
        //
        // 공개 주소를 못 밝힌 카드는 들이지 않는다 — 내부 주소로 프레임을 열면
        // 무엇이 잘못됐는지 화면 어디에도 나타나지 않는다.
        // **자기 오리진은 절대 들이지 않는다.** 카드는 상대가 쓰는 것이라 이
        // 주소가 정직하다고 전제하지 않는다 — 악의적 카드가 이 화면의 주소를
        // 선언하면 `allow-same-origin` 프레임이 **부모의 오리진으로 빠져나온다.**
        //
        // 우리 주소를 모르면(설정이 없으면) 아무것도 들이지 않는다. 모르면 거부한다.
        const mine = config.publicOrigin
        const origin = card.publicOrigin
        const usable =
          origin === null || mine === undefined || origin === mine ? [] : card.embed

        // **프레임이 막힌 조각은 그림으로 내려간다.** 사다리의 둘째 칸이다 —
        // 브라우저가 막으면 빈 칸만 남고, 빈 칸은 아무것도 말하지 않는다.
        //
        // **society가 받아 와 계획에 박는다.** `<img src>`로 주소를 두면 브라우저가
        // 다시 부르는데 그 요청에는 자격이 실리지 않아 사용자별 그림이 열리지 않는다.
        const pictures = new Map<string, { src: string; alt: string }>()
        await Promise.all(
          usable
            .filter((part) => !part.frameable && part.image !== undefined)
            .map(async (part) => {
              const picture = await fetchImage(
                `${origin}${part.image ?? ''}`,
                card.surfaceAuth === 'delegated' ? delegatedToken : undefined,
              )
              if (picture !== null) {
                // **`alt`는 반드시 있다.** 조각 이름이 없으면 표면 제목을 쓴다 —
                // 빈 `alt`는 화면 읽기에 아무것도 남기지 않는다
                pictures.set(part.path, { src: picture, alt: part.name ?? title })
              }
            }),
        )

        const embeds = usable
                .filter((part) => part.frameable || pictures.has(part.path))
                .map((part) => ({
                  // **토큰을 조각으로 붙인다.** 조각은 서버로 전송되지 않아 접근
                  // 로그·리퍼러에 남지 않는다 — Hub가 질의 문자열을 거부한 것과 같은 판단
                  url: `${origin}${part.path}${
                    delegatedToken === undefined
                      ? ''
                      : `#token=${encodeURIComponent(delegatedToken)}`
                  }`,
                  ...(part.height === undefined ? {} : { height: part.height }),
                  ...(part.name === undefined ? {} : { name: part.name }),
                  ...(pictures.has(part.path) ? { image: pictures.get(part.path) } : {}),
                }))

        return {
          name: surface.title,
          text: surface.text,
          personal: card.surfaceAuth === 'delegated',
          ...(need === undefined ? {} : { need }),
          embeds,
        }
      }
    }
    return null
  }

  // **표가 비었다.** 선언하지 않은 에이전트를 위해 society가 들고 있던 목록이
  // 있었고(`AGENT_READS`), 셋이 모두 카드로 옮기면서 마지막 항목이 사라졌다.
  //
  // **이 자리가 그 표가 향하던 곳이다** — society는 이제 **어떤 에이전트도 이름으로
  // 알지 않는다.** 새 에이전트가 붙어도 여기 고칠 것이 없다.
  return null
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

/** 계획과, 그 계획이 그린 버튼이 무엇을 뜻하는지 */
export type ChannelPlan = { plan: unknown; actions: Map<string, PartyState> }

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
export const planForChannel = async (
  channel: ChannelSummary,
  device: DeviceView = WEB,
  /** 그 방 상대의 대리 토큰. 저장하지 않고 이 호출로만 흐른다 */
  delegatedToken?: string,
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
    labels['channel'] = { name: channelName, ...(intro === null ? {} : { summary: intro }) }
  }

  // **그 에이전트가 연 읽기를 한 줄 얹는다.** 못 읽으면 조각이 빠질 뿐 방은 열린다
  const surface = await readAgentSurface(channel, delegatedToken)
  if (surface !== null) {
    components.push({
      role: AGENT_READ_ROLE,
      contentRef: `artifact://society/channel/${channel.channelId}/agent-read`,
      // **이 칸이 화면의 취급을 가른다**(가림·공유 가능 여부). 대리로 읽은 것은
      // 그 사람의 것이므로 `personal`이고, 공개 표면은 `public`이다 —
      // 자산을 `public`으로 적으면 화면이 그렇게 다룬다
      risk: 'low',
      privacy: surface.personal ? 'personal' : 'public',
    })
    labels[AGENT_READ_ROLE] = { name: surface.name, summary: surface.text }

    // **조각마다 제안 하나씩.** 여럿을 한 조각에 합치지 않는다 — 조각이 곧 읽는
    // 사람이 지나가는 단위이고(`Alt+↓`), 합치면 «둘 중 무엇을 보는 중인지»가
    // 흐려진다. **그래서 slime 계약은 «조각 하나에 프레임 하나»로 그대로다** —
    // 다수는 여기서 풀린다.
    surface.embeds.forEach((part, index) => {
      const role = `${AGENT_EMBED_ROLE}.${index}`
      components.push({
        role,
        contentRef: `artifact://society/channel/${channel.channelId}/agent-embed/${index}`,
        risk: 'low',
        privacy: surface.personal ? 'personal' : 'public',
        // **«들일 수 있다»만 말한다.** 실제로 들일지는 계획기가 정한다 —
        // 워치·글래스에 웹페이지를 띄우면 화면이 통째로 어긋난다.
        //
        // 프레임이 막힌 조각에는 `embed`가 없고 `image`만 있다 — 계획기가
        // «프레임이 없으면 그림»으로 내려간다
        ...(part.image === undefined ? { embed: part } : { image: part.image }),
      })
      // **제목은 «어느 사이트인가»다.** 조각 안에 그 화면 자신의 제목이 이미
      // 있으므로, 카드에 같은 말을 또 적으면 **한 화면에 같은 제목이 둘** 뜬다 —
      // 실측으로 그렇게 났다.
      //
      // 카드가 답해야 하는 것은 «이 안이 무엇인가»가 아니라 **«이것이 누구의
      // 화면인가»**다. 그것은 안에서 알 수 없다.
      //
      // 조각이 여럿일 때만 이름을 덧붙인다 — 그때는 주소만으로 갈리지 않는다.
      const site = new URL(part.url).host
      labels[role] = {
        name: surface.embeds.length > 1 && part.name !== undefined
          ? `${site} · ${part.name}`
          : site,
      }
    })

    // **상대가 «이것을 받아야 답한다»고 말했으면 입력칸을 낸다**(규격 §3.1 `need`).
    // 그 판단은 상대의 것이다 — society는 «무엇이 필요한가»를 옮길 뿐 언제
    // 필요한지 짐작하지 않는다.
    // **실제 화면이 있으면 자체 카드를 내지 않는다.** 사다리의 칸은 **대안이지
    // 겹치는 것이 아니다** — 프레임 안에 이미 그 입력이 있는데 society가 같은
    // 입력을 또 그리면 **같은 일을 하는 곳이 둘**이 되고, 어느 쪽에 넣은 것이
    // 저장되는지 사람이 알 수 없다. 실측으로 그렇게 났다.
    if (surface.need !== undefined && surface.embeds.length === 0) {
      components.push({
        role: AGENT_INPUT_ROLE,
        contentRef: `artifact://society/channel/${channel.channelId}/agent-input`,
        // **초안을 보관하지 않는다.** `personal`한 입력이 `persisted`면 서버가
        // 24시간 들고 있게 되고, 대리 토큰조차 저장하지 않기로 한 자리에서
        // **초안으로는 저장하는** 모순이 된다. 보관은 자료의 성격에서 따라온다
        compose: surface.personal ? 'notPersisted' : 'persisted',
        risk: 'low',
        privacy: surface.personal ? 'personal' : 'public',
      })
      labels[AGENT_INPUT_ROLE] = {
        name: surface.need.name,
        ...(surface.need.hint === undefined ? {} : { summary: surface.need.hint }),
      }

      // **작성 영역은 행동이 아니다**(slime `IntentComponent.compose` 주석) —
      // 전송을 따로 낸다. 그 행동은 **자격이 필요하므로 화면이 실행한다**
      components.push({
        role: AGENT_SUBMIT_ROLE,
        contentRef: `artifact://society/channel/${channel.channelId}/agent-input`,
        actions: [AGENT_SUBMIT_ACTION],
        // **society가 실행할 수 없다.** 상대의 자격이 필요하고 그것은 화면이
        // 그때 받아 온다 — Hub가 들고 있으면 15분 뒤 조용히 낡는다
        byHost: true,
        // `PUT`이라 덮어쓰기이고 자금 이동이 아니다. `high`로 두면 확인 관문이
        // 붙어 매번 두 번 눌러야 하는데 그 마찰이 지키는 것이 없다
        risk: 'low',
        privacy: surface.personal ? 'personal' : 'public',
      })
      labels[AGENT_SUBMIT_ROLE] = {
        name: '보내기',
        actions: { [AGENT_SUBMIT_ACTION]: '보내기' },
      }
    }
  }

  let requiresConfirmation = false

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

  return { plan: parsed, actions: pairActions(parsed, grouped) }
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
): Map<string, PartyState> => {
  const paired = new Map<string, PartyState>()
  const components = (plan as { components?: unknown }).components
  if (!Array.isArray(components)) return paired

  for (const raw of components) {
    const component = raw as { componentId?: unknown; actionId?: unknown }
    const { componentId, actionId } = component
    if (typeof componentId !== 'string' || typeof actionId !== 'string') continue
    for (const [role, group] of grouped) {
      const to = group.actions.find((action) => `${role}.${action}` === componentId)
      if (to !== undefined) {
        paired.set(actionId, to)
        break
      }
    }
  }
  return paired
}
