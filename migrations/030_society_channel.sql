-- society 자신의 방 — **주관자 확정**: *"society 자체도 채널에 포함. society
-- 내에서 파티 선택, 에이전트 계약(스카웃 넷)"*.
--
-- **`C4`와 같은 모양이다.** 하나뿐이고 모두가 들어가며, 내용은 사람마다 다르다
-- (참여자별로 계획을 따로 세우므로 방이 하나여도 화면은 각자의 것이다).
--
-- **`C0`인 이유.** `C1`~`C4`는 이미 뜻이 있고(파티·파티 간·에이전트·길드),
-- 이 방은 그 넷보다 **앞**이다 — 여기서 파티가 생기고 사람이 차고 에이전트가
-- 계약된 뒤에야 나머지 방이 뜻을 갖는다. 번호가 그 순서를 말한다.
alter table channel drop constraint if exists channel_kind_check;
alter table channel add constraint channel_kind_check
  check (kind in ('C0', 'C1', 'C2', 'C3', 'C4'));

-- **하나만 만든다.** 이미 있으면 만들지 않는다 — 이 파일이 다시 돌아도 방이 늘지 않게.
insert into channel (id, kind, title)
select gen_random_uuid(), 'C0', 'society'
 where not exists (select 1 from channel where kind = 'C0');

-- 등재된 사람 전원. 신규 등록은 `register()`가 함께 넣는다(`directory.ts`).
insert into channel_member (channel_id, member_kind, member_ref)
select c.id, 'person', p.id::text
  from channel c
 cross join participant p
 where c.kind = 'C0' and p.kind = 'person'
on conflict (channel_id, member_ref) do nothing;
