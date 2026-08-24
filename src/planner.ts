import { createRequire } from 'node:module'
import type { ChannelSummary } from './messaging.js'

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
 * 아직 정책을 싣지 않는다.
 *
 * **빈 규칙 표로도 계획이 난다** — 실측으로 확인했다. 정책의 정본은 slime
 * (`hub-dev/policy.yaml`)이고, 그것을 society가 사본으로 지니면 **정책이 두 곳에서
 * 갈린다.** 배포 경로가 정해질 때 그 값이 여기로 온다.
 */
const EMPTY_POLICY = JSON.stringify({ gateVersion: 'society/none', rules: [] })

/**
 * 그 채널의 계획 하나.
 *
 * **`ui-intent.ts`를 아직 쓰지 않는다.** society의 `UiIntentProposal`은 slime의
 * `IntentProposal`과 **공통 필드가 하나도 없다** — 필드 이름을 문서에서 추측해 지은
 * 타입이고 `ui-intent.ts`가 그 사실을 스스로 적어 뒀다(*"출시 표면에 연결하기 전에
 * 계약과 대조해야 한다"*). **변환을 여기서 지어내면 `agentRef`가 갈렸던 자리가 한 번 더 난다.**
 *
 * 그래서 지금 싣는 것은 **채널이 확실히 아는 사실**뿐이다 — 그 방이 무엇인가.
 * 전이 명령을 옮기는 것은 **계약 대조를 마친 뒤**다.
 *
 * **이름을 싣지 않는다.** 계약의 `semanticComponents[]`는
 * `role`·`contentRef`·`actions`·`risk`·`privacy`만 허용하고(`additionalProperties: false`)
 * **사람이 읽을 이름 칸이 없다** — Kotlin 내부 타입에는 `label`이 있지만 그것은
 * **Hub가 채우는 자리**다. 계약 밖으로 나가지 않는다.
 *
 * @returns `contracts/ui-plan.schema.json` 형식. `core`가 없거나 막히면 `null`
 */
export const planForChannel = (channel: ChannelSummary): unknown => {
  const slime = core()
  if (slime === null) return null

  const request = {
    taskId: channel.channelId,
    // **채널마다 1로 시작한다.** 계획이 바뀔 때 올릴 값이고, 지금은 계획이
    // 채널당 하나뿐이라 늘 1이다 — 늘어나는 순간 이 자리가 그것을 나른다
    stateVersion: 1,
    trigger: 'userAction',
    snapshotRef: `snapshot://society/channel/${channel.channelId}`,
    // **계약 형식이다** — slime `contracts/ui-intent-proposal.schema.json`.
    // Kotlin 내부 타입(`IntentProposal`)과 모양이 다르고, **보내는 쪽은 계약을 따른다.**
    // `agent`가 객체이고, 조각이 `semanticComponents`이며, `risk`·`privacy`가 필수다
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
      semanticComponents: [
        {
          role: 'channel',
          contentRef: `artifact://society/channel/${channel.channelId}`,
          // **계약이 둘을 필수로 둔다.** 채널 목록은 금액도 자산도 담지 않는다
          risk: 'low',
          privacy: 'personal',
        },
      ],
    },
    // **기기는 아직 기본값이다.** 렌더러가 `DeviceView`를 보내면 그때 정확해진다
    target: { deviceRef: 'device:web', surface: 'web' },
  }

  let out: string
  try {
    out = slime.plan(EMPTY_POLICY, JSON.stringify(request))
  } catch {
    // 파서가 던진 것이다 — **재료가 계약과 어긋났다.** 채널은 그대로 열어 둔다
    return null
  }
  const parsed: unknown = JSON.parse(out)
  // 막힌 것은 계획이 아니다. 부르는 쪽이 봉투로 내보내지 않도록 여기서 가른다
  if (typeof parsed === 'object' && parsed !== null && 'blocked' in parsed) return null
  return parsed
}
