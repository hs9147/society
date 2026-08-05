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
}
