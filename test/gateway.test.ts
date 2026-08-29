import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import type { ConsultRequest } from '../src/gateway.js'
import { migrate } from '../src/migrate.js'
import { ADOPTION_WINDOW_MS, forgetCards, judgeConsults, readCard } from '../src/gateway.js'
import { pid } from '../src/pseudonym.js'
import { buildServer } from '../src/server.js'
import { type Actor, ensurePepper, makeActor, operatorAuth, startIssuer, stopIssuer } from './support.js'

/**
 * 상대 에이전트 대역. mentor·ethos·afo 저장소가 이 세션에 없으므로
 * A2A 수신측을 세워 **society가 무엇을 보내는가**를 검증한다.
 * Task 왕복의 상대편 절반은 실제 상대가 서야 닫힌다.
 */
type Part = { kind: string; text?: string; data?: { skill?: string; input?: ConsultRequest } }
type Received = {
  authorization: string | undefined
  taskId: string
  messageId: string
  parts: Part[]
  metadata?: { skillId?: string }
}

/** 멱등 키 → 세션. ethos가 같은 키에 같은 세션을 돌려주는 것을 흉내 낸다 (G1) */
const sessions = new Map<string, string>()

const app = buildServer()
let alice: Actor
let bob: Actor
const received: Received[] = []
let mode: 'input-required' | 'completed' | 'credits' | 'safety' = 'completed'
/** 상대가 발급하는 세션 id를 고정한다. undefined면 대역 기본값(uuid) */
let idOverride: string | undefined
let agent: Server
const endpoints: Record<string, string> = {}

before(async () => {
  await ensurePepper()
  agent = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', () => {
      // 카드 요청은 별도로 답한다 — agent id·version은 응답이 아니라 여기서 읽힌다
      if (request.url?.endsWith('/agent-card.json')) {
        response.setHeader('content-type', 'application/json')
        response.end(
          JSON.stringify({
            name: 'STUB',
            version: '2.1.0',
            capabilities: {
              extensions: [
                { uri: 'https://cho-fam.com/ans/v1', params: { name: 'stub.chofam.ans' } },
              ],
            },
          }),
        )
        return
      }

      const call = JSON.parse(raw) as {
        id: string
        params: {
          metadata?: { skillId?: string }
          message: { taskId: string; messageId: string; parts: Part[] }
        }
      }
      received.push({
        authorization: request.headers.authorization,
        taskId: call.params.message.taskId,
        messageId: call.params.message.messageId,
        parts: call.params.message.parts,
        ...(call.params.metadata && { metadata: call.params.metadata }),
      })

      response.setHeader('content-type', 'application/json')
      const reply = (payload: object): void =>
        response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, ...payload }))

      // 상대가 발급하는 세션 id. 대역은 uuid를 주지만 A2A id는 불투명 문자열이므로
      // 그렇지 않은 상대를 흉내 낼 수 있어야 한다.
      // **같은 멱등 키가 다시 오면 같은 세션을 돌려준다** — ethos의 replayed다
      const sessionId =
        idOverride ??
        call.params.message.taskId ??
        sessions.get(call.params.message.messageId) ??
        call.id
      sessions.set(call.params.message.messageId, sessionId)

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
      // 안전 게이트는 error가 아니라 completed Task로 온다 (5차 답변 Q5-1-5)
      if (mode === 'safety') {
        reply({
          result: {
            id: sessionId,
            kind: 'task',
            status: {
              state: 'completed',
              message: {
                role: 'agent',
                parts: [{ kind: 'text', text: '전문가와 이야기해 보시길 권합니다' }],
              },
            },
          },
        })
        return
      }

      // 같은 taskId로 다시 오면 같은 세션을 이어 준다
      const state = mode === 'input-required' && received.length === 1 ? 'input-required' : 'completed'
      reply({
        result: {
          id: sessionId,
          kind: 'task',
          status: {
            state,
            message: {
              parts: [
                {
                  kind: 'text',
                  text:
                    state === 'input-required'
                      ? '예산 가정을 명확히 해 주십시오'
                      : '정리하면 셋입니다',
                },
              ],
            },
          },
        },
      })
    })
  })

  await new Promise<void>((resolve) => agent.listen(0, '127.0.0.1', resolve))
  const address = agent.address()
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`
  for (const name of ['mentor.knowledge.v1', 'ethos.decision.v1', 'afo.finance.v1']) {
    endpoints[name] = base
  }
  process.env['AGENT_ENDPOINTS'] = JSON.stringify(endpoints)
  process.env['AGENT_SERVICE_TOKEN'] = 'service-secret'

  await startIssuer()
  await migrate()
  // 다른 파일이 같은 ANS 이름을 먼저 등록한다 — 깨끗한 상태에서 시작한다
  await pool.query('truncate participant cascade')
  alice = await makeActor(app, 'alice')
  bob = await makeActor(app, 'bob')
})

after(async () => {
  await stopIssuer()
  await new Promise<void>((resolve) => agent.close(() => resolve()))
  await app.close()
  await pool.end()
})

const agentIds: Record<string, string> = {}

const registerAgents = async (): Promise<void> => {
  for (const ansName of Object.keys(endpoints)) {
    const created = (
      await app.inject({
        method: 'POST',
        url: '/participants',
        headers: operatorAuth(),
        payload: { kind: 'agent', displayName: ansName, ansName, trustTier: 'domain' },
      })
    ).json() as { id: string }
    agentIds[ansName] = created.id
  }
}

const openChannelWith = async (actor: Actor): Promise<string> => {
  const channelId = (
    await app.inject({ method: 'POST', url: '/channels', payload: {} })
  ).json().id as string
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/members`,
    headers: actor.auth,
  })
  return channelId
}

