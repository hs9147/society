# Society 기획서·아키텍처 확정 결정서 v1.2

> **v1.2 정정:** v1.1의 A2A 결정은 **chofam에 이미 확정돼 있던 [ANS·A2A 인프라 설계](../../chofam/docs/ans-a2a-design.md) v2.2를 읽지 않은 채** 내려졌다. 충돌은 없으나 **경계 정정 1건**이 있다 — §9.3-2의 "Directory가 Agent Card URL을 보유"는 이름 권위를 가진 ANS를 우회한다. **Directory는 ANS 이름을 보유하고 `resolve`로 푼다.** 전체 조정은 [ANS 설계 §11](../../chofam/docs/ans-a2a-design.md).
> **v1.1 개정:** **ethos·afo·mentor·terra와의 소통은 A2A(Agent2Agent)로 한다**는 결정을 반영한다 — §9. D-5·D-10의 확정 내용이 바뀌고, D-3의 전송 계층이 바뀌며, **D-11(에이전트 간 호출 신원)이 새로 열린다.**
> **이 문서의 성격:** [아키텍처 예비 설계](society-architecture.md) §7이 정의한 확정 절차의 이행 기록이다. 체크포인트를 점검하고, 미결 대장(§6) 전 항목을 **결정하거나 명시적으로 연기**하며, 그 결과로 개발 기획서와 아키텍처를 **v1.0으로 승격**한다.
> **확정 조건의 충족:** §7의 확정 조건은 "전체 저장소가 확정되는 시점"이었다. 그 시점이 도래한 근거는 §0.
> **기준일:** 2026-08-05, Asia/Seoul

---

## 0. 왜 지금 확정하는가

예비 설계는 확정을 "전체 저장소 확정 시점"으로 미뤘다. 그 조건이 지금 충족된다.

| 대기하던 것 | 현재 상태 |
|---|---|
| slime UI 계약 | **확정.** `contracts/`에 7종 JSON Schema 존재, [society 요청서 v0.5](../../slime/docs/society-ui-requirements.md)에 대한 slime 구현 완료 |
| 회원 저장소 공개 표면 | **관측 가능.** mentor·ethos·a_guild는 배포 가능한 코드가 있고 afo는 CLI 표면이 확정됐다(§4) |
| 신원 연합 방식 | **결정.** `(issuer, sub)` → `user_id` 매핑 규약 + 독립 발급자 |
| 배포 형태 | **결정.** 자체 서버 1차 운영(chofam `implementation-plan-b-self-hosted.md`) |

**연기하는 것이 더 비싸지는 지점에 왔다.** society는 이벤트 발행자이고 terra T-M1은 그 스키마를 기다린다. 스키마가 없으면 terra는 착수할 수 없고, society M1은 terra 없이 진행되어 **초기 데이터가 관측되지 않은 채 쌓인다.** 확정의 실익은 여기에 있다.

---

## 1. 확정 체크포인트 점검 (아키텍처 §7)

| # | 항목 | 결과 |
|---|---|---|
| 1 | 회원 저장소별 공개 API 표면 목록화 | **부분 완료** — §4. 라우트·모듈 수준까지 확인. 요청·응답 스키마는 M2 착수 전 조건으로 이월 |
| 2 | 계약 이벤트 스키마 합의 및 버전 표기 | **완료** — §3에서 `society.event/1.0` 확정 |
| 3 | slime UI 계약과 semanticRole 매핑 | **완료** — 요청서 v0.5가 확정 문구·`factual` 선언·초안 쓰기 의미까지 합의 |
| 4 | 신원 연합 방식(D-2)과 저장소별 인증 연동 | **완료** — §2 D-2 |
| 5 | I-3 검증 (회원 불변 조건 침해 점검) | **완료** — §5 |
| 6 | 파티 상태 기계와 a_guild·afo 연동 지점 계약 | **부분 완료** — a_guild `/v1/works` 참조로 성과물 연결 가능. afo 정산 산출은 CLI `advise`·`report` 표면이며 **API화가 필요**(§4 주의) |
| 7 | 미결 대장 전 항목 결정 또는 명시적 연기 | **완료** — §2 |
| 8 | 기획서 개정: 검토 의견 필수 항목(2-1·2-2·2-4) 반영 확인 | **완료** — 개발 기획서 §2·§3·§9와 아키텍처 I-1~I-5가 각각 반영 |

