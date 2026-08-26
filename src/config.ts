const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`환경 변수 ${name}가 없다`)
  return value
}

const parseEndpoints = (raw: string | undefined): Record<string, string> => {
  if (!raw) return {}
  try {
    return JSON.parse(raw) as Record<string, string>
  } catch {
    throw new Error('AGENT_ENDPOINTS가 올바른 JSON이 아니다')
  }
}

/**
 * 값을 **읽을 때** 확인한다. 모듈 로드 시점에 확인하면 `config`를 스치기만 해도
 * 죽어서, DB와 무관한 순수 로직(가명 규약·UUID v7·상태 전이표)까지 인프라
 * 없이는 검증할 수 없다. 병목 저장소의 피드백 루프를 느리게 만드는 원인이었다.
 */
/**
 * 기동이 KMS에서 푼 `pepper`. `pid()`를 동기로 남기기 위해 값으로 들고 있는다(`K-4`).
 */
let unwrapped: string | undefined

export const setPepper = (value: string): void => {
  unwrapped = value
}

export const config = {
  // 단일 호스트 내부 통신 — 리버스 프록시·공개 TLS 없이 호스트 내부 주소를 쓴다
  get host(): string {
    return process.env['HOST'] ?? '127.0.0.1'
  },
  get port(): number {
    return Number(process.env['PORT'] ?? 3000)
  },
  get databaseUrl(): string {
    return required('DATABASE_URL')
  },

  // 가명 pepper. 순환하지 않으며 society만 보유한다 — 유출이 곧 전체 이력의
  // 재식별이므로 mentor PRIVATE_DATA_KEY와 동급으로 관리한다 (결정서 §3.3)
  //
  // `K-4` 뒤로는 기동이 KMS에서 풀어 `setPepper`로 넣어 준다. 그 값이 없으면
  // 종전대로 환경변수를 읽는다 — **개발과 시험은 KMS를 요구하지 않는다.**
  get pepper(): string {
    return unwrapped ?? required('PEPPER')
  },

  /**
   * 사용자가 이 화면을 보는 주소(예: `https://society.cho-fam.com`).
   *
   * **프레임을 거부하는 데 쓴다.** 카드가 이 오리진을 가리키면 들이지 않는다 —
   * `allow-scripts`와 `allow-same-origin`을 함께 준 프레임에 **같은 오리진**을
   * 넣으면 그것이 부모의 오리진으로 빠져나온다. 카드는 상대가 쓰는 것이므로
   * 그 값이 정직하다고 전제하지 않는다.
   *
   * 없으면 프레임을 아예 들이지 않는다 — **모르면 거부한다.**
   */
  get publicOrigin(): string | undefined {
    return process.env['PUBLIC_ORIGIN']
  },

  // terra가 아직 없으면 비워 둔다 — 이벤트는 Outbox에 쌓여 있다가 나중에 나간다
  get terraEndpoint(): string | undefined {
    return process.env['TERRA_ENDPOINT']
  },
  /** terra Ingest 공유 비밀 (T-2 ③). 주관자가 발급한다 */
  get terraToken(): string | undefined {
    return process.env['TERRA_INGEST_TOKEN']
  },
  get pollIntervalMs(): number {
    return Number(process.env['JOB_POLL_INTERVAL_MS'] ?? 1000)
  },

  // 1차에는 endpoint를 배포 설정의 고정 목록으로 둔다 — ANS는 GCP에 있고
  // 1차는 자체 서버다. ANS 등재 후 resolve 호출로 대체된다 (결정서 §9.4-4)
  get agentEndpoints(): Record<string, string> {
    return parseEndpoints(process.env['AGENT_ENDPOINTS'])
  },

  // mentor행 서비스 신원의 공유 비밀. 1차는 토큰 교환이 없다 (1차 답변 Q-6)
  get agentServiceToken(): string | undefined {
    return process.env['AGENT_SERVICE_TOKEN']
  },

  /**
   * 원장 수신 4경로를 부르는 쪽(ethos·chofam)의 공유 비밀.
   *
   * **`B5`(Dex 서비스 계정 축)가 이것을 대체한다.** 그때까지는 발신 측
   * `TERRA_INGEST_TOKEN`과 같은 관례로 둔다. 없으면 경로가 열리지 않는다 —
   * 인증 없는 원장 표면이 배포에 존재하지 않게 한다
   */
  get ledgerToken(): string | undefined {
    return process.env['LEDGER_INGEST_TOKEN']
  },

  // 독립 발급자(초기 Dex). society는 IdP가 아니고 이 발급자의 서명만 확인한다 (D-2)
  get oidcIssuer(): string {
    return required('OIDC_ISSUER')
  },
  get oidcAudience(): string {
    return required('OIDC_AUDIENCE')
  },

  // 주관자가 발급하는 운영자 자격. 별도 인증 체계를 만들지 않고 S-5a의 토큰
  // 검증 골격에 판별만 얹는다 (4차 답변 A-1). 배포 설정의 고정 목록이라는
  // 점에서 AGENT_ENDPOINTS와 같은 관례다
  get operatorSubjects(): string[] {
    return (process.env['OPERATOR_SUBJECTS'] ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
  },
}
