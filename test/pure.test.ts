/**
 * 인프라 없이 도는 테스트. **DB도 환경 변수도 요구하지 않는다.**
 *
 * 가명 규약·UUID v7·상태 전이표는 DB와 무관하므로 PostgreSQL을 세우지 않고도
 * 검증되어야 한다. `pnpm test:pure`로 따로 돌린다.
 */
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { test } from 'node:test'
import { ALLOWED_TRANSITIONS, type PartyState } from '../src/party.js'
import { EVENT_TYPES, M1_EMITTED, SUBJECT_RULE } from '../src/outbox.js'
import { buildTransitionIntents } from '../src/ui-intent.js'
import { uuidv5 } from '../src/uuidv5.js'
import { uuidv7 } from '../src/uuidv7.js'

const STATES: PartyState[] = [
  'Draft',
  'Recruiting',
  'Contracting',
  'Executing',
  'Delivered',
  'Evaluating',
  'Settling',
  'Completed',
  'Cancelled',
]

test('UUID v7의 사전순 정렬이 생성 순서와 일치한다', () => {
  const ids = Array.from({ length: 3000 }, () => uuidv7())
  assert.deepEqual(ids, [...ids].sort(), '같은 밀리초 안에서 순서가 뒤집혔다')
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) assert.equal(id[14], '7')
})

test('UUID v5가 규격의 시험값과 같다 — 멱등 키는 재현되어야 한다', () => {
  // RFC 9562 부록 — DNS 이름공간의 www.example.com. 우리 구현이 표준과 같은
  // 값을 내야 상대가 본 키를 우리가 다시 만들어 낼 수 있다
  assert.equal(
    uuidv5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'),
    '2ed6657d-e927-568b-95e1-2665a8aea6a2',
  )

  const key = uuidv5('c1:alice:hash:12345')
  assert.equal(uuidv5('c1:alice:hash:12345'), key, '같은 이름이 다른 키를 냈다')
  assert.notEqual(uuidv5('c1:alice:hash:12346'), key, '창이 바뀌었는데 키가 같다')
  assert.equal(key[14], '5')
})

test('상태 전이표가 아키텍처 §4를 덮는다', () => {
  assert.deepEqual(Object.keys(ALLOWED_TRANSITIONS).sort(), [...STATES].sort())

  // 검수 반려 — terra의 검수 반려율이 산출되는 유일한 근거다
  assert.ok(ALLOWED_TRANSITIONS.Delivered.includes('Executing'))
  // 취소 경로
  assert.ok(ALLOWED_TRANSITIONS.Draft.includes('Cancelled'))
  assert.ok(ALLOWED_TRANSITIONS.Recruiting.includes('Cancelled'))
  // 종단 상태에서는 나가지 못한다
  assert.deepEqual(ALLOWED_TRANSITIONS.Completed, [])
  assert.deepEqual(ALLOWED_TRANSITIONS.Cancelled, [])

  // 전이 대상은 모두 정의된 상태여야 한다
  for (const targets of Object.values(ALLOWED_TRANSITIONS)) {
    for (const target of targets) assert.ok(STATES.includes(target), `${target}는 정의된 상태가 아니다`)
  }
})

test('계약은 5종, M1 발신은 2종이며 모두 society. 접두를 갖는다', () => {
  assert.equal(EVENT_TYPES.length, 5)
  for (const type of EVENT_TYPES) assert.match(type, /^society\./)

  assert.deepEqual(M1_EMITTED, ['society.party.transition', 'society.party.membership'])
  for (const type of M1_EMITTED) assert.ok(EVENT_TYPES.includes(type))
})

