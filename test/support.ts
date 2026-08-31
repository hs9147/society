/**
 * 테스트용 발급자. Dex가 이 환경에 없으므로 로컬 키쌍으로 대신한다 —
 * society는 발급자의 서명만 확인하므로(D-2, IdP가 아니다) 서명이 맞으면
 * 검증 경로가 같다.
 */
import { createSign, generateKeyPairSync } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { forgetKeys } from '../src/auth.js'
import { setPepper } from '../src/config.js'
import { unwrapPepper } from '../src/kms.js'

const KID = 'test-key'
const OPERATOR = 'operator'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }

let issuerServer: Server | undefined
let issuerUrl = ''

/**
 * 디스커버리로 JWKS를 가리키는 최소 발급자를 세운다.
 *
 * **JWKS를 `/keys`가 아닌 자리에 둔다.** 검증자가 경로를 짓지 않고 `jwks_uri`를
 * 따라가는지 보는 것이 요점이라, `${issuer}/keys`로 되돌아가면 **여기서 404가
 * 나 전부 실패한다** — 그렇지 않으면 시험이 옛 코드도 통과시킨다.
 */
export const startIssuer = async (audience = 'society'): Promise<string> => {
  issuerServer = createServer((request, response) => {
    if (request.url === '/.well-known/openid-configuration') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ issuer: issuerUrl, jwks_uri: `${issuerUrl}/jwks.json` }))
      return
    }
    if (request.url === '/jwks.json') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ keys: [jwk] }))
      return
    }
    response.statusCode = 404
    response.end()
  })

  await new Promise<void>((resolve) => issuerServer?.listen(0, '127.0.0.1', resolve))
  const address = issuerServer.address()
  issuerUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`

  process.env['OIDC_ISSUER'] = issuerUrl
  process.env['OIDC_AUDIENCE'] = audience
  process.env['OPERATOR_SUBJECTS'] = OPERATOR
  forgetKeys()
  return issuerUrl
}

export const stopIssuer = async (): Promise<void> => {
  const server = issuerServer
  issuerServer = undefined
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
}

const base64url = (value: object | Buffer): string =>
  (Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))).toString('base64url')

export type TokenOptions = { issuer?: string; audience?: string; expiresInSeconds?: number }

export const mintToken = (subject: string, options: TokenOptions = {}): string => {
  const header = base64url({ alg: 'RS256', typ: 'JWT', kid: KID })
  const payload = base64url({
    iss: options.issuer ?? issuerUrl,
    sub: subject,
    aud: options.audience ?? 'society',
    exp: Math.floor(Date.now() / 1000) + (options.expiresInSeconds ?? 3600),
  })
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(privateKey)
  return `${header}.${payload}.${base64url(signature)}`
}

export type Actor = {
  participantId: string
  token: string
  auth: { authorization: string }
  /**
   * 그 상대 이름으로 발급한 **대리 토큰.**
   *
   * `aud` 축을 가른 뒤로 상대는 자기 이름이 실린 토큰만 받는다. society로 온
   * 토큰(`aud: society`)을 그대로 넘기면 거절되므로, 대리 경로를 부르는 쪽은
   * 상대용을 따로 실어 보낸다 — 실제 화면이 하는 일과 같다.
   */
  delegated: (audience: string) => string
}

/** 운영자 자격. Directory 명부에 넣는 두 경로는 이것으로만 통한다 (4차 답변 A-1) */
export const operatorAuth = (): { authorization: string } => ({
  authorization: `Bearer ${mintToken(OPERATOR)}`,
})

/**
 * 참여자를 Directory에 등록하고 발급자 신원을 이어 붙인 뒤 토큰을 준다.
 * S-5a 이후로는 이 과정을 거치지 않은 사람은 아무 것도 하지 못한다.
 */
export const makeActor = async (app: FastifyInstance, name: string): Promise<Actor> => {
  const created = (
    await app.inject({
      method: 'POST',
      url: '/participants',
      headers: operatorAuth(),
      payload: { kind: 'person', displayName: name },
    })
  ).json() as { id: string }

  const subject = `${name}-${created.id}`
  await app.inject({
    method: 'POST',
    url: '/identities',
    headers: operatorAuth(),
    payload: { issuer: issuerUrl, subject, participantId: created.id },
  })

  const token = mintToken(subject)
  return {
    participantId: created.id,
    token,
    auth: { authorization: `Bearer ${token}` },
    delegated: (audience) => mintToken(subject, { audience }),
  }
}

/**
 * `K-4` 뒤로 `PEPPER`가 KMS로 감싸진 배포에서 시험을 돌리기 위한 초기화다.
 *
 * **`index.ts`의 KMS 언랩(`setPepper`)은 부팅 경로에만 있다.** `buildServer()`를
 * 직접 부르는 시험은 그 경로를 거치지 않으므로, 평문 `PEPPER`가 없는 배포(K-4
 * 이후가 정상이다)에서는 `config.pepper`가 `환경 변수 PEPPER가 없다`로 죽는다 —
 * `POST /participants`가 `500`을 내고 그 아래 흐름이 전부 갈린다. 각 시험 파일의
 * `before()`가 이것을 부른다.
 *
 * `KMS_KEY_NAME`·`PEPPER_WRAPPED`가 있으면 그것을 푼다. 평문 `PEPPER`로 돌리는
 * 로컬 개발 경로도 그대로 산다.
 *
 * ## 둘 다 없으면 시험용 값을 세운다
 *
 * 종전에는 아무것도 하지 않았고, 그러면 `config.pepper`가 «환경 변수 PEPPER가
 * 없다»로 죽는다. 그런데 **그 실패가 정직하게 나타나지 않는다** — Hub 경로에서는
 * 예외가 연결 안에서 삼켜져 «계획이 오지 않았다 — core를 부르지 못했다»로 보인다.
 *
 * 실제로 `planner.test.ts` 8건이 그렇게 깨져 있었고, **검토 세 번에 걸쳐
 * 「원인 미확인」으로 실려 다녔다.** 계획 엔진도 표면도 멀쩡했고 환경 변수
 * 하나였다(2026-08-31 실측 — 세우자 28/28, 전체 212건 중 211 통과·1 skip·0 실패).
 *
 * **비밀이 아니다.** 가명(`pid`)은 이 값에서 결정적으로 파생되므로 시험이 값을
 * 알아야 재현되고, 시험 DB 밖으로 나가지 않는다. 고정값인 것이 요점이다 —
 * 무작위로 만들면 같은 입력이 실행마다 다른 `pid`를 낸다.
 */
const TEST_PEPPER = 'society-test-pepper-do-not-use-in-deployment'

export const ensurePepper = async (): Promise<void> => {
  const keyName = process.env['KMS_KEY_NAME']
  const wrappedKey = process.env['PEPPER_WRAPPED']
  if (keyName && wrappedKey) {
    setPepper(await unwrapPepper({ keyName, wrappedKey }))
    return
  }
  if (process.env['PEPPER'] === undefined || process.env['PEPPER'] === '') {
    setPepper(TEST_PEPPER)
  }
}
