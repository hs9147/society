import type { FastifyInstance } from 'fastify'
import type { WebSocket } from '@fastify/websocket'
import { resolveActor } from './auth.js'
import { DomainError } from './errors.js'
import { listPrices } from './directory.js'
import { confirm, createParty, fillRole, setPartyTitle, transition } from './party.js'
import { contractOf, quoteOf } from './quote.js'
import { registerContract } from './registry.js'
import { type ChannelAction, type DeviceView, labelOf, planForChannel } from './planner.js'
import {
  type ChannelSummary,
  type Message,
  listMessages,
  listMyChannels,
  postMessage,
} from './messaging.js'

/**
 * Hub — **디바이스가 붙는 자리** (`ADR-1` 안 A).
 *
 * 종전까지 이 자리에 선 것은 slime `hub-dev`였고, 그것은 **대역이다** —
 * 인증도 영속화도 다중 사용자도 없이 데모 채널 다섯을 상수로 들고 있었다.
 * 여기가 그 셋을 채운다.
 *
 * **계획 산출(`VariantPlanner`)은 여기 없고 앞으로도 없다.** 그것은 slime `core`에 있고,
 * `planner.ts`가 그 UMD를 불러다 쓴다(`SLIME_CORE_PATH`). **계획을 여기서 다시 구현하면
 * 계획을 내는 곳이 둘이 되고, 그 순간 둘은 갈린다** — 전송·인증·영속화·격리까지가
 * 이 파일의 몫이다.
 *
 * > 이 주석은 *"`core`가 JS 라이브러리로 나오지 않는다(`@JsExport` 0건)"*라고 적고 있었다.
 * > **그 뒤 `core`가 라이브러리로 나왔고 `planner.ts`가 그것을 부른다** — 코드 옆의 주석도
 * > 낡는다는 예다. 지금 문장은 «없다»가 아니라 «다른 곳에 있고 여기서 부른다»이다.
 *
 * @see docs/hub.md
 */

/** CloudEvents 1.0 구조화 모드. **slime `EnvelopeCodec`과 같은 바이트여야 한다** */
export type Envelope = {
  id: string
  type: string
  source: string
  time?: string
  taskId?: string
  stateVersion?: number
  data?: unknown
}

/**
 * **`slime.core.channel.EnvelopeCodec.encode`의 짝이다.**
 *
 * 확장 속성 이름(`slimetaskid`·`slimestateversion`)은 CloudEvents가 소문자만
 * 허용하므로 그 모양 그대로다 — 바꾸면 렌더러가 봉투를 버린다.
 */
export const encodeEnvelope = (envelope: Envelope): string => {
  const wire: Record<string, unknown> = {
    specversion: '1.0',
    id: envelope.id,
    type: envelope.type,
    source: envelope.source,
  }
  if (envelope.time !== undefined) wire['time'] = envelope.time
  if (envelope.taskId !== undefined) wire['slimetaskid'] = envelope.taskId
  if (envelope.stateVersion !== undefined) wire['slimestateversion'] = envelope.stateVersion
  if (envelope.data !== undefined) wire['data'] = envelope.data
  return JSON.stringify(wire)
}

/** 읽을 수 없는 봉투는 **폐기한다**(`P7`). 던지지 않고 `null`을 준다 */
export const decodeEnvelope = (text: string): Envelope | null => {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const obj = parsed as Record<string, unknown>
  const { id, type, source } = obj
  if (typeof id !== 'string' || typeof type !== 'string' || typeof source !== 'string') return null

  const envelope: Envelope = { id, type, source }
  if (typeof obj['time'] === 'string') envelope.time = obj['time']
  if (typeof obj['slimetaskid'] === 'string') envelope.taskId = obj['slimetaskid']
  if (typeof obj['slimestateversion'] === 'number') {
    envelope.stateVersion = obj['slimestateversion']
  }
  if (obj['data'] !== undefined && obj['data'] !== null) envelope.data = obj['data']
  return envelope
}