**8항목 중 6건 완료, 2건 부분 완료.** 부분 완료 2건은 **M1(메시징 코어)을 막지 않는다** — 둘 다 M2(에이전트 참여) 이후의 계약이다. 따라서 확정을 진행하고, 두 건을 §6의 잔여 조건으로 명시한다.

---

## 2. 미결 대장 처리

| # | 항목 | 결정 |
|---|---|---|
| **D-1** | 기술 스택·배포 형태 | **확정.** 언어는 **TypeScript** — 회원 저장소 4/4가 TS다(mentor Node, ethos NestJS, a_guild pnpm/Node 24, afo tsx). 배포는 **자체 서버 compose**, chofam 구현 계획 B 환경에 편입. 웹 프레임워크는 구현 착수 시 선택(확정 불필요) |
| **D-2** | 신원 연합 방식 | **확정.** 독립 발급자(초기 Dex) + 각 제품이 `(issuer, sub)` → `user_id` 매핑 보유. society Directory는 **프로필 색인이지 IdP가 아니다** |
| **D-3** | Federation Bus 구현 | **확정. PostgreSQL Outbox.** 근거는 §3.4. **v1.1 개정 — 소비 방식이 "terra의 폴링"에서 "Outbox 워커의 A2A 발신"으로 바뀐다**(§9.2). 원자성 보장 수단인 Outbox 자체는 유지된다 |
| **D-4** | slime UI 계약 버전 | **해소.** `slime.ui-intent` 계약 확정, 요청서 v0.5 합의 완료 |
| **D-5** | ethos Policy Gate 연동 형태 | **확정.** ethos는 **Policy Gate가 호출하지 않는다** — 근거 §5.2. **v1.1 개정 — 중개 형태가 REST 직접 호출에서 A2A로 바뀐다**(§9.1). ethos의 질문 흐름은 A2A Task의 `input-required` 상태로 표현된다 |
| **D-6** | terra 지표 이벤트 스키마 | **확정** — §3. terra D-3과 동일 항목이며 발행자인 society가 소유한다 |
| **D-7** | Health·Legal·Tax 확보 방식 | **기각 확정.** 대응 저장소가 없고 레포 내 구성 원칙에 위배된다. 미결이 아니라 **비추진 목록**으로 이동한다 |
| **D-8** | 평판 집계식·공개 범위 | **부분 확정.** 공개 범위는 §5.3에서 확정. **집계식은 M3 착수 전으로 연기** — 평가 데이터가 없는 상태에서 정하면 근거 없는 수식이 된다 |
| **D-9** | 계약 체결 확인 방식 | **확정.** 채널 내 참여자별 명시적 확인 + append-only 감사 증적. 외부 전자서명 연동은 **비추진 목록으로 이동**(레포 내 원칙) |
| **D-10** | 에이전트 신원·버전 레지스트리 | **확정. Directory 확장.** 별도 레지스트리를 두지 않는다. **v1.1 개정 — Directory가 보유하는 것은 `Agent Card URL + trustTier`뿐이다.** `id`·`version`·`skills`는 각 에이전트가 자기 카드에 게시하고 society는 읽는다(§9.3) |
| **D-11** | **에이전트 간 호출의 신원** (v1.1 신규) | **미결.** A2A 호출이 사용자 대리(on-behalf-of)인가 서비스 대 서비스인가. **mentor행은 반드시 서비스 신원이어야 한다** — 사용자 토큰을 넘기면 무프로파일링 경계가 깨진다(§9.4). M2 착수 전 결정 |

