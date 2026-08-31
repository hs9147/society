import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { forgetCards } from '../src/gateway.js'
import { confirm, createParty, fillRole, transition } from '../src/party.js'
import { registerPrice } from '../src/directory.js'
import { registerContract } from '../src/registry.js'
import { decodeEnvelope, encodeEnvelope } from '../src/hub.js'
import { migrate } from '../src/migrate.js'
import { planForChannel } from '../src/planner.js'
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

/**
 * 봉투가 올 때까지 기다린다.
 *
 * **고정 대기를 쓰지 않는다.** 첫 계획은 `core`(152KB UMD)를 콜드 로드하므로
 * 다른 요청보다 느리고, 그 한 번 때문에 시험이 간헐적으로 빨개진다 — 실제로 겪었다.
 */
const waitFor = async (
  seen: { type: string }[],
  type: string,
  timeoutMs = 5000,
): Promise<void> => {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (seen.some((e) => e.type === type)) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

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
  await waitFor(seen, 'slime.channel.messages')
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

test('파티 채널이면 전이 버튼이 한글 이름으로 나온다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const party = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', label: '도안' }] },
    })
  ).json() as { partyId: string; channelId: string }
  await app.inject({
    method: 'POST',
    url: `/channels/${party.channelId}/members`,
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
    encodeEnvelope({
      id: 'p2',
      type: 'slime.channel.select',
      source: 'test',
      data: { channelId: party.channelId },
    }),
  )
  await new Promise((resolve) => setTimeout(resolve, 1000))
  socket.close()

  const plan = seen.find((e) => e.type === 'slime.ui-plan')?.data as Record<string, unknown>
  assert.ok(plan !== undefined, '계획이 오지 않았다')

  const components = plan['components'] as {
    componentId: string
    pattern: string
    accessibility?: { name?: string }
  }[]
  const buttons = components.filter((c) => c.pattern === 'SemanticAction')

  // `Draft`에서 갈 수 있는 곳은 `Recruiting`·`Cancelled` 둘이다
  assert.equal(buttons.length, 2, `버튼이 둘이 아니다: ${buttons.map((b) => b.componentId).join(', ')}`)

  // **이름이 행동 ID가 아니라 사람의 말이어야 한다.** `actionLabels`가 그것을 나르고,
  // 그것이 없으면 화면에 `Recruiting`이라는 영어 상태명이 그대로 뜬다
  const names = buttons.map((b) => b.accessibility?.name).sort()
  assert.deepEqual(names, ['모집 시작', '파티 철회'].sort())
})

test('증적이 필요한 전이는 버튼이 되지 않는다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const party = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', label: '도안' }] },
    })
  ).json() as { partyId: string; channelId: string }

  // `Settling`으로 옮긴다. **FSM을 걷지 않고 상태만 놓는다** — 여기서 재는 것은
  // 전이 규칙이 아니라 **그 상태에서 무엇을 버튼으로 그리는가**이다
  await pool.query('update party set state = $1 where id = $2', ['Settling', party.partyId])

  const summary = { channelId: party.channelId, partyId: party.partyId, title: null,
    soleMemberName: null, agents: [] } as unknown as Parameters<typeof planForChannel>[0]
  const planned = await planForChannel(summary)
  assert.ok(planned !== null, '계획이 없다')

  const buttons = (planned.plan as { components: { pattern: string; accessibility?: { name?: string } }[] })
    .components.filter((c) => c.pattern === 'SemanticAction')

  // `Settling → Completed`는 증적이 필수인데(`ui-intent.ts`의 `requires`)
  // `slime.user.action` 봉투에 증적을 실을 자리가 없다 — **그리면 반드시 409다**
  assert.equal(buttons.length, 0, `그리면 안 될 버튼이 나왔다: ${buttons.map((b) => b.accessibility?.name).join(', ')}`)
  assert.equal(planned.actions.size, 0, '행동 표에도 남으면 안 된다')
})

test('행동 표가 후보를 전부 짝짓는다 — 점이 든 역할까지', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const party = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', label: '도안' }] },
    })
  ).json() as { partyId: string; channelId: string }
  // `Contracting → Executing`은 역할 이름이 `contract.confirm`이다 — **점이 들어 있다.**
  // `componentId`를 `.`로 쪼개는 구현이면 여기서 깨진다
  await pool.query('update party set state = $1 where id = $2', ['Contracting', party.partyId])

  const summary = { channelId: party.channelId, partyId: party.partyId, title: null,
    soleMemberName: null, agents: [] } as unknown as Parameters<typeof planForChannel>[0]
  const planned = await planForChannel(summary)
  assert.ok(planned !== null)

  // 표가 «무엇을 하는 행동인가»를 든다 — 종전에는 전이 대상 문자열 하나였는데,
  // society 자신의 방이 파티 전이가 아닌 행동을 내면서 꼬리표가 붙었다.
  assert.deepEqual([...planned.actions.values()], [{ kind: 'transition', to: 'Executing' }])
})

/**
 * 행동 수신 — **버튼이 실제로 눌린다.**
 *
 * 앞의 시험들이 *"무엇을 그리는가"*를 봤다면 여기는 *"눌렀을 때 무엇이 일어나는가"*다.
 */
