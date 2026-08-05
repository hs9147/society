# 업무지시서 — society

> **작업량이 가장 크고 임계 경로다.** 코드가 0이며, M2 이후 모든 단계가 여기에 매달린다.
> **기준일:** 2026-08-05
> **근거:** [확정 결정서](society-confirmation.md) · [개발 기획서 v1.0](society-develop-proposal.md) · [아키텍처 v1.0](society-architecture.md) · [통합 구현 계획](../../chofam/docs/implementation-plan-build.md)
> **개정:** [검토 의견](work-order-review.md) → [질의서](work-order-inquiry.md) → [답변서](work-order-answer.md)의 확정 사항을 반영했다.
> **선행 의존:** **없음.** 확정으로 D-2·D-3·D-4가 닫히면서 M1의 제약이 해제됐다. **지금 착수한다**

---

## 0. 작업 요약

| # | 작업 | 단계 | 착수 조건 | 차단하는 것 |
|---|---|---|---|---|
| S-1 | 스캐폴딩 (TypeScript) | M1 | 없음 | 전부 |
| S-2 | Messaging Service — C1 채널·메시지 | M1 | S-1 | M1 |
| S-2b | **F6 UI Intent 노출 + 개발용 최소 웹 뷰** | M1 | S-2 | S-3 검증 |
| S-3 | Party Service — 상태 기계 | M1 | S-1 | M1 |
| S-4 | **Outbox + F5a 이벤트 발신** | M1 | S-3 | **terra 전체** |
| S-5 | M1 배포 | M1 | **`INFRA-3` 통과** | M2 이후 |
| S-6 | Directory + 에이전트 레지스트리 | M2 | S-1 | M2 |
| S-7a | Agent Gateway — mentor · ethos | M2 | S-6, 각 저장소 Agent Card | M2 |
| S-7b | Agent Gateway — afo | M2 후반 | S-7a, **afo A-1** | M2 후반 |
| S-8 | Policy Gate | M2 | S-3 | M2 |
| S-9 | C4 모집 흐름 · C2 파티 간 채널 | M3 | S-2, **S-6**, Directory↔a_guild 경계 | M3 |
| S-10 | Contract Registry · Reputation | M3 | S-3, **D-8 집계식** | M3 |
| S-11 | F5b 환류 수신·게시 + **A2A 인바운드** | M4 | **S-2**, S-4, terra T-M3 | M4 |

---

## 1. M1 — 메시징 코어 + 파티 채널

### S-1 스캐폴딩

TypeScript. 웹 프레임워크는 선택 사항이며 확정 대상이 아니다.

- **PG 5개 중 society 전용 1개.** `shared_buffers`는 **기본값**에서 시작한다
- `mem_limit` — api **512m**, db **768m**. society 코어 ~0.5GB + DB ~0.7GB로 B 환경에 계상돼 있다
- **단일 호스트 내부 통신.** 리버스 프록시·공개 TLS 없이 호스트 내부 주소를 쓴다. 외부 노출은 slime Hub 배치(ADR-1)와 함께 결정된다
- Outbox 워커는 **같은 프로세스 내 스케줄러**로 둔다 — 프로세스를 나누지 않는다
- → **완료:** 빌드·테스트가 돌고, PostgreSQL 1개에 연결된다

### S-2 Messaging Service — C1

- 채널 개설·참여·탈퇴, 텍스트 메시지
- **파일은 참조·해시만.** 원본은 원 저장소에 둔다(I-2)
- 시스템 메시지로 상태 전이·참여자 변동을 구분 표기
- → **완료:** 채널 1개에서 메시지 송수신, 파일 필드에 **원본 바이트가 저장되지 않음**을 확인

### S-2b F6 UI Intent 노출 + 개발용 최소 웹 뷰

기능 요구 F1~F5는 작업 항목이 있는데 **F6만 빠져 있었다.** 채널·메시지·전이 명령을 slime의 `UI Intent Proposal`로 노출하는 것은 headless인 society 쪽 구현이며, 개발 기획서 §7이 "slime UI(F6)는 M1부터 병행"이라 했다.

- **개발용 최소 웹 뷰가 S-3의 구동 수단이다.** 범위는 **채널 1개·메시지 송수신·전이 명령**으로 최소화한다
- **폐기 전제다.** 출시 표면은 slime이며(I-1) 최소 웹 뷰는 검증 수단이다 — 키우지 않는다
- → **완료:** 전이 명령이 UI Intent로 노출되고, 최소 웹 뷰로 S-3의 전 과정을 구동할 수 있다

