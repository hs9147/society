/**
 * IR-1 왕복 리허설 — society가 주관한다.
 *
 *   ① 게이트웨이 경유 mentor·ethos·afo 각 1회 Task 왕복 성공
 *   ② Outbox → terra Ingest 저장 1건
 *   ③ 전 과정이 재현 가능한 스크립트로 남는다  ← 이 파일
 *
 * `INFRA-9`가 부분 완료로 남으면서 항목이 하나 늘었다 — **`society.agent.consult`가
 * terra에 닿는 것**(아래 ③). 그 유형만 72시간 창 뒤에 발행되어 리허설이 늘
 * 놓쳤다.
 *
 * **임시 자격을 커밋하지 않는다**(IR-R3). 발급자 키쌍을 실행할 때마다 새로
 * 만들고 끝나면 버린다 — 이 파일에는 생성 절차만 있다.
 *
 *   pnpm build && pnpm rehearsal
 *
 * 상대가 서 있지 않으면 그 항목만 실패로 적고 나머지를 계속한다. 무엇이
 * 닫혔고 무엇이 남았는지가 결과다.
 */
import { createPrivateKey, createPublicKey, createSign, generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import { config } from '../config.js'
import { pool } from '../db.js'
import { judgeConsults } from '../gateway.js'
import { migrate } from '../migrate.js'
import { drainOutbox } from '../outbox.js'
import { buildServer } from '../server.js'

const KID = 'rehearsal'
// 상대(afo)가 정적 JWKS로 검증하므로, 상대 기동 시점에 공개키가 있어야 한다.
// REHEARSAL_KEY_FILE(PEM)로 실행자가 같은 키를 양쪽에 나눠 준다 — 키는 여전히
// 실행할 때 만들고 커밋하지 않는다(IR-R3). 없으면 종전대로 즉석 생성한다.
const keyFile = process.env['REHEARSAL_KEY_FILE']
const { privateKey, publicKey } = keyFile
  ? (() => {
      const priv = createPrivateKey(readFileSync(keyFile))
      return { privateKey: priv, publicKey: createPublicKey(priv) }
    })()
  : generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }

const b64 = (value: object | Buffer): string =>
  (Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))).toString('base64url')

const startIssuer = async (): Promise<{ url: string; server: Server }> => {
  let url = ''
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/keys') {
      response.end(JSON.stringify({ keys: [jwk] }))
      return
    }
    // ethos 검증기는 디스커버리로 jwks_uri를 찾는다 — /keys만 서빙하면 UPSTREAM_UNAVAILABLE이 난다
    if (request.url === '/.well-known/openid-configuration') {
      response.end(JSON.stringify({ issuer: url, jwks_uri: `${url}/keys` }))
      return
    }
    response.statusCode = 404
    response.end()
  })
  // 상대들은 기동 시점에 발급자 주소를 알아야 한다. 포트를 고정하면 상대를 먼저
  // 세울 수 있다 — 기본값 0(임의)은 종전 동작 그대로다
  const fixedPort = Number(process.env['REHEARSAL_ISSUER_PORT'] ?? 0)
  await new Promise<void>((resolve) => server.listen(fixedPort, '127.0.0.1', resolve))
  const address = server.address()
  url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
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

const subject = process.env['REHEARSAL_SUBJECT'] ?? `rehearsal-${person}`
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
const party = (
  await json('POST', '/parties', { payload: { roles: [{ key: 'rehearsal', label: '리허설' }] } })
).body
const channelId = party['channelId'] as string
await json('POST', `/channels/${channelId}/members`, { token })

// 방언이 셋이다(5차 답변 Q5-1 + 보론). skill을 요구하는 상대에는 카드의 skill id를,
// 구조화 입력을 요구하는 skill에는 최소 유효 입력을 싣는다
// IR-11 ① — gateway.ts의 ROUTES와 같은 이관이다. 여기 이름이 안 맞으면 ROUTES가
// 방언을 못 찾고, 그 실패는 "이름이 틀렸다"가 아니라 "신원 규약이 비었다"로 나타난다.
const CONSULT_SHAPES: Record<string, { skill?: string; input?: Record<string, unknown> }> = {
  'mentor.knowledge.v1': { skill: 'knowledge-query' },
  'ethos.decision.v1': {},
  'afo.finance.v1': {
    skill: 'settlement-draft',
    input: {
      partyPid: 'REHEARSALREHEARSALREHEARSAL',
      policyRef: { policyId: 'rehearsal-policy', version: 1 },
      policy: {
        currency: 'KRW',
        steps: [{ key: 'contribution', kind: 'remainder', split: [{ beneficiary: 'p-one', weight: 1 }] }],
      },
      totalInflow: '1000000',
      asOf: new Date().toISOString(),
      roleLabels: { 'p-one': '리허설' },
      evidenceRequired: [],
    },
  },
}