test('subject 판정표가 계약 5종을 빠짐없이 덮는다 (X-1 · R8)', () => {
  // 유형이 늘면 여기서 먼저 걸린다 — 판정을 안 적은 유형이 나가면 terra가
  // 조용히 버리고 society는 성공으로 읽는다. 그것이 X-1이 난 방식이다
  assert.deepEqual(Object.keys(SUBJECT_RULE).sort(), [...EVENT_TYPES].sort())

  // 자문만 금지다. 근거는 "파티에 속하지 않는 채널에서도 발생하므로"이며,
  // **있을 때만 싣는 것**은 규격이 허용하지 않는다
  assert.equal(SUBJECT_RULE['society.agent.consult'], 'forbidden')
  for (const type of EVENT_TYPES) {
    if (type !== 'society.agent.consult') assert.equal(SUBJECT_RULE[type], 'party')
  }
})

test('고위험 전이만 검증된 표현으로 제한된다', () => {
  const intentsFor = (state: PartyState) =>
    buildTransitionIntents({ id: 'p1', state, channelId: 'c1', roles: [] })

  const settling = intentsFor('Settling')
  assert.equal(settling[0]?.semanticRole, 'payment.confirm')
  assert.equal(settling[0]?.adaptationCeiling, 'verified')
  assert.deepEqual(settling[0]?.requires, ['evidence'])

  assert.equal(intentsFor('Contracting')[0]?.semanticRole, 'contract.confirm')

  // 나머지는 표현을 제한하지 않는다
  for (const intent of intentsFor('Executing')) {
    assert.equal(intent.semanticRole, 'party.transition')
    assert.equal(intent.adaptationCeiling, 'flexible')
    assert.deepEqual(intent.requires, [])
  }

  assert.deepEqual(intentsFor('Completed'), [])
})

test('가명 ID가 pepper에 의존하고 결정적이다', async () => {
  process.env['PEPPER'] = 'pure-test-pepper'
  const { pid } = await import('../src/pseudonym.js')

  const first = pid('participant', 'alice')
  assert.equal(pid('participant', 'alice'), first, '같은 입력이 다른 pid를 냈다')
  assert.match(first, /^[A-Z2-7]{26}$/)

  // 엔터티 종류가 다르면 다른 가명이다 — 네임스페이스가 섞이지 않는다
  assert.notEqual(pid('party', 'alice'), first)
  assert.notEqual(pid('participant', 'bob'), first)

  process.env['PEPPER'] = 'another-pepper'
  assert.notEqual(pid('participant', 'alice'), first, 'pepper가 바뀌었는데 pid가 같다')
})

/**
 * 런타임에 `dist/..`에서 읽는 디렉터리는 이미지에 복사돼야 한다.
 *
 * **두 번 같은 방식으로 죽었다** — `migrations/`가 없어 부팅에서, `public/`이
 * 없어 첫 `/dev` 요청에서. 산출물이 아니라 원본이라 `COPY --from=build /app/dist`에
 * 딸려 오지 않고, **컨테이너를 띄우기 전에는 아무것도 걸리지 않는다** (`R8`).
 */
test('런타임에 읽는 디렉터리가 전부 이미지에 복사된다', async () => {
  const root = new URL('../', import.meta.url)
  const dockerfile = await readFile(new URL('Dockerfile', root), 'utf8')
  const sources = await readdir(new URL('src/', root), { recursive: true })

  let checked = 0
  for (const file of sources) {
    if (!file.endsWith('.ts')) continue
    const source = await readFile(new URL(`src/${file}`, root), 'utf8')
    for (const [, dir] of source.matchAll(/import\.meta\.dirname, '\.\.', '([^']+)'/g)) {
      // `dist/..`가 /app인 것은 src 바로 아래일 때뿐이다. 더 깊은 곳에서 같은
      // 표현을 쓰면 가리키는 곳이 달라지므로 이 시험의 판정이 성립하지 않는다
      assert.ok(!file.includes('/'), `${file}이 dist/..를 읽는다 — 그 자리는 /app이 아니다`)
      assert.match(dockerfile, new RegExp(`^COPY ${dir} `, 'm'), `${dir}/가 이미지에 없다`)
      checked += 1
    }
  }
  assert.ok(checked > 0, '읽는 자리를 하나도 못 찾았다 — 표현이 바뀌었으면 이 시험이 조용해진다')
})
