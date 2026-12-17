# Visitor analytics

Added 2026-12-16. The gateway can report page views to **Google Analytics 4**, the same kind of tag the marketing site and the other product use (the measurement id is the one from the product's property, so the numbers roll up there). It is **off unless `GA_MEASUREMENT_ID` is set** in `.env`.

## Turn it on

1. Put the measurement id in the server's `.env`: `GA_MEASUREMENT_ID=G-XXXXXXXXXX` (the id is public: it is in the page source of any site that uses it, so it is not a secret).
2. Deploy (the compose file passes it to the gateway), or `scripts/restart.sh` on a server that already has the new image.
3. In GA, Realtime shows a visit within a minute. Turn it off by emptying the value.

A value that is not shaped like `G-` plus 4 to 20 capitals and digits stops the gateway at start with a message, because the value is written into pages.

## What is measured

One `page_view` per page load on the **sign-in** (and sign-up), **waitlist**, **dashboard** (all sandboxes) and **workspace** (the outer page with the account bar) pages. Code: `gateway/web/src/analytics.ts`; the gateway embeds the id (`gateway/src/pages.js`).

Not measured, on purpose:

| Where | Why |
| --- | --- |
| Reset, notice, launching, feedback, forgot and admin pages | They show tokens, mail content or account data; the tag is not even loaded there. |
| Inside the workspace frame (the harness, ARTEX) | The tag runs only in the outer page. Nothing a person types or a model answers can reach it. |
| The query string and fragment of every address | Sign-in links carry invite codes and return paths. The page location sent is origin plus path only. |
| Numbers in paths | Replaced by `:id`, so a sandbox or account id is never sent. |
| The referrer, the account address, any user id | Not set. |
| Ads features (Google signals, ad personalisation) | Switched off. |
| Browsers sending **Do Not Track** or **Global Privacy Control** | The tag is not loaded at all. |

Page views alone cannot say who someone is, but Google's own cookies (`_ga`) are set in the browser and Google sees the visitor's address and browser, as on any site using GA.

## Decisions and trade-offs

- **Opt-in by configuration**, not a default: development, tests and any self-hosted copy send nothing.
- **No custom events yet** (sign-ups, sandboxes created). Page views answer "who visits"; events can be added where the server already audits the action, and should carry no names or ids.
- **A third-party script runs in the gateway's origin** on the pages above. It cannot read the session cookie (`HttpOnly`), and the gateway's write routes check `Origin`, but a compromised tag could still read or alter the page it is on, which is why it is kept off the pages that show secrets or account data. Loading it cannot be pinned with a subresource hash (Google serves a changing file). If a Content-Security-Policy with `script-src` is added later, it must allow `https://www.googletagmanager.com` and `https://www.google-analytics.com`, and `connect-src` the latter.
- **No consent banner.** Visitors in the EU, the UK and some other places may need to agree before analytics cookies are set. That is a legal question for the owner, not something checked here. The honest options are a consent prompt before `startAnalytics` runs, or switching to a cookie-less tool; the id is off by default so nothing changes until the owner decides.
- The page module holds the id for the process (a gateway sets it at start), so two gateways with different ids in one process would share the last one. Not a production case; the browser test starts its gateways one after the other.

## Verified, and not

- **Verified (this change):** `tests/gateway/analytics.test.mjs` (config validation, which pages carry the id) and `tests/ui/analytics.test.mjs` (real Chromium, Google's script replaced by an empty stub: the data layer content, secrets in the query string and fragment never sent, no account address, opt-out signals, no tag on the reset page). Each fails when its defence is removed (checked by showing the page list check off and by sending the full address).
- **Not verified:** a real hit reaching GA (needs the real id on the live site; Realtime is the check), behaviour with an ad blocker (the tag is simply blocked and the pages still work, read in the code, not tried), Safari and Firefox.
- **Open:** the consent question above; events; whether the marketing site's property should be separate from the product's.

Related: [production-config.md](production-config.md), [security-review.md](security-review.md), [../gateway/README.md](../gateway/README.md).
