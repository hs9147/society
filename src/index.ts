import { config } from './config.js'
import { pool } from './db.js'
import { buildServer } from './server.js'

const app = buildServer()

const shutdown = async (): Promise<void> => {
  await app.close()
  await pool.end()
  process.exit(0)
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

await app.listen({ host: config.host, port: config.port })
