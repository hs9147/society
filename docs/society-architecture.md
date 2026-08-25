# Society 아키텍처 설계 v1.0 (확정)

> **문서 지위:** [`society-develop-proposal.md`](society-develop-proposal.md)(개발 기획서)의 하위 설계 문서. `docs/chofam-society-proposal.md`(비전 문서)와 [기획서 검토 의견](society-proposal-review.md)의 지적을 설계 전제로 반영한다.
> **확정됨:** §7 체크포인트를 [확정 결정서](society-confirmation.md)에서 점검하고 v1.0으로 승격했다(8항목 중 6 완료, 2 부분 완료 — 부분 완료분은 M2 조건으로 이월). **미결 대장(§6)의 임의 확정 금지가 해제된다.** 아래 §6 표의 결정 결과는 확정 결정서 §2가 기준이다.
> **구현 방식:** society는 자체 UI를 만들지 않는다. **구현은 slime UI를 통해 진행**한다(I-1).
> **기준일:** 2026-08-03, Asia/Seoul

| 판 | 변경 |
|---|---|
| v0.1-pre | 최초 작성 — 포지셔닝, 불변 조건, 논리 컴포넌트, 파티 상태 기계, 미결 대장, 확정 체크포인트 |
| v0.2-pre | 개발 기획서 반영 — 메신저 형식 제품 정의(채널이 기본 단위), Messaging Service 추가, terra 피드백 환류 경로 추가 |
| v0.3-pre | [아키텍처 검토](society-architecture-review.md) 반영 — Agent Gateway 추가(C3 요청-응답·비식별), Policy Gate 재구성(society 규칙 + ethos 자문), ER 카디널리티 정정, 환류 Bus 일원화, D-9·D-10 편입 |

## 1. 설계 목표와 불변 조건

기획서 검토에서 확인된 저장소 간 경계를 아키텍처 불변 조건으로 승격한다. 전체 저장소 확정 시점의 재점검에서도 아래 다섯은 변경 대상이 아니라 **점검 기준**이다.

| # | 불변 조건 | 근거·반영 |
|---|---|---|
| I-1 | society는 자체 UI를 만들지 않는다. 모든 사용자 표면은 slime의 UI 계약(`UI Intent Proposal`)으로 노출한다 | slime 기획서의 "에이전트는 UI를 직접 생성·수정하지 않는다"와 정합. society 코어는 headless |
| I-2 | 회원 저장소의 도메인 데이터를 복제·집중 저장하지 않는다. 참조(ID)와 계약 이벤트만 다룬다 | 검토 의견 2-2. 단일 장애점·프라이버시 집중 리스크 회피 |
| I-3 | 회원 저장소의 기존 불변 조건이 society의 공유·조정 요구보다 항상 우선한다 | afo I-1~I-5(자금 미보관, 비식별 자문 등), mentor의 무프로파일링. 에이전트 간 데이터 공유는 opt-in 계약으로만 |
| I-4 | 법적 효력이 있는 행위(자산 이동, 계약 최종 체결)는 society가 실행하지 않는다. 실행지원(문서·상태·증적)까지만 담당한다 | 검토 의견 2-1. afo I-1과 동일 원칙의 연합 수준 적용 |
| I-5 | 토큰·스마트컨트랙트·DAO 거버넌스는 v0.x 범위 밖(비추진)이다. 정산은 전자계약 + 인간 실행으로 시작한다 | 검토 의견 3-2 |

## 2. 포지셔닝: 연합 계층

society는 새로운 애플리케이션이 아니라 **기존 에이전트 저장소들을 하나의 사회로 묶는 연합(federation) 계층**이다. 제품 표면은 **메신저**다(개발 기획서 §1) — 사용자가 만나는 기본 단위는 채널(파티 채널·파티 간 채널·에이전트 대화·길드 네트워크 채널)이고, 파티 생애주기는 채널 안에서 진행된다. 비전 문서의 계층적 혼합형 모델을 채택하되, "상위 조정자"는 명령 계층이 아니라 **디렉터리 + 계약 이벤트 + 정책 게이트**로 구현한다.

