-- S-3 Party Service — 파티 생애주기 상태 기계 (아키텍처 §4)

create table party (
  id uuid primary key,
  state text not null check (
    state in (
      'Draft', 'Recruiting', 'Contracting', 'Executing',
      'Delivered', 'Evaluating', 'Settling', 'Completed', 'Cancelled'
    )
  ),
  created_at timestamptz not null default now()
);

-- C1 채널은 파티와 1:1 대응한다 (개발 기획서 §3)
alter table channel add constraint channel_party_fk foreign key (party_id) references party (id);

create table party_role (
  party_id uuid not null references party (id),
  role_key text not null,
  filled_by text,
  primary key (party_id, role_key)
);

-- Contracting → Executing은 참여자별 명시적 확인을 요구한다 (D-9)
-- 외부 전자서명 연동은 비추진이다
create table party_confirmation (
  party_id uuid not null references party (id),
  participant_ref text not null,
  confirmed_at timestamptz not null default now(),
  primary key (party_id, participant_ref)
);

create table transition_event (
  id uuid primary key,
  party_id uuid not null references party (id),
  from_state text not null,
  to_state text not null,
  -- 정산 확인 등 증적은 참조·해시만 담는다. 원본은 보관하지 않는다 (I-2)
  evidence_ref text,
  evidence_hash text,
  -- 전이 1건 ↔ 시스템 메시지 1건 (아키텍처 §5)
  message_id uuid not null unique references message (id),
  occurred_at timestamptz not null default now(),
  constraint transition_evidence_pair
    check ((evidence_ref is null) = (evidence_hash is null))
);

create index transition_event_party on transition_event (party_id, occurred_at);

-- 전이 증적과 체결 확인도 append-only 감사 증적이다 (아키텍처 §5, F1)
-- 001의 message 전용 함수를 세 테이블이 함께 쓰는 형태로 일반화한다
create function append_only () returns trigger language plpgsql as $$
begin
  raise exception '%는 append-only다 — % 불가', tg_table_name, tg_op;
end;
$$;

drop trigger message_append_only on message;

drop function message_append_only ();

create trigger message_append_only before update or delete on message
for each statement
execute function append_only ();

create trigger transition_event_append_only before update or delete on transition_event
for each statement
execute function append_only ();

create trigger party_confirmation_append_only before update or delete on party_confirmation
for each statement
execute function append_only ();
