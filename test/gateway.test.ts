import assert from 'node:assert/strict'
import { type Server, createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import type { ConsultRequest } from '../src/gateway.js'
import { migrate } from '../src/migrate.js'
import { pid } from '../src/pseudonym.js'
import { buildServer } from '../src/server.js'

/**
 * 상대 에이전트 대역. mentor·ethos·afo 저장소가 이 세션에 없으므로
 * A2A 수신측을 세워 **society가 무엇을 보내는가**를 검증한다.
 * Task 왕복의 상대편 절반은 실제 상대가 서야 닫힌다.
 */
type Received = { authorization: string | undefined; taskId: string; request: ConsultRequest }

const received: Received[] = []
let mode: 'input-required' | 'completed' | 'credits' | 'safety' = 'completed'
let agent: Server
const endpoints: Record<string, string> = {}

before(async () => {
  agent = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', () => {
      const call = JSON.parse(raw) as {
        id: string
        params: { message: { taskId: string; parts: { data: ConsultRequest }[] } }
      }
      const part = call.params.message.parts[0]
      assert.ok(part)
      received.push({
        authorization: request.headers.authorization,
        taskId: call.params.message.taskId,
        request: part.data,
      })

      response.setHeader('content-type', 'application/json')
      const reply = (payload: object): void =>
        response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, ...payload }))

      if (mode === 'credits') {
        reply({
          error: {
            code: -32000,
            message: '크레딧이 부족하다 — 깊은 결정 5',
            data: { code: 'INSUFFICIENT_CREDITS' },
          },
        })
        return
      }
      if (mode === 'safety') {
        reply({
          error: {
            code: -32001,
            message: 'safety',
            data: { code: 'SAFETY_LIMITED', payload: '전문가와 이야기해 보시길 권합니다' },
          },
        })
        return
      }

      // 같은 taskId로 다시 오면 같은 세션을 이어 준다
      const state = mode === 'input-required' && received.length === 1 ? 'input-required' : 'completed'
      reply({
        result: {
          id: call.params.message.taskId,
          status: { state, message: { parts: [{ text: state === 'input-required' ? '예산 가정을 명확히 해 주십시오' : '정리하면 셋입니다' }] } },
          agent: { id: 'ethos', version: '1.4.0' },
        },
      })
    })
  })

  await new Promise<void>((resolve) => agent.listen(0, '127.0.0.1', resolve))
  const address = agent.address()
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`
  for (const name of ['mentor.chofam.ans', 'ethos.chofam.ans', 'afo.chofam.ans']) {
    endpoints[name] = base
  }
  process.env['AGENT_ENDPOINTS'] = JSON.stringify(endpoints)
  process.env['AGENT_SERVICE_TOKEN'] = 'service-secret'

  await migrate()
  await pool.query('truncate participant cascade')
})

const app = buildServer()

after(async () => {
  await new Promise<void>((resolve) => agent.close(() => resolve()))
  await app.close()
  await pool.end()
})

const registerAgents = async (): Promise<void> => {
  for (const ansName of Object.keys(endpoints)) {
    await app.inject({
      method: 'POST',
      url: '/participants',
      payload: { kind: 'agent', displayName: ansName, ansName, trustTier: 'domain' },
    })
  }
}

const openChannelWith = async (memberRef: string): Promise<string> => {
  const channelId = (
    await app.inject({ method: 'POST', url: '/channels', payload: {} })
  ).json().id as string
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/members`,
    payload: { memberKind: 'person', memberRef },
  })
  return channelId
}

