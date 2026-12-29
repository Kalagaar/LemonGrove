FROM node:24-alpine
WORKDIR /app
COPY package.json LICENSE.md ./
COPY src ./src
COPY web ./web
RUN mkdir data && chown node:node data
USER node
ENV NODE_ENV=production
VOLUME /app/data
EXPOSE 13400
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["node", "-e", "fetch('http://127.0.0.1:13400/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "src/main.ts", "/config/fleet.json"]