### S-3 Party Service — 상태 기계

아키텍처 §4의 전이를 구현한다. **취소·반려 경로를 포함한다.**

```
Draft → Recruiting → Contracting → Executing → Delivered → Evaluating → Settling → Completed
                                       ↑            │
                                       └────────────┘  검수 반려
Draft → Cancelled (철회)   Recruiting → Cancelled (기한 만료)
```

- `Contracting → Executing`: **채널 내 참여자별 명시적 확인 + append-only 감사 증적**(D-9 확정). 외부 전자서명 연동은 **비추진**
- `Settling → Completed`: **인간이 외부 채널에서 실행한 확인 증적**(거래내역 파일 참조)이 제출되어야 전이. 증적은 `TRANSITION_EVENT`의 참조 필드에 **참조·해시만**
- `Delivered → Executing`(검수 반려)을 빠뜨리지 않는다 — **terra의 검수 반려율은 이 전이의 `from`·`to`로만 산출된다.** 구현하지 않으면 지표가 영구히 0이 된다
- **M1의 `Draft → Recruiting`은 무판정 통과다.** Policy Gate는 S-8(M2)이며, S-8이 이 전이에 게이트를 사후 삽입한다. M1~S-8 구간의 파티는 소급 판정 대상이 된다
- → **완료:** 파티 1개가 `Draft → Completed` 전 과정을 통과하고 **전이 증적이 무결.** **검수 반려 1회를 포함한 경로**도 통과

### S-4 Outbox + F5a — terra 전체를 막는다

**M1에 들어간다.** 원래 F5는 M4였으나, terra T-M1이 society M1과 동시에 돌지 않으면 **M1~M3 구간의 전이가 영구히 관측되지 않는다.** 이벤트는 재생성되지 않는다.

| 계층 | 요구 |
|---|---|
| 원자성 | **전이 기록과 Outbox 적재가 같은 트랜잭션** (아키텍처 §3) |
| 봉투 | CloudEvents 1.0 구조화 모드, `dataschema: society.event/1.0` |
| 멱등 키 | `id` — **UUID v7**. terra의 watermark 마감이 `time`과 `id` 순서 일치를 전제한다 |
| **계약 정의 5종** | `society.party.transition` · `society.party.membership` · `society.recruitment` · `society.evaluation.completed` · `society.agent.consult` — **`society.` 접두가 정본이다**(결정서 §3.2). M1에 스키마를 전부 확정·등록한다 |
| **M1 발신 2종** | `society.party.transition` · `society.party.membership`. 나머지 3종은 발생원(S-7b·S-9·S-10) 도착 시 배선하며 **terra는 그때까지 0행을 정상으로 받는다** |
| 전송 | Outbox 워커가 terra에 A2A `message/send` |
| 실패 처리 | terra가 **거부**한 건은 **영구 실패 큐**로 보낸다 — 거부는 재시도하지 않는다. 수정 후 재전송할 때는 **새 `id`**를 쓴다 |
| 가명 ID | `base32url(HMAC-SHA256(pepper, entityType:entityId)[0..15])` |

> **미해결 — 재전송 `id`와 watermark.** 거부분에 새 `id`를 쓰면 그 `id`는 재전송 시각을 인코딩하는데 `time`은 전이 시각으로 남아, 결정서 §3.1이 UUID v7의 근거로 든 "`time`과 `id` 순서 일치" 전제가 어긋난다. **재전송분의 watermark 취급을 terra와 확정한 뒤 배선한다.**

**가명 pepper 취급:**
- **순환하지 않는다.** 재참여율·중도이탈률이 참여자를 시간축으로 연결하는 지표이므로 순환하면 계산이 불가능해진다
- **society만 보유한다.** terra에 매핑을 제공하지 않는다
- **mentor `PRIVATE_DATA_KEY`와 동급으로 관리한다.** 순환하지 않으므로 유출이 곧 전체 이력의 재식별이다
- 참여자 탈퇴 시 **society가 매핑을 삭제**한다 → terra 보유분이 그 시점부터 복원 불가능한 익명정보가 된다

- → **완료:** society의 전이 1건이 **terra에 `SOURCE` 1행으로 도착.** 같은 `id` 재전송 시 terra에 중복이 생기지 않음. **메시지 본문이 어떤 이벤트에도 실리지 않음**을 확인. **전이 커밋이 실패하면 Outbox 행도 남지 않음(원자성)**을 확인

### S-5 M1 배포

