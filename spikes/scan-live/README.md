# Live check of the managed scan path

See [../../docs/research-artex.md](../../docs/research-artex.md#live-check-of-the-managed-scan-path-2026-12-23). `up.sh` brings up (or `--down` removes) the shared `spk-live-*` containers on the current Docker context; `live.mjs full|cancel` drives one scan with the real gateway scan code and a stand-in runner. Throwaway only: it refuses any name that is not `spk-live-*`.
