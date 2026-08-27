import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool, transaction } from './db.js'
import { DomainError } from './errors.js'
import { enqueue } from './outbox.js'
import { pid } from './pseudonym.js'

/**
 * `C0`은 **society 자신의 방**이다 — 여기서 파티가 생기고 사람이 찬다.
 * `C1`~`C4`보다 앞이라는 뜻으로 0이다(`030_society_channel.sql`).
 */
export type ChannelKind = 'C0' | 'C1' | 'C2' | 'C3' | 'C4'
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

/**
 * 시스템 메시지를 남기고 **넣은 줄을 그대로 돌려준다** — 전이는 이 id로 상호
 * 참조한다 (아키텍처 §5).
 *
 * **`seq`까지 돌려주는 이유** — Hub가 이 메시지를 화면에 밀어야 하는데, 종전에는
 * 자리를 몰라 **방 전체를 읽어 끝줄을 집었다.** 넣은 쪽이 이미 아는 것을
 * 버리고 다시 찾은 셈이다.
 */
export const appendSystemMessage = async (
  client: PoolClient,
  channelId: string,
  event: 'membership' | 'transition',
  body: string,
): Promise<Message> => {
  const id = randomUUID()
  const { rows } = await client.query<{ seq: string; created_at: Date }>(
    `insert into message (id, channel_id, author_kind, body, system_event)
     values ($1, $2, 'system', $3, $4)
     returning seq, created_at`,
    [id, channelId, body, event],
  )
  const row = rows[0]
  if (row === undefined) throw new Error('시스템 메시지를 넣지 못했다')
  return {
    seq: Number(row.seq),
    id,
    authorKind: 'system',
    authorRef: null,
    body,
    systemEvent: event,
    file: null,
    createdAt: row.created_at,
  }
}

export const openChannel = async (
  kind: ChannelKind,
  client?: PoolClient,
  partyId?: string,
): Promise<string> => {
  const id = randomUUID()
  const query = 'insert into channel (id, kind, party_id) values ($1, $2, $3)'
  const values = [id, kind, partyId ?? null]
  if (client) await client.query(query, values)
  else await pool.query(query, values)
  return id
}

const requireChannel = async (client: PoolClient, channelId: string): Promise<void> => {
  const { rowCount } = await client.query('select 1 from channel where id = $1', [channelId])
  if (rowCount === 0) throw new DomainError('채널이 없다', 404)
}

export const joinChannel = async (
  channelId: string,
  memberKind: MemberKind,
  memberRef: string,
  client?: PoolClient,
): Promise<void> => {
  const run = async (tx: PoolClient): Promise<void> => {
    await requireChannel(tx, channelId)
    await tx.query(
      `insert into channel_member (channel_id, member_kind, member_ref)
       values ($1, $2, $3)
       on conflict (channel_id, member_ref)
       do update set left_at = null, joined_at = now()`,
      [channelId, memberKind, memberRef],
    )
    await appendSystemMessage(tx, channelId, 'membership', `${memberRef} 참여`)
  }
  return client ? run(client) : transaction(run)
}