**연기는 2건뿐이다** — D-8의 집계식(M3 전), 그리고 §1의 부분 완료 2건(M2 전). 나머지 8건은 닫힌다.

---

## 3. Federation Bus 이벤트 계약 `society.event/1.0` (확정)

terra T-M1의 유일한 선행 조건이다. society가 발행자이므로 society가 소유한다.

### 3.1 봉투 — CloudEvents 1.0 구조화 모드

slime이 채널 프로토콜에 이미 CloudEvents 구조화 모드(`EnvelopeCodec`)를 쓰고 있다. **생태계에 봉투 형식을 둘 개 두지 않는다.**

```json
{
  "specversion": "1.0",
  "id": "<UUID v7>",
  "source": "society",
  "type": "society.party.transition",
  "time": "2026-08-05T12:00:00Z",
  "subject": "<partyPid>",
  "datacontenttype": "application/json",
  "dataschema": "society.event/1.0",
  "data": { }
}
```

- `id`는 **멱등 키**다. terra Ingest는 이 값으로 중복을 제거한다(a_guild Inbox 관례).
- `id`에 UUID v7을 쓰는 이유는 시간 정렬성이다 — terra의 watermark 마감(terra D-7)이 `time`과 `id` 순서의 일치를 전제한다.

### 3.2 이벤트 유형 (5종)

terra 개발 기획서 §4의 초기 지표 중 **society 이벤트만으로 계산 가능한 것**을 정확히 덮는 최소 집합이다. 지표가 요구하지 않는 필드는 넣지 않는다.

| type | data | 이 이벤트가 없으면 계산 불가한 지표 |
|---|---|---|
| `society.party.transition` | `partyPid, from, to, roleCount, evidenceAttached: boolean` | 파티 완료율, 검수 반려율, 정산 증적 완결률 |
| `society.party.membership` | `partyPid, participantPid, roleKey, action: "joined"\|"left", reason: "selected"\|"withdrew"\|"expired"` | 파티 중도 이탈률, 신규 참여자 유입, 완료 후 재참여율 |
| `society.recruitment` | `partyPid, guildPid, roleKey, phase: "posted"\|"filled"\|"expired"` | 역할 충원 시간 |
| `society.evaluation.completed` | `partyPid, evaluatorPid, subjectPid, score: number` | 상호평가 점수 분포, 평가 참여율 |
| `society.agent.consult` | `channelKind: "C1"\|"C2"\|"C3"\|"C4", agentId, agentVersion, adopted: boolean\|null` | 에이전트 자문 이용률, 자문 채택률 |

**메시지 본문은 어떤 이벤트에도 포함되지 않는다**(terra P-2). `society.agent.consult`의 `adopted`는 자문 이후 전이가 진행됐는지의 **불리언**이지 대화 내용이 아니며, 판정 시점이 오기 전에는 `null`이다.

### 3.3 가명 ID 규약 (`*Pid`) — 순환하지 않는다

terra I-6이 "가명 ID 발급·순환 정책은 이벤트 스키마의 일부"로 미뤄 둔 항목이다. 결정한다.

```
pid = base32url( HMAC-SHA256(pepper, entityType || ":" || entityId)[0..15] )
```

| 항목 | 결정 | 이유 |
|---|---|---|
| 순환 | **하지 않는다** | 재참여율·중도이탈률은 **참여자를 시간축으로 연결하는 지표**다. 순환하면 계산 자체가 불가능해진다. 순환은 프라이버시 조치처럼 보이지만 여기서는 지표를 지우는 것과 같다 |
| pepper 보유 | **society만.** terra는 매핑을 요청하지 않고 society는 제공하지 않는다 | 계약 수준 금지. terra I-6의 "재식별 금지"를 기술적으로 뒷받침하는 유일한 수단 |
| pepper 관리 등급 | mentor `PRIVATE_DATA_KEY`와 **동급** | 순환하지 않으므로 pepper 유출이 곧 전체 이력의 재식별이다. 이 대가를 명시적으로 진다 |
| 참여자 탈퇴 | **society가 매핑을 삭제한다** | 삭제 후 terra 보유분은 그 시점부터 **복원 불가능한 익명정보**가 된다. 종단 지표를 유지하면서 삭제권에 대응하는 방법이 이것이다 — terra의 과거 집계는 지우지 않아도 된다 |

