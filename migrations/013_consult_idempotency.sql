-- 창(IDEMPOTENCY_WINDOW_MS)의 관측 경로를 society 안에 둔다 (7차 답변 Q7-4).
--
-- 창은 생태계 계약이 아니라 게이트웨이의 내부 파라미터이므로 terra 이벤트를
-- 늘리지 않는다. 대신 여기 두 칸으로 자기 테이블에서 본다.
--
--   idempotency_key   실제로 나간 키. 같은 키를 가진 행이 둘이면 재생이 일어난
--                     것이고, 창이 제 몫을 한 것이다. 감사 증적이기도 하다
--   utterance_digest  sha256(발화). 창을 건너 같은 내용을 묶는 유일한 단서다 —
--                     키는 창 번호가 섞여 있어 창이 다르면 값이 달라진다
--
-- 발화 원문은 넣지 않는다. 이 두 칸으로 세는 것은 아래 둘이다.
--
--   창이 좁으면: 같은 (channel_id, initiator_ref, utterance_digest)가 짧은
--               간격 안에서 서로 다른 idempotency_key를 받은 횟수
--   창이 넓으면: 같은 idempotency_key를 가진 행들의 간격 분포
--
-- 이미 있는 행에는 없다 — 소급해 만들 수 없는 값이므로 null을 허용한다.

alter table consult add column idempotency_key text;
alter table consult add column utterance_digest text;

create index consult_utterance on consult (channel_id, initiator_ref, utterance_digest, created_at);
