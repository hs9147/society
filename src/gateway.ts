import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { config } from './config.js'
import { pool, transaction } from './db.js'
import { resolveEndpoint } from './directory.js'
import { DomainError } from './errors.js'
import type { ChannelKind } from './messaging.js'
import { enqueue } from './outbox.js'
import { pid } from './pseudonym.js'

/**
 * S-7 Agent Gateway — C3 자문의 A2A 클라이언트.
 *
 * **경계:** society 채널에서 출발한 자문만 다룬다. 외부 에이전트 간 호출을
 * 통과시키면 ANS 설계 §5.1이 금지한 중계자 지위가 된다.
 *
 * **하지 않는 것:** 에이전트 응답 내용을 변형하지 않는다. 출처·버전은
 * 본문에 섞지 않고 `consult`에 따로 남긴다 — 표기는 slime이 한다(I-1).
 */
export type ConsultState = 'working' | 'input-required' | 'completed' | 'failed' | 'safety-limited'

/**
 * 경로별 정책. **Directory의 데이터가 아니라 society가 소유하는 규칙이다.**
 *
 * mentor행이 서비스 신원인 이유는 사용자 토큰을 넘기면 mentor가 사용자를
 * 식별하게 되어 무프로파일링 경계가 깨지기 때문이다(결정서 §9.4-3).
 */
type Route = { identity: 'service' | 'delegated'; deidentify: boolean }

const ROUTES: Record<string, Route> = {
  'mentor.chofam.ans': { identity: 'service', deidentify: true },
  'ethos.chofam.ans': { identity: 'delegated', deidentify: false },
  'afo.chofam.ans': { identity: 'delegated', deidentify: false },
}

/**
 * D-16 ① — 에이전트는 **호명된 발화만** 본다.
 *
 * 방 전체를 보게 하는 안(②)은 mentor의 무프로파일링을 society가 완화하는
 * 형태라 I-3에 의해 society가 고를 수 있는 선택지가 아니었다. 전달 단위는
 * 멘션된 **그 발화 하나**이며, 필요한 맥락은 호명한 사람이 발화에 담는다.
 *
 * **C2(파티 간 채널)에도 같다** — A 파티의 에이전트는 B 파티의 발화를
 * 멘션 없이 보지 못한다. 적어 두지 않으면 M3에서 다시 열린다.
 */
export type ConsultRequest = {
  utterance: string
  channelKind: ChannelKind
  /** 비식별 경로에는 아예 없다. 나머지 경로도 가명이며 실명은 어디에도 없다 */
  participantPid?: string
  partyPid?: string
}

export type ConsultResult = {
  consultId: string
  taskId: string
  state: ConsultState
  /** 발의자에게만 보일 상세. 채널에는 싣지 않는다 (ethos 의무 1) */
  privateDetail?: string
  /** 채널에 게시된 메시지 id. 게시하지 않았으면 null */
  messageId: string | null
}

type ChannelFacts = { kind: ChannelKind; partyId: string | null }

const channelFacts = async (client: PoolClient, channelId: string): Promise<ChannelFacts> => {
  const { rows } = await client.query<{ kind: ChannelKind; party_id: string | null }>(
    'select kind, party_id from channel where id = $1',
    [channelId],
  )
  const row = rows[0]
  if (!row) throw new DomainError('채널이 없다', 404)
  return { kind: row.kind, partyId: row.party_id }
}

const requireMember = async (
  client: PoolClient,
  channelId: string,
  memberRef: string,
): Promise<void> => {
  const { rowCount } = await client.query(
    'select 1 from channel_member where channel_id = $1 and member_ref = $2 and left_at is null',
    [channelId, memberRef],
  )
  if (rowCount === 0) throw new DomainError('채널 구성원이 아니다', 403)
}

/** 에이전트도 Directory 참여자다 — 메시지 작성자로 남는 것은 그 참여자 id다 */
const requireAgent = async (client: PoolClient, ansName: string): Promise<string> => {
  const { rows } = await client.query<{ id: string }>(
    "select id from participant where kind = 'agent' and ans_name = $1",
    [ansName],
  )
  const id = rows[0]?.id
  if (!id) throw new DomainError('Directory에 없는 에이전트다', 404)
  return id
}

const routeFor = (ansName: string): Route => {
  const route = ROUTES[ansName]
  if (!route) throw new DomainError(`${ansName}의 호출 정책이 없다`, 400)
  return route
}

/**
 * 서비스 신원은 배포 설정의 공유 비밀이고, 사용자 대리는 호출자가 준 토큰이다.
 * 대리 경로에 토큰이 없으면 부르지 않는다 — 신원 없이 사용자를 대리할 수 없다.
 */
