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

let cached: { issuer: string; at: number; jwksUri: string; keys: Map<string, Jwk> } | undefined
const CACHE_MS = 5 * 60 * 1000

/**
 * **키가 어디 있는지는 발급자가 말한다** — society가 짓지 않는다.
 *
 * 종전에는 `${issuer}/keys`였다. **그것은 표준이 아니라 가정이었고**, `INFRA-7`에서
 * 통한 것은 **대체 검증에 쓴 목업 JWKS를 그 모양으로 세웠기 때문**이다. 발급자가
 * Identity Platform으로 확정되면서(`B5`) 그 가정이 깨진다 —
 * `https://securetoken.google.com/<project>` 아래에 `/keys`가 없다.
 *
 * **디스커버리 문서를 읽고 `jwks_uri`를 따라간다.** 본은 ethos
 * `oidc.verifier.ts`이고, `INFRA-11` §4에서 ethos가 `UPSTREAM_UNAVAILABLE`로
 * 떨어진 자리가 **이것의 반대편**이었다 — JWKS는 서 있는데 가리키는 표지가 없어
 * 표준 검증자가 길을 잃었다.
 */
const discoverJwksUri = async (issuer: string): Promise<string> => {
  const base = issuer.replace(/\/$/, '')
  const response = await fetch(`${base}/.well-known/openid-configuration`)
  if (!response.ok) throw new DomainError('발급자의 디스커버리 문서를 읽지 못했다', 503)

  const document = (await response.json()) as { jwks_uri?: unknown }
  if (typeof document.jwks_uri !== 'string' || !document.jwks_uri) {
    throw new DomainError('발급자 디스커버리에 jwks_uri가 없다', 503)
  }
  return document.jwks_uri
}

const loadKeys = async (issuer: string): Promise<Map<string, Jwk>> => {
  const now = Date.now()
  if (cached && cached.issuer === issuer && now - cached.at < CACHE_MS) return cached.keys

  // 디스커버리도 캐시에 함께 담는다 — 발급자가 같으면 두 번 읽을 이유가 없다
  const jwksUri = cached?.issuer === issuer ? cached.jwksUri : await discoverJwksUri(issuer)

  const response = await fetch(jwksUri)
  if (!response.ok) throw new DomainError('발급자의 키를 읽지 못했다', 503)

  const body = (await response.json()) as { keys?: Jwk[] }
  const keys = new Map<string, Jwk>()
  for (const key of body.keys ?? []) if (key.kid) keys.set(key.kid, key)

  cached = { issuer, at: now, jwksUri, keys }
  return keys
}

/** 발급자를 바꿔 가며 도는 테스트를 위해 캐시를 비운다 */
export const forgetKeys = (): void => {
  cached = undefined
}

export const verifyToken = async (
  token: string,
  /**
   * 이 토큰이 **누구를 향한 것인가.** 기본은 society 자신이다.
   *
   * **대리 경로에서는 상대의 이름이 온다.** `aud` 축을 가른 뒤로 사용자 토큰은
   * 대상마다 다르고(`ethos.decision.v1`·`afo.finance.v1`), society로 온 토큰을
   * 그대로 넘기면 상대가 «대상이 다르다»로 거절한다 — 그 축이 설계대로 막는
   * 자리이므로 우회하지 않고 **맞는 토큰을 받는다.**
   */
  audience: string = config.oidcAudience,
): Promise<Identity> => {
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

/**
 * 운영자 자격 확인. **Directory 연결을 요구하지 않는다** — 최초 참여자를
 * 만드는 경로이므로 명부에 아무도 없는 상태에서도 통해야 한다.
 *
 * 셀프 온보딩은 1차에 없다(4차 답변 A-1). 사용자가 스스로 Directory에
 * 들어오는 흐름은 **M3의 C4(모집)와 함께** 설계한다 — 모집이 곧 "누가 어떤
 * 자격으로 들어오는가"의 규칙이므로, 그 전에 가입 경로를 열면 규칙 없는
 * 참여자가 쌓인다.
 */
export const requireOperator = async (token: string): Promise<Identity> => {
  const identity = await verifyToken(token)
  const operators = config.operatorSubjects

  if (operators.length === 0) throw new DomainError('운영자가 설정되지 않았다', 503)
  if (!operators.includes(identity.subject)) throw new DomainError('운영자만 할 수 있다', 403)

  return identity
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