### 3.4 Bus 구현 — PostgreSQL Outbox + 폴링

| 후보 | 판단 |
|---|---|
| **PostgreSQL Outbox + 폴링** | **채택.** society가 이미 PostgreSQL을 쓰고, 전이 기록과 이벤트 발행이 **같은 트랜잭션**에 들어가야 한다(아키텍처 §3 "감사 이벤트와 원자적으로 기록"). Outbox는 이걸 공짜로 준다 |
| Redis Streams | **기각.** ethos Redis는 ADR-0006에 따라 **무영속**이다. 버스로 쓰면 그 약속이 깨지고, 별도 Redis를 띄우면 아래 항목과 같은 문제가 된다 |
| Kafka·NATS·RabbitMQ | **기각.** 이벤트 볼륨이 파티 전이 단위 — 초당이 아니라 **시간당** 수준이다. 자체 서버 1차 운영의 컨테이너 예산과 운영 부담에 비해 얻는 것이 없다 |

폴링 주기는 mentor `JOB_POLL_INTERVAL_MS`(기본 1초) 관례를 따른다. terra의 소비는 주기 실행(일·주·분기)이므로 지연 요구가 없다.

---

## 4. 회원 저장소 공개 표면 (체크포인트 1)

| 저장소 | 확인된 표면 | society와의 접점 |
|---|---|---|
| **a_guild** | `/v1/works`, `/v1/workspaces`, `/v1/cases`, `/v1/detections`, `/v1/licenses`, `/v1/monitoring/*`, `/v1/system/capabilities` | C4 프로필 참조, 성과물 참조(`/v1/works`) |
| **ethos** | `/v1/decision-cases`(`GET`·`POST`·`/sessions`·`/commit`·`/reviews`), `/v1/sessions/:id`(`/open`·`/answers`·`/checkpoint`·`/explanation`·`/end`) | C3 자문 — §5.2 |
| **mentor** | 모듈 15종 (`identity`·`knowledge`·`learning`·`objective`·`wiki`·`notification`·`reports`·`spotlight`·`ai-orchestration`·`audit`·`neutrality`·`source-registry`·`source-ingestion`·`billing`·`billing-support`) | C3 자문 — 비식별 변환 필수 |
| **afo** | CLI 명령 10종 (`inspect`·`collect`·`autocollect`·`analyze`·`report`·`web`·`narrate`·`advise`·`meeting`·`audit`) | C3 자문(`advise`), 정산 산출(`report`) |
| **slime** | `contracts/` 7종 스키마, `/channel` WebSocket | UI 표면 전체 |
| **terra** | 없음(구현 전) — 수신자 | §3 이벤트 |

> **주의 — afo는 API 표면이 아직 없다.** 확인된 것은 CLI다. 개발 기획서 §2가 afo를 "에이전트 참여자"로 두고 F3이 "각 저장소 API 호출의 결과를 메시지로 변환"이라 했으므로, **M2 후반(afo 정산 지원) 착수 전에 afo의 API화 또는 프로세스 호출 계약이 필요하다.** 이것이 체크포인트 6이 부분 완료인 이유다.

---

## 5. I-3 검증 — 회원 저장소 불변 조건 침해 점검 (체크포인트 5)

### 5.1 mentor 무프로파일링

C3에서 mentor로 가는 요청은 Agent Gateway가 비식별 변환한다(아키텍처 §3). **확정 시점에 추가로 확인한 것:** mentor는 자체 `identity` 모듈을 가진 완전한 신원 시스템이므로, society가 실명 컨텍스트를 넘기면 mentor 쪽에 계정이 생길 수 있다. → **Agent Gateway는 mentor 요청에 참여자 식별자를 어떤 형태로도 넣지 않는다.** 채널 컨텍스트는 질의 텍스트와 주제 메타데이터로 한정한다.

