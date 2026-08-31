import pg, { type PoolClient, type QueryResult, type QueryResultRow } from 'pg'
import { config } from './config.js'

/**
 * 연결 풀도 **처음 쓸 때** 만든다. 모듈 로드 시점에 만들면 `db`를 import하는
 * 것만으로 `DATABASE_URL`이 필요해져, DB를 쓰지 않는 코드까지 함께 묶인다.
 */
let instance: pg.Pool | undefined

/**
 * **유휴 연결이 서버 쪽에서 끊기면 그 오류는 풀이 낸다.**
 *
 * `pg`는 대여 중이 아닌 클라이언트의 오류를 **Pool의 `error` 이벤트**로 올린다.
 * 리스너가 없으면 Node가 그대로 던지고 **프로세스가 죽는다** — 잡을 `try`가
 * 어디에도 없다. 요청 하나가 실패하는 것이 아니라 서버가 사라진다.
 *
 * 실제로 그랬다: Postgres를 재시작하자 `57P01 terminating connection due to
 * administrator command`가 올라와 society가 통째로 내려갔다(2026-08-31 실측).
 * DB 재시작·장애 조치·`pg_terminate_backend` 전부 같은 자리다.
 *
 * **다시 던지지 않는다.** 풀은 끊긴 클라이언트를 스스로 버리고 다음 요청에
 * 새로 연결한다 — 여기서 할 일은 **그런 일이 있었다고 남기는 것**뿐이다.
 */
const watch = (pool: pg.Pool): pg.Pool => {
  pool.on('error', (error: Error & { code?: string }) => {
    console.error(`[db] 유휴 연결 오류 — 버리고 계속한다: ${error.code ?? '?'} ${error.message}`)
  })
  return pool
}

const lazy = (): pg.Pool =>
  (instance ??= watch(new pg.Pool({ connectionString: config.databaseUrl })))

export const pool = {
  query: <R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<R>> => lazy().query<R>(text, values),

  connect: (): Promise<PoolClient> => lazy().connect(),

  end: async (): Promise<void> => {
    if (!instance) return
    await instance.end()
    instance = undefined
  },
}

export const ping = async (): Promise<boolean> => {
  const { rows } = await pool.query<{ ok: number }>('select 1 as ok')
  return rows[0]?.ok === 1
}

export const transaction = async <T>(run: (client: PoolClient) => Promise<T>): Promise<T> => {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await run(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
}
