-- S-2 Messaging Service — C1 채널·메시지
-- 아키텍처 §5의 CHANNEL · CHANNEL_MEMBER · MESSAGE

create table channel (
  id uuid primary key,
  kind text not null check (kind in ('C1', 'C2', 'C3', 'C4')),
  -- 파티 참조는 0..1 — C1만 파티와 1:1 대응한다 (아키텍처 검토 4)
  party_id uuid unique,
  created_at timestamptz not null default now(),
  constraint channel_party_only_c1 check (party_id is null or kind = 'C1')
);

create table channel_member (
  channel_id uuid not null references channel (id),
  -- 사람(Directory) 또는 에이전트 참조
  member_kind text not null check (member_kind in ('person', 'agent')),
  member_ref text not null,
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  primary key (channel_id, member_ref)
);

create table message (
  seq bigserial primary key,
  id uuid not null unique,
  channel_id uuid not null references channel (id),
  author_kind text not null check (author_kind in ('user', 'system', 'agent')),
  author_ref text,
  body text not null,
  -- 시스템 메시지는 상태 전이·참여자 변동을 구분 표기한다
  system_event text check (system_event in ('membership', 'transition')),
  -- 파일은 참조·해시만. 원본은 원 저장소에 둔다 (아키텍처 I-2)
  -- 원본 바이트를 담는 컬럼을 두지 않는다
  file_ref text,
  file_hash text,
  created_at timestamptz not null default now(),
  constraint message_file_pair check ((file_ref is null) = (file_hash is null)),
  constraint message_system_event_requires_system
    check (system_event is null or author_kind = 'system'),
  constraint message_author_ref_required
    check (author_kind = 'system' or author_ref is not null)
);

create index message_channel_seq on message (channel_id, seq);

-- MESSAGE는 append-only다 (아키텍처 §5, 개발 기획서 F1)
create function message_append_only () returns trigger language plpgsql as $$
begin
  raise exception 'message는 append-only다 — % 불가', tg_op;
end;
$$;

create trigger message_append_only before update or delete on message
for each statement
execute function message_append_only ();
