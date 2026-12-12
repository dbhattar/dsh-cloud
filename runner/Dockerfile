# The only image that mounts the Docker socket. It runs as root to use it (see infra/README.md);
# its HTTP API is narrow and builds every container spec itself, so a compromised gateway cannot
# create privileged containers.
FROM node:24.23.0-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY --from=common . /common
ENV NODE_NO_WARNINGS=1
EXPOSE 8090
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:8090/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/index.js"]
