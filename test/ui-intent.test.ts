import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { pool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { buildServer } from '../src/server.js'
import type { UiIntentProposal } from '../src/ui-intent.js'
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

const createParty = async (): Promise<string> => {
  const response = await app.inject({
    method: 'POST',
    url: '/parties',
    payload: { roles: [{ key: 'design', label: '도안' }] },
  })
  return (response.json() as { partyId: string }).partyId
}

const intents = async (partyId: string): Promise<UiIntentProposal[]> => {
  const response = await app.inject({ method: 'GET', url: `/parties/${partyId}/ui-intents` })
  assert.equal(response.statusCode, 200)
  return response.json() as UiIntentProposal[]
}

const move = async (partyId: string, to: string): Promise<void> => {
  const response = await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/transitions`,
    headers: alice.auth,
    payload: { to },
  })
  assert.equal(response.statusCode, 200)
}

test('현재 상태에서 가능한 전이만 UI Intent로 노출된다', async () => {
  const partyId = await createParty()
  const proposals = await intents(partyId)

  assert.deepEqual(
    proposals.map((proposal) => proposal.action.body['to']).sort(),
    ['Cancelled', 'Recruiting'],
  )
  for (const proposal of proposals) {
    assert.equal(proposal.factual, true)
    assert.equal(proposal.action.href, `/parties/${partyId}/transitions`)
  }
})

test('전이 명령만으로 S-3의 전 과정을 구동할 수 있다', async () => {
  const partyId = await createParty()

  // UI Intent가 제안한 것만 따라가 Completed에 도달한다
  const follow = async (to: string, evidence?: { ref: string; hash: string }): Promise<void> => {
    const proposal = (await intents(partyId)).find((item) => item.action.body['to'] === to)
    assert.ok(proposal, `${to} 전이가 제안되지 않았다`)

    const payload: Record<string, unknown> = { ...proposal.action.body }
    if (proposal.requires.includes('evidence')) {
      assert.ok(evidence, `${to}는 증적을 요구한다`)
      payload['evidence'] = evidence
    }

    const response = await app.inject({
      method: proposal.action.method,
      url: proposal.action.href,
      headers: alice.auth,
      payload,
    })
    assert.equal(response.statusCode, 200)
  }

  await follow('Recruiting')
  await app.inject({
    method: 'PUT',
    url: `/parties/${partyId}/roles/design`,
    headers: alice.auth,
    payload: { filledBy: alice.participantId },
  })
  await follow('Contracting')
  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/confirmations`,
    headers: alice.auth,
  })
  await follow('Executing')
  await follow('Delivered')
  await follow('Executing') // 검수 반려
  await follow('Delivered')
  await follow('Evaluating')
  await follow('Settling')
  await follow('Completed', { ref: 'bank://statement', hash: 'sha256:cc33' })

  const party = (await app.inject({ method: 'GET', url: `/parties/${partyId}` })).json() as {
    state: string
  }
  assert.equal(party.state, 'Completed')
})

test('고위험 전이는 검증된 표현만 허용한다', async () => {
  const partyId = await createParty()
  await move(partyId, 'Recruiting')
  await app.inject({
    method: 'PUT',
    url: `/parties/${partyId}/roles/design`,
    headers: alice.auth,
    payload: { filledBy: alice.participantId },
  })
  await move(partyId, 'Contracting')

  const contracting = (await intents(partyId))[0]
  assert.equal(contracting?.semanticRole, 'contract.confirm')
  assert.equal(contracting?.adaptationCeiling, 'verified')

  await app.inject({
    method: 'POST',
    url: `/parties/${partyId}/confirmations`,
    headers: alice.auth,
  })
  for (const to of ['Executing', 'Delivered', 'Evaluating', 'Settling']) await move(partyId, to)

  const settling = (await intents(partyId))[0]
  assert.equal(settling?.semanticRole, 'payment.confirm')
  assert.equal(settling?.adaptationCeiling, 'verified')
  assert.deepEqual(settling?.requires, ['evidence'])
})

test('종단 상태에서는 제안이 없다', async () => {
  const partyId = await createParty()
  await move(partyId, 'Cancelled')
  assert.deepEqual(await intents(partyId), [])
})

test('개발용 최소 웹 뷰가 응답한다', async () => {
  const response = await app.inject({ method: 'GET', url: '/dev' })
  assert.equal(response.statusCode, 200)
  assert.match(response.headers['content-type'] as string, /text\/html/)
  assert.match(response.body, /폐기 전제/)
})
