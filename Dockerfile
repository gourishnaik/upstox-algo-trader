FROM node:24-alpine AS deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY nest-cli.json tsconfig.json tsconfig.build.json ./

# Dev target: src/ and public/ are bind-mounted by compose.yaml
FROM deps AS dev
RUN mkdir -p /app/data
EXPOSE 4300
CMD ["npm", "run", "start:dev"]

FROM deps AS build
COPY src ./src
RUN npm run build

FROM node:24-alpine AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY public ./public

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 4300
CMD ["npm", "run", "start:prod"]