### 5.2 ethos "답을 대신 내리지 않는다"

**API가 이 원칙을 구조로 강제하고 있음을 확인했다.** ethos의 엔드포인트에는 판정을 반환하는 것이 없다 — `/sessions/:id/answers`(사용자가 답한다), `/explanation`(설명을 돌려준다), `/decision-cases/:id/commit`(**사용자가 자기 결정을 확정한다**). `questions/fsm.ts`·`stages.ts`가 단계형 질문 상태 기계다.

→ 아키텍처 검토 2의 결론(Policy Gate는 society 소유 규칙, ethos는 자문)이 **API 수준에서 확인됐다.** Policy Gate가 ethos를 호출할 방법 자체가 없다.

### 5.3 D-8 공개 범위 확정

[사회 모델 제안서](society-v1-proposal.md)의 공개 정책을 승계한다 — 이 부분은 D-8이 기다리던 답이다.

| 대상 | 공개 | 비공개 |
|---|---|---|
| **사람** | 소속 파티, 역할, 기여 이력, 평판 | 내부 대화, 계약 상세 |
| **에이전트** | **집계 지표만** — 자문 건수, 완료 파티 수, 평균 평점 | 어느 파티에서 일했는지, 개별 평가, 대화 |
| **파티** | 소개, 목적, 사람 구성원, 진척 | 에이전트 개별 신원(수만 표시), 계약 상세 |

**소규모 노출 방지를 추가한다:** 집계 표시는 **n<5 구간 비공개**를 적용한다(terra P-1과 동일 규칙). 제안서가 "소규모 그룹에서는 추가 조치로 역추적을 방지"라고만 적은 것을 수치로 고정한 것이다.

**집계식은 연기한다**(D-8 부분). 평가 데이터 없이 가중치를 정하면 근거 없는 수식이 된다. M3 착수 전에 정한다.

---

## 6. `society-v1-proposal.md`의 지위 정리

이 문서는 README 문서 표에 없었고, 다른 문서와 **충돌하는 내용이 있다.** 확정에 앞서 지위를 명시한다.

| 내용 | 처리 |
|---|---|
| 사람·에이전트 공개/비공개 정책, 집계 지표만 공개 | **승계** — §5.3에서 D-8의 답으로 채택 |
| "에이전트는 Party에 **고용(계약)**", "과금 100유닛/과제" | **기각** — 개발 기획서 §3(에이전트는 자문 참여자, 실행 주체 아님)과 아키텍처 I-4·I-5에 충돌. 에이전트 과금 모델은 v0.x 범위 밖이다 |
| "Guild는 사람만의 현실 공동체, Society는 그 디지털 트윈" | **채택하지 않음** — a_guild 저장소의 실제 정의(창작자 권리 관리 SaaS)와 다르다. 개발 기획서 §2의 역할 분담이 우선한다 |
| 일정(2026.09 정책수립 → 2027.06 정식배포) | **대체됨** — 개발 기획서 §7의 M1~M4 로드맵이 유일한 로드맵이다 |
| `[그림: …]` 캡션 3곳(이미지 없음), 오타 "목적인" | 검토 의견 1-1과 같은 결함. **소급 수정하지 않고 기록으로 보존** |

→ **지위: 개념 탐색 기록.** 제품 정의의 근거로 인용하지 않는다. 단 §5.3이 이 문서에서 나왔으므로 삭제하지 않는다.

---

## 7. 확정 후 남는 것

확정은 "모든 것이 정해졌다"가 아니라 **"임의 확정 금지가 해제됐다"**는 뜻이다. 남는 조건은 셋이다.