test('버튼을 누르면 전이가 실행되고 계획이 갱신된다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const party = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', label: '도안' }] },
    })
  ).json() as { partyId: string; channelId: string }
  await app.inject({
    method: 'POST',
    url: `/channels/${party.channelId}/members`,
    headers: alice.auth,
    payload: {},
  })

  const socket = new WebSocket(`${origin}/channel`, ['bearer', alice.token])
  const seen: { type: string; data: Record<string, unknown> }[] = []
  socket.addEventListener('message', (event: { data: unknown }) => {
    const envelope = decodeEnvelope(String(event.data))
    if (envelope !== null) {
      seen.push({ type: envelope.type, data: (envelope.data ?? {}) as Record<string, unknown> })
    }
  })
  await new Promise<void>((resolve) => socket.addEventListener('open', () => resolve()))
  await new Promise((resolve) => setTimeout(resolve, 200))

  socket.send(
    encodeEnvelope({
      id: 'a1',
      type: 'slime.channel.select',
      source: 'test',
      data: { channelId: party.channelId },
    }),
  )
  await new Promise((resolve) => setTimeout(resolve, 800))

  // 화면에 뜬 «모집 시작» 버튼의 행동 ID를 계획에서 그대로 집는다 —
  // **렌더러가 하는 일을 그대로 한다.** 시험이 ID를 지어내면 배선을 재는 것이 아니다
  const plan = seen.find((e) => e.type === 'slime.ui-plan')?.data as {
    components: { actionId?: string; accessibility?: { name?: string } }[]
  }
  const start = plan.components.find((c) => c.accessibility?.name === '모집 시작')?.actionId
  assert.ok(start !== undefined, '«모집 시작» 버튼이 없다')

  seen.length = 0
  socket.send(
    encodeEnvelope({ id: 'a2', type: 'slime.user.action', source: 'test', data: { actionId: start } }),
  )
  await new Promise((resolve) => setTimeout(resolve, 1200))
  socket.close()

  assert.equal(
    seen.filter((e) => e.type === 'slime.channel.error').length,
    0,
    `거부됐다: ${JSON.stringify(seen.filter((e) => e.type === 'slime.channel.error'))}`,
  )

  // ① 상태가 실제로 움직였다
  const after = (await app.inject({ method: 'GET', url: `/parties/${party.partyId}` })).json()
  assert.equal(after.state, 'Recruiting')

  // ② 새 계획이 왔고 버튼이 갈렸다 — `Recruiting`에서는 «충원 완료»가 나온다
  const next = seen.find((e) => e.type === 'slime.ui-plan')?.data as {
    components: { accessibility?: { name?: string } }[]
  }
  assert.ok(next !== undefined, '계획이 갱신되지 않았다')
  const names = next.components.map((c) => c.accessibility?.name)
  assert.ok(!names.includes('모집 시작'), '누른 버튼이 그대로 남아 있다')

  // ③ 전이가 남긴 시스템 메시지가 화면으로 갔다 — DB에만 남기면 화면은 모른다
  const system = seen.find((e) => e.type === 'slime.channel.message')
  assert.ok(system !== undefined, '시스템 메시지가 오지 않았다')
  assert.match(String((system.data['message'] as Record<string, unknown>)['body']), /Draft → Recruiting/)
})

test('막힌 전이는 도메인의 말로 거부된다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const party = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', label: '도안' }] },
    })
  ).json() as { partyId: string; channelId: string }
  await app.inject({
    method: 'POST',
    url: `/channels/${party.channelId}/members`,
    headers: alice.auth,
    payload: {},
  })
  // 역할이 비어 있는 채로 `Recruiting`에 둔다 — «충원 완료» 버튼은 그려지지만
  // `assertGuard`가 막는다. **planner가 가드를 복제하지 않는다는 뜻이다**
  await pool.query('update party set state = $1 where id = $2', ['Recruiting', party.partyId])

  const socket = new WebSocket(`${origin}/channel`, ['bearer', alice.token])
  const seen: { type: string; data: Record<string, unknown> }[] = []
  socket.addEventListener('message', (event: { data: unknown }) => {
    const envelope = decodeEnvelope(String(event.data))
    if (envelope !== null) {
      seen.push({ type: envelope.type, data: (envelope.data ?? {}) as Record<string, unknown> })
    }
  })
  await new Promise<void>((resolve) => socket.addEventListener('open', () => resolve()))
  await new Promise((resolve) => setTimeout(resolve, 200))
  socket.send(
    encodeEnvelope({
      id: 'b1',
      type: 'slime.channel.select',
      source: 'test',
      data: { channelId: party.channelId },
    }),
  )
  await new Promise((resolve) => setTimeout(resolve, 800))

  const plan = seen.find((e) => e.type === 'slime.ui-plan')?.data as {
    components: { actionId?: string; accessibility?: { name?: string } }[]
  }
  const go = plan.components.find((c) => c.accessibility?.name?.includes('충원 완료'))?.actionId
  assert.ok(go !== undefined, '«충원 완료» 버튼이 없다 — 상황상 막힌 것은 그려야 한다')

  seen.length = 0
  socket.send(
    encodeEnvelope({ id: 'b2', type: 'slime.user.action', source: 'test', data: { actionId: go } }),
  )
  await new Promise((resolve) => setTimeout(resolve, 800))

  // **모르는 행동도 거부된다** — 이 연결의 계획에 없던 ID다
  socket.send(
    encodeEnvelope({ id: 'b3', type: 'slime.user.action', source: 'test', data: { actionId: 'act.Completed' } }),
  )
  await new Promise((resolve) => setTimeout(resolve, 400))
  socket.close()

  const errors = seen.filter((e) => e.type === 'slime.channel.error')
  assert.equal(errors.length, 2, `거부가 둘이 아니다: ${JSON.stringify(errors)}`)
  // **도메인의 말이 그대로 온다.** 가드를 planner로 복제하지 않고도 이유가 화면에 닿는다
  assert.equal(errors[0]?.data['message'], '역할이 충원되지 않았다')
  assert.equal(errors[1]?.data['message'], '이 화면에 없는 행동이다')

  // 상태는 그대로다
  const after = (await app.inject({ method: 'GET', url: `/parties/${party.partyId}` })).json()
  assert.equal(after.state, 'Recruiting')
})

/**
 * 정책 게이트 — **고위험 화면이 확인을 요구한다.**
 *
 * **`SLIME_POLICY_PATH`가 있을 때만 돈다.** 표는 slime의 `:core:compilePolicy`가 낸다.
 */
const POLICY = process.env['SLIME_POLICY_PATH']

test('정책 표가 있으면 고위험 화면이 확인을 요구한다', async (t) => {
  if (CORE === undefined || CORE === '' || POLICY === undefined || POLICY === '') {
    t.skip('SLIME_CORE_PATH 또는 SLIME_POLICY_PATH 없음')
    return
  }

  const party = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', label: '도안' }] },
    })
  ).json() as { partyId: string; channelId: string }
  // `Contracting → Executing`이 고위험이다 — `ui-intent.ts`의 `HIGH_RISK`에
  // 있는 둘 중 하나이고(`contract.confirm`), 나머지 하나(`payment.confirm`)는
  // 증적이 필요해 버튼이 되지 않는다
  await pool.query('update party set state = $1 where id = $2', ['Contracting', party.partyId])

  const summary = { channelId: party.channelId, partyId: party.partyId, title: null,
    soleMemberName: null, agents: [] } as unknown as Parameters<typeof planForChannel>[0]
  const planned = await planForChannel(summary)
  assert.ok(planned !== null)

  const decision = (planned.plan as { policyDecision: { gateVersion: string; verdict: string } })
    .policyDecision

  // **판정을 낸 곳이 society가 아니라 게이트다.** 빈 표였을 때는 `society/none`이었다.
  //
  // **이름이 `pol-hub-dev`였다** — 정본이 slime의 개발용 대역 리소스에 있었기
  // 때문이다. 2026-08-31에 `core/src/jvmMain/resources/`로 옮기면서 이름도
  // 소유자를 말하게 바꿨다(slime `78eea64`). 규칙 일곱은 그대로다.
  assert.equal(decision.gateVersion, 'pol-chofam-1')
  // 렌더러는 이 값만 본다 — `constraints.requiresConfirmation`은 여기까지 오지 않는다.
  // **`allow`면 고위험 행동이 확인 없이 눌린다**
  assert.equal(decision.verdict, 'requireConfirmation')
})

