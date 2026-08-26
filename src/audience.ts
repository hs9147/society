/**
 * `S⑥` 독자 선언 — **표현보다 구분이 먼저다.**
 *
 * 주관자가 *"chofam ANS는 기술 언어로, society는 사용자 언어로 표현"*을 정했고,
 * 그것을 **넓게 적용하면 `X-1`보다 넓은 사고가 난다.** society는 두 얼굴이기
 * 때문이다.
 *
 * | 내는 것 | 말 |
 * |---|---|
 * | 사용자 대면 응답 | **사용자 언어** |
 * | `society.event/1.0` (terra 수신) | **기술 언어 그대로. 계약이다** |
 * | 내부·운영 응답 | **기술 언어 그대로** |
 *
 * `party.transition`의 `Recruiting`, `agent.consult`의 `channelKind`,
 * `membership`의 `reason` — **전부 terra `whitelist`의 열거값이다.** 한글로
 * 바꾸면 `FIELD_NOT_ALLOWED`로 전부 거부되고, **`X-1`과 똑같이 society 쪽에서는
 * 성공으로 보인다.**
 *
 * **가르는 기준은 *"누가 읽는가"*이지 *"어느 저장소가 내는가"*가 아니다.**
 *
 * 이벤트는 경로가 아니라 Outbox이므로 여기 없다 — 그쪽은 `SUBJECT_RULE`과
 * 열거값 시험이 지킨다.
 */
export type Audience =
  /** 사람이 읽는다. 표시 문자열을 계약값과 **나란히** 실을 수 있다 */
  | 'user'
  /** 서비스·운영자가 읽는다. **기술 언어 그대로 둔다** */
  | 'operation'

/**
 * 경로별 독자. **선언이지 인가가 아니다** — 누가 부를 수 있는지는 각 경로의
 * 자격 검사가 정하고 이 표는 *"어떤 말로 답하는가"*만 정한다.
 */
export const AUDIENCE: Record<string, Audience> = {
  // ── 사용자 대면 ────────────────────────────────────────────────────────
  'GET /parties/:partyId': 'user',
  'GET /parties/:partyId/transitions': 'user',
  'GET /parties/:partyId/contracts': 'user',
  'GET /parties/:partyId/balance': 'user',
  'GET /parties/:partyId/ui-intents': 'user',
  'GET /channels/:channelId/messages': 'user',
  /** 메뉴의 재료다 — 표시 이름이 실려 나간다 (`IR-10` 추가 ①) */
  'GET /channels': 'user',
  'GET /participants/:participantId': 'user',
  'GET /participants/:participantId/reputation': 'user',
  'POST /parties': 'user',
  'PUT /parties/:partyId/title': 'user',
  'POST /parties/:partyId/transitions': 'user',
  'POST /parties/:partyId/confirmations': 'user',
  'POST /parties/:partyId/contracts': 'user',
  'POST /parties/:partyId/employments': 'user',
  'POST /parties/:partyId/evaluations': 'user',
  'POST /parties/:partyId/accruals': 'user',
  'PUT /parties/:partyId/roles/:roleKey': 'user',
  'POST /channels': 'user',
  'POST /channels/:channelId/members': 'user',
  'DELETE /channels/:channelId/members': 'user',
  'POST /channels/:channelId/messages': 'user',
  'POST /channels/:channelId/consults': 'user',
  'POST /consults/:consultId/answers': 'user',
  // 본문이 없다(`204`). 그래도 선언한다 — **빠뜨린 경로와 «낼 말이 없는 경로»가
  // 구별되어야** 이 표가 검사 수단으로 남는다. 실패는 사람이 읽는 사유로 나간다
  'POST /channels/:channelId/delegate': 'user',

  // ── 운영 ───────────────────────────────────────────────────────────────
  /**
   * **`GET /agents`는 운영이다.** `endpoint`와 `trustTier`를 함께 내는데,
   * `trustTier`(`domain`·`community`)는 **화면에 나가지 않는 값**이라고 카드
   * 규격 §4가 정했다. 사용자 메뉴가 에이전트 목록을 필요로 하면 **그것은 이
   * 경로가 아니라 별도 경로**다 — 지금 것을 사용자 대면으로 선언하면 나가지
   * 않아야 할 값이 화면 재료가 된다.
   */
  'GET /agents': 'operation',
  /** 등재는 관리 행위이고, 조회도 값이지 화면 문구가 아니다 (`IR-9` ①) */
  'PUT /agents/:agentRef/prices/:mode': 'operation',
  'GET /agents/:agentRef/prices': 'operation',
  'GET /consults/:consultId/exchanges': 'operation',
  'GET /parties/:partyId/gate-decisions': 'operation',
  'POST /participants': 'operation',
  /**
   * **사용자 대면이다.** 등록 화면이 부르고 그 응답의 `displayName`이 사람이
   * 넣은 말이다 — 운영자가 남을 명부에 넣는 `POST /participants`와 부르는
   * 쪽이 다르다. 가르는 기준은 *"누가 읽는가"*다.
   */
  'POST /participants/self': 'user',
  'POST /identities': 'operation',
  'GET /health': 'operation',
  /** 폐기 전제의 개발용 뷰다. 출시 표면은 slime이다(I-1) */
  'GET /dev': 'operation',

  // ── 운영 — 원장 수신 (ethos·chofam이 부른다. 사람이 없다) ──────────────
  'POST /ledger/consume': 'operation',
  'POST /ledger/refund': 'operation',
  'POST /ledger/purchase': 'operation',
  'POST /ledger/erasure': 'operation',
  'GET /ledger/balance': 'operation',
}

/** 등록된 경로를 모은다 — 표가 실제 경로를 빠짐없이 덮는지 시험이 본다 */
export const routeKey = (method: string, url: string): string => `${method} ${url}`
