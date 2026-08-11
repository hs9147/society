-- G-8 부담 파티 — 그 자문의 크레딧이 어느 파티에서 빠지는가.
--
-- 파티가 유일한 소비 주체이고 다중 소속이 가능하므로 "그 사람의 파티"가 유일하지
-- 않다. C1은 채널이 정하고(channel.party_id), 그 밖의 채널은 발의자가 명시하거나
-- 발의자의 솔로 파티가 낸다.
--
-- 차감은 아직 없다(①-3 원장 이관 뒤). 이 칸은 **누가 낼 것인지를 먼저 못박는다** —
-- 나중에 정하면 이미 열린 자문의 부담 주체를 소급해 정해야 한다.
alter table consult add column bearing_party_id uuid references party (id);

create index consult_bearing_party on consult (bearing_party_id);
