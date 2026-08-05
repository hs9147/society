const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`환경 변수 ${name}가 없다`)
  return value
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
}
