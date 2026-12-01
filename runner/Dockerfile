# The only image that mounts the Docker socket. It runs as root to use it (see infra/README.md);
# its HTTP API is narrow and builds every container spec itself, so a compromised gateway cannot
# create privileged containers.
FROM node:24.22.3-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY --from=common . /common
ENV NODE_NO_WARNINGS=1
EXPOSE 8090
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:8090/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/index.js"]
