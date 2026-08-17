/**
 * `S⑥` — **표현보다 구분이 먼저다.**
 *
 * 사용자 언어를 넓게 적용하면 `X-1`보다 넓은 사고가 난다. society는 두
 * 얼굴이고, **가르는 기준은 *"누가 읽는가"*이지 *"어느 저장소가 내는가"*가
 * 아니다.** 여기서 고정하는 것은 그 구분 자체다.
 */
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { AUDIENCE } from '../src/audience.js'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { ALLOWED_TRANSITIONS } from '../src/party.js'
import { buildServer, registeredRoutes } from '../src/server.js'

buildServer()

before(async () => {
  await migrate()
})

after(async () => {
  await pool.end()
})

test('모든 경로가 독자를 선언한다 — 빠뜨린 경로도 낡은 항목도 없다', () => {
  const declared = new Set(Object.keys(AUDIENCE))

  // 새 경로가 선언 없이 들어오면 여기서 걸린다. 선언하지 않은 채 표현을 붙이면
  // 운영 응답에 한글이 섞이고, 그것이 이 순서를 뒤집었을 때 나는 사고다
  const undeclared = [...registeredRoutes].filter((route) => !declared.has(route)).sort()
  assert.deepEqual(undeclared, [], '독자를 선언하지 않은 경로가 있다')

  // 지운 경로가 표에 남으면 표가 코드를 설명하지 못한다
  const stale = [...declared].filter((route) => !registeredRoutes.has(route)).sort()
  assert.deepEqual(stale, [], '없는 경로가 표에 남아 있다')
})

test('trustTier·endpoint를 내는 경로는 사용자 대면이 아니다', () => {
  // 카드 규격 §4가 trustTier를 화면에 나가지 않는 값으로 정했다. 지금
  // GET /agents가 그것을 내므로 운영 경로다 — 사용자 메뉴가 목록을 필요로 하면
  // 그것은 이 경로가 아니라 별도 경로다
  assert.equal(AUDIENCE['GET /agents'], 'operation')
  assert.equal(AUDIENCE['GET /consults/:consultId/exchanges'], 'operation')
})

test('원장 수신 경로는 전부 운영이다 — 부르는 쪽에 사람이 없다', () => {
  const ledger = Object.entries(AUDIENCE).filter(([route]) => route.includes(' /ledger/'))
  assert.ok(ledger.length > 0)
  for (const [route, audience] of ledger) {
    assert.equal(audience, 'operation', `${route}가 사용자 대면으로 선언됐다`)
  }
})

/**
 * **이벤트는 경로가 아니라 Outbox다.** 사용자 언어가 여기 새면 terra가
 * `FIELD_NOT_ALLOWED`로 전부 거부하고 **`X-1`과 똑같이 society 쪽에서는 성공으로
 * 보인다** — 거부는 저장 전에 일어나고 `emitted_at`은 찍힌다.
 *
 * 그래서 열거값을 통째로 고정한다. `roleKey`처럼 사람이 지은 값은 한글이어도
 * 정상이므로 **글자가 아니라 열거를 본다.**
 */
test('이벤트의 열거값은 계약의 말 그대로다 — 표시 문자열이 새지 않는다', async () => {
  const states = new Set(Object.keys(ALLOWED_TRANSITIONS))
  const { rows } = await pool.query<{ type: string; data: Record<string, unknown> }>(
    'select type, data from outbox',
  )

  const allowed: Record<string, Set<string>> = {
    from: states,
    to: states,
    action: new Set(['joined', 'left']),
    reason: new Set(['selected', 'enrolled', 'withdrew', 'expired']),
    channelKind: new Set(['C1', 'C2', 'C3', 'C4']),
  }

  for (const row of rows) {
    for (const [field, values] of Object.entries(allowed)) {
      const value = row.data[field]
      if (value === undefined || value === null) continue
      assert.ok(
        values.has(String(value)),
        `${row.type}의 ${field}에 계약 밖의 값이 실렸다: ${String(value)}`,
      )
    }
  }
})
