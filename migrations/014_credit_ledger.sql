-- ①-3 크레딧 원장 — society가 받는 쪽이다 (IR-2 §2).
--
-- **원장은 추가 전용이다.** 잔고를 칸 하나에 두고 더하고 빼면 무슨 일이
-- 있었는지가 사라지고, 그러면 환원이 "빠져나간 lot 그대로"를 못 지킨다.
-- 잔고는 저장하지 않고 lot에서 계산한다.
--
-- **파티가 잔고 소유자다** — 참여자가 아니다. 개인은 솔로 파티이므로
-- (issuer, subject) → participant → 솔로 파티로 풀어 여기 닿는다.

-- 발행된 크레딧 묶음. 만료가 lot마다 다르므로 정수 하나로는 환원이 성립하지 않는다
create table credit_lot (
  id uuid primary key,
  party_id uuid not null references party (id),
  amount integer not null check (amount > 0),
  -- 12개월. chofam이 수량만 주므로 만료는 society가 붙인다 (금액은 보지 않는다)
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index credit_lot_party on credit_lot (party_id, expires_at);

-- 원장 자체. 한 번 쓰면 고치지 않는다
create table credit_entry (
  id uuid primary key,
  party_id uuid not null references party (id),
  -- 어느 묶음에서 나갔는가. 환원이 그 묶음으로 되돌아가는 유일한 근거다
  lot_id uuid not null references credit_lot (id),
  kind text not null check (kind in ('consume', 'refund')),
  -- 언제나 양수다. 방향은 kind가 말한다 — 부호로 말하면 합계 질의가 kind를
  -- 안 보고도 돌아 버려서, 뜻이 다른 두 행이 조용히 섞인다
  amount integer not null check (amount > 0),
  -- 차감과 환원을 잇는 키. ethos는 session_id로 환원을 청한다 (금액을 주지 않는다)
  session_id text,
  -- ethos가 준 멱등 키 하나. lot 분할은 society 안의 일이므로 여러 행이 같은 키를
  -- 공유한다 — 그래서 unique가 아니다
  idempotency_key text,
  reason text,
  created_at timestamptz not null default now()
);

create index credit_entry_lot on credit_entry (lot_id);
create index credit_entry_session on credit_entry (session_id) where session_id is not null;
-- 같은 키가 다시 오면 그때 만든 행들을 그대로 돌려준다
create index credit_entry_key on credit_entry (idempotency_key) where idempotency_key is not null;

create trigger credit_lot_append_only before update or delete on credit_lot
for each statement
execute function append_only ();

create trigger credit_entry_append_only before update or delete on credit_entry
for each statement
execute function append_only ();

-- 파기 통지(S-3) — 원장은 법정 보존 대상이고 신원은 지워야 한다.
-- 가명으로 옮겨 두면 보존은 남고 사람으로 되돌아갈 길은 끊긴다.
-- pepper는 순환하지 않으므로 같은 pid는 계속 같은 pid이나, 매핑이 사라지면
-- 그 시점부터 복원이 불가능하다 (업무지시서 S-4 가명 취급).
create table credit_legal_hold (
  id uuid primary key,
  party_pid text not null,
  kind text not null,
  amount integer not null,
  occurred_at timestamptz not null,
  held_at timestamptz not null default now()
);

create index credit_legal_hold_party on credit_legal_hold (party_pid);

create trigger credit_legal_hold_append_only before update or delete on credit_legal_hold
for each statement
execute function append_only ();
