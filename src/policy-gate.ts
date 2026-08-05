import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool } from './db.js'
import type { PartyState } from './party.js'

/**
 * S-8 Policy Gate — 전이 판정.
 *
 * **판정 규칙은 society가 소유하는 결정적 규칙이다.** ethos에 위임하지 않는다 —
 * ethos의 엔드포인트에는 판정을 반환하는 것이 자체가 없고, 제품 원칙이
 * "답을 대신 내리지 않는다"이기 때문이다(D-5, 아키텍처 검토 2).
 *
 * ethos는 규칙이 요구할 때 기준·가정을 명료화하는 질문을 자문으로 제공할 뿐이며
 * 그 경로는 **C3(Agent Gateway)**이지 이 Gate가 아니다. 따라서 이 파일에는
 * 어떤 외부 호출도 없다 — 그 사실 자체가 S-8의 완료 기준이다.
 */
export const RULE_VERSION = 'v1'

export type Finding = { rule: string; passed: boolean; detail: string }
export type Decision = { allowed: boolean; ruleVersion: string; findings: Finding[] }

type Facts = { roleCount: number; hasChannel: boolean }

type Rule = { name: string; evaluate: (facts: Facts) => Finding }

/** 전이별 규칙. 없는 전이는 규칙이 비어 있고 통과한다 */
const RULES: Partial<Record<`${PartyState}->${PartyState}`, Rule[]>> = {
  'Draft->Recruiting': [
    {
      name: 'roles.defined',
      evaluate: (facts) => ({
        rule: 'roles.defined',
        passed: facts.roleCount > 0,
        detail: `역할 ${facts.roleCount}개`,
      }),
    },
    {
      name: 'channel.open',
      evaluate: (facts) => ({
        rule: 'channel.open',
        passed: facts.hasChannel,
        detail: facts.hasChannel ? '파티 채널 있음' : '파티 채널 없음',
      }),
    },
  ],
}

const collectFacts = async (client: PoolClient, partyId: string): Promise<Facts> => {
  const { rows } = await client.query<{ role_count: string; channel_count: string }>(
    `select
       (select count(*) from party_role where party_id = $1) as role_count,
       (select count(*) from channel where party_id = $1) as channel_count`,
    [partyId],
  )
  return {
    roleCount: Number(rows[0]?.role_count ?? 0),
    hasChannel: Number(rows[0]?.channel_count ?? 0) > 0,
  }
}

/**
 * 판정하고 기록을 남긴다. 허용·거부 양쪽 다 남긴다 — 거부의 근거가
 * 남지 않으면 판정이 있었다는 사실을 확인할 수 없다.
 */
export const evaluateTransition = async (
  client: PoolClient,
  partyId: string,
  from: PartyState,
  to: PartyState,
): Promise<Decision> => {
  const rules = RULES[`${from}->${to}`] ?? []
  // 규칙이 없는 전이는 판정 대상이 아니다 — 빈 기록을 남기면 판정한 적 없는
  // 전이가 판정된 것처럼 보인다
  if (rules.length === 0) return { allowed: true, ruleVersion: RULE_VERSION, findings: [] }

  const facts = await collectFacts(client, partyId)
  const findings = rules.map((rule) => rule.evaluate(facts))
  const allowed = findings.every((finding) => finding.passed)

  await client.query(
    `insert into gate_decision (id, party_id, from_state, to_state, rule_version, allowed, findings)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), partyId, from, to, RULE_VERSION, allowed, JSON.stringify(findings)],
  )

  return { allowed, ruleVersion: RULE_VERSION, findings }
}

export type DecisionRecord = Decision & {
  from: PartyState
  to: PartyState
  decidedAt: Date
}

export const listDecisions = async (partyId: string): Promise<DecisionRecord[]> => {
  const { rows } = await pool.query<{
    from_state: PartyState
    to_state: PartyState
    rule_version: string
    allowed: boolean
    findings: Finding[]
    decided_at: Date
  }>(
    `select from_state, to_state, rule_version, allowed, findings, decided_at
       from gate_decision where party_id = $1 order by decided_at, id`,
    [partyId],
  )

  return rows.map((row) => ({
    from: row.from_state,
    to: row.to_state,
    ruleVersion: row.rule_version,
    allowed: row.allowed,
    findings: row.findings,
    decidedAt: row.decided_at,
  }))
}