- → **착수 조건: `INFRA-3`(PITR 복구 실증) 통과.** 파티 채널 가동이 곧 데이터 축적 개시다. **임의 진행하지 않는다**
- **통과 기준은 복구 성공이 아니라 복호화된 평문 확인이다**(chofam K2). 행 수·타임스탬프가 맞아도 키가 없으면 내용이 전부 해독 불가일 수 있다. society는 가명 `pepper`가 같은 성질의 키이므로 적용 대상이다
- society가 제공할 것은 **백업 대상 스키마 목록**
- **선언 주체는 주관자.** 현재 미착수이며 chofam **B-1(WAL 오프사이트 대상) 결정에 막혀 있다**
- → **완료:** 자체 서버에서 M1이 상시 가동

> **미해결 — INFRA-3 1차 대상에 society DB가 없다.** society DB는 M1 시점에 생기므로 1차 통과는 mentor·ethos 대상이고 society DB는 M1 배포와 **함께** 절차에 편입된다. 그러면 자기 데이터의 복구는 축적이 시작된 뒤에야 검증되어, 이 착수 조건이 원래 지키려던 것을 지키지 못한다. **또한 society의 K2는 "복호화 평문"이 아니라 `pepper` 복원 후 동일 입력이 동일 `pid`를 낳는지의 재현성이어야 한다** — pepper는 DB 밖에 있어 PITR로 복원되지 않는다. 둘 다 chofam과 확정이 필요하다.

---

## 2. M2 — 에이전트 참여

### S-6 Directory + 에이전트 레지스트리

**별도 레지스트리를 두지 않는다.** Directory가 참여자를 소유하고 에이전트는 참여자의 한 종류다.

| Directory가 보유 | 보유하지 않음 |
|---|---|
| 참여자 ID, 소속, 프로파일 **색인** | 회원 저장소의 상세 데이터(I-2) |
| 에이전트의 **ANS 이름** + `trustTier` | **Agent Card URL·endpoint** — chofam ANS `resolve`가 푼다 |

- `agent.id`·`version`은 **카드에서 읽는다**. `trustTier`만 society가 부여한다 — ANS는 "믿을 만한가"를 답하지 않고 A2A에도 신뢰 등급 개념이 없다
- **1차에는 endpoint를 배포 설정의 고정 목록으로 둔다.** ANS는 GCP에 있고 1차는 자체 서버다
- 등록 대상은 **`afo`·`mentor`·`ethos` 3종이다.** terra는 채널 구성원이 되지 않으므로 Directory에 들어가지 않고, a_guild는 A2A 대상이 아니다(결정서 §9)
- → **완료:** **에이전트 3종**이 Directory에 등록되고, 고정 목록으로 endpoint가 해석됨

### S-7a Agent Gateway — mentor · ethos

**착수 조건은 둘이다:** S-6, 각 저장소의 Agent Card. **D-11은 해소됐다** — 호출 신원이 아래로 확정됐다(답변서 Q-6·Q-7).

| 대상 | 호출 신원 | 비식별 |
|---|---|---|
| **mentor** | **서비스 신원** — 배포 설정의 **공유 비밀 Bearer**(1차는 토큰 교환 없음) | **필수 — 참여자 식별자를 어떤 형태로도 넣지 않는다** |
| ethos | **사용자 대리** — Dex 발급 토큰. 클레임은 **`iss`·`sub`·`aud`·`exp`만**(최초 로그인 시 `email` 예외) | 불필요 |

**A2A는 비식별을 대신해 주지 않는다** — 페이로드 내용에 관여하지 않는 프로토콜이다. mentor행 요청의 비식별 변환은 Gateway의 책임이며, **자유 텍스트에 식별 정보가 섞여 들어오는 경우도 society 책임이다.**

**ethos 경로의 의무 셋** — 지시서에 없던 것이며 ethos 회신에서 나왔다.

| # | 의무 | 이유 |
|---|---|---|
| 1 | 크레딧 부족 실패를 **사용자에게 설명 가능한 형태로** 채널에 전달 | 세션 개설이 크레딧을 차감한다(빠른 성찰 1 / 깊은 결정 5). 잔액 부족 시 `INSUFFICIENT_CREDITS`로 Task가 실패한다 |
| 2 | 재시도 시 **새 Task를 만들지 않고 기존 Task ID를 유지** | Task ID가 ethos의 `idempotency-key`다. 새로 만들면 **크레딧이 중복 차감된다** |
| 3 | 안전 게이트 종료를 `failed`로 매핑하지 않고 **안내 페이로드를 원문 그대로 노출** | `422 SAFETY_LIMITED`는 오류가 아니라 **내용이 반드시 닿아야 하는 종료**다. `failed`로 삼키면 위기 상황의 사용자에게 "요청이 실패했습니다"만 남는다 |

