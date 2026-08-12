-- 고용 과금 (IR-2 §3) — `registry.ts`가 *"고용·과금은 만들지 않는다"*로
-- 비워 둔 자리에 선다.
--
-- **차감 단위를 자문과 가르지 않는다.** 파티가 유일한 소비 주체이므로 나갈
-- 곳이 하나다 — `credit_entry`가 그대로 쓰인다.

-- 단가는 계약의 필수 항목이다(IR-2 §3). 다만 종전 계약에는 없으므로 칸은
-- null을 허용하고, **고용을 여는 자리에서 없으면 거부한다** — 값이 없는 채로
-- 고용이 열리면 얼마를 받기로 했는지가 사후에 정해진다.
alter table contract_ref add column unit_price integer check (unit_price > 0);

-- 누구를 어느 계약으로 들였는가. 차감과 같은 트랜잭션에서 선다 —
-- 그래야 "모자라면 고용이 시작되지 않는다"가 성립한다.
create table employment (
  id uuid primary key,
  party_id uuid not null references party (id),
  -- 에이전트도 Directory 참여자다 (D-10)
  agent_ref text not null,
  contract_id uuid not null references contract_ref (id),
  -- 계약이 나중에 바뀌어도 이 고용이 얼마에 열렸는지는 안 바뀐다
  unit_price integer not null check (unit_price > 0),
  started_by text not null,
  started_at timestamptz not null default now(),
  -- 같은 계약으로 같은 에이전트를 두 번 들이지 않는다
  unique (contract_id, agent_ref)
);

create index employment_party on employment (party_id, started_at);

create trigger employment_agent_in_directory before insert on employment
for each row
execute function require_participant ('agent_ref');

create trigger employment_append_only before update or delete on employment
for each statement
execute function append_only ();
