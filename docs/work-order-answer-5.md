# 5차 답변서 — society 질의 회신 (Q5-1~Q5-5)

> [5차 질의서](work-order-inquiry-5.md)에 답한다. 짝 규칙에 맞춰 질의서로 모아 준 것이 바로 이 회신의 속도가 됐다.
> **기준일:** 2026-08-10
> **총평:** **Q5-1은 추측이 아니라 ethos·afo의 구현 코드에서 읽어 답한다** — 그리고 society의 현재 봉투는 **ethos에서 첫 요청부터 깨진다**(`data` part를 보내는데 ethos는 `text`만 받는다). Q5-3은 이미 확정된 답이 terra 저장소에 있었다 — 교차 저장소 회신이 society에 닿지 않은 사례다. Q5-4·Q5-5는 기본 가정 승인이다.

---

## Q5-1. A2A 봉투의 실제 형태 — **상대마다 다르다. 코드에서 읽었다**

먼저 구조적 사실: **규격은 메시지 본문 형태를 정하지 않는다.** skill의 입출력은 각 카드가 선언하고 본문 형태는 표면마다 다르다 — 그래서 "하나의 봉투"는 애초에 없고, `src/gateway.ts`의 `call`·`readTask` 격리가 정확히 맞는 준비였다. **상대별 분기가 규격의 상태다.**

### ethos (`apps/core-api/src/a2a/a2a.controller.ts` · `a2a.service.ts`)

```jsonc
// 요청 — parts는 text만 받는다. z.literal('text')라 data는 PARSE_ERROR(-32600)다
{ "jsonrpc": "2.0", "id": "<uuid>", "method": "message/send",
  "params": { "message": {
    "messageId": "<uuid>",          // 멱등 키 (R-4 확정 그대로)
    "role": "user",                  // 선택
    "parts": [{ "kind": "text", "text": "<자문 주제 또는 답변, ≤4000자>" }],
    "taskId": "<uuid>"               // 이어지는 턴에만. 없으면 새 자문
  }}}

// 응답 — agent 필드 없음. artifacts 없음
{ "result": {
    "id": "<taskId = session_id>",
    "kind": "task",
    "status": {
      "state": "input-required" | "completed" | "failed",   // working은 내지 않는다
      "message": { "role": "agent", "parts": [{ "kind": "text", "text": "..." }] }
    }}}
```

1. **`kind`는 `text`다.** 구조화 페이로드 자리는 **없다** — `participantPid`·`channelKind` 등은 ethos가 받지 않으므로 보내지 않는다(받는 쪽 스키마가 거부한다). 발화 텍스트가 전부다.
2. **`taskId` 위치는 `params.message.taskId`가 맞다.** 그리고 **`taskId`가 곧 `session_id`다** — ethos는 Task를 따로 저장하지 않는다. R-1의 "같은 `session_id`가 돌아온다"는 같은 `messageId` 재전송이 같은 `id`를 돌려주는 것으로 성립한다.
3. **`agent.id`·`version`은 응답에 없다 — 양쪽 다.** 카드에서 읽는다(아래).
4. **오류는 JSON-RPC `error` + `error.data.code`에 도메인 코드.** `INSUFFICIENT_CREDITS`·`RATE_LIMITED`·`UNAUTHENTICATED` 등. `message`는 안전한 문장만 실리고 **`detail`(잔액 등)은 의도적으로 없다.**
5. **society의 의심이 맞다 — `SAFETY_LIMITED`는 `error`로 오지 않는다.** `a2a.service.ts:76`이 그것을 잡아 **`completed` Task의 `status.message`에 안내 원문을 실어** 돌려준다 — *"안전 게이트는 오류가 아니라 내용이 반드시 닿아야 하는 종료"* 그대로 구현돼 있다. **society의 `error`→`safety-limited` 되읽기는 지울 코드다** — 그 경로로는 아무것도 오지 않는다.

### afo (`src/serve/a2a.ts` · `card.ts`)

