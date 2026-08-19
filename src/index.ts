import { config, setPepper } from './config.js'
import { pool } from './db.js'
import { unwrapPepper } from './kms.js'
import { migrate } from './migrate.js'
import { judgeConsults } from './gateway.js'
import { startOutboxWorker } from './outbox.js'
import { buildServer } from './server.js'

// `K-4` — `PEPPER`를 KMS가 감싼 판으로 받는다. 둘 중 하나만 채워지면 설정 실수다:
// 감싼 값만 두고 키 이름을 빠뜨리면 조용히 옛 경로로 떨어져 **감쌌다고 믿는데
// 아닌 상태**가 된다. 둘 다 없으면 종전대로 `PEPPER`를 읽는다
const kmsKeyName = process.env['KMS_KEY_NAME']
const wrappedPepper = process.env['PEPPER_WRAPPED']
if (kmsKeyName && wrappedPepper) {
  setPepper(await unwrapPepper({ keyName: kmsKeyName, wrappedKey: wrappedPepper }))
} else if (kmsKeyName || wrappedPepper) {
  throw new Error('KMS_KEY_NAME과 PEPPER_WRAPPED는 함께 설정한다')
}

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
