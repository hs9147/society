import pg from 'pg'
import { config } from './config.js'

export const pool = new pg.Pool({ connectionString: config.databaseUrl })

export const ping = async (): Promise<boolean> => {
  const { rows } = await pool.query<{ ok: number }>('select 1 as ok')
  return rows[0]?.ok === 1
}
