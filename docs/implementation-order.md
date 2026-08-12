# 구현 지시서 — society (IR-1)

> **기준일:** 2026-08-10
> **근거:** [총괄 구현 지시](https://github.com/hs9147/chofam/blob/main/docs/implementation-orders.md) · [진행 가능 목록](feasible-scope.md) · [업무지시서](work-order.md)

---

## 0. 상황 — 상대 셋 중 둘의 카드가 이미 서 있다

| 상대 | 카드 | A2A 서버 |
|---|---|---|
| afo | ✅ `GET /.well-known/agent-card.json` 무인증 공개 | ✅ JSON-RPC, **JWKS 없으면 기동 거부** |
| ethos | ✅ 컨트롤러 존재 — 단 `A2A_BASE_URL` 미설정 시 의도적 404 | ✅ `POST /a2a`, 분당 60회 한도 |
| **mentor** | ❌ **없음 — M-5로 이번 라운드에 온다** | ❌ |

**mentor를 기다리며 멈추지 않는다.** S-7a 골격과 ethos·afo 두 왕복은 지금 만들 수 있고, mentor는 M-5가 서면 같은 경로에 추가된다.

---

## 1. S-7a — Agent Gateway (mentor · ethos)

| | |
|---|---|
| 착수 조건 | S-6 Directory 완료(됨) · 상대 카드 — **ethos는 지금, mentor는 M-5 후** |
| 경로 | Directory의 고정 목록(`AGENT_ENDPOINTS`)으로 endpoint 해석 → JSON-RPC `message/send`. **1차는 ANS를 런타임 경로로 쓰지 않는다**(설계 §11.4) |
| 신원 | **ethos·afo행은 사용자 대리(D-11), mentor행은 서비스 신원** — 사용자 토큰이 mentor에 넘어가면 무프로파일링이 깨진다(확정 결정서 §9.4-3). 첫 판이 ethos·afo 서술만 적은 것은 초안 실수였다([5차 답변 Q5-5](work-order-answer-5.md)) |

### 완료 기준 — 교체된 기준을 쓴다

> **"재시도 시 같은 `session_id`가 돌아온다"** — [ethos 2차 답변 R-1](https://github.com/hs9147/ethos/blob/main/docs/work-order-answer-2.md)

기존 기준("크레딧 이중 차감 없음")은 **결함이 있는 상태에서도 통과한다**는 것이 ethos 실측으로 증명됐다. ethos 쪽 수정(`2354ad8`)은 끝나 있으므로, 게이트웨이 쪽에서 같은 `idempotency-key` 재전송 시 같은 세션이 돌아오는 것을 **왕복 테스트로 확인**한다.

## 2. S-7b — Agent Gateway (afo)

S-7a와 같은 골격. **afo 특유 사항 하나:** afo 서버는 발급자 JWKS 없이 기동을 거부하므로, 리허설에서는 **로컬 키쌍을 만들어 society가 서명하고 afo가 검증**한다. 절차는 afo 지시서 §1에 있다.

## 3. IR-1 왕복 리허설 — **society가 주관한다**

S-7a·S-7b의 완료 기준이 곧 리허설이므로 주관이 자연스럽다.

> **완료 기준** ([총괄 §1](https://github.com/hs9147/chofam/blob/main/docs/implementation-orders.md)):
> ① 게이트웨이 경유 mentor·ethos·afo 각 1회 Task 왕복 성공
> ② Outbox → terra Ingest 저장 1건 — 출처 연결 확인(`OBSERVATION.source_id NOT NULL`)
> ③ 전 과정이 **재현 가능한 스크립트**로 남음

②의 배선은 이미 있다 — `index.ts`가 `terraEndpoint` 설정 시 Outbox 워커를 돌리고, 없으면 이벤트가 Outbox에 남는 설계다. 리허설에서는 endpoint를 넣고 돌린다. terra 쪽 토큰은 `TERRA_INGEST_TOKENS` 공유 비밀이고, 발신 측 society가 싣는 것은 `TERRA_INGEST_TOKEN` 하나다.

**임시 자격은 커밋하지 않는다**(IR-R3). 스크립트는 생성 절차만 담는다.

### 결과 — 전 항목 통과 (`88d1900`)

| | 결과 |
|---|---|
| ① 왕복 | afo `completed` · mentor `completed` · ethos `input-required` |
| ② Outbox → terra | `sent=1`, `OBSERVATION.source_id` 연결 확인 |
| ③ 재현 | `pnpm rehearsal` — 절차는 [README](../README.md#왕복-리허설-ir-1) |

**실행이 잡은 결함 넷**은 모두 society 쪽이었고 같은 커밋에서 고쳤다: 첫 호출에 `taskId`를 실어 ethos 세션 조회가 깨진 것 · Outbox 발신에 인증이 없어 terra가 전부 거부한 것 · `consult` 표면에 구조화 입력 통로가 없어 afo `settlement-draft`를 못 부른 것 · 리허설 스크립트가 방언 개정을 안 따라가고 발신할 이벤트를 안 만든 것.

**뒤따라 고친 것**([6차 질의서](work-order-inquiry-6.md) 이전 · 저장소 안에서 닫힘): `task_id`의 발급자가 상대로 바뀌었으므로 칸도 상대의 것으로 고쳤다 — `uuid`→`text`, 전역 `unique`→`(agent_ans_name, task_id)`. 상대 셋이 지금 uuid를 준다는 것은 계약이 아니고, 상대마다 id 공간이 따로다.

**남았던 것 — 닫혔다:** 첫 호출의 재시도 중복 방지. 종전에는 society가 만든 `taskId`가 그 역할을 겸했는데 ①의 수정으로 첫 호출에서 사라졌다. [6차 답변 Q6-1](work-order-answer-6.md)이 자리를 짚어 줬고(헤더가 아니라 `params.message.messageId`), 아래 G1로 구현했다.

---

## 3.1 계약 규칙 — 6차 답변으로 추가

| # | 규칙 |
|---|---|
| **G1** | **첫 호출에 `params.message.messageId`를 멱등 키로 싣는다**(규격 v1.3 E4 — 헤더가 아니다). 키는 **(채널 · 발의자 · 발화 · 10분 창)**으로 뽑는다. 창이 없으면 키가 영구적이라 *같은 질문을 나중에 다시 묻는 것*이 막힌다([6차 답변 Q6-1](work-order-answer-6.md)) |
| **G2** | **`input`은 발의자가 명시적으로 제공한 값만 담는다. society가 채널에서 읽어 채우지 않는다.** 채널 맥락을 채워 넣으면 방언과 무관하게 D-16 ①이 무력해진다([6차 답변 Q6-3](work-order-answer-6.md)) |

**G1이 S-7a 완료 기준의 미충족분이었다** — 리허설 통과가 이 항목을 닫지 않았다.

### 구현 — 둘 다 반영

**G1.** `params.message.messageId`를 `uuidv5(채널 : 발의자 : sha256(발화) : floor(now/10분))`로 싣는다. 종전 `randomUUID()` 한 줄이 재시도마다 새 키를 만들고 있었다. 이어지는 턴도 같은 규칙으로 뽑되 내용은 그 턴의 답변이다.

§1의 완료 기준("같은 키 재전송 시 같은 세션")을 **왕복 테스트로 확인했다** — 같은 방·같은 사람·같은 발화의 재전송이 같은 키를 싣고 같은 세션을 되받는다. 발화가 다르거나 부른 사람이 다르면 새 자문이다. **`10분`은 실측이 아니라 첫 값이다**(`IDEMPOTENCY_WINDOW_MS`).

**따라온 스키마 변경:** 011이 세운 `(agent_ans_name, task_id)` unique를 G1이 거짓으로 만들어 012에서 풀었다. 재전송에 상대가 같은 세션을 돌려주면 **consult 행 둘이 한 세션을 가리키는 것이 정상**이고, 그것이 곧 크레딧이 두 번 안 나갔다는 뜻이다.

**G2.** 이미 지켜지고 있다 — `input`은 요청 본문에서 그대로 오고 society가 채널에서 읽어 채우는 경로가 없다. `text` 방언에 온 `input`은 400이다.

### 실상대 확인 — [7차](work-order-inquiry-7.md) · [답변](work-order-answer-7.md)

위 왕복 테스트의 상대는 대역이었고, **리허설은 G1보다 먼저 돌았다**(`88d1900` → `4943127`). 리허설에 **④**(같은 방·같은 사람·같은 발화를 10분 안에 두 번)를 더해 재실행을 청했고, 총괄이 실제 ethos로 돌렸다.

**셋이 확인됐다.** `message.messageId` → `sessions.start(idempotencyKey)` → `credit_transactions.idempotency_key` 경로 · 조회 패턴이 `` `${키}:%` ``(다중 lot 차감이 여러 행이라 접미가 붙는다 — **보내는 값에 아무것도 더하거나 빼지 않는 것이 맞다**) · afo·mentor는 `messageId`를 스키마에 두지 않아 거부 경로가 없다.

**그리고 결함 하나가 나왔다 — ethos 쪽이다.** 재전송에 세션과 크레딧은 지켜지는데 **`openingQuestion()`이 다시 불려 FSM이 한 칸 전진하고 첫 질문이 답 없이 버려진다.** `A2aService.open()`이 재생 여부를 볼 수 없기 때문이고(`StartedSession`에 `replayed`가 없다), 그것이 Q7-2의 답("읽을 수 없다")과 같은 뿌리다. `quick` 모드는 5단계 상한이 있어 재전송 몇 번이면 세션이 소진된다.

→ **ethos에 수정 요구가 나갔다. S-7a는 그 뒤에 닫는다.** 대역 통과를 완료로 적었다면 §1이 옛 완료 기준을 버린 이유 — 결함이 있어도 통과하는 기준 — 을 그대로 반복하는 것이었다.

### 창의 관측 — society 안에서 본다 (Q7-4)

**창은 생태계 계약이 아니라 게이트웨이의 내부 파라미터다.** terra 지표에 넣으면 계약이 구현을 따라다니고, 창 값을 바꿀 때마다 지표의 뜻이 달라진다. 그래서 **이벤트를 늘리지 않고** `consult`에 두 칸을 뒀다(`013`).

| 칸 | 무엇 |
|---|---|
| `idempotency_key` | 실제로 나간 키. 같은 키를 가진 행이 둘이면 **재생이 일어났고 창이 제 몫을 했다** |
| `utterance_digest` | `sha256(발화)`. **창을 건너 같은 내용을 묶는 유일한 단서다** — 키는 창 번호가 섞여 있어 창이 다르면 값이 달라진다 |

```sql
-- 창이 좁으면: 같은 내용이 짧은 간격 안에서 서로 다른 키를 받았다 (재시도가 새 자문이 됐다)
select count(*) from consult a join consult b
    on (a.channel_id, a.initiator_ref, a.utterance_digest)
     = (b.channel_id, b.initiator_ref, b.utterance_digest)
   and b.created_at > a.created_at
   and b.created_at < a.created_at + interval '10 minutes'
 where a.idempotency_key <> b.idempotency_key;

-- 창이 넓으면: 같은 키를 가진 행들의 간격 분포 (새 자문이 재시도로 삼켜졌다)
select idempotency_key, max(created_at) - min(created_at) as span
  from consult where idempotency_key is not null   -- 013 이전 행은 키가 없다
 group by idempotency_key having count(*) > 1;
```

**조정 권한은 society다**(내부 파라미터이므로). 다만 **바꾼 값과 근거는 이 문서에 남긴다.** 지금 값은 `IDEMPOTENCY_WINDOW_MS = 10분`이고 **실측이 아니라 첫 값이다.**

### 남은 것 — 중복 게시

재전송도 `consult` 행을 새로 열어 같은 답이 방에 두 번 올라간다. 크레딧은 한 번만 나가므로 **G1의 목적은 달성**됐다. **표면 계약은 어느 쪽이든 바뀌지 않는다**(Q7-3 — A 유지 승인): ethos가 A2A 응답에 재생 표시를 실어 주면 society가 **행은 그대로 둔 채 채널 게시만 건너뛴다.** 그 전까지는 지금 동작을 유지한다 — `taskId` 동일성으로 판별하는 것은 이어지는 턴과 구분되지 않아 쓸 수 없고, 상대의 상태를 발신 측이 복제하는 방식도 기각됐다.

**발화는 손대지 않는다**(Q7-5 — 버튼 확정). 앞뒤 공백 제거조차 하지 않는다. 재시도는 화면의 "다시 보내기"이므로 문자열이 그대로 오고, 정규화는 "같은 발화"의 정의를 society가 갖기 시작하는 첫 걸음이다(I-3).

---

## 4. 이 라운드 범위 밖

| 항목 | 이유 |
|---|---|
| S-5 배포 | **B-1 미결** — 변화 없음. `pepperFingerprint`(착수 조건 2의 수단)는 준비됐다 |
| S-9 · S-10 · S-11 | Directory↔a_guild 경계 · D-8 · terra T-M3 대기 그대로 |

---

## 5. IR-2 「크레딧 기반」 — 착수

> **근거:** [총괄 권고안](https://github.com/hs9147/chofam/blob/main/docs/next-rounds-recommendation.md) §1 · [주관자 회신 답변서](https://github.com/hs9147/chofam/blob/main/docs/blocking-decisions-answer.md) §14·§17·§19·§24
> **전제(주관자 확정):** 개인 = 솔로 파티 · **파티가 유일한 크레딧 잔고 소유자이자 소비 주체** · 파티 다중 소속 가능 · **society만 사용자를 관리** · 고용료도 크레딧

### 5.1 `G-7` 등록 시 솔로 파티 동반 생성 — **완료**

**착수 이유:** 파티가 유일한 잔고 소유자인데 `register`가 파티를 만들지 않아 **잔고를 둘 자리가 없는 참여자가 존재할 수 있었다.** `①-3`(원장 이관)의 선행 항목이다.

| 완료 기준 | 결과 |
|---|---|
| `register` 직후 그 참여자의 `party_role` 행이 **정확히 1개** | ✅ `role_key='solo'` · 상태 `Recruiting` · C1 채널 1개 |
| **파티 없는 참여자를 만들 경로가 없다** | ✅ 스키마 조회로 확인 — `kind='person'` 중 역할 없는 행 0건 |
| 에이전트에는 만들지 않는다 | ✅ 에이전트는 역할을 채우지 않고 잔고도 갖지 않는다 |

**전 스위트 86/86 통과.**

#### 가정 둘 — 표시해 둔다(`IR-R1`)

| # | 가정 | 뒤집히면 |
|---|---|---|
| **상태 `Recruiting`** | `fillRole`이 그 상태를 요구하고, **다중 소속이 확정됐으므로 솔로 파티가 그대로 다인 파티로 자라나는 것이 자연스럽다** | 상태 값 한 줄 |
| **이벤트를 내지 않는다** | `society.party.membership`의 `reason`은 `selected`·`withdrew`·`expired` **셋뿐이고 등록에 해당하는 값이 없다** | terra 계약에 값 추가가 선행돼야 한다 |

#### 정해지지 않은 것

> **개인 파티가 `Completed`로 끝나면 어떻게 되는가.** 전이는 지금 막히지 않는다. 개인이 사라지는 것이 아니므로 **막든 다른 상태로 두든 정해야 한다.**

### 5.2 구현 중 발견 — **`society.evaluation.completed`가 terra 계약을 어긴다**

**`G-7` 작업 중 terra `whitelist.ts`를 대조하다 나왔다. 지금 보내면 전부 거부된다.**

| | society가 보내는 것(`registry.ts`) | terra가 받는 것(`EVENT_SPECS`) |
|---|---|---|
| | `partyPid` · **`evaluatorPid`** · **`subjectPid`** · **`score`** | `partyPid` · **`scores`**(배열) · **`evaluatorCount`** · **`expectedCount`** |

terra 주석이 그 이유를 적는다:

> *"**집계 형태다 — `evaluatorPid`·`subjectPid`가 없다. 참여자 ID가 아예 오지 않는다**(2차 답변 R-1)."*

그리고 스펙 규칙은 *"`data`의 **허용 키 전부. 이 밖은 거부하고, 여기 있는 것은 전부 필수다**"*이다.

→ **society는 허용되지 않은 키 셋을 보내고 필수 키 셋을 빠뜨린다. 모든 평가 이벤트가 거부된다.**

**이름 문제가 아니라 형태 문제다.** terra의 것은 **파티 단위 집계 1건**이고 society의 것은 **평가 제출마다 1건**이다. → **발신 시점이 바뀌어야 한다** — 제출마다가 아니라 **평가가 닫힐 때 한 번**.

**심각도:** `subjectPid`는 **개인 식별 축**이라 terra `P-1`·`I-6`이 정면으로 막는 것이고, [5차 답변 R5-5](work-order-answer-5.md)의 심각도 순서에서 **`FIELD_NOT_ALLOWED`(최상위)**에 해당한다.

**IR-1 리허설이 이것을 잡지 못한 이유:** 리허설은 **자문 왕복 1건**만 보냈고 평가 이벤트는 발신되지 않았다. **왕복이 통과했다고 계약 전부가 검증된 것이 아니다.**

→ **IR-2 항목으로 올린다.** 발신 형태·시점을 고치고, **나머지 이벤트 4종도 같은 방식으로 대조한다** — 하나가 어긋났으면 다른 것도 확인해야 한다.

### 5.3 다음 — 의존 사슬

```
G-7 ✅  →  ①-3 원장 이관(ethos·society)  →  고용 과금 신설
   └────→  G-8 비-C1 부담 파티
```

| # | 완료 기준 |
|---|---|
| **`①-3`** | ethos 세션 시작이 **society 원장에서** 차감되고 파티 잔고가 `SESSION_COST`만큼 준다. **ethos에 남은 잔고 컬럼이 없다.** 원장은 추가 전용이라 **`purchase` lot·12개월 만료·`refund`/`expire` 이관 절차부터 합의한다** |
| **`G-8`** | C2·C3·C4에서 자문을 열면 **차감 대상 파티가 응답에 명시**되고 **남의 파티를 지정하면 거부**된다. 규칙: ①채널 파티 ②없으면 발의자 명시, 미명시는 솔로 ③역할 보유자 검증 |
| **고용 과금** | 계약 단가만큼 파티 잔고가 줄고 **모자라면 고용이 시작되지 않는다** |

### 5.2.1 고침 — 평가는 닫힐 때 집계 1건으로 나간다

`submitEvaluation`의 발신을 지우고 **`Evaluating → Settling` 전이에** 붙였다.

| | |
|---|---|
| 형태 | `{ partyPid, scores, evaluatorCount, expectedCount }` — terra 허용 키 전부이자 필수 키 전부 |
| `expectedCount` | **평가해야 할 사람 수**(역할 보유자 n). **상호평가가 성립하지 않는 n<2에서는 0**이다. terra `evaluation.participation_rate`가 **합의 비**라 0인 파티는 비율을 흔들지 않는다 — **솔로 파티가 참여율을 깎지 않는다** |
| 검증 | 제출만으로는 0건, 전이 뒤 정확히 1건. **참여자 가명이 실리지 않는 것도 함께 본다** |

**낡은 테스트가 결함을 지키고 있었다** — *"발행되고 실명이 실리지 않는다"*가 `evaluatorPid`·`subjectPid`를 **기대값으로** 못박고 있었다. **실명이 아니라 가명이면 된다고 읽은 것이 잘못이고, terra는 참여자 축 자체를 받지 않는다.**

### 5.2.2 나머지 이벤트 대조 — **`agent.consult`가 둘 어긋난다**

| 이벤트 | 판정 |
|---|---|
| `society.party.transition` | ✅ 일치 |
| `society.party.membership`(joined·left) | ✅ 일치 |
| `society.evaluation.completed` | ✅ **위에서 고침** |
| **`society.agent.consult`** | ❌ **둘 어긋난다 — 아래** |
| `society.recruitment` | **society가 발신하지 않는다.** 위반은 아니나 terra 지표가 서지 않는다 |

#### ① `consultedAt` — **terra가 `whitelist/1.2`를 아직 내지 않았다**

society는 `data.consultedAt`을 싣는데(`25ba3ca`) terra `whitelist.ts`는 **`WHITELIST_VERSION = 'whitelist/1.1'`**이고 `agent.consult`에 그 칸이 없다.

**약속은 terra 쪽에 있다** — [terra 3차 답변](https://github.com/hs9147/terra/blob/main/docs/work-order-answer-3.md): *"`consultedAt`은 **필드 추가이므로 화이트리스트 개정이다** … (→ `whitelist/1.2`)"*, 그리고 후속 표가 **`whitelist/1.2` 게시 시점을 *"consult 발신 구현 전"*으로 적었다.** **society는 발신을 구현했고 terra는 아직 내지 않았다.**

**terra 자기 문서 안에서도 갈라져 있다** — `catalog.ts`가 *"자문 시각은 `whitelist/1.2`의 `consultedAt`으로 들어온다"*고 적는데 `whitelist.ts`는 1.1이다.

#### ② `subject` — **C1에서 싣는데 terra는 금지한다**

| | |
|---|---|
| society | `row.party_id ? pid('party', row.party_id) : null` — **C1이면 파티 subject를 싣는다** |
| terra | `subject: 'forbidden'` · 근거 주석: *"파티에 속하지 않는 채널에서도 발생하므로 subject가 금지다"* |

→ **C1 자문은 전부 `SUBJECT_RULE`로 거부된다.**

**이것은 한쪽의 미이행이 아니라 합의가 없는 지점이다.** terra는 *"없을 수 있으므로 금지"*로 갔고 society는 *"있으면 싣는다"*로 갔다. **CloudEvents `subject`는 선택 필드이므로 "있으면 싣는다"도 성립한다.** 둘 중 하나로 정해야 한다 — **터라 2차 답변 R-3의 *"'선택'은 없다"*가 이 자리에도 적용되는지가 질문이다.**

→ **`agent.consult` 두 건은 society 단독으로 닫을 수 없다. terra에 질의한다.** 그 전까지 **자문 이벤트는 terra에 도달하지 않는다** — IR-1 리허설이 Outbox 저장까지만 확인했고 `agent.consult`는 발신되지 않았기 때문에 드러나지 않았다.

### 5.4 `G-8` 비-C1 채널의 부담 파티 — **완료**

**다중 소속이 확정되면서 "그 사람의 파티"가 유일하지 않게 됐다.** `channel.party_id`는 **C1에만** 붙으므로(`channel_party_only_c1`) C2·C3·C4에서는 부담 주체가 정해지지 않았다.

#### 규칙 — 기존 확정에서 도출했다

| # | 규칙 | 근거 |
|---|---|---|
| ① | **채널에 파티가 있으면 그 파티가 낸다**(C1). 다른 파티를 지정하면 **400** | 파티 채널의 자문은 그 파티의 것이다 |
| ② | **없으면 발의자가 명시한다. 미명시면 발의자의 솔로 파티** | `D-17(a)`(`sub`=호명자) + 개인=솔로 파티. **society가 소속 중에서 골라 주지 않는다** — 채널 맥락을 읽어 채우는 것이 되고 그것이 `G2`가 막은 동작이다 |
| ③ | **명시한 파티의 역할 보유자가 아니면 403** | 남의 파티에 비용을 떠넘길 수 없다 |

**②의 기본값이 개인 부담인 것이 안전한 쪽이다.**

#### 구현

| | |
|---|---|
| 스키마 | `013_consult_bearing_party` — `consult.bearing_party_id` |
| 표면 | `POST /channels/:id/consults`가 **`bearingPartyId`를 받고 응답에 실어 돌려준다.** 이어지는 턴은 열 때 정해진 값을 그대로 쓴다 |
| 예약 | **`createParty`가 역할 이름 `solo`를 거부한다** — 솔로 파티를 찾는 유일한 단서라 다인 파티가 같은 이름을 쓰면 기본값이 정해지지 않는다 |

**차감은 아직 없다**(`①-3` 뒤). **이 칸은 누가 낼 것인지를 먼저 못박는다** — 나중에 정하면 **이미 열린 자문의 부담 주체를 소급 배분**해야 한다(`D-21`이 계약 시점 확정을 요구한 것과 같은 논리).

#### 검증 — 4건 추가, 전 스위트 **90/90**

솔로 기본값 · 파티 채널이 그 파티를 쓰고 다른 파티 지정은 400 · 남의 파티는 403 · `solo` 예약.

### 5.6 `①-3` 원장 수신 4경로 — **받는 쪽을 세웠다**

**왕복 검증은 `B5`(Dex 서비스 계정 축) 뒤다.** 여기서 닫은 것은 **설계·스키마·단위 검증**이다.

#### 스키마 — 추가 전용이 요구를 낳는다 (`014`)

**잔고를 칸 하나에 두고 더하고 빼면 무슨 일이 있었는지가 사라진다.** 그러면 `S-2`가 요구하는 *"빠져나간 lot 그대로"*를 지킬 근거가 없어진다. 그래서 **잔고를 저장하지 않고 lot에서 계산한다.**

| 표 | |
|---|---|
| `credit_lot` | 발행된 묶음. `amount` · `expires_at`(12개월). **만료가 lot마다 다르므로 정수 하나로는 환원이 성립하지 않는다** |
| `credit_entry` | 원장. `kind`(`consume`\|`refund`) · `lot_id` · `session_id` · `idempotency_key`. **금액은 언제나 양수이고 방향은 `kind`가 말한다** — 부호로 말하면 합계 질의가 `kind`를 안 보고도 돌아 뜻이 다른 두 행이 조용히 섞인다 |
| `credit_legal_hold` | 파기 뒤 남는 가명 보존분 |

셋 다 append-only 트리거를 단다. 잔량 = `lot.amount − (Σconsume − Σrefund)`.

#### 네 경로

| # | 표면 | |
|---|---|---|
| `S-1` | `POST /ledger/consume` | `(issuer, subject)` → 참여자 → **솔로 파티**로 풀고 **가격표로** 금액을 정한다. **만료가 이른 lot부터** 쓰고 모자라면 `402`(원장에 아무것도 남지 않는다). 같은 멱등 키는 그때 것을 돌려준다 |
| `S-2` | `POST /ledger/refund` | `session_id`로 찾아 **빠져나간 lot 그대로** 되돌린다. 두 번 청해도 두 번 돌아가지 않는다 |
| `S-3` | `POST /ledger/erasure` | 원장을 가명으로 옮기고 신원 매핑·표시 이름을 없앤 뒤 `200` |
| `S-4` | `POST /ledger/purchase` | **수량만** 받아 lot을 만들고 만료를 붙인다 |

**만료가 이른 lot부터 쓰는 것이 요구다** — 늦은 것부터 쓰면 이른 것이 만료로 사라져 **사용자가 조용히 잃는다.**

**`S-3`에서 참여자 행 자체는 지우지 않는다.** 메시지·전이 증적이 그것을 참조하고 증적은 append-only다. 지우면 증적이 증적 구실을 못 한다. 끊는 것은 **`identity` 매핑과 표시 이름**이고, 그 시점부터 되돌아갈 길이 없다.

#### 가정 셋 — 표시해 둔다 (`IR-R1`)

| # | 가정 | 뒤집히면 |
|---|---|---|
| **가격표 값** | `quick=1` · `deep=5`. **계약으로 확인받은 숫자가 아니다** — 리허설 실측이 `quick`에 `-1`이었고 크레딧 부족 문안이 *"깊은 결정 5"*인 것을 읽었다. *"가격표가 society에 있다"*는 계약만 왔고 **숫자는 오지 않았다** | `SESSION_COST` 표 한 줄 |
| **`mode` 어휘** | `quick`·`deep` 둘. 모르는 `mode`에는 **값을 지어내지 않고 `400`** — 지어낸 값으로 찍은 차감은 되돌릴 근거가 없다 | 표에 항목 추가 |
| **수신 자격** | `LEDGER_INGEST_TOKEN` 공유 비밀. 발신 측 `TERRA_INGEST_TOKEN`과 같은 관례다. **없으면 `503`** — 설정을 빠뜨린 배포에 인증 없는 원장 표면이 서 있는 것보다 낫다 | `B5`가 서면 서비스 계정 토큰으로 |

#### `expire` 이관 절차 — **배치를 두지 않는다**

완료 기준이 부른 세 절차 중 마지막이다. **쓸어 담는 배치를 만들지 않는 것이 답이다.**

**만료된 lot에서는 차감이 일어날 수 없다**(`liveLots`가 거른다). 따라서 **만료 시점의 잔량이 곧 지금의 잔량**이고, *"언제 얼마가 만료됐는가"*는 이미 원장에서 나온다. 파생되는 값을 `credit_entry`에 또 적으면 **정본이 둘이 되어 반드시 어긋난다** — 배치가 늦게 돌거나 두 번 돌면 그 즉시 갈린다.

`GET /parties/:partyId/balance`가 `{ balance, expired, lots[] }`로 답한다. 만료된 lot은 **잔고에서 빠지되 사라지지 않는다.**

**여기 걸린 미결 하나는 society의 것이 아니다** — **만료된 lot으로 환원이 들어오면 그 크레딧은 되살아나지 않는다.** 계약이 *"빠져나간 lot 그대로"*이므로 그렇게 되는데, 사용자 쪽에서는 조용히 잃는 것이다. 새 lot을 만들면 계약이 막은 *"만료를 조용히 번다"*가 되므로 **society가 혼자 고를 수 없다** — [8차 질의서 `Q8-2`](work-order-inquiry-8.md).

### 5.7 고용 과금 — **완료** (`015`)

> **완료 기준**(IR-2 §3): 계약 단가만큼 파티 잔고가 줄고, **모자라면 고용이 시작되지 않는다**

**차감 단위를 자문과 가르지 않았다** — 파티가 유일한 소비 주체이므로 나갈 곳이 하나다. `ledger.spend()`를 `S-1`과 함께 쓴다.

| | |
|---|---|
| 단가 | `contract_ref.unit_price`(크레딧). **계약의 필수 항목**이나 종전 계약에는 없으므로 칸은 `null`을 허용하고 **고용을 여는 자리에서 거부**한다 — 값이 없는 채로 열리면 얼마를 받기로 했는지가 **사후에** 정해진다 |
| 원자성 | 고용 기록과 차감이 **같은 트랜잭션**이다. 나누면 잔고가 없는데 고용이 열려 있거나 그 반대인 상태가 생긴다. `402`가 올라오면 `employment` 삽입도 함께 되돌아간다 |
| 고정 | `employment.unit_price`를 따로 적는다 — 계약이 나중에 바뀌어도 **이 고용이 얼마에 열렸는지는 안 바뀐다** |
| 자격 | **`D-18`이 열려 있다.** 그때까지 **역할 보유자**로 둔다 — 파티의 비용을 쓰는 일이므로 파티에 속한 사람이라는 것이 가장 좁은 가정이다. 정해지면 이 한 줄이 Policy Gate 호출이 된다 |

**`D-21`이 정하는 것은 적립 비율과 비용 귀속이지 단가가 아니다.** 단가는 계약마다 당사자가 정하는 값이므로 지금 막히지 않는다.

### 5.8 `Evaluating → Settling`의 침묵 — **없앴다**

**막지 않고 기록한다.** 막으면 아무도 평가하지 않을 때 파티가 `Evaluating`에 갇히고 빠져나올 길이 없다 — 탈출구 없는 교착이 침묵보다 나쁘다.

전이할 때 방에 무슨 일이 있었는지를 남긴다.

| 상황 | 방에 남는 것 |
|---|---|
| 역할 보유자 2명 미만(솔로 포함) | `상호평가 대상이 아니다 — 역할 보유자가 2명 미만이다` |
| n≥2인데 제출 0건 | `상호평가 0/2명 제출` |
| 일부 제출 | `상호평가 1/2명 제출` |

**terra는 이미 본다** — `evaluatorCount`·`expectedCount` 두 수가 이벤트에 있다. 없던 것은 **방 안의 사람에게 보이는 기록**이었다.

### 5.5 `D-21`에 층이 하나 생겼다

`G-8`이 서면서 비용 귀속이 두 단이 된다.

```
① 어느 파티의 비용인가   ← G-8 (완료)
② 그 파티 안에서 공통인가 직접인가   ← D-21 (열림)
```

**①이 없으면 ②를 물을 수 없었다.** `D-21`을 여는 라운드에서 이 순서를 전제로 한다.
