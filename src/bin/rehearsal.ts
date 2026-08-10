/**
 * IR-1 왕복 리허설 — society가 주관한다.
 *
 *   ① 게이트웨이 경유 mentor·ethos·afo 각 1회 Task 왕복 성공
 *   ② Outbox → terra Ingest 저장 1건
 *   ③ 전 과정이 재현 가능한 스크립트로 남는다  ← 이 파일
 *
 * **임시 자격을 커밋하지 않는다**(IR-R3). 발급자 키쌍을 실행할 때마다 새로
 * 만들고 끝나면 버린다 — 이 파일에는 생성 절차만 있다.
 *
 *   pnpm build && pnpm rehearsal
 *
 * 상대가 서 있지 않으면 그 항목만 실패로 적고 나머지를 계속한다. 무엇이
 * 닫혔고 무엇이 남았는지가 결과다.
 */
import { createSign, generateKeyPairSync } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import { config } from '../config.js'
import { pool } from '../db.js'
import { migrate } from '../migrate.js'
import { drainOutbox } from '../outbox.js'
import { buildServer } from '../server.js'

const KID = 'rehearsal'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }

const b64 = (value: object | Buffer): string =>
  (Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))).toString('base64url')

const startIssuer = async (): Promise<{ url: string; server: Server }> => {
  const server = createServer((request, response) => {
    if (request.url !== '/keys') {
      response.statusCode = 404
      response.end()
      return
    }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ keys: [jwk] }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  return { url, server }
}

const OPERATOR = 'rehearsal-operator'

const mint = (issuer: string, subject: string): string => {
  const header = b64({ alg: 'RS256', typ: 'JWT', kid: KID })
  const payload = b64({
    iss: issuer,
    sub: subject,
    aud: config.oidcAudience,
    exp: Math.floor(Date.now() / 1000) + 900,
  })
  return `${header}.${payload}.${b64(createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKey))}`
}

const results: { item: string; ok: boolean; detail: string }[] = []
const record = (item: string, ok: boolean, detail: string): void => {
  results.push({ item, ok, detail })
  process.stdout.write(`${ok ? '통과' : '실패'}  ${item} — ${detail}\n`)
}

const issuer = await startIssuer()
process.env['OIDC_ISSUER'] = issuer.url
// 명부에 넣는 것은 운영자만 한다 (4차 답변 A-1). 리허설도 예외가 아니다
process.env['OPERATOR_SUBJECTS'] = OPERATOR

await migrate()
const app = buildServer()

const json = async (
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  options: { token?: string; payload?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await app.inject({
    method,
    url,
    ...(options.token ? { headers: { authorization: `Bearer ${options.token}` } } : {}),
    ...(options.payload ? { payload: options.payload as object } : {}),
  })
  let body: Record<string, unknown> = {}
  try {
    body = response.json() as Record<string, unknown>
  } catch {
    body = {}
  }
  return { status: response.statusCode, body }
}

// ── 준비: 사람 하나와 에이전트 셋을 Directory에 세운다 ────────────────────
const operatorToken = mint(issuer.url, OPERATOR)
const person = (await json('POST', '/participants', {
  token: operatorToken,
  payload: { kind: 'person', displayName: '리허설 참여자' },
})).body['id'] as string

const subject = `rehearsal-${person}`
await json('POST', '/identities', {
  token: operatorToken,
  payload: { issuer: issuer.url, subject, participantId: person },
})
const token = mint(issuer.url, subject)

const agents = Object.keys(config.agentEndpoints)
for (const ansName of agents) {
  await json('POST', '/participants', {
    token: operatorToken,
    payload: { kind: 'agent', displayName: ansName, ansName, trustTier: 'domain' },
  })
}
record(
  '준비',
  agents.length > 0,
  agents.length > 0 ? `에이전트 ${agents.length}종 등록` : 'AGENT_ENDPOINTS가 비어 있다',
)

// ── ① 게이트웨이 경유 왕복 ────────────────────────────────────────────────
const party = (await json('POST', '/parties', { payload: { roles: ['리허설'] } })).body
const channelId = party['channelId'] as string
await json('POST', `/channels/${channelId}/members`, { token })

for (const ansName of agents) {
  const consult = await json('POST', `/channels/${channelId}/consults`, {
    token,
    payload: { ansName, utterance: '리허설 왕복입니다' },
  })
  const state = consult.body['state']
  record(
    `① ${ansName} Task 왕복`,
    consult.status === 201 && (state === 'completed' || state === 'input-required'),
    consult.status === 201 ? `state=${String(state)}` : String(consult.body['error'] ?? consult.status),
  )
}

// ── ② Outbox → terra ─────────────────────────────────────────────────────
const pending = await pool.query<{ count: string }>(
  "select count(*) as count from outbox where status = 'pending'",
)
if (!config.terraEndpoint) {
  record('② Outbox → terra', false, `TERRA_ENDPOINT가 없다 (Outbox에 ${pending.rows[0]?.count}건 대기)`)
} else {
  const drained = await drainOutbox(config.terraEndpoint)
  record(
    '② Outbox → terra',
    drained.sent > 0,
    `sent=${drained.sent} rejected=${drained.rejected} deferred=${drained.deferred}`,
  )
}

// ── 정리 ─────────────────────────────────────────────────────────────────
process.stdout.write('\n')
const failed = results.filter((result) => !result.ok)
process.stdout.write(
  failed.length === 0
    ? '리허설 전 항목 통과\n'
    : `남은 것 ${failed.length}건 — ${failed.map((result) => result.item).join(', ')}\n`,
)

await app.close()
await pool.end()
await new Promise<void>((resolve) => issuer.server.close(() => resolve()))
process.exit(failed.length === 0 ? 0 : 1)
