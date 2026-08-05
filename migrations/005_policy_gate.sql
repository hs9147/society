-- S-8 Policy Gate — society가 소유하는 결정적 규칙의 판정 기록
-- ethos에 위임하지 않는다. ethos는 판정 반환 엔드포인트 자체가 없다 (D-5)

create table gate_decision (
  id uuid primary key,
  party_id uuid not null references party (id),
  from_state text not null,
  to_state text not null,
  -- 규칙은 버전 관리된다 (아키텍처 §3)
  rule_version text not null,
  allowed boolean not null,
  -- 규칙별 판정 결과. 거부 사유가 여기 남는다
  findings jsonb not null,
  decided_at timestamptz not null default now()
);

create index gate_decision_party on gate_decision (party_id, decided_at);

-- 판정 기록도 감사 증적이다
create trigger gate_decision_append_only before update or delete on gate_decision
for each statement
execute function append_only ();
