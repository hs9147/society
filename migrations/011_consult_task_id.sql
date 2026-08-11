-- task_id의 발급자가 바뀌었다 — society가 만들던 값이 상대가 발급한 값이 됐다
-- (리허설이 잡은 결함 ①). 남의 식별자를 내 식별자용 칸에 넣고 있으므로 칸을 고친다.
--
-- ① uuid → text: A2A Task id는 불투명 문자열이다. 상대 셋이 지금 uuid를 주더라도
--    그것은 셋의 현재 구현이지 계약이 아니다. uuid가 아닌 id가 오면 22P02가
--    나는데, 그 시점은 왕복이 이미 끝난 뒤다 — 상대는 일을 했고(ethos는 크레딧을
--    썼고) society만 응답을 잃는다.
-- ② 전역 unique → (agent_ans_name, task_id): 상대마다 id 공간이 따로다.
--    afo와 ethos가 같은 문자열을 발급하는 것을 막을 근거가 없고, 막아야 할
--    이유도 없다. 한 상대 안에서 한 세션이라는 뜻만 남긴다.

alter table consult alter column task_id type text;

alter table consult drop constraint consult_task_id_key;

alter table consult add constraint consult_agent_task unique (agent_ans_name, task_id);