/**
 * 메뉴에 적을 이름.
 *
 * **society가 아는 사실만 낸다.** 셋 다 Directory의 `display_name`에서 오고,
 * 그것이 정본이다(`V-4` — 변환은 사실을 소유한 쪽이 낸다).
 *
 * | 채널 | 이름 |
 * |---|---|
 * | **이름이 붙은 파티** | **`party.title`** — 사용자가 길드 화면에서 정한다 |
 * | **구성원이 한 사람인 파티** | **그 사람의 닉네임** — 주관자 확정(2026-08-24) |
 * | 에이전트가 하나인 방(`C3`) | 그 에이전트의 표시 이름 |
 * | 그 밖 | **비운다** |
 *
 * **`role_key = 'solo'`를 보지 않는다** — *"솔로는 1명 파티이고 구분 불필요"*(주관자).
 * 사람이 하나인 파티일 뿐이라 특별한 종류로 다루지 않는다.
 *
 * **사람이 에이전트를 이긴다.** 그 방에 에이전트가 들어와도 여전히 그 사람의 방이다 —
 * 종전 코드는 `agents.length === 1`만 보아 **그 경우 에이전트 이름을 냈고, 그것은 틀렸다.**
 *
 * **이름이 없고 사람이 여럿이면 비운다.** 지어내지 않는다 —
 * `022_role_label.sql`이 같은 자리에서 내린 판단 그대로다:
 * *"없는 라벨을 지어내는 것보다 낫다."*
 */
/**
 * society 자신의 방(`C0`)이 낸 행동을 실행한다.
 *
 * **전이가 아닌 것만 온다** — 전이는 그 파티 방의 일이고 경로가 따로 있다.
 *
 * **낸 쪽이 정한 것만 실행한다.** `partyId`·`roleKey`가 봉투가 아니라 계획을
 * 낼 때의 표에서 온다 — 봉투에서 받으면 화면에 그린 적 없는 파티에도 들어갈 수
 * 있고, 그러면 «화면에 없는 행동은 실행하지 않는다»가 반쪽이 된다.
 */
const runRoomAction = async (
  action: ChannelAction,
  participantId: string,
  data: Record<string, unknown>,
): Promise<void> => {
  if (action.kind === 'party.create') {
    // **이름은 작성 칸에서 온다.** 그 값만은 봉투로 올 수밖에 없다 — 사람이
    // 방금 적은 것이라 계획을 낼 때는 없던 값이다.
    const title = typeof data['value'] === 'string' ? data['value'].trim() : ''
    if (title === '') throw new DomainError('파티 이름을 적어 주세요', 400)

    // **역할 하나로 연다.** 만든 사람이 그 자리에 들어가고, 나머지는 그 파티
    // 방에서 늘린다 — 여는 자리에서 역할 구성까지 받으면 이 칸 하나에 여러
    // 뜻이 실리고, 무엇을 적어야 하는지가 화면에서 사라진다.
    const { partyId } = await createParty([{ key: 'lead', label: '리드' }])

    // **`Draft`에서 `Recruiting`으로 옮기고 나서야 역할이 찬다**
    // (`fillRole`: *"역할 충원은 Recruiting에서만 가능하다"*). 방에서 파티를 여는
    // 일은 «만들고 사람을 모으기 시작한다»이므로 그 두 걸음이 한 몸이다 —
    // 나누면 `Draft`인 채로 아무도 못 들어가는 파티가 남는다. 시험이 잡았다.
    await transition(partyId, 'Recruiting', participantId)
    await fillRole(partyId, 'lead', participantId)

    // **이름은 마지막이다.** `setPartyTitle`이 역할 보유자만 허용한다 —
    // 들어가기 전에 부르면 403이다.
    await setPartyTitle(partyId, title, participantId)
    return
  }

  if (action.kind === 'party.select') {
    // 고르는 것 자체는 도메인에 아무 일도 하지 않는다 — 부르는 쪽이 연결에
    // 적고 계획을 다시 낸다.
    return
  }

  if (action.kind === 'contract.create') {
    // **단가를 봉투에서 받지 않는다.** 화면이 보여 준 값을 그대로 믿으면
    // 부르는 쪽이 값을 정하게 된다 — 등재 기록에서 다시 읽는다.
    //
    // **그 에이전트의 표 전체를 읽는다.** 견적서는 서비스 목록의 단가표이고
    // (주관자 확정), 계약은 그중 한 줄을 고르는 일이다.
    const services = await listPrices(action.agentRef)
    const line = services.find((entry) => entry.mode === action.mode)
    if (line === undefined) throw new DomainError('단가가 등재되지 않았다', 409)

    // **정본을 만드는 곳은 하나다**(`quote.ts`). 견적과 계약이 각각 해시를
    // 계산하면 두 계산이 갈리고, 그때 틀린 쪽이 어느 쪽인지 알 방법이 없다.
    const quote = quoteOf(action.agentRef, services)
    const document = contractOf(action.partyId, quote, action.mode)

    await registerContract(
      action.partyId,
      document.ref,
      document.hash,
      line.unitPrice,
      action.agentRef,
      quote,
      participantId,
    )
    return
  }

  if (action.kind === 'contract.confirm') {
    // **판정을 여기서 다시 하지 않는다.** `confirm()`이 상태(`Contracting`)와
    // 역할 보유 여부를 이미 본다 — Hub에서 한 번 더 보면 규칙이 두 곳에서 갈린다.
    await confirm(action.partyId, participantId, action.contractId)
    return
  }

  if (action.kind === 'party.join') {
    // **자기만 넣는다.** 표가 그 파티와 역할을 정했고, 사람은 누른 그 사람이다 —
    // 남을 넣는 길은 이 방에 없다.
    await fillRole(action.partyId, action.roleKey, participantId)
    return
  }

  // `party.select`는 아직 실행할 것이 없다 — 지금 파티는 스카웃 넷이 설 때
  // 뜻을 갖는다. 그때까지 «고르기»는 메뉴에서 그 방으로 가는 것으로 족하다.
}