```mermaid
flowchart TB
    subgraph Surface["UI 표면 (slime)"]
        SL["slime Fluid UI Runtime\n(토크 셸·대시보드·워크스페이스 렌더링)"]
    end

    subgraph Society["society (연합 계층, headless)"]
        CHAN["Messaging Service\n(채널·메시지, C1~C4)"]
        AGW["Agent Gateway\n(C3 요청-응답 중개·비식별 변환)"]
        DIR["Directory\n(신원·소속·능력 프로파일 참조)"]
        PARTY["Party Service\n(파티 생애주기 상태 기계)"]
        CONTRACT["Contract Registry\n(계약 참조·상태, 체결 확인은 D-9)"]
        REP["Reputation\n(상호평가 수집·집계)"]
        BUS["Federation Bus\n(계약 이벤트 발행·구독)"]
        GATE["Policy Gate\n(society 소유 결정적 규칙)"]
    end

    subgraph Members["회원 저장소 (자율 에이전트)"]
        MENTOR["mentor\n(지식·학습)"]
        AFO["afo\n(자산·재무, 실행지원)"]
        ETHOS["ethos\n(의사결정·가치)"]
        GUILD["a_guild\n(창작·권리)"]
    end

    TERRA["terra\n(생태계 지표 관측)"]
    UNRESOLVED["Health·Legal·Tax\n(미확정)"]

    SL -->|사용자 의도| Society
    Society -->|UI Intent Proposal| SL
    CHAN --- PARTY
    CHAN --> AGW
    DIR --- PARTY --- CONTRACT --- REP
    PARTY --> BUS
    GATE -.->|기준 명료화 자문| ETHOS
    AGW <-->|자문 요청-응답| MENTOR
    AGW <-->|자문 요청-응답| AFO
    AGW <-->|자문 요청-응답| ETHOS
    BUS <-->|계약 이벤트| MENTOR
    BUS <-->|계약 이벤트| AFO
    BUS <-->|계약 이벤트| GUILD
    BUS -->|가명처리된 지표 이벤트| TERRA
    TERRA -->|리포트·경고 이벤트| BUS
    BUS -->|환류 게시| CHAN
    UNRESOLVED -.-> BUS
```

- 회원 저장소와의 통합 경로는 둘로 분리된다 — **이벤트**(Federation Bus: 상태 전이·평가 등의 발행·구독)와 **요청-응답**(Agent Gateway: C3 자문 대화). 회원 저장소는 각자의 API·데이터·불변 조건을 유지한 채 이 두 경로로만 연합에 참여한다.
- Policy Gate의 판정 규칙은 **society가 소유하는 결정적 규칙**이다. ethos는 판정하지 않는다 — 제품 원칙(답을 대신 내리지 않음)에 따라, 규칙이 요구할 때 기준·가정 명료화 질문을 자문으로 제공할 뿐이다([아키텍처 검토](society-architecture-review.md) 2).
- terra는 KPI(파티 완료율 등)의 측정 주체다. terra의 리포트·경고는 Bus 이벤트로 발행되고 Messaging Service가 구독해 피드백 채널에 게시한다 — terra에게 별도 쓰기 통로를 주지 않는다(검토 7).

## 3. 논리 컴포넌트

| 컴포넌트 | 책임 | 소유 데이터 | 하지 않는 것 |
|---|---|---|---|
| **Messaging Service** | 채널(C1 파티·C2 파티 간·C3 에이전트·C4 길드 네트워크)과 메시지, 시스템 메시지, terra 환류 이벤트의 채널 게시 | 채널, 멤버십, 메시지(append-only) | 파일 원본 보관(참조·해시만, I-2), 에이전트 내부 상태 보유 |
| **Agent Gateway** | C3 자문 요청-응답 중개 — **A2A 클라이언트**로서 채널 질의를 ethos·afo·mentor에 대한 A2A Task로 변환하고, 응답을 출처·버전 표기 메시지로 변환. mentor행 요청의 비식별 변환 수행([확정 결정서](society-confirmation.md) §9) | 요청-응답 로그(감사 증적) | 에이전트 응답 내용 변형, 실행성 호출(자문 표면만, I-4) |
| **Directory** | **개인과 에이전트**의 신원 참조와 소속, 능력 프로파일 색인 — *"**참가자는 사용자 아니면 에이전트이다**"*(주관자 확정 2026-08-24). ~~개인회사·가족기업~~은 **파티**이고 ~~길드~~는 **앱·기능의 이름**이다. §6.1 | 참여자 ID, 소속 관계, 프로파일 메타데이터 | 회원 저장소의 상세 데이터 복제(I-2) |
| **Party Service** | 파티 생애주기 상태 기계(§4), 역할·마일스톤 관리 | 파티, 역할, 마일스톤, 상태 이력 | 성과물 원본 보관(a_guild 등 원 저장소 참조) |
| **Contract Registry** | 계약 문서 참조·서명 상태·조건 추적 | 계약 메타데이터, 상태 | 계약 체결 실행(I-4), 자금 이동(I-5) |
| **Reputation** | 파티 종료 시 상호평가 수집, 집계 규칙 적용 | 평가, 집계 점수 | 평가 원문의 무제한 공개(공개 범위는 정책) |
| **Federation Bus** | 계약 이벤트의 발행·구독, 멱등 처리 | 이벤트 로그(감사 증적) | 이벤트 내용 해석·변형 |
| **Policy Gate** | 파티 생성·계약·정산 등 전이 시 society 소유 결정적 규칙 평가 | 규칙(버전 관리), 판정 기록 | 가치 판단 대행 — ethos는 기준 명료화 자문만 제공(검토 2) |

