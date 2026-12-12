# fail2ban on the VPS: what it does, and the lockout that looked like "Connection refused"

`scripts/vps/setup.sh` installs and enables fail2ban ([vps-setup.md](vps-setup.md), `upgrades` phase). This page explains what it does for us and records the first lockout it caused on a real server (2026-12-11), because the symptom points away from the cause.

## Background

**Why it exists.** Any server with a public address is probed for SSH within minutes of coming online. Bots try common user names and passwords all day. While password logins are still on, every attempt reaches the password check (the first `sshd` log lines we saw on the new VPS were exactly this: "Invalid user ... Failed password ... authentication failure"). None succeeded, but they fill the log and give a weak password a chance. fail2ban reads the log, counts failures per source address, and blocks an address for a while once it fails too often.

**How it works.**

| Term | Meaning |
| --- | --- |
| jail | One watched service with its own rules. We use one jail, `sshd`. |
| filter | The patterns that count as a failure in that service's log (failed password, invalid user, ...). |
| `maxretry`, `findtime` | `maxretry` failures from one address within `findtime` get it banned. |
| `bantime` | How long the ban lasts, then fail2ban removes it. |
| action | What "ban" means on the host: a firewall rule against that address. |
| `ignoreip` | Addresses that are never banned. **We set none.** |

**Our settings** (written by `setup.sh` to `/etc/fail2ban/jail.d/dsh-cloud.local`, covered by `tests/scripts/vps-setup.test.mjs`):

```
[sshd]
enabled  = true
port     = <the port sshd uses, from `sshd -T`>
backend  = systemd      # read failures from the journal, not a log file
maxretry = 5
findtime = 10m
bantime  = 1h
```

So five failed logins within ten minutes from one address block that address for an hour.

**What a ban looks like from the banned side.** The default ban action rejects the packets instead of silently dropping them, so the client sees an immediate **`Connection refused`** and not a timeout. That is the confusing part: it looks like "sshd is not running" or "the port is closed", and it happens only to the banned address. Everyone else still connects, and the bots keep reaching sshd. A default-deny `ufw` behaves differently: it drops packets, and the client sees a timeout. A refusal on port 22 while sshd is listening is therefore worth a fail2ban check. (This is how the symptom matched; I did not read the host's action configuration, so "the default action rejects" is from fail2ban's documentation, not from this server.)

## The incident, 2026-12-11

- **Symptom.** From the owner's laptop: `ssh -i ~/.ssh/dsh-vps dsh@<VPS_IP>` printed `ssh: connect to host <VPS_IP> port 22: Connection refused`.
- **What we first suspected, and ruled out.** sshd not running: `systemctl status ssh` showed it active (it had restarted about two minutes before, which we first thought explained it, but retrying did not help). The firewall: the `sshd` log already showed bot connections arriving on port 22 from the internet, so the port was open, and a default-deny ufw produces timeouts, not refusals. The port: `ss` showed sshd listening on IPv4 and IPv6 (`setup.sh` takes the port from `sshd -T`, so a non-default `Port` would have been handled).
- **Cause.** The laptop's public address was in fail2ban's banned list for the `sshd` jail. The owner removed it from the list in the server's web console and could log in again.
- **Verified:** the owner saw their own address in the banned list, and removing it fixed the connection. **Not verified:** *why* it was banned. The likely reasons are failed attempts before the key was in place, such as logins as `dsh` before that user existed or before its key was installed, or a wrong or missing `-i`, five of which within ten minutes are enough. Nobody read the fail2ban log at the time. The commands below would show it; check them if it happens again.

## What to do when SSH says "Connection refused"

You need the provider's **web console**, since SSH itself is what is blocked. Run as root:

```sh
fail2ban-client status sshd                 # "Banned IP list" shows who is blocked now
fail2ban-client set sshd unbanip <address>  # remove one address; then retry ssh
```

Find your laptop's public address with `curl -4 ifconfig.me` on the laptop. To see why an address was banned:

```sh
grep -E 'Found|Ban ' /var/log/fail2ban.log* | grep <address>   # if it logs to a file
journalctl -u fail2ban --since "2 hours ago" | grep <address>  # if it logs to the journal
journalctl -u ssh --since "2 hours ago" | grep <address>       # the failures it counted
```

These commands come from fail2ban's documentation and the unit names on Ubuntu; they were run on this host only as far as the first two lines (the owner's unban).

Also check:

- The user and key exist: `ls -l /home/dsh/.ssh/authorized_keys`, and compare it with `~/.ssh/dsh-vps.pub` on the laptop.
- You use the key explicitly: `ssh -i ~/.ssh/dsh-vps dsh@<VPS_IP>`. If an agent offers several keys first, each can count as a failure. `-o IdentitiesOnly=yes` stops that.
- If you are locked out and have no console, a ban ends by itself after `bantime` (one hour here). Do not keep retrying with a key you are unsure of: once the ban ends, five more failures start another one.

## Known gaps and options (not changed here)

- **No `ignoreip`.** Our own address is not exempt. That is deliberate for now, because a home or office address changes and an exemption must be kept current (a stale entry would exempt a stranger). The alternative, if lockouts recur, is to add the operator's fixed address or a VPN or Tailscale range to `ignoreip` in the jail file. That is a behaviour change to `setup.sh` and needs a test in `tests/scripts/vps-setup.test.mjs`, so it is a separate pull request.
- **A bad key is the likeliest way to ban yourself.** Once key login works, `setup.sh --only ssh --harden-ssh` turns off password logins ([deploy-first-vps.md](deploy-first-vps.md), step on hardening SSH). The bots then fail at the authentication method and no longer reach a password prompt. fail2ban still counts those failures, so it stays useful, but your own mistakes also still count.
- **Persistence across restarts is unverified.** fail2ban keeps bans in its own database, so a ban normally survives a restart of the service until it expires. I did not test that here.
- **Only the SSH jail exists.** Nothing watches Caddy or the gateway's sign-in; abuse limits there are the gateway's job ([security-review.md](security-review.md)).

## Related

- [deploy-first-vps.md](deploy-first-vps.md), section "If something goes wrong": the lockout rows.
- [vps-setup.md](vps-setup.md): what `setup.sh` installs, including this jail.