/** `text` 방언은 발화 문자열, `skill` 방언은 {skill, input}이 나간다 */
const sentText = (item: Received | undefined): string | undefined => item?.parts[0]?.text
const sentData = (item: Received | undefined): { skill?: string; input?: ConsultRequest } | undefined =>
  item?.parts[0]?.data

const consult = async (
  channelId: string,
  actor: Actor | null,
  payload: Record<string, unknown>,
): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
  // **대리 경로에는 그 상대용 토큰을 함께 싣는다.** 화면이 하는 일과 같다 —
  // `aud` 축을 가른 뒤로 society로 온 토큰은 상대가 받지 않는다.
  const target = payload['ansName']
  const delegated =
    actor && typeof target === 'string' && target !== 'mentor.knowledge.v1'
      ? { delegatedToken: actor.delegated(target) }
      : {}
  const response = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/consults`,
    ...(actor ? { headers: actor.auth } : {}),
    payload: { ...payload, ...delegated },
  })
  return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
}

test('ethos 자문이 input-required로 되돌아오고 이어받아 completed까지 간다', async () => {
  await registerAgents()
  received.length = 0
  mode = 'input-required'

  const channelId = await openChannelWith(alice)
  const started = await consult(channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '예산을 어떻게 잡을까요',
  })
  assert.equal(started.statusCode, 201)
  assert.equal(started.body['state'], 'input-required')

  const answered = await app.inject({
    method: 'POST',
    url: `/consults/${started.body['consultId']}/answers`,
    headers: alice.auth,
    // 이어지는 턴도 상대는 자기 이름을 본다 — 매 요청이 그 토큰을 나른다
    payload: {
      answer: '상한 300만원입니다',
      delegatedToken: alice.delegated('ethos.decision.v1'),
    },
  })
  assert.equal(answered.statusCode, 200)
  assert.equal((answered.json() as { state: string }).state, 'completed')

  // 첫 호출에는 taskId가 없다 — "이어지는 턴에만 있다. 없으면 새 자문이다"
  // (5차 답변 Q5-1). 이어지는 턴은 상대가 발급한 id를 싣는다
  assert.equal(received.length, 2)
  assert.equal(received[0]?.taskId, undefined)
  assert.equal(received[1]?.taskId, started.body['taskId'])
  // 상대가 발급한 id다 — society가 미리 만든 값이 아니라 첫 응답에서 온 값
  assert.notEqual(started.body['taskId'], undefined)

  const messages = (
    await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  ).json() as { authorKind: string; authorRef: string | null; body: string }[]
  const fromAgent = messages.filter((message) => message.authorKind === 'agent')
  assert.equal(fromAgent.length, 2)
  assert.equal(fromAgent[0]?.authorRef, agentIds['ethos.decision.v1'])
  assert.equal(fromAgent[1]?.body, '정리하면 셋입니다')
})

test('mentor 요청에 참여자 식별자가 어떤 형태로도 없다', async () => {
  received.length = 0
  mode = 'completed'

  const channelId = await openChannelWith(alice)
  const started = await consult(channelId, alice, {
    ansName: 'mentor.knowledge.v1',
    utterance: '벽화 기법을 배우려면',
    skill: 'knowledge-query',
  })
  assert.equal(started.statusCode, 201)

  const sent = received[0]
  assert.ok(sent)

  // text 방언은 발화 하나만 나간다 — 식별자를 실을 자리가 원천적으로 없다
  assert.deepEqual(sent.parts, [{ kind: 'text', text: '벽화 기법을 배우려면' }])

  const wire = JSON.stringify(sent.parts)
  assert.ok(!wire.includes(alice.participantId))
  assert.ok(!wire.includes(pid('participant', alice.participantId)))
  assert.ok(!wire.includes(channelId))

  // 감사 증적에서도 같다 — 로그가 이 사실의 근거다
  const exchanges = (
    await app.inject({ method: 'GET', url: `/consults/${started.body['consultId']}/exchanges` })
  ).json() as { direction: string; payload: Record<string, unknown> }[]
  const logged = exchanges.find((exchange) => exchange.direction === 'request')
  assert.ok(logged)
  assert.equal(logged.payload['participantPid'], undefined)
  assert.ok(!JSON.stringify(logged.payload).includes(alice.participantId))
})

/**
 * **`aud` 축이 대리 경로에서도 지켜지는가.**
 *
 * 종전에는 요청의 토큰(`aud: society`)을 그대로 넘겼다. 축을 가르기 전에는 맞았고
 * 가른 뒤로 조용히 낡았다 — 대리 자문을 실제로 돌린 적이 없어 드러나지 않았다.
 * 상대에게 보내 거절당하기 전에 **여기서 걸린다.**
 */
/**
 * **대리 토큰 건네기도 자문과 같은 검사를 받는다.**
 *
 * 이 경로는 계획을 다시 만들 뿐이지만, 그 계획에 **그 사람의 자산이 실린다** —
 * 남의 토큰이 통하면 남의 금액이 이 화면에 뜬다.
 */
test('대리 건네기 — society 토큰도, 남의 토큰도 거부한다', async () => {
  const channelId = await openChannelWith(alice)
  const bob = await makeActor(app, `bob2-${randomUUID()}`)

  const wrongAudience = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/delegate`,
    headers: alice.auth,
    payload: { ansName: 'afo.finance.v1', delegatedToken: alice.token },
  })
  assert.equal(wrongAudience.statusCode, 401)

  const notMine = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/delegate`,
    headers: alice.auth,
    payload: { ansName: 'afo.finance.v1', delegatedToken: bob.delegated('afo.finance.v1') },
  })
  assert.equal(notMine.statusCode, 403)

  const mine = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/delegate`,
    headers: alice.auth,
    payload: { ansName: 'afo.finance.v1', delegatedToken: alice.delegated('afo.finance.v1') },
  })
  assert.equal(mine.statusCode, 204)
})

