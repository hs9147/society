FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
# --ignore-scripts: pnpm(신버전)의 빌드 스크립트 승인 게이트가 esbuild(tsx의 전이
# 의존성)에서 비대화형으로 막힌다(ERR_PNPM_IGNORED_BUILDS). 이 스테이지는 tsc만
# 돌리므로 esbuild의 네이티브 바이너리가 필요 없다 — 안전하게 건너뛴다.
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY --from=build /app/dist ./dist
# migrate.ts가 런타임에 `dist/../migrations`(= /app/migrations)를 읽는다 — 산출물이
# 아니라 SQL 원본이라 build 스테이지에 없다. 여기서 직접 복사한다.
COPY migrations ./migrations
USER node
CMD ["node", "dist/index.js"]
