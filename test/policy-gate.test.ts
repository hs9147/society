import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import assertStrict from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { RULE_VERSION } from '../src/policy-gate.js'
import { buildServer } from '../src/server.js'
import { type Actor, ensurePepper, makeActor, startIssuer, stopIssuer } from './support.js'

const app = buildServer()
let alice: Actor

before(async () => {
  await ensurePepper()
  await startIssuer()
  await migrate()
  alice = await makeActor(app, 'alice')
})

after(async () => {
  await stopIssuer()
  await app.close()
  await pool.end()
})

const createParty = async (): Promise<string> =>
  (
    (
      await app.inject({ method: 'POST', url: '/parties', payload: { roles: [{ key: 'design', label: '도안' }] } })
    ).json() as { partyId: string }
  ).partyId

const decisions = async (partyId: string) =>
  (await app.inject({ method: 'GET', url: `/parties/${partyId}/gate-decisions` })).json() as {
    from: string
    to: string
    allowed: boolean
    ruleVersion: string
    findings: { rule: string; passed: boolean }[]
  }[]

test('Draft → Recruiting이 society 규칙으로 판정되고 기록이 남는다', async () => {
  const partyId = await createParty()

  const moved = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Recruiting' },
  })
  assert.equal(moved.statusCode, 200)

  const recorded = await decisions(partyId)
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0]?.from, 'Draft')
  assert.equal(recorded[0]?.to, 'Recruiting')
  assert.equal(recorded[0]?.allowed, true)
  assert.equal(recorded[0]?.ruleVersion, RULE_VERSION)
  assert.deepEqual(
    recorded[0]?.findings.map((finding) => finding.rule).sort(),
    ['channel.open', 'roles.defined'],
  )
})

test('규칙에 걸리면 전이가 막히고 거부 기록이 남는다', async () => {
  const partyId = await createParty()
  // 규칙이 실제로 판정하는지 보려면 사실을 무너뜨려야 한다
  await pool.query('delete from party_role where party_id = $1', [partyId])

  const blocked = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Recruiting' },
  })
  assert.equal(blocked.statusCode, 409)
  assert.match((blocked.json() as { error: string }).error, /정책 게이트/)

  // 전이가 롤백돼도 판정 기록은 남아야 한다
  const recorded = await decisions(partyId)
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0]?.allowed, false)
  assert.equal(recorded[0]?.findings.find((finding) => finding.rule === 'roles.defined')?.passed, false)

  const { rows } = await pool.query<{ state: string }>('select state from party where id = $1', [
    partyId,
  ])
  assert.equal(rows[0]?.state, 'Draft')
})

test('규칙이 없는 전이는 판정 기록을 만들지 않는다', async () => {
  const partyId = await createParty()
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Recruiting' },
  })
  await app.inject({
    method: 'PUT',
    url: `/parties/${partyId}/roles/design`,
    headers: alice.auth,
    payload: { filledBy: alice.participantId },
  })
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Contracting' },
  })

  const recorded = await decisions(partyId)
  assert.equal(recorded.length, 1, 'Draft→Recruiting 판정만 남아야 한다')
})

test('상태 기계가 막는 전이는 판정 대상이 아니다', async () => {
  const partyId = await createParty()
  const skipped = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Executing' },
  })
  assert.equal(skipped.statusCode, 409)
  assert.deepEqual(await decisions(partyId), [])
})

test('판정 기록은 append-only다', async () => {
  const partyId = await createParty()
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Recruiting' },
  })

  await assert.rejects(
    pool.query('update gate_decision set allowed = false where party_id = $1', [partyId]),
    /append-only/,
  )
})

test('Gate 코드에 ethos 호출이 없다', async () => {
  const source = await readFile(path.join(import.meta.dirname, '..', 'src', 'policy-gate.ts'), 'utf8')
  // 주석은 근거를 설명하므로 제외하고 실제 코드만 본다
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')

  for (const forbidden of ['ethos', 'fetch(', 'http', 'agentGateway', 'A2A']) {
    assertStrict.ok(!code.includes(forbidden), `Gate 코드에 ${forbidden}이(가) 있다`)
  }
})