모든 상태 전이는 감사 이벤트와 원자적으로 기록한다(afo I-5와 동일 관례, Outbox 패턴은 a_guild에 기 구현 사례가 있다).

## 4. 파티 생애주기 상태 기계

기획서 §3.3의 6단계를 검토 의견 2-1(정산은 인간 실행)을 반영해 상태 기계로 구체화한다.

```mermaid
stateDiagram-v2
    [*] --> Draft: 파티 제안
    Draft --> Recruiting: 정책 게이트 통과
    Draft --> Cancelled: 철회
    Recruiting --> Contracting: 역할 충원 완료
    Recruiting --> Cancelled: 기한 만료
    Contracting --> Executing: 전 참여자 서명 확인
    Executing --> Delivered: 성과물 제출
    Delivered --> Executing: 검수 반려
    Delivered --> Evaluating: 검수 통과
    Evaluating --> Settling: 상호평가 마감
    Settling --> Completed: 인간이 외부 채널에서 정산 실행 확인
    Cancelled --> [*]
    Completed --> [*]
```

- **검수·승인 주체는 인간**이다. afo는 정산 내역 산출과 증적을 지원할 뿐 이체를 실행하지 않는다(I-4).
- `Contracting → Executing`의 "전 참여자 서명 확인"은 체결 확인 방식(D-9) 결정 전까지 **채널 내 참여자별 명시적 확인 + 감사 증적**으로 읽는다. 외부 전자서명 연동은 확장 결정 사항이다(검토 3).
- `Settling → Completed` 전이는 외부 실행의 **확인 증적**(예: 거래내역 파일)을 조건으로 하며, 증적은 해당 `TRANSITION_EVENT`의 참조 필드(파일 참조·해시)에 담는다 — 원본은 보관하지 않는다(I-2).
- 모든 전이는 Federation Bus에 이벤트로 발행되어 평판 집계(Reputation)와 지표 관측(terra)의 원천이 된다.

## 5. 데이터 모델 스케치

확정 시점 전이므로 엔터티 수준까지만 둔다.

```mermaid
erDiagram
    PARTICIPANT ||--o{ MEMBERSHIP : has
    ORGANIZATION ||--o{ MEMBERSHIP : includes
    PARTY ||--o{ PARTY_ROLE : defines
    PARTICIPANT ||--o{ PARTY_ROLE : fills
    PARTY ||--o{ CONTRACT_REF : governed_by
    PARTY ||--o{ TRANSITION_EVENT : records
    PARTY_ROLE ||--o{ EVALUATION : receives
    EVALUATION }o--|| PARTICIPANT : written_by
    PARTY |o--|| CHANNEL : conducted_in
    CHANNEL ||--o{ CHANNEL_MEMBER : includes
    CHANNEL ||--o{ MESSAGE : contains
    TRANSITION_EVENT |o--|| MESSAGE : mirrored_as
```