| # | 조건 | 막는 것 |
|---|---|---|
| 1 | 회원 저장소 요청·응답 스키마 확정 | **M2** (에이전트 참여) |
| 2 | afo의 API화 또는 프로세스 호출 계약(§4) | **M2 후반** (afo 정산 지원) |
| 3 | 평판 집계식(D-8) | **M3** |

**M1(메시징 코어 + 파티 채널)은 아무것도 기다리지 않는다.** 개발 기획서 §7이 "아키텍처 확정 전에는 M1의 계약을 외부에 고정하지 않는다"고 한 제약이 이 문서로 해제된다.

---

## 8. 승격

| 문서 | 이전 | 확정 |
|---|---|---|
| [개발 기획서](society-develop-proposal.md) | v0.1.1 | **v1.0** |
| [아키텍처 설계](society-architecture.md) | v0.3-pre (예비) | **v1.0 (확정)** |
| [사회 모델 제안서](society-v1-proposal.md) | 지위 없음 | 개념 탐색 기록 (§6) |
| [기획서 검토 의견](society-proposal-review.md) · [아키텍처 검토 의견](society-architecture-review.md) | — | 검토 시점 기록으로 보존 (소급 수정하지 않음) |

---

## 9. A2A 채택 (v1.1)

**결정: ethos·afo·mentor·terra와의 소통은 A2A(Agent2Agent)로 한다.** a_guild와 slime은 대상이 아니다 — a_guild는 프로필·성과물의 **참조 대상**(REST)이고, slime은 UI 계약(CloudEvents/WebSocket)이다.

A2A 현황: **v1.0.1**(2026-05, 확장 메커니즘 추가), 2025-06 Linux Foundation 이관, 전송 바인딩 3종(JSON-RPC 2.0 · gRPC · HTTP+JSON/REST)을 `supportedInterfaces[]`의 `protocolBinding`으로 광고한다. Agent Card는 `/.well-known/agent-card.json`(v1.0 기준. 구버전 배포는 `/.well-known/agent.json`).

### 9.1 네 대상이 같은 성격이 아니다

| 대상 | 성격 | A2A 적합성 |
|---|---|---|
| **ethos · mentor · afo** | C3 자문 — 요청·응답 | **정확히 맞는다.** A2A는 agent↔agent 요청-응답 프로토콜이고, "상대 에이전트의 내부 상태를 알지 못한다"는 불투명성 전제가 개발 기획서 F3("society는 에이전트의 내부 상태를 갖지 않는다")·I-3과 그대로 일치한다 |
| **terra** | 이벤트 소비자 + 환류 발신자 | **부분.** 환류(리포트·경고)는 맞지만 **이벤트 수집은 다르다** — §9.2 |

**Agent Gateway의 정의가 명확해진다.** 아키텍처 §3이 "채널 질의를 회원 저장소 API 호출로 변환"이라고만 적었던 것이 이제 **A2A 클라이언트**로 확정된다. 저장소별 개별 계약이 아니라 하나의 클라이언트 구현이다.

> **v1.2 — ANS 설계 §5.1(중계 계층 없음)과 충돌하지 않는다.** 금지된 것은 **제3자 중계자 지위**(통행 수수료 목적)이지 클라이언트 역할이 아니다. Agent Gateway는 society가 자기 채널의 자문을 위해 호출하는 당사자이고, 비식별 변환이라는 A2A가 대신해 주지 않는 실질적 이유가 있다(§9.4-1). 다만 경계는 지킨다 — **Gateway는 society 채널에서 출발한 자문만 다루고, 외부 에이전트 간 호출을 통과시키지 않는다.**
>
> **v1.2 — society는 ANS 흐름의 ①탐색을 쓰지 않는다.** C3에서 사용자는 ethos·afo·mentor 중 하나를 **지목**한다. "결제 잘하는 에이전트 찾아줘"가 아니므로 mentor의 시맨틱 탐색이 개입할 자리가 없다. 패밀리 내부 연동은 해석·실행만 쓴다([ANS 설계 §11.2](../../chofam/docs/ans-a2a-design.md)).