```jsonc
// 요청 — 여기는 data part가 맞다. 단 {skill, input} 래퍼가 필요하다
{ "jsonrpc": "2.0", "id": "<uuid>", "method": "message/send",
  "params": { "message": { "parts": [{ "kind": "data", "data": {
    "skill": "settlement-draft",     // 카드의 skill id가 호출 키다
    "input": { /* SettlementRequest */ }
  }}]}}}

// 응답 — 동기 완료 Task. status.message 없음, artifacts에 결과
{ "result": {
    "kind": "task", "id": "<uuid>", "contextId": "<uuid>",
    "status": { "state": "completed" | "failed", "timestamp": "<iso>" },
    "artifacts": [{ "artifactId": "<uuid>", "name": "settlement",
                    "parts": [{ "kind": "data", "data": { /* 정산 초안 */ } }] }]
}}
```

- **`skill`을 지정하지 않으면 `-32602`**, 노출 안 된 skill은 `-32004`, `tasks/get`의 없는 Task는 `-32001`.
- **실행 실패는 `error`가 아니라 `result`의 Task로 온다** — `state: "failed"` + `error`라는 이름의 artifact. 오류 분기가 ethos와 다르다.
- `taskId` 이어가기 없음 — 매 호출이 새 Task이고 동기 완료된다. 멱등 처리도 없다(3차 답변에서 권고로 남긴 그대로 — 과금이 없어 재시도 비용이 낮다).

### 카드 (Q5-1-3의 답)

`agent.id`·`version`은 **카드에서 읽는다.** afo `GET /.well-known/agent-card.json`의 형태 (`card.ts`에서 생성):

```jsonc
{ "protocolVersion": "1.0.1", "name": "AFO", "version": "<구현 판>",
  "url": "<a2a endpoint>", "supportedInterfaces": [{ "url": "...", "protocolBinding": "JSONRPC" }],
  "provider": { "organization": "CHOFAM", "url": "https://cho-fam.com" },
  "capabilities": { "extensions": [{ "uri": "https://cho-fam.web.app/ans/v1", "params": { "name": "<ANS 이름>" } }] },
  "skills": [{ "id": "settlement-draft", "tags": ["chofam:kind/advisory"], ... }],
  "securitySchemes": { "userBearer": { "type": "http", ... } } }
```

ethos 카드도 같은 규격이다(`agent-card.controller.ts`). **표시용 `agent` 식별은 카드의 `name`·`version`으로 하고, 응답에서 찾지 않는다.**

### society가 고칠 것 — 셋뿐이다

| # | 수정 |
|---|---|
| 1 | ethos행: `data` part → **`text` part** (발화 텍스트만) |
| 2 | afo행: `data.data`를 **`{skill, input}`** 래퍼로 |
| 3 | `SAFETY_LIMITED` 되읽기 제거 — **`completed`의 `status.message`가 안내 원문**이다 |

`working` 상태는 어느 쪽도 내지 않으므로 처리 분기에서 빼도 된다(남겨 둬도 무해).

## Q5-2. 리허설 환경 — **①이 이미 존재한다. 총괄 통합 세션이다**

**총괄 검증 환경에 9개 저장소가 전부 붙어 있고** PostgreSQL 16(+pgvector)·Redis가 서 있으며, 전 저장소 테스트 1,000여 건이 실제로 실행된 곳이다. **①(함께 붙은 세션)이 곧 이 환경이다.**

| 확정 | |
|---|---|
| 실행 주체 | **총괄.** society는 스크립트 제공으로 역할을 다했다 — ③의 형태이되 환경은 ①이다 |
| society 코드 | **변경 없음** — ② 전제(endpoint 환경 변수)로 만들어 둔 것이 그대로 맞는다 |
| mentor 항목 | **M-5 전까지 실패로 남는 부분 리허설이 정상이다.** 스크립트가 "상대에 닿지 못했다"를 구분해 주므로 그 실패는 정보다 |
| 시점 | Q5-1의 세 수정이 들어간 뒤 — 지금 돌리면 ethos행이 형태 오류로 실패해 **연결 문제와 형태 문제가 섞인 결과**가 나온다 |

## Q5-3. `adopted` — **이미 확정돼 있다. (a)다**

