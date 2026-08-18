-- `roleKey` — **society가 받는 값을 terra가 거부하고 있었다.**
--
-- terra `ROLE_KEY_FORMAT`은 `/^[a-z0-9][a-z0-9_-]{0,31}$/`인데 society는
-- `POST /parties {roles: […]}`에서 **아무 문자열이나 받았다.** 한글 역할명으로
-- 만든 파티는 `society.party.membership`이 전부 거부되고 **society 쪽에서는
-- 성공으로 보인다** — `X-1`과 같은 모양이다.
--
-- **society는 이 형식을 이미 알고 있었다.** `SOLO_ROLE_KEY = 'solo'`에
-- *"terra `ROLE_KEY_PATTERN`을 만족한다"*고 적혀 있다 — **스스로 짓는 키 하나에만
-- 지키고 사용자가 짓는 키에는 한 번도 적용하지 않았다.**
--
-- 두 안 중 **society가 슬러그로 제한하는 쪽**을 택했다. terra가 형식을 넓히면
-- **키 공간의 상한이 사라지는데**, `roleKey`는 지표의 **차원**이고 차원의
-- 카디널리티가 무한이면 그 지표를 못 쓴다 — 형식 검사를 둔 이유가 그것이다.
--
-- *"역할명이 화면에 그대로 나오던 것이 끊긴다"*는 대가는 **`S⑥` ②가 이미 푼
-- 문제다.** 계약값과 표시 문자열을 나란히 싣는다(`V-2`).
alter table party_role add column display_name text;

-- **`not valid`다.** 기존 행에는 한글 키가 남아 있고 그것을 지금 깨뜨리지
-- 않는다 — **새로 들어오는 행만 막는다.** 기존 파티의 `membership`이 여전히
-- 거부되는 것은 사실이고, 그 전환은 terra와 합의한 뒤에 한다
-- (`validate constraint`가 그 시점의 한 줄이다).
alter table party_role add constraint party_role_key_format
  check (role_key ~ '^[a-z0-9][a-z0-9_-]{0,31}$') not valid;
