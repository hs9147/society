-- S-7 Agent Gateway — C3 자문의 요청-응답 (아키텍처 §3)

create table consult (
  id uuid primary key,
  channel_id uuid not null references channel (id),
  -- 호명한 사람. 재시도는 이 사람만 할 수 있다 (ethos 의무 2)
  initiator_ref text not null,
  agent_ans_name text not null,
  -- A2A Task. 재시도해도 유지된다 — 상대의 idempotency-key다
  task_id uuid not null unique,
  state text not null check (
    state in ('working', 'input-required', 'completed', 'failed', 'safety-limited')
  ),
  -- 상대가 카드·응답으로 알려 준 값. society가 만들지 않는다
  agent_id text,
  agent_version text,
  -- 자문 이후 전이가 진행됐는지의 불리언. 판정 시점 전에는 null
  adopted boolean,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index consult_channel on consult (channel_id, created_at);

-- 요청-응답 로그가 Gateway의 감사 증적이다.
-- 실제로 나간 페이로드를 그대로 남긴다 — mentor 요청에 참여자 식별자가
-- 없다는 것은 이 로그로 확인된다.
create table consult_exchange (
  id uuid primary key,
  consult_id uuid not null references consult (id),
  direction text not null check (direction in ('request', 'response')),
  payload jsonb not null,
  at timestamptz not null default now()
);

create index consult_exchange_consult on consult_exchange (consult_id, at);

create trigger consult_exchange_append_only before update or delete on consult_exchange
for each statement
execute function append_only ();
