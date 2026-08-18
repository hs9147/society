-- *"고용 계약을 하고 견적서를 묶는다"* (주관자) — **순서가 있다.**
--
-- `020`은 견적서를 `contract_ref`의 칸으로 두어 **계약 등록과 동시에만** 실을 수
-- 있었다. 그런데 `contract_ref`는 추가 전용이라 **나중에 묶는 길이 아예 없었다.**
--
-- 실제 순서는 이렇다. **견적서를 내는 쪽은 에이전트다**(*"가격은 에이전트에
-- 등재"*) — 계약이 서기 전에는 무엇에 대한 견적인지가 없다.
--
--   고용 계약을 만든다  →  에이전트가 견적서를 낸다  →  묶는다  →  전원 확인  →  고용 개시
--
-- **묶기를 별도 행으로 둔다.** 그러면 추가 전용이 그대로 유지되면서 순서가
-- 표현되고, **누가 언제 묶었는지가 남는다** — 칸으로 두면 보이지 않던 것이다.
--
-- **"계약 없는 견적서"는 외래 키가 막고, "견적서 하나"는 기본 키가 막는다.**
-- `020`에서 같은 행을 고른 이유(*"세트가 코드에서 지켜져야 한다"*)는 이 둘로
-- 그대로 지켜진다 — **막지 못하는 것은 "아직 안 묶인 계약"뿐이고, 그것이
-- 의도된 중간 상태다.**
create table contract_quote (
  contract_id uuid primary key references contract_ref (id),
  quote_ref text not null,
  quote_hash text not null,
  bound_by text not null,
  bound_at timestamptz not null default now()
);

create trigger contract_quote_append_only before update or delete on contract_quote
for each statement
execute function append_only ();

-- `020`의 칸을 지운다. 두 자리에 같은 사실을 두면 반드시 어긋난다.
-- 아직 운영 데이터가 없어 옮길 것이 없다.
alter table contract_ref drop constraint contract_quote_pair;
alter table contract_ref drop column quote_ref;
alter table contract_ref drop column quote_hash;
