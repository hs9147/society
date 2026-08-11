import { createHash } from 'node:crypto'

/**
 * UUID v5 — 같은 이름에서 언제나 같은 UUID가 나온다.
 *
 * 멱등 키(G1)를 만드는 데 쓴다. `randomUUID`와 달리 **재시도가 같은 값을
 * 다시 만들어 낼 수 있어야** 상대가 같은 세션을 돌려준다.
 *
 * 이름공간은 society 안에서만 뜻을 갖는다 — 상대는 키를 문자열로 비교할 뿐
 * 그것이 어떻게 만들어졌는지 알 필요가 없다.
 */
export const SOCIETY_NAMESPACE = '8f877f91-9dd0-4aaf-a60a-65c0ea47a4d0'

export const uuidv5 = (name: string, namespace = SOCIETY_NAMESPACE): string => {
  const bytes = createHash('sha1')
    .update(Buffer.from(namespace.replace(/-/g, ''), 'hex'))
    .update(name, 'utf8')
    .digest()
    .subarray(0, 16)

  bytes[6] = 0x50 | ((bytes[6] as number) & 0x0f)
  bytes[8] = 0x80 | ((bytes[8] as number) & 0x3f)

  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
