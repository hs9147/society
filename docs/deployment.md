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
# 호스트에서 돈다 — 개발 의존성(tsx)이 필요하므로 컨테이너 안이 아니다.
# 처음 세우는 호스트라면 pnpm이 먼저 ERR_PNPM_IGNORED_BUILDS로 막힌다 — pnpm
# 신버전의 빌드 스크립트 승인 게이트다(Dockerfile이 --ignore-scripts로 우회하는
# 그 자리이고, 호스트 쪽 실행 경로는 그것을 거치지 않는다).
pnpm install --ignore-scripts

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
| 개발자 호스트 | ADC를 마운트한다 — `docker-compose.override.yml`(커밋하지 않는다, `.gitignore`에 있다), 내용은 아래 |

```yaml
# docker-compose.override.yml — 개발자 ADC 마운트, 커밋하지 않는다
services:
  api:
    volumes:
      - ${HOME}/.config/gcloud/application_default_credentials.json:/run/secrets/gcp.json:ro
    environment:
      GOOGLE_APPLICATION_CREDENTIALS: /run/secrets/gcp.json
```

## 2.5 slime 산출물 둘 — **없으면 화면이 조용히 빈다**

Hub는 계획을 스스로 짓지 않는다. slime `core`를 불러 짓고, 규칙 표도 slime이 낸
것을 읽는다(`docs/hub.md` §5.2·§8) — **정본은 slime에 남고 여기서는 산출물만 읽는다.**
사본을 지니면 정책이 두 곳에서 갈린다.

**둘 다 없어도 기동은 성공하고 §5의 검증 셋이 전부 통과한다.** 그것이 이 절이
생긴 이유다 — 2026-08-25 배포가 정확히 그 상태로 서 있었고, 채널이 열리고 메시지가
오갔으므로 아무도 몰랐다.

| 빠지면 | 무엇이 되나 |
|---|---|
| `SLIME_CORE_PATH` | **`slime.ui-plan`이 아예 안 나간다.** 메뉴와 메시지는 오는데 **무대가 빈다** |
| `SLIME_POLICY_PATH` | 계획은 나오는데 **`verdict`가 늘 `allow`다.** 렌더러는 `policyDecision.verdict`만 보므로 **고위험 행동이 확인 없이 눌린다** — `constraints.requiresConfirmation`은 거기까지 가지 않는다 |

### 만든다

slime 저장소가 필요하다. 이 저장소에는 산출물이 없다.

```bash
cd <slime>
./gradlew :core:jsNodeProductionLibraryDistribution   # core/build/dist/js/productionLibrary/
JAVA_HOME=<JDK 21> ./gradlew :core:compilePolicy      # core/build/policy/policy.compiled.json
```

> **`compilePolicy`는 `JAVA_HOME`을 21로 두고 돌린다.** 그 태스크가 Gradle 자신의
> JVM으로 실행되는데 클래스는 `jvmToolchain(21)`로 컴파일된다 — 17로 돌리면
> `UnsupportedClassVersionError`다. `-Porg.gradle.java.installations.paths`로는
> 안 된다(툴체인은 컴파일에만 걸린다).

### 싣는다

**디렉터리째 건다.** `slime-core.js`가 형제 파일들(`kotlin-kotlin-stdlib.js` 등)을
상대 경로로 부른다 — UMD 한 장만 걸면 로드가 실패하고, `planner.ts`가 던지지 않으므로
**계획이 없는 것과 구별되지 않는다.**

ADC와 같은 자리에 둔다(`docker-compose.override.yml`, 커밋하지 않는다).

```yaml
# docker-compose.override.yml — ADC 마운트와 같은 파일에 이어 쓴다
services:
  api:
    volumes:
      - <slime>/core/build/dist/js/productionLibrary:/srv/slime-core:ro
      - <slime>/core/build/policy:/srv/slime-policy:ro
```

`.env`에는 **컨테이너 안의 경로**를 적는다.

```bash
SLIME_CORE_PATH=/srv/slime-core/slime-core.js
SLIME_POLICY_PATH=/srv/slime-policy/policy.compiled.json
```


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

**아직 없으면** 자체 서명 발급자로 검증한다 — 다만 **`pnpm rehearsal`은 이 배포에서 돌리지 않는다.** 아래에 이유와 대신 할 것이 있다.

