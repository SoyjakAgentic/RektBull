FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY migrations ./migrations
COPY migrations-signer ./migrations-signer
COPY public ./public
COPY deploy/public-settings.json ./deploy/public-settings.json
USER node
EXPOSE 8080
CMD ["node", "src/server.js"]