const menuEnvelope = (
  channels: ChannelSummary[],
  id: string,
  selected?: string | undefined,
): Envelope => ({
  id,
  type: 'slime.channel.list',
  source: 'hub.society',
  data: {
    channels: channels.map((channel) => {
      const label = labelOf(channel)
      // **그 방의 상대 이름.** 호스트가 «이 방은 대리 토큰이 필요한가»를 이 값으로
      // 판단하고, 필요하면 그 이름으로 교환해 `chofam.delegate`를 보낸다.
      //
      // **slime은 이 값을 모른다** — `MenuShell`이 읽는 것은 `channelId`·`label`·
      // `kind` 셋뿐이고 나머지는 지나간다. 계약에 칸을 더한 것이 아니라 **우리가
      // 우리 화면에 필요한 값을 우리 봉투에 실은 것**이다.
      // 방이 말한 출처가 먼저다 — `C4`에는 에이전트 구성원이 없다.
      // **화면이 이 값으로 대리 토큰의 `aud`를 고른다**(`login-host.js`).
      // 빠뜨리면 방은 열리는데 표면만 조용히 비고, 원인이 화면에 없다.
      const ansName =
        channel.surfaceAnsName ??
        (channel.agents.length === 1 ? channel.agents[0]?.ansName : undefined)
      return {
        channelId: channel.channelId,
        kind: channel.kind,
        ...(label === undefined ? {} : { label }),
        ...(ansName == null ? {} : { ansName }),
      }
    }),
    // **고른 칸을 표시하는 것은 우리 몫이다.** `MenuShell`이 이 값으로
    // `aria-selected`와 `aria-current`를 붙인다(slime `MenuShellTest`가 단정한다).
    // 안 보내면 `role="tablist"`에 **현재 탭이 영영 없다** — 보이는 것과 달리
    // 화면 읽기에는 아무것도 골라지지 않은 상태다.
    //
    // **연결이 고른 것이지 사람이 고른 것이 아니다.** 같은 사람의 다른 기기는
    // 다른 칸을 보고 있을 수 있으므로 `connection`에서 온다.
    ...(selected === undefined ? {} : { selected }),
  },
})

const wireMessage = (message: Message): Record<string, unknown> => ({
  seq: message.seq,
  id: message.id,
  authorKind: message.authorKind,
  authorRef: message.authorRef,
  body: message.body,
  systemEvent: message.systemEvent,
  file: message.file,
  createdAt: message.createdAt.toISOString(),
})

/**
 * 지금 붙어 있는 연결들. **채널별이 아니라 연결별로 둔다** — 한 사람이 여러 기기로
 * 붙을 수 있고, 각 기기가 다른 채널을 보고 있을 수 있다.
 */
