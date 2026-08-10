# 진행 가능 목록 — society

> 단독 구현 세션에서 **지금 착수해 검증까지 끝낼 수 있는 것**과 **막혀 있는 것**을 가른다.
> **기준일:** 2026-08-10
> **근거:** 실측. [총괄 목록](https://github.com/hs9147/chofam/blob/main/docs/feasible-scope.md) · [업무지시서](work-order.md)

---

## 0. 검증 기반

**테스트 44 / 44 통과.** PostgreSQL 16을 세우고 실제로 돌린 결과다.

**직전까지 이 저장소는 테스트를 한 건도 돌릴 수 없었다.** `src/config.ts`가 모듈 로드 시점에 `DATABASE_URL`을 요구해 7개 파일 전부 import에서 죽었기 때문이다. DB를 세우자 전부 통과했다.

실행에 필요한 것 둘:

```
DATABASE_URL     PostgreSQL 접속 문자열
PEPPER           가명 pepper (결정서 §3.3)
AGENT_ENDPOINTS  고정 목록 JSON — 없으면 directory 테스트 1건이 실패한다
```

`AGENT_ENDPOINTS` 누락은 **코드 결함이 아니다.** `test/directory.test.ts`가 `afo/mentor/ethos.chofam.ans` 3종을 기대하므로 같은 값을 환경에 넣어야 한다.

---

## 1. 진행 가능

| # | 작업 | 완료 기준 | 검증 방법 |
|---|---|---|---|
| **S-7a** | Agent Gateway — mentor · ethos | **Task 왕복 성공**(`R1`) | 상대 둘을 로컬 기동해 `message/send` 왕복 |
| **S-7b** | Agent Gateway — afo | 같음 | afo는 `src/serve/a2a.ts`가 이미 서 있다 |

**셋 다 검증 환경 안에서 기동할 수 있다.** afo는 상주 서버가 구현돼 있고, mentor·ethos는 카드·엔드포인트를 이 묶음에서 함께 만든다.

**선행 조건은 이미 갖춰졌다** — S-6 Directory와 S-8 Policy Gate가 완료돼 있고(`a416d46`), Agent Card 규격은 2026-08-06에 확정됐다.

### 함께 반영할 것

| 항목 | 출처 |
|---|---|
| **S-7a 완료 기준 교체** — "크레딧 이중 차감 없음" → **"재시도 시 같은 `session_id`가 돌아온다"** | [ethos 2차 답변 R-1](https://github.com/hs9147/ethos/blob/main/docs/work-order-answer-2.md) |

**기존 기준은 지금 상태에서 그대로 통과한다** — 이중 차감이 실제로 일어나지 않기 때문이다. 위험이 반대편에 있었고 기준이 반대편을 가리켰다.

---

## 2. 진행 불가

| # | 작업 | 막는 것 | 주체 |
|---|---|---|---|
| **S-5** | M1 배포 | **`INFRA-3` → B-1(WAL 오프사이트 대상) 미결.** 검증 환경에 **Docker 데몬이 없어** compose 검증조차 불가 | 주관자 |
| **S-9** | C4 모집 흐름 · C2 파티 간 채널 | **Directory ↔ a_guild 프로필 경계** 미확정 | a_guild · society |
| **S-10** | Contract Registry · Reputation | **D-8 집계식** 미확정 | 주관자 |
| **S-11** | F5b 환류 수신 · A2A 인바운드 | **terra T-M3 선행** — terra는 T-4까지 와 있다 | terra |

**S-5가 2단 연쇄다.** B-1이 없으면 `INFRA-3`을 통과할 수 없고, `INFRA-3` 없이는 M1을 배포할 수 없다. **이것이 이 저장소의 유일한 절대 차단이다.**

---

## 3. 기록해 둘 것 — 테스트가 인프라 없이는 안 돈다

`config.ts`가 import 시점에 환경 변수를 요구하는 구조라, **DB가 없으면 순수 로직도 검증할 수 없다.** `pseudonym`·`uuidv7`·상태 기계 전이표는 DB와 무관한데도 함께 죽는다.

**terra는 같은 조건에서 다르게 동작한다** — `DATABASE_URL`이 없으면 DB 테스트만 `describe.skip`으로 건너뛰고 순수 테스트 59건이 돈다.

**병목 저장소인 society의 피드백 루프가 가장 느리다는 뜻이다.** 지시서에 없는 항목이라 이번 라운드에서 손대지 않았고, **판단은 society가 한다.**
