-- 9차 답변 `Q9-1` — **적립자는 `credit_lot`에 남는다.**
--
-- ②(적립분 소비가 공통 비용인가 직접 비용인가)는 **공통 비용**으로 확정됐고
-- 그래서 `credit_entry`에는 사람이 필요 없다 — 소비의 귀속이 파티이고, 사람이
-- 필요할 때는 `lot_id`가 이미 그리로 데려간다.
--
-- **적립자는 그 결정과 무관하게 필요하다.** afo 입력 계약이
-- `CreditLot { lotRef, participantPid, credits, unitPrice, expired }`로 이미
-- 선언하고, 적립 비율 제안이 *"누가 얼마를 넣었는가"* 위에 선다.
--
-- **적립 시점에만 알 수 있고 사후에 복원되지 않는다** — 그래서 지금 넣는다.
-- 종전 행에는 없다. 발행 통지가 `(issuer, subject)`를 이미 사람으로 풀고 있어
-- 앞으로는 그 값이 그대로 실린다.
alter table credit_lot add column accrued_by text;

create trigger credit_lot_accruer_in_directory before insert on credit_lot
for each row
execute function require_participant ('accrued_by');

create index credit_lot_accruer on credit_lot (accrued_by) where accrued_by is not null;
