-- `S⑪` 발행 통지의 멱등 — **재전송이 lot을 하나 더 만들지 않게 한다.**
--
-- 결제 통지는 chofam이 승인을 받은 뒤 보내는 것이라 **응답을 놓치면 다시
-- 보내야 하는 경로**다. 그런데 `grant`는 부를 때마다 새 lot을 만들었고,
-- 원장은 추가 전용이라 **잘못 선 lot을 합칠 수 없다.** 차감(`consume`)과
-- 환불(`refund`)은 각각 멱등을 갖췄는데 발행만 빠져 있었고, **돈이 걸린
-- 쪽이 빠져 있었다.**
--
-- `consume`은 유니크 제약 없이 파티 행 잠금으로 멱등을 지킨다 — 잔량을
-- 읽어야 해서 잠금이 **이미 필요했기** 때문이다. 발행은 잔량을 읽지 않으므로
-- 잠글 이유가 없다. **유니크 제약이 싸고, 격리 수준과 무관하게 성립한다.**
--
-- 기존 행은 전부 null이라 부분 유니크에 걸리지 않는다. 키를 보내지 않는
-- 호출자는 종전대로 동작한다 — **보내는 쪽만 보호받는다.**
alter table credit_lot add column idempotency_key text;

create unique index credit_lot_idempotency
  on credit_lot (idempotency_key) where idempotency_key is not null;
