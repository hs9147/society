-- S-6 Directory — 참여자 소유. 에이전트는 참여자의 한 종류다
-- 별도의 에이전트 레지스트리를 두지 않는다 (D-10)

create table participant (
  id uuid primary key,
  kind text not null check (kind in ('person', 'agent')),
  display_name text not null,
  -- 소속과 프로파일은 색인일 뿐이다. 상세 데이터는 회원 저장소에 있다 (I-2)
  org_ref text,
  profile_ref text,
  -- 에이전트만 갖는 것. ANS 이름으로 endpoint를 푼다 —
  -- Agent Card URL·endpoint는 Directory가 보유하지 않는다 (결정서 v1.2 §9.3-2)
  ans_name text unique,
  -- 값 어휘는 slime 계약을 따른다. 확정 전까지 제약을 걸지 않는다
  trust_tier text,
  created_at timestamptz not null default now(),
  constraint participant_agent_fields check (
    (kind = 'agent') = (ans_name is not null and trust_tier is not null)
  )
);

create index participant_kind on participant (kind);