type Connection = {
  socket: WebSocket
  participantId: string
  /** 이 연결이 지금 구독한 채널. 고르기 전에는 `null` */
  channelId: string | null
  /**
   * 이 연결에 보낸 계획의 `actionId → 전이 대상`.
   *
   * **연결마다 따로다.** 계획이 연결마다 다르므로(기기·표면이 다르다) 표도 다르다.
   * 계획을 새로 보낼 때마다 갈아 끼운다 — 낡은 표를 남기면 **화면에 없는 버튼이
   * 계속 먹는다.**
   */
  actions: Map<string, ChannelAction>
  /**
   * **지금 파티** — 스카웃 넷이 어느 파티로 계약할지.
   *
   * 연결에만 산다. 저장하지 않는 이유는 그것이 «고른 상태»이지 사실이
   * 아니기 때문이다 — 다른 기기에서 열면 거기서 다시 고른다. 대리 토큰을
   * 저장하지 않는 것과 같은 판단이다.
   */
  chosenParty: string | undefined
  /**
   * 이 방에서 방금 한 말 — **카드를 무엇으로 볼지의 입력**(주관자 확정).
   *
   * 연결에만 산다. «지금 보고 싶은 것»이지 사실이 아니라 저장하지 않는다 —
   * 다시 열면 그 방의 기본 카드로 돌아온다.
   */
  ask: string | undefined
  /**
   * 이 연결이 붙어 있는 기기. **`slime.channel.select`가 싣고 온다.**
   *
   * 말하지 않으면 웹으로 본다 — 종전에는 모든 연결이 그랬다. 이 값으로
   * 밀도·목표 크기·수단이 갈리고 **행동 개수가 잘린다**(워치 1·글래스 0).
   */
  device: DeviceView | undefined
}

const connections = new Set<Connection>()

/**
 * 같은 채널을 보고 있는 **다른 연결들**에게 민다.
 *
 * **구독한 연결에만 간다.** 채널을 고르지 않은 연결에 밀면 그 사람이 열지 않은 방의
 * 내용이 그 기기에 도착한다 — 화면에 안 그려도 **이미 건너간 것**이다.
 */
/**
 * 그 연결에 계획을 내고 **행동 표를 갈아 끼운다.**
 *
 * **둘이 한 몸이다.** 계획만 보내고 표를 안 바꾸면 화면에 없는 버튼이 계속 먹고,
 * 표만 바꾸면 화면이 낡는다.
 *
 * **연결 밖에 둔 이유** — 전이가 나면 **그 방을 보고 있는 사람 전부**의 버튼이 낡는다.
 * 클로저 안에 있으면 자기 연결밖에 못 갱신한다. `push`와 `myChannels`가 각각
 * `socket`·`participantId` 하나로 유도되므로 여기로 나올 수 있다.
 *
 * **권한을 다시 본다**(§3). `listMyChannels`를 그 연결의 신원으로 다시 부르므로
 * **방에서 나간 사람에게는 계획이 가지 않는다** — 소켓이 열려 있어도 그렇다.
 *
 * **`core`가 없으면 계획이 없다.** 그래도 채널은 열린다(`INFRA-13`의 판단)
 */
const pushPlanTo = async (
  connection: Connection,
  channelId: string,
  /** 그 방 상대의 대리 토큰. 저장하지 않고 이 호출로만 흐른다 */
  delegatedToken?: string,
): Promise<void> => {
  const summary = (await listMyChannels(connection.participantId)).find(
    (c) => c.channelId === channelId,
  )
  const planned =
    summary === undefined ? null : await planForChannel(
          summary,
          connection.device,
          delegatedToken,
          connection.participantId,
          connection.chosenParty,
          connection.ask,
        )
  connection.actions = planned?.actions ?? new Map()
  if (planned === null) return
  try {
    connection.socket.send(
      encodeEnvelope({
        id: `plan-${connection.participantId}-${++planCounter}`,
        type: 'slime.ui-plan',
        source: 'hub.society',
        taskId: channelId,
        data: planned.plan,
      }),
    )
  } catch {
    // 끊긴 뒤의 전송이다. close 처리기가 정리한다
  }
}

let planCounter = 0