society는 인위적 왕복 간격을 두지 않는다 — 속도 제한은 ethos가 A2A 경로용으로 정한다.

> **경계:** Gateway는 **society 채널에서 출발한 자문만** 다룬다. 외부 에이전트 간 호출을 통과시키면 ANS 설계 §5.1이 금지한 중계자 지위가 된다.

> **주의:** ethos는 **LLM 실호출 성공이 선행 조건**이다. ADC 미준비 상태이며 주관자 소관 — S-7a의 ethos 부분은 이것이 풀려야 완료된다.

- → **완료:** ethos 자문이 `input-required`로 질문을 되돌리고 society가 이어받아 `completed`까지 **Task 왕복 성공.** **mentor 요청 로그에 참여자 식별자가 없음을 확인.** **안전 게이트 종료가 `failed`로 삼켜지지 않고 안내 원문이 채널에 노출됨**을 별도로 확인(의무 3 — 안전 요구사항이므로 왕복 성공과 분리해 검증한다)

### S-7b Agent Gateway — afo

**착수 조건: S-7a, afo A-1(상주 A2A 서버) 완료.** 담당은 afo, 시점은 society M2 전이다.

| 항목 | 확정 |
|---|---|
| 형태 | **상주 A2A 서버 프로세스.** 요청 시 기동이 아니다 |
| skill | **`advise`·`report` 둘로 시작.** 단 **문구는 afo 답변서의 재정의를 따른다** — 이 지시서의 표현을 그대로 옮기지 않는다 |
| 장시간 작업 | **`tasks/pushNotificationConfig/set`(웹훅).** SSE는 단일 호스트에서 이득이 없고, 웹훅이면 Gateway가 Task 완료를 기다리며 연결을 붙들지 않아도 된다 |
| 호출 신원 | 사용자 대리 |
| **비식별** | **필수.** 종전의 "불필요"는 근거 없이 쓴 것이며 **철회됐다**(답변서 Q-4). 실명·`user_id`를 넘기지 않고 **가명 ID(`*Pid`)로 보낸다** |

> **주의 — 가명화만으로는 부족하다.** afo의 `Snapshot.partyId`는 **소유 가구 격리 단위**이며 society의 파티와 다른 것을 가리킨다. society의 파티 식별자를 그 필드에 넣으면 가명이든 실명이든 **다른 가구의 정책·결정 대장이 섞인다.** 이건 재식별이 아니라 네임스페이스 문제이므로 비식별로 해결되지 않는다 — **필드 대응을 afo와 확정한 뒤 배선한다.**

- → **완료:** afo `advise` Task 왕복 성공. **afo 요청에 실명·`user_id`가 없음을 확인**

### S-8 Policy Gate

- **판정 규칙은 society가 소유하는 결정적 규칙이다.** ethos에 위임하지 않는다 — ethos는 판정 반환 엔드포인트 자체가 없다
- ethos는 규칙이 요구할 때 기준·가정 명료화 질문을 자문으로 제공할 뿐이며, 그 경로는 **C3(Agent Gateway)**이지 Gate가 아니다
- → **완료:** `Draft → Recruiting` 전이가 society 규칙으로 판정되고 판정 기록이 남음. **Gate 코드에 ethos 호출이 없음**

---

## 3. M3 · M4

### S-9 C4 모집 · C2 파티 간 채널
**착수 조건: S-2, S-6(Directory), Directory↔a_guild 프로필 경계 결정.**
- **평판을 쓰지 않는다.** 모집 단계에서 후보의 평판 점수를 노출할 의도가 없으며, D-8은 이 항목을 차단하지 않는다
- → **완료:** 모집→선발→합류가 채널만으로 완결

### S-10 Contract Registry · Reputation
**착수 조건: S-3, D-8 집계식.**
- 계약 문서 **참조·서명 상태만**. 체결 실행은 하지 않는다(I-4)
- 공개 범위: 사람은 소속·역할·평판 공개, **에이전트는 집계 지표만**, **n<5 구간 비공개**
- → **완료:** 평가 수집·집계가 동작하고 소규모 노출 방지가 검증됨

