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

export const config = {
  // 단일 호스트 내부 통신 — 리버스 프록시·공개 TLS 없이 호스트 내부 주소를 쓴다
  host: process.env['HOST'] ?? '127.0.0.1',
  port: Number(process.env['PORT'] ?? 3000),
  databaseUrl: required('DATABASE_URL'),

  // 가명 pepper. 순환하지 않으며 society만 보유한다 — 유출이 곧 전체 이력의
  // 재식별이므로 mentor PRIVATE_DATA_KEY와 동급으로 관리한다 (결정서 §3.3)
  pepper: required('PEPPER'),

  // terra가 아직 없으면 비워 둔다 — 이벤트는 Outbox에 쌓여 있다가 나중에 나간다
  terraEndpoint: process.env['TERRA_ENDPOINT'],
  pollIntervalMs: Number(process.env['JOB_POLL_INTERVAL_MS'] ?? 1000),

  // 1차에는 endpoint를 배포 설정의 고정 목록으로 둔다 — ANS는 GCP에 있고
  // 1차는 자체 서버다. ANS 등재 후 resolve 호출로 대체된다 (결정서 §9.4-4)
  agentEndpoints: parseEndpoints(process.env['AGENT_ENDPOINTS']),
}