test('society로 온 토큰은 대리에 쓰이지 않는다 — 상대 이름이 실려야 한다', async () => {
  received.length = 0
  mode = 'completed'
  const channelId = await openChannelWith(alice)

  const wrong = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/consults`,
    headers: alice.auth,
    payload: { ansName: 'afo.finance.v1', utterance: '질문', skill: 'settlement-draft', delegatedToken: alice.token },
  })
  assert.equal(wrong.statusCode, 401)
  assert.equal(received.length, 0, '거절된 요청은 상대에게 나가지 않는다')
})

/**
 * **남의 대리 토큰으로 그 사람이 되지 못한다.**
 *
 * 안 막으면 비용과 증적이 발의자에게 붙는데 상대는 다른 사람을 본다 — 원장과
 * 감사가 서로 다른 사람을 가리킨다.
 */
test('대리 토큰의 주인이 요청자와 다르면 거부한다', async () => {
  received.length = 0
  mode = 'completed'
  const bob = await makeActor(app, `bob-${randomUUID()}`)
  const channelId = await openChannelWith(alice)

  const stolen = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/consults`,
    headers: alice.auth,
    payload: {
      ansName: 'afo.finance.v1',
      utterance: '질문',
      skill: 'settlement-draft',
      delegatedToken: bob.delegated('afo.finance.v1'),
    },
  })
  assert.equal(stolen.statusCode, 403)
  assert.equal(received.length, 0)
})

