import { config } from './config.js'
import { pool } from './db.js'
import { migrate } from './migrate.js'
import { judgeConsults } from './gateway.js'
import { startOutboxWorker } from './outbox.js'
import { buildServer } from './server.js'

await migrate()

const app = buildServer()

// terra endpoint가 없으면 워커를 돌리지 않는다. 이벤트는 Outbox에 남아 있다가
// terra가 도착하면 순서대로 나간다 — 이벤트는 재생성되지 않으므로 버리지 않는다
const stopWorker = config.terraEndpoint
  ? startOutboxWorker(config.terraEndpoint, config.pollIntervalMs)
  : undefined

// 자문 판정도 같은 프로세스 내 스케줄러다. 72시간 창이 닫힌 것부터 발행한다
const judge = setInterval(() => {
  judgeConsults().catch(() => undefined)
}, config.pollIntervalMs)

const shutdown = async (): Promise<void> => {
  clearInterval(judge)
  stopWorker?.()
  await app.close()
  await pool.end()
  process.exit(0)
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

await app.listen({ host: config.host, port: config.port })
