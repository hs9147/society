import Fastify, { type FastifyInstance } from 'fastify'
import { ping } from './db.js'
import {
  type FileRef,
  type MemberKind,
  MessagingError,
  joinChannel,
  leaveChannel,
  listMessages,
  openChannel,
  postMessage,
} from './messaging.js'

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0

const readFileRef = (value: unknown): FileRef | undefined => {
  if (value === undefined || value === null) return undefined
  const file = value as Record<string, unknown>
  if (!isNonEmptyString(file['ref']) || !isNonEmptyString(file['hash'])) {
    throw new MessagingError('file은 ref와 hash를 함께 준다 — 원본 바이트는 받지 않는다', 400)
  }
  return { ref: file['ref'], hash: file['hash'] }
}

export const buildServer = (): FastifyInstance => {
  const app = Fastify()

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof MessagingError) {
      return reply.code(error.status).send({ error: error.message })
    }
    return reply.code(500).send({ error: '내부 오류' })
  })

  app.get('/health', async (_request, reply) => {
    const db = await ping().catch(() => false)
    return reply.code(db ? 200 : 503).send({ status: db ? 'ok' : 'degraded', db })
  })

  // M1은 C1(파티 채널)만 개설한다 — C2~C4는 M3(S-9)
  app.post('/channels', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const partyId = body['partyId']
    if (partyId !== undefined && !isNonEmptyString(partyId)) {
      throw new MessagingError('partyId가 올바르지 않다', 400)
    }
    const id = await openChannel('C1', partyId)
    return reply.code(201).send({ id, kind: 'C1' })
  })

  app.post('/channels/:channelId/members', async (request, reply) => {
    const { channelId } = request.params as { channelId: string }
    const body = (request.body ?? {}) as Record<string, unknown>
    const memberKind = body['memberKind']
    const memberRef = body['memberRef']

    if (memberKind !== 'person' && memberKind !== 'agent') {
      throw new MessagingError('memberKind는 person 또는 agent다', 400)
    }
    if (!isNonEmptyString(memberRef)) throw new MessagingError('memberRef가 없다', 400)

    await joinChannel(channelId, memberKind as MemberKind, memberRef)
    return reply.code(204).send()
  })

  app.delete('/channels/:channelId/members/:memberRef', async (request, reply) => {
    const { channelId, memberRef } = request.params as { channelId: string; memberRef: string }
    await leaveChannel(channelId, memberRef)
    return reply.code(204).send()
  })

  app.post('/channels/:channelId/messages', async (request, reply) => {
    const { channelId } = request.params as { channelId: string }
    const body = (request.body ?? {}) as Record<string, unknown>

    if (!isNonEmptyString(body['authorRef'])) throw new MessagingError('authorRef가 없다', 400)
    if (typeof body['body'] !== 'string') throw new MessagingError('body가 없다', 400)

    const posted = await postMessage(
      channelId,
      body['authorRef'],
      body['body'],
      readFileRef(body['file']),
    )
    return reply.code(201).send(posted)
  })

  app.get('/channels/:channelId/messages', async (request, reply) => {
    const { channelId } = request.params as { channelId: string }
    const { after } = request.query as { after?: string }
    return reply.send(await listMessages(channelId, after ? Number(after) : 0))
  })

  return app
}
