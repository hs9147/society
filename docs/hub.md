# Hub — 디바이스가 붙는 자리 (`ADR-1` 안 A)

> **총괄 지시:** [`work-orders.md` §56](https://github.com/hs9147/chofam/blob/main/docs/work-orders.md)
> **구현:** `src/hub.ts` · `src/planner.ts` · **시험:** `test/hub.test.ts` · `test/planner.test.ts`
> **기준일:** 2026-08-24 — 실측 **175건 · 실패 0**

---

## 0. 무엇이 생겼나

종전까지 이 자리에 선 것은 slime `hub-dev`였고 **그것은 대역이다.**
데모 채널 다섯을 상수로 들고 있었고 **인증도 영속화도 다중 사용자도 없었다.**
그 셋이 여기서 생긴다.

| `hub-dev` | 여기 |
|---|---|
| 누구나 붙는다 | **토큰 없이는 업그레이드가 안 된다** |
| 상수 채널 다섯 | **그 사람이 속한 채널** (`listMyChannels`) |
| 끊으면 사라진다 | **`message`가 append-only이므로 그대로 있다** |
| 한 사람 전제 | **연결마다 신원이 따로다** |

---

## 1. 인증 — **업그레이드 전에 끝난다**

소켓을 열어 두고 첫 봉투로 토큰을 받는 쪽으로 풀지 않았다. 그러면
**인증되지 않은 연결이 열려 있는 창**이 생긴다 — afo가 검증 키를 두고 같은 판단을 했다:
*"그 상태로 서 있는 서버가 없는 서버보다 위험하다."*

토큰이 오는 자리는 둘이다.

| | 언제 |
|---|---|
| `Authorization: Bearer <token>` | 서버 간 호출·시험 |
| **`Sec-WebSocket-Protocol: bearer, <token>`** | **브라우저.** WebSocket에 헤더를 붙일 수 없어 이것이 유일한 표준 통로다 |

**질의 문자열은 받지 않는다** — 토큰이 접근 로그와 리퍼러에 그대로 남는다.

> ⚠️ **서브프로토콜 값은 HTTP 토큰 문자만 담는다.** 아무 문자열이나 넣으면
> `WebSocket` 생성자가 먼저 던져 **서버에 닿지도 않는다.**
> **JWT는 base64url과 점뿐이라 이 조건을 만족한다** — 시험이 이것을 실측으로 확인했다.

**서버는 `bearer`만 고른다**(`handleProtocols`). `ws`는 이 콜백이 없으면 **클라이언트가
보낸 첫째를 그대로 골라 응답 헤더에 실어 돌려주는데**, 순서가 뒤집히는 순간
**토큰이 `Sec-WebSocket-Protocol` 응답 헤더로 되돌아온다** — 질의 문자열을 거부한 것과 같은 이유다.

#### 브라우저 실측 (2026-08-24)

**Node 클라이언트는 서브프로토콜에 관대하고 브라우저는 아니다.** Chromium으로 직접 확인했다.

| | 결과 |
|---|---|
| 토큰 있음 | ✅ **열리고 `slime.channel.list`가 도착한다.** 선택된 것은 `bearer` — **토큰이 응답에 실리지 않는다** |
| 토큰 없음 | ✅ **열리지 않는다** — `1006`(브라우저가 `401`을 이렇게 본다) |
| **틀린 토큰** | ⚠️ **열렸다가 `1008`로 닫힌다** |

**셋째가 클라이언트 설계를 정한다.** 인증 거부는 **핸드셰이크 뒤에** 오므로
*"열렸으니 성공"*으로 읽으면 안 되고, **`onclose` 코드로 판정해야 한다.**
그리고 `1008`은 **백오프로 풀리지 않으므로 재시도하면 안 된다** — slime `WebSocketChannel`이 그렇게 한다.

판정은 두 단으로 나뉜다.

| 단 | 무엇을 보나 | 왜 나눴나 |
|---|---|---|
| `preValidation` | **토큰이 있는가** | 없으면 `401`이고 **소켓이 열리지 않는다** |
| 연결 직후 | `resolveActor` — **맞는가** | DB를 타므로 핸드셰이크를 붙잡지 않는다. 틀리면 `1008`로 닫는다 |

---

## 2. 봉투 — slime `EnvelopeCodec`과 **같은 바이트**

CloudEvents 1.0 구조화 모드다. 확장 속성 이름은 CloudEvents가 소문자만 허용해서
그 모양 그대로이고, **바꾸면 렌더러가 봉투를 버린다.**

```json
{ "specversion": "1.0", "id": "…", "type": "…", "source": "hub.society",
  "slimetaskid": "…", "slimestateversion": 3, "data": { } }
```

읽을 수 없는 봉투는 **폐기한다**(`P7`) — 던지지 않고 무시한다.

### 오가는 것

| 방향 | `type` | `data` |
|---|---|---|
| → 기기 | `slime.channel.list` | `{ channels: [{ channelId, kind, label? }] }` |
| 기기 → | `slime.channel.select` | `{ channelId, after? }` |
| → 기기 | `slime.channel.messages` | `{ channelId, after, messages: [...] }` |
| 양방향 | `slime.channel.message` | `{ channelId, message \| body }` |
| → 기기 | `slime.channel.error` | `{ about, message }` |
| 기기 → | `slime.user.action` | `{ actionId }` — **채널을 싣지 않는다.** §5.6 |
| → 기기 | `slime.ui-plan` | 계획 하나. §5 |

---

## 3. 격리 — **매번 다시 확인한다**

연결 시점의 채널 목록을 들고 있으면 **방에서 나간 사람의 소켓이 열려 있는 동안 계속 통한다.**
그래서 구독도 발신도 그때마다 `listMyChannels`로 다시 본다.

**`participantId`는 토큰에서만 온다.** 요청이 가리키게 두면 남의 방이 열린다 —
`server.ts:163`의 `GET /channels`가 이미 같은 규칙이고, afo가 스냅샷에서 같은 판단을 했다:
*"사용자가 보낸 값으로 스냅샷을 가리킬 수 있으면 다중 사용자가 아니라 공용 저장소다."*

밀어 주는 범위도 좁다. **채널을 고른 연결에만 간다** — 고르지 않은 연결에 밀면
그 사람이 열지 않은 방의 내용이 그 기기에 도착하고, **화면에 안 그려도 이미 건너간 것**이다.

---

## 4. 영속화 — `after` 하나로 처음과 이어 붙기가 같아진다

`slime.channel.select`에 `after`를 실으면 그 `seq` 뒤부터 온다. 없으면 처음부터다.
**처음 여는 것과 끊겼다 붙는 것이 봉투 하나로 처리된다** — 재연결 전용 경로를 두면
그 경로만 조용히 낡는다.

---

## 5. 계획 산출 — **`core`를 부른다** (2026-08-24)

**계획을 여기서 만들지 않는다.** `VariantPlanner`가 만들고 `src/planner.ts`는
**재료를 모아 넘기고 결과를 받을** 뿐이다 — 그래야 **계획을 내는 곳이 하나로 남는다.**
society가 TypeScript로 다시 구현하면 그 순간 둘은 갈린다(`agentRef`가 갈렸던 자리).

### 5.1 실측 — 수직이 뚫렸다

```
받은 봉투: slime.channel.list, slime.ui-plan, slime.channel.messages
계획 도착 — planId: up-society-<channelId>-web · modality: visual
```

**계획이 메시지보다 먼저 간다.** 렌더러는 계획이 와야 그리고 메시지는 그 위에 얹힌다 —
순서가 뒤집히면 **화면이 한 번 비었다가 채워진다.** 시험이 그 순서를 고정한다.

### 5.2 `core`가 없으면 계획 없이 돈다

`SLIME_CORE_PATH`가 없으면 **Hub는 그대로 뜨고 계획만 안 나간다.**
afo가 `web` 없이 A2A만 세운 것과 같은 판단이다(`INFRA-13`) — **있던 것이 새 의존을
요구하게 되면 배포가 조용히 깨진다.**

**시험이 둘이고 조건이 서로 반대다** — `core`가 없으면 *"계획이 오지 않는다"*를,
있으면 *"계획이 온다"*를 본다. **건너뛴 것은 통과로 적지 않는다**(`t.skip`).

### 5.3 아직 싣지 않은 것 셋 — **지어내지 않았다**

| | 왜 |
|---|---|
| ~~**정책**~~ | **§5.7에서 실었다** (2026-08-24) |
| **`DeviceView`** | 기본값 `device:web`/`web`. **렌더러가 보내면 그때 정확해진다** |
| ~~**`ui-intent.ts`의 전이 명령**~~ | **§5.5에서 실었고 §5.6에서 눌린다** (2026-08-24) |

#### 5.4 보내는 것은 **계약 형식**이다 (2026-08-24 정정)

`proposal`은 slime `contracts/ui-intent-proposal.schema.json` 그대로다 —
`agent`가 객체이고, 조각이 `semanticComponents`이며, `risk`·`privacy`가 필수다.

> **처음에는 Kotlin 내부 타입(`IntentProposal`)의 모양으로 보냈다.** slime 파서도 그것을
> 받고 있었고, **둘 다 총괄이 만든 것이라 서로 맞아서 돌았다.** 계약을 열어 보고서야
> 어긋난 것을 알았다 — **«서로 맞는 것»과 «계약에 맞는 것»은 다르다.**
> slime 시험이 이제 **평면 `agentId`를 보내면 던진다.**

**이름은 싣지 않는다.** 계약의 `semanticComponents[]`는 `additionalProperties: false`이고
**사람이 읽을 이름 칸이 없다** — Kotlin 타입의 `label`은 **Hub가 채우는 자리**다.

> ⚠️ **society의 `UiIntentProposal`은 slime의 `IntentProposal`과 공통 필드가 하나도 없다.**
> `ui-intent.ts`가 그 사실을 스스로 적어 뒀다 — *"필드 이름은 저장소 내 문서에서 확인된
> 것만 썼다 … **출시 표면에 연결하기 전에 계약과 대조해야 한다.**"*
>
> **변환을 여기서 지어내면 `§52`가 한 번 더 난다.** 그래서 지금 싣는 것은 **채널이
> 확실히 아는 사실**뿐이다 — 그 방이 무엇이고 무엇으로 불리는가.
> **전이 명령을 옮기는 것은 계약 대조를 마친 뒤다.**

#### 5.5 전이 명령을 실었다 — **변환하되 둘 다 남긴다** (2026-08-24)

계약 대조를 마쳤으므로 §5.4가 미룬 것을 실었다. 그전까지 화면에는 **방 이름만 보이고
사용자가 아무것도 할 수 없었다.**

**`UiIntentProposal`을 그대로 보내지 않는다.** 그 타입은 REST 소비자를 위한 것이고
(`action.href`로 실제 전이를 구동한다 — **시험이 그것을 쓴다**), 계약의
`semanticComponents`는 **화면에 그릴 조각**이다. **둘은 다른 일을 하므로 둘 다 남고,
`planner.ts`가 사이에서 변환한다.**

**`semanticRole`별로 묶는다.** 전이 하나에 조각 하나가 아니라, 같은 `semanticRole`의
전이들을 한 조각의 `actions`에 담는다 — **위험도가 그 단위로 갈리기 때문이다.**
전이마다 조각을 두면 저위험 전이도 고위험 조각처럼 그려지고, 전부를 한 조각에 담으면
반대로 고위험이 낮게 그려진다. `adaptationCeiling: verified`가 곧 `risk: high`이고,
그런 전이가 하나라도 있으면 `constraints.requiresConfirmation`을 세운다(`D-9`).

**이름은 `actionLabels`로 제안 밖에 나간다.** §5.4가 적은 대로 계약 안에는 자리가 없다 —
`{ role: { actionId: 이름 } }` 모양으로 `PlanRequest`의 형제 자리에 싣고,
플래너가 버튼마다 그것을 이름으로 쓴다. **없으면 화면에 `Recruiting`이 그대로 뜬다.**

```
 - channel                     | Detail         | risk: -
 - party.transition            | Detail         | risk: -
 - party.transition.Recruiting | SemanticAction | 이름: 모집 시작 | risk: low
 - party.transition.Cancelled  | SemanticAction | 이름: 파티 철회 | risk: low
```

#### 5.6 버튼이 눌린다 — **행동 수신** (2026-08-24)

렌더러는 이미 `slime.user.action`을 낸다(`Main.kt`). Hub가 그 `type`을 안 볼 뿐이었다 —
**새 계약을 만들 일이 없었다.**

##### 봉투에 채널이 없다

렌더러가 보내는 것은 `{ actionId }` 하나다. 그래서 **고른 채널**(`connection.channelId`)이
그 자리다. 나머지 봉투는 그대로 자기가 가리키는 채널을 쓴다.

##### 허용 판정을 다시 하지 않는다

`transition()`이 이미 `runGate` → `ALLOWED_TRANSITIONS` → `assertGuard` 셋을 지난다.
**Hub에서 한 번 더 판정하면 규칙이 두 곳에서 갈린다**(`§52`의 모양).
그냥 부르고 `DomainError`를 받아 **도메인의 말을 그대로** 낸다.

##### 그래서 «막힌 것»을 두 가지로 가른다

| | 처리 | 왜 |
|---|---|---|
| **구조적** — 증적 필요 | **버튼을 안 낸다** | `slime.user.action`에 증적을 실을 자리가 **없다**. 어떤 상태에서도 불가능하다 |
| **상황적** — 미충원·전원 미확인·솔로 종단 | **버튼을 낸다. 누르면 사유가 뜬다** | 판정을 planner로 옮기면 **가드가 갈린다** |

첫 줄은 **판정이 아니라 데이터 읽기다** — `ui-intent.ts:70`이 이미 `requires: ['evidence']`로
적어 두었고 planner가 그것을 **버리고 있었다.** 실측이 그 결과를 보여줬다:

```
=== Settling ===
  payment.confirm.Completed | actionId=act.Completed | risk=high | 이름: 정산 실행 확인
```

**확인 관문까지 붙은 고위험 버튼이 반드시 409였다.**

둘째 줄이 서는 이유는 `assertGuard`의 사유가 **이미 사람이 읽을 한글**이기 때문이다 —
*"역할이 충원되지 않았다"*. 그대로 `slime.channel.error`로 내보내면 **규칙을 복제하지
않고도** 사용자가 이유를 안다. (렌더러가 그 봉투를 받는 가지는 slime 쪽에서 이번에 열었다 —
**그전에는 사유가 조용히 사라졌다.**)

##### `actionId → 전이 대상` 표

`planForChannel` **안에서** 만든다. 후보(무엇을 보냈나)와 결과(무엇이 돌아왔나)가
**동시에 손에 있는 유일한 자리**다. 계획과 함께 연결에 얹고, 계획을 새로 낼 때 갈아 끼운다 —
**낡은 표를 남기면 화면에 없는 버튼이 계속 먹는다.**

**쪼개지 않고 만들어서 견준다.** 역할 이름에도 점이 있다:

```
role = "payment.confirm"  +  action = "Completed"  →  componentId = "payment.confirm.Completed"
```

`.`로 쪼개면 여기서 깨진다. 시험이 그 경우(`contract.confirm`)를 잡는다.

##### 뒤에 무엇이 가나

성공하면 **계획을 다시 내고**(버튼이 갱신된다) 전이가 남긴 **시스템 메시지를 방송한다.**
`transition()`이 그 메시지의 자리를 돌려주지 않아 방 전체를 읽어 끝줄을 집는다 —
전이는 드물어 지금은 견디지만 **방이 길어지면 이 자리가 먼저 아프다.**

**계획은 방송하지 않는다.** 연결마다 기기·표면이 다르고 `DeviceView`가 붙으면 더 달라진다.

> ⚠️ **같은 방의 다른 사람 버튼은 다음 `select`까지 낡는다.** 연결마다 다시 계획을 내면
> 전이 한 번에 `core`를 N번 부른다. 낡은 버튼은 409 + 사유로 처리한다 —
> `stateVersion`을 새로 들이지 않는 이유도 같다.

#### 5.7 정책 게이트를 켰다 — **없는 동안 확인 관문이 없었다** (2026-08-24)

##### 무엇이 잘못돼 있었나

`HtmlRenderer:76` — `needsConfirmation = accepted.verdict == "requireConfirmation"`.
**렌더러는 `policyDecision.verdict`만 본다.** society가 보내는
`constraints.requiresConfirmation`은 **거기까지 가지 않는다.**

빈 표는 판정이 늘 `allow`다. 그래서 **고위험 전이가 확인 없이 그냥 눌렸다** —
`actionsDisabled`도 걸리지 않았다.

##### 표만 깔면 아무 일도 안 일어난다

`VariantPlanner:244` — `risk = request.taskRisk`. **조각의 `risk: high`를 정책은 보지 않는다.**
그리고 society는 `taskRisk`를 **아예 안 보냈고** 파서가 `"low"`로 채웠다.

컴파일된 표를 JS `core`에 직접 먹여 확인했다.

| | `gateVersion` | `verdict` |
|---|---|---|
| 빈 표 (종전) | `society/none` | `allow` |
| 실제 표 · `taskRisk` 없음 | `pol-hub-dev` | **`allow`** |
| 실제 표 · `taskRisk=high` | `pol-hub-dev` | **`requireConfirmation`** |

**둘이 같이 가야 걸린다.** 그래서 한 판이다.

##### 표는 **산출물**로 받는다 — 사본을 지니지 않는다

`SLIME_POLICY_PATH`로 읽는다. **`SLIME_CORE_PATH`와 같은 모양**이고 없으면 빈 표로 돈다
(`INFRA-13`) — 다만 그때는 위에 적은 대로 **확인 관문이 없다.**

정본은 slime의 `policy.yaml`이고 `:core:compilePolicy`가 JSON으로 낸다.
YAML 파서가 `jvmMain`에만 있는 것은 **맞다** — 디바이스도 컴파일된 테이블만 받는다.

##### `taskRisk`는 조각 중 최고

`policyDecision`이 **계획당 하나**이고 조각별 관문은 계약에 없다. 그래서 고위험이
하나라도 있으면 그 화면의 행동이 **전부** 잠긴다.

**오늘은 그 대가가 물리지 않는다** — 버튼이 되는 고위험 전이는 `Contracting → Executing`
하나뿐이고 그 상태에는 다른 전이가 없다. 섞이는 상태가 생기면 그때 물린다.

##### 아직 죽어 있는 규칙 넷

`trust.low-confidence-high-risk` · `privacy.bystander` · `ctx.hands-free-voice` ·
`acc.layout-stability`는 **`facts`와 `userSettings`를 요구하는데 society에 그 소스가 없다.**
그리고 **`facts`가 어디서 오는지가 주관자 미결이다**(`ADR-1` 축 나 — 인식 위치).

> ⚠️ **`gateVersion`이 `pol-hub-dev`로 기록된다.** 규칙 내용은 데모용이 아니지만
> 이름은 개발용 Hub의 것이다 — **감사 기록에 그 이름이 남는다.**

#### 5.8 조각에 사람의 말을 싣는다 — **이름만으로는 빈 상자다** (2026-08-24)

실측한 화면이 이랬다.

```
channel           | Detail | 제목: channel          | 내용: []
party.transition  | Detail | 제목: party.transition | 내용: []
```

**제목이 영어인 것보다 속이 빈 것이 문제였다.** `summary`도 Hub-fill인데
(`VariantPlanner:335`) society가 안 채우고 있었다.

##### 곁길은 `labels` 하나

`actionLabels`를 넓혔다 — `{ role: { name, summary, actions } }`.
이름과 요약과 버튼 이름이 각각 다른 길로 오면 **사람이 읽을 말이 세 군데서 온다.**

##### 이름을 못 내면 조각도 내지 않는다

`channel` 조각은 `labelOf()`가 이름을 낼 때만 나간다. **종전에는 늘 나갔고 그 결과
제목이 `channel`인 빈 상자가 떴다** — 이름 없는 빈 상자는 아무것도 말하지 않으면서
자리만 차지한다. `022_role_label.sql`의 판단과 같다: **없는 라벨을 지어내는 것보다 낫다.**

`labelOf`는 `planner.ts`로 옮겨 `hub.ts`가 가져다 쓴다. **같은 방이 메뉴와 화면에서
다르게 불리면 사용자는 두 방으로 읽는다.**

##### 요약에 담은 것 — **역할 충원뿐이다**

```
역할 2자리 중 2자리 비어 있음
```

**버튼이 왜 막히는지를 미리 말해 준다** — `Recruiting → Contracting`은 미충원이면 409다.

##### ⚠️ 상태 이름은 싣지 못했다 — **`V-3`가 막는다**

요약에 *"모집 중"*을 넣으려 했으나 `docs/party-state-display-names.md:5`가 막는다.

> **총괄이 §3에 올리기 전에는 society 코드에 이 낱말이 들어가지 않는다** — 코드가 먼저
> 들어가면 매핑이 두 곳에 생기고, `V-3`가 막는 것이 정확히 그것이다.

9상태의 화면 이름은 **안으로만 있고 ANS 용어 구분 §3에 등재되지 않았다.**
등재는 GCP 자격 증명이 막고 있는 미결 항목이다. **등재되면 요약 한 줄이 늘어난다.**

##### 제목 셋은 화면 낱말이지 용어가 아니다

`GROUP_NAME` — `party.transition` → **다음 단계**, `contract.confirm` → **체결 확인**,
`payment.confirm` → **정산 확인**. 뒤의 둘은 `ui-intent.ts`의 `LABEL`에 이미 있는 낱말이고
**새로 짓지 않았다.** 모르는 역할이 오면 `role`을 그대로 쓴다 — **지어낸 이름보다 기계값이 낫다.**

---

## 6. 메뉴 이름 — **아는 것은 내고, 모르는 것은 비운다**

> **주관자 확정 (2026-08-24):** *"솔로 파티는 사용자 닉네임이 기본값,
> guild에서 파티로 등록하면 변경가능"* · *"Guild에서 파티명을 정함"*

| 채널 | 이름 | 어디서 |
|---|---|---|
| **구성원이 한 사람인 파티** | ✅ **그 사람의 닉네임** | 채워진 `party_role`이 하나 → 그 `filled_by`의 `display_name` |
| 에이전트가 하나인 방(`C3`) | ✅ | 같은 `display_name` |
| **이름이 붙은 파티** | ✅ **`party.title`** | 사용자가 길드 화면에서 정한다 — `PUT /parties/:id/title` |
| 이름 없고 사람이 여럿 | ❌ **비운다** | 지어내지 않는다 |
| 파티가 없는 방 | ❌ 비운다 | 이름의 출처가 없다 |

### 6.1 **복사하지 않고 조인한다** — *"기본값"*은 저장된 값이 아니다

`party`에 닉네임을 박아 두면 **닉네임을 고쳤을 때 파티명이 따라가지 않는다.**
**같은 것을 둘이 가지면 갈린다** — `agentRef`가 society와 ethos 사이에서 갈렸던 자리와 같다.

**"기본값"은 저장된 값이 아니라 비어 있을 때 나오는 값이다.**
`listMyChannels`가 `solo_owner_name`을 조인으로 내고, 시험이 그것을 고정한다 —
*"닉네임을 고치면 파티 이름이 따라간다."*

**`022_role_label.sql`의 판단과 같은 계열이다** — *"라벨이 없으면 화면이 키를 그대로 보인다."*
파티도 같다: **`title`이 없으면 닉네임이 나온다.** 이름이 없는 것이 아니라 **폴백이 있는 것**이다.

### 6.1.1 `role_key='solo'`를 보지 않는다 — *"솔로는 1명 파티이고 구분 불필요"*

**인원으로 판정한다.** 채워진 역할이 하나뿐이면 그 사람의 닉네임이다.

`role_key`로 판정하면 **다인 파티에 아직 한 사람만 찬 경우가 이름 없이 남는다.**
인원으로 보면 **같은 규칙 하나가 둘 다 답하고**, 그 답이 틀리지 않는다 —
아직 한 사람뿐인 방이니 그 사람 이름이 맞다. 길드가 `title`을 주면 그쪽이 이긴다.

> `ledger`·`gateway`는 `role_key='solo'`를 아직 쓴다 — **원장이 *"이 사람의 기본 파티"*를
> 찾는 열쇠**이고 이름과 다른 문제다. 손대지 않았다.

### 6.2 사람이 에이전트를 이긴다

그 방에 에이전트가 들어와도 **여전히 그 사람의 방이다.**
종전 코드는 `agents.length === 1`만 보아 **그 경우 에이전트 이름을 냈고, 그것은 틀렸다.**
시험이 그 순서를 고정한다.

### 6.3 이름은 **그 파티의 사용자**가 정한다 — 길드는 화면이다

`hub-dev`가 `"우리 파티"`·`"등산 길드"`로 적던 것은 **데모 상수**였고,
여기서 같은 낱말을 지어내면 **화면이 society가 모르는 것을 말하게 된다.**

**주관자 확정:** *"Guild에서 파티명을 정함"* · ***"길드는 앱 및 기능 이름이지 참가자가
아니다. 파티도 사용자들의 집합이다."***

**Guild는 이름을 정하는 화면이지 정하는 주체가 아니다.** 주체는 **그 집합의 사용자**이고,
`PUT /parties/:partyId/title`이 **역할 보유자만** 받는다 — `confirm`·`transition`이 쓰는
것과 같은 판정이다. **이름은 그 방 사람들이 서로를 부르는 말이라 밖에서 붙일 것이 아니다.**

**society는 길드를 참조하지 않는다** — `party`에 길드 칸이 없고 `participant.kind`도
`person|agent` 그대로다.