const credentialFor = (route: Route, userToken?: string): string => {
  if (route.identity === 'service') {
    const token = config.agentServiceToken
    if (!token) throw new DomainError('서비스 신원 토큰이 설정되지 않았다', 503)
    return token
  }
  if (!userToken) throw new DomainError('사용자 대리 경로에는 사용자 토큰이 필요하다', 401)
  return userToken
}

export const buildRequest = (
  route: Route,
  facts: ChannelFacts,
  initiatorRef: string,
  utterance: string,
): ConsultRequest => {
  // 호명된 발화 하나만 싣는다 (D-16 ①)
  const request: ConsultRequest = { utterance, channelKind: facts.kind }

  // 비식별 경로에는 참여자·파티 참조를 어떤 형태로도 넣지 않는다
  if (route.deidentify) return request

  request.participantPid = pid('participant', initiatorRef)
  if (facts.partyId) request.partyPid = pid('party', facts.partyId)
  return request
}

type TaskResponse = {
  state: ConsultState
  text: string | null
  agentId: string | null
  agentVersion: string | null
  privateDetail?: string
}

/** 상대가 돌려준 것을 읽기만 한다. 판정하거나 고쳐 쓰지 않는다 */
const readTask = (body: {
  result?: {
    id?: string
    status?: { state?: string; message?: { parts?: { text?: string }[] } }
    agent?: { id?: string; version?: string }
  }
  error?: { code?: number; message?: string; data?: { code?: string; payload?: string } }
}): TaskResponse => {
  if (body.error) {
    const code = body.error.data?.code

    // 안전 게이트 종료는 오류가 아니라 내용이 반드시 닿아야 하는 종료다.
    // failed로 삼키면 위기 상황의 사용자에게 "요청이 실패했습니다"만 남는다
    if (code === 'SAFETY_LIMITED') {
      return {
        state: 'safety-limited',
        text: body.error.data?.payload ?? body.error.message ?? null,
        agentId: null,
        agentVersion: null,
      }
    }

    // 잔액 부족은 개인의 재무 상태다. 채널이 아니라 발의자에게만 간다
    if (code === 'INSUFFICIENT_CREDITS') {
      return {
        state: 'failed',
        text: null,
        agentId: null,
        agentVersion: null,
        privateDetail: body.error.message ?? '크레딧이 부족하다',
      }
    }

    return { state: 'failed', text: body.error.message ?? null, agentId: null, agentVersion: null }
  }

  const status = body.result?.status
  const state = (status?.state ?? 'failed') as ConsultState
  return {
    state,
    text: status?.message?.parts?.map((part) => part.text ?? '').join('') || null,
    agentId: body.result?.agent?.id ?? null,
    agentVersion: body.result?.agent?.version ?? null,
  }
}

const call = async (
  endpoint: string,
  credential: string,
  taskId: string,
  request: ConsultRequest,
): Promise<TaskResponse> => {
  const envelope = JSON.stringify({
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'message/send',
      params: {
        message: {
          role: 'user',
          messageId: randomUUID(),
          // 재시도해도 같은 값이다 — 상대가 같은 세션을 돌려준다
          taskId,
          parts: [{ kind: 'data', data: request }],
        },
      },
  })

  // 상대에 닿지 못한 것과 상대가 거절한 것은 다르다. 뭉개면 리허설에서
  // "내부 오류"만 남아 무엇이 막혔는지 알 수 없다
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
    body: envelope,
  }).catch((error: Error) => {
    throw new DomainError(`상대에 닿지 못했다 — ${endpoint} (${error.message})`, 502)
  })

  if (!response.ok) throw new DomainError(`상대가 거절했다 — HTTP ${response.status}`, 502)
  return readTask((await response.json()) as Parameters<typeof readTask>[0])
}

const logExchange = async (
  client: PoolClient,
  consultId: string,
  direction: 'request' | 'response',
  payload: unknown,
): Promise<void> => {
  await client.query(
    'insert into consult_exchange (id, consult_id, direction, payload) values ($1, $2, $3, $4)',
    [randomUUID(), consultId, direction, JSON.stringify(payload)],
  )
}

/** 에이전트 응답을 채널에 게시한다. 내용을 변형하지 않는다 */
const postAgentMessage = async (
  client: PoolClient,
  channelId: string,
  agentParticipantId: string,
  body: string,
): Promise<string> => {
  const id = randomUUID()
  await client.query(
    `insert into message (id, channel_id, author_kind, author_ref, body)
     values ($1, $2, 'agent', $3, $4)`,
    [id, channelId, agentParticipantId, body],
  )
  return id
}