test('mentor는 서비스 신원, ethos·afo는 사용자 대리로 부른다', async () => {
  received.length = 0
  mode = 'completed'
  const channelId = await openChannelWith(alice)

  await consult(channelId, alice, {
    ansName: 'mentor.knowledge.v1',
    utterance: '질문',
    skill: 'knowledge-query',
  })
  assert.equal(received[0]?.authorization, 'Bearer service-secret')

  await consult(channelId, alice, {
    ansName: 'afo.finance.v1',
    utterance: '질문',
    skill: 'settlement-draft',
  })
  // **`alice.token`이 아니다.** 그것은 `aud: society`라 afo가 «대상이 다르다»로
  // 거절한다 — `aud` 축을 가른 뒤로 대리는 상대 이름이 실린 토큰으로 한다.
  assert.equal(received[1]?.authorization, `Bearer ${alice.delegated('afo.finance.v1')}`)

  // 인증 없이는 자문을 열 수 없다 — 대리할 신원이 없다
  const missing = await consult(channelId, null, {
    ansName: 'ethos.decision.v1',
    utterance: '질문',
  })
  assert.equal(missing.statusCode, 401)
})

test('mentor는 text parts + params.metadata.skillId로 부른다', async () => {
  received.length = 0
  mode = 'completed'
  const channelId = await openChannelWith(alice)

  const started = await consult(channelId, alice, {
    ansName: 'mentor.knowledge.v1',
    utterance: '벽화 기법을 배우려면',
    skill: 'knowledge-query',
  })
  assert.equal(started.statusCode, 201)

  // 본문은 text, skill은 params.metadata에 — 본문에서 추측하게 두지 않는다
  assert.deepEqual(received[0]?.parts, [{ kind: 'text', text: '벽화 기법을 배우려면' }])
  assert.deepEqual(received[0]?.metadata, { skillId: 'knowledge-query' })

  // skill 없이 부르면 상대에 닿기 전에 막는다 — 없으면 INVALID_PARAMS다
  const noSkill = await consult(channelId, alice, {
    ansName: 'mentor.knowledge.v1',
    utterance: '질문',
  })
  assert.equal(noSkill.statusCode, 400)
})

test('ethos에는 metadata를 붙이지 않는다 — 방언이 셋이다', async () => {
  received.length = 0
  mode = 'completed'
  const channelId = await openChannelWith(alice)

  await consult(channelId, alice, { ansName: 'ethos.decision.v1', utterance: '질문' })

  assert.deepEqual(received[0]?.parts, [{ kind: 'text', text: '질문' }])
  assert.equal(received[0]?.metadata, undefined, 'ethos에 metadata가 나갔다')
})

test('afo는 {skill, input} 래퍼로 부르고 가명만 나간다', async () => {
  received.length = 0
  mode = 'completed'
  const channelId = await openChannelWith(alice)

  const started = await consult(channelId, alice, {
    ansName: 'afo.finance.v1',
    utterance: '정산 배분을 봐 주세요',
    skill: 'settlement-draft',
  })
  assert.equal(started.statusCode, 201)

  const data = sentData(received[0])
  assert.equal(data?.skill, 'settlement-draft', 'skill이 호출 키 자리에 없다')
  assert.equal(data?.input?.participantPid, pid('participant', alice.participantId))
  assert.ok(!JSON.stringify(received[0]?.parts).includes(alice.participantId))

  // skill을 지정하지 않으면 부르지 않는다 — 카드의 skill id가 호출 키다
  const noSkill = await consult(channelId, alice, {
    ansName: 'afo.finance.v1',
    utterance: '질문',
  })
  assert.equal(noSkill.statusCode, 400)
})

