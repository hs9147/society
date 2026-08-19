/**
 * `K-4` — 감싼 `pepper`를 푸는 자리.
 *
 * KMS에 실제로 닿지 않는다. 확인하는 것은 **경계의 계약**이다.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { unwrapPepper } from '../src/kms.js'

const KEY_NAME = 'projects/p/locations/global/keyRings/r/cryptoKeys/k'
const token = async (): Promise<string> => 'test-token'
const WRAPPED = 'd3JhcHBlZA=='

const respond = (body: unknown, ok = true, status = 200): typeof fetch =>
  (async () =>
    ({
      ok,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    }) as unknown as Response) as unknown as typeof fetch

test('감싼 pepper를 풀어 원래 문자열로 돌려준다', async () => {
  const pepper = 'test-pepper-value'
  const out = await unwrapPepper({
    keyName: KEY_NAME,
    wrappedKey: WRAPPED,
    tokenProvider: token,
    fetchImpl: respond({ plaintext: Buffer.from(pepper, 'utf8').toString('base64') }),
  })
  assert.equal(out, pepper)
})

test('plaintext가 없으면 멈춘다', async () => {
  await assert.rejects(
    unwrapPepper({
      keyName: KEY_NAME,
      wrappedKey: WRAPPED,
      tokenProvider: token,
      fetchImpl: respond({}),
    }),
    /plaintext가 없다/,
  )
})

test('푼 값이 비어 있으면 멈춘다 — 그대로 두면 모든 pid가 조용히 달라진다', async () => {
  // 값은 있는데 base64로 풀면 비는 경우다. `!plaintext` 가드는 이것을 잡지
  // 못하므로 길이를 따로 본다 — 빈 pepper로 HMAC이 돌면 실패가 조용하다
  await assert.rejects(
    unwrapPepper({
      keyName: KEY_NAME,
      wrappedKey: WRAPPED,
      tokenProvider: token,
      fetchImpl: respond({ plaintext: ' ' }),
    }),
    /비어 있다/,
  )
})

test('키 이름이 전체 이름이 아니면 부르기 전에 멈춘다', async () => {
  await assert.rejects(
    unwrapPepper({ keyName: 'my-key', wrappedKey: WRAPPED, tokenProvider: token }),
    /전체 이름/,
  )
})

test('KMS가 거절하면 상태를 담아 던지되 본문을 그대로 흘리지 않는다', async () => {
  await assert.rejects(
    unwrapPepper({
      keyName: KEY_NAME,
      wrappedKey: WRAPPED,
      tokenProvider: token,
      fetchImpl: respond({ error: 'denied' }, false, 403),
    }),
    /KMS decrypt 실패 \(403\)/,
  )
})
