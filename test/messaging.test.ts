import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { buildServer } from '../src/server.js'
import { type Actor, ensurePepper, makeActor, startIssuer, stopIssuer } from './support.js'

const app = buildServer()
let alice: Actor
let bob: Actor

before(async () => {
  await ensurePepper()
  await startIssuer()
  await migrate()
  alice = await makeActor(app, 'alice')
  bob = await makeActor(app, 'bob')
})

after(async () => {
  await stopIssuer()
  await app.close()
  await pool.end()
})

const openChannel = async (): Promise<string> => {
  const response = await app.inject({ method: 'POST', url: '/channels', payload: {} })
  assert.equal(response.statusCode, 201)
  return response.json().id as string
}

const join = async (channelId: string, actor: Actor): Promise<void> => {
  const response = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/members`,
    headers: actor.auth,
  })
  assert.equal(response.statusCode, 204)
}

test('채널 1개에서 메시지를 송수신한다', async () => {
  const channelId = await openChannel()
  await join(channelId, alice)
  await join(channelId, bob)

  const posted = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/messages`,
    headers: alice.auth,
    payload: { body: '벽화 파티 시작합니다' },
  })
  assert.equal(posted.statusCode, 201)

  const read = await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  assert.equal(read.statusCode, 200)

  const messages = read.json() as { authorKind: string; authorRef: string | null; body: string }[]
  const fromUsers = messages.filter((message) => message.authorKind === 'user')
  assert.equal(fromUsers.length, 1)
  assert.equal(fromUsers[0]?.authorRef, alice.participantId)
  assert.equal(fromUsers[0]?.body, '벽화 파티 시작합니다')
})

test('참여·탈퇴가 시스템 메시지로 구분 표기된다', async () => {
  const channelId = await openChannel()
  await join(channelId, alice)

  const left = await app.inject({
    method: 'DELETE',
    url: `/channels/${channelId}/members`,
    headers: alice.auth,
  })
  assert.equal(left.statusCode, 204)

  const messages = (
    await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  ).json() as { authorKind: string; systemEvent: string | null; body: string }[]

  assert.equal(messages.length, 2)
  for (const message of messages) {
    assert.equal(message.authorKind, 'system')
    assert.equal(message.systemEvent, 'membership')
  }
  assert.match(messages[0]?.body ?? '', /참여/)
  assert.match(messages[1]?.body ?? '', /탈퇴/)
})

test('파일은 참조·해시만 저장한다 — 원본 바이트를 담는 컬럼이 없다', async () => {
  const { rows } = await pool.query<{ table_name: string; column_name: string }>(
    `select table_name, column_name
       from information_schema.columns
      where table_schema = 'public' and data_type in ('bytea', 'blob')`,
  )
  assert.deepEqual(rows, [], '원본 바이트를 담을 수 있는 컬럼이 존재한다')
})

test('파일 첨부는 ref·hash만 받고 그대로 되돌려준다', async () => {
  const channelId = await openChannel()
  await join(channelId, alice)

  const file = { ref: 'a_guild://works/42', hash: 'sha256:9f2b...' }
  const posted = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/messages`,
    headers: alice.auth,
    payload: { body: '도안 초안', file },
  })
  assert.equal(posted.statusCode, 201)

  const messages = (
    await app.inject({ method: 'GET', url: `/channels/${channelId}/messages` })
  ).json() as { authorKind: string; file: { ref: string; hash: string } | null }[]

  const withFile = messages.find((message) => message.authorKind === 'user')
  assert.deepEqual(withFile?.file, file)
})

test('ref 없이 hash만 주면 거부한다', async () => {
  const channelId = await openChannel()
  await join(channelId, alice)

  const response = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/messages`,
    headers: alice.auth,
    payload: { body: '도안', file: { hash: 'sha256:9f2b...' } },
  })
  assert.equal(response.statusCode, 400)
})

test('채널 구성원이 아니면 게시할 수 없다', async () => {
  const channelId = await openChannel()

  const response = await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/messages`,
    headers: alice.auth,
    payload: { body: '안녕' },
  })
  assert.equal(response.statusCode, 403)
})

test('message는 append-only다 — 수정·삭제가 거부된다', async () => {
  const channelId = await openChannel()
  await join(channelId, alice)
  await app.inject({
    method: 'POST',
    url: `/channels/${channelId}/messages`,
    headers: alice.auth,
    payload: { body: '원문' },
  })

  await assert.rejects(
    pool.query('update message set body = $1 where channel_id = $2', ['위조', channelId]),
    /append-only/,
  )
  await assert.rejects(
    pool.query('delete from message where channel_id = $1', [channelId]),
    /append-only/,
  )
})

test('내 채널 목록은 토큰이 가리키는 사람의 것이다 — 나간 방은 빠진다 (IR-10 추가 ①)', async () => {
  const mine = (
    await app.inject({ method: 'POST', url: '/channels' })
  ).json() as { id: string }
  const left = (
    await app.inject({ method: 'POST', url: '/channels' })
  ).json() as { id: string }
  const others = (
    await app.inject({ method: 'POST', url: '/channels' })
  ).json() as { id: string }

  for (const channel of [mine, left]) {
    await app.inject({
      method: 'POST',
      url: `/channels/${channel.id}/members`,
      headers: alice.auth,
    })
  }
  await app.inject({ method: 'POST', url: `/channels/${others.id}/members`, headers: bob.auth })

  // 나간 방은 메뉴에 남지 않는다 — 떠난 방이 계속 보이면 안 된다
  await app.inject({ method: 'DELETE', url: `/channels/${left.id}/members`, headers: alice.auth })

  const listed = (
    await app.inject({ method: 'GET', url: '/channels', headers: alice.auth })
  ).json() as { channelId: string; kind: string; partyId: string | null }[]

  const ids = listed.map((row) => row.channelId)
  assert.ok(ids.includes(mine.id))
  assert.ok(!ids.includes(left.id), '나간 방이 목록에 남았다')
  assert.ok(!ids.includes(others.id), '남의 방이 목록에 나왔다')

  // 토큰이 없으면 목록도 없다 — participantId를 받는 형태가 아니다
  const anonymous = await app.inject({ method: 'GET', url: '/channels' })
  assert.equal(anonymous.statusCode, 401)
})

test('파티 채널은 파티를, 자문 채널은 에이전트를 함께 낸다 (IR-10 추가 ①)', async () => {
  const created = (
    await app.inject({
      method: 'POST',
      url: '/parties',
      payload: { roles: [{ key: 'design', label: '도안' }] },
    })
  ).json() as { partyId: string; channelId: string }

  await app.inject({
    method: 'POST',
    url: `/parties/${created.partyId}/transitions`,
    headers: alice.auth,
    payload: { to: 'Recruiting' },
  })
  await app.inject({
    method: 'PUT',
    url: `/parties/${created.partyId}/roles/design`,
    headers: alice.auth,
    payload: { filledBy: alice.participantId },
  })

  const listed = (
    await app.inject({ method: 'GET', url: '/channels', headers: alice.auth })
  ).json() as {
    channelId: string
    kind: string
    partyId: string | null
    agents: { displayName: string }[]
  }[]

  const partyChannel = listed.find((row) => row.channelId === created.channelId)
  assert.ok(partyChannel, '파티 채널이 목록에 없다')
  assert.equal(partyChannel.kind, 'C1')
  assert.equal(partyChannel.partyId, created.partyId, '파티 채널이 파티를 안 가리킨다')
  // 이 방에는 에이전트가 없다 — 없으면 빈 배열이지 null이 아니다
  assert.deepEqual(partyChannel.agents, [])
})
