-- S⑨ 적립 — **개인에서 파티로 옮기는 연산이 없었다.**
--
--   구입 ──▶ [개인 잔고] ──적립──▶ [파티 잔고] ──지급──▶ 에이전트
--             발행 통지 S-4        ← 여기 →      spend / hire
--
-- 발행 통지가 `(issuer, subject)`를 사람으로 풀어 **솔로 파티에** lot을 달았고,
-- 다인 파티에 크레딧이 들어갈 경로는 없었다. 그래서 **다인 파티는 고용도
-- 세션도 시작할 수 없었다** — 시험이 raw insert로 우회하고 있던 자리다.

-- 적립은 소비가 아니다. 세 번째 방향이 필요하다 — `consume`으로 적으면
-- 소비 지표가 이동을 소비로 세고, `refund(sessionId)`의 뜻도 흐려진다.
alter table credit_entry drop constraint credit_entry_kind_check;
alter table credit_entry add constraint credit_entry_kind_check
  check (kind in ('consume', 'refund', 'accrue'));

-- **새 lot을 만들되 원래 lot을 가리킨다.**
--
-- 원장은 추가 전용이라 lot의 `party_id`를 고쳐 옮길 수 없고, 고칠 수 있어도
-- lot 전체가 통째로 움직여 "나눠 옮긴다"가 안 된다. 그래서 옮긴 몫만큼 자lot을
-- 세우고 **만료일은 원래 것을 그대로 물려받는다** — 옮겼다고 유효기간이 늘면
-- **적립이 만료를 우회하는 통로**가 된다.
alter table credit_lot add column origin_lot_id uuid references credit_lot (id);

create index credit_lot_origin on credit_lot (origin_lot_id) where origin_lot_id is not null;
