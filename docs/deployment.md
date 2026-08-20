# 배포 — society (`INFRA-14`)

> **이 문서 하나로 빈 볼륨에서 기동·검증까지 간다.** 여기 없는 명령이 필요했다면 그것은 이 문서의 결함이다 — 실행 기록에 **문서 밖 명령이 몇 개였는지**를 함께 적는다.

**단일 호스트, `docker compose` 하나다.** 외부 포트를 열지 않는다 — society는 호스트 내부 통신만 하고, 공개 노출은 slime Hub 배치(`ADR-1`)와 함께 정해진다.

## 0. 준비물

| | 왜 필요한가 | 없으면 |
|---|---|---|
| `docker` + `compose` v2 | 기동 수단 | — |
| **GCP Cloud KMS 키** 하나와 그 키의 `decrypt` 권한 | `PEPPER`를 감싼 판으로 받는다(`K-4`) | **기동이 죽는다.** §2 참조 |
| **OIDC 발급자**(`B5` = Identity Platform) | society는 IdP가 아니고 **서명만 확인한다**(`D-2`). **`${OIDC_ISSUER}/.well-known/openid-configuration`을 읽어 `jwks_uri`를 따라간다** — 경로를 society가 짓지 않는다 | 토큰이 필요한 모든 경로가 죽는다. **`/health`는 통과한다** |

**Dex가 아직 없으면 §5의 자체 서명 발급자로 검증한다.** 그것이 지금 실행 가능한 경로다.

## 1. 비밀 만들기 — **`base64url`이다**

```bash
# DB 비밀번호. 표준 base64를 쓰지 않는다
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
```

> **`+`·`/`·`=`가 들어가면 `DATABASE_URL`이 `Invalid URL`로 죽는다.** compose가 비밀번호를 URL 안에 넣기 때문이다(`postgres://society:<암호>@db:5432/society`). `INFRA-7`에서 실제로 이것으로 멈췄다. `openssl rand -hex 32`도 안전하다.

**`PEPPER`는 새로 만들지 않는다.** 순환하지 않는 값이고(결정서 §3.3) 바꾸면 **모든 `pid`가 달라져 terra의 종단 지표가 통째로 끊긴다.** 이미 쓰던 값이 있으면 그것을 §2에서 감싸기만 한다. **처음 세우는 배포에서만** 새로 만든다.

```bash
openssl rand -base64 32   # PEPPER는 URL에 들어가지 않으므로 표준 base64로 충분하다
```

## 2. `PEPPER`를 KMS로 감싼다 (`K-4`)

```bash
# 호스트에서 돈다 — 개발 의존성(tsx)이 필요하므로 컨테이너 안이 아니다
KMS_KEY_NAME=projects/<프로젝트>/locations/<위치>/keyRings/<링>/cryptoKeys/<키> \
PEPPER=<지금 쓰는 값> \
pnpm kms-wrap
```

찍히는 `PEPPER_WRAPPED=…`를 `.env`에 넣고 **평문 `PEPPER`는 지운다.**

> **감싼 값은 비밀이 아니다.** 푸는 권한(KMS `decrypt`)이 비밀이다 — `.env`에 두어도 되는 값이다.

**컨테이너가 GCP를 직접 부른다.** 기동 때 한 번 `cloudkms.googleapis.com`으로 `decrypt`를 호출하므로 **자격이 컨테이너 안에서 잡혀야 한다.**

| 어디서 도나 | 자격 |
|---|---|
| GCE·GKE | 인스턴스의 서비스 계정에 `roles/cloudkms.cryptoKeyDecrypter` |
| 개발자 호스트 | ADC를 마운트한다 — `docker-compose.override.yml`(커밋하지 않는다, `.gitignore`에 있다) |

## 3. `.env`

`.env.example`을 복사해 채운다. **compose가 읽는 파일이다.**

```bash
cp .env.example .env
```

### 없으면 기동이 안 되는 것

| 이름 | 비어 있으면 |
|---|---|
| `POSTGRES_PASSWORD` | **compose가 시작하지 않는다** — `POSTGRES_PASSWORD가 필요하다` |
| `KMS_KEY_NAME` | **compose가 시작하지 않는다.** `PEPPER_WRAPPED`와 **둘 다** 있어야 한다 |
| `PEPPER_WRAPPED` | 같음. **하나만 채우면 기동이 `KMS_KEY_NAME과 PEPPER_WRAPPED는 함께 설정한다`로 죽는다** — 조용히 평문 경로로 떨어져 *"감쌌다고 믿는데 아닌 상태"*가 되지 않게 일부러 막았다 |
| `OIDC_ISSUER` | **compose가 시작하지 않는다** |

### 없으면 그 경로만 닫히는 것

| 이름 | 비어 있으면 무엇이 깨지나 |
|---|---|
| `OPERATOR_SUBJECTS` | **`POST /participants`가 503 — `운영자가 설정되지 않았다`.** **§5의 검증 ③을 할 수 없다.** 값은 발급자가 낸 토큰의 `sub`를 쉼표로 나열한 것이다 |
| `LEDGER_INGEST_TOKEN` | **`/ledger/*` 다섯 경로가 전부 503.** 인증 없는 원장 표면이 배포에 존재하지 않게 한 것이다 — 크레딧 차감·발행·환원·잔고가 닫힌다 |
| `TERRA_ENDPOINT` | **Outbox 워커가 돌지 않는다.** 이벤트는 **버려지지 않고 쌓인다** — terra가 서면 순서대로 나간다 |
| `TERRA_INGEST_TOKEN` | 발신은 하는데 **terra가 전부 `UNAUTHENTICATED`로 거부한다.** society 쪽에서는 `rejected`로 보인다 |
| `AGENT_ENDPOINTS` | 자문(`POST /channels/:id/consults`)이 상대를 못 찾는다. **JSON이 아니면 기동이 `AGENT_ENDPOINTS가 올바른 JSON이 아니다`로 죽는다** |
| `AGENT_SERVICE_TOKEN` | mentor행 서비스 신원이 없다 — mentor 자문만 닫힌다 |
| `OIDC_AUDIENCE` | compose 기본값 `society`가 들어간다 |
| `JOB_POLL_INTERVAL_MS` | 기본 `1000`(ms) |

