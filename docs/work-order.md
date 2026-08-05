# 업무지시서 — society

> **작업량이 가장 크고 임계 경로다.** 코드가 0이며, M2 이후 모든 단계가 여기에 매달린다.
> **기준일:** 2026-08-05
> **근거:** [확정 결정서](society-confirmation.md) · [개발 기획서 v1.0](society-develop-proposal.md) · [아키텍처 v1.0](society-architecture.md) · [통합 구현 계획](../../chofam/docs/implementation-plan-build.md)
> **선행 의존:** **없음.** 확정으로 D-2·D-3·D-4가 닫히면서 M1의 제약이 해제됐다. **지금 착수한다**

---

## 0. 작업 요약

| # | 작업 | 단계 | 착수 조건 | 차단하는 것 |
|---|---|---|---|---|
| S-1 | 스캐폴딩 (TypeScript) | M1 | 없음 | 전부 |
| S-2 | Messaging Service — C1 채널·메시지 | M1 | S-1 | M1 |
| S-2b | **F6 UI Intent 노출 + 개발용 최소 웹 뷰** | M1 | S-2 | S-3 검증 |
| S-3 | Party Service — 상태 기계 | M1 | S-1 | M1 |
| S-4 | **Outbox + F5a 이벤트 발신** (계약 5종 / **발신 2종**) | M1 | S-3 | **terra 전체** |
| S-5 | M1 배포 | M1 | **`INFRA-3` 통과** | M2 이후 |
| S-6 | Directory + 에이전트 레지스트리 | M2 | S-1 | M2 |
| S-7a | Agent Gateway — **mentor·ethos** | M2 | S-6, 양측 Agent Card | M2 |
| S-7b | Agent Gateway — **afo** | M2 | **afo A-1 완료** | M2 후반 |
| S-8 | Policy Gate | M2 | S-3 | M2 |
| S-9 | C4 모집 흐름 · C2 파티 간 채널 | M3 | S-2 | M3 |
| S-10 | Contract Registry · Reputation | M3 | S-3, **D-8(society) 집계식** | M3 |
| S-11 | F5b 환류 수신·게시 (**A2A 인바운드 포함**) | M4 | S-4, terra T-M3 | M4 |

---

## 1. M1 — 메시징 코어 + 파티 채널

### S-1 스캐폴딩

TypeScript. 웹 프레임워크는 선택 사항이며 확정 대상이 아니다.

- → **완료:** 빌드·테스트가 돌고, PostgreSQL 1개에 연결된다. `shared_buffers`는 **기본값**에서 시작한다(호스트에 PG가 5개다)

### S-2 Messaging Service — C1

- 채널 개설·참여·탈퇴, 텍스트 메시지
- **파일은 참조·해시만.** 원본은 원 저장소에 둔다(I-2)
- 시스템 메시지로 상태 전이·참여자 변동을 구분 표기
- → **완료:** 채널 1개에서 메시지 송수신, 파일 필드에 **원본 바이트가 저장되지 않음**을 확인

### S-3 Party Service — 상태 기계

아키텍처 §4의 전이를 구현한다.

```
Draft → Recruiting → Contracting → Executing → Delivered → Evaluating → Settling → Completed
```

- `Contracting → Executing`: **채널 내 참여자별 명시적 확인 + append-only 감사 증적**(D-9 확정). 외부 전자서명 연동은 **비추진**
- `Settling → Completed`: **인간이 외부 채널에서 실행한 확인 증적**(거래내역 파일 참조)이 제출되어야 전이. 증적은 `TRANSITION_EVENT`의 참조 필드에 **참조·해시만**
- → **완료:** 파티 1개가 `Draft → Completed` 전 과정을 통과하고 **전이 증적이 무결**

### S-4 Outbox + F5a — terra 전체를 막는다

**M1에 들어간다.** 원래 F5는 M4였으나, terra T-M1이 society M1과 동시에 돌지 않으면 **M1~M3 구간의 전이가 영구히 관측되지 않는다.** 이벤트는 재생성되지 않는다.

| 계층 | 요구 |
|---|---|
| 원자성 | **전이 기록과 Outbox 적재가 같은 트랜잭션** (아키텍처 §3) |
| 봉투 | CloudEvents 1.0 구조화 모드, `dataschema: society.event/1.0` |
| 멱등 키 | `id` — **UUID v7**. terra의 watermark 마감이 `time`과 `id` 순서 일치를 전제한다 |
| 이벤트 | **계약 5종 확정, M1 발신 2종** — `society.party.transition` · `society.party.membership`. 나머지 3종은 S-7·S-9·S-10 도착 시 배선하며 **terra는 0행을 정상으로 받는다.** `type`은 `society.` 접두를 포함한다 |
| 거부 처리 | terra의 계약 위반 거부는 **영구 실패**다. **재시도하지 않고 사람이 볼 큐로 보낸다.** 재전송 시 **새 `id`를 발급**한다 |
| 전송 | Outbox 워커가 terra에 A2A `message/send` |
| 가명 ID | `base32url(HMAC-SHA256(pepper, entityType:entityId)[0..15])` |

**가명 pepper 취급:**
- **순환하지 않는다.** 재참여율·중도이탈률이 참여자를 시간축으로 연결하는 지표이므로 순환하면 계산이 불가능해진다
- **society만 보유한다.** terra에 매핑을 제공하지 않는다
- **mentor `PRIVATE_DATA_KEY`와 동급으로 관리한다.** 순환하지 않으므로 유출이 곧 전체 이력의 재식별이다
- 참여자 탈퇴 시 **society가 매핑을 삭제**한다 → terra 보유분이 그 시점부터 복원 불가능한 익명정보가 된다