const finish = async (
  client: PoolClient,
  consultId: string,
  channelId: string,
  agentParticipantId: string,
  facts: ChannelFacts,
  task: TaskResponse,
): Promise<string | null> => {
  await client.query(
    'update consult set state = $2, agent_id = $3, agent_version = $4, updated_at = now() where id = $1',
    [consultId, task.state, task.agentId, task.agentVersion],
  )

  const messageId = task.text
    ? await postAgentMessage(client, channelId, agentParticipantId, task.text)
    : null

  // 종단 상태에 도달하면 지표 이벤트를 낸다. adopted는 자문 이후 전이가
  // 진행됐는지의 불리언이며 판정 시점이 오기 전에는 null이다
  if (task.state !== 'working' && task.state !== 'input-required') {
    await enqueue(
      client,
      'society.agent.consult',
      facts.partyId ? pid('party', facts.partyId) : null,
      {
        channelKind: facts.kind,
        agentId: task.agentId,
        agentVersion: task.agentVersion,
        adopted: null,
      },
    )
  }

  return messageId
}

export const startConsult = async (
  channelId: string,
  initiatorRef: string,
  ansName: string,
  utterance: string,
  userToken?: string,
): Promise<ConsultResult> => {
  const route = routeFor(ansName)
  const endpoint = resolveEndpoint(ansName)
  const credential = credentialFor(route, userToken)

  const prepared = await transaction(async (client) => {
    const facts = await channelFacts(client, channelId)
    await requireMember(client, channelId, initiatorRef)
    const agentParticipantId = await requireAgent(client, ansName)

    const consultId = randomUUID()
    const taskId = randomUUID()
    const request = buildRequest(route, facts, initiatorRef, utterance)

    await client.query(
      `insert into consult (id, channel_id, initiator_ref, agent_ans_name, task_id, state)
       values ($1, $2, $3, $4, $5, 'working')`,
      [consultId, channelId, initiatorRef, ansName, taskId],
    )
    await logExchange(client, consultId, 'request', request)
    return { consultId, taskId, facts, request, agentParticipantId }
  })

  const task = await call(endpoint, credential, prepared.taskId, prepared.request)

  return transaction(async (client) => {
    await logExchange(client, prepared.consultId, 'response', task)
    const messageId = await finish(
      client,
      prepared.consultId,
      channelId,
      prepared.agentParticipantId,
      prepared.facts,
      task,
    )
    return {
      consultId: prepared.consultId,
      taskId: prepared.taskId,
      state: task.state,
      ...(task.privateDetail !== undefined && { privateDetail: task.privateDetail }),
      messageId,
    }
  })
}

/**
 * `input-required`를 이어받는다. **최초 발의자만** 할 수 있다.
 *
 * `task_id`를 그대로 다시 보내므로 상대가 같은 세션을 돌려준다. 새 Task를
 * 만들면 세션이 새로 열려 맥락이 끊긴다(ethos 2차 답변 R-1).
 */
export const continueConsult = async (
  consultId: string,
  participantRef: string,
  answer: string,
  userToken?: string,
): Promise<ConsultResult> => {
  const loaded = await transaction(async (client) => {
    const { rows } = await client.query<{
      channel_id: string
      initiator_ref: string
      agent_ans_name: string
      task_id: string
      state: ConsultState
    }>(
      'select channel_id, initiator_ref, agent_ans_name, task_id, state from consult where id = $1',
      [consultId],
    )
    const consult = rows[0]
    if (!consult) throw new DomainError('자문이 없다', 404)
    if (consult.initiator_ref !== participantRef) {
      throw new DomainError('자문을 발의한 사람만 이어받을 수 있다', 403)
    }
    if (consult.state !== 'input-required') {
      throw new DomainError('이어받을 수 있는 상태가 아니다', 409)
    }

    const facts = await channelFacts(client, consult.channel_id)
    const route = routeFor(consult.agent_ans_name)
    const agentParticipantId = await requireAgent(client, consult.agent_ans_name)
    const request = buildRequest(route, facts, participantRef, answer)
    await logExchange(client, consultId, 'request', request)

    return { consult, facts, route, request, agentParticipantId }
  })

  const task = await call(
    resolveEndpoint(loaded.consult.agent_ans_name),
    credentialFor(loaded.route, userToken),
    loaded.consult.task_id,
    loaded.request,
  )

  return transaction(async (client) => {
    await logExchange(client, consultId, 'response', task)
    const messageId = await finish(
      client,
      consultId,
      loaded.consult.channel_id,
      loaded.agentParticipantId,
      loaded.facts,
      task,
    )
    return {
      consultId,
      taskId: loaded.consult.task_id,
      state: task.state,
      ...(task.privateDetail !== undefined && { privateDetail: task.privateDetail }),
      messageId,
    }
  })
}

export type ExchangeRecord = { direction: 'request' | 'response'; payload: unknown; at: Date }

export const listExchanges = async (consultId: string): Promise<ExchangeRecord[]> => {
  const { rows } = await pool.query<{
    direction: 'request' | 'response'
    payload: unknown
    at: Date
  }>('select direction, payload, at from consult_exchange where consult_id = $1 order by at, id', [
    consultId,
  ])
  return rows
}
