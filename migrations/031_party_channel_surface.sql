-- **길드와 파티는 별도로 채널에 추가**(주관자 확정, 2026-08-28).
--
-- 길드 방(`C4`)과 파티 방(`C1`)은 다른 자리다. 종전에는 그 사람의 **모든**
-- 파티 카드가 길드 방 하나에 쏟아졌다 — 「모집단이 함께 보는 자리」에 남의
-- 파티 자료가 섞이고, 파티 방은 정작 자기 것을 못 봤다.
--
-- 파티 방이 자기 파티의 표면을 든다. 어느 파티인지는 방이 이미 안다
-- (`channel.party_id`) — 부르는 자리에서 함께 묻는다(`planner.ts`).
update channel
   set surface_ans_name = 'guild.watch.v1'
 where kind = 'C1' and surface_ans_name is null;
