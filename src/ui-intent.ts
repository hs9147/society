/**
 * F6 — 전이 명령을 slime의 UI Intent Proposal로 노출한다.
 *
 * society는 자체 UI를 만들지 않는다(I-1). 렌더링은 slime이 하고 society는
 * "무엇을 할 수 있는가"를 의미 단위로 제안할 뿐이다.
 *
 * 주의 — 필드 이름은 저장소 내 문서에서 확인된 것만 썼다.
 *   `semanticRole`      확정 결정서 §1 체크포인트 3
 *   `adaptationCeiling` 개발 기획서 F6
 *   `payment.confirm`   개발 기획서 F6 (고위험 액션의 예)
 *   `factual`           확정 결정서 §1 체크포인트 3
 * 정확한 스키마는 slime `contracts/`의 7종 JSON Schema이며 이 저장소에서
 * 읽을 수 없다. 출시 표면에 연결하기 전에 계약과 대조해야 한다.
 */
import { ALLOWED_TRANSITIONS, type PartyState, type PartyView } from './party.js'

/** 고위험 액션은 검증된 표현만 허용한다 (개발 기획서 F6) */
export type AdaptationCeiling = 'verified' | 'flexible'

export type UiIntentProposal = {
  semanticRole: string
  factual: true
  adaptationCeiling: AdaptationCeiling
  label: string
  action: { method: 'POST'; href: string; body: Record<string, unknown> }
  requires: string[]
}

type Edge = `${PartyState}->${PartyState}`

const LABEL: Record<Edge, string> = {
  'Draft->Recruiting': '모집 시작',
  'Draft->Cancelled': '파티 철회',
  'Recruiting->Contracting': '충원 완료 — 계약 단계로',
  'Recruiting->Cancelled': '모집 기한 만료',
  'Contracting->Executing': '전원 체결 확인 — 수행 시작',
  'Executing->Delivered': '성과물 제출',
  'Delivered->Evaluating': '검수 통과',
  'Delivered->Executing': '검수 반려',
  'Evaluating->Settling': '상호평가 마감',
  'Settling->Completed': '정산 실행 확인',
} as Record<Edge, string>

/**
 * 고위험 전이는 별도 의미 역할을 갖고 표현 변형을 막는다.
 * - 정산 확인은 자금이 이미 움직인 뒤의 확정이다
 * - 체결 확인은 D-9가 참여자별 명시적 확인을 요구한 전이다
 */
const HIGH_RISK: Partial<Record<Edge, string>> = {
  'Settling->Completed': 'payment.confirm',
  'Contracting->Executing': 'contract.confirm',
}

export const buildTransitionIntents = (party: PartyView): UiIntentProposal[] =>
  ALLOWED_TRANSITIONS[party.state].map((to) => {
    const edge = `${party.state}->${to}` as Edge
    const highRisk = HIGH_RISK[edge]

    return {
      semanticRole: highRisk ?? 'party.transition',
      factual: true,
      adaptationCeiling: highRisk ? 'verified' : 'flexible',
      label: LABEL[edge] ?? `${party.state} → ${to}`,
      action: {
        method: 'POST',
        href: `/parties/${party.id}/transitions`,
        body: { to },
      },
      // 증적은 참조·해시만 받는다 (I-2)
      requires: edge === 'Settling->Completed' ? ['evidence'] : [],
    }
  })
