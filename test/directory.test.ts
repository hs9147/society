import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { pid } from '../src/pseudonym.js'
import { buildServer } from '../src/server.js'
import { ensurePepper, mintToken, operatorAuth, startIssuer, stopIssuer } from './support.js'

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
  await ensurePepper()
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

  // Draft에서 태어나 전이를 태운다 — 그래야 terra가 파티의 존재를 본다.
  // Recruiting으로 바로 만들면 전이가 없어 관측될 길이 없다 (8차 답변 Q8-3)
  const partyPid = pid('party', rows[0]?.party_id as string)
  const { rows: events } = await pool.query<{ data: Record<string, unknown> }>(
    "select data from outbox where type = 'society.party.transition' and subject = $1",
    [partyPid],
  )
  assert.equal(events.length, 1, '솔로 파티의 존재가 terra에 나가지 않는다')
  assert.equal(events[0]?.data['from'], 'Draft')
  assert.equal(events[0]?.data['to'], 'Recruiting')

  // **membership도 낸다** — whitelist/1.3이 reason에 enrolled를 들였다 (S⑩).
  // 종전에는 열거에 등록에 해당하는 값이 없어 내지 못했고, 그 0건 단언이
  // 결함을 지키고 있었다 — X-1 때와 같은 형태다
  const { rows: membership } = await pool.query<{ data: Record<string, unknown> }>(
    "select data from outbox where type = 'society.party.membership' and subject = $1",
    [partyPid],
  )
  assert.equal(membership.length, 1, '등록이 관측되지 않는다')

  const data = membership[0]?.data as Record<string, unknown>
  assert.equal(data['action'], 'joined')
  // 뽑힌 것이 아니라 등록으로 선 자리다. terra는 이 값을 참여로 세지 않는다 —
  // 파티는 늘고 참여자는 안 느는 구간이 의도된 것이다
  assert.equal(data['reason'], 'enrolled')
  assert.equal(data['roleKey'], 'solo')
  assert.equal(data['participantPid'], pid('participant', created.id))
  assert.ok(!JSON.stringify(data).includes(created.id), '원본 참여자 id가 실렸다')
})

test('Q8-4 — 개인 파티는 종단 상태로 가지 않는다', async () => {
  const created = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: { kind: 'person', displayName: '끝나지않는사람' },
    })
  ).json() as { id: string }

  const { rows } = await pool.query<{ party_id: string }>(
    "select party_id from party_role where filled_by = $1 and role_key = 'solo'",
    [created.id],
  )
  const partyId = rows[0]?.party_id as string

  // 종단 상태는 나가는 전이가 없어 영구다 — 솔로 파티가 갇히면 그 사람의
  // 잔고도 함께 갇힌다. 계정을 끝내는 경로는 파기(S-3)이지 파티 전이가 아니다
  const subject = `끝나지않는사람-${created.id}`
  await app.inject({
    method: 'POST',
    url: '/identities',
    headers: operatorAuth(),
    payload: { issuer: process.env['OIDC_ISSUER'], subject, participantId: created.id },
  })
  const auth = { authorization: `Bearer ${mintToken(subject)}` }

  const cancelled = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: auth,
    payload: { to: 'Cancelled' },
  })
  assert.equal(cancelled.statusCode, 409)

  const { rows: still } = await pool.query<{ state: string }>(
    'select state from party where id = $1',
    [partyId],
  )
  assert.equal(still[0]?.state, 'Recruiting')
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

test('기본 채널 — 등록하면 등재된 에이전트마다 C3가 하나씩 선다', async () => {
  const before = (await app.inject({ method: 'GET', url: '/agents' })).json() as unknown[]

  const created = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: { kind: 'person', displayName: '기본채널' },
    })
  ).json() as { id: string }

  const { rows } = await pool.query<{ kind: string; agent_ref: string }>(
    `select c.kind, a.member_ref as agent_ref
       from channel c
       join channel_member me on me.channel_id = c.id and me.member_ref = $1
       join channel_member a on a.channel_id = c.id and a.member_kind = 'agent'
      where c.kind = 'C3'`,
    [created.id],
  )

  // **수를 박지 않는다** — 규칙은 «에이전트마다 하나»이고, 몇이냐는 그때
  // Directory에 몇이 등재돼 있느냐일 뿐이다.
  assert.equal(rows.length, before.length, '등재된 에이전트 수와 같아야 한다')

  // 한 방에 에이전트가 둘이면 `labelOf`가 이름을 못 낸다 — 메뉴에서 사라진다
  const refs = rows.map((row) => row.agent_ref)
  assert.equal(new Set(refs).size, refs.length, '에이전트가 겹치는 방이 있다')
})

