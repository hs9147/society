import { createPublicKey, createVerify } from 'node:crypto'
import { config } from './config.js'
import { pool } from './db.js'
import { DomainError } from './errors.js'

/**
 * S-5a — 독립 발급자(Dex)가 낸 토큰을 검증하고 Directory 참여자로 잇는다.
 *
 * **society는 IdP가 아니다**(D-2). 신원을 만들지 않고 발급자의 서명을 확인한
 * 뒤 `(issuer, sub)` → 참여자 매핑을 읽을 뿐이다.
 *
 * 검증하지 않으면 감사 증적이 증적 구실을 하지 못한다 — 누가 체결을
 * 확인했는지가 자유 문자열이면 D-9의 "참여자별 명시적 확인"이 성립하지 않는다.
 */
export type Identity = { issuer: string; subject: string }

type Jwk = { kid?: string; kty?: string; alg?: string; n?: string; e?: string }

const decode = (segment: string): Buffer => Buffer.from(segment, 'base64url')

let cached: { issuer: string; at: number; keys: Map<string, Jwk> } | undefined
const CACHE_MS = 5 * 60 * 1000

const loadKeys = async (issuer: string): Promise<Map<string, Jwk>> => {
  const now = Date.now()
  if (cached && cached.issuer === issuer && now - cached.at < CACHE_MS) return cached.keys

  const response = await fetch(`${issuer.replace(/\/$/, '')}/keys`)
  if (!response.ok) throw new DomainError('발급자의 키를 읽지 못했다', 503)

  const body = (await response.json()) as { keys?: Jwk[] }
  const keys = new Map<string, Jwk>()
  for (const key of body.keys ?? []) if (key.kid) keys.set(key.kid, key)

  cached = { issuer, at: now, keys }
  return keys
}

/** 발급자를 바꿔 가며 도는 테스트를 위해 캐시를 비운다 */
export const forgetKeys = (): void => {
  cached = undefined
}

export const verifyToken = async (token: string): Promise<Identity> => {
  const [rawHeader, rawPayload, rawSignature] = token.split('.')
  if (!rawHeader || !rawPayload || !rawSignature) throw new DomainError('토큰 형식이 아니다', 401)

  const header = JSON.parse(decode(rawHeader).toString()) as { alg?: string; kid?: string }
  if (header.alg !== 'RS256') throw new DomainError('지원하지 않는 서명 방식이다', 401)
  if (!header.kid) throw new DomainError('kid가 없다', 401)

  const issuer = config.oidcIssuer
  const jwk = (await loadKeys(issuer)).get(header.kid)
  if (!jwk) throw new DomainError('발급자에게 없는 키다', 401)

  const verified = createVerify('RSA-SHA256')
    .update(`${rawHeader}.${rawPayload}`)
    .verify(createPublicKey({ key: jwk as never, format: 'jwk' }), decode(rawSignature))
  if (!verified) throw new DomainError('서명이 맞지 않다', 401)

  const claims = JSON.parse(decode(rawPayload).toString()) as {
    iss?: string
    sub?: string
    aud?: string | string[]
    exp?: number
  }

  if (claims.iss !== issuer) throw new DomainError('발급자가 다르다', 401)
  if (!claims.sub) throw new DomainError('sub가 없다', 401)

  const audience = config.oidcAudience
  const claimed = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : []
  if (!claimed.includes(audience)) throw new DomainError('대상이 다르다', 401)

  if (!claims.exp || claims.exp * 1000 <= Date.now()) throw new DomainError('만료된 토큰이다', 401)

  return { issuer: claims.iss, subject: claims.sub }
}

/**
 * 검증된 신원을 Directory 참여자로 잇는다. 매핑이 없으면 채널에 들어오지
 * 못한다 — "검증된 신원이되 Directory에 없는 참여자"라는 중간 상태를
 * 두지 않기 위함이다.
 */
export const resolveActor = async (token: string): Promise<string> => {
  const identity = await verifyToken(token)
  const { rows } = await pool.query<{ participant_id: string }>(
    'select participant_id from identity where issuer = $1 and subject = $2',
    [identity.issuer, identity.subject],
  )
  const participantId = rows[0]?.participant_id
  if (!participantId) throw new DomainError('Directory에 연결되지 않은 신원이다', 403)
  return participantId
}

export const linkIdentity = async (
  issuer: string,
  subject: string,
  participantId: string,
): Promise<void> => {
  await pool
    .query(
      'insert into identity (issuer, subject, participant_id) values ($1, $2, $3)',
      [issuer, subject, participantId],
    )
    .catch((error: { code?: string }) => {
      if (error.code === '23505') throw new DomainError('이미 연결된 신원이다', 409)
      if (error.code === '23503') throw new DomainError('Directory에 없는 참여자다', 404)
      throw error
    })
}
