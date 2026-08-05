import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool } from './db.js'

export type ChannelKind = 'C1' | 'C2' | 'C3' | 'C4'
export type MemberKind = 'person' | 'agent'

/** 파일은 참조·해시만 다룬다. 원본 바이트는 받지도 저장하지도 않는다 (I-2) */
export type FileRef = { ref: string; hash: string }

export type Message = {
  seq: number
  id: string
  authorKind: 'user' | 'system' | 'agent'
  authorRef: string | null
  body: string
  systemEvent: 'membership' | 'transition' | null
  file: FileRef | null
  createdAt: Date
}

export class MessagingError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

const transaction = async <T>(run: (client: PoolClient) => Promise<T>): Promise<T> => {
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

const appendSystemMessage = async (
  client: PoolClient,
  channelId: string,
  event: 'membership' | 'transition',
  body: string,
): Promise<void> => {
  await client.query(
    `insert into message (id, channel_id, author_kind, body, system_event)
     values ($1, $2, 'system', $3, $4)`,
    [randomUUID(), channelId, body, event],
  )
}

export const openChannel = async (kind: ChannelKind, partyId?: string): Promise<string> => {
  const id = randomUUID()
  await pool.query('insert into channel (id, kind, party_id) values ($1, $2, $3)', [
    id,
    kind,
    partyId ?? null,
  ])
  return id
}

const requireChannel = async (client: PoolClient, channelId: string): Promise<void> => {
  const { rowCount } = await client.query('select 1 from channel where id = $1', [channelId])
  if (rowCount === 0) throw new MessagingError('채널이 없다', 404)
}

export const joinChannel = async (
  channelId: string,
  memberKind: MemberKind,
  memberRef: string,
): Promise<void> =>
  transaction(async (client) => {
    await requireChannel(client, channelId)
    await client.query(
      `insert into channel_member (channel_id, member_kind, member_ref)
       values ($1, $2, $3)
       on conflict (channel_id, member_ref)
       do update set left_at = null, joined_at = now()`,
      [channelId, memberKind, memberRef],
    )
    await appendSystemMessage(client, channelId, 'membership', `${memberRef} 참여`)
  })

export const leaveChannel = async (channelId: string, memberRef: string): Promise<void> =>
  transaction(async (client) => {
    const { rowCount } = await client.query(
      'update channel_member set left_at = now() where channel_id = $1 and member_ref = $2 and left_at is null',
      [channelId, memberRef],
    )
    if (rowCount === 0) throw new MessagingError('참여 중인 구성원이 아니다', 404)
    await appendSystemMessage(client, channelId, 'membership', `${memberRef} 탈퇴`)
  })

export const postMessage = async (
  channelId: string,
  authorRef: string,
  body: string,
  file?: FileRef,
): Promise<{ id: string; seq: number }> => {
  const { rowCount } = await pool.query(
    'select 1 from channel_member where channel_id = $1 and member_ref = $2 and left_at is null',
    [channelId, authorRef],
  )
  if (rowCount === 0) throw new MessagingError('채널 구성원이 아니다', 403)

  const id = randomUUID()
  const { rows } = await pool.query<{ seq: string }>(
    `insert into message (id, channel_id, author_kind, author_ref, body, file_ref, file_hash)
     values ($1, $2, 'user', $3, $4, $5, $6)
     returning seq`,
    [id, channelId, authorRef, body, file?.ref ?? null, file?.hash ?? null],
  )
  const seq = rows[0]?.seq
  if (seq === undefined) throw new MessagingError('메시지 적재에 실패했다', 500)
  return { id, seq: Number(seq) }
}

type MessageRow = {
  seq: string
  id: string
  author_kind: Message['authorKind']
  author_ref: string | null
  body: string
  system_event: Message['systemEvent']
  file_ref: string | null
  file_hash: string | null
  created_at: Date
}

export const listMessages = async (channelId: string, after = 0): Promise<Message[]> => {
  const { rows } = await pool.query<MessageRow>(
    `select seq, id, author_kind, author_ref, body, system_event, file_ref, file_hash, created_at
       from message
      where channel_id = $1 and seq > $2
      order by seq`,
    [channelId, after],
  )

  return rows.map((row) => ({
    seq: Number(row.seq),
    id: row.id,
    authorKind: row.author_kind,
    authorRef: row.author_ref,
    body: row.body,
    systemEvent: row.system_event,
    file: row.file_ref && row.file_hash ? { ref: row.file_ref, hash: row.file_hash } : null,
    createdAt: row.created_at,
  }))
}