test('저위험만 있는 화면은 확인을 요구하지 않는다', async (t) => {
  if (CORE === undefined || CORE === '' || POLICY === undefined || POLICY === '') {
    t.skip('SLIME_CORE_PATH 또는 SLIME_POLICY_PATH 없음')
    return
  }

  // `Draft`의 두 전이는 둘 다 저위험이다
  const party = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', label: '도안' }] },
    })
  ).json() as { partyId: string; channelId: string }

  const summary = { channelId: party.channelId, partyId: party.partyId, title: null,
    soleMemberName: null, agents: [] } as unknown as Parameters<typeof planForChannel>[0]
  const planned = await planForChannel(summary)
  assert.ok(planned !== null)

  const decision = (planned.plan as { policyDecision: { verdict: string } }).policyDecision
  // **관문을 아무 데나 세우지 않는다** — 저위험까지 잠그면 확인이 의미를 잃는다
  assert.equal(decision.verdict, 'allow')
})

test('조각에 사람이 읽을 제목과 내용이 실린다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const party = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: {
        roles: [
          { key: 'design', label: '도안' },
          { key: 'build', label: '제작' },
        ],
      },
    })
  ).json() as { partyId: string; channelId: string }

  const summary = { channelId: party.channelId, partyId: party.partyId, title: null,
    soleMemberName: null, agents: [] } as unknown as Parameters<typeof planForChannel>[0]
  const planned = await planForChannel(summary)
  assert.ok(planned !== null)
  const components = (planned.plan as {
    components: { componentId: string; text?: string[]; accessibility?: { name?: string } }[]
  }).components

  const group = components.find((c) => c.componentId === 'party.transition')
  assert.ok(group !== undefined, '전이 묶음 조각이 없다')
  // **`semanticRole`을 그대로 두면 화면에 `party.transition`이 제목으로 뜬다**
  assert.equal(group.accessibility?.name, '다음 단계')
  // **속이 빈 상자를 내지 않는다.** 버튼이 왜 막히는지를 이 줄이 말한다
  assert.deepEqual(group.text, ['역할 2자리 중 2자리 비어 있음'])

  // **이름을 못 내면 조각도 내지 않는다** — 제목 없는 빈 상자는 자리만 차지한다
  assert.equal(components.find((c) => c.componentId === 'channel'), undefined)
})

test('방 이름이 있으면 채널 조각이 그 이름으로 나온다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const created = await app.inject({ method: 'POST', url: '/channels', payload: {} })
  const channelId = created.json().id as string
  const summary = { channelId, partyId: null, title: '도안 파티',
    soleMemberName: null, agents: [] } as unknown as Parameters<typeof planForChannel>[0]
  const planned = await planForChannel(summary)
  assert.ok(planned !== null)

  const components = (planned.plan as {
    components: { componentId: string; accessibility?: { name?: string } }[]
  }).components
  const channel = components.find((c) => c.componentId === 'channel')
  assert.ok(channel !== undefined, '채널 조각이 없다')
  // **메뉴가 쓰는 그 이름이다.** 같은 방이 두 이름으로 불리면 두 방으로 읽힌다
  assert.equal(channel.accessibility?.name, '도안 파티')
})

test('워치 표면에서는 행동이 하나로 잘린다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  // `Draft`에서 갈 수 있는 곳은 `Recruiting`·`Cancelled` 둘이다
  const party = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', label: '도안' }] },
    })
  ).json() as { partyId: string; channelId: string }
  const summary = { channelId: party.channelId, partyId: party.partyId, title: null,
    soleMemberName: null, agents: [] } as unknown as Parameters<typeof planForChannel>[0]

  const buttonsOn = async (device?: { deviceRef: string; surface: string }) => {
    const planned = await planForChannel(summary, device)
    assert.ok(planned !== null)
    return (planned.plan as { components: { pattern: string }[] }).components.filter(
      (c) => c.pattern === 'SemanticAction',
    ).length
  }

  // 말하지 않으면 웹이다 — **종전에는 모든 연결이 이것이었다**
  assert.equal(await buttonsOn(), 2)
  assert.equal(await buttonsOn({ deviceRef: 'device:web.a', surface: 'web' }), 2)
  // **워치는 1차 행동 하나만 받는다**(`VariantPlanner`). 기기를 말하지 않던 동안에는
  // 이 자름이 한 번도 일어나지 않았다
  assert.equal(await buttonsOn({ deviceRef: 'device:watch.a', surface: 'watch' }), 1)
  // 글래스는 행동이 없다 — 손이 자유롭지 않은 표면이다
  assert.equal(await buttonsOn({ deviceRef: 'device:glass.a', surface: 'glasses' }), 0)
})

test('모르는 표면이면 계획이 나가지 않는다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const created = await app.inject({ method: 'POST', url: '/channels', payload: {} })
  const summary = { channelId: created.json().id as string, partyId: null, title: '방',
    soleMemberName: null, agents: [] } as unknown as Parameters<typeof planForChannel>[0]

  // **어휘 검사는 slime이 한다.** society가 목록을 복사해 두면 낱말이 늘 때 갈린다 —
  // 여기서는 `core`가 던지고 계획이 `null`이 되는 것만 본다.
  // **기본값으로 떨어뜨리면 «워치에 버튼이 셋 뜨고 화면은 멀쩡해 보인다»**
  const planned = await planForChannel(summary, { deviceRef: 'device:x', surface: 'Web' })
  assert.equal(planned, null)
})

