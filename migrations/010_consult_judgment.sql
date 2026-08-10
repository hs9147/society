-- Q5-3 확정 반영 — `society.agent.consult`는 **판정 후** 발행한다
--
-- 종전에는 자문이 종단에 닿을 때 adopted: null로 바로 발행했다. 확정은 다르다
-- (terra 3차 답변 R3-6·R3-1):
--
--   C1        자문 후 **72시간 창** 안에 전이가 있었는지 판정하고 **1회** 발행.
--             adopted는 true/false이며 봉투 time은 판정 시점, 자문 시각은
--             data.consultedAt에 싣는다
--   C2~C4     판정 대상이 아니다. 즉시 발행하고 adopted는 null
--
-- 따라서 `null`의 뜻은 **"대상 밖" 하나뿐**이다. "시간 창 미경과"라는 상태는
-- 존재하지 않는다 — 발행이 판정 후라면 미경과 봉투는 나갈 수 없다.

alter table consult add column emitted_at timestamptz;

create index consult_awaiting_judgment on consult (created_at) where emitted_at is null;

-- `skill` 방언(afo)은 호출 키를 함께 저장해야 이어지는 턴에서 같은 skill을 부른다
alter table consult add column skill text;
