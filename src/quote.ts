import { createHash } from 'node:crypto'

/**
 * 견적서·계약서의 **정본** — 해시를 만드는 자리는 여기 하나다.
 *
 * ## 왜 지어내는 것이 아닌가
 *
 * `registerContract`가 견적서와 계약서를 참조·해시로 요구한다(*"견적을 보고
 * 계약한다"* — 주관자). 그 문서를 society가 자유 양식으로 만들면 규칙이
 * 형식만 남는다.
 *
 * **여기서 하는 것은 만드는 것이 아니라 못박는 것이다.** 단가는 운영자가
 * 미리 등재했고(`agent_price`), 화면에 보인 것이 그 값이다. 정본은 «그때
 * 무엇이 보였는가»를 그대로 적고, 해시가 그것을 고정한다 — **아무나 등재
 * 기록에서 다시 계산해 검증할 수 있다.** 자유 양식 문서보다 오히려 강하다.
 *
 * ## `I-2`와 어긋나지 않는다
 *
 * 바이트를 저장하지 않는다. `ref`는 **되짚을 수 있는 주소**이고 `hash`가
 * 내용을 고정한다 — 파일을 어디에도 두지 않는다.
 *
 * ## 계산하는 곳이 하나여야 하는 이유
 *
 * 견적서와 계약서가 각각 해시를 계산하면 두 계산이 갈리고, 그때 **틀린 쪽이
 * 어느 쪽인지 알 방법이 없다** — 해시의 존재 이유가 바로 그것인데.
 *
 * ## 버전이 주소에 박혀 있다
 *
 * `v1`이 경로에 있다. 몇 년 뒤에 읽는 쪽은 society 코드가 아니라 이 주소를
 * 보고 어느 판인지 안다 — 모양이 바뀌면 `v2`가 되고 **옛 참조는 그대로 옛
 * 뜻을 유지한다.**
 */
export type RefPair = { ref: string; hash: string }

/**
 * 정본 JSON — **키 순서가 고정이고 깊이와 무관하다.**
 *
 * 순서가 바뀌면 같은 사실의 해시가 달라진다. 그래서 어느 깊이에서든 키를
 * 정렬해 적는다.
 *
 * **`JSON.stringify(value, keys)`를 쓰지 않는다.** 두 번째 인자는 정렬이
 * 아니라 **거르개**이고, 그것도 **모든 깊이에** 걸린다 — 목록 안의
 * `mode`·`unitPrice`가 위쪽 키 목록에 없어서 **줄 내용이 통째로 사라졌다.**
 * 해시는 계속 나왔고 값만 무의미했다. 시험이 잡았다.
 */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** 그 에이전트가 파는 것 한 줄. */
export type ServiceLine = {
  mode: string
  unitPrice: number
  /** 그 단가가 등재된 시각. **지금 시각이 아니다** — 무엇을 보고 계약했는지가 그것이다. */
  registeredAt: string
}

/**
 * 견적서 — **그 에이전트의 서비스 목록과 단가표다**(주관자 확정, 2026-08-28).
 *
 * **한 줄이 아니라 표 전체를 담는다.** 견적서는 원래 «무엇을 얼마에 파는가»의
 * 목록이고, 계약은 그중 하나를 고르는 일이다. 고른 줄만 담으면 **고를 때 무엇이
 * 함께 있었는지**가 사라진다 — 나중에 «왜 그 값이었나»를 물으면 답할 수 없다.
 *
 * **줄 순서를 고정한다.** 같은 표가 순서만 달라 다른 해시를 내면 대조가 무너진다.
 *
 * 주소의 시각은 **표가 마지막으로 바뀐 때**다. 어느 줄이든 단가가 바뀌면 새
 * 견적서가 되고, 옛 계약이 가리키는 것은 **그때의 표**를 계속 가리킨다.
 */
export const quoteOf = (agentRef: string, services: readonly ServiceLine[]): RefPair => {
  const lines = [...services].sort((left, right) => left.mode.localeCompare(right.mode))
  const changedAt = lines.reduce(
    (latest, line) => (line.registeredAt > latest ? line.registeredAt : latest),
    '',
  )
  const body = canonical({
    kind: 'chofam:quote/v1',
    agentRef,
    services: lines.map((line) => ({
      mode: line.mode,
      unitPrice: line.unitPrice,
      registeredAt: line.registeredAt,
    })),
  })
  return {
    ref: `artifact://society/quote/v1/${agentRef}/${changedAt}`,
    hash: sha256(body),
  }
}

/**
 * 그 견적표에서 한 줄을 골라 그 파티가 맺는 계약.
 *
 * **견적 해시를 품는다.** 계약이 어느 견적 위에 섰는지가 주소와 내용 양쪽에
 * 있으므로, 견적을 바꿔치면 해시가 어긋난다.
 */
export const contractOf = (partyId: string, quote: RefPair, mode: string): RefPair => {
  const body = canonical({
    kind: 'chofam:contract/v1',
    partyId,
    // **어느 줄을 골랐는지가 계약의 내용이다.** 견적서는 표이고, 계약은 그중
    // 하나다 — 고른 줄을 안 적으면 표만 가리키고 무엇에 동의했는지가 빈다.
    mode,
    quoteRef: quote.ref,
    quoteHash: quote.hash,
  })
  return {
    ref: `artifact://society/contract/v1/${partyId}/${quote.hash}/${encodeURIComponent(mode)}`,
    hash: sha256(body),
  }
}
