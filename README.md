# society

CHOFAM Society — 파티의 전 생애주기가 진행되는, 사람과 에이전트(afo·mentor·ethos)가 함께 있는 **메신저 형식의 연합 커뮤니케이션 계층**. 자체 UI를 만들지 않으며 구현은 slime UI를 통해 진행한다. 인적 네트워크 채널은 a_guild, 피드백·모니터링은 terra가 담당한다.

## 실행

TypeScript · Node 22+ · PostgreSQL 16. 패키지 매니저는 pnpm이다.

```bash
pnpm install
cp .env.example .env        # DATABASE_URL을 환경에 맞게 조정
pnpm build && pnpm test     # 테스트는 실제 PostgreSQL에 연결한다
pnpm dev
```

자체 서버는 compose로 띄운다.

```bash
POSTGRES_PASSWORD=... docker compose up -d
```

`api`는 포트를 열지 않는다 — 단일 호스트 내부 통신이며 외부 노출은 slime Hub 배치와 함께 결정된다([업무지시서](docs/work-order.md) S-1).

## 문서

| 문서 | 내용 |
|---|---|
| [**업무지시서**](docs/work-order.md) | **실행 단위 · 착수 조건 · 완료 기준 · 차단 관계** |
| [**확정 결정서**](docs/society-confirmation.md) | **v1.0 확정 근거** — 체크포인트 점검, 미결 대장 10건 처리, Federation Bus 이벤트 계약 `society.event/1.0` |
| [개발 기획서 v1.0](docs/society-develop-proposal.md) | 메신저 제품 정의, 채널 모델(C1~C4), 저장소 역할 분담, MVP 로드맵 |
| [아키텍처 설계 v1.0](docs/society-architecture.md) | 불변 조건, 연합 계층 구성, 파티 상태 기계 |
| [비전 문서](docs/chofam-society-proposal.md) | CHOFAM Society 비전·아키텍처 개념·로드맵 |
| [사회 모델 제안서](docs/society-v1-proposal.md) | 개념 탐색 기록 — 공개/비공개 정책만 승계됨 |
| [기획서 검토 의견](docs/society-proposal-review.md) | 문서 결함, 실행 저장소와의 정합성, 범위·가정 검토 |
| [아키텍처 검토 의견](docs/society-architecture-review.md) | Agent Gateway 부재, Policy Gate 모순 등 지적과 반영 상태 |
