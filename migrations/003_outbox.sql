-- S-4 Outbox + F5a — terra로 나가는 이벤트 발신
-- 전이 기록과 Outbox 적재가 같은 트랜잭션에 들어간다 (아키텍처 §3, D-3)

create table outbox (
  -- CloudEvents 봉투의 id이자 멱등 키. UUID v7 — 시간 정렬성이 요구다
  id uuid primary key,
  type text not null check (
    type in (
      'society.party.transition',
      'society.party.membership',
      'society.recruitment',
      'society.evaluation.completed',
      'society.agent.consult'
    )
  ),
  subject text,
  time timestamptz not null default now(),
  data jsonb not null,
  -- rejected는 영구 실패 큐다 — terra의 거부는 재시도하지 않는다
  status text not null default 'pending' check (status in ('pending', 'sent', 'rejected')),
  attempts integer not null default 0,
  last_error text,
  sent_at timestamptz
);

-- 발신 순서는 id 순서다 (UUID v7이므로 시간 순서와 일치한다)
create index outbox_pending on outbox (id) where status = 'pending';
