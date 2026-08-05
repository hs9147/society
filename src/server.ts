import Fastify, { type FastifyInstance } from 'fastify'
import { ping } from './db.js'

export const buildServer = (): FastifyInstance => {
  const app = Fastify()

  app.get('/health', async (_request, reply) => {
    const db = await ping().catch(() => false)
    return reply.code(db ? 200 : 503).send({ status: db ? 'ok' : 'degraded', db })
  })

  return app
}