test('같은 방·같은 사람·같은 발화의 재전송이 같은 세션으로 돌아온다 (G1)', async () => {
  received.length = 0
  mode = 'completed'
  const channelId = await openChannelWith(alice)
  const utterance = '같은 질문을 두 번 누른다'

  const first = await consult(channelId, alice, { ansName: 'ethos.decision.v1', utterance })
  const again = await consult(channelId, alice, { ansName: 'ethos.decision.v1', utterance })
  assert.equal(first.statusCode, 201)
  assert.equal(again.statusCode, 201)

  // 키의 자리는 params.message.messageId다 — HTTP 헤더가 아니다 (규격 v1.3 E4)
  assert.equal(received.length, 2)
  assert.equal(received[0]?.messageId, received[1]?.messageId, '재전송이 새 키를 만들었다')
  // 상대가 같은 세션을 돌려준다 — ethos에서 크레딧이 두 번 나가지 않는다
  assert.equal(first.body['taskId'], again.body['taskId'])

  // 발화가 다르면 재시도가 아니라 새 자문이다
  const other = await consult(channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '다른 질문입니다',
  })
  assert.notEqual(received[2]?.messageId, received[0]?.messageId)
  assert.notEqual(other.body['taskId'], first.body['taskId'])

  // 부른 사람이 다르면 남의 세션을 물려받지 않는다
  await app.inject({ method: 'POST', url: `/channels/${channelId}/members`, headers: bob.auth })
  const byBob = await consult(channelId, bob, { ansName: 'ethos.decision.v1', utterance })
  assert.notEqual(received[3]?.messageId, received[0]?.messageId)
  assert.notEqual(byBob.body['taskId'], first.body['taskId'])

  // **미결을 적어 둔다.** 재전송도 consult 행을 새로 열므로 같은 답이 방에 두 번
  // 올라간다. 크레딧은 한 번만 나가므로 G1의 목적은 달성됐고, 중복 게시를 없애려면
  // ethos가 재생 표시를 실어 줘야 한다 (7차 답변 Q7-2 B)
  const messages = (
    await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  ).json() as { authorKind: string }[]
  assert.equal(messages.filter((message) => message.authorKind === 'agent').length, 4)

  // 창의 관측 경로 (Q7-4) — terra 이벤트를 늘리지 않고 자기 테이블에서 본다
  const rows = (
    await pool.query<{ idempotency_key: string; utterance_digest: string }>(
      'select idempotency_key, utterance_digest from consult where channel_id = $1 order by created_at',
      [channelId],
    )
  ).rows
  // 재생이 일어난 자문 둘은 같은 키를 갖는다 — 창이 제 몫을 했다는 표시다
  assert.equal(rows[0]?.idempotency_key, rows[1]?.idempotency_key)
  // digest는 창을 건너 같은 내용을 묶는다. 키는 창·부른 사람이 섞여 있어 못 한다 —
  // "창이 좁아 재시도가 새 자문이 됐다"를 세려면 이 둘이 다 필요하다
  assert.equal(rows[3]?.utterance_digest, rows[0]?.utterance_digest)
  assert.notEqual(rows[3]?.idempotency_key, rows[0]?.idempotency_key)
  assert.notEqual(rows[2]?.utterance_digest, rows[0]?.utterance_digest)
})

test('구조화 입력을 못 나르는 상대에는 input을 받지 않는다', async () => {
  received.length = 0
  mode = 'completed'
  const channelId = await openChannelWith(alice)

  // mentor는 text 방언이라 input을 실을 자리가 없다. 조용히 버리면 호출자는 전달된 줄 안다
  const rejected = await consult(channelId, alice, {
    ansName: 'mentor.knowledge.v1',
    utterance: '질문',
    skill: 'knowledge-query',
    input: { totalInflow: '1000000' },
  })
  assert.equal(rejected.statusCode, 400)
  assert.equal(received.length, 0, '거절은 상대에 닿기 전이다')
})

test('Task id는 상대가 발급한다 — uuid가 아니어도, 상대끼리 겹쳐도 받는다', async () => {
  received.length = 0
  mode = 'completed'
  const channelId = await openChannelWith(alice)
  // A2A Task id는 불투명 문자열이다. 셋이 지금 uuid를 주는 것은 계약이 아니다.
  // 실행마다 다르게 둔다 — 한 상대가 같은 id를 두 번 주는 것은 제약이 막는 게 맞다
  idOverride = `sess_A2A-not-a-uuid-${randomUUID()}`

  try {
    // 저장에서 깨지면 상대는 일을 다 하고(ethos는 크레딧을 쓰고) society만 답을 잃는다
    const ethos = await consult(channelId, alice, {
      ansName: 'ethos.decision.v1',
      utterance: '불투명 id를 주는 상대',
    })
    assert.equal(ethos.statusCode, 201)
    assert.equal(ethos.body['taskId'], idOverride)

    // 상대마다 id 공간이 따로다 — 다른 상대가 같은 문자열을 줘도 막을 근거가 없다
    const afo = await consult(channelId, alice, {
      ansName: 'afo.finance.v1',
      utterance: '정산 배분을 봐 주세요',
      skill: 'settlement-draft',
    })
    assert.equal(afo.statusCode, 201)
    assert.equal(afo.body['taskId'], idOverride)
  } finally {
    idOverride = undefined
  }
})

