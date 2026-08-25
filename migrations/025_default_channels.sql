-- 기본 채널 소급 — 사람 × 에이전트 조합 중 `C3`가 없는 자리를 채운다.
--
-- 신규 등록은 `register()`가 함께 연다(`directory.ts`). 이 파일은 **그 전에 등록된
-- 사람**과, **등록 시점에 없던 에이전트**를 위한 것이다.
--
-- **멱등하다.** `not exists`로 이미 있는 짝을 건너뛰므로, 에이전트를 새로 등재한 뒤
-- 이 본문을 그대로 다시 돌리면 그 에이전트 채널만 생긴다 — 배포 문서가 그렇게 안내한다.
--
-- **`materialized`가 필요하다.** `gen_random_uuid()`는 volatile이라 CTE를 두 번
-- 참조하면 채널과 구성원이 서로 다른 id를 받을 수 있다. 한 번만 평가하도록 못 박는다.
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
