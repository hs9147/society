import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { ping, pool } from '../src/db.js'
import { buildServer } from '../src/server.js'

after(async () => {
  await pool.end()
})

test('PostgreSQL 1개에 연결된다', async () => {
  assert.equal(await ping(), true)
})

test('/health가 DB 연결 상태를 함께 보고한다', async () => {
  const app = buildServer()
  const response = await app.inject({ method: 'GET', url: '/health' })

  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { status: 'ok', db: true })

  await app.close()
})
