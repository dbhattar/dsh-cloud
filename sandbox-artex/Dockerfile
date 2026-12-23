# The ARTEX sandbox image (docs/research-artex.md, option B): the published ARTEX image, unchanged, plus PostgreSQL and a supervisor, so
# one sandbox is one container. Pinned by digest like every other base (scripts/pin-images.sh). The base image is large (about 8.8 GB:
# it carries the scanning tools); this layer adds the database only.
FROM ghcr.io/baarai/artex:0.7.2@sha256:0ce5e399e215a98cc071cca93f26eeb44fbcf2636aad65e6566e7b35770e3dae
USER root
# Debian's own PostgreSQL (the base image is Debian bookworm), without the cluster its package would create: the supervisor makes the
# database on the sandbox's volume at first start. The release ARTEX documents is 16; bookworm ships 15 (see the doc for what was checked).
RUN mkdir -p /etc/postgresql-common && printf 'create_main_cluster = false\n' > /etc/postgresql-common/createcluster.conf \
 && apt-get update -qq && apt-get install -y -qq --no-install-recommends postgresql-15 postgresql-client-15 \
 && rm -rf /var/lib/apt/lists/*
COPY --chmod=0755 entrypoint.sh /usr/local/bin/artex-sandbox-entrypoint.sh
# The two volumes a sandbox mounts: the supervisor's state (database files, ARTEX's keys) at /data/artex, and ARTEX's own data at /app/data.
# A new named volume takes its owner from the image's directory, so both must belong to the unprivileged user or ARTEX cannot write to them.
RUN mkdir -p /data/artex /app/data && chown 10001:10001 /data/artex /app/data
# ARTEX's own agent isolation needs root and capabilities a sandbox does not have; this kind runs unprivileged inside the sandbox
# boundary and says so (ARTEX_ALLOW_UNISOLATED, ARTEX_SANDBOX=off). Its UI shows a "degraded" banner because of it. The update check is off.
ENV ARTEX_SANDBOX=off ARTEX_ALLOW_UNISOLATED=1 ARTEX_UPDATE_CHECK=0 HOME=/tmp
USER 10001:10001
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/artex-sandbox-entrypoint.sh"]