- → **완료:** society의 전이 1건이 **terra에 `SOURCE` 1행으로 도착** / 같은 `id` 재전송 시 중복 없음 / **메시지 본문이 어떤 이벤트에도 실리지 않음** / **전이 커밋과 Outbox 적재가 같은 트랜잭션임을 확인** — 전이 후 프로세스를 강제 종료해도 Outbox 행이 남거나 전이가 함께 롤백된다

### S-5 M1 배포

- → **착수 조건: `INFRA-3`(PITR 복구 실증) 통과 — 주관자가 선언한다.** 파티 채널 가동이 곧 데이터 축적 개시다. **통과 기준에 복호화된 평문 확인이 포함된다**([chofam 답변서 §4.2 K2](https://github.com/hs9147/chofam/blob/main/docs/work-orders-answer.md))
- → **완료:** 자체 서버에서 M1이 상시 가동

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
- → **완료:** 에이전트 **3종(afo·mentor·ethos)**이 Directory에 등록되고, 고정 목록으로 endpoint가 해석됨

### S-7 Agent Gateway — A2A 클라이언트

**착수 조건이 셋이다:** S-6, 각 저장소의 Agent Card, **D-11(호출 신원) 결정.**

| 대상 | 호출 신원 | 비식별 |
|---|---|---|
| **mentor** | **서비스 신원**(공유 비밀 Bearer) | **필수 — 참여자 식별자를 어떤 형태로도 넣지 않는다** |
| ethos | 사용자 대리 (Dex 토큰, 클레임 `iss`·`sub`·`aud`·`exp`) | 불필요 |
| **afo** | 사용자 대리 | **필수 — 가명 ID(`*Pid`)로 보낸다.** 종전 "불필요"는 근거 없이 쓴 것이며 [철회했다](work-order-answer.md) |

**A2A는 비식별을 대신해 주지 않는다** — 페이로드 내용에 관여하지 않는 프로토콜이다. mentor행 요청의 비식별 변환은 Gateway의 책임이다.

> **경계:** Gateway는 **society 채널에서 출발한 자문만** 다룬다. 외부 에이전트 간 호출을 통과시키면 ANS 설계 §5.1이 금지한 중계자 지위가 된다.

- → **완료:** ethos 자문이 `input-required`로 질문을 되돌리고 society가 이어받아 `completed`까지 **Task 왕복 성공.** **mentor 요청 로그에 참여자 식별자가 없음을 확인**

### S-8 Policy Gate

- **판정 규칙은 society가 소유하는 결정적 규칙이다.** ethos에 위임하지 않는다 — ethos는 판정 반환 엔드포인트 자체가 없다
- ethos는 규칙이 요구할 때 기준·가정 명료화 질문을 자문으로 제공할 뿐이며, 그 경로는 **C3(Agent Gateway)**이지 Gate가 아니다
- → **완료:** `Draft → Recruiting` 전이가 society 규칙으로 판정되고 판정 기록이 남음. **Gate 코드에 ethos 호출이 없음**

---

## 3. M3 · M4

### S-9 C4 모집 · C2 파티 간 채널
**착수 조건: D-8 평판 집계식 결정.**
- → **완료:** 모집→선발→합류가 채널만으로 완결

### S-10 Contract Registry · Reputation
- 계약 문서 **참조·서명 상태만**. 체결 실행은 하지 않는다(I-4)
- 공개 범위: 사람은 소속·역할·평판 공개, **에이전트는 집계 지표만**, **n<5 구간 비공개**
- → **완료:** 평가 수집·집계가 동작하고 소규모 노출 방지가 검증됨

### S-11 F5b 환류 수신·게시
- terra가 A2A로 보낸 리포트·경고를 Messaging Service가 피드백 채널에 게시한다
- **terra에게 별도 쓰기 통로를 주지 않는다** — 게시 여부와 대상 채널은 society가 정한다
- → **완료:** terra 리포트가 피드백 채널에 자동 게시

---

## 4. 하지 말 것 — 불변 조건

| # | 금지 |
|---|---|
| **I-1** | **자체 UI를 만들지 않는다.** 모든 사용자 표면은 slime UI 계약. M1은 개발용 최소 웹 뷰로 대체 가능하나 **출시 표면은 slime**이다 |
| **I-2** | 회원 저장소의 도메인 데이터를 **복제·집중 저장하지 않는다.** 참조(ID)와 계약 이벤트만 |
| **I-3** | 회원 저장소의 불변 조건이 society의 요구보다 **항상 우선한다** |
| **I-4** | 법적 효력이 있는 행위(자산 이동, 계약 최종 체결)를 **실행하지 않는다** |
| **I-5** | 토큰·스마트컨트랙트·DAO는 **범위 밖** |

**추가 비추진:** Health·Legal·Tax 에이전트, 외부 전자서명 연동, 외부 커넥터, 에이전트 고용·과금 모델, 공유 collective memory.

**M1 범위를 늘리지 않는다.** C1·F1·F2·F5a 외 추가 금지 — society가 단일 임계 경로이므로 여기서의 지연이 전체 지연이다.

---

## 5. 결정 필요

| # | 항목 | 시점 |
|---|---|---|
| ~~D-11~~ | **닫혔다** — 경로별 신원·발급 주체·클레임 범위 확정([chofam 답변서 §4.3](https://github.com/hs9147/chofam/blob/main/docs/work-orders-answer.md)) | — |
| **D-8(society)** | 평판 집계식 | **M3 전 (S-10 차단)** |
| — | 회원 저장소 요청·응답 스키마 | M2 전. A2A Agent Card로 대체되므로 각 저장소 카드 완성이 곧 해소 |
| — | Directory ↔ a_guild 프로필 경계 (어디까지가 색인인가) | M3 전. a_guild 입력 필요 |