// ③에서 이 자문들만 골라 판정한다. **`judgeConsults`는 DB의 모든 미발행 자문을
// 훑으므로**, 이 목록이 없으면 리허설이 남의 자문까지 앞당겨 판정하게 된다
const consultIds: string[] = []

for (const ansName of agents) {
  const shape = CONSULT_SHAPES[ansName] ?? {}
  const consult = await json('POST', `/channels/${channelId}/consults`, {
    token,
    payload: { ansName, utterance: '리허설 왕복입니다', ...shape },
  })
  const state = consult.body['state']
  if (typeof consult.body['consultId'] === 'string') consultIds.push(consult.body['consultId'])
  record(
    `① ${ansName} Task 왕복`,
    consult.status === 201 && (state === 'completed' || state === 'input-required'),
    consult.status === 201 ? `state=${String(state)}` : String(consult.body['error'] ?? consult.status),
  )
}

// ── ④ 멱등 — 같은 발화의 재전송이 같은 세션으로 돌아온다 (G1) ─────────────
// 총괄의 세 기준에 society가 더한 항목이다. **리허설이 G1보다 먼저 돌아서**
// 이것만 실상대에서 확인된 적이 없다(7차 질의서 Q7-1). 재시도로 크레딧이
// 실제로 나가는 상대는 ethos뿐이므로 ethos로 본다
const ETHOS = 'ethos.decision.v1'
if (agents.includes(ETHOS)) {
  const utterance = '멱등 확인용 발화입니다'
  const send = (): Promise<{ status: number; body: Record<string, unknown> }> =>
    json('POST', `/channels/${channelId}/consults`, { token, payload: { ansName: ETHOS, utterance } })

  const first = await send()
  const again = await send()
  const detail = (result: { status: number; body: Record<string, unknown> }): string =>
    String(result.body['taskId'] ?? result.body['error'] ?? result.status)

  record(
    '④ 같은 발화 재전송 = 같은 세션 (G1)',
    first.status === 201 && again.status === 201 && first.body['taskId'] === again.body['taskId'],
    `${detail(first)} / ${detail(again)}`,
  )
}

// ── ② Outbox → terra ─────────────────────────────────────────────────────
// 발신할 이벤트를 만든다 — Draft→Recruiting은 M1 무판정 전이이고
// society.party.transition이 M1 발신 2종의 하나다. 전이 없이 drain하면
// 보낼 것이 없어 ②가 항상 실패한다
await json('POST', `/parties/${party['partyId'] as string}/transitions`, {
  token,
  payload: { to: 'Recruiting' },
})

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

// ── ③ agent.consult 판정 → Outbox → terra ────────────────────────────────
//
// **`INFRA-9`가 부분 완료로 남은 자리다**(총괄 §9.14). ②는 `party.transition`을
// 보내 경로를 확인했지만 **`society.agent.consult`는 한 번도 terra에 닿은 적이
// 없다** — 이 유형만 `judgeConsults`가 `W+72h` 창이 닫힌 뒤 outbox에 올리므로,
// 리허설이 자문 직후 drain하면 언제나 보낼 것이 없다.
//
// **시계를 앞당기지 않는다.** `judgeConsults(now)`에 미래를 넘기면 DB의 다른
// 자문까지 함께 앞당겨 판정되고, C1의 `adopted`가 **아직 지나지 않은 창**을 두고
// 계산된다. 대신 **이 리허설이 만든 자문 행만 뒤로 미룬다** — "73시간 전에
// 일어난 자문"이 되고, 판정은 실제 시각으로 돈다.
//
// 이 유형은 terra 규격에서 `subject: forbidden`이라 파티를 실으면 전부 거부된다
// (`X-1`). **`sent`가 오르는 것이 그 계약까지 맞았다는 뜻이다.**
if (consultIds.length === 0) {
  record('③ agent.consult → terra', false, '판정할 자문이 없다 (AGENT_ENDPOINTS가 비었거나 ①이 실패)')
} else if (!config.terraEndpoint) {
  record('③ agent.consult → terra', false, 'TERRA_ENDPOINT가 없다')
} else {
  await pool.query(
    `update consult set created_at = now() - interval '73 hours'
      where id = any($1::uuid[]) and emitted_at is null`,
    [consultIds],
  )
  const judged = await judgeConsults()
  const drained = await drainOutbox(config.terraEndpoint)
  record(
    '③ agent.consult → terra',
    judged > 0 && drained.sent > 0 && drained.rejected === 0,
    `judged=${judged} sent=${drained.sent} rejected=${drained.rejected} deferred=${drained.deferred}`,
  )
}

