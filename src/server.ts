import { readFile } from 'node:fs/promises'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import websocket from '@fastify/websocket'
import { config } from './config.js'
import { ping } from './db.js'
import {
  findByIdentity,
  getParticipant,
  listAgents,
  listPrices,
  register,
  registerPrice,
} from './directory.js'
import { linkIdentity, requireOperator, resolveActor, verifyToken } from './auth.js'
import { DomainError } from './errors.js'
import {
  assertDelegate,
  continueConsult,
  listExchanges,
  startConsult,
  submitToSurface,
} from './gateway.js'
import {
  type FileRef,
  type MemberKind,
  joinChannel,
  leaveChannel,
  listMessages,
  listMyChannels,
  openChannel,
  postMessage,
} from './messaging.js'
import {
  type Evidence,
  type PartyState,
  assertRoleKey,
  confirm,
  createParty,
  fillRole,
  getParty,
  listTransitions,
  setPartyTitle,
  transition,
} from './party.js'
import { routeKey } from './audience.js'
import { choFam } from './display.js'
import { accrue, consume, creditsFor, creditsOf, erase, grant, refund } from './ledger.js'
import { listDecisions } from './policy-gate.js'
import { attachHub, replanForParticipant } from './hub.js'
import { hire, listContracts, registerContract, reputationOf, submitEvaluation } from './registry.js'
import { buildTransitionIntents } from './ui-intent.js'

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0

/** 참조·해시 쌍만 받는다. 원본 바이트는 어떤 경로로도 받지 않는다 (I-2) */
const readRefPair = (value: unknown, field: string): FileRef | undefined => {
  if (value === undefined || value === null) return undefined
  const pair = value as Record<string, unknown>
  if (!isNonEmptyString(pair['ref']) || !isNonEmptyString(pair['hash'])) {
    throw new DomainError(`${field}는 ref와 hash를 함께 준다 — 원본 바이트는 받지 않는다`, 400)
  }
  return { ref: pair['ref'], hash: pair['hash'] }
}

/**
 * 행위자는 **토큰에서만** 나온다. 본문에서 받으면 남의 이름으로 쓸 수 있고,
 * 그러면 D-9의 "참여자별 명시적 확인"이 증적 구실을 하지 못한다 (S-5a).
 */
const actorOf = async (request: { headers: Record<string, unknown> }): Promise<string> => {
  const header = request.headers['authorization']
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new DomainError('인증이 필요하다', 401)
  }
  return resolveActor(header.slice('Bearer '.length))
}

const tokenOf = (request: { headers: Record<string, unknown> }): string => {
  const header = request.headers['authorization']
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new DomainError('인증이 필요하다', 401)
  }
  return header.slice('Bearer '.length)
}

/** Directory 명부에 넣는 것은 관리 행위다 — Directory가 참여자를 소유한다(S-6) */
const operatorOf = async (request: { headers: Record<string, unknown> }): Promise<void> => {
  await requireOperator(tokenOf(request))
}

/**
 * 원장 수신 4경로를 부르는 쪽은 사람이 아니라 서비스다(ethos·chofam).
 * 사용자 토큰 검증 경로를 쓰지 않는다 — 부르는 쪽에 사용자가 없다.
 *
 * **비밀이 없으면 열지 않는다.** 설정을 빠뜨린 배포에 인증 없는 원장 표면이
 * 서 있는 것보다 503이 낫다. `B5`가 서면 서비스 계정 토큰으로 바뀐다.
 */
const serviceOf = (request: { headers: Record<string, unknown> }): void => {
  const expected = config.ledgerToken
  if (!expected) throw new DomainError('원장 수신 자격이 설정되지 않았다', 503)
  if (tokenOf(request) !== expected) throw new DomainError('원장 수신 자격이 아니다', 403)
}

/**
 * 등록된 경로. **`AUDIENCE` 표가 실제 경로를 빠짐없이 덮는지** 시험이 본다 —
 * 새 경로가 독자 선언 없이 들어오면 거기서 걸린다 (`S⑥` ①)
 */
