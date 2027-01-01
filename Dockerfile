# ---- 构建阶段 ----
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund

COPY . .
ENV DOCKER_BUILD=1
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# ---- 运行阶段 ----
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=8080
ENV HOSTNAME=0.0.0.0

# 投屏 HLS 转封装（MPEG-TS）依赖 ffmpeg；仅运行阶段需要
RUN apk add --no-cache ffmpeg

# 非 root 用户
RUN addgroup -S nodejs && adduser -S nextjs -G nodejs

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

# 预创建共享网盘数据目录并归属 nextjs，确保挂载命名卷后非 root 用户可写
RUN mkdir -p /app/.libretv-data && chown nextjs:nodejs /app/.libretv-data

USER nextjs

EXPOSE 8080
CMD ["node", "server.js"]
