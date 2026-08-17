# 파티 상태의 화면 이름 — society 안 (`S⑥`·`S⑧`)

> **총괄:** *"파티 9상태의 화면 이름이 아직 없다. 뜻을 아는 곳이 여기이므로 안을 내면 총괄이 [용어 구분](https://cho-fam.web.app/ans/vocabulary)에 올린다."*

**이 문서는 안이지 정본이 아니다.** 정본은 용어 구분 §3이고 society는 그것을 **구현**한다(`V-3`·`V-4`). **총괄이 §3에 올리기 전에는 society 코드에 이 낱말이 들어가지 않는다** — 코드가 먼저 들어가면 매핑이 두 곳에 생기고, `V-3`가 막는 것이 정확히 그것이다.

## 0. 먼저 — 지시가 8개를 적었고 상태는 9개다

`S⑧`이 적은 목록에 **`Delivered`가 빠져 있다.**

```
Draft · Recruiting · Contracting · Executing · Evaluating · Settling · Completed · Cancelled   ← 지시 (8)
Draft · Recruiting · Contracting · Executing · Delivered · Evaluating · Settling · Completed · Cancelled   ← ALLOWED_TRANSITIONS (9)
```

`Delivered`는 `Executing`으로 되돌아가는 유일한 상태다(`Delivered → Executing`, 검수 반려). **빠뜨리면 사용자가 반려를 받은 자리에서 아무 이름도 못 읽는다.** 9개 전부에 대해 안을 낸다.

## 1. 안

| 계약의 말 | 화면의 말 (안) | 이 상태에서 도는 일 |
|---|---|---|
| `Draft` | **준비** | 파티는 섰고 아직 모집을 열지 않았다 |
| `Recruiting` | **모집** | 역할을 채우는 중 |
| `Contracting` | **서명** | 계약 확인을 모으는 중 |
| `Executing` | **수행** | 고용이 열리고 일이 도는 중 |
| `Delivered` | **검수** | 성과물이 나왔고 받는 쪽이 보는 중 |
| `Evaluating` | **상호평가** | 서로를 평가하는 중 |
| `Settling` | **정산** | 값이 오가는 중 |
| `Completed` | **완료** | 끝났다 |
| `Cancelled` | **철회** | 시작하지 못하고 끝났다 |

## 2. 고른 이유 — 낱말마다

### 상태 이름은 *"방금 무슨 일이 있었나"*가 아니라 *"지금 무엇이 도는가"*다

**사용자가 상태를 읽는 이유는 자기가 할 일을 알기 위해서다.** 그래서 `Delivered`를 **제출됨**이 아니라 **검수**로 뒀다 — 제출은 이미 끝난 일이고, 그 상태에 머무는 동안 도는 것은 검수다. 그리고 그 상태에서 나가는 두 전이가 `ui-intent.ts`에서 이미 **"검수 통과"·"검수 반려"**로 불리고 있다. **화면의 낱말이 이미 검수다** — 상태 이름만 그것을 안 따르고 있었다.

같은 이유로 `Settling`은 **정산됨**이 아니라 **정산**이고, `Completed`만 완료형이다.

### `Contracting`을 **서명**으로 두는 이유 — §3이 이미 정했다

용어 구분 §3이 `contract_ref` + `party_confirmation`을 **Signing**으로 정했고, `Contracting`은 **정확히 그 두 표가 도는 구간**이다. **계약**으로 부르면 같은 것을 가리키는 화면 낱말이 둘이 된다.

> 표기를 §3의 `Signing` 그대로 둘지 **서명**으로 둘지는 총괄이 정한다. §3의 화면 말 열이 `Roster`·`Signing`처럼 영문을 쓰고 있어 **어느 쪽도 §3과 어긋나지 않는다.** 다만 상태 9개가 화면에 나란히 놓이므로 **한 줄만 영문이면 그 줄이 튄다** — 그래서 안은 한글로 냈다.

### `Cancelled`를 **취소**가 아니라 **철회**로

`ui-intent.ts`가 `Draft → Cancelled`를 **"파티 철회"**로 부르고 있어 낱말이 이미 있다.

다만 짚어 둘 것이 있다 — **한 상태에 사유가 둘이다.**

```
Draft      → Cancelled   "파티 철회"
Recruiting → Cancelled   "모집 기한 만료"
```

**상태 이름은 사유가 아니라 결과여야 한다.** 만료로 끝난 파티에 "철회"가 뜨는 것이 어색하다면, 그것은 낱말 문제가 아니라 **상태가 하나인데 사유가 둘인 문제**다. 사유는 전이 이력(`GET /parties/:id/transitions`)이 답하므로 **상태 이름은 결과 하나로 두고 사유는 이력에 맡긴다.**

### 어미를 붙이지 않았다 — "모집 중"이 아니라 "모집"

9개가 화면에 나란히 놓이는데 진행형을 붙이면 **종단 둘(`Completed`·`Cancelled`)만 어미가 달라진다.** 붙이는 것은 표면(slime)이 문장 안에서 하면 되고, **정본은 최소 단위로 두는 편이 조합이 자유롭다.**

## 3. 딸린 판단 — 솔로 파티의 상태를 화면에 낼 것인가

`P-1`로 **개인 = 솔로 파티**이고, 솔로 파티는 등록과 동시에 `Draft → Recruiting`을 태워 **`Recruiting`에 영구히 머문다**(종단으로 가지 않는다 — 8차 답변 `Q8-4`). 그러면 **모든 개인 화면에 "모집"이 뜬다.**

**society가 여기서 다른 낱말을 두면 안 된다.** 같은 값이 화면마다 둘로 불리는 것이 `V-4`가 막는 것이다. 답은 낱말이 아니라 **표시 여부**이고, 그것은 §3에 한 줄이면 된다:

> **솔로 파티는 상태를 표시하지 않는다.** 개인에게 파티 상태는 뜻이 없다.

**총괄이 이 한 줄을 §3에 함께 올려 주기를 청한다.** 없으면 표면마다 "개인이면 숨긴다"를 각자 판단하게 되고, 그것이 변환을 표면에 두지 않기로 한 이유(`P-5`) 그대로다.

## 4. 올라간 뒤 society가 하는 일

§3에 오르면 `S⑥` ②가 열린다. **계약의 값과 나란히 싣고 값을 지우지 않는다**(`V-2`).

```jsonc
// GET /parties/:partyId — 사용자 대면 (src/audience.ts)
{ "id": "…", "state": "Recruiting", "stateDisplay": "모집", … }
//                       ↑ 계약의 값 그대로     ↑ §3에서 온 표현
```

| 닿는 자리 | |
|---|---|
| `GET /parties/:partyId` | `state` |
| `POST /parties` · `POST /parties/:partyId/transitions` | 응답의 상태 |
| `GET /parties/:partyId/transitions` | `from` · `to` |
| `GET /parties/:partyId/ui-intents` | `LABEL`의 대체값 `${from} → ${to}` |

**이벤트와 운영 응답은 손대지 않는다.** `src/audience.ts`가 경로별 독자를 선언했고, `test/audience.test.ts`가 **Outbox의 열거값이 계약의 말 그대로인지**를 고정한다 — 표시 문자열이 이벤트로 새면 terra가 `FIELD_NOT_ALLOWED`로 전부 거부하고 **`X-1`과 똑같이 society 쪽에서는 성공으로 보인다.**
