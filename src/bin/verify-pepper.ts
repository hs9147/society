/**
 * S-5 착수 조건 2 — society DB 복구 실증의 `pepper` 확인 (chofam K2).
 *
 * 복구 **전**에 한 번, 복구 **후**에 한 번 실행해 출력이 같은지 본다.
 * 다르면 `pepper`가 복원되지 않은 것이며, 그 상태로 가동하면 같은 참여자가
 * 새 `pid`를 갖게 되어 terra의 재참여율·중도이탈률이 그 지점에서 끊긴다.
 */
import { pepperFingerprint } from '../pseudonym.js'

process.stdout.write(`${pepperFingerprint()}\n`)
