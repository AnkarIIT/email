# syntax=docker/dockerfile:1
# mailkey sidecar image — `docker build -t mailkey .` then:
#   docker run -p 8787:8787 --env-file .env mailkey
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
EXPOSE 8787
USER node
CMD ["node", "dist/bin/mailkey.js", "serve"]