### S-11 F5b 환류 수신·게시 + A2A 인바운드
**착수 조건: S-2, S-4, terra T-M3.**
- terra가 A2A로 보낸 리포트·경고를 Messaging Service가 피드백 채널에 게시한다
- **society가 A2A 서버가 된다.** 인바운드 엔드포인트를 이 항목에서 만든다 — S-4·S-7은 모두 클라이언트라 수신 표면이 없었다
- **skill 하나**로 리포트·경고를 함께 받고 페이로드의 종류 필드로 구분한다. 둘로 나누면 게시 판단 로직이 두 벌이 된다
- **1차는 Agent Card 없이 endpoint 합의로 대신한다**(고정 목록 방식). ANS 등재 시점에 카드를 낸다
- **단발 `message/send`로 끝낸다** — society 쪽 Task 상태 관리를 두지 않는다
- **terra에게 별도 쓰기 통로를 주지 않는다** — 게시 여부와 대상 채널은 society가 정한다. **terra 페이로드에 채널 지정 필드를 두지 않는다**
- **게시 결과를 응답으로 돌려준다** — `{ posted, channelRef, reason? }`. 결정권은 society가 갖되 결과는 terra에 알린다(terra `DELIVERY.channel_ref`)
- → **완료:** terra 리포트가 피드백 채널에 자동 게시되고, **게시 결과가 응답으로 terra에 반영됨**

> **미해결 — `channelRef`의 형태.** 확정 결정서 §3.2의 이벤트 5종에는 채널 식별자가 없다. `society.agent.consult`조차 `channelKind`(C1~C4)만 싣고 채널 ID는 의도적으로 배제했다. `channelRef`를 그대로 주면 terra가 `*Pid` 규약 밖의 식별자를 처음 갖게 된다 — **가명 처리 여부를 terra와 확정한 뒤 배선한다.**

---

## 4. 하지 말 것 — 불변 조건

| # | 금지 |
|---|---|
| **I-1** | **자체 UI를 만들지 않는다.** 모든 사용자 표면은 slime UI 계약. M1은 개발용 최소 웹 뷰로 대체 가능하나 **출시 표면은 slime**이다 |
| **I-2** | 회원 저장소의 도메인 데이터를 **복제·집중 저장하지 않는다.** 참조(ID)와 계약 이벤트만 |
| **I-3** | 회원 저장소의 불변 조건이 society의 요구보다 **항상 우선한다** |
| **I-4** | 법적 효력이 있는 행위(자산 이동, 계약 최종 체결)를 **실행하지 않는다** |
| **I-5** | 토큰·스마트컨트랙트·DAO는 **범위 밖** |

> **표기:** 인프라 단계의 PITR 실증은 `INFRA-3`이다. 위 `I-3`(회원 불변 조건 우선)과 다른 것이며, chofam이 인프라 단계를 `INFRA-0`~`INFRA-6`으로 재번호해 충돌을 없앴다.

**추가 비추진:** 개발 기획서 §9 전체를 승계한다 — Health·Legal·Tax 에이전트, 외부 전자서명 연동, 외부 커넥터, 에이전트 고용·과금 모델, 공유 collective memory, 개인회사·가족기업 설립 지원, 음성·XR 표면.

**M1 범위를 늘리지 않는다.** C1·F1·F2·F5a 외 추가 금지 — society가 단일 임계 경로이므로 여기서의 지연이 전체 지연이다. F6(S-2b)은 개발 기획서 §7이 M1 병행으로 둔 것이므로 범위 확대가 아니다.

---

## 5. 결정 필요

| # | 항목 | 시점 |
|---|---|---|
| **INFRA-3** | PITR 복구 실증 — **미착수. chofam B-1(WAL 오프사이트 대상) 결정에 막혀 있다** | **S-5 차단** |
| **D-8** (society) | 평판 집계식 | **M3 전 (S-10 차단)** |
| — | afo 정산 수신 범위 · afo의 요청 축적 여부 | afo 지시서 A-2. **S-7b 차단** |
| — | ethos LLM 실호출(ADC 준비) | 주관자 소관. **S-7a 완료 차단** |
| — | Directory ↔ a_guild 프로필 경계 (어디까지가 색인인가) | M3 전 (S-9 차단). a_guild 입력 필요 |

**해소된 것:** ~~D-11(에이전트 간 호출 신원)~~ — 발급 주체·토큰 교환 방식·클레임 범위가 확정됐다(답변서 Q-6·Q-7). ~~회원 저장소 요청·응답 스키마~~ — 각 저장소 Agent Card로 대체된다.

**2차 질의 대상:** S-4의 재전송 `id`와 watermark, S-5의 INFRA-3 1차 대상·`pepper` 재현성, S-7b의 `Snapshot.partyId` 필드 대응, S-11의 `channelRef` 가명 처리. 각 항목에 인라인으로 표시했다.