// ── ④ evaluation.completed → terra ───────────────────────────────────────
//
// **이 유형도 실상대에 닿은 적이 없다.** ②가 보낸 것은 `party.transition`과
// `party.membership`이고, `evaluation.completed`는 `Evaluating → Settling`에만
// 붙는다 — 리허설이 파티를 거기까지 걸어 본 적이 없었다.
//
// 종전에 이 유형이 **전부 거부되고 있었다**(참여자 ID를 싣고 집계 칸을
// 빠뜨렸다). 고쳤지만 **고친 것을 terra에 대고 확인한 적은 없다.**
//
// `society.recruitment`는 여기서 확인할 수 없다 — **society가 발신하지 않는다**
// (구현 순서 §5.2.2). terra `role.fill_time`이 그래서 서지 않는다.
if (!config.terraEndpoint) {
  record('④ evaluation.completed → terra', false, 'TERRA_ENDPOINT가 없다')
} else {
  const partyId = party['partyId'] as string

  // 전이마다 조건이 붙는다 — 충원 없이 Contracting, 확인 없이 Executing으로 못 간다.
  // **확인은 Contracting에 들어간 뒤에만 받는다**(`confirm`이 상태를 본다).
  // 리허설이 여기까지 걸어 본 적이 없어서 이 조건들도 함께 처음 지난다
  await json('PUT', `/parties/${partyId}/roles/rehearsal`, { token, payload: { filledBy: person } })

  const walk = ['Contracting', 'Executing', 'Delivered', 'Evaluating', 'Settling']
  let blocked: string | null = null
  for (const to of walk) {
    const moved = await json('POST', `/parties/${partyId}/transitions`, { token, payload: { to } })
    if (moved.status !== 201 && moved.status !== 200 && moved.status !== 204) {
      blocked = `${to}에서 막혔다 (${moved.status} ${String(moved.body['error'] ?? '')})`
      break
    }
    if (to === 'Contracting') await json('POST', `/parties/${partyId}/confirmations`, { token })
  }

  if (blocked) {
    record('④ evaluation.completed → terra', false, blocked)
  } else {
    await drainOutbox(config.terraEndpoint)
    const { rows } = await pool.query<{ status: string; last_error: string | null }>(
      "select status, last_error from outbox where type = 'society.evaluation.completed'",
    )
    const sent = rows.filter((row) => row.status === 'sent').length
    record(
      '④ evaluation.completed → terra',
      sent > 0,
      `sent=${sent}/${rows.length} ${rows.map((r) => r.last_error ?? '').join(' ')}`.trim(),
    )
  }
}

// ── ⑤ 거부된 것이 하나도 없다 ────────────────────────────────────────────
//
// **거부는 society 쪽에서 조용하다.** terra가 저장 전에 버리고 outbox 행만
// `rejected`로 남는다 — 아무도 보지 않으면 그 유형의 지표가 빈 채로 흘러간다.
// `X-1`(subject)과 `INFRA-9`(봉투의 `null`)가 둘 다 그렇게 났다.
//
// **유형별 통과와 별개로 한 줄을 둔다.** ①~④는 각자 자기 유형만 보므로,
// 옆 유형이 거부되고 있어도 전부 통과로 읽힌다.
const { rows: rejected } = await pool.query<{ type: string; last_error: string | null }>(
  "select type, last_error from outbox where status = 'rejected'",
)
record(
  '⑤ 거부된 이벤트가 없다',
  rejected.length === 0,
  rejected.length === 0
    ? '없음'
    : rejected.map((row) => `${row.type}=${row.last_error ?? '?'}`).join(' · '),
)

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
