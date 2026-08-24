import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { buildServer } from '../src/server.js'
import { type Actor, ensurePepper, makeActor, mintToken, operatorAuth, startIssuer, stopIssuer } from './support.js'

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

const channelWithAlice = async (): Promise<string> => {
  const channelId = (
    await app.inject({ method: 'POST', url: '/channels', payload: {} })
  ).json().id as string
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/members`,
    headers: alice.auth,
  })
  return channelId
}

const post = async (
  channelId: string,
  headers: Record<string, string>,
): Promise<number> =>
  (
    await app.inject({
      method: 'POST',
      url: `/channels/${channelId}/messages`,
      headers,
      payload: { body: '안녕' },
    })
  ).statusCode

test('무토큰 요청은 거부된다', async () => {
  const channelId = await channelWithAlice()
  assert.equal(await post(channelId, {}), 401)
})

test('서명이 맞지 않는 토큰은 거부된다', async () => {
  const channelId = await channelWithAlice()
  const [header, payload] = alice.token.split('.')
  const forged = `${header}.${payload}.${Buffer.from('위조').toString('base64url')}`
  assert.equal(await post(channelId, { authorization: `Bearer ${forged}` }), 401)
})

test('만료된 토큰은 거부된다', async () => {
  const channelId = await channelWithAlice()
  const expired = mintToken('anyone', { expiresInSeconds: -60 })
  assert.equal(await post(channelId, { authorization: `Bearer ${expired}` }), 401)
})

test('발급자·대상이 다르면 거부된다', async () => {
  const channelId = await channelWithAlice()

  const otherIssuer = mintToken('anyone', { issuer: 'https://elsewhere.example' })
  assert.equal(await post(channelId, { authorization: `Bearer ${otherIssuer}` }), 401)

  const otherAudience = mintToken('anyone', { audience: 'somebody-else' })
  assert.equal(await post(channelId, { authorization: `Bearer ${otherAudience}` }), 401)
})

test('서명은 맞지만 Directory에 연결되지 않은 신원은 거부된다', async () => {
  const channelId = await channelWithAlice()
  const unlinked = mintToken('nobody-in-directory')
  assert.equal(await post(channelId, { authorization: `Bearer ${unlinked}` }), 403)
})

test('타인 명의로 쓸 수 없다 — 작성자는 토큰에서만 나온다', async () => {
  const bob = await makeActor(app, 'bob')
  const channelId = await channelWithAlice()

  // 본문에 남의 참여자 id를 넣어도 무시된다
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/messages`,
    headers: alice.auth,
    payload: { body: '내가 쓴 것처럼 보이게', authorRef: bob.participantId },
  })

  const messages = (
    await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  ).json() as { authorKind: string; authorRef: string | null }[]
  const written = messages.filter((message) => message.authorKind === 'user')

  assert.equal(written.length, 1)
  assert.equal(written[0]?.authorRef, alice.participantId)
  assert.notEqual(written[0]?.authorRef, bob.participantId)
})

test('체결 확인의 주체가 검증된 신원으로 남는다 (D-9)', async () => {
  const party = (
    await app.inject({ method: 'POST', url: '/parties', payload: { roles: [{ key: 'design', label: '도안' }] } })
  ).json() as { partyId: string }

  await app.inject({
    method: 'POST',
    url: `/parties/${party.partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Recruiting' },
  })
  await app.inject({
    method: 'PUT',
    url: `/parties/${party.partyId}/roles/design`,
    headers: alice.auth,
    payload: { filledBy: alice.participantId },
  })
  await app.inject({
    method: 'POST',
    url: `/parties/${party.partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Contracting' },
  })

  const unauthenticated = await app.inject({
    method: 'POST',
    url: `/parties/${party.partyId}/confirmations`,
  })
  assert.equal(unauthenticated.statusCode, 401)

  const confirmed = await app.inject({
    method: 'POST',
    url: `/parties/${party.partyId}/confirmations`,
    headers: alice.auth,
  })
  assert.equal(confirmed.statusCode, 204)

  const { rows } = await pool.query<{ participant_ref: string }>(
    'select participant_ref from party_confirmation where party_id = $1',
    [party.partyId],
  )
  assert.equal(rows[0]?.participant_ref, alice.participantId)
})

test('Directory 명부에 넣는 것은 운영자만 할 수 있다 (4차 답변 A-1)', async () => {
  const outsider = mintToken('not-an-operator')

  for (const url of ['/participants', '/identities']) {
    assert.equal(
      (await app.inject({ method: 'POST', url, payload: {} })).statusCode,
      401,
      `${url}가 무토큰을 통과시켰다`,
    )
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url,
          headers: { authorization: `Bearer ${outsider}` },
          payload: {},
        })
      ).statusCode,
      403,
      `${url}가 비운영자를 통과시켰다`,
    )
  }

  // 셀프 온보딩 경로가 없다 — 사용자는 자기 참여자를 만들지 못한다
  const selfSignup = await app.inject({
    method: 'POST',
    url: '/participants',
    headers: alice.auth,
    payload: { kind: 'person', displayName: '내가 만든 나' },
  })
  assert.equal(selfSignup.statusCode, 403)
})

test('운영자는 Directory에 없어도 된다 — 최초 참여자를 만드는 경로다', async () => {
  const created = await app.inject({
    method: 'POST',
    url: '/participants',
    headers: operatorAuth(),
    payload: { kind: 'person', displayName: '부트스트랩' },
  })
  assert.equal(created.statusCode, 201)

  // 운영자 subject 자체는 어느 참여자에도 연결돼 있지 않다
  const { rowCount } = await pool.query(
    'select 1 from identity where subject = $1',
    ['operator'],
  )
  assert.equal(rowCount, 0)
})

test('Directory에 없는 참여자는 채널에 들어오지 못한다 — DB에서도 막힌다', async () => {
  const channelId = await channelWithAlice()

  await assert.rejects(
    pool.query(
      "insert into channel_member (channel_id, member_kind, member_ref) values ($1, 'person', $2)",
      [channelId, '00000000-0000-0000-0000-000000000000'],
    ),
    /Directory에 없는 참여자다/,
  )
})
