# sandbox-artex

The image for the ARTEX kind of sandbox ([docs/research-artex.md](../docs/research-artex.md)). **Off unless the operator enables it** (`ENABLED_KINDS=artex`) and grants it to an account (`scripts/kinds.sh`). The registry entry and the sign-in bridge are built; the egress policy for scan targets is not. On a server the image is published by the `artex-image` workflow ([docs/deploy-images.md](../docs/deploy-images.md#the-artex-image)).

- `Dockerfile`: the published ARTEX image, pinned by digest, plus Debian's PostgreSQL and the supervisor. Runs as the unprivileged user 10001; the volumes mount at `/data/artex` (database files, ARTEX's keys, the database password) and `/app/data` (ARTEX's own data).
- `entrypoint.sh`: PID 1 of the sandbox. Starts PostgreSQL, waits for it, creates the `artex` database once, starts ARTEX, and ends the container when either ends; stops ARTEX first and then the database (`pg_ctl stop -m fast`). Tested with stubs in `tests/sandbox/artex-entrypoint.test.mjs`.
- ARTEX's own agent isolation is off in this image (`ARTEX_ALLOW_UNISOLATED=1`, `ARTEX_SANDBOX=off`): it needs root and capabilities a sandbox does not have, and the sandbox is the boundary instead. Its UI shows a "degraded" banner because of it. Read the doc before offering this to anyone.
- Build and check it with `scripts/artex-smoke.sh` (needs gVisor and about 20 GB; check `docker system df` first). The base image is about 8.8 GB and is licensed AGPL-3.0.
