# Testing Tailscale reachability with a throwaway web app

Written 2026-12-01. Purpose: find out whether Tailscale really lets a connection arrive from outside, without exposing the gateway or anything else of this project. [`scripts/tailscale-hello.sh`](../scripts/tailscale-hello.sh) runs a tiny app ([`scripts/tailscale-hello-server.mjs`](../scripts/tailscale-hello-server.mjs)) and publishes it with Tailscale. The app answers fixed text, listens on `127.0.0.1` only, echoes nothing from a request and logs only the method, path and status.

## Two modes

| Command | Who can reach it | Tailscale command |
| --- | --- | --- |
| `scripts/tailscale-hello.sh up` | devices signed in to your tailnet | `tailscale serve --bg PORT` |
| `scripts/tailscale-hello.sh up --funnel` | **the whole internet** | `tailscale funnel --bg PORT` |

Start with the first to check the plumbing (the name resolves, the certificate works, the app answers). Then use `--funnel` for the internet test. The default port is 8088 (`--port` or `TAILSCALE_HELLO_PORT`).

## Once per tailnet (admin console, needed for `--funnel`)

1. DNS: turn on **MagicDNS** and **HTTPS Certificates**.
2. Allow **Funnel** for this node. Running `tailscale funnel` without it fails with a message that holds a link to enable it (the script shows that message), or add the `funnel` attribute to the access policy yourself.
3. Funnel only listens on ports 443, 8443 and 10000; the script uses 443 (the default).

On 2026-11-30 this Mac's tailnet showed **no certificate domains and no Funnel capability**, so step 1 and 2 are not done yet.

## Run it

```
scripts/tailscale-hello.sh up --funnel      # prints the address, e.g. https://<machine>.<tailnet>.ts.net/
```

Then, from a device that is **not on your tailnet** (a phone on cellular with Tailscale turned off), open that address or run `curl -sS -m 10 https://<address>/`. Success is HTTP 200 with:

```
tailscale test ok
run id: 1a2b3c4d
started: 2026-12-01T...
```

The `run id` changes on every start, so it proves the answer came from this run. Testing from inside your own network proves little (a router often cannot loop back to its public address, a device on your tailnet reaches the app by serve's route, not through Funnel, and **the machine that runs the app may not be able to reach its own Tailscale address at all**, see the table below). `scripts/tailscale-hello.sh status` shows the app and what Tailscale publishes; `down` stops both.

## What `up` and `down` do and refuse

- `up` refuses when the node is not connected, has no tailnet name, or **already publishes something** through serve or funnel (it will not overwrite your configuration; `--force` replaces it).
- If the app cannot start (port taken) or the `tailscale` command fails, it stops the app again and shows the message.
- `down` resets the node's **whole** serve and funnel configuration, but only when this script started the publishing (state under `$TMPDIR/dsh-tailscale-hello`); with nothing of its own it leaves the node alone (`--force` resets regardless).

## If it does not work

| Symptom | Likely cause |
| --- | --- |
| `up --funnel` prints "Funnel is not enabled…" with a link | The funnel attribute or HTTPS certificates are not enabled (admin console, above). |
| The name does not resolve from outside | MagicDNS or the node's public DNS record is not ready; it can take a few minutes after the first publish. |
| `ERR_CONNECTION_RESET` in a browser **on the machine that runs the app**, while `tailscale funnel status` says "Funnel on" | Measured 2026-12-01 (macOS, Tailscale 1.104.7): the name resolved to this machine's **own** Tailscale address and a connection to it was reset (IPv4 reset, IPv6 timed out), while connecting to the **public** addresses of the same name (`dig +short @1.1.1.1 <name>`, here two addresses outside 100.64.0.0/10) returned HTTP 200 with the app's text. So the internet path worked and only the machine's connection to itself failed. Test the real path with `curl --resolve <name>:443:<public ip> https://<name>/`, or from a device off your tailnet. Why the machine cannot reach its own listener was **not** determined (a program listening on `*:443`, here Lima's forward of the development stack, is one candidate; trying `tailscale funnel --https=8443` would tell). |
| It works from your laptop but not from the phone | The phone is still on your tailnet (turn Tailscale off), or the first certificate is still being issued. |
| `app did not answer on 127.0.0.1:PORT` | Another program holds the port; choose `--port`. See the log path in the message. |

## What was checked

- **Tests, no Tailscale needed** ([`tests/scripts/tailscale-hello.test.mjs`](../tests/scripts/tailscale-hello.test.mjs), 6 tests): the real server and the real script against a stub `tailscale`: fixed answers, 404 and 405, nothing echoed, loopback only (the port is closed on the machine's other address), the refusals above, serve versus funnel commands, the printed address (the node's own name, not a peer's, trailing dot removed), `down` resetting and stopping, a failing funnel command stopping the app, usage errors. Each of five deliberate breakages of the code (listening on all interfaces, no guard against an existing configuration, `down` not stopping the app, a failed publish leaving the app running, taking a peer's name) made a test fail.
- **This machine's Tailscale** ([`tests/tailscale/tailscale.test.mjs`](../tests/tailscale/tailscale.test.mjs), `tests/run.sh tailscale`): the CLI is present, the node is connected, it has a tailnet name and an address in 100.64.0.0/10. Run on this Mac (Tailscale 1.104.7).

## Not verified

- **No real `tailscale serve` or `funnel` has been run by this script.** The stub reproduces the CLI's documented commands and messages, not its behaviour; `serve --bg` and `funnel --bg` syntax was read from `tailscale funnel --help` and `serve --help` of 1.104.7. The first real run may show something the stub did not (the "No serve config" text that `up` matches on was seen in the real CLI's output on this Mac, which `status` also ran against; only the publishing commands were not run).
- That a device **outside your network** reaches the address. What was seen (2026-12-01, one run, see the table above): the public Funnel addresses of the name, contacted from the machine itself over the internet, answered 200 with the app's text on both addresses; the browser on the same machine got a reset. A phone on cellular has not been tried.
- Other platforms: only macOS with the standalone app's CLI was seen. On Linux the same CLI applies, but nothing was run there.
