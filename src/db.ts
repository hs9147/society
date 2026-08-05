import pg, { type PoolClient } from 'pg'
import { config } from './config.js'

export const pool = new pg.Pool({ connectionString: config.databaseUrl })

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