/**
 * 그 방을 열어 둔 **연결 전부**의 계획을 다시 낸다.
 *
 * **전이 뒤에 부른다.** 종전에는 낸 사람만 갱신되어, 같은 방을 보던 사람 화면에는
 * **이미 지나간 버튼이 남았다** — 눌러 봐야 409로 알았다. 시험이 그것을 잡았다.
 *
 * **연결마다 따로 낸다.** 계획은 기기마다 다르므로(§5.9) 하나를 지어 돌릴 수 없다 —
 * 워치와 웹에 같은 계획을 보내면 워치에 버튼이 셋 뜬다.
 *
 * **하나가 죽어도 나머지는 간다.** `broadcast`의 규율과 같다.
 */
const replanChannel = async (channelId: string): Promise<void> => {
  await Promise.all(
    [...connections]
      .filter((connection) => connection.channelId === channelId)
      .map(async (connection) => {
        try {
          await pushPlanTo(connection, channelId)
        } catch {
          // `core`가 한 연결에서 던져도 나머지 화면은 갱신된다
        }
      }),
  )
}

const broadcast = (channelId: string, envelope: Envelope, except?: Connection): void => {
  const text = encodeEnvelope(envelope)
  for (const connection of connections) {
    if (connection === except) continue
    if (connection.channelId !== channelId) continue
    try {
      connection.socket.send(text)
    } catch {
      // 끊긴 소켓 하나가 나머지 전달을 막지 않는다. 정리는 close 처리기가 한다
    }
  }
}

/**
 * 핸드셰이크에서 토큰을 꺼낸다.
 *
 * 두 자리를 본다. **브라우저는 WebSocket에 헤더를 붙일 수 없어서** 서브프로토콜이
 * 유일한 표준 통로다(`Sec-WebSocket-Protocol: bearer, <token>`). 헤더 쪽은 시험과
 * 서버 간 호출을 위한 것이다.
 *
 * **질의 문자열은 받지 않는다.** 토큰이 접근 로그와 리퍼러에 그대로 남는다.
 */
const tokenOfHandshake = (headers: Record<string, string | string[] | undefined>): string | null => {
  const authorization = headers['authorization']
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
    return authorization.slice('Bearer '.length)
  }
  const protocol = headers['sec-websocket-protocol']
  const parts = (Array.isArray(protocol) ? protocol.join(',') : (protocol ?? ''))
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (parts[0] === 'bearer' && parts[1] !== undefined) return parts[1]
  return null
}

/**
 * `/channel`을 연다.
 *
 * **인증은 업그레이드 전에 끝난다.** 소켓을 열어 두고 첫 봉투로 토큰을 받는 쪽으로
 * 풀면 **인증되지 않은 연결이 열려 있는 창**이 생긴다 — afo가 검증 키를 두고 같은
 * 판단을 했다: *"그 상태로 서 있는 서버가 없는 서버보다 위험하다."*
 */
/**
 * 대리 토큰이 도착했다 — **그 사람의 연결에만** 계획을 다시 보낸다.
 *
 * **`replanChannel`을 쓰지 않는다.** 그것은 그 방을 보는 **모든 연결**에 보내는데,
 * 대리로 읽은 것은 그 사람의 것이다. 지금 `C3`에 사람이 하나뿐이라 실제로는 새지
 * 않지만 **그 사실에 기대지 않는다** — 방 구조가 바뀌는 순간 조용히 새고, 그 종류는
 * 늦게 발견된다.
 *
 * 토큰은 인자로만 흐른다. 연결에도 DB에도 남지 않으므로 **비우는 것을 잊을 자리가
 * 없다.**
 */
export const replanForParticipant = async (
  participantId: string,
  channelId: string,
  delegatedToken: string,
  /** 그 사람이 방금 한 말 — **카드 선정의 입력.** 안 주면 앞서 한 말을 그대로 쓴다. */
  ask?: string,
): Promise<void> => {
  await Promise.all(
    [...connections]
      .filter((c) => c.participantId === participantId && c.channelId === channelId)
      .map(async (connection) => {
        try {
          // **말은 연결에 남는다.** 다음 재계획에도 같은 것을 보여 주려면
          // 그때마다 다시 받을 수 없다 — 토큰과 달리 이것은 비밀이 아니다.
          if (ask !== undefined) connection.ask = ask
          await pushPlanTo(connection, channelId, delegatedToken)
        } catch {
          // 한 연결에서 던져도 나머지 화면은 갱신된다 — `replanChannel`과 같은 규율
        }
      }),
  )
}

