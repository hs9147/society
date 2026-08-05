# Society 기획서·아키텍처 확정 결정서 v1.0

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
| **D-3** | Federation Bus 구현 | **확정. PostgreSQL Outbox + 폴링 소비.** 근거는 §3.4 |
| **D-4** | slime UI 계약 버전 | **해소.** `slime.ui-intent` 계약 확정, 요청서 v0.5 합의 완료 |
| **D-5** | ethos Policy Gate 연동 형태 | **확정.** ethos는 **Policy Gate가 호출하지 않는다.** C3 자문 경로에서 Agent Gateway가 `POST /v1/decision-cases` → `/sessions/:id/open` → `/answers` → `GET /explanation` 흐름을 중개한다. 근거는 §5.2 |
| **D-6** | terra 지표 이벤트 스키마 | **확정** — §3. terra D-3과 동일 항목이며 발행자인 society가 소유한다 |
| **D-7** | Health·Legal·Tax 확보 방식 | **기각 확정.** 대응 저장소가 없고 레포 내 구성 원칙에 위배된다. 미결이 아니라 **비추진 목록**으로 이동한다 |
| **D-8** | 평판 집계식·공개 범위 | **부분 확정.** 공개 범위는 §5.3에서 확정. **집계식은 M3 착수 전으로 연기** — 평가 데이터가 없는 상태에서 정하면 근거 없는 수식이 된다 |
| **D-9** | 계약 체결 확인 방식 | **확정.** 채널 내 참여자별 명시적 확인 + append-only 감사 증적. 외부 전자서명 연동은 **비추진 목록으로 이동**(레포 내 원칙) |
| **D-10** | 에이전트 신원·버전 레지스트리 | **확정. Directory 확장.** 별도 레지스트리를 두지 않는다 — Directory가 이미 "참여자 ID·소속·프로파일 메타데이터"를 소유하고, 에이전트는 참여자의 한 종류다. slime 계약의 `agent.id / version / trustTier`가 Directory 레코드의 필드가 된다 |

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
