import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { decodeEnvelope, encodeEnvelope } from '../src/hub.js'
import { migrate } from '../src/migrate.js'
import { buildServer } from '../src/server.js'
import { type Actor, ensurePepper, makeActor, startIssuer, stopIssuer } from './support.js'

/**
 * 계획 산출 — **society Hub가 slime `core`를 불러 계획을 낸다** (`ADR-1` 안 A).
 *
 * **이 시험은 `SLIME_CORE_PATH`가 있을 때만 돈다.** 없으면 건너뛴다 —
 * `core` 산출물은 slime 저장소의 Gradle 빌드에서 나오고 이 저장소에 없다.
 * **건너뛰는 것을 통과로 적지 않는다**(`t.skip`).
 */

const CORE = process.env['SLIME_CORE_PATH']

const app = buildServer()
let alice: Actor
let origin: string

before(async () => {
  await ensurePepper()
  await startIssuer()
  await migrate()
  alice = await makeActor(app, `planner-${Date.now()}`)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  assert.ok(address !== null && typeof address === 'object')
  origin = `ws://127.0.0.1:${address.port}`
})

after(async () => {
  await stopIssuer()
  await app.close()
  await pool.end()
})

test('채널을 고르면 계획이 온다 — 그리고 메시지보다 먼저다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음 — slime 산출물이 있어야 돈다')
    return
  }

  const created = await app.inject({ method: 'POST', url: '/channels', payload: {} })
  const channelId = created.json().id as string
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/members`,
    headers: alice.auth,
    payload: {},
  })

  const socket = new WebSocket(`${origin}/channel`, ['bearer', alice.token])
  const seen: { type: string; data: unknown }[] = []
  socket.addEventListener('message', (event: { data: unknown }) => {
    const envelope = decodeEnvelope(String(event.data))
    if (envelope !== null) seen.push({ type: envelope.type, data: envelope.data })
  })
  await new Promise<void>((resolve) => socket.addEventListener('open', () => resolve()))
  await new Promise((resolve) => setTimeout(resolve, 200))

  socket.send(
    encodeEnvelope({ id: 'p1', type: 'slime.channel.select', source: 'test', data: { channelId } }),
  )
  await new Promise((resolve) => setTimeout(resolve, 1000))
  socket.close()

  const planAt = seen.findIndex((e) => e.type === 'slime.ui-plan')
  const messagesAt = seen.findIndex((e) => e.type === 'slime.channel.messages')

  assert.ok(planAt >= 0, '계획이 오지 않았다 — core를 부르지 못했다')
  // **순서가 계약이다.** 메시지가 먼저 오면 화면이 한 번 비었다가 채워진다
  assert.ok(planAt < messagesAt, '계획이 메시지보다 늦게 왔다')

  const plan = seen[planAt]?.data as Record<string, unknown>
  // 계획은 slime이 냈다 — society가 지어낸 모양이 아니라 계약 형식이어야 한다
  assert.equal(plan['specVersion'], 'slime.ui-plan/1.0')
  assert.equal(plan['taskId'], channelId)
  assert.ok(typeof plan['planId'] === 'string' && plan['planId'].length > 0)
})
