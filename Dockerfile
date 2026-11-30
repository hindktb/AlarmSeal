FROM node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY database ./database
COPY node-red ./node-red
RUN mkdir .runtime && chown node:node .runtime
USER node
CMD ["npm", "run", "server"]
