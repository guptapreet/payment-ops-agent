FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PUBLIC_DEMO=1 DATA_DIR=/data
# /data holds the database. Without a disk mounted there it is empty again after each restart, which is fine for the demo.
RUN mkdir /data && chown node:node /data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY db ./db
COPY public ./public
USER node
EXPOSE 3020
# node directly, not "npm start": npm would not pass the stop signal on properly.
CMD ["node", "dist/server.js"]