> ⛔ **`docker compose exec api node dist/bin/rehearsal.js`는 배포된 컨테이너에서 실패한다.** `INFRA-14`(2026-08-21)에서 실측했다 — `① … Task 왕복 — Directory에 연결되지 않은 신원이다`로 전부 떨어졌다.
>
> **원인은 프로세스가 둘이라는 것이다.** `rehearsal.ts`가 `docker compose exec`로 여는 것은 **컨테이너 안의 새 Node 프로세스**이고, 그 프로세스가 `process.env['OIDC_ISSUER']`를 자기 로컬 mock 발급자로 덮어써도 그건 **자기 자신의 환경**일 뿐이다. **3000번 포트에서 실제로 요청을 받는 것은 이미 떠 있는 메인 서버 프로세스(PID 1)**이고, 그 프로세스는 여전히 `.env`의 진짜 `OIDC_ISSUER`만 신뢰한다 — 리허설이 세운 mock 발급자의 키를 메인 서버는 알 길이 없다.
>
> `rehearsal.ts`의 `json()`이 `app.inject()`(Fastify 인메모리)를 쓰므로 겉보기엔 실제 서버를 안 거치는 것 같지만, **`buildServer()`가 만드는 것은 그 프로세스 안의 또 다른 서버 인스턴스**이고 배포된 메인 서버와는 별개다. 두 서버가 **같은 DB**에는 붙지만 **서로의 발급자 설정은 모른다** — `pnpm rehearsal`은 **로컬 개발**(서버를 아예 안 띄우고 이 스크립트 하나가 서버 역할까지 겸하는 상황)을 전제로 설계됐고, 이미 떠 있는 배포 컨테이너에 대고 돌리는 용도가 아니다.

**직접 확인한다** — 운영자 토큰으로 참여자를 등록하고 솔로 파티가 함께 섰는지 본다.

```bash
# 운영자 토큰은 실제 발급자(.env의 OIDC_ISSUER)가 서명한 것이어야 한다.
# chofam 발급자라면: cd <chofam>/functions && node scripts/kms-sign-token.js <OPERATOR_SUBJECTS의 값> society
TOKEN=<위 토큰>

docker compose exec api node -e "
fetch('http://127.0.0.1:3000/participants', {
  method: 'POST',
  headers: { authorization: 'Bearer $TOKEN', 'content-type': 'application/json' },
  body: JSON.stringify({ kind: 'person', displayName: '배포 검증' })
}).then(async r => { console.log(r.status); console.log(await r.text()) })
"

docker compose exec db psql -U society -d society -c \
  "select p.id, r.role_key, r.filled_by from party p join party_role r on r.party_id = p.id where r.role_key = 'solo'"
```

`POST /participants`가 `201`이고 방금 만든 참여자 id가 `filled_by`에 있으면 통과다.

**직접 확인하려면** 등록 뒤 DB를 본다.

```bash
docker compose exec db psql -U society -d society -c \
  "select p.id, r.role_key from party p join party_role r on r.party_id = p.id where r.role_key = 'solo'"
```

**참여자 수와 솔로 파티 수가 같아야 한다.** 사람에게는 등록과 동시에 자기 파티가 서고(`G-7`), 에이전트에는 서지 않는다.

### ④ Hub가 계획을 보내고, 정책 표가 실제로 판정한다

**①~③은 이 셋이 다 빠져도 통과한다.** 마이그레이션·`/health`·참여자 등록 어디에도
Hub가 없다 — 2026-08-25에 그래서 못 잡았다. 사용자가 실제로 보는 것은 여기부터다.

`sub`가 Directory에 연결된 토큰이 필요하다(③에서 만든 참여자에 `POST /identities`로 잇는다).

```bash
TOKEN=<그 토큰>

docker compose exec -T -e TK="$TOKEN" api node -e '
const ws = new WebSocket("ws://127.0.0.1:3000/channel", ["bearer", process.env.TK]);
ws.addEventListener("message", (e) => {
  const env = JSON.parse(e.data);
  if (env.type === "slime.channel.list")
    ws.send(JSON.stringify({ specversion: "1.0", id: "v", type: "slime.channel.select",
      source: "verify", data: { channelId: env.data.channels[0].channelId,
        deviceRef: "device:web.a", surface: "web" } }));
  if (env.type === "slime.ui-plan") {
    console.log(JSON.stringify(env.data.policyDecision));
    process.exit(0);
  }
});
setTimeout(() => { console.log("계획이 오지 않았다"); process.exit(1); }, 15000);
'
```

