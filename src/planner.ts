import { createRequire } from 'node:module'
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
 * 아직 정책을 싣지 않는다.
 *
 * **빈 규칙 표로도 계획이 난다** — 실측으로 확인했다. 정책의 정본은 slime
 * (`hub-dev/policy.yaml`)이고, 그것을 society가 사본으로 지니면 **정책이 두 곳에서
 * 갈린다.** 배포 경로가 정해질 때 그 값이 여기로 온다.
 */
const EMPTY_POLICY = JSON.stringify({ gateVersion: 'society/none', rules: [] })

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
export const planForChannel = async (channel: ChannelSummary): Promise<ChannelPlan | null> => {
  const slime = core()
  if (slime === null) return null

  // 그 방이 무엇인가 — 파티가 없는 방에도 이것 하나는 있다
  const components: Record<string, unknown>[] = [
    {
      role: 'channel',
      contentRef: `artifact://society/channel/${channel.channelId}`,
      // **계약이 둘을 필수로 둔다.** 채널 자체는 금액도 자산도 담지 않는다
      risk: 'low',
      privacy: 'personal',
    },
  ]
  // **행동 이름은 `role`별로 모은다.** 플래너가 `actions`마다 버튼 조각을 만들면서
  // `actionLabels[action]`을 그 버튼의 이름으로 쓴다 — 없으면 **행동 ID가 그대로 보인다**
  const actionLabels: Record<string, Record<string, string>> = {}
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
      // `risk: high` · 확인 관문까지 붙은 채로 나오고 있었다.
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

    for (const [role, group] of grouped) {
      components.push({
        role,
        contentRef: `artifact://society/party/${party.id}/transitions`,
        // 렌더러가 되돌려 보낼 행동 ID들. Hub가 `pairActions`의 표로 되짚는다
        actions: group.actions,
        risk: group.risk,
        privacy: 'personal',
      })
      actionLabels[role] = group.labels
    }
  }

  const request = {
    taskId: channel.channelId,
    // **채널마다 1로 시작한다.** 계획이 바뀔 때 올릴 값이고, 지금은 계획이
    // 채널당 하나뿐이라 늘 1이다 — 늘어나는 순간 이 자리가 그것을 나른다
    stateVersion: 1,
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
    // **제안 밖이다.** 계약에 이름 칸이 없어 Hub가 붙이는 값으로 나른다.
    // 모양은 `{ role: { actionId: 이름 } }`
    actionLabels,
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