test('자기 등록 — 처음이면 참여자와 기본 채널이 함께 선다', async () => {
  const agents = (await app.inject({ method: 'GET', url: '/agents' })).json() as unknown[]
  // **`makeActor`를 쓰지 않는다.** 그쪽은 참여자를 먼저 만들어 이어 두는데,
  // 여기서 재려는 것은 **이어진 적 없는 신원**이 스스로 서는가다.
  const token = mintToken('self-signup-1')

  const created = await app.inject({
    method: 'POST',
    url: '/participants/self',
    headers: { authorization: `Bearer ${token}` },
    payload: { displayName: '스스로' },
  })
  assert.equal(created.statusCode, 201)
  const participant = created.json() as { id: string; displayName: string }
  assert.equal(participant.displayName, '스스로')

  // 솔로 파티(`G-7`)와 기본 채널이 **함께** 선다 — 여기서 따로 만들지 않는다.
  const { rowCount: solo } = await pool.query(
    "select 1 from party_role where filled_by = $1 and role_key = 'solo'",
    [participant.id],
  )
  assert.equal(solo, 1, '솔로 파티가 서지 않았다')

  const { rows } = await pool.query<{ n: string }>(
    `select count(*) as n from channel c
       join channel_member m on m.channel_id = c.id and m.member_ref = $1
      where c.kind = 'C3'`,
    [participant.id],
  )
  assert.equal(Number(rows[0]?.n), agents.length, '기본 채널 수가 에이전트 수와 다르다')
})

test('자기 등록 — 두 번 불러도 참여자가 늘지 않는다', async () => {
  const token = mintToken('self-signup-2')
  const call = (): Promise<{ statusCode: number; json: () => unknown }> =>
    app.inject({
      method: 'POST',
      url: '/participants/self',
      headers: { authorization: `Bearer ${token}` },
      payload: { displayName: '두번' },
    }) as unknown as Promise<{ statusCode: number; json: () => unknown }>

  const first = await call()
  const second = await call()

  assert.equal(first.statusCode, 201)
  // **이미 있으면 만들지 않고 돌려준다** — 로그인할 때마다 불러도 안전해야 한다.
  assert.equal(second.statusCode, 200)
  assert.equal((first.json() as { id: string }).id, (second.json() as { id: string }).id)
})

test('자기 등록 — 토큰이 없으면 서지 않는다', async () => {
  const response = await app.inject({ method: 'POST', url: '/participants/self', payload: {} })
  assert.equal(response.statusCode, 401)
})

test('기본 채널 — 에이전트에게는 서지 않는다', async () => {
  const created = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: {
        kind: 'agent',
        displayName: '기본채널없음',
        ansName: 'nodefault.chofam.ans',
        trustTier: 'community',
      },
    })
  ).json() as { id: string }

  const { rowCount } = await pool.query(
    `select 1 from channel c
       join channel_member m on m.channel_id = c.id and m.member_ref = $1
      where c.kind = 'C3'`,
    [created.id],
  )
  assert.equal(rowCount, 0, '에이전트끼리 방을 열지 않는다')
})

test('G-7 — 파티 없는 참여자를 만들 경로가 남아 있지 않다', async () => {
  const { rows } = await pool.query<{ id: string }>(
    `select p.id from participant p
      where p.kind = 'person'
        and not exists (select 1 from party_role r where r.filled_by = p.id::text)`,
  )
  assert.deepEqual(rows, [], '파티 없는 사람 참여자가 있다')
})