- `CONTRACT_REF`는 계약 문서의 참조·해시·상태만 갖는다. 체결 확인 방식은 D-9.
- `TRANSITION_EVENT`는 append-only이며 감사 증적을 겸한다. 각 전이는 해당 채널의 시스템 `MESSAGE`와 상호 참조되며(전이 1건 ↔ 시스템 메시지 1건, 일반 메시지는 전이 참조 없음), 정산 확인 등 증적은 참조 필드(파일 참조·해시)로 담는다.
- `CHANNEL`의 파티 참조는 0..1이다 — C1만 파티와 1:1 대응하고, C2(파티 간)·C3(에이전트)·C4(길드) 채널은 파티에 속하지 않는다(검토 4). `CHANNEL_MEMBER`는 사람(Directory) 또는 에이전트(D-10 레지스트리) 참조다. `MESSAGE`의 파일 필드는 참조·해시만.
- 평가(`EVALUATION`)의 공개 범위·집계식은 미결(§6).

## 6. 미결 결정 대장

**[확정 결정서](society-confirmation.md) §2에서 처리됐다.** 10건 중 8건 확정, 2건 명시적 연기.

| # | 항목 | 결정 |
|---|---|---|
| D-1 | 기술 스택·배포 형태 | **확정** — TypeScript, 자체 서버 compose |
| D-2 | 신원 연합 방식 | **확정** — 독립 발급자 + `(issuer, sub)` → `user_id` 매핑 |
| D-3 | Federation Bus 구현 | **확정** — PostgreSQL Outbox(원자성) + **Outbox 워커의 A2A 발신**(전송) |
| D-4 | slime UI 계약 버전 | **해소** — 계약 확정, 요청서 v0.5 합의 |
| D-5 | ethos Policy Gate 연동 형태 | **확정** — Gate는 ethos를 호출하지 않는다. C3 자문 경로만, **A2A Task로 중개**(질문 흐름 = `input-required`) |
| D-6 | terra 지표 이벤트 스키마 | **확정** — `society.event/1.0` (결정서 §3) |
| D-7 | Health·Legal·Tax 확보 방식 | **기각** — 비추진 목록으로 이동 |
| D-8 | 평판 집계식·공개 범위 | **부분** — 공개 범위 확정, 집계식은 **M3 전으로 연기** |
| D-9 | 계약 체결 확인 방식 | **확정** — 채널 내 확인 + 감사 증적. 외부 전자서명은 비추진 |
| D-10 | 에이전트 신원·버전 레지스트리 | **확정** — Directory는 `ANS 이름 + trustTier`를 보유. endpoint는 chofam ANS `resolve`로 풀고 `id`·`version`은 카드에서 읽는다 |
| D-11 | **에이전트 간 호출 신원** (신규) | **미결 — M2 전.** 경로별로 다르다: **mentor행은 서비스 신원 필수**(무프로파일링), ethos·afo는 사용자 대리 |
| D-12 | **조직 단위 파티 참여** (신규) | **기각 (2026-08-24)** — *"파티는 **개인으로 들어온다.** 가족기업·개인회사는 **파티와 같은 단위**이고, 길드는 **전체**를 의미"*(주관자). **조직은 파티에 참여하지 않으므로 질문이 성립하지 않는다** — `filled_by`는 개인만 담고, 그래서 **평가·평판 귀속 문제가 생기지 않는다.** §6.1 참조 |

### 6.1 층이 셋이다 — 주관자 확정 (2026-08-24)

> *"파티는 **개인으로 들어온다.** 가족기업, 개인회사는 **파티와 같은 단위**이고, 길드는 **전체**를 의미"*

**종전 §5의 Directory 행이 넷을 같은 층에 놓고 있었다** — *"개인·개인회사·길드·가족기업"*.
확정은 그 넷이 **서로 다른 층**이라고 말한다.

```
길드                             ← 전체. 파티를 등록하고 이름을 정한다
 └─ 파티                         ← 개인회사 · 가족기업 · 솔로 파티가 다 이 단위다
     └─ 개인                     ← party_role.filled_by. 파티에 들어오는 유일한 것
```

| | |
|---|---|
| **개인** | Directory의 신원. `party_role.filled_by`에 들어간다 |
| **파티** | **사용자들의 집합.** 개인회사·가족기업이 이 단위다 — 별도 신원도 종류도 아니다 |
| **길드** | **앱·기능의 이름.** society가 담는 자료가 **아니다** |

> **2026-08-24 정정 — 총괄이 길드를 두 번 잘못 놓았다.**
> §5가 길드를 *"신원"*으로 적고 있었고, 총괄은 그것을 근거로 **`participant.kind='guild'`를
> 권고했다.** 주관자가 닫았다: ***"참가자는 사용자 아니면 에이전트이다. 길드는 앱 및 기능
> 이름이지 참가자가 아니다."***
>
> **그래서 `participant.kind`는 `person|agent` 그대로이고, `party`에 길드 참조가 없다.**
> *"Guild에서 파티명을 정함"*의 Guild는 **이름을 정하는 화면**이지 정하는 **주체**가 아니었다 —
> 주체는 **그 파티의 사용자**다.

