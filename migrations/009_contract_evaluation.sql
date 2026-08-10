-- S-10 Contract Registry · Reputation (종전 범위)
--
-- 고용·과금은 만들지 않는다. 확정 결정서 §6·개발 기획서 §9·지시서 §4가
-- 비추진으로 두고 있고, 3차 답변 Q3-1이 채널 에이전트 §5·§6을 확정이 아니라
-- 조건부 구상으로 판정했다.

-- 계약 문서의 **참조·해시만** 갖는다. 원본은 보관하지 않고(I-2),
-- 체결을 실행하지 않는다(I-4, 아키텍처 §3).
create table contract_ref (
  id uuid primary key,
  party_id uuid not null references party (id),
  document_ref text not null,
  document_hash text not null,
  created_at timestamptz not null default now()
);

create index contract_ref_party on contract_ref (party_id, created_at);

-- 서명 상태는 별도로 저장하지 않는다. D-9가 체결 확인을 "채널 내 참여자별
-- 명시적 확인"으로 정했고 그 기록이 party_confirmation이다 — 여기에 또 두면
-- 정본이 둘이 되어 반드시 어긋난다.

create table evaluation (
  id uuid primary key,
  party_id uuid not null references party (id),
  evaluator_ref text not null,
  subject_ref text not null,
  score integer not null check (score between 1 and 5),
  created_at timestamptz not null default now(),
  -- 한 사람이 같은 상대를 두 번 평가하지 않는다
  unique (party_id, evaluator_ref, subject_ref),
  constraint evaluation_not_self check (evaluator_ref <> subject_ref)
);

create index evaluation_subject on evaluation (subject_ref);

-- 평가도 감사 증적이다
create trigger evaluation_append_only before update or delete on evaluation
for each statement
execute function append_only ();

create trigger contract_ref_append_only before update or delete on contract_ref
for each statement
execute function append_only ();