**ethos에서 특히 잘 맞는다.** ethos는 답을 내지 않고 질문을 되돌려 준다(§5.2에서 API 수준으로 확인). 그것이 A2A Task의 **`input-required`** 상태다 — 별도로 모델링할 것이 없다. `/sessions/:id/answers`·`/explanation`의 왕복이 하나의 Task 안에서 표현된다.

**afo의 장시간 작업도 맞는다.** `analyze`·`report`는 배치성이므로 `message/stream`(SSE) 또는 `tasks/pushNotificationConfig/set`(웹훅)이 그대로 쓰인다.

### 9.2 terra — Outbox를 A2A로 대체하지 않는다

**이것이 이 개정에서 가장 중요한 판단이다.**

아키텍처 §3은 "모든 상태 전이는 감사 이벤트와 **원자적으로** 기록한다"를 요구하고, D-3을 PostgreSQL Outbox로 정한 이유가 그것이었다. 그런데 전이를 커밋하면서 terra에 `message/send`를 직접 호출하면 **커밋과 원격 호출이 한 트랜잭션에 들어갈 수 없다** — 고전적 dual-write다. 호출이 실패하면 전이는 남고 이벤트는 사라진다.

→ **Outbox는 유지하고, 배달 전송만 A2A로 바꾼다.**

| 계층 | 담당 |
|---|---|
| 원자성 | **Outbox** — 전이와 이벤트 행이 같은 트랜잭션 |
| 재시도·순서 | **Outbox 워커** |
| 전송 | **A2A** — 워커가 terra에 `message/send` |
| 멱등 | 봉투의 `id`(UUID v7). terra Ingest가 중복 제거 |

**부수 이득이 있다.** 원래 D-3은 "terra가 폴링"이었는데, 그러면 terra가 society의 저장소를 들여다봐야 한다. A2A 발신으로 바꾸면 **terra는 society DB를 알 필요가 없다** — 저장소 경계가 깨끗해진다. §3의 이벤트 계약 `society.event/1.0`은 그대로이며, CloudEvents 봉투가 A2A `DataPart`의 페이로드로 실린다.

**환류 방향(terra → society)은 순수 A2A다.** terra가 society에 `message/send`로 리포트·경고를 보내고, Messaging Service가 피드백 채널에 게시한다. 아키텍처 검토 7이 "terra에게 별도 쓰기 통로를 주지 않는다"고 한 원칙은 유지된다 — terra는 여전히 채널에 직접 쓰지 않는다.

### 9.3 A2A가 해결해 주는 것

| # | 항목 | 효과 |
|---|---|---|
| 1 | **체크포인트 1의 성격 변경** | "회원 저장소별 요청·응답 스키마 합의"가 **저장소별 Agent Card 1장**이 된다. N×M 계약 문제가 N장의 카드로 줄어든다. **M2를 막던 항목이 합의가 아니라 구현 과제로 바뀐다** |
| 2 | **D-10 정련** | ~~Directory는 `Agent Card URL + trustTier`만 보유한다~~ → **v1.2 정정: Directory는 `ANS 이름 + trustTier`를 보유한다.** endpoint는 chofam ANS `resolve(이름)`으로 풀고, 카드 원본은 그 endpoint의 `/.well-known/agent-card.json`에서 직접 읽는다([ANS 설계 §11.1](../../chofam/docs/ans-a2a-design.md)). slime 계약의 `agent.id`·`version`은 카드에서 읽고, `trustTier`는 society가 부여한다 — **ANS는 "믿을 만한가"를 답하지 않고 A2A에도 신뢰 등급 개념이 없기 때문이다** |
| 3 | **I-4를 프로토콜 수준에서 표현** | A2A는 **skill 단위 인가**를 지원한다(OAuth scope를 skill에 건다). afo에 **자문 skill만 카드에 올리고 실행성 skill은 올리지 않으면**, "실행하지 않는다"가 문서 규정이 아니라 노출 표면의 사실이 된다 |
| 4 | **afo API화의 형태 확정** | §4에서 "afo는 API 표면이 없다"를 M2 조건으로 남겼는데, 무엇을 만들지가 정해졌다 |

