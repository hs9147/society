/**
 * 인프라 없이 도는 테스트. **DB도 환경 변수도 요구하지 않는다.**
 *
 * 가명 규약·UUID v7·상태 전이표는 DB와 무관하므로 PostgreSQL을 세우지 않고도
 * 검증되어야 한다. `pnpm test:pure`로 따로 돌린다.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ALLOWED_TRANSITIONS, type PartyState } from '../src/party.js'
import { EVENT_TYPES, M1_EMITTED } from '../src/outbox.js'
import { buildTransitionIntents } from '../src/ui-intent.js'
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
