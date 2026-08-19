/**
 * `PEPPER`를 Cloud KMS가 감싼 판으로 받는다 (`K-4`).
 *
 * ```
 *   KMS 안의 키 ──감쌈──▶ PEPPER_WRAPPED (.env에 두어도 되는 값)
 *                    └─decrypt─▶ pepper (기동 시 1회, 메모리)
 * ```
 *
 * **감싼 값은 비밀이 아니다.** 푸는 권한(KMS `decrypt`)이 비밀이다.
 *
 * **기동 때 한 번만 푼다.** `pid()`가 동기 함수로 남아야 하기 때문이다 — 여기서
 * 비동기를 들이면 `pid`를 부르는 모든 자리가 async가 된다. ethos `ADR-0012`가
 * *"키는 시작할 때 한 번 풀어 메모리에 둔다"*로 정한 것과 같은 이유다.
 *
 * **`pepper`는 컬럼 암호화 키가 아니라 HMAC 키다.** 감싸는 방식은 같지만 확인
 * 축은 다르다 — `pepperFingerprint()`가 그 자리다(`pseudonym.ts`).
 */
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
/** 기동 중 한 번뿐인 호출이다. 오래 매달리느니 실패하고 다시 뜨는 편이 낫다. */
const TIMEOUT_MS = 10_000
const KEY_NAME = /^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/

export interface UnwrapOptions {
  keyName: string
  wrappedKey: string
  /** 액세스 토큰 공급자. 기본은 ADC이며 시험이 여기를 대체한다. */
  tokenProvider?: () => Promise<string>
  fetchImpl?: typeof fetch
}

export const unwrapPepper = async (options: UnwrapOptions): Promise<string> => {
  // 이름 모양을 먼저 본다. 틀린 이름은 권한 오류로 나타나 진단이 엉뚱한 데로 간다
  if (!KEY_NAME.test(options.keyName)) {
    throw new Error('KMS_KEY_NAME은 projects/…/locations/…/keyRings/…/cryptoKeys/… 전체 이름이어야 한다')
  }

  const token = await (options.tokenProvider ?? adcToken)()
  const doFetch = options.fetchImpl ?? fetch
  const response = await doFetch(`https://cloudkms.googleapis.com/v1/${options.keyName}:decrypt`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ciphertext: options.wrappedKey }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })

  if (!response.ok) {
    // 본문에 평문은 없다. 상태와 사유만 남긴다
    const detail = await response.text().catch(() => '')
    throw new Error(`KMS decrypt 실패 (${response.status}): ${detail.slice(0, 200)}`)
  }

  const body = (await response.json()) as { plaintext?: string }
  if (!body.plaintext) throw new Error('KMS decrypt 응답에 plaintext가 없다')

  const pepper = Buffer.from(body.plaintext, 'base64').toString('utf8')
  // 빈 값이 오면 HMAC이 그대로 돌아 **모든 pid가 조용히 달라진다.** 여기서 멈춘다
  if (!pepper) throw new Error('푼 pepper가 비어 있다')
  return pepper
}

const adcToken = async (): Promise<string> => {
  // 전이 의존이 아니라 명시 의존이다 — package.json에 선언돼 있다
  const { GoogleAuth } = await import('google-auth-library')
  const auth = new GoogleAuth({ scopes: [SCOPE] })
  const token = (await (await auth.getClient()).getAccessToken()).token
  if (!token) throw new Error('ADC가 액세스 토큰을 주지 않았다')
  return token
}
