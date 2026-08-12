-- 9차 답변 `Q9-3` — **스키마가 `D-9`를 절반만 구현하고 있었다.**
--
-- `D-9`는 확인 기록을 *"계약의 정본"*으로 정했는데, 확인에 계약 축이 없어
-- 사람당 파티당 한 번이고 영구였다. 그것을 고용이 보면 확인하는 것은
-- "이 계약을 확인했는가"가 아니라 "이 사람이 이 파티에서 언젠가 무언가를
-- 확인했는가"가 된다 — **막는 시늉이고, 안 막는 것보다 나쁘다.**

-- ⓑ 계약이 어느 에이전트를 들이는 계약인지. 없으면 전원이 확인한 계약 하나로
--   아무도 확인하지 않은 에이전트를 들일 수 있다.
--   **null이면 파티 자신의 계약이다** — 고용 계약이 아니다.
alter table contract_ref add column agent_ref text;

create trigger contract_agent_in_directory before insert or update on contract_ref
for each row
execute function require_participant ('agent_ref');

-- 에이전트가 계약에서 나오므로 고용은 계약당 하나다. 종전 (contract_id,
-- agent_ref)는 한 계약에 여러 에이전트를 허용하던 자리다
alter table employment drop constraint employment_contract_id_agent_ref_key;
alter table employment add constraint employment_contract unique (contract_id);

-- ⓐ 확인에 계약 축.
--
-- **null을 남긴다** — 종전의 파티 단위 체결 확인(`Contracting → Executing`의
-- 게이트가 보는 것)이 그 자리다. 가리킬 계약 없이 한 확인을 계약 확인으로
-- 바꿔 읽으면 없는 승인을 있다고 하는 것이 된다.
--
-- `nulls not distinct` — 같은 사람이 파티 단위 확인을 두 번 남기지 않는다.
alter table party_confirmation drop constraint party_confirmation_pkey;
alter table party_confirmation add column contract_id uuid references contract_ref (id);

create unique index party_confirmation_key
  on party_confirmation (party_id, participant_ref, contract_id) nulls not distinct;

create index party_confirmation_contract on party_confirmation (contract_id)
  where contract_id is not null;
