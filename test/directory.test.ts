import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { buildServer } from '../src/server.js'
import { operatorAuth, startIssuer, stopIssuer } from './support.js'

/**
 * 고정 목록을 테스트가 직접 세운다 — 주변 환경의 `AGENT_ENDPOINTS`에
 * 기대면 환경에 따라 결과가 갈린다. `config`가 값을 읽을 때 확인하므로
 * 여기서 넣어도 반영된다.
 */
process.env['AGENT_ENDPOINTS'] = JSON.stringify({
  'afo.chofam.ans': 'http://afo:3000/a2a',
  'mentor.chofam.ans': 'http://mentor:3000/a2a',
  'ethos.chofam.ans': 'http://ethos:3000/a2a',
})

const app = buildServer()

before(async () => {
  await startIssuer()
  await migrate()
  // ANS 이름이 유일하므로 반복 실행하려면 비우고 시작해야 한다
  await pool.query('truncate participant cascade')
})

after(async () => {
  await stopIssuer()
  await app.close()
  await pool.end()
})

/** 1차 고정 목록 — 테스트 환경의 AGENT_ENDPOINTS와 같은 값이어야 한다 */
const AGENTS = [
  { ansName: 'afo.chofam.ans', displayName: 'afo' },
  { ansName: 'mentor.chofam.ans', displayName: 'mentor' },
  { ansName: 'ethos.chofam.ans', displayName: 'ethos' },
]

test('에이전트 3종이 Directory에 등록되고 고정 목록으로 endpoint가 해석된다', async () => {
  for (const agent of AGENTS) {
    const response = await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: { kind: 'agent', displayName: agent.displayName, ansName: agent.ansName, trustTier: 'domain' },
    })
    assert.equal(response.statusCode, 201)
  }

  const agents = (await app.inject({ method: 'GET', url: '/agents' })).json() as {
    ansName: string
    endpoint: string | null
    trustTier: string
  }[]

  assert.equal(agents.length, 3)
  for (const agent of agents) {
    assert.ok(agent.endpoint, `${agent.ansName}의 endpoint가 해석되지 않았다`)
    assert.match(agent.endpoint, /^http/)
    assert.equal(agent.trustTier, 'domain')
  }
})

test('Directory는 Agent Card URL·endpoint를 보유하지 않는다', async () => {
  const { rows } = await pool.query<{ column_name: string }>(
    `select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'participant'`,
  )
  const columns = rows.map((row) => row.column_name)

  for (const column of columns) {
    assert.ok(!/endpoint|card|url/i.test(column), `Directory가 ${column}을 보유한다`)
  }
  assert.ok(columns.includes('ans_name'), 'ANS 이름을 보유해야 한다')
  assert.ok(columns.includes('trust_tier'), 'trustTier는 society가 부여한다')
})

test('사람도 같은 Directory가 소유한다 — 별도 레지스트리가 없다', async () => {
  const created = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: { kind: 'person', displayName: '앨리스', orgRef: 'a_guild://orgs/7' },
    })
  ).json() as { id: string; kind: string }
  assert.equal(created.kind, 'person')

  const fetched = (
    await app.inject({ method: 'GET', url: `/participants/${created.id}` })
  ).json() as { kind: string; orgRef: string; ansName: string | null }

  assert.equal(fetched.kind, 'person')
  assert.equal(fetched.orgRef, 'a_guild://orgs/7')
  assert.equal(fetched.ansName, null)
})

test('에이전트는 ansName과 trustTier가 있어야 한다', async () => {
  const missing = await app.inject({
    method: 'POST',
    url: '/participants',
    headers: operatorAuth(),
    payload: { kind: 'agent', displayName: '이름만' },
  })
  assert.equal(missing.statusCode, 400)

  const person = await app.inject({
    method: 'POST',
    url: '/participants',
    headers: operatorAuth(),
    payload: { kind: 'person', displayName: '밥', ansName: 'bob.ans', trustTier: 'domain' },
  })
  assert.equal(person.statusCode, 400)
})

test('고정 목록에 없는 ANS 이름은 endpoint가 해석되지 않는다', async () => {
  await app.inject({
    method: 'POST',
    url: '/participants',
    headers: operatorAuth(),
    payload: {
      kind: 'agent',
      displayName: '미등재',
      ansName: 'unknown.chofam.ans',
      trustTier: 'community',
    },
  })

  const agents = (await app.inject({ method: 'GET', url: '/agents' })).json() as {
    ansName: string
    endpoint: string | null
  }[]
  const unknown = agents.find((agent) => agent.ansName === 'unknown.chofam.ans')
  assert.equal(unknown?.endpoint, null)
})

test('G-7 — 사람을 등록하면 솔로 파티가 함께 선다', async () => {
  const created = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: { kind: 'person', displayName: '캐럴' },
    })
  ).json() as { id: string }

  const { rows } = await pool.query<{ party_id: string; role_key: string; state: string }>(
    `select r.party_id, r.role_key, p.state
       from party_role r join party p on p.id = r.party_id
      where r.filled_by = $1`,
    [created.id],
  )

  assert.equal(rows.length, 1, '솔로 파티가 정확히 1개여야 한다')
  assert.equal(rows[0]?.role_key, 'solo')
  assert.equal(rows[0]?.state, 'Recruiting')

  // 파티가 유일한 소비 주체이므로 채널도 함께 서야 한다
  const { rows: channels } = await pool.query<{ id: string; kind: string }>(
    'select id, kind from channel where party_id = $1',
    [rows[0]?.party_id],
  )
  assert.equal(channels.length, 1)
  assert.equal(channels[0]?.kind, 'C1')
})

test('G-7 — 에이전트에게는 솔로 파티를 만들지 않는다', async () => {
  const created = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: {
        kind: 'agent',
        displayName: '솔로없음',
        ansName: 'nosolo.chofam.ans',
        trustTier: 'community',
      },
    })
  ).json() as { id: string }

  const { rowCount } = await pool.query('select 1 from party_role where filled_by = $1', [
    created.id,
  ])
  assert.equal(rowCount, 0, '에이전트는 역할을 채우지 않고 잔고도 갖지 않는다')
})

test('G-7 — 파티 없는 참여자를 만들 경로가 남아 있지 않다', async () => {
  const { rows } = await pool.query<{ id: string }>(
    `select p.id from participant p
      where p.kind = 'person'
        and not exists (select 1 from party_role r where r.filled_by = p.id::text)`,
  )
  assert.deepEqual(rows, [], '파티 없는 사람 참여자가 있다')
})
