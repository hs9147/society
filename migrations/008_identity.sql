-- S-5a 인증 + Directory↔채널 참여자 연결
--
-- D-2 확정: 독립 발급자(Dex)가 토큰을 내고, 각 제품이 (issuer, sub) → user_id
-- 매핑을 보유한다. **society Directory는 프로필 색인이지 IdP가 아니다.**

create table identity (
  issuer text not null,
  subject text not null,
  -- society의 user_id는 Directory 참여자다. 별도 사용자 테이블을 두지 않는다
  participant_id uuid not null references participant (id),
  linked_at timestamptz not null default now(),
  primary key (issuer, subject)
);

create unique index identity_participant on identity (participant_id);

-- 전이를 누가 일으켰는가. 증적이 증적 구실을 하려면 주체가 남아야 한다
alter table transition_event add column actor_ref text;

-- Directory에 없는 참여자는 채널에 들어오지 못한다.
-- 응용 계층에서만 막으면 우회 경로가 생기므로 여기서도 막는다.
-- 볼 컬럼 이름을 트리거 인자로 받는다. NEW를 직접 참조하면 그 컬럼이 없는
-- 테이블에서 파싱 단계에 걸리므로 jsonb로 읽는다
create function require_participant () returns trigger language plpgsql as $$
declare
  ref text;
begin
  ref := to_jsonb(new) ->> tg_argv[0];
  if ref is null then
    return new;
  end if;
  if not exists (select 1 from participant where id::text = ref) then
    raise exception 'Directory에 없는 참여자다: %', ref;
  end if;
  return new;
end;
$$;

create trigger channel_member_in_directory before insert or update on channel_member
for each row
execute function require_participant ('member_ref');

create trigger message_author_in_directory before insert on message
for each row
execute function require_participant ('author_ref');