### 9.4 A2A가 해결해 주지 않는 것

**이쪽이 더 중요하다. 프로토콜을 채택했다고 경계가 지켜지는 것이 아니다.**

| # | 항목 | 남는 책임 |
|---|---|---|
| 1 | **비식별 변환** | A2A는 페이로드 내용에 관여하지 않는다. **mentor행 요청에서 식별자를 제거하는 일은 그대로 Agent Gateway의 책임**이다(§5.1) |
| 2 | **거버넌스 제약** | A2A는 "이 에이전트가 무엇을 할 수 있는가"를 말하지만 **"무엇을 해서는 안 되는가"는 표현하지 못한다.** I-3(회원 불변 조건 우선)·I-4(실행 금지)를 지키는 것은 society의 규칙과 각 저장소의 자체 불변 조건이다. §9.3-3의 skill 인가는 도움이지 보증이 아니다 |
| 3 | **에이전트 간 호출 신원 → D-11** | D-2는 **사용자** 인증을 정했다. A2A 호출이 사용자 대리인지 서비스 대 서비스인지는 정해지지 않았다. **mentor행은 반드시 서비스 신원이어야 한다** — 사용자 토큰을 넘기면 mentor가 사용자를 식별하게 되어 무프로파일링 경계가 깨진다. ethos·afo는 사용자의 결정·재무 세션이므로 대리가 자연스럽다. **경로마다 다르다는 것이 결정의 핵심**이다 |
| 4 | **Agent Card 신뢰** | 카드 위조 방지를 위해 도메인 공개키 서명이 규정돼 있으나, 자체 서버 단일 호스트에서는 과할 수 있다. **1차는 배포 설정의 고정 목록으로 두는 것으로 대체한다** — 검증을 아예 생략하면 카드 신뢰가 네트워크 신뢰로 떨어진다. **v1.2 보강: 고정 목록은 1차에서 ANS 런타임 의존을 피하는 수단이기도 하다**([ANS 설계 §11.4](../../chofam/docs/ans-a2a-design.md)) — ANS는 GCP에 있고 1차는 자체 서버다 |
| 5 | **카드 게시 ≠ 구현** | 공개된 Agent Card 상당수가 실제로는 프로토콜을 구현하지 않는다는 관측이 있다. 내부 연동이라 해당 사항은 적지만, **연동 완료 기준을 "카드 게시"가 아니라 "Task 왕복 성공"으로 둔다** |

### 9.5 비용

| 저장소 | 현재 | 필요한 것 |
|---|---|---|
| ethos | NestJS REST 상주 | A2A 엔드포인트 추가 — **기존 프로세스** |
| mentor | 자체 HTTP 상주 | A2A 엔드포인트 추가 — **기존 프로세스** |
| terra | 미구현 | 처음부터 A2A로 — 추가 비용 없음 |
| **afo** | **CLI만. 상주 프로세스 없음** | **새 서버 프로세스** — 자체 서버 B 환경에 약 +0.3GB |

**새로 생기는 프로세스는 afo 하나뿐이다.** 그리고 그건 A2A 때문이 아니라 §4에서 이미 필요하다고 짚은 것이다 — A2A는 그 형태를 정해 줬을 뿐이다.

### 9.6 남는 결정

| # | 항목 | 시점 |
|---|---|---|
| D-11 | 에이전트 간 호출 신원 — 경로별 대리/서비스 구분 | **M2 착수 전** |
| — | 전송 바인딩 선택 (JSON-RPC 2.0 / gRPC / HTTP+JSON) | 구현 착수 시. 단일 호스트·저볼륨이므로 **JSON-RPC 2.0이 기본값** |
| — | 각 저장소의 skill 목록 확정 | 저장소별 카드 작성 시 |
