/**
 * `C-1` 계약 정본과 코드가 갈리지 않는다.
 *
 * **정본은 `docs/contracts/society-terra.contract.json`이고 코드가 그 구현이다.**
 * 코드는 이 파일을 **런타임에 읽지 않는다**(완료 기준 2 — 정본이 둘이 되지
 * 않는다). 그래서 갈리는 것을 막는 자리가 여기뿐이다.
 *
 * 한 곳만 고치고 다른 곳을 잊는 것이 이 계약이 조용히 깨지는 방식이다 —
 * 상태를 하나 더하면 terra는 옛 파일을 해시로 갖고 있고 society는 새 상태로
 * 이벤트를 낸다. **`R8`이 선 자리와 같은 성격이다.**
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { ALLOWED_TRANSITIONS, TERMINAL_STATES } from '../src/party.js'
import { buildEnvelope } from '../src/outbox.js'

type Contract = {
  envelope: Record<string, unknown>
  party: { states: string[]; transitions: Record<string, string[]>; terminal: string[] }
  whitelist: { $status?: string; version: string | null }
}

const contract = JSON.parse(
  await readFile(new URL('../docs/contracts/society-terra.contract.json', import.meta.url), 'utf8'),
) as Contract

test('계약 정본의 상태 9종과 전이 그래프가 코드와 같다 (C-1)', () => {
  assert.deepEqual(contract.party.states, Object.keys(ALLOWED_TRANSITIONS))
  assert.deepEqual(contract.party.transitions, ALLOWED_TRANSITIONS)
  assert.deepEqual(contract.party.terminal, TERMINAL_STATES)
})

test('계약 정본의 봉투 고정값이 실제로 나가는 봉투와 같다 (C-1)', () => {
  // 시험에 적은 문자열과 대조하면 코드가 아니라 시험을 검사하는 것이 된다.
  // 실제 발신이 쓰는 함수를 불러 그 결과와 맞춘다
  const sent = buildEnvelope({
    id: 'id',
    type: 'society.party.transition',
    subject: 'PID',
    time: new Date(0),
    data: {},
  }) as unknown as Record<string, unknown>

  for (const field of ['specversion', 'source', 'datacontenttype', 'dataschema']) {
    assert.equal(contract.envelope[field], sent[field], `${field}가 정본과 코드에서 다르다`)
  }
})

/**
 * **절반인 것을 절반이라고 말하게 둔다.** 화이트리스트 절은 terra 산출 바이트가
 * 들어올 자리이고 society가 옮겨 적지 않는다 — 채워진 척하는 파일에 terra가
 * 해시를 붙이면 **계약이 선 것으로 보이는데 실제로는 절반이다.**
 */
test('화이트리스트 절은 채워지기 전까지 대기임을 스스로 말한다 (C-1)', () => {
  if (contract.whitelist.version !== null) {
    // terra 바이트가 들어왔다 — 대기 표시가 남아 있으면 그것이 거짓말이다
    assert.equal(contract.whitelist.$status, undefined, '바이트가 들어왔는데 대기 표시가 남았다')
    return
  }
  assert.equal(contract.whitelist.$status, 'awaiting-terra-export')
})
