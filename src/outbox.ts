import { config } from './config.js'
import type { PoolClient } from 'pg'
import { pool } from './db.js'
import { uuidv7 } from './uuidv7.js'

/**
 * F5a — 계약 `society.event/1.0` (확정 결정서 §3).
 *
 * 계약은 5종을 전부 정의한다. M1이 실제로 발신하는 것은 2종이며 나머지 셋은
 * 발생원(S-7b·S-9·S-10)이 도착할 때 배선한다 — terra는 그때까지 0행을
 * 정상으로 받는다.
 */
export const EVENT_TYPES = [
  'society.party.transition',
  'society.party.membership',
  'society.recruitment',
  'society.evaluation.completed',
  'society.agent.consult',
] as const

export type SocietyEventType = (typeof EVENT_TYPES)[number]

export const M1_EMITTED: SocietyEventType[] = [
  'society.party.transition',
  'society.party.membership',
]

/**
 * 유형별 `subject` 판정 — **terra `EVENT_SPECS`의 복제본이다. 정본은 terra에 있다.**
 *
 * 복제인 줄 알면서 두는 이유: **어긋나도 society 쪽에서는 성공으로 보이기
 * 때문이다.** 거부는 저장 전에 일어나 terra 실패 큐에만 쌓이고 `emitted_at`은
 * 찍힌다 — 아무도 보지 않으면 그 유형의 지표가 조용히 빈다. `X-1`이 정확히
 * 그렇게 났다: `agent.consult`가 C1에서 `subject`를 싣는 바람에 **파티 채널의
 * 자문이 전부 버려지고 있었다.**
 *
 * **이 표가 잡는 것은 society의 이탈이지 terra의 개정이 아니다.** terra가 규칙을
 * 바꾸면 여기도 함께 고쳐야 하고, 그 신호는 이 표가 주지 못한다 — 그래서 값마다
 * 근거를 적어 둔다.
 */
export const SUBJECT_RULE: Record<SocietyEventType, 'party' | 'forbidden'> = {
  // 셋 다 파티 단위 사건이다 (IR-2 §5.2.2 대조에서 일치 확인)
  'society.party.transition': 'party',
  'society.party.membership': 'party',
  'society.recruitment': 'party',
  'society.evaluation.completed': 'party',
  // **파티에 속하지 않는 채널에서도 발생하므로 금지다** — terra 규격의 근거 그대로.
  // C2~C4 자문에는 실을 파티가 없고, 있을 때만 싣는 것은 규격이 허용하지 않는다
  'society.agent.consult': 'forbidden',
}

/**
 * CloudEvents 1.0 구조화 모드.
 *
 * **`subject`는 있거나 없다. `null`이 아니다.** CloudEvents는 선택 속성이
 * *실려 있으면* `null`이 아니어야 한다고 못박고, terra의 검증도 **키의 존재**로
 * 판정한다(`env['subject'] !== undefined`). `"subject": null`을 보내면
 * `forbidden` 유형이 전부 `SUBJECT_RULE`로 거부된다.
 */
export type Envelope = {
  specversion: '1.0'
  id: string
  source: 'society'
  type: SocietyEventType
  time: string
  subject?: string
  datacontenttype: 'application/json'
  dataschema: 'society.event/1.0'
  data: Record<string, unknown>
}

/**
 * 호출자의 트랜잭션에 실린다 — 전이 기록과 같은 커밋에 들어가야 하기 때문이다.
 * 커밋이 실패하면 이벤트도 남지 않는다. 이벤트는 재생성되지 않으므로
 * 이 원자성이 F5a의 핵심이다.
 */
export const enqueue = async (
  client: PoolClient,
  type: SocietyEventType,
  subject: string | null,
  data: Record<string, unknown>,
): Promise<string> => {
  // 시험이 아니라 **여기서** 막는다 (`R8`). 시험은 부르는 자리를 하나 놓치면
  // 조용하지만, 이 자리를 지나지 않고 나가는 이벤트는 없다.
  // 터뜨리는 편이 낫다 — 조용히 나가면 terra가 버리고 우리는 성공으로 읽는다
  const rule = SUBJECT_RULE[type]
  if (rule === 'forbidden' && subject !== null) {
    throw new Error(`${type}은 subject를 싣지 않는다 — terra 규격이 forbidden이다`)
  }
  if (rule === 'party' && subject === null) {
    throw new Error(`${type}은 파티 subject를 싣는다 — 비우면 terra가 거부한다`)
  }

  const id = uuidv7()
  await client.query(
    'insert into outbox (id, type, subject, data) values ($1, $2, $3, $4)',
    [id, type, subject, JSON.stringify(data)],
  )
  return id
}

type OutboxRow = {
  id: string
  type: SocietyEventType
  subject: string | null
  time: Date
  data: Record<string, unknown>
}