test('호명된 발화 하나만 전달된다 — 방의 다른 발화는 나가지 않는다 (D-16 ①)', async () => {
  received.length = 0
  mode = 'completed'

  const channelId = await openChannelWith(alice)
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/members`,
    headers: bob.auth,
  })
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/messages`,
    headers: bob.auth,
    payload: { body: '어제 강남에서 김 대리를 만났는데' },
  })

  await consult(channelId, alice, {
    ansName: 'mentor.knowledge.v1',
    utterance: '벽화 기법을 배우려면',
    skill: 'knowledge-query',
  })

  const wire = JSON.stringify(received[0]?.parts)
  assert.ok(!wire.includes('김 대리'), '방의 다른 발화가 나갔다')
  assert.ok(!wire.includes(bob.participantId))
  assert.equal(sentText(received[0]), '벽화 기법을 배우려면')
})

test('자문을 발의한 사람만 이어받을 수 있다', async () => {
  received.length = 0
  mode = 'input-required'

  const channelId = await openChannelWith(alice)
  const started = await consult(channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '질문',
  })

  const byOther = await app.inject({
    method: 'POST',
    url: `/consults/${started.body['consultId']}/answers`,
    headers: bob.auth,
    payload: { answer: '가로채기' },
  })
  assert.equal(byOther.statusCode, 403)
})

test('크레딧 부족은 채널에 남지 않고 발의자에게만 간다 (ethos 의무 1)', async () => {
  received.length = 0
  mode = 'credits'

  const channelId = await openChannelWith(alice)
  const started = await consult(channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '질문',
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

  const channelId = await openChannelWith(alice)
  const started = await consult(channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '질문',
  })

  // 상대가 completed Task로 돌려주므로 society는 되읽지 않는다
  assert.equal(started.body['state'], 'completed')
  assert.notEqual(started.body['state'], 'failed')

  const messages = (
    await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  ).json() as { authorKind: string; body: string }[]
  const posted = messages.find((message) => message.authorKind === 'agent')
  assert.equal(posted?.body, '전문가와 이야기해 보시길 권합니다', '안내 원문이 그대로 닿지 않았다')
})

test('C2~C4 자문은 즉시 발행되고 adopted가 null이다', async () => {
  mode = 'completed'
  const channelId = await openChannelWith(alice)
  await consult(channelId, alice, { ansName: 'ethos.decision.v1', utterance: '질문' })

  // 파티 없는 채널은 판정 대상이 아니다
  await pool.query("update channel set kind = 'C3' where id = $1", [channelId])
  assert.ok((await judgeConsults()) > 0)

  const { rows } = await pool.query<{ data: Record<string, unknown> }>(
    "select data from outbox where type = 'society.agent.consult' order by id desc limit 1",
  )
  assert.equal(rows[0]?.data['adopted'], null)
  assert.equal(rows[0]?.data['channelKind'], 'C3')
  assert.equal(rows[0]?.data['agentId'], 'stub.chofam.ans', '카드에서 읽지 않았다')
  assert.equal(rows[0]?.data['agentVersion'], '2.1.0')
  assert.ok(rows[0]?.data['consultedAt'])
})