test('같은 방을 보는 다른 사람의 버튼도 함께 갈린다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const bob = await makeActor(app, `watcher-${Date.now()}`)
  const party = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', label: '도안' }] },
    })
  ).json() as { partyId: string; channelId: string }
  for (const who of [alice, bob]) {
    await app.inject({
      method: 'POST',
      url: `/channels/${party.channelId}/members`,
      headers: who.auth,
      payload: {},
    })
  }

  const open = async (who: Actor) => {
    const socket = new WebSocket(`${origin}/channel`, ['bearer', who.token])
    const seen: { type: string; data: Record<string, unknown> }[] = []
    socket.addEventListener('message', (event: { data: unknown }) => {
      const envelope = decodeEnvelope(String(event.data))
      if (envelope !== null) {
        seen.push({ type: envelope.type, data: (envelope.data ?? {}) as Record<string, unknown> })
      }
    })
    await new Promise<void>((resolve) => socket.addEventListener('open', () => resolve()))
    await new Promise((resolve) => setTimeout(resolve, 200))
    socket.send(
      encodeEnvelope({
        id: `s-${who.token.slice(-6)}`,
        type: 'slime.channel.select',
        source: 'test',
        data: { channelId: party.channelId },
      }),
    )
    await waitFor(seen, 'slime.channel.messages')
    return { socket, seen }
  }

  const actor = await open(alice)
  const watcher = await open(bob)

  const plan = actor.seen.find((e) => e.type === 'slime.ui-plan')?.data as {
    components: { actionId?: string; accessibility?: { name?: string } }[]
  }
  const start = plan.components.find((c) => c.accessibility?.name === '모집 시작')?.actionId
  assert.ok(start !== undefined)

  watcher.seen.length = 0
  actor.socket.send(
    encodeEnvelope({ id: 'x1', type: 'slime.user.action', source: 'test', data: { actionId: start } }),
  )
  await waitFor(watcher.seen, 'slime.ui-plan')
  actor.socket.close()
  watcher.socket.close()

  // **보고 있던 사람의 화면도 사실을 말해야 한다.** 시스템 메시지만 가고 버튼이
  // 그대로면, 그 사람 화면에는 이미 지나간 «모집 시작»이 남아 있다 —
  // 눌러 봐야 409로 알게 된다
  const next = watcher.seen.find((e) => e.type === 'slime.ui-plan')?.data as {
    components: { accessibility?: { name?: string } }[]
  }
  assert.ok(next !== undefined, '보던 사람에게 새 계획이 오지 않았다')
  const names = next.components.map((c) => c.accessibility?.name)
  assert.ok(!names.includes('모집 시작'), '보던 사람 화면에 지나간 버튼이 남았다')
})

/**
 * 카드를 하나 세우고, 그 방의 계획이 낸 프레임 주소를 돌려준다.
 *
 * **카드 캐시를 매번 비운다** — 같은 엔드포인트로 다른 카드를 세우므로, 안 비우면
 * 두 번째 시험이 첫 번째의 카드를 본다.
 */
