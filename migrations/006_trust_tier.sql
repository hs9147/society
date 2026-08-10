-- S-6 마감 — trustTier 어휘를 slime 계약에 맞춰 닫는다 (3차 답변 Q3-5)
--
-- 순서 있는 등급이다: system(3) > domain(2) > community(1).
-- slime은 모르는 값을 0(최하위)으로 융합한다 — 모르는 에이전트에게
-- 우선권을 주지 않기 위함이다. 어휘를 열어 두면 오타가 최하위로 조용히
-- 강등되므로 여기서 닫는다.
--
-- ANS의 `tier`(registered/certified)와는 다른 값이다. 그쪽은 심사를 통과했다는
-- 사실이고 이쪽은 이 채널에 들일 것인가라는 판단이다 — 흘려 넣지 않는다.
--
-- 배포 전이므로 기존 행을 옮기는 절차를 두지 않는다.

alter table participant
add constraint participant_trust_tier check (
  trust_tier is null or trust_tier in ('system', 'domain', 'community')
);
