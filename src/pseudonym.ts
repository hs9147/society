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