const planWith = async (
  /**
   * `cardUrl` — 카드가 자기 공개 주소로 밝힐 **호스트 이름**.
   * `'localhost'`면 이 시험 서버를 그 이름으로 가리키고, `'society'`면 우리 주소를
   * 사칭한다. 엔드포인트는 언제나 `127.0.0.1`이라 **둘을 주소로 구별할 수 있다.**
   */
  options: {
    cardUrl?: string
    ourOrigin?: string | undefined
    /** 프레임 주소가 되돌릴 `X-Frame-Options` */
    frameOptions?: string
    /** `HEAD`에 답하지 않는다 — 물어보지 못하는 경우 */
    headFails?: boolean
    /** `HEAD`에 이 상태로 답한다. `405`면 `GET`으로 다시 물어야 한다 */
    headStatus?: number
    /** 표면이 `need`를 함께 낸다 */
    need?: boolean
    /** 조각의 이름. 주면 조각을 하나 선언한다 */
    embedName?: string
    /** 조각을 아예 선언하지 않는다 */
    noEmbed?: boolean
    /** 표면이 카드 여럿을 낸다 — 각자 자기 조각을 들고 */
    cardsWithOwnEmbeds?: boolean
  },
): Promise<unknown> => {
  const server = createServer((request, response) => {
    // **프레임 검사에 답한다.** society가 «막혀 있는가»를 `HEAD`로 미리 보므로,
    // 답하지 않으면 열려 있는 카드도 «막힘»으로 읽힌다
    if (request.method === 'HEAD') {
      if (options.headFails) {
        request.destroy()
        return
      }
      response.statusCode = options.headStatus ?? 200
      if (options.frameOptions !== undefined) {
        response.setHeader('x-frame-options', options.frameOptions)
      }
      response.end()
      return
    }
    const body =
      request.url === '/surface'
        ? options.cardsWithOwnEmbeds === true
          ? [
              { title: '첫째', text: '글1', embed: [{ path: '/e', name: '하나' }] },
              { title: '둘째', text: '글2', embed: [{ path: '/e', name: '둘' }] },
            ]
          : {
            title: '표면',
            text: '글',
            ...(options.need === true
              ? { need: { kind: 'text', name: '입력', hint: '설명' } }
              : {}),
          }
        : {
            name: 'T',
            version: '1',
            // **프레임 주소가 이 서버를 가리켜야 검사가 실제로 통한다.** 바깥
            // 주소를 적으면 검사가 못 물어보고 «막힘»으로 떨어진다
            ...(options.cardUrl === undefined
              ? {}
              : {
                  url:
                    options.cardUrl === 'society'
                      ? 'https://society.cho-fam.com/a2a'
                      : `http://${options.cardUrl}:${port}/a2a`,
                }),
            capabilities: {
              extensions: [
                { uri: 'https://cho-fam.com/ans/v1', params: { name: 'embed.test.v1' } },
                {
                  uri: 'https://cho-fam.com/channel-surface/v1',
                  params: {
                    path: '/surface',
                    auth: 'delegated',
                    ...(options.noEmbed === true || (options.need === true && options.embedName === undefined)
                      ? {}
                      : {
                          embed: [
                            {
                              path: '/e',
                              ...(options.embedName === undefined
                                ? {}
                                : { name: options.embedName }),
                            },
                          ],
                        }),
                  },
                },
              ],
            },
          }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0

  const previousEndpoints = process.env['AGENT_ENDPOINTS']
  const previousOrigin = process.env['PUBLIC_ORIGIN']
  process.env['AGENT_ENDPOINTS'] = JSON.stringify({
    'embed.test.v1': `http://127.0.0.1:${port}/a2a`,
  })
  if ('ourOrigin' in options && options.ourOrigin === undefined) {
    delete process.env['PUBLIC_ORIGIN']
  } else {
    process.env['PUBLIC_ORIGIN'] = options.ourOrigin ?? 'https://society.cho-fam.com'
  }
  forgetCards()

  try {
    const planned = await planForChannel(
      {
        channelId: randomUUID(),
        kind: 'C3',
        partyId: null,
        agents: [{ participantId: 'x', displayName: '시험', ansName: 'embed.test.v1' }],
        title: null,
        soleMemberName: null,
      } as never,
      undefined,
      'TOK',
    )
    return planned?.plan ?? null
  } finally {
    if (previousEndpoints === undefined) delete process.env['AGENT_ENDPOINTS']
    else process.env['AGENT_ENDPOINTS'] = previousEndpoints
    if (previousOrigin === undefined) delete process.env['PUBLIC_ORIGIN']
    else process.env['PUBLIC_ORIGIN'] = previousOrigin
    forgetCards()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

/**
 * **프레임 주소는 브라우저가 부르는 주소다.**
 *
 * 읽기는 society가 서버에서 부르므로 내부 이름(`http://afo:8730`)이 맞지만,
 * 프레임은 브라우저가 부른다 — 도커 내부 이름을 넣으면 **화면에 빈 칸만 남고**
 * 무엇이 잘못됐는지 어디에도 나타나지 않는다. 실제로 그렇게 났다.
 */
test('프레임은 카드가 밝힌 공개 주소를 쓴다 — 내부 주소가 아니다', async () => {
  // **같은 서버를 두 이름으로 부른다.** 엔드포인트는 `127.0.0.1`, 카드의 `url`은
  // `localhost` — 어느 쪽을 썼는지가 주소에 그대로 남는다
  const url = await embedUrlOf({ cardUrl: 'localhost' })
  assert.ok(url?.startsWith('http://localhost:'), `카드의 주소여야 한다: ${url}`)
  assert.ok(!url?.includes('127.0.0.1'), '엔드포인트의 내부 주소가 새면 안 된다')
})

/**
 * **카드는 상대가 쓰는 것이다.** 그 값이 정직하다고 전제하지 않는다 — 악의적
 * 카드가 이 화면의 주소를 선언하면 `allow-same-origin` 프레임이 부모의
 * 오리진으로 빠져나온다.
 */
test('카드가 우리 주소를 가리키면 들이지 않는다', async () => {
  assert.equal(await embedUrlOf({ cardUrl: 'society' }), null)
})

/**
 * 그 방 계획의 프레임 주소. 없으면 `null`.
 *
 * **프레임은 자기 조각이다** — `agent.read`가 아니라 `agent.embed.N`이다.
 */
const embedUrlOf = async (
  options: Parameters<typeof planWith>[0],
): Promise<string | null> => {
  const plan = await planWith(options)
  const components = (plan as { components?: { componentId?: string; embed?: { url?: string } }[] })
    ?.components
  return components?.find((c) => c.componentId?.startsWith('agent.embed'))?.embed?.url ?? null
}

/** 그 방 계획의 `[조각 id, 사람이 읽는 이름]` 목록 */
const componentNames = async (
  options: Parameters<typeof planWith>[0],
): Promise<[string, string][]> => {
  const plan = await planWith(options)
  const components = (plan as { components?: { componentId?: string; accessibility?: { name?: string } }[] })
    ?.components
  return (components ?? []).map((c) => [c.componentId ?? '', c.accessibility?.name ?? ''])
}

/**
 * **한 화면에 같은 제목이 둘 뜨지 않는다.**
 *
 * 조각 안에 그 화면 자신의 제목이 이미 있다. 카드가 답해야 하는 것은 «이 안이
 * 무엇인가»가 아니라 **«이것이 누구의 화면인가»**이고, 그것은 안에서 알 수 없다.
 */
test('프레임 카드의 제목은 사이트 주소다 — 안의 제목을 되풀이하지 않는다', async () => {
  const names = await componentNames({ cardUrl: 'localhost', embedName: '가계부 스냅샷' })
  const embed = names.find(([id]) => id.startsWith('agent.embed'))
  assert.ok(embed?.[1]?.startsWith('localhost:'), `사이트 주소여야 한다: ${embed?.[1]}`)
})

/**
 * **사다리의 칸은 대안이지 겹치는 것이 아니다.**
 *
 * 프레임 안에 이미 그 입력이 있는데 society가 같은 입력을 또 그리면 **같은 일을
 * 하는 곳이 둘**이 되고, 어느 쪽에 넣은 것이 저장되는지 사람이 알 수 없다.
 */
test('실제 화면이 있으면 자체 입력 카드를 내지 않는다', async () => {
  const withEmbed = await componentNames({ cardUrl: 'localhost', need: true, embedName: '입력' })
  assert.equal(withEmbed.some(([id]) => id.startsWith('agent.input')), false)

  // 화면이 없으면 그 칸으로 내려간다 — 자체 카드가 그때의 자리다
  const withoutEmbed = await componentNames({ cardUrl: 'localhost', need: true })
  assert.equal(withoutEmbed.some(([id]) => id.startsWith('agent.input')), true)
})

/**
 * **프레임이 거부될 것을 미리 안다.**
 *
 * `X-Frame-Options`를 세운 페이지는 브라우저가 막고 화면에는 **빈 칸만 남는다** —
 * 무엇이 잘못됐는지 어디에도 나타나지 않는다. 서버에서 헤더를 보면 그 전에 안다.
 */
test('프레임을 거부하는 페이지는 들이지 않는다', async () => {
  assert.equal(await embedUrlOf({ cardUrl: 'localhost', frameOptions: 'DENY' }), null)
})

/**
 * **`HEAD`를 안 받는 서버가 흔하다.**
 *
 * 실제로 afo가 `405`를 냈고, 그것을 «막혔다»로 읽어 **막은 적 없는 화면이 방에 안
 * 떴다.** 거절이면 `GET`으로 다시 묻는다 — 헤더를 보는 것이 목적이다.
 */
test('HEAD 를 거절하면 GET 으로 다시 묻는다', async () => {
  const url = await embedUrlOf({ cardUrl: 'localhost', headStatus: 405 })
  assert.ok(url?.startsWith('http://localhost:'), `들여야 한다: ${url}`)
})

/** 확인하지 못한 것을 «열려 있다»로 읽으면 빈 칸이 뜬다. **모르면 막힘으로 본다.** */
test('헤더를 물어보지 못하면 들이지 않는다', async () => {
  assert.equal(await embedUrlOf({ cardUrl: 'localhost', headFails: true }), null)
})

/** 우리 주소를 모르면 «이 카드가 우리를 가리키는가»를 가릴 수 없다. **모르면 거부한다.** */
test('우리 주소가 설정되지 않으면 아무것도 들이지 않는다', async () => {
  assert.equal(
    await embedUrlOf({ cardUrl: 'localhost', ourOrigin: undefined }),
    null,
  )
})

/**
 * **카드 하나가 API 하나다**(주관자 확정 — *"모든 api가 가능한 카드"*).
 *
 * 표면이 여러 장을 내면 장마다 자기 조각이 붙는다. 그리고 **카드가 선언한 조각을
 * 장마다 덧붙이지 않는다** — 그랬다면 한 화면이 방에 여러 번 뜬다.
 */
test('표면이 카드 여럿을 내면 장마다 자기 조각이 붙는다', async () => {
  const names = await componentNames({ cardUrl: 'localhost', cardsWithOwnEmbeds: true })
  const ids = names.map(([id]) => id)

  // 장이 둘이므로 번호가 붙는다 — 하나뿐일 때는 붙지 않는다(위 시험들이 그렇다)
  assert.ok(ids.includes('agent.read.0'), `첫째 장이 없다: ${ids.join(' ')}`)
  assert.ok(ids.includes('agent.read.1'), `둘째 장이 없다: ${ids.join(' ')}`)

  const embeds = names.filter(([id]) => id.startsWith('agent.embed'))
  assert.equal(embeds.length, 2, `장마다 하나씩이어야 한다: ${embeds.map(([id]) => id).join(' ')}`)
  assert.deepEqual(
    embeds.map(([id]) => id).sort(),
    ['agent.embed.0.0', 'agent.embed.1.0'],
  )
})

/**
 * society 자신의 방 — **여기서 파티가 생기고 사람이 찬다.**
 *
 * 주관자 확정 — *"society 자체도 채널에 포함"* · ***"사람을 찾지 않고 파티를
 * 만들거나 파티에 들어간다."***
 */
test('길드 방에서 파티를 만들고 들어간다 — 내 파티는 개인 공간에', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const { rows } = await pool.query<{ id: string; kind: string }>(
    "select id, kind from channel where kind in ('C0', 'C4')",
  )
  const home = rows.find((row) => row.kind === 'C0')
  const guild = rows.find((row) => row.kind === 'C4')
  assert.ok(home, 'society 방이 없다 — 030 마이그레이션이 돌지 않았다')
  assert.ok(guild, '길드 방이 없다')

  // 남이 연 파티에 빈 역할이 하나 있다.
  const owner = randomUUID()
  await pool.query(
    "insert into participant (id, kind, display_name) values ($1, 'person', '주인')",
    [owner],
  )
  const opened = await createParty([{ key: 'lead', label: '리드' }, { key: 'design', label: '도안' }])
  // `Draft`에서는 아무도 못 들어간다 — 모집을 시작해야 자리가 열린다
  await transition(opened.partyId, 'Recruiting', owner)
  await fillRole(opened.partyId, 'lead', owner)

  const viewer = randomUUID()
  await pool.query(
    "insert into participant (id, kind, display_name) values ($1, 'person', '보는이')",
    [viewer],
  )

  const roomOf = (id: string, kind: string, title: string) =>
    ({ channelId: id, kind, partyId: null, title, soleMemberName: null, agents: [],
      surfaceAnsName: null }) as unknown as Parameters<typeof planForChannel>[0]

  const namesOf = (plan: Awaited<ReturnType<typeof planForChannel>>) =>
    ((plan?.plan as { components?: { accessibility?: { name?: string } }[] })?.components ?? [])
      .map((c) => c.accessibility?.name ?? '')

  // **파티 창설·가입은 길드에서** — 결합이 일어나는 자리는 모집단이다.
  const summary = roomOf(guild.id, 'C4', 'aguild')
  const planned = await planForChannel(summary, undefined, undefined, viewer)
  assert.ok(planned !== null)
  const names = namesOf(planned)
  assert.ok(names.includes('파티 만들기'), `파티 만들기가 없다: ${names.join(' / ')}`)
  assert.ok(names.includes('들어갈 파티'), `들어갈 파티가 없다: ${names.join(' / ')}`)
  assert.ok(!names.includes('내 파티'), `내 파티가 길드 방에 있다: ${names.join(' / ')}`)

  // **기본 채널은 개인 공간** — 내가 어디에 속했는가가 거기 선다.
  const homePlan = await planForChannel(roomOf(home.id, 'C0', 'society'), undefined, undefined, viewer)
  const homeNames = namesOf(homePlan)
  assert.ok(homeNames.includes('내 파티'), `내 파티가 없다: ${homeNames.join(' / ')}`)
  assert.ok(!homeNames.includes('파티 만들기'), `창설이 개인 공간에 있다: ${homeNames.join(' / ')}`)

  // **빈 역할마다 버튼 하나다** — 파티 단위로 두면 어느 자리에 들어가는지를
  // 사람이 고를 수 없다. `lead`는 찼으므로 이 파티에서는 `design` 하나뿐이다.
  //
  // **다른 시험이 연 파티도 목록에 있다** — 그것이 맞는 동작이므로 이 파티의
  // 것만 골라서 본다.
  const joinsOf = (plan: Awaited<ReturnType<typeof planForChannel>>) =>
    [...(plan?.actions.values() ?? [])].filter(
      (a) => a.kind === 'party.join' && a.partyId === opened.partyId,
    )
  assert.deepEqual(joinsOf(planned), [
    { kind: 'party.join', partyId: opened.partyId, roleKey: 'design' },
  ])

  // **내가 든 파티는 «들어갈 파티»에 없다.**
  await fillRole(opened.partyId, 'design', viewer)
  const after = await planForChannel(summary, undefined, undefined, viewer)
  assert.deepEqual(joinsOf(after), [], '이미 든 파티가 목록에 남았다')
})

/**
 * **확인이 도착해야 흐름이 이어진다.**
 *
 * 고용은 *"역할 보유자 전원이 그 계약을 확인"*해야 열린다. 그런데 계약이
 * 생겼다는 사실이 **다른 사람 화면에 뜨는 경로가 없었다** — 만든 사람만 알고,
 * 나머지는 모르고, 고용은 영영 409였다.
 */
test('계약이 서면 아직 확인 안 한 사람에게 확인 대기가 뜬다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const [lead, mate] = [randomUUID(), randomUUID()]
  await pool.query(
    "insert into participant (id, kind, display_name) values ($1,'person','리드'),($2,'person','동료')",
    [lead, mate],
  )
  const party = await createParty([{ key: 'lead', label: '리드' }, { key: 'mate', label: '동료' }])
  await transition(party.partyId, 'Recruiting', lead)
  await fillRole(party.partyId, 'lead', lead)
  await fillRole(party.partyId, 'mate', mate)
  await transition(party.partyId, 'Contracting', lead)

  const agent = randomUUID()
  await pool.query(
    "insert into participant (id, kind, display_name, ans_name, trust_tier) values ($1,'agent','붙을 에이전트',$2,'domain')",
    [agent, `pending-${agent}.chofam.ans`],
  )
  const contractId = await registerContract(
    party.partyId, 'ref:doc', 'h1', 7, agent, { ref: 'ref:quote', hash: 'h2' }, lead,
  )

  const summary = { channelId: party.channelId, kind: 'C1', partyId: party.partyId, title: null,
    soleMemberName: null, agents: [], surfaceAnsName: null } as unknown as Parameters<typeof planForChannel>[0]

  const seenBy = async (who: string) => {
    const plan = await planForChannel(summary, undefined, undefined, who)
    return [...(plan?.actions.values() ?? [])].filter((a) => a.kind === 'contract.confirm')
  }

  // 만든 사람도 아직 확인하지 않았다 — **만든 것과 확인한 것은 다르다.**
  assert.deepEqual(await seenBy(lead), [{ kind: 'contract.confirm', partyId: party.partyId, contractId }])
  assert.deepEqual(await seenBy(mate), [{ kind: 'contract.confirm', partyId: party.partyId, contractId }])

  // 확인하면 그 사람 화면에서만 사라진다 — 나머지는 그대로 기다린다.
  await confirm(party.partyId, mate, contractId)
  assert.deepEqual(await seenBy(mate), [], '확인했는데 대기가 남았다')
  assert.equal((await seenBy(lead)).length, 1, '남의 확인이 내 대기를 지웠다')

  // 역할 보유자가 아니면 보이지 않는다.
  assert.deepEqual(await seenBy(randomUUID()), [])
})

/**
 * **스카웃 넷은 society에 있다**(주관자 확정) — 계약은 파티가 맺지만 **찾는
 * 일은 개인이 한다.**
 */
test('스카웃 넷은 단가가 등재된 에이전트만 내고, 파티가 정해져야 버튼이 뜬다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const { rows } = await pool.query<{ id: string }>("select id from channel where kind = 'C0'")
  const home = rows[0]
  assert.ok(home)

  const who = randomUUID()
  await pool.query("insert into participant (id, kind, display_name) values ($1,'person','고르는이')", [who])

  const summary = { channelId: home.id, kind: 'C0', partyId: null, title: 'society',
    soleMemberName: null, agents: [], surfaceAnsName: null } as unknown as Parameters<typeof planForChannel>[0]
  const agent = randomUUID()

  // **다른 시험이 등재한 단가도 목록에 있다** — 그것이 맞는 동작이므로
  // 이 에이전트의 것만 골라서 본다.
  const hiresOf = async (chosen?: string) =>
    [...((await planForChannel(summary, undefined, undefined, who, chosen))?.actions.values() ?? [])]
      .filter((a) => a.kind === 'contract.create' && a.agentRef === agent)

  // 파티가 없으면 버튼이 없다 — 어느 파티로 계약할지가 정해지지 않는다.
  assert.deepEqual(await hiresOf(), [])

  await pool.query(
    "insert into participant (id, kind, display_name, ans_name, trust_tier) values ($1,'agent','스카웃',$2,'domain')",
    [agent, `scout-${agent}.chofam.ans`],
  )

  // **단가가 없으면 목록에도 없다** — 보이는데 안 되는 버튼을 만들지 않는다.
  const party = await createParty([{ key: 'solo2', label: '혼자' }])
  await transition(party.partyId, 'Recruiting', who)
  await fillRole(party.partyId, 'solo2', who)
  assert.deepEqual(await hiresOf(), [], '단가 없는 에이전트가 목록에 섰다')

  await registerPrice(agent, 'consult', 7, 'operator')

  // 파티가 하나뿐이면 그것이 곧 지금 파티다 — 버튼 하나짜리 선택은 선택이 아니다.
  const hires = await hiresOf()
  assert.equal(hires.length, 1, `버튼이 없다: ${JSON.stringify(hires)}`)
  assert.deepEqual(hires[0], {
    kind: 'contract.create', partyId: party.partyId, agentRef: agent, mode: 'consult',
  })
})

/**
 * **말한 것이 카드를 바꾸는데, 바뀐 화면만으로는 왜 바뀌었는지 알 수 없다.**
 *
 * 주관자 확정 — *"사용자 채팅에 society가 상단에 응답하고 채널의 카드에 반영"*.
 */
test('말하면 society가 카드 위에서 무엇을 반영했는지 답한다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const { rows } = await pool.query<{ id: string }>("select id from channel where kind = 'C4'")
  const guild = rows[0]
  assert.ok(guild)

  const who = randomUUID()
  await pool.query("insert into participant (id, kind, display_name) values ($1,'person','말하는이')", [who])

  const room = (surface: string | null) =>
    ({ channelId: guild.id, kind: 'C4', partyId: null, title: 'aguild', soleMemberName: null,
      agents: [], surfaceAnsName: surface }) as unknown as Parameters<typeof planForChannel>[0]

  const namesOf = async (channel: Parameters<typeof planForChannel>[0], ask?: string) =>
    (((await planForChannel(channel, undefined, undefined, who, undefined, ask))
      ?.plan as { components?: { accessibility?: { name?: string } }[] })?.components ?? [])
      .map((c) => c.accessibility?.name ?? '')

  // 말이 없으면 답할 것도 없다.
  assert.ok(!(await namesOf(room('guild.watch.v1'))).includes('society가 한 일'))

  const answered = await planForChannel(
    room('guild.watch.v1'), undefined, undefined, who, undefined, '라이선스 만료된 거',
  )
  // slime은 `summary`를 `accessibility`가 아니라 **`text[]`**로 낸다.
  const echo = ((answered?.plan as {
    components?: { accessibility?: { name?: string }; text?: string[] }[]
  })?.components ?? []).find((c) => c.accessibility?.name === 'society가 한 일')
  assert.ok(echo, 'society의 답이 없다')
  const told = (echo.text ?? []).join(' ')

  // **무엇을 했고 어떻게 되었는지** — 둘 다 있어야 한다.
  assert.match(told, /전했습니다/, `한 일이 없다: ${told}`)
  // 이 시험에서는 상대에 닿지 못한다 — 그것도 «어떻게 되었는지»다.
  assert.match(told, /받지 못했습니다|낼 카드가 없다|장이 왔습니다/, `결과가 없다: ${told}`)

  // **표면이 없는 방에서는 내지 않는다** — 반영할 곳이 없다.
  assert.ok(!(await namesOf(room(null), '라이선스')).includes('society가 한 일'))
})