const consult = async (
  channelId: string,
  payload: Record<string, unknown>,
): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
  const response = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/consults`,
    payload,
  })
  return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
}

test('ethos 자문이 input-required로 되돌아오고 이어받아 completed까지 간다', async () => {
  await registerAgents()
  received.length = 0
  mode = 'input-required'

  const channelId = await openChannelWith('alice')
  const started = await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'ethos.chofam.ans',
    utterance: '예산을 어떻게 잡을까요',
    userToken: 'dex-token-alice',
  })
  assert.equal(started.statusCode, 201)
  assert.equal(started.body['state'], 'input-required')

  const answered = await app.inject({
    method: 'POST',
    url: `/consults/${started.body['consultId']}/answers`,
    payload: { participantRef: 'alice', answer: '상한 300만원입니다', userToken: 'dex-token-alice' },
  })
  assert.equal(answered.statusCode, 200)
  assert.equal((answered.json() as { state: string }).state, 'completed')

  // 재시도해도 같은 세션이다 — 새 Task를 만들면 맥락이 끊긴다
  assert.equal(received.length, 2)
  assert.equal(received[0]?.taskId, received[1]?.taskId)
  assert.equal(started.body['taskId'], received[0]?.taskId)

  const messages = (
    await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  ).json() as { authorKind: string; authorRef: string | null; body: string }[]
  const fromAgent = messages.filter((message) => message.authorKind === 'agent')
  assert.equal(fromAgent.length, 2)
  assert.equal(fromAgent[0]?.authorRef, 'ethos.chofam.ans')
  assert.equal(fromAgent[1]?.body, '정리하면 셋입니다')
})

test('mentor 요청에 참여자 식별자가 어떤 형태로도 없다', async () => {
  received.length = 0
  mode = 'completed'

  const channelId = await openChannelWith('alice')
  const started = await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'mentor.chofam.ans',
    utterance: '벽화 기법을 배우려면',
  })
  assert.equal(started.statusCode, 201)

  const sent = received[0]
  assert.ok(sent)

  // 실명도 가명도 없다. 비식별 경로는 참여자 참조를 아예 싣지 않는다
  assert.equal(sent.request.participantPid, undefined)
  assert.equal(sent.request.partyPid, undefined)
  assert.deepEqual(Object.keys(sent.request).sort(), ['channelKind', 'utterance'])

  const wire = JSON.stringify(sent.request)
  assert.ok(!wire.includes('alice'))
  assert.ok(!wire.includes(pid('participant', 'alice')))
  assert.ok(!wire.includes(channelId))

  // 감사 증적에서도 같다 — 로그가 이 사실의 근거다
  const exchanges = (
    await app.inject({ method: 'GET', url: `/consults/${started.body['consultId']}/exchanges` })
  ).json() as { direction: string; payload: Record<string, unknown> }[]
  const logged = exchanges.find((exchange) => exchange.direction === 'request')
  assert.ok(logged)
  assert.equal(logged.payload['participantPid'], undefined)
  assert.ok(!JSON.stringify(logged.payload).includes('alice'))
})

test('mentor는 서비스 신원, ethos·afo는 사용자 대리로 부른다', async () => {
  received.length = 0
  mode = 'completed'
  const channelId = await openChannelWith('alice')

  await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'mentor.chofam.ans',
    utterance: '질문',
  })
  assert.equal(received[0]?.authorization, 'Bearer service-secret')

  await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'afo.chofam.ans',
    utterance: '질문',
    userToken: 'dex-token-alice',
  })
  assert.equal(received[1]?.authorization, 'Bearer dex-token-alice')

  // 대리 경로는 사용자 토큰 없이 부르지 않는다
  const missing = await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'ethos.chofam.ans',
    utterance: '질문',
  })
  assert.equal(missing.statusCode, 401)
})

test('afo 요청도 가명으로만 나간다', async () => {
  received.length = 0
  mode = 'completed'
  const channelId = await openChannelWith('alice')

  await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'afo.chofam.ans',
    utterance: '정산 배분을 봐 주세요',
    userToken: 'dex-token-alice',
  })

  const sent = received[0]
  assert.equal(sent?.request.participantPid, pid('participant', 'alice'))
  assert.ok(!JSON.stringify(sent?.request).includes('alice'))
})

test('호명된 발화 하나만 전달된다 — 방의 다른 발화는 나가지 않는다 (D-16 ①)', async () => {
  received.length = 0
  mode = 'completed'

  const channelId = await openChannelWith('alice')
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/members`,
    payload: { memberKind: 'person', memberRef: 'bob' },
  })
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/messages`,
    payload: { authorRef: 'bob', body: '어제 강남에서 김 대리를 만났는데' },
  })

  await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'mentor.chofam.ans',
    utterance: '벽화 기법을 배우려면',
  })

  const wire = JSON.stringify(received[0]?.request)
  assert.ok(!wire.includes('김 대리'), '방의 다른 발화가 나갔다')
  assert.ok(!wire.includes('bob'))
  assert.equal(received[0]?.request.utterance, '벽화 기법을 배우려면')
})

test('자문을 발의한 사람만 이어받을 수 있다', async () => {
  received.length = 0
  mode = 'input-required'

  const channelId = await openChannelWith('alice')
  const started = await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'ethos.chofam.ans',
    utterance: '질문',
    userToken: 'dex-token-alice',
  })

  const byOther = await app.inject({
    method: 'POST',
    url: `/consults/${started.body['consultId']}/answers`,
    payload: { participantRef: 'bob', answer: '가로채기', userToken: 'dex-token-bob' },
  })
  assert.equal(byOther.statusCode, 403)
})

test('크레딧 부족은 채널에 남지 않고 발의자에게만 간다 (ethos 의무 1)', async () => {
  received.length = 0
  mode = 'credits'

  const channelId = await openChannelWith('alice')
  const started = await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'ethos.chofam.ans',
    utterance: '질문',
    userToken: 'dex-token-alice',
  })

  assert.equal(started.body['state'], 'failed')
  assert.match(started.body['privateDetail'] as string, /크레딧/)
  assert.equal(started.body['messageId'], null, '채널에 게시됐다')

  const messages = (
    await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  ).json() as { body: string }[]
  for (const message of messages) {
    assert.ok(!message.body.includes('크레딧'), '잔액 상세가 채널에 남았다')
  }
})

test('안전 게이트 종료는 failed로 삼켜지지 않고 원문이 채널에 남는다 (ethos 의무 3)', async () => {
  received.length = 0
  mode = 'safety'

  const channelId = await openChannelWith('alice')
  const started = await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'ethos.chofam.ans',
    utterance: '질문',
    userToken: 'dex-token-alice',
  })

  assert.equal(started.body['state'], 'safety-limited')
  assert.notEqual(started.body['state'], 'failed')

  const messages = (
    await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  ).json() as { authorKind: string; body: string }[]
  const posted = messages.find((message) => message.authorKind === 'agent')
  assert.equal(posted?.body, '전문가와 이야기해 보시길 권합니다', '안내 원문이 그대로 닿지 않았다')
})

test('자문이 종단에 닿으면 society.agent.consult가 발행된다', async () => {
  mode = 'completed'
  const channelId = await openChannelWith('alice')
  const before = await pool.query<{ count: string }>(
    "select count(*) as count from outbox where type = 'society.agent.consult'",
  )

  await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'ethos.chofam.ans',
    utterance: '질문',
    userToken: 'dex-token-alice',
  })

  const { rows } = await pool.query<{ data: Record<string, unknown>; count: string }>(
    "select data from outbox where type = 'society.agent.consult' order by id desc limit 1",
  )
  const after = await pool.query<{ count: string }>(
    "select count(*) as count from outbox where type = 'society.agent.consult'",
  )
  assert.equal(Number(after.rows[0]?.count), Number(before.rows[0]?.count) + 1)

  assert.deepEqual(rows[0]?.data, {
    channelKind: 'C1',
    agentId: 'ethos',
    agentVersion: '1.4.0',
    adopted: null,
  })
})

test('채널 구성원이 아니면 자문을 열 수 없고, Directory에 없는 에이전트는 부르지 못한다', async () => {
  mode = 'completed'
  const channelId = await openChannelWith('alice')

  const notMember = await consult(channelId, {
    initiatorRef: 'mallory',
    ansName: 'ethos.chofam.ans',
    utterance: '질문',
    userToken: 'token',
  })
  assert.equal(notMember.statusCode, 403)

  const unknown = await consult(channelId, {
    initiatorRef: 'alice',
    ansName: 'unknown.chofam.ans',
    utterance: '질문',
    userToken: 'token',
  })
  assert.equal(unknown.statusCode, 400, '호출 정책이 없는 이름은 거부해야 한다')
})