export const attachHub = (app: FastifyInstance): void => {
  app.get(
    '/channel',
    {
      websocket: true,
      /**
       * **업그레이드 전에 판정한다.** 여기서 던지면 소켓이 열리지 않고 `401`이 나간다 —
       * 토큰 검증까지 여기서 끝내지 않는 이유는 하나다: `resolveActor`는 DB를 타므로
       * **핸드셰이크를 붙잡는다.** 있는지 없는지만 보고, 맞는지는 연결 직후에 본다.
       */
      preValidation: async (request) => {
        const headers = request.headers as Record<string, string | string[] | undefined>
        if (tokenOfHandshake(headers) === null) throw new DomainError('인증이 필요하다', 401)
      },
    },
    (socket, request) => {
      void (async () => {
        const token = tokenOfHandshake(
          request.headers as Record<string, string | string[] | undefined>,
        )
        if (token === null) {
          socket.close(1008, '인증이 필요하다')
          return
        }

        let participantId: string
        try {
          participantId = await resolveActor(token)
        } catch {
          // 왜 거부됐는지는 남기지 않는다 — 토큰을 맞춰 볼 여지를 주지 않는다
          socket.close(1008, '인증이 필요하다')
          return
        }

        const connection: Connection = {
          socket,
          participantId,
          channelId: null,
          actions: new Map(),
          chosenParty: undefined,
          ask: undefined,
          device: undefined,
        }
        connections.add(connection)
        socket.on('close', () => connections.delete(connection))

        let counter = 0
        const nextId = (prefix: string): string => `${prefix}-${participantId}-${++counter}`
        const push = (envelope: Envelope): void => {
          try {
            socket.send(encodeEnvelope(envelope))
          } catch {
            // 끊긴 뒤의 전송이다. close 처리기가 정리한다
          }
        }

        /** **메뉴는 토큰에서 나온 신원으로만 낸다.** 요청이 가리키게 두면 남의 방이 열린다 */
        const myChannels = async (): Promise<ChannelSummary[]> => listMyChannels(participantId)

        push(menuEnvelope(await myChannels(), nextId('menu')))

        socket.on('message', (raw: { toString(): string }) => {
          void (async () => {
            const envelope = decodeEnvelope(raw.toString())
            if (envelope === null) return
            const data = (
              typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {}
            ) as Record<string, unknown>

            const fail = (message: string): void => {
              push({
                id: nextId('err'),
                type: 'slime.channel.error',
                source: 'hub.society',
                data: { about: envelope.id, message },
              })
            }

            /**
             * **아직 다루지 않는 봉투는 조용히 넘긴다.**
             *
             * 렌더러는 채널과 무관한 것도 보낸다 — `slime.continuity.heartbeat`
             * (주기적이다) · `slime.render.focus` · `slime.draft.checkpoint` ·
             * `slime.user.override`. 넷 다 `channelId`를 싣지 않는다.
             *
             * 종전에는 아래 관문이 그것들을 전부 *"channelId가 없다"*로 되돌려
             * 보냈고, **하트비트가 주기적이라 오류가 끝없이 쌓였다.** 실제
             * 브라우저로 붙어서야 드러났다 — 프로토콜 구동 시험은 Hub가 구현한
             * 셋만 보냈으므로 이 자리를 밟지 않았다.
             *
             * **모르는 것을 거부로 답하지 않는다.** 이쪽이 아직 안 지은 것을
             * 상대의 잘못으로 적으면, 화면에는 «거부됨»이 뜨는데 고칠 것이
             * 상대에게 없다.
             */
            const CHANNEL_SCOPED = new Set(['slime.channel.select', 'slime.channel.message'])
            if (envelope.type !== 'slime.user.action' && !CHANNEL_SCOPED.has(envelope.type)) return

            // **행동 봉투는 채널을 싣지 않는다.** 렌더러가 `{ actionId }` 하나만 보낸다
            // (`Main.kt`의 `send("slime.user.action", …)`) — 그러므로 **고른 채널**이
            // 그 자리다. 나머지 봉투는 그대로 자기가 가리키는 채널을 쓴다
            const channelId =
              envelope.type === 'slime.user.action'
                ? connection.channelId
                : typeof data['channelId'] === 'string'
                  ? data['channelId']
                  : null
            if (channelId === null) {
              fail(envelope.type === 'slime.user.action' ? '고른 채널이 없다' : 'channelId가 없다')
              return
            }

            // **구독도 발신도 매번 다시 확인한다.** 연결 시점의 목록을 들고 있으면
            // 방에서 나간 사람의 소켓이 그대로 열려 있는 동안 계속 통한다
            const allowed = (await myChannels()).some((c) => c.channelId === channelId)
            if (!allowed) {
              fail('그 채널의 구성원이 아니다')
              return
            }

            if (envelope.type === 'slime.channel.select') {
              connection.channelId = channelId
              // **방을 바꾸면 비운다.** 앞 방에 한 말이 새 방의 카드를 고르면
              // 사람은 왜 그렇게 보이는지 알 길이 없다.
              connection.ask = undefined
              // **기기는 고를 때마다 다시 받는다.** 연결 하나가 기기를 바꾸지는
              // 않지만, 첫 봉투를 따로 두면 **그 봉투를 안 보내는 클라이언트가
              // 조용히 웹이 된다** — 고르기와 한 자리에 두면 늘 함께 온다.
              //
              // **검사하지 않고 그대로 넘긴다.** `surface` 어휘의 정본은 slime이고
              // (`common.schema.json`), 목록을 여기 복사해 두면 낱말이 늘 때 갈린다.
              // 모르는 낱말이면 `core`가 던지고 계획이 안 나간다
              const deviceRef = data['deviceRef']
              const surface = data['surface']
              connection.device =
                typeof deviceRef === 'string' && typeof surface === 'string'
                  ? { deviceRef, surface }
                  : undefined

              // **계획을 메시지보다 먼저 보낸다.** 렌더러는 계획이 와야 그리고 메시지는
              // 그 위에 얹힌다 — 순서가 뒤집히면 화면이 한 번 비었다가 채워진다
              // **메뉴를 다시 보낸다.** 메뉴는 계획과 따로 그려지므로(renderer
              // `renderMenu`) 계획만 보내면 **고른 칸에 표시가 붙지 않는다.**
              // 목록 자체도 그 사이 달라졌을 수 있다 — 같은 봉투로 함께 해결된다.
              push(menuEnvelope(await myChannels(), nextId('menu'), channelId))

              await pushPlanTo(connection, channelId)

              // **끊겼다 붙은 자리부터 준다.** `after`가 없으면 처음부터다 —
              // 처음 여는 것과 이어 붙는 것이 같은 봉투 하나로 처리된다
              const after = typeof data['after'] === 'number' ? data['after'] : 0
              const messages = await listMessages(channelId, after)
              push({
                id: nextId('msgs'),
                type: 'slime.channel.messages',
                source: 'hub.society',
                data: { channelId, after, messages: messages.map(wireMessage) },
              })
              return
            }

            if (envelope.type === 'slime.user.action') {
              const actionId = typeof data['actionId'] === 'string' ? data['actionId'] : null
              // **표에 없는 것은 실행하지 않는다.** 이 연결에 보낸 계획에 없던 행동이다 —
              // 화면에 그린 적이 없으므로 사용자가 눌렀을 리도 없다
              const action = actionId === null ? undefined : connection.actions.get(actionId)
              if (action === undefined) {
                fail('이 화면에 없는 행동이다')
                return
              }

              // **`C0`이 내는 행동은 파티 전이가 아니다.** 방을 먼저 가른다 —
              // 아래 전이 경로는 «이 방이 곧 그 파티»를 전제하는데, society
              // 자신의 방은 어느 파티의 것도 아니다.
              if (action.kind !== 'transition') {
                // **고른 파티는 연결에 적는다.** 도메인에 남기지 않는 값이라
                // 실행기가 아니라 여기서 다룬다.
                if (action.kind === 'party.select') connection.chosenParty = action.partyId
                try {
                  await runRoomAction(action, participantId, data)
                } catch (error) {
                  fail(error instanceof DomainError ? error.message : '실행하지 못했다')
                  return
                }
                // 파티가 생기거나 사람이 찼다 — **메뉴와 이 방이 둘 다 낡았다.**
                // 새 방이 생겼으면 메뉴에 없고, 들어간 파티는 목록에서 빠져야 한다.
                push(menuEnvelope(await myChannels(), nextId('menu'), channelId))
                await pushPlanTo(connection, channelId)
                return
              }

              const partyId = (await myChannels()).find((c) => c.channelId === channelId)?.partyId
              if (partyId === null || partyId === undefined) {
                fail('파티 채널이 아니다')
                return
              }

              let moved
              try {
                // **허용 판정을 여기서 다시 하지 않는다.** `transition()`이 이미
                // `runGate` → `ALLOWED_TRANSITIONS` → `assertGuard` 셋을 지난다 —
                // Hub에서 한 번 더 판정하면 **규칙이 두 곳에서 갈린다**
                moved = await transition(partyId, action.to, participantId)
              } catch (error) {
                // **도메인의 말을 그대로 낸다.** *"역할이 충원되지 않았다"* 같은
                // 사유가 이미 사람이 읽을 한글이고, 렌더러가 그것을 그린다.
                fail(error instanceof DomainError ? error.message : '전이하지 못했다')
                return
              }

              // 상태가 바뀌었으므로 버튼이 낡았다 — **낸 사람만이 아니라 그 방을
              // 보고 있는 사람 전부**의 것이 낡았다. 낸 사람도 같은 길로 간다:
              // 경로를 둘로 두면 한쪽만 조용히 낡는다
              await replanChannel(channelId)

              // 전이는 시스템 메시지를 남긴다. **DB에만 남기면 화면은 모른다** —
              // 같은 방을 보고 있는 사람들에게 그것을 민다.
              //
              // **넣은 쪽이 자리를 알려 준다.** 종전에는 `transition()`이 그것을
              // 돌려주지 않아 **방 전체를 읽어 끝줄을 집었다** — 넣은 쪽이 이미
              // 아는 것을 버리고 다시 찾은 셈이고, 방이 길어지면 먼저 아픈 자리였다
              {
                const envelopeOut: Envelope = {
                  id: nextId('sys'),
                  type: 'slime.channel.message',
                  source: 'hub.society',
                  data: { channelId, message: wireMessage(moved.message) },
                }
                push(envelopeOut)
                broadcast(channelId, envelopeOut, connection)
              }
              return
            }

            if (envelope.type === 'slime.channel.message') {
              const body = typeof data['body'] === 'string' ? data['body'] : null
              if (body === null) {
                fail('body가 없다')
                return
              }
              let posted
              try {
                // `postMessage`가 구성원 여부를 **한 번 더** 본다. 위의 확인과 겹치지만
                // 이 함수는 Hub 밖에서도 불리므로 자기 검사를 그대로 둔다
                posted = await postMessage(channelId, participantId, body)
              } catch (error) {
                fail(error instanceof DomainError ? error.message : '메시지를 넣지 못했다')
                return
              }
              // **말한 것이 카드 선정의 입력이 된다**(주관자 확정) — *"채팅은
              // 해당 채널의 카드 선택에 대한 내용"*. 자문이 아니므로 그 에이전트의
              // 과금이 없다: 그 방에서 이미 볼 수 있는 것 중에서 고를 뿐이다.
              //
              // **낸 사람에게만 반영한다.** 같은 방의 다른 사람이 보는 카드까지
              // 바뀌면 «내가 안 한 말로 내 화면이 바뀐다»가 된다.
              connection.ask = body

              const appended: Envelope = {
                id: nextId('msg'),
                type: 'slime.channel.message',
                source: 'hub.society',
                data: {
                  channelId,
                  message: {
                    seq: posted.seq,
                    id: posted.id,
                    authorKind: 'user',
                    authorRef: participantId,
                    body,
                  },
                },
              }
              push(appended)
              broadcast(channelId, appended, connection)

              // **여기서 다시 그리지 않는다.** 상대의 표면을 읽으려면 대리
              // 토큰이 필요한데 Hub는 그것을 들고 있지 않다(15분이라 저장하지
              // 않는다). 화면이 새 토큰과 함께 `POST /delegate`로 다시 온다 —
              // 그때 `ask`가 실린다. 여기서 토큰 없이 다시 그리면 **표면을 못 읽어
              // 카드가 통째로 사라진다**(실측으로 그렇게 났다).
              return
            }
          })()
        })
      })()
    },
  )
}

/** 시험이 연결을 남기지 않도록. 서버를 닫아도 소켓은 저절로 사라지지 않는다 */
export const closeHub = (): void => {
  for (const connection of connections) connection.socket.close(1001, '서버가 닫힌다')
  connections.clear()
}
