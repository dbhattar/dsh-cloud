FROM node:24.23.0-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY --from=common . /common
# Usage database lives on a named volume; created here so the volume inherits node's ownership.
# /run/llm-admin holds the admin unix socket, on a volume shared only with the gateway.
RUN mkdir /data /run/llm-admin && chown node:node /data /run/llm-admin
USER node
ENV NODE_NO_WARNINGS=1 DATA_DIR=/data
EXPOSE 8081
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:8081/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/index.js"]
