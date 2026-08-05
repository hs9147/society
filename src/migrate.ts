import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { pool } from './db.js'

const directory = path.join(import.meta.dirname, '..', 'migrations')

/** 동시에 부팅한 인스턴스가 같은 마이그레이션을 겹쳐 적용하지 않도록 직렬화한다 */
const LOCK_KEY = 8_150_631

export const migrate = async (): Promise<string[]> => {
  const client = await pool.connect()
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK_KEY])
    await client.query(
      `create table if not exists schema_migration (
         name text primary key,
         applied_at timestamptz not null default now()
       )`,
    )

    const files = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort()
    const { rows } = await client.query<{ name: string }>('select name from schema_migration')
    const applied = new Set(rows.map((row) => row.name))
    const ran: string[] = []

    for (const file of files) {
      if (applied.has(file)) continue

      const sql = await readFile(path.join(directory, file), 'utf8')
      try {
        await client.query('begin')
        await client.query(sql)
        await client.query('insert into schema_migration (name) values ($1)', [file])
        await client.query('commit')
        ran.push(file)
      } catch (error) {
        await client.query('rollback')
        throw error
      }
    }

    return ran
  } finally {
    await client.query('select pg_advisory_unlock($1)', [LOCK_KEY])
    client.release()
  }
}
