import pg, { type PoolClient, type QueryResult, type QueryResultRow } from 'pg'
import { config } from './config.js'

/**
 * 연결 풀도 **처음 쓸 때** 만든다. 모듈 로드 시점에 만들면 `db`를 import하는
 * 것만으로 `DATABASE_URL`이 필요해져, DB를 쓰지 않는 코드까지 함께 묶인다.
 */
let instance: pg.Pool | undefined

const lazy = (): pg.Pool => (instance ??= new pg.Pool({ connectionString: config.databaseUrl }))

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