/**
 * **읽는다고 적은 상대에게만 말을 전하고, 그 방에서만 전했다고 적는다.**
 *
 * 종전에는 표면이 있기만 하면 `?ask=`를 붙여 보내고 「전했습니다」를 적었다.
 * 그런데 **읽는 표면은 하나뿐이었다** — 나머지는 질의를 인자로 받지도 않는다.
 * 그 방에서 사람은 「말이 반영된다」고 배우는데 **카드는 늘 같은 것**이었다.
 *
 * 규격 §3.1의 `params.ask`가 그 자리다. **보내는 자리와 말하는 자리가 같은
 * 조건을 본다** — 하나만 고치면 이 결함이 그대로 돌아온다.
 */
const askedOf = async (declaresAsk: boolean): Promise<{ query: string | null; names: string[] }> => {
  let query: string | null = null
  const server = createServer((request, response) => {
    const path = (request.url ?? '').split('?')[0]
    if (path === '/surface') {
      // **무엇이 왔는지 여기서만 알 수 있다.** 「안 보냈다」는 받는 쪽에서 봐야 한다
      query = (request.url ?? '').includes('?') ? (request.url ?? '').split('?')[1] ?? '' : ''
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify([{ title: '한 장', text: '내용' }]))
      return
    }
    response.setHeader('content-type', 'application/json')
    response.end(
      JSON.stringify({
        name: 'embed.test.v1',
        version: '1',
        capabilities: {
          extensions: [
            { uri: 'https://cho-fam.com/ans/v1', params: { name: 'embed.test.v1' } },
            {
              uri: 'https://cho-fam.com/channel-surface/v1',
              params: { path: '/surface', auth: 'delegated', ...(declaresAsk ? { ask: true } : {}) },
            },
          ],
        },
      }),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0

  const previous = process.env['AGENT_ENDPOINTS']
  process.env['AGENT_ENDPOINTS'] = JSON.stringify({
    'embed.test.v1': `http://127.0.0.1:${port}/a2a`,
  })
  forgetCards()
  try {
    const planned = await planForChannel(
      {
        channelId: randomUUID(),
        kind: 'C3',
        partyId: null,
        agents: [{ participantId: 'x', displayName: '시험', ansName: 'embed.test.v1' }],
        title: null,
        soleMemberName: null,
      } as never,
      undefined,
      'TOK',
      undefined,
      undefined,
      '라이선스 보여줘',
    )
    const names = (
      ((planned?.plan as { components?: { accessibility?: { name?: string } }[] })?.components ?? [])
    ).map((c) => c.accessibility?.name ?? '')
    return { query, names }
  } finally {
    if (previous === undefined) delete process.env['AGENT_ENDPOINTS']
    else process.env['AGENT_ENDPOINTS'] = previous
    forgetCards()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('ask 를 선언한 표면에만 말을 전하고 그 방에서만 전했다고 적는다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const declared = await askedOf(true)
  assert.match(declared.query ?? '', /ask=/, `선언했으면 보내야 한다: ${declared.query}`)
  assert.ok(declared.names.includes('society가 한 일'), '선언했으면 무엇을 했는지 적어야 한다')

  // **선언이 없으면 아무것도 안 보내고 아무 말도 안 한다.** 조용히 종전대로 돈다 —
  // 카드는 그대로 오고, 다만 society가 «전했다»고 말하지 않는다.
  const silent = await askedOf(false)
  assert.equal(silent.query, '', `선언이 없으면 붙이지 않는다: ${silent.query}`)
  assert.ok(
    !silent.names.includes('society가 한 일'),
    '선언이 없는데 전했다고 적으면 그것이 그 결함이다',
  )
})

/**
 * **얼마가 있는지는 쓰기 전에 알아야 한다** — 말을 걸면 팸이 나가고 고용도
 * 팸으로 한다(주관자 확정, 2026-08-29).
 */
test('잔액은 타이틀에, 적립은 조각에 뜬다', async (t) => {
  if (CORE === undefined || CORE === '') {
    t.skip('SLIME_CORE_PATH 없음')
    return
  }

  const { rows } = await pool.query<{ id: string }>("select id from channel where kind = 'C0'")
  const home = rows[0]
  assert.ok(home)

  const who = randomUUID()
  await pool.query("insert into participant (id, kind, display_name) values ($1,'person','지갑')", [who])
  // **`solo`는 예약된 역할 이름이라 `createParty`로는 못 만든다** — 등록이
  // 여는 것과 같은 모양을 직접 세운다(`createSoloParty`).
  const solo = { partyId: randomUUID(), channelId: randomUUID() }
  // **이름이 있어야 타이틀이 선다**(`labelOf`) — 잔액은 그 타이틀에 붙는다.
  // 실제 솔로 파티는 이름이 없어도 `soleMemberName`(닉네임)이 그 자리를 채운다.
  await pool.query("insert into party (id, state, title) values ($1, 'Recruiting', '지갑 파티')", [solo.partyId])
  await pool.query(
    "insert into party_role (party_id, role_key, filled_by) values ($1, 'solo', $2)",
    [solo.partyId, who],
  )
  await pool.query(
    "insert into channel (id, kind, party_id) values ($1, 'C1', $2)",
    [solo.channelId, solo.partyId],
  )

  await pool.query(
    "insert into credit_lot (id, party_id, amount, expires_at) values (gen_random_uuid(), $1, 12, now() + interval '1 month')",
    [solo.partyId],
  )

  const summaryOf = async (
    channel: Parameters<typeof planForChannel>[0],
    name: string,
  ): Promise<string> => {
    const plan = await planForChannel(channel, undefined, undefined, who)
    const found = ((plan?.plan as {
      components?: { accessibility?: { name?: string }; text?: string[] }[]
    })?.components ?? []).find((c) => c.accessibility?.name === name)
    return (found?.text ?? []).join(' ')
  }

  const homeRoom = { channelId: home.id, kind: 'C0', partyId: null, title: 'society',
    soleMemberName: null, agents: [], surfaceAnsName: null } as unknown as Parameters<typeof planForChannel>[0]

  /** 타이틀 조각의 이름 — **잔액이 거기 붙는다**(주관자 확정, 2026-08-29). */
  const titleOf = async (channel: Parameters<typeof planForChannel>[0]): Promise<string> => {
    const plan = await planForChannel(channel, undefined, undefined, who)
    const found = ((plan?.plan as { components?: { componentId?: string; accessibility?: { name?: string } }[] })
      ?.components ?? []).find((c) => c.componentId === 'channel')
    return found?.accessibility?.name ?? ''
  }

  // **표기는 초팸이다**(주관자 확정 ②③) — 12팸 = 0.012초팸.
  assert.match(await titleOf(homeRoom), /society · 0\.012 초팸/)
  // 따로 낸 조각은 없다 — 지나가는 조각이 되면 정작 쓸 때 안 보인다.
  assert.equal(await summaryOf(homeRoom, '내 팸'), '')

  // **잔고와 적립은 다르다** — 쓴 만큼 잔고는 줄지만 적립은 줄지 않는다.
  await pool.query(
    "insert into credit_entry (id, party_id, lot_id, kind, amount, reason) select gen_random_uuid(), $1, id, 'consume', 5, 'test' from credit_lot where party_id = $1",
    [solo.partyId],
  )
  const partyRoom = { channelId: solo.channelId, kind: 'C1', partyId: solo.partyId, title: '지갑 파티',
    soleMemberName: null, agents: [], surfaceAnsName: null } as unknown as Parameters<typeof planForChannel>[0]
  // **타이틀은 «지금», 조각은 «그동안»** — 쓴 만큼 잔고는 줄지만 적립은 줄지 않는다.
  assert.match(await titleOf(partyRoom), /0\.007 초팸/, '타이틀에 잔고가 없다')
  const told = await summaryOf(partyRoom, '파티 적립')
  assert.match(told, /그동안 0\.012 초팸/, `적립이 없다: ${told}`)
})
