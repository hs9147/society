import { randomBytes } from 'node:crypto'

/**
 * UUID v7 — 이벤트 봉투의 `id`이자 멱등 키다.
 *
 * 시간 정렬성이 요구다: terra의 watermark 마감이 `time`과 `id` 순서의 일치를
 * 전제한다(확정 결정서 §3.1). 같은 밀리초 안에서도 순서가 뒤집히지 않도록
 * rand_a 12비트를 난수 대신 단조 증가 카운터로 쓴다.
 */
let lastMs = 0
let counter = 0

export const uuidv7 = (): string => {
  let ms = Date.now()

  if (ms === lastMs) {
    counter += 1
    // 12비트를 넘기면 다음 밀리초까지 기다린다 — 순서를 깨느니 미룬다
    while (counter > 0xfff) {
      ms = Date.now()
      if (ms === lastMs) continue
      lastMs = ms
      counter = 0
    }
  } else {
    lastMs = ms
    counter = 0
  }

  const bytes = randomBytes(16)
  bytes.writeUIntBE(ms, 0, 6)
  bytes[6] = 0x70 | ((counter >>> 8) & 0x0f)
  bytes[7] = counter & 0xff
  bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f)

  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