## 4. 기동

```bash
docker compose up -d --build
docker compose ps          # db가 healthy, api가 running
```

**마이그레이션은 기동이 돌린다** — `index.ts`가 `migrate()`를 먼저 부르고, 자문 판정과 Outbox 워커가 그 뒤에 선다. 별도 명령이 없다.

> **볼륨 경로를 손대지 않는다.** `society-db:/var/lib/postgresql`이고 **`/var/lib/postgresql/data`가 아니다** — PostgreSQL 18부터 `PGDATA`가 버전별 경로로 옮겨졌다. 종전 경로에 걸면 **기존 데이터가 있을 때는 기동을 거부하고, 빈 볼륨일 때는 그냥 뜨면서 데이터가 익명 볼륨으로 간다**(그러면 백업이 아무것도 받지 못한다).

## 5. 검증 — `INFRA-7`의 세 기준

**포트를 열지 않으므로 컨테이너 안에서 부른다.** 이미지에 `curl`이 없으니 `node`를 쓴다.

### ① 마이그레이션이 적용됐다

```bash
docker compose exec db psql -U society -d society \
  -c "select count(*) from schema_migration"
```

`migrations/`의 파일 수와 같으면 통과다.

```bash
ls migrations/*.sql | wc -l
```

> **행이 더 많으면 빈 볼륨이 아니다.** `migrate`는 파일 이름으로 기록하므로, **지워진 마이그레이션이 한 번 돈 DB**는 행이 남는다. 어느 것인지는 이렇게 본다:
>
> ```bash
> docker compose exec db psql -U society -d society -tAc "select name from schema_migration order by name"
> ```
>
> 그 목록에 있고 `migrations/`에 없는 이름이 그것이다. **이 게이트는 빈 볼륨을 전제하므로 그 상태면 볼륨부터 비운다**(§6).

### ② `/health`가 200이다

```bash
docker compose exec api node -e \
  "fetch('http://127.0.0.1:3000/health').then(async r => { console.log(r.status, await r.text()); process.exit(r.status === 200 ? 0 : 1) })"
```

`{"status":"ok","db":true}`가 나온다. **`db:false`면 200이 아니라 503이다** — DB에 못 닿은 것이다.

### ③ 참여자 1명 등록 시 솔로 파티가 함께 선다

**운영자 토큰이 필요하다.** `POST /participants`는 운영자 전용이고(`4차 답변 A-1`), 토큰은 `OIDC_ISSUER`가 서명한 것이어야 한다.

**Dex(`INFRA-5`)가 서 있으면** 그곳에서 받은 토큰의 `sub`를 `OPERATOR_SUBJECTS`에 넣고 그 토큰을 쓴다.

**아직 없으면** 자체 서명 발급자로 검증한다. `pnpm rehearsal`이 그 발급자를 세워 두고 도는 스크립트이므로, **검증만 필요하면 그것이 가장 짧은 길이다.**

```bash
docker compose exec api node dist/bin/rehearsal.js
```

> 리허설은 **자기 프로세스 안에서 `OIDC_ISSUER`와 `OPERATOR_SUBJECTS`를 덮어 쓴다**(`rehearsal.ts:91,93`) — `.env`의 값은 건드리지 않는다. **①(왕복)~⑤(거부된 이벤트 없음)**까지 보고, **참여자 등록과 솔로 파티 생성이 그 안에 들어 있다.** 상대(afo·mentor·ethos)가 서 있지 않으면 그 항목만 실패로 적고 나머지를 계속한다.

**직접 확인하려면** 등록 뒤 DB를 본다.

```bash
docker compose exec db psql -U society -d society -c \
  "select p.id, r.role_key from party p join party_role r on r.party_id = p.id where r.role_key = 'solo'"
```

**참여자 수와 솔로 파티 수가 같아야 한다.** 사람에게는 등록과 동시에 자기 파티가 서고(`G-7`), 에이전트에는 서지 않는다.

## 6. 되돌리기

```bash
docker compose down          # 컨테이너만 내린다. 볼륨은 남는다
docker compose down -v       # 볼륨까지 지운다 — 데이터가 사라진다
```

**`-v`는 크레딧 원장을 지운다.** 원장은 추가 전용이라 되돌릴 방법이 없다 — 리허설 환경에서만 쓴다.

## 7. 아직 이 문서가 답하지 못하는 것

| | |
|---|---|
| **백업·복구** | `INFRA-3`이 PG18에서 재실증됐으나 **절차가 이 문서에 없다.** 배포 가이드 쪽에 있다 |
| **PostgreSQL 18 실측** | 시험 141건과 마이그레이션 23개는 **PG16에서만** 통과했다. compose는 18이고 **그 조합은 이 게이트가 처음 돈다** |
| **외부 노출** | 포트를 열지 않는다. 공개 경로는 `ADR-1`과 함께 정해진다 |
