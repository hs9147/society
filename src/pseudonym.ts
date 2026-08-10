import { createHmac } from 'node:crypto'
import { config } from './config.js'

/**
 * 가명 ID — terra로 나가는 모든 참여자·파티 식별자는 이것으로만 표기된다.
 *
 *   pid = base32url( HMAC-SHA256(pepper, entityType || ":" || entityId)[0..15] )
 *
 * pepper 취급 (확정 결정서 §3.3):
 * - **순환하지 않는다.** 재참여율·중도이탈률이 참여자를 시간축으로 연결하는
 *   지표이므로 순환하면 계산 자체가 불가능해진다
 * - **society만 보유한다.** terra에 매핑을 제공하지 않는다
 * - mentor `PRIVATE_DATA_KEY`와 동급으로 관리한다 — 순환하지 않으므로
 *   유출이 곧 전체 이력의 재식별이다
 *
 * 매핑을 저장하지 않는다. pid는 필요할 때 계산하며, 참여자가 탈퇴해 원본
 * 식별자가 사라지면 그 시점부터 terra 보유분은 복원 불가능한 익명정보가 된다.
 */
export type EntityType = 'party' | 'participant' | 'guild' | 'channel'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

const base32url = (bytes: Buffer): string => {
  let bits = 0
  let value = 0
  let output = ''

  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) output += ALPHABET[(value << (5 - bits)) & 31]

  return output
}

export const pid = (entityType: EntityType, entityId: string): string =>
  base32url(
    createHmac('sha256', config.pepper).update(`${entityType}:${entityId}`).digest().subarray(0, 16),
  )

/**
 * K2의 society 적용 — 복구 실증에서 `pepper`가 살아 돌아왔는지 확인한다.
 *
 * `pepper`는 컬럼 암호화 키가 아니라 DB 밖의 HMAC 키다. 잃어도 어떤 컬럼도
 * 해독 불가가 되지 않으므로 **평문 확인으로는 실패가 잡히지 않는다.** 실제
 * 실패는 같은 참여자가 복구 전후로 다른 `pid`를 갖는 것이고, 그러면 복구는
 * 성공한 것처럼 보이는데 종단 지표만 조용히 죽는다.
 *
 * 고정 입력의 출력을 복구 전후로 비교한다 — 같으면 `pepper`가 복원된 것이다.
 * **HTTP로 노출하지 않는다.** 알려진 입력의 HMAC 출력을 아무나 받아 갈 이유가
 * 없다. 운영자가 직접 실행한다(`pnpm verify:pepper`).
 */
const PEPPER_PROBE = 'k2-probe'

export const pepperFingerprint = (): string => pid('participant', PEPPER_PROBE)