export const leaveChannel = async (channelId: string, memberRef: string): Promise<void> =>
  transaction(async (client) => {
    const { rowCount } = await client.query(
      'update channel_member set left_at = now() where channel_id = $1 and member_ref = $2 and left_at is null',
      [channelId, memberRef],
    )
    if (rowCount === 0) throw new DomainError('참여 중인 구성원이 아니다', 404)
    await appendSystemMessage(client, channelId, 'membership', `${memberRef} 탈퇴`)

    // 역할 보유자가 파티 채널을 떠나면 중도 이탈이다 — 중도이탈률의 근거가 된다
    const { rows } = await client.query<{ party_id: string; role_key: string }>(
      `select c.party_id, r.role_key
         from channel c
         join party_role r on r.party_id = c.party_id and r.filled_by = $2
        where c.id = $1 and c.party_id is not null`,
      [channelId, memberRef],
    )
    const withdrawn = rows[0]
    if (withdrawn) {
      await enqueue(client, 'society.party.membership', pid('party', withdrawn.party_id), {
        partyPid: pid('party', withdrawn.party_id),
        participantPid: pid('participant', memberRef),
        roleKey: withdrawn.role_key,
        action: 'left',
        reason: 'withdrew',
      })
    }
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
  if (rowCount === 0) throw new DomainError('채널 구성원이 아니다', 403)

  const id = randomUUID()
  const { rows } = await pool.query<{ seq: string }>(
    `insert into message (id, channel_id, author_kind, author_ref, body, file_ref, file_hash)
     values ($1, $2, 'user', $3, $4, $5, $6)
     returning seq`,
    [id, channelId, authorRef, body, file?.ref ?? null, file?.hash ?? null],
  )
  const seq = rows[0]?.seq
  if (seq === undefined) throw new DomainError('메시지 적재에 실패했다', 500)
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

export type ChannelSummary = {
  channelId: string
  kind: ChannelKind
  /** `C1`이면 그 파티. 아니면 `null` */
  partyId: string | null
  /**
   * 이 방의 에이전트들. **메뉴 이름이 여기서 나온다** — `C3` 셋이
   * mentor·afo·ethos로 갈린다
   */
  agents: { participantId: string; displayName: string; ansName: string | null }[]
  /**
   * **그 파티에 붙은 이름.** 없으면 `null`이고, 그때 `soleMemberName`이 나온다.
   *
   * 주관자 확정 — *"Guild에서 파티명을 정함"* · *"길드는 **앱 및 기능 이름이지
   * 참가자가 아니다**"*. **길드를 참조하지 않는다** — 이름을 정하는 **화면**이
   * 길드일 뿐이고, 정하는 것은 **그 파티의 사용자**다.
   */
  title: string | null
  /**
   * **이 방의 내용이 어디서 오는가.** 구성원이 아니라 **방**이 말한다.
   *
   * `C3`는 상대가 구성원이므로 이 칸이 `null`이고 `agents`에서 이름이 나온다.
   * `C4`는 구성원이 없다 — *"길드는 앱 및 기능 이름이지 참가자가 아니다"*
   * (주관자 확정). 길드는 그 방의 **구성원이 아니라 내용을 내는 곳**이다.
   */
  surfaceAnsName: string | null
  /**
   * **구성원이 한 사람뿐이면 그 사람의 닉네임.** 아니면 `null`.
   *
   * 주관자 확정(2026-08-24) 둘이 여기서 만난다 — *"솔로 파티는 사용자 닉네임이 기본값"* ·
   * ***"솔로는 1명 파티이고 구분 불필요."***
   *
   * **`role_key = 'solo'`를 보지 않는다.** 그것으로 판정하면 *"솔로 파티"*가 특별한
   * 종류가 되는데, **특별할 것이 없다 — 사람이 하나인 파티일 뿐이다.**
   * 인원으로 판정하면 다인 파티에 아직 한 사람만 찬 경우도 같은 답을 내고,
   * **그것이 틀린 답이 아니다.**
   *
   * **복사하지 않고 조인해서 낸다.** `party`에 이름을 박아 두면 닉네임을 고쳤을 때
   * 파티명이 따라가지 않고, **같은 것을 둘이 가지면 갈린다**(`agentRef`가 갈렸던 자리).
   * *"기본값"*은 저장된 값이 아니라 **비어 있을 때 나오는 값**이다.
   */
  soleMemberName: string | null
}

/**
 * **내가 속한 채널** (`IR-10` 추가 ①).
 *
 * **`participantRef`는 토큰에서 온다. 요청 본문이나 경로에서 받지 않는다.**
 * 남의 id로 부를 수 있으면 **누가 어느 방에 있는지 훑을 수 있고**, 그것은
 * 채널이 나르는 인증을 무의미하게 만든다 — afo가 같은 자리에서 같은 판단을
 * 했다: *"사용자가 보낸 값으로 스냅샷을 가리킬 수 있으면 다중 사용자가 아니라
 * 공용 저장소다."*
 *
 * **나간 방은 빼고 준다**(`left_at`). 남기면 **떠난 방이 메뉴에 계속 보인다.**
 *
 * 표시 이름은 Directory의 `display_name`이다 — **사용자 언어의 정본이 society이고
 * 표면이 만들지 않는다**(`V-4`).
 */
export const listMyChannels = async (participantRef: string): Promise<ChannelSummary[]> => {
  const { rows } = await pool.query<{
    id: string
    kind: ChannelKind
    party_id: string | null
    agents: { participantId: string; displayName: string; ansName: string | null }[] | null
    title: string | null
    sole_member_name: string | null
    surface_ans_name: string | null
  }>(
    `select c.id, c.kind, c.party_id, c.surface_ans_name,
            -- 방 자신의 이름이 먼저다. 종전에는 party.title이 유일한 이름 원천이라
            -- 파티 없는 방(C4)은 이름을 못 냈다. 파티 방의 이름은 그대로 파티가
            -- 정한다 - 그쪽이 이름을 바꾸면 방 이름도 따라간다
            coalesce(c.title, (select pt.title from party pt where pt.id = c.party_id)) as title,
            (select max(p.display_name)
               from party_role r
               join participant p on p.id::text = r.filled_by
              where r.party_id = c.party_id
             having count(*) = 1
            ) as sole_member_name,
            (select json_agg(json_build_object(
                      'participantId', p.id,
                      'displayName', p.display_name,
                      'ansName', p.ans_name) order by p.ans_name)
               from channel_member a
               join participant p on p.id::text = a.member_ref
              where a.channel_id = c.id and a.member_kind = 'agent' and a.left_at is null
            ) as agents
       from channel c
       join channel_member m on m.channel_id = c.id
      where m.member_ref = $1 and m.left_at is null
      order by c.created_at, c.id`,
    [participantRef],
  )

  return rows.map((row) => ({
    channelId: row.id,
    kind: row.kind,
    partyId: row.party_id,
    agents: row.agents ?? [],
    title: row.title,
    surfaceAnsName: row.surface_ans_name,
    soleMemberName: row.sole_member_name,
  }))
}