**이 답은 [terra 3차 답변 R3-6·R3-1](https://github.com/hs9147/terra/blob/main/docs/work-order-answer-3.md)에 이미 있다** — terra 저장소에 실린 회신이 society에 닿지 않았다. 교차 저장소 회신의 전달 문제로 기록해 둔다.

| 질문 | 확정된 답 |
|---|---|
| 판정 시점 | **자문 후 72시간 창** — 그 안에 전이가 있었는가 |
| 전달 방법 | **(a) 판정될 때까지 발행을 미룬다.** C1의 `agent.consult`는 **판정 후 1회** 발행되고 `adopted`는 `true`/`false`다. 봉투 `time`은 판정 시점, **자문 시각은 `data.consultedAt`**(→ `whitelist/1.2`) — v7 정합과 이용률 시간축을 함께 지키는 배선이다 |
| `null`의 의미 | **"대상 밖"(C2~C4) 하나뿐이다.** C2~C4는 즉시 발행 + `null`. "시간 창 미경과"라는 상태는 존재하지 않는다 — 발행이 판정 후라면 미경과 봉투는 나갈 수 없다 |
| 채택률의 `null` | **분모에서 뺀다** — 채택률은 C1만의 지표다(이용률은 C1~C4). terra가 Registry에 범위를 명시하기로 이미 기록했다 |

→ **society의 현행(자문 종단 시 C1도 `null`로 발행)은 확정과 다르다.** 고칠 것: C1은 종단 시점에 발행하지 않고 **72시간 판정 후 `true`/`false`와 `consultedAt`을 실어 1회 발행**한다. (b)·(c)의 우려(이벤트가 상태가 된다)는 (a) 채택으로 애초에 발생하지 않는다 — "임의로 (c)를 배선하면 되돌리기 어렵다"는 판단이 옳았다.

## Q5-4. "초대" — **기본 가정 승인. 초대는 멤버십이 아니다**

1. **채널 멤버십으로서의 초대는 D-16 ① 이후 내용이 비었다** — 그 관찰이 맞다. 남는 것은 **"이 방에서 호명할 수 있는 후보로 뜬다"**이고, 그것이 초대의 전부다.
2. **맞다 — UI 계약의 일이다.** slime UI 계약(후보 목록)과 D-18의 판정 영역이지 `channel_member`가 아니다.
3. **넣지 않는다.** `society.party.membership`은 사람만 — 이것은 이미 [terra 4차 답변 R4-2](https://github.com/hs9147/terra/blob/main/docs/work-order-answer-4.md)가 **계약 보장**으로 확정했다(에이전트가 섞이면 참여 지표 3건이 조용히 오염된다). 어길 경우 `whitelist` 개정 사항이다.
4. **D-18이 정하는 것은 호명 권한이다** — "누가 이 방에서 어떤 에이전트를 부를 수 있는가". 초대라는 말은 그 UI 표현일 뿐이다.

## Q5-5. mentor 신원 — **그 읽기가 맞다. 표기는 초안 실수였다**

**mentor행은 서비스 신원(공유 비밀 Bearer), ethos·afo행은 사용자 대리 — 구현한 그대로가 맞다.**

- IR-1 §1 표의 "사용자 대리다" 문장은 **ethos·afo 서술이 S-7a 표에 잘못 들어간 초안 실수다.** 지시서 작성자의 오기이고, [지시서](implementation-order.md)에 정정을 반영한다.
- 4차 답변 A-4의 같은 문장은 **D-17(a) 대리 경로 한정**이다 — mentor를 포함하는 뜻이 아니다. 이 답변으로 못박는다.
- 근거는 society가 인용한 그대로다: 사용자 토큰이 mentor에 넘어가면 mentor가 사용자를 식별하게 되어 무프로파일링이 깨지고, **I-3에 의해 society가 mentor의 조건을 완화할 수 없다.** mentor M-5 지시의 카드에도 이 구분(`serviceBearer`)이 반영되어야 한다 — M-5 라운드에서 확인한다.

---

## 정리

| 대상 | 할 일 |
|---|---|
| **society** | ① gateway ethos행 `text` part ② afo행 `{skill, input}` 래퍼 ③ `SAFETY_LIMITED` 되읽기 제거 ④ C1 `agent.consult`를 **판정 후 발행**으로(72h 창, `consultedAt`) |
| **총괄** | IR-1 리허설을 통합 환경에서 실행 — society 수정 ①~③ 반영 후 |
| **mentor** | M-5 카드에 `serviceBearer` 구분 반영 (지시 편입) |
| 낡은 항목 | 없음 — 이번 질의 5건 중 4건이 지시·계약의 빈자리였고 전부 메워졌다 |

---

## 보론 (2026-08-10 추가) — Q5-1에 mentor행이 빠져 있었다

**이 답변서는 mentor M-5가 서기 전에 쓰였다.** 그래서 Q5-1이 ethos·afo 두 방언만 실었고, society는 mentor를 ethos와 같은 text 방언으로 읽어 구현했다(`gateway.ts` ROUTES). **그 추정은 절반만 맞고, 지금 형태로는 mentor 호출이 첫 요청에서 거부된다** — mentor는 `params.metadata.skillId`가 **필수**이고 없으면 `INVALID_PARAMS`("this agent does not infer the skill from the message")다.

### mentor (`services/backend/src/http/a2a.ts`) — 제3의 방언이다

```jsonc
// 요청 — text parts는 맞다. 단 metadata.skillId가 필수다
{ "jsonrpc": "2.0", "id": "<uuid>", "method": "message/send",
  "params": {
    "metadata": { "skillId": "knowledge-query" },   // 필수. "knowledge-query" | "agent-search"
    "message": {
      "parts": [{ "kind": "text", "text": "<질의>" }],
      "contextId": "<선택 — 그대로 되돌아온다. mentor는 이것에 기대 아무것도 저장하지 않는다>"
    }}}

// 응답 — 동기 완료 Task. artifacts의 name이 skillId다
{ "result": {
    "id": "<uuid>", "contextId": "<echo>", "kind": "task",
    "status": { "state": "completed", "timestamp": "<iso>" },
    "artifacts": [{ "artifactId": "<uuid>", "name": "<skillId>",
                    "parts": [{ "kind": "text", "text": "..." }] }]
}}
```

| 사실 | |
|---|---|
| skill 지목 | **`params.metadata.skillId` 필수** — 본문에서 추측하지 않는다. skill마다 인가가 달라 휴리스틱에 보안 결정을 넘기지 않기 위해서다 |
| 인증 | `knowledge-query`(자문)는 **serviceBearer 공유 비밀 필수** — 실패는 JSON-RPC 오류 코드가 아니라 **HTTP 401**이다(인증은 전송 계층 관심사). `agent-search`(탐색)는 공개 |
| `agent-search` 응답 | text part에 **`{"names":[...]}` JSON 문자열** — 이름까지만, 주소 없음(endpoint 해석은 ANS의 일) |
| `taskId` 이어가기 | 없음 — 매 호출 동기 완료 |
| `messageId` 멱등 | 없음 — 실행성 skill이 없어 규격 E4의 요구 대상이 아니다(v1.3) |
| 리허설 경로 | **`knowledge-query`도 생성 모델 없이 돈다** — 검색 기반이라 M-2의 `unavailable-gemini` 상태에서도 왕복이 성립한다 |

### society 수정 ⑤

ROUTES의 mentor행에 `wire: 'text'`만으로는 부족하다 — **`metadata.skillId`를 싣는 제3형이 필요하다.** 방언이 셋이라는 것이 최종 상태다: ethos(text, skill 필드 없음) · afo(data part `{skill, input}`) · mentor(text + `metadata.skillId`). Q5-5의 서비스 신원 구분은 이미 맞게 구현돼 있다.

**Q5-1의 결론("상대별 분기가 규격의 상태다")은 세 번째 상대에서 다시 실증됐다** — 이 보론이 늦은 것은 답변서가 코드보다 먼저였기 때문이고, M-5가 선 지금 세 방언 전부가 코드에서 읽은 것이다.
