-- 길드 네트워크 채널(`C4`) 하나 — **작품 목록.**
--
-- `C4`는 유형만 선언돼 있고 **여는 경로가 없었다**(`G-5`). 여기서 연다.
--
-- **하나뿐이고 모두가 들어간다.** 길드는 *"지속하는 커뮤니티"*이자
-- *"파티 형성이 일어나는 **모집단**"*이다(주관자 회신 §14.2). 사람마다 방을 따로
-- 두면 그것은 모집단이 아니라 개인 서랍이다. `C3`가 «나와 그 에이전트»인 것과
-- 갈리는 지점이 여기다.
--
-- **길드는 참가자가 아니다** — *"길드는 앱 및 기능 이름이지 참가자가 아니다"*
-- (주관자 확정). 그래서 이 방에는 에이전트 구성원이 없다. `C3`처럼 상대가 있는
-- 방이 아니라 **모두가 있는 방**이다.
--
-- **«저작권 등록»이 아니라 «작품 목록»이다.** a_guild의 `§3.3 제외 범위`가
-- *"공식 저작권 등록 또는 소유권 보장"*을 명시적으로 제외했고, 아키텍처 원칙 6도
-- *"자체 기록을 공식 저작권 등록 또는 법적 소유권 증명으로 표현하지 않는다"*고
-- 적었다. **이름이 보증을 약속하지 않게 한다.**

-- 방에 자기 이름을 둔다. 종전에는 이름이 `party.title`에서만 왔고, 그래서 파티가
-- 없는 방은 **이름을 못 내 조각조차 나오지 않았다**(`planner.ts` — *"이름 없는 빈
-- 상자는 아무것도 말하지 않으면서 자리만 차지한다"*).
alter table channel add column if not exists title text;

-- **하나만 만든다.** 이미 있으면 만들지 않는다 — 이 파일이 다시 돌아도 방이 늘지 않게
insert into channel (id, kind, title)
select gen_random_uuid(), 'C4', '작품 목록'
 where not exists (select 1 from channel where kind = 'C4');

-- 등재된 사람 전원을 넣는다. 신규 등록은 `register()`가 함께 넣는다(`directory.ts`).
-- `channel_member`의 기본키가 `(channel_id, member_ref)`라 두 번 들어가지 않는다.
insert into channel_member (channel_id, member_kind, member_ref)
select c.id, 'person', p.id::text
  from channel c
 cross join participant p
 where c.kind = 'C4' and p.kind = 'person'
on conflict (channel_id, member_ref) do nothing;