export const buildEnvelope = (row: OutboxRow): Envelope => ({
  specversion: '1.0',
  id: row.id,
  source: 'society',
  type: row.type,
  time: row.time.toISOString(),
  // **비었으면 키를 넣지 않는다.** `JSON.stringify`는 `null`을 그대로 싣고
  // `undefined`만 지운다 — `subject: row.subject`는 `agent.consult`(`forbidden`)를
  // 언제나 거부당하게 만들었다. 열에 값이 있을 때만 싣는다
  ...(row.subject === null ? {} : { subject: row.subject }),
  datacontenttype: 'application/json',
  dataschema: 'society.event/1.0',
  data: row.data,
})

export type DrainResult = { sent: number; rejected: number; deferred: number }

/**
 * Outbox 워커의 1회분. terra에 A2A `message/send`로 보낸다.
 * 전송 바인딩은 JSON-RPC 2.0이다 — 단일 호스트·저볼륨이므로 기본값이다.
 *
 * 거부(JSON-RPC error)는 영구 실패다. 재시도하지 않고 rejected로 옮긴다.
 * 일시 오류(네트워크·5xx)는 pending으로 남겨 다음 주기에 다시 시도한다.
 *
 * 재전송은 **같은 `id`로 같은 Outbox 행을 다시 보내는 것**이다(2차 답변 Q2-1).
 * terra의 거부는 저장 전에 일어나므로 거부된 `id`는 terra에 들어간 적이 없고,
 * `id`를 바꾸면 오히려 `time`과 `id`의 순서 일치 전제가 깨진다. 거부는 대부분
 * 발신 측 버그이므로 고친 뒤 그 행을 재생(replay)하는 것이 정상 경로다.
 *
 * M1에서는 재생을 자동화하지 않는다 — rejected에 쌓아 두고 사람이 확인한다.
 */
export const drainOutbox = async (endpoint: string, limit = 50): Promise<DrainResult> => {
  const { rows } = await pool.query<OutboxRow>(
    "select id, type, subject, time, data from outbox where status = 'pending' order by id limit $1",
    [limit],
  )

  const result: DrainResult = { sent: 0, rejected: 0, deferred: 0 }

  for (const row of rows) {
    const envelope = buildEnvelope(row)
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // T-2 ③ 발신자 인증 — 공유 비밀 Bearer. 없으면 terra가 전부 거부한다
          ...(config.terraToken ? { authorization: `Bearer ${config.terraToken}` } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: row.id,
          method: 'message/send',
          params: {
            message: {
              role: 'agent',
              // 같은 이벤트를 다시 보내도 같은 값이다 — terra Ingest의 중복 제거 키
              messageId: row.id,
              parts: [{ kind: 'data', data: envelope }],
            },
          },
        }),
      })

      if (!response.ok) {
        await defer(row.id, `HTTP ${response.status}`)
        result.deferred += 1
        continue
      }

      const body = (await response.json()) as { error?: { message?: string } }
      if (body.error) {
        await pool.query(
          "update outbox set status = 'rejected', last_error = $2, attempts = attempts + 1 where id = $1",
          [row.id, body.error.message ?? '거부'],
        )
        result.rejected += 1
        continue
      }

      await pool.query(
        "update outbox set status = 'sent', sent_at = now(), attempts = attempts + 1 where id = $1",
        [row.id],
      )
      result.sent += 1
    } catch (error) {
      await defer(row.id, error instanceof Error ? error.message : String(error))
      result.deferred += 1
    }
  }

  return result
}

/**
 * 거부된 행을 다시 보낼 수 있게 되돌린다. **`id`를 바꾸지 않는다.**
 *
 * 거부는 대부분 발신 측 버그(`FIELD_NOT_ALLOWED`·`PID_FORMAT`)이므로 원인을
 * 고친 뒤 같은 행을 재생하는 것이 정상 경로다. terra의 거부는 저장 전에
 * 일어나 거부된 `id`가 terra에 들어간 적이 없으므로 중복이 생기지 않는다.
 *
 * **M1에서는 자동으로 부르지 않는다** — 사람이 원인을 확인한 뒤 실행한다.
 */
export const replayRejected = async (id: string): Promise<boolean> => {
  const { rowCount } = await pool.query(
    "update outbox set status = 'pending', last_error = null where id = $1 and status = 'rejected'",
    [id],
  )
  return rowCount === 1
}

const defer = async (id: string, reason: string): Promise<void> => {
  await pool.query('update outbox set attempts = attempts + 1, last_error = $2 where id = $1', [
    id,
    reason,
  ])
}

/** 별도 프로세스를 두지 않는다 — 같은 프로세스 내 스케줄러다 (업무지시서 S-1) */
export const startOutboxWorker = (endpoint: string, intervalMs: number): (() => void) => {
  let running = false

  const timer = setInterval(() => {
    if (running) return
    running = true
    drainOutbox(endpoint)
      .catch(() => undefined)
      .finally(() => {
        running = false
      })
  }, intervalMs)

  return () => clearInterval(timer)
}