export const registeredRoutes = new Set<string>()

export const buildServer = (): FastifyInstance => {
  const app = Fastify()

  // Hub — 디바이스가 붙는 자리 (`ADR-1` 안 A). **플러그인이 먼저 실려야 `websocket: true`가
  // 라우트 옵션으로 인식된다.** 캡슐로 감싸는 것이 순서를 보장하는 fastify의 방식이다
  app.register(websocket, {
    options: {
      /**
       * **`bearer`만 고른다.** `ws`는 이 콜백이 없으면 **클라이언트가 보낸 첫째를
       * 그대로 고르고**, 그 값을 `Sec-WebSocket-Protocol` 응답 헤더에 실어 돌려준다.
       *
       * 지금은 `['bearer', <token>]` 순서라 우연히 `bearer`가 골라지지만,
       * **순서가 뒤집히는 순간 토큰이 응답 헤더로 되돌아온다** — 그리고 그것은
       * 프록시·접근 로그에 남는다. 질의 문자열을 거부한 이유와 같은 자리다.
       */
      handleProtocols: (protocols: Set<string>) => (protocols.has('bearer') ? 'bearer' : false),
    },
  })
  app.register(async (instance) => attachHub(instance))

  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method]
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue
      registeredRoutes.add(routeKey(method, route.url))
    }
  })

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof DomainError) {
      return reply.code(error.status).send({ error: error.message })
    }
    return reply.code(500).send({ error: '내부 오류' })
  })

  app.get('/health', async (_request, reply) => {
    const db = await ping().catch(() => false)
    return reply.code(db ? 200 : 503).send({ status: db ? 'ok' : 'degraded', db })
  })

  // M1은 C1(파티 채널)만 다룬다 — C2~C4는 M3(S-9)
  // 파티에 딸린 C1은 POST /parties가 함께 개설한다
  app.post('/channels', async (_request, reply) => {
    const id = await openChannel('C1')
    return reply.code(201).send({ id, kind: 'C1' })
  })

  // 자기 자신만 참여시킨다. 남을 넣는 경로는 역할 충원(PUT .../roles/:key)이다
  app.post('/channels/:channelId/members', async (request, reply) => {
    const { channelId } = request.params as { channelId: string }
    await joinChannel(channelId, 'person' as MemberKind, await actorOf(request))
    return reply.code(204).send()
  })

  app.delete('/channels/:channelId/members', async (request, reply) => {
    const { channelId } = request.params as { channelId: string }
    await leaveChannel(channelId, await actorOf(request))
    return reply.code(204).send()
  })

  app.post('/channels/:channelId/messages', async (request, reply) => {
    const { channelId } = request.params as { channelId: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    if (typeof body['body'] !== 'string') throw new DomainError('body가 없다', 400)

    const posted = await postMessage(
      channelId,
      await actorOf(request),
      body['body'],
      readRefPair(body['file'], 'file'),
    )
    return reply.code(201).send(posted)
  })

  /**
   * **내가 속한 채널** (`IR-10` 추가 ①) — slime이 메뉴를 그리는 재료다.
   *
   * **`participantId`를 받지 않는다.** 받으면 **누가 어느 방에 있는지 훑을 수
   * 있고**, 그것은 채널이 나르는 인증을 무의미하게 만든다. 목록은 요청이
   * 가리키는 사람이 아니라 **토큰이 가리키는 사람의 것**이다.
   *
   * **내가 속한 채널은 사실이지 누가 낸 제안이 아니다** — 메뉴를 계약으로 두면
   * 에이전트가 사용자를 화면 사이로 미는 손을 얻는다는 slime의 우려가 여기서
   * 닫힌다.
   */
  app.get('/channels', async (request, reply) =>
    reply.send(await listMyChannels(await actorOf(request))),
  )

  app.get('/channels/:channelId/messages', async (request, reply) => {
    const { channelId } = request.params as { channelId: string }
    const { after } = request.query as { after?: string }
    return reply.send(await listMessages(channelId, after ? Number(after) : 0))
  })

  app.post('/parties', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const roles = body['roles']
    // 형식은 `createParty`가 본다 — 키와 라벨을 함께 받으므로 판정이 그쪽에 있다.
    // 여기서 또 보면 두 곳이 같은 규칙을 말하게 되고 반드시 어긋난다
    if (!Array.isArray(roles)) {
      throw new DomainError("roles는 배열이다 — 항목은 역할 키 또는 { key, label }", 400)
    }
    const created = await createParty(roles)
    return reply.code(201).send({ ...created, state: 'Draft' })
  })

  app.get('/parties/:partyId', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    return reply.send(await getParty(partyId))
  })

  app.put('/parties/:partyId/roles/:roleKey', async (request, reply) => {
    const { partyId, roleKey } = request.params as { partyId: string; roleKey: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    if (!isNonEmptyString(body['filledBy'])) throw new DomainError('filledBy가 없다', 400)
    await actorOf(request)

    // 이 문으로는 역할이 생기지 않는다(`fillRole`은 `update`다) — 형식을 보는 것은
    // 새 키를 막기 위해서가 아니라 **`404 역할이 없다`가 아니라 형식 오류라고
    // 말하기 위해서다.** 슬러그가 아닌 키는 애초에 존재할 수 없다
    assertRoleKey(roleKey)
    await fillRole(partyId, roleKey, body['filledBy'])
    return reply.code(204).send()
  })

  // 채널 내 참여자별 명시적 확인 (D-9). 외부 전자서명 연동은 비추진이다.
  // contractId를 주면 그 계약에 대한 확인이다 — 없으면 파티 단위 확인이고,
  // 그것이 Contracting → Executing 게이트가 보는 것이다 (9차 답변 Q9-3 ⓐ)
  // 파티 이름 — **정하는 것은 그 파티의 사용자다**(주관자 확정). 길드는 그 화면의
  // 이름이지 참가자가 아니므로, society는 길드를 참조하지 않는다
  app.put('/parties/:partyId/title', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    if (!isNonEmptyString(body['title'])) throw new DomainError('title이 없다', 400)
    await setPartyTitle(partyId, body['title'], await actorOf(request))
    return reply.code(204).send()
  })

  app.post('/parties/:partyId/confirmations', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    const contractId = isNonEmptyString(body['contractId']) ? body['contractId'] : undefined
    await confirm(partyId, await actorOf(request), contractId)
    return reply.code(204).send()
  })

  app.post('/parties/:partyId/transitions', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    if (!isNonEmptyString(body['to'])) throw new DomainError('to가 없다', 400)

    const evidence = readRefPair(body['evidence'], 'evidence') as Evidence | undefined
    // **골라서 보낸다.** `transition()`이 시스템 메시지 줄까지 돌려주는데
    // 그것은 Hub가 쓰는 값이지 이 응답의 것이 아니다 — 통째로 보내면
    // **내부 표현이 늘어날 때마다 전선이 조용히 늘어난다**(`audience.ts`)
    const { from, to } = await transition(
      partyId,
      body['to'] as PartyState,
      await actorOf(request),
      evidence,
    )
    return reply.send({ from, to })
  })

  app.get('/parties/:partyId/transitions', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    return reply.send(await listTransitions(partyId))
  })

  app.get('/parties/:partyId/gate-decisions', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    return reply.send(await listDecisions(partyId))
  })

  // S-6 Directory — 참여자를 소유한다. 에이전트는 참여자의 한 종류다.
  // 등록은 운영자 전용이며 셀프 온보딩은 M3 C4와 함께 온다 (4차 답변 A-1)
  app.post('/participants', async (request, reply) => {
    await operatorOf(request)
    const body = (request.body ?? {}) as Record<string, unknown>
    const kind = body['kind']
    if (kind !== 'person' && kind !== 'agent') {
      throw new DomainError('kind는 person 또는 agent다', 400)
    }
    if (!isNonEmptyString(body['displayName'])) throw new DomainError('displayName이 없다', 400)

    const optional = (field: string): string | undefined =>
      isNonEmptyString(body[field]) ? body[field] : undefined

    return reply.code(201).send(
      await register({
        kind,
        displayName: body['displayName'],
        ...(optional('orgRef') !== undefined && { orgRef: optional('orgRef') as string }),
        ...(optional('profileRef') !== undefined && { profileRef: optional('profileRef') as string }),
        ...(optional('ansName') !== undefined && { ansName: optional('ansName') as string }),
        ...(optional('trustTier') !== undefined && { trustTier: optional('trustTier') as string }),
      }),
    )
  })

  /**
   * 자기 자신을 Directory에 세운다 — **등록이 곧 입장이다**(주관자 확정,
   * `A-1` 개정). 종전에는 운영자가 손으로 잇기 전까지 로그인해도 갈 곳이
   * 없었고, 그것이 등록 화면을 막다른 길로 만들었다.
   *
   * **아래 `POST /identities`가 운영자 전용인 것과 어긋나지 않는다.** 그쪽이
   * 막는 위험은 *"누구나 **남의** 참여자에 자기 subject를 이어 그 사람으로
   * 행세한다"*이고, 여기서 만드는 것은 **자기 참여자다** — 이을 상대를 고를 수
   * 없으므로 그 위험이 성립하지 않는다.
   *
   * **멱등하다.** 이미 이어져 있으면 그것을 돌려준다 — 로그인할 때마다 불러도
   * 참여자가 늘지 않고, 클라이언트가 «처음인가»를 판단하지 않아도 된다.
   *
   * **기본 채널은 `register()`가 함께 연다** — 등재된 에이전트마다 `C3` 하나와
   * 솔로 파티 `C1`(`G-7`). 여기서 따로 만들지 않는다.
   */
  app.post('/participants/self', async (request, reply) => {
    const identity = await verifyToken(tokenOf(request))
    const existing = await findByIdentity(identity)
    if (existing) return reply.code(200).send(existing)

    const body = (request.body ?? {}) as Record<string, unknown>
    const displayName = isNonEmptyString(body['displayName']) ? body['displayName'] : '이름 없음'
    const created = await register({ kind: 'person', displayName })
    await linkIdentity(identity.issuer, identity.subject, created.id)
    return reply.code(201).send(created)
  })

  // 발급자 신원을 Directory 참여자에 잇는다. **운영자 전용이다** —
  // 열어 두면 누구나 남의 참여자에 자기 subject를 이어 그 사람으로 행세한다
  app.post('/identities', async (request, reply) => {
    await operatorOf(request)
    const body = (request.body ?? {}) as Record<string, unknown>
    if (!isNonEmptyString(body['issuer'])) throw new DomainError('issuer가 없다', 400)
    if (!isNonEmptyString(body['subject'])) throw new DomainError('subject가 없다', 400)
    if (!isNonEmptyString(body['participantId'])) throw new DomainError('participantId가 없다', 400)

    await linkIdentity(body['issuer'], body['subject'], body['participantId'])
    return reply.code(204).send()
  })

  app.get('/participants/:participantId', async (request, reply) => {
    const { participantId } = request.params as { participantId: string }
    return reply.send(await getParticipant(participantId))
  })

  // endpoint는 저장된 값이 아니라 고정 목록에서 해석한 결과다 (결정서 §9.4-4)
  app.get('/agents', async (_request, reply) => reply.send(await listAgents()))

  /**
   * `(에이전트, mode)` 가격 등재 (`IR-9` ①) — **운영자 전용이다.**
   *
   * 명부에 넣는 것이 관리 행위인 것과 같은 자리다(`S-6`). 에이전트가 자기
   * 가격을 스스로 올리면 **자기 청구서를 자기가 쓰는 것**이 된다.
   */
  app.put('/agents/:agentRef/prices/:mode', async (request, reply) => {
    // **발급자 `subject`를 적는다.** `requireOperator`가 *"Directory 연결을
    // 요구하지 않는다"*이므로 `resolveActor`로 참여자를 풀면 **연결이 없는
    // 운영자가 403을 받는다** — 최초 참여자를 넣는 자리와 같은 사정이다
    const operator = await requireOperator(tokenOf(request))
    const { agentRef, mode } = request.params as { agentRef: string; mode: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    if (typeof body['unitPrice'] !== 'number') throw new DomainError('unitPrice가 없다', 400)

    await registerPrice(agentRef, mode, body['unitPrice'], operator.subject)
    return reply.code(204).send()
  })

  app.get('/agents/:agentRef/prices', async (request, reply) => {
    const { agentRef } = request.params as { agentRef: string }
    return reply.send(await listPrices(agentRef))
  })

  // S-10 Contract Registry — 참조·서명 상태만. 체결을 실행하지 않는다 (I-4)
  app.post('/parties/:partyId/contracts', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    await actorOf(request)

    const document = readRefPair(body['document'], 'document')
    if (!document) throw new DomainError('document가 없다', 400)

    // 단가는 계약의 필수 항목이나 종전 계약에는 없다 — 고용을 여는 자리에서 막는다
    const unitPrice = typeof body['unitPrice'] === 'number' ? body['unitPrice'] : undefined
    // 에이전트를 계약이 갖는다 — 없으면 파티 자신의 계약이다
    const agentRef = isNonEmptyString(body['agentRef']) ? body['agentRef'] : undefined
    // **견적을 보고 계약한다**(주관자) — 견적서가 계약보다 먼저 있으므로 여기서
    // 함께 온다. 고용 계약이면 필수다. 참조·해시만 받는다(I-2)
    const quote = readRefPair(body['quote'], 'quote')
    const id = await registerContract(
      partyId,
      document.ref,
      document.hash,
      unitPrice,
      agentRef,
      quote,
      await actorOf(request),
    )
    return reply.code(201).send({ id })
  })

  // 고용 개시 — 계약 단가만큼 파티 잔고가 줄고, 모자라면 시작되지 않는다 (IR-2 §3).
  // **에이전트는 계약에서 나온다** — 따로 받으면 전원이 확인한 계약 하나로
  // 아무도 확인하지 않은 에이전트를 들일 수 있다 (9차 답변 Q9-3 ⓑ)
  app.post('/parties/:partyId/employments', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    if (!isNonEmptyString(body['contractId'])) throw new DomainError('contractId가 없다', 400)

    return reply.code(201).send(await hire(partyId, body['contractId'], await actorOf(request)))
  })

  app.get('/parties/:partyId/contracts', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    return reply.send(await listContracts(partyId))
  })

  // 상호평가 수집. 집계식은 D-8이며 아직 열려 있다
  app.post('/parties/:partyId/evaluations', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    if (!isNonEmptyString(body['subjectRef'])) throw new DomainError('subjectRef가 없다', 400)
    if (typeof body['score'] !== 'number') throw new DomainError('score가 없다', 400)

    const id = await submitEvaluation(
      partyId,
      await actorOf(request),
      body['subjectRef'],
      body['score'],
    )
    return reply.code(201).send({ id })
  })

  // n<5 구간은 비공개다 (결정서 §5.3)
  app.get('/participants/:participantId/reputation', async (request, reply) => {
    const { participantId } = request.params as { participantId: string }
    return reply.send(await reputationOf(participantId))
  })

  // S-7 Agent Gateway — C3 자문. society 채널에서 출발한 것만 다룬다
  app.post('/channels/:channelId/consults', async (request, reply) => {
    const { channelId } = request.params as { channelId: string }
    const body = (request.body ?? {}) as Record<string, unknown>

    if (!isNonEmptyString(body['ansName'])) throw new DomainError('ansName이 없다', 400)
    if (!isNonEmptyString(body['utterance'])) throw new DomainError('utterance가 없다', 400)
    const skill = isNonEmptyString(body['skill']) ? body['skill'] : undefined
    const input =
      typeof body['input'] === 'object' && body['input'] !== null && !Array.isArray(body['input'])
        ? (body['input'] as Record<string, unknown>)
        : undefined

    // 부담 파티는 발의자가 명시한다. society가 소속 중에서 골라 주지 않는다 (G-8)
    const bearingPartyId = isNonEmptyString(body['bearingPartyId'])
      ? body['bearingPartyId']
      : undefined

    // **대리 토큰은 이 요청의 토큰이 아니다.** `aud` 축을 가른 뒤로 상대는 자기
    // 이름이 실린 토큰만 받는다 — 화면이 그 상대용으로 따로 교환해 함께 보낸다.
    // 서비스 신원 경로(mentor)에는 없어도 되므로 선택이다.
    const delegated = isNonEmptyString(body['delegatedToken']) ? body['delegatedToken'] : undefined
    const actor = await actorOf(request)
    return reply
      .code(201)
      .send(
        await startConsult(
          channelId,
          actor,
          body['ansName'],
          body['utterance'],
          delegated,
          skill,
          input,
          bearingPartyId,
        ),
      )
  })

  /**
   * 대리 토큰을 건네 그 방의 계획을 다시 받는다.
   *
   * **먼저 열리고, 도착하면 채워진다.** 방을 고르는 순간에는 대리 토큰이 없어 계획이
   * 그것 없이 나가고(방은 열린다), 화면이 상대용 토큰을 받아 여기로 보내면 **그 사람의
   * 연결에만** 새 계획이 간다. `INFRA-13`의 저하 원칙이 흐름 자체가 된 자리다.
   *
   * **소켓이 아니라 REST인 이유.** 봉투로 하려면 slime에 «호스트가 봉투를 실어
   * 보내는» 구멍을 내야 하고, 그러면 같은 오리진의 아무 스크립트나 봉투를 실을 수
   * 있게 된다. 순서를 맞출 필요가 없으므로(위 저하 설계) 그 구멍을 안 뚫는다.
   *
   * **토큰은 저장하지 않는다** — 이 요청의 인자로만 흐르고 응답과 함께 사라진다.
   */
  app.post('/channels/:channelId/delegate', async (request, reply) => {
    const { channelId } = request.params as { channelId: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    if (!isNonEmptyString(body['ansName'])) throw new DomainError('ansName이 없다', 400)
    if (!isNonEmptyString(body['delegatedToken'])) {
      throw new DomainError('delegatedToken이 없다', 400)
    }

    const actor = await actorOf(request)
    // 자문 경로와 **같은 검사**다 — 남의 토큰으로 남의 자산이 이 화면에 뜨지 않게
    await assertDelegate(body['ansName'], body['delegatedToken'], actor)

    // **제출이 있으면 쓰고 나서 다시 그린다.** 셋이 항상 같이 일어나므로 경로를
    // 나누지 않는다 — 나누면 순서를 맞춰야 하고, 어긋나면 «저장했는데 화면이
    // 그대로»가 된다. 「결과창」은 이 재계획의 산출이다
    if (isNonEmptyString(body['input'])) {
      await submitToSurface(body['ansName'], body['delegatedToken'], body['input'])
    }
    // **말한 것이 카드 선정의 입력이다**(주관자 확정) — 자문이 아니라
    // «무엇을 보여 달라»다. 토큰과 함께 와야 하므로 이 문으로 온다:
    // 대리 토큰은 15분이라 저장하지 않고, 필요할 때 화면이 새로 받아 온다.
    await replanForParticipant(
      actor,
      channelId,
      body['delegatedToken'],
      isNonEmptyString(body['ask']) ? body['ask'] : undefined,
    )
    return reply.code(204).send()
  })

  app.post('/consults/:consultId/answers', async (request, reply) => {
    const { consultId } = request.params as { consultId: string }
    const body = (request.body ?? {}) as Record<string, unknown>

    if (!isNonEmptyString(body['answer'])) throw new DomainError('answer가 없다', 400)

    // 이어지는 턴도 대리 토큰이 필요하다 — 상대는 매 요청에서 자기 이름을 본다
    const delegated = isNonEmptyString(body['delegatedToken']) ? body['delegatedToken'] : undefined
    const actor = await actorOf(request)
    return reply.send(await continueConsult(consultId, actor, body['answer'], delegated))
  })

  // ── 원장 수신 4경로 (IR-2 §2) ──────────────────────────────────────────
  // 부르는 쪽은 ethos·chofam이다. **party_id를 받지 않는다** — 접합 키는
  // (issuer, subject)이고 파티로 푸는 것이 society 몫이다

  app.post('/ledger/consume', async (request, reply) => {
    serviceOf(request)
    const body = (request.body ?? {}) as Record<string, unknown>
    for (const field of ['issuer', 'subject', 'mode', 'sessionId', 'idempotencyKey']) {
      if (!isNonEmptyString(body[field])) throw new DomainError(`${field}가 없다`, 400)
    }
    // **어느 에이전트로 불렸는가**(`IR-9` ②). 선택이다 — 부르는 쪽(ethos)이 아직
    // 넘기지 않으므로 필수로 만들면 지금 도는 차감이 끊긴다. 주면 등재 가격이
    // 이기고, 그 쌍에 값이 없으면 **지어내지 않고 거절한다**
    const agentRef = isNonEmptyString(body['agentRef']) ? body['agentRef'] : undefined
    // 금액을 받지 않는다 — 가격표가 society에 있다. 부르는 쪽이 값을 정하면
    // 원장이 자기가 모르는 금액을 찍는다
    return reply.send(
      await consume({
        issuer: body['issuer'] as string,
        subject: body['subject'] as string,
        mode: body['mode'] as string,
        sessionId: body['sessionId'] as string,
        idempotencyKey: body['idempotencyKey'] as string,
        ...(agentRef === undefined ? {} : { agentRef }),
      }),
    )
  })

  app.post('/ledger/refund', async (request, reply) => {
    serviceOf(request)
    const body = (request.body ?? {}) as Record<string, unknown>
    if (!isNonEmptyString(body['sessionId'])) throw new DomainError('sessionId가 없다', 400)
    const reason = body['reason']
    if (reason !== 'safety_halt' && reason !== 'session_creation_failed') {
      throw new DomainError('reason은 safety_halt · session_creation_failed 둘뿐이다', 400)
    }
    // 금액을 받지 않는다 — 빠져나간 lot 그대로 되돌린다
    return reply.send(await refund(body['sessionId'], reason))
  })

  app.post('/ledger/purchase', async (request, reply) => {
    serviceOf(request)
    const body = (request.body ?? {}) as Record<string, unknown>
    if (!isNonEmptyString(body['issuer'])) throw new DomainError('issuer가 없다', 400)
    if (!isNonEmptyString(body['subject'])) throw new DomainError('subject가 없다', 400)
    // 수량만 받는다. 금액(원화)은 chofam의 일이고 원장은 크레딧을 센다
    if (typeof body['credits'] !== 'number') throw new DomainError('credits가 없다', 400)
    // 멱등 키는 선택이다(`S⑫`) — 보내는 쪽만 재전송에서 보호받는다
    const idempotencyKey = isNonEmptyString(body['idempotencyKey'])
      ? (body['idempotencyKey'] as string)
      : undefined
    return reply
      .code(201)
      .send(await grant(body['issuer'], body['subject'], body['credits'], idempotencyKey))
  })

  app.post('/ledger/erasure', async (request, reply) => {
    serviceOf(request)
    const body = (request.body ?? {}) as Record<string, unknown>
    if (!isNonEmptyString(body['issuer'])) throw new DomainError('issuer가 없다', 400)
    if (!isNonEmptyString(body['subject'])) throw new DomainError('subject가 없다', 400)
    // 200을 받기 전에는 ethos가 users를 지우지 못한다 — 늦는 것 자체가 위반이다
    return reply.send(await erase(body['issuer'], body['subject']))
  })

  // 잔고와 만료된 몫을 함께 준다 — "언제 얼마가 만료됐는가"에 답하는 자리다.
  // 만료를 쓸어 담는 배치는 두지 않는다: 만료된 lot에서는 차감이 일어날 수
  // 없으므로 만료 시점의 잔량이 곧 지금의 잔량이다
  // S⑨ 적립 — 개인(솔로 파티) 잔고에서 이 파티로 옮긴다.
  // **사용자가 부르는 자리다** — 원장 수신 4경로와 달리 서비스가 아니라 사람이
  // 자기 크레딧을 옮기는 것이므로 사용자 토큰으로 통한다
  app.post('/parties/:partyId/accruals', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    if (typeof body['amount'] !== 'number') throw new DomainError('amount가 없다', 400)

    return reply.code(201).send(await accrue(partyId, body['amount'], await actorOf(request)))
  })

  // 잔고 조회 — **파티 단위이되 부르는 쪽은 파티를 모른다.** 차감·환원과 같은
  // 접합 키를 쓴다. 조회만 party_id를 받게 하면 파티를 아는 곳이 둘이 된다
  app.get('/ledger/balance', async (request, reply) => {
    serviceOf(request)
    const query = request.query as Record<string, unknown>
    if (!isNonEmptyString(query['issuer'])) throw new DomainError('issuer가 없다', 400)
    if (!isNonEmptyString(query['subject'])) throw new DomainError('subject가 없다', 400)
    return reply.send(await creditsFor(query['issuer'], query['subject']))
  })

  /**
   * **사용자 대면이다**(`src/audience.ts`). 표시 문자열을 계약값과 **나란히**
   * 싣고 값을 지우지 않는다(`V-2`).
   *
   * **붙이는 자리가 도메인이 아니라 여기인 이유:** `creditsFor`(운영 경로
   * `GET /ledger/balance`)가 같은 `creditsOf`를 부른다. `CreditView`에 표시를
   * 넣으면 **운영 응답에 사용자 언어가 섞이고**, 그것이 `S⑥`의 순서를 뒤집었을
   * 때 나는 사고다.
   */
  app.get('/parties/:partyId/balance', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    await actorOf(request)
    const view = await creditsOf(partyId)
    return reply.send({
      ...view,
      balanceDisplay: choFam(view.balance),
      expiredDisplay: choFam(view.expired),
    })
  })

  // Gateway의 감사 증적 — mentor 요청에 참여자 식별자가 없다는 것이 여기서 확인된다
  app.get('/consults/:consultId/exchanges', async (request, reply) => {
    const { consultId } = request.params as { consultId: string }
    return reply.send(await listExchanges(consultId))
  })

  // F6 — 지금 가능한 전이를 slime의 UI Intent Proposal로 노출한다 (I-1)
  app.get('/parties/:partyId/ui-intents', async (request, reply) => {
    const { partyId } = request.params as { partyId: string }
    return reply.send(buildTransitionIntents(await getParty(partyId)))
  })

  // 개발용 최소 웹 뷰 — S-3의 구동 수단이며 폐기 전제다. 출시 표면은 slime이다(I-1)
  app.get('/dev', async (_request, reply) => {
    const page = await readFile(path.join(import.meta.dirname, '..', 'public', 'dev.html'), 'utf8')
    return reply.type('text/html; charset=utf-8').send(page)
  })

  return app
}
