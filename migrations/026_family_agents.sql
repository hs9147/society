-- 가족 에이전트를 Directory에 세운다 — **넣는 절차가 어디에도 없었다.**
--
-- 배정은 chofam이 한다([카드 규격 §8](../../chofam/docs/agent-card-spec.md)) —
-- *"ANS 이름 배정 … 등재 주체는 chofam이다"*. society는 그 이름을 받아 참여자로
-- 세울 뿐이고, 이 파일이 그 자리다.
--
-- **셋인 이유.**
--
--   terra   메뉴에 없다 — `I-6`(개인 식별 지표 미산출)을 해석할 일을 만들지 않는다.
--           파티 경로에만 있고 Outbox로 **받기만** 한다([생태 지도 §개인/파티 경로]).
--   guild   **참가자가 아니다** — *"길드는 앱 및 기능 이름이지 참가자가 아니다"*
--           (주관자 확정, `messaging.ts`). 길드의 자리는 `C4`이고 그 유형은
--           **여는 경로가 아직 없다**(`G-5`). 여기 넣으면 `C3` 방이 생겨 버린다.
--
-- 남는 셋이 `AGENT_ENDPOINTS`와 정확히 같다. **우연이 아니라 같은 사실의 두 표기다** —
-- society가 A2A로 부르는 상대가 곧 사람이 방을 갖는 상대다.
--
-- **이름은 카드가 말한 것을 쓴다.** `name` 필드를 실측해 옮겼다(`Ethos Decision` ·
-- `Mentor Agent` · `AFO`). 한글 이름을 여기서 짓지 않는다 — **표면이 사용자 언어를
-- 만들지 않는다**(`V-4`). 방 안의 제목(«오늘의 질문» 등)은 각 에이전트가 낸다.
--
-- **`trust_tier`는 `domain`이다.** `system`은 society 자신의 자리이고, 가족 에이전트는
-- 각자의 도메인을 든다. 기존에 등재돼 있던 에이전트도 전부 `domain`이었다.
--
-- **멱등하다.** `ans_name`이 유니크이므로 다시 돌려도 늘지 않는다.
insert into participant (id, kind, display_name, ans_name, trust_tier)
values
  (gen_random_uuid(), 'agent', 'Ethos Decision', 'ethos.decision.v1',   'domain'),
  (gen_random_uuid(), 'agent', 'Mentor Agent',   'mentor.knowledge.v1', 'domain'),
  (gen_random_uuid(), 'agent', 'AFO',            'afo.finance.v1',      'domain')
on conflict (ans_name) do nothing;

-- 등재 시점에 이미 있던 사람에게도 방을 연다 — `025`와 같은 본문이다.
-- 신규 등록은 `register()`가 함께 열지만(`directory.ts`), **이 마이그레이션으로
-- 늘어난 에이전트는 그 경로를 타지 않는다.**
--
-- **`materialized`가 필요하다** — `gen_random_uuid()`는 volatile이라 CTE를 두 번
-- 참조하면 채널과 구성원이 서로 다른 id를 받을 수 있다(025와 같은 이유).
with missing as materialized (
  select person.id as person_id,
         agent.id as agent_id,
         gen_random_uuid() as channel_id
    from participant person
    cross join participant agent
   where person.kind = 'person'
     and agent.kind = 'agent'
     and not exists (
       select 1
         from channel c
         join channel_member mp
           on mp.channel_id = c.id and mp.member_kind = 'person'
          and mp.member_ref = person.id::text and mp.left_at is null
         join channel_member ma
           on ma.channel_id = c.id and ma.member_kind = 'agent'
          and ma.member_ref = agent.id::text and ma.left_at is null
        where c.kind = 'C3'
     )
),
opened as (
  insert into channel (id, kind)
  select channel_id, 'C3' from missing
)
insert into channel_member (channel_id, member_kind, member_ref)
select channel_id, 'person', person_id::text from missing
 union all
select channel_id, 'agent', agent_id::text from missing;
