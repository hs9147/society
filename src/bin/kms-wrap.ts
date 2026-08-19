/**
 * `PEPPER`를 Cloud KMS로 감싼다 (`K-4`).
 *
 *   KMS_KEY_NAME=projects/…/cryptoKeys/… PEPPER=<지금 값> pnpm kms-wrap
 *
 * 찍히는 값을 `.env`의 `PEPPER_WRAPPED`에 넣고 `PEPPER`를 지운다.
 *
 * **`pepper`는 새로 만들지 않는다.** 순환하지 않는 값이므로(결정서 §3.3) 바꾸면
 * 모든 `pid`가 달라지고 terra의 종단 지표가 통째로 끊긴다 — mentor·ethos의
 * 데이터 키를 새로 만드는 것과 다른 자리다. **지금 값을 감싸기만 한다.**
 */
import { GoogleAuth } from 'google-auth-library'

const keyName = process.env['KMS_KEY_NAME']
const pepper = process.env['PEPPER']
if (!keyName) throw new Error('KMS_KEY_NAME이 필요하다')
if (!pepper) throw new Error('PEPPER가 필요하다 — 지금 쓰는 값을 그대로 감싼다')

const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] })
const token = (await (await auth.getClient()).getAccessToken()).token
if (!token) throw new Error('ADC가 액세스 토큰을 주지 않았다')

const response = await fetch(`https://cloudkms.googleapis.com/v1/${keyName}:encrypt`, {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ plaintext: Buffer.from(pepper, 'utf8').toString('base64') }),
})

if (!response.ok) {
  throw new Error(`KMS encrypt 실패 (${response.status}): ${(await response.text()).slice(0, 300)}`)
}

const { ciphertext } = (await response.json()) as { ciphertext: string }
console.log('감싼 pepper — .env에 넣고 PEPPER를 지운다:')
console.log('')
console.log(`PEPPER_WRAPPED=${ciphertext}`)
console.log('')
console.log('이 값은 비밀이 아니다. 푸는 권한(KMS decrypt)이 비밀이다.')