#### 이 확정이 `D-12`를 닫는다

`D-12`는 *"조직이 파티에 참여하면 `filled_by`가 개인/조직 양쪽을 받아야 하고
평가·평판 귀속을 정해야 한다"*였다. **확정이 그 전제를 부정한다** — 조직은 참여하지 않는다.

**`filled_by`는 개인만 담는다.** 그것을 믿는 **25군데**(`party` 9 · `registry` 9 ·
`ledger` 3 · `gateway` 2 · `messaging` 2)가 **그대로 옳다.**
특히 `registry.ts`의 평가는 `filled_by`끼리 일어나므로, **조직이 개인을 평가하는 경우가
생기지 않는다** — 그것이 `D-12`를 미결로 붙잡던 어려움이었다.

#### 파티에 종류를 두지 않는다 — 주관자 확정 (2026-08-24)

> *"파티 종류는 불필요"*

개인회사·가족기업이 파티와 같은 단위인 것은 맞지만, **society는 그 둘을 구분하지 않는다.**
`party.kind` 같은 컬럼을 만들지 않는다.

**구분을 두면 그 형태에 따라 society가 무언가를 달리해야 한다는 뜻이 되는데, 달리할 것이 없다.**
개인회사·가족기업은 **법적·회계적 형태**이고 society가 소유하는 것은 **파티 생애주기**다.
형태를 아는 것은 그 사실이 필요한 쪽의 일이다 — `V-4`의 계열
(*"변환은 사실을 소유한 쪽이 낸다"*).

#### 그리고 이름은 `role_key='solo'`를 보지 않는다 — 주관자 확정 (2026-08-24)

> *"**솔로는 1명 파티이고 구분 불필요**"*

**메뉴 이름은 인원으로 판정한다** — 채워진 역할이 하나뿐이면 그 사람의 닉네임이다.
`role_key='solo'`로 판정하면 *"솔로 파티"*가 특별한 종류가 되는데, **특별할 것이 없다.**

**같은 규칙 하나가 둘 다 답한다** — 등록과 함께 선 1인 파티도, **다인 파티에 아직 한 사람만
찬 경우도.** 후자가 이름 없이 남던 것이 `role_key` 판정의 구멍이었고, **시험이 그것을 고정한다.**

> ⚠️ **`role_key='solo'`가 코드에서 사라진 것은 아니다.** `ledger`·`gateway`가
> *"이 사람의 기본 파티"*를 찾는 열쇠로 아직 쓴다 — **그것은 이름이 아니라 원장의 문제**이고
> 이 확정이 겨냥한 자리가 아니다. **손대지 않았다.**

#### 열린 것 — **없다**

**길드를 담지 않으므로 담는 방식도 없다.** 확정 다섯이 전부 닫혔고 코드에 섰다
(`party.title` · `PUT /parties/:partyId/title` · 인원 판정 · `filled_by` 불변 · `kind` 불변).

---

## 7. 아키텍처 확정 체크포인트

전체 저장소 확정 시점에 아래를 점검한 뒤 본 문서를 v1.0으로 승격한다.

- [ ] 회원 저장소별 공개 API 표면 목록화 (ethos·afo·mentor·a_guild·slime·terra)
- [ ] 계약 이벤트 스키마 합의 및 버전 표기 (Federation Bus)
- [ ] slime UI Intent 계약과 society 컴포넌트의 의미 역할(semanticRole) 매핑
- [ ] 신원 연합 방식 결정(D-2)과 저장소별 인증 연동 확인
- [ ] I-3 검증: 공유·조정 시나리오별로 회원 저장소 불변 조건 침해 여부 점검 (특히 afo 비식별 경계, mentor 무프로파일링)
- [ ] 파티 상태 기계와 a_guild(성과물)·afo(정산 증적) 연동 지점의 계약 확인
- [ ] 미결 대장(§6) 전 항목 결정 또는 명시적 연기
- [ ] 기획서 개정: 검토 의견의 필수 항목(2-1, 2-2, 2-4) 반영 확인