**둘 다 봐야 한다** — 계획이 온 것만으로는 절반이다.

| 보는 것 | 통과 | 아니면 |
|---|---|---|
| `slime.ui-plan`이 온다 | 왔다 | `SLIME_CORE_PATH`가 비었거나 마운트가 안 걸렸다 (§2.5) |
| `gateVersion` | `pol-chofam-1` 같은 **실제 표 이름** | `society/none`이면 `SLIME_POLICY_PATH`가 비었다 |

> **첫 계획은 느리다.** `core`가 156KB UMD라 콜드 로드가 붙는다 — 짧은 시한을
> 걸면 있는 것을 없다고 적는다.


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
| **외부 노출** | 포트를 열지 않는다. 공개 경로는 `ADR-1`과 함께 정해진다 |

**PostgreSQL 18 실측은 `INFRA-14`(§8)가 답했다** — 마이그레이션 24개(`ls migrations/*.sql`과 일치, 종전 "23개"는 낡은 수였다)가 빈 PG18 볼륨에서 그대로 적용됐다.

## 8. `INFRA-14` 실행 기록 — 2026-08-21

**빈 볼륨에서 이 문서만 보고 §5까지 갔다.** Mac mini 자체 호스팅.

```bash
docker compose down -v && rm -f .env docker-compose.override.yml
```

### 검증

| 절 | 결과 |
|---|---|
| §1 마이그레이션 | **24개 적용, `migrations/*.sql` 24개와 일치** — PG18에서 처음 실측했다 |
| §5① | `select count(*) from schema_migration` = `24` = 파일 수 |
| §5② | `{"status":"ok","db":true}` |
| §5③ | **직접 확인**(아래 이유로 리허설 대신) — `POST /participants` → `201`, 같은 트랜잭션에서 솔로 파티 생성 확인 |

### 문서 밖 명령 셋 — 전부 문서에 반영했다

| # | 무엇 | 원인 |
|---|---|---|
| ① | `pnpm install --ignore-scripts`를 §2 앞에 먼저 실행 | 처음 세우는 호스트라 `pnpm kms-wrap`이 `ERR_PNPM_IGNORED_BUILDS`로 막혔다. Dockerfile은 우회하는데 호스트 실행 경로는 그렇지 않았다 |
| ② | `docker-compose.override.yml`을 **직접 지어냄** | §0이 "마운트한다"고만 하고 **내용을 주지 않았다** — mentor 문서(`infra-1-deployment.md`)는 YAML을 그대로 싣는데 이 문서는 없었다 |
| ③ | **`pnpm rehearsal` 대신 직접 API 호출** | 문서가 "가장 짧은 길"이라 지목한 그 명령이 **배포된 컨테이너에서 구조적으로 실패한다** — 위 §5③ 각주에 원인을 남겼다. `Directory에 연결되지 않은 신원이다`로 전부 떨어지는 것을 실측했다 |

> **③이 가장 크다.** 문서가 권장한 검증 경로 자체가 이 배포 형태에서 작동하지 않는다는 것을 이 게이트가 찾았다 — mentor의 "아는 사람만 통과"·afo의 "만드는 절차가 없다"와 다른 세 번째 유형이다: **권장한 방법이 이 배포 형태와 안 맞는다.**

**셋 다 §2·§5③에 반영했다.** 재실행은 고친 문서로 돈다.

### 2회차 — **문서 밖 명령 0개. 합격**

고친 문서로 빈 볼륨에서 다시 돌았다.

| 1회차에 걸린 것 | 2회차 |
|---|---|
| ① `pnpm install --ignore-scripts` | §2에 먼저 적혀 있다 |
| ② override.yml 직접 지어냄 | §0의 YAML을 그대로 붙였다 |
| ③ 리허설이 실패 | §5③의 직접 확인 명령을 그대로 썼다 — `201`, `filled_by`가 그 id와 일치 |

검증도 1회차와 같았다 — 마이그레이션 `24=24` · `{"status":"ok","db":true}` · 참여자 등록 시 솔로 파티 동반.
