-- `IR-9` ① — **`(에이전트, mode)` 가격표.** 주관자 확정 *"가격은 에이전트에 등재"*.
--
-- 종전에는 `SESSION_COST`가 코드 안의 전역 표 하나였다. **가격이 *"호출 원가 +
-- 운영 비용 배분 + 이윤"*으로 계산되기로 하면서 그것이 성립하지 않는다** —
-- 호출 원가는 에이전트마다 다르다.
--
-- **참여자에 딸린 칸이 아니라 표다.** 총괄이 짚은 그대로다: `(에이전트, mode)`는
-- 속성이 아니라 **자기 이력을 갖는 것**이고, `R-3`(가격이 바뀌는 절차)이 그 위에
-- 온다. 칸으로 뒀으면 모드가 사라지고 이력을 걸 자리도 없다.
--
-- **`unit_price`는 팸이다**(`AP-4`). 정수이고 소수를 두지 않는다 — 표기가 초팸일
-- 뿐 저장 단위는 하나다.
create table agent_price (
  agent_ref uuid not null references participant (id),
  -- society의 가격표 어휘다. `SESSION_COST`의 키와 같은 자리이며 terra 계약이
  -- 아니므로 열거를 걸지 않는다 — 새 모드는 행을 더하는 것으로 열린다
  mode text not null,
  unit_price integer not null check (unit_price > 0),
  -- 발급자의 `subject`다. 참여자 id가 아니다 — 운영자는 Directory 연결을
  -- 요구받지 않으므로(`requireOperator`) 참여자로 풀면 등재를 못 한다
  registered_by text not null,
  registered_at timestamptz not null default now(),
  primary key (agent_ref, mode)
);

-- **`kind = 'agent'`는 여기서 막지 않는다.** 외래 키는 존재만 보고
-- `require_participant`도 종류를 보지 않는다 — 둘 다 사람 id를 통과시킨다.
--
-- **막는 자리는 읽는 곳이다.** `consume`의 조회가 `participant.kind = 'agent'`로
-- 좁히므로 **사람에게 붙은 가격 행은 절대 쓰이지 않는다.** 저장을 막는 것보다
-- 좁은 자리이고, 과금은 **에이전트로 불린 몫**만이라는 경계(주관자 확정)가
-- 지켜지는 곳도 거기다 — mentor 구독과 ethos 크레딧은 자체 앱 사용자용이다.
