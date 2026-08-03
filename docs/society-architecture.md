# Society 아키텍처 예비 설계 v0.2-pre

> **문서 지위:** [`society-develop-proposal.md`](society-develop-proposal.md)(개발 기획서)의 하위 설계 문서. `docs/chofam-society-proposal.md`(비전 문서)와 [기획서 검토 의견](society-proposal-review.md)의 지적을 설계 전제로 반영한다.
> **확정 조건:** 본 설계는 **예비 설계**다. society는 기존 저장소들(ethos·afo·mentor·a_guild·slime·terra)을 묶는 연합 계층이므로, **전체 저장소가 확정되는 시점에 본 문서를 재점검하여 확정판(v1.0)으로 승격**한다(§7 체크포인트). 그 전에는 통합 계약을 구현에 고정하지 않는다.
> **구현 방식:** society는 자체 UI를 만들지 않는다. **구현은 slime UI를 통해 진행**한다(I-1).
> **기준일:** 2026-08-03, Asia/Seoul

| 판 | 변경 |
|---|---|
| v0.1-pre | 최초 작성 — 포지셔닝, 불변 조건, 논리 컴포넌트, 파티 상태 기계, 미결 대장, 확정 체크포인트 |
| v0.2-pre | 개발 기획서 반영 — 메신저 형식 제품 정의(채널이 기본 단위), Messaging Service 추가, terra 피드백 환류 경로 추가 |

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
        DIR["Directory\n(신원·소속·능력 프로파일 참조)"]
        PARTY["Party Service\n(파티 생애주기 상태 기계)"]
        CONTRACT["Contract Registry\n(전자계약 참조·상태, 실행은 외부)"]
        REP["Reputation\n(상호평가 수집·집계)"]
        BUS["Federation Bus\n(계약 이벤트 발행·구독)"]
        GATE["Policy Gate\n(가치·규범 판정 위임)"]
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
    DIR --- PARTY --- CONTRACT --- REP
    PARTY --> BUS
    GATE -->|판정 요청| ETHOS
    BUS <-->|계약 이벤트| MENTOR
    BUS <-->|계약 이벤트| AFO
    BUS <-->|계약 이벤트| GUILD
    BUS -->|익명화된 지표 이벤트| TERRA
    TERRA -->|리포트·경고 환류| CHAN
    UNRESOLVED -.-> BUS
```

- 회원 저장소는 각자의 API·데이터·불변 조건을 유지한 채 **계약 이벤트로만** 연합에 참여한다(mentor의 모듈 경계 규칙을 저장소 간 수준으로 확장한 형태).
- ethos는 기획서의 "Ethos 에이전트(가치·규범)" 역할로 Policy Gate의 판정 백엔드가 된다. 단, ethos 제품 원칙(답을 대신 내리지 않음)에 따라 게이트는 차단/허용의 근거 질문을 제공하는 형태가 자연스럽다 — 확정 시점 재점검 대상.
- terra는 기획서 §7 KPI(파티 완료율 등)의 측정 주체 후보다. terra 아키텍처 문서의 내부 관측(S2) 범위와 연결된다.

## 3. 논리 컴포넌트

| 컴포넌트 | 책임 | 소유 데이터 | 하지 않는 것 |
|---|---|---|---|
| **Messaging Service** | 채널(C1 파티·C2 파티 간·C3 에이전트·C4 길드 네트워크)과 메시지, 시스템 메시지 | 채널, 멤버십, 메시지(append-only) | 파일 원본 보관(참조·해시만, I-2), 에이전트 내부 상태 보유 |
| **Directory** | 개인·개인회사·길드·가족기업의 신원 참조와 소속, 능력 프로파일 색인 | 참여자 ID, 소속 관계, 프로파일 메타데이터 | 회원 저장소의 상세 데이터 복제(I-2) |
| **Party Service** | 파티 생애주기 상태 기계(§4), 역할·마일스톤 관리 | 파티, 역할, 마일스톤, 상태 이력 | 성과물 원본 보관(a_guild 등 원 저장소 참조) |
| **Contract Registry** | 계약 문서 참조·서명 상태·조건 추적 | 계약 메타데이터, 상태 | 계약 체결 실행(I-4), 자금 이동(I-5) |
| **Reputation** | 파티 종료 시 상호평가 수집, 집계 규칙 적용 | 평가, 집계 점수 | 평가 원문의 무제한 공개(공개 범위는 정책) |
| **Federation Bus** | 계약 이벤트의 발행·구독, 멱등 처리 | 이벤트 로그(감사 증적) | 이벤트 내용 해석·변형 |
| **Policy Gate** | 파티 생성·계약·정산 등 전이 시 정책 판정 위임 | 판정 기록 | 정책 자체 소유(ethos 위임) |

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
- `Settling → Completed` 전이는 외부 실행의 **확인 증적**(예: 거래내역 파일)을 조건으로 한다.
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
    PARTY ||--|| CHANNEL : conducted_in
    CHANNEL ||--o{ CHANNEL_MEMBER : includes
    CHANNEL ||--o{ MESSAGE : contains
    TRANSITION_EVENT ||--|| MESSAGE : mirrored_as
```

- `CONTRACT_REF`는 계약 문서의 참조·해시·상태만 갖는다(원본은 외부 전자서명 서비스 또는 원 저장소).
- `TRANSITION_EVENT`는 append-only이며 감사 증적을 겸한다. 각 전이는 해당 채널의 시스템 `MESSAGE`와 상호 참조된다.
- `CHANNEL`은 C1(파티와 1:1)·C2·C3·C4 유형을 가지며, `CHANNEL_MEMBER`는 사람 또는 에이전트 참조다. `MESSAGE`의 파일 필드는 참조·해시만.
- 평가(`EVALUATION`)의 공개 범위·집계식은 미결(§6).

## 6. 미결 결정 대장

모두 **전체 저장소 확정 시점**에 결정한다. 그 전 임의 확정을 금지한다.

| # | 항목 | 현재 상태 | 결정에 필요한 입력 |
|---|---|---|---|
| D-1 | 기술 스택·배포 형태 | 미확정 | 회원 저장소들의 스택 분포(NestJS·node:http·Fastify·CLI 혼재)와 운영 주체 |
| D-2 | 신원 연합 방식 | 미확정 (a_guild는 OIDC 기 사용) | 각 저장소 인증 표면, slime 세션 모델 |
| D-3 | Federation Bus 구현 | 미확정 (Outbox 관례만 합의) | 이벤트 볼륨, 저장소별 소비 능력 |
| D-4 | slime UI 계약 버전 | 미확정 | slime `slime.ui-intent/1.0` 계약의 확정 여부 |
| D-5 | ethos Policy Gate 연동 형태 | 미확정 | ethos v1 API의 판정/질문 표면 |
| D-6 | terra 지표 이벤트 스키마 | 미확정 | terra 아키텍처 S2 범위 확정 |
| D-7 | Health·Legal·Tax 확보 방식 | 미확정 | 자체 구현 vs 외부 연동 방침 |
| D-8 | 평판 집계식·공개 범위 | 미확정 | 커뮤니티 정책, 개인정보 검토 |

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
