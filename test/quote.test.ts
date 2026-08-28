import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contractOf, quoteOf } from '../src/quote.js'

/** 그 에이전트가 파는 것 — **견적서는 이 표 전체다.** */
const table = [
  { mode: 'consult', unitPrice: 7, registeredAt: '2026-08-28T00:00:00.000Z' },
  { mode: 'review', unitPrice: 3, registeredAt: '2026-08-27T00:00:00.000Z' },
]

/** 같은 표면 같은 해시다 — 그렇지 않으면 대조가 불가능하다. */
test('같은 표는 같은 정본을 낸다', () => {
  assert.deepEqual(quoteOf('a1', table), quoteOf('a1', [...table]))
})

/**
 * **줄 순서가 해시를 바꾸지 않는다.** 같은 표가 순서만 달라 다른 해시를 내면
 * 대조가 무너진다.
 */
test('줄 순서는 해시를 바꾸지 않는다', () => {
  assert.equal(quoteOf('a1', table).hash, quoteOf('a1', [...table].reverse()).hash)
})

/**
 * **표에서 한 줄만 바뀌어도 다른 견적서다.** 옛 계약이 가리키는 것은 그때의
 * 표를 계속 가리킨다 — 나중에 값이 바뀌어도 «무엇에 동의했는가»가 뒤늦게
 * 달라지지 않는다.
 */
test('한 줄이 바뀌면 표의 해시가 달라진다', () => {
  const changed = [{ ...table[0]!, unitPrice: 8 }, table[1]!]
  assert.notEqual(quoteOf('a1', table).hash, quoteOf('a1', changed).hash)
})

/** **고르지 않은 줄도 담긴다** — 고를 때 무엇이 함께 있었는지가 남아야 한다. */
test('고르지 않은 줄이 빠지면 다른 견적서다', () => {
  assert.notEqual(quoteOf('a1', table).hash, quoteOf('a1', [table[0]!]).hash)
})

/** 주소의 시각은 **표가 마지막으로 바뀐 때**다. */
test('주소에 표가 바뀐 시각이 든다', () => {
  assert.ok(quoteOf('a1', table).ref.endsWith('/2026-08-28T00:00:00.000Z'))
  assert.ok(quoteOf('a1', table).ref.startsWith('artifact://society/quote/v1/'))
})

/**
 * **계약은 견적표에서 고른 한 줄이다.** 고른 줄을 안 적으면 표만 가리키고
 * 무엇에 동의했는지가 빈다.
 */
test('계약은 어느 줄을 골랐는지를 든다', () => {
  const quote = quoteOf('a1', table)
  assert.notEqual(
    contractOf('p1', quote, 'consult').hash,
    contractOf('p1', quote, 'review').hash,
  )
  assert.ok(contractOf('p1', quote, 'consult').ref.includes(quote.hash))
})

/** 파티가 다르면 다른 계약이다 — 같은 견적을 둘이 써도 섞이지 않는다. */
test('파티가 다르면 다른 계약이다', () => {
  const quote = quoteOf('a1', table)
  assert.notEqual(contractOf('p1', quote, 'consult').hash, contractOf('p2', quote, 'consult').hash)
})