test('C1 자문은 72시간 창이 닫히기 전에는 발행되지 않는다', async () => {
  mode = 'completed'
  const party = (
    await app.inject({ method: 'POST', url: '/parties', payload: { roles: [{ key: 'design', label: '도안' }] } })
  ).json() as { partyId: string; channelId: string }

  await app.inject({
    method: 'POST',
    url: `/channels/${party.channelId}/members`,
    headers: alice.auth,
  })
  const started = await consult(party.channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '질문',
  })
  assert.equal(started.statusCode, 201)

  const before = await pool.query<{ count: string }>(
    "select count(*) as count from outbox where type = 'society.agent.consult'",
  )
  await judgeConsults()
  const after = await pool.query<{ count: string }>(
    "select count(*) as count from outbox where type = 'society.agent.consult'",
  )
  assert.equal(after.rows[0]?.count, before.rows[0]?.count, '미경과 봉투가 나갔다')

  // 창이 닫힌 시점으로 판정한다. 그 사이 전이가 있었으므로 adopted는 true다
  await app.inject({
    method: 'POST',
    url: `/parties/${party.partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Recruiting' },
  })
  assert.ok((await judgeConsults(Date.now() + ADOPTION_WINDOW_MS + 1000)) > 0)

  // 이 자문이 가장 나중에 만들어졌고 발행은 created_at 순이므로 uuidv7이 가장 크다
  const { rows } = await pool.query<{ data: Record<string, unknown>; subject: string | null }>(
    `select data, subject from outbox where type = 'society.agent.consult'
      order by id desc limit 1`,
  )
  assert.equal(rows[0]?.data['adopted'], true)
  assert.equal(rows[0]?.data['channelKind'], 'C1')

  // **X-1** — 파티가 있어도 subject를 싣지 않는다. terra 규격이 이 유형에
  // forbidden이라 실으면 C1 자문이 전부 거부되는데 society 쪽에서는 성공으로 보인다
  assert.equal(rows[0]?.subject, null)
  const { rowCount: leaked } = await pool.query(
    "select 1 from outbox where type = 'society.agent.consult' and subject is not null",
  )
  assert.equal(leaked, 0, 'subject를 실은 자문 이벤트가 있다')

  // 두 번 발행하지 않는다
  assert.equal(await judgeConsults(Date.now() + ADOPTION_WINDOW_MS + 1000), 0)
})

test('채널 구성원이 아니면 자문을 열 수 없고, Directory에 없는 에이전트는 부르지 못한다', async () => {
  mode = 'completed'
  const channelId = await openChannelWith(alice)

  const notMember = await consult(channelId, bob, {
    ansName: 'ethos.decision.v1',
    utterance: '질문',
  })
  assert.equal(notMember.statusCode, 403)

  const unknown = await consult(channelId, alice, {
    ansName: 'unknown.chofam.ans',
    utterance: '질문',
  })
  assert.equal(unknown.statusCode, 400, '호출 정책이 없는 이름은 거부해야 한다')
})

/** 그 사람의 솔로 파티 (G-7) */
const soloPartyOf = async (actor: Actor): Promise<string> => {
  const { rows } = await pool.query<{ party_id: string }>(
    "select party_id from party_role where filled_by = $1 and role_key = 'solo'",
    [actor.participantId],
  )
  return rows[0]?.party_id as string
}

test('G-8 — 파티가 없는 채널은 발의자의 솔로 파티가 낸다', async () => {
  mode = 'completed'
  const channelId = await openChannelWith(alice)

  const started = await consult(channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '질문',
  })
  assert.equal(started.statusCode, 201)
  assert.equal(started.body['bearingPartyId'], await soloPartyOf(alice))
})

test('G-8 — 파티 채널은 그 파티가 내고, 다른 파티를 지정하면 거부한다', async () => {
  mode = 'completed'
  const partyId = (
    await app.inject({ method: 'POST', url: '/parties', payload: { roles: [{ key: 'planning', label: '기획' }] } })
  ).json().partyId as string
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Recruiting' },
  })
  await app.inject({
    method: 'PUT',
    url: `/parties/${partyId}/roles/planning`,
    headers: alice.auth,
    payload: { filledBy: alice.participantId },
  })
  const { rows } = await pool.query<{ id: string }>(
    'select id from channel where party_id = $1',
    [partyId],
  )
  const channelId = rows[0]?.id as string

  const started = await consult(channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '질문',
  })
  assert.equal(started.statusCode, 201)
  assert.equal(started.body['bearingPartyId'], partyId, '채널의 파티가 내야 한다')

  // 파티 채널에서 다른 파티를 지정하는 것은 받지 않는다
  const wrong = await consult(channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '다른 질문',
    bearingPartyId: await soloPartyOf(alice),
  })
  assert.equal(wrong.statusCode, 400)
})

test('G-8 — 남의 파티를 지정하면 거부한다', async () => {
  mode = 'completed'
  const channelId = await openChannelWith(alice)

  const denied = await consult(channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '질문',
    bearingPartyId: await soloPartyOf(bob),
  })
  assert.equal(denied.statusCode, 403, '역할 보유자가 아니면 그 파티에 물릴 수 없다')
})

test("G-8 — 'solo'는 예약된 역할 이름이라 다인 파티가 쓸 수 없다", async () => {
  const rejected = await app.inject({
    method: 'POST',
    url: '/parties',
    payload: { roles: ['solo'] },
  })
  assert.equal(rejected.statusCode, 400, '예약을 풀면 솔로 파티가 유일하지 않게 된다')
})

/**
 * 카드를 못 읽으면 `agent_id`·`agent_version`이 `null`로 남는다. terra 규격에서
 * 둘 다 nullable이 아니므로 그대로 내보내면 `FIELD_TYPE`으로 **영구 거부**되고,
 * 발행은 1회뿐이라(`emitted_at`) **그 순간 지표가 조용히 사라진다.**
 *
 * `INFRA-9` 리허설에서 실제로 났다 — 카드를 내지 않는 상대에 자문하니 거부됐다.
 */
test('카드를 못 읽은 자문은 발행하지 않고 다음 주기로 미룬다', async () => {
  mode = 'completed'
  const party = (
    await app.inject({ method: 'POST', url: '/parties', payload: { roles: [{ key: 'design', label: '도안' }] } })
  ).json() as { partyId: string; channelId: string }
  await app.inject({
    method: 'POST',
    url: `/channels/${party.channelId}/members`,
    headers: alice.auth,
  })
  const started = await consult(party.channelId, alice, {
    ansName: 'ethos.decision.v1',
    utterance: '카드 없는 상대',
  })
  assert.equal(started.statusCode, 201)
  const consultId = started.body['consultId'] as string

  // 카드를 못 읽은 상태를 만든다
  await pool.query('update consult set agent_id = null, agent_version = null where id = $1', [
    consultId,
  ])
  const future = Date.now() + ADOPTION_WINDOW_MS + 1000

  await judgeConsults(future)
  const { rowCount: emitted } = await pool.query(
    'select 1 from consult where id = $1 and emitted_at is not null',
    [consultId],
  )
  assert.equal(emitted, 0, '카드를 못 읽었는데 발행됐다 — terra가 거부하고 지표는 사라진다')

  // 카드가 돌아오면 다음 주기에 나간다 — 미룬 것이지 버린 것이 아니다
  await pool.query(
    "update consult set agent_id = 'ethos.decision.v1', agent_version = '1.0.0' where id = $1",
    [consultId],
  )
  await judgeConsults(future)
  const { rowCount: later } = await pool.query(
    'select 1 from consult where id = $1 and emitted_at is not null',
    [consultId],
  )
  assert.equal(later, 1, '카드가 돌아왔는데도 나가지 않았다')
})

/**
 * **카드는 영원히 기억하지 않는다.**
 *
 * 종전에는 한 번 읽으면 끝이었다 — **에이전트가 카드를 고쳐도 society가 영영
 * 모른다.** 표면 경로가 바뀌어도 society를 다시 띄우기 전에는 옛 카드를 쓴다.
 */
test('카드 수명은 상대가 말한 것을 따른다', async () => {
  forgetCards()
  let served = 0
  const server = createServer((request, response) => {
    served += 1
    response.setHeader('content-type', 'application/json')
    // **상대가 수명을 말한다** — 아주 짧게 말해도 최소 60초로 접는다.
    response.setHeader('cache-control', 'public, max-age=1')
    response.end(JSON.stringify({ name: 'T', version: `${served}` }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const endpoint = `http://127.0.0.1:${port}/a2a`

  try {
    assert.equal((await readCard(endpoint)).version, '1')
    // 두 번째는 기억에서 온다 — 상대를 다시 부르지 않는다
    assert.equal((await readCard(endpoint)).version, '1')
    assert.equal(served, 1, `계획마다 다시 물었다: ${served}회`)
  } finally {
    server.close()
  }
})

/** 못 읽은 것은 기억하지 않는다 — 잠깐 죽은 상대를 «카드 없음»으로 굳히지 않는다. */
test('못 읽은 카드는 기억하지 않는다', async () => {
  forgetCards()
  let served = 0
  const server = createServer((request, response) => {
    served += 1
    response.statusCode = 500
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const endpoint = `http://127.0.0.1:${port}/a2a`

  try {
    await readCard(endpoint)
    await readCard(endpoint)
    assert.equal(served, 2, '못 읽은 것을 기억했다')
  } finally {
    server.close()
  }
})
