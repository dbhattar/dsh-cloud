# UI refresh

Started 2026-12-15. Scope chosen by the owner: every page the gateway serves (sign-in and recovery, the all-sandboxes page, the workspace shell, the admin pages), a refresh of the current look rather than a new identity, responsive down to phone width. The app inside the frame (the harness, ARTEX) is not ours to restyle.

## How to look at it

`node tests/ui/tour.mjs OUTDIR [--only login,grid] [--widths 1280,390] [--themes light,dark]` starts a gateway in this process with seeded data (an admin, sandboxes of two kinds, audit rows) and photographs every page. It asserts nothing except "no script errors"; it is the answer to `AGENTS.md` ("anything a user sees needs a look in a real browser") for a change that touches many pages. Skipped with a message when Playwright is missing.

## Baseline, from the tour before any change (Chrome for Testing, light, 1280 and 390 px)

- Sign-in page: both forms stacked, so a person who only wants to sign in sees a second form below it.
- All-sandboxes page: plain outlined cards, the create action is a dashed tile at the end of the grid, Rename and Delete sit loose under each card.
- Workspace shell on a phone: the sandbox switcher's panel runs off the right edge of the screen; the bar wraps the brand onto two lines.
- Admin on a phone: the page is wider than the screen (503 px of content at 390 px): the bar, the section tabs and the tables do not fit.

## Steps (one pull request each)

1. **Foundation, sign-in pages, all-sandboxes page** (this one). Layout tokens in `styles/global.css` (`--gw-shadow-*`, `--gw-ease`, `--gw-touch`; colours stay the design platform's `--dsw-alias-*`, so the pages match the app in the frame and the dark/light switch keeps working); softer buttons and inputs with focus rings, a 44 px touch target on touch screens, reduced motion respected; a `Chip`; the auth card with a subtitle and a background wash; **Sign in and Create account as tabs** (one form at a time; the server still opens the right one first: an invite link or a failed sign-up opens Create account); the all-sandboxes page with a title row (count, "one runs at a time"), a primary New sandbox button, cards with an avatar, kind, state and storage, hover lift, one column on a phone.
2. **Workspace shell** (started in the same branch): the top bar now has the brand (icon only on a phone), the sandbox switcher, a **Dashboard** link (the all-sandboxes page) on the right with the usage chip (short form on a phone) and an **account menu** (initial in a circle) holding the address, Dashboard on a phone, Admin for admins, and Sign out. The switcher panel stays on screen at phone width. New sandbox, Rename and Delete on the grid are **dialogs** (`Modal.tsx`), because the in-grid form pushed the cards around. The welcome and feedback dialogs followed (see "Welcome and feedback dialogs" below).
3. **Admin pages** (done): the same 48 px bar as the workspace (brand, Admin badge, "Back to my workspace", account menu; on a phone the back link moves into the menu). The section list is a sticky sidebar on a desktop and a horizontally scrolling row on a phone; the page grid uses `align-content: start` so the title sits right under it (without that the rows stretched to the screen height and left a large gap). Tables scroll inside themselves, so the page never scrolls sideways. Tiles, policy and feedback cards, buttons, inputs and chips share the radius, shadow and touch-size tokens of the other pages. Not verified: real devices, screen readers.

## Decisions and what they cost

- Tabs hide the other form, so anything that finds the sign-up form on a sign-in page has to click the tab first (`tests/ui/recovery.test.mjs` does for the waitlist link). A person who has no invite finds "Join the waitlist" under Create account, not on the sign-in tab.
- The create form moved from a dashed tile to the New sandbox button in the title row, with the form appearing as the first card. At the sandbox limit the button is disabled and the page says why.

## Not done / not verified

Real devices (the phone width is a 390 px Chrome viewport, not a phone). Keyboard-only use beyond what the existing tests cover. Screen-reader output. The harness's own pages inside the frame.

## Welcome and feedback dialogs (2026-12-16)

Looked at in the tour (`--only shell,welcome,feedback-dialog`, 390 px and 1280 px, light and dark) and fixed:

- **Welcome** now uses the shared `Modal` (`wide`, and `dismissOnOutsideClick={false}` so a stray tap does not count as "seen it"; only Got it and Escape close it). On a phone it is a bottom sheet like the other dialogs, the text scrolls behind a sticky Got it button that is a 44 px touch target, with the safe-area inset, and `Tab` stays inside it and focus goes back when it closes (all of which the old hand-built dialog lacked).
- **Feedback** (the harness's feedback form, shown in a frame by the shell): its overlay had **no z-index**, so the switcher panel and the account menu were drawn **over** the form. It is now above the bar and its panels (z-index 50 like the other dialogs), a bottom sheet on a phone that follows the visible height (`dvh`, so the keyboard does not push it off), and its close button is 44 px there.
- **A real bug found on the way:** the switcher panel, the usage panel and the account menu stayed open after a click inside the workspace frame, because that click never reaches the shell's document. They now close when the window loses focus (focus moved into the frame) and when the shell opens the feedback form (`DISMISS_POPUPS` event).
- **Checked:** `tests/ui/layout.test.mjs` (a new test at 360 and 390 px: both dialogs inside the screen, Got it reachable and 40 px or more, a tap outside does not dismiss the welcome, Escape does, the feedback sheet on the bottom edge above the bar, the switcher closed when it opens, a touch-size close button); the panel-closing assertion fails when the dispatch is removed. **Not checked:** a real phone keyboard, real devices, screen readers.

## One theme with vid2doc (2026-12-16)

The workspace now uses the Framewrite look of the vid2doc marketing site and app: indigo accent, near-black ink, **Inter** for text and **Bricolage Grotesque** for headings and the wordmark ("Framewrite **Workspace**", the second word in the accent). The values live in one file, `gateway/web/src/styles/framewrite.css`, which overrides the design-platform tokens (`--dsw-alias-*`) on `body` and `body[data-ds-dark-theme]`; `design-platform.css` itself is not edited, so it can still be synced from the harness.

| Token | Light | Dark |
| --- | --- | --- |
| Accent (buttons, links, selected) | #5b4fe9 (hover #4a3fd1, soft #eeecfc) | #9c90ff (hover #b3a9ff, soft #28223d) |
| Page / cards | #fff / #fbfbfe | #121016 / #17151d, #1c1a24 |
| Text, secondary, tertiary | #14131a, #4b4a58, #6a6977 | #f4f3f8, #c3c1d0, #a7a5b4 |
| Lines | #e4e3ed, #d3d1e0 | #322f3d, #433f52 |
| Error, success, warning | #b3141f, #1f7a4d, #9c631a | tuned for the dark ground |

- **Contrast is a test** (`tests/gateway/theme-contrast.test.mjs`): body text 7:1 or more, every other text pair 4.5:1 or more (links on white 5.6:1, dark 7.1:1), in both themes. Checked to fail: a pale tertiary colour makes it fail.
- **Fonts** come from `@fontsource/inter` and `@fontsource/bricolage-grotesque` (OFL-1.1, latin subset only, weights 400/500/600 and 600/700), bundled and served by the gateway, so no request goes to a font CDN.
- **The harness in the workspace frame** gets the same palette and font: the shell passes the theme CSS (`framewrite.css?inline`) to `curate()`, which adds it to the frame's style element. `curate.ts` does not import CSS itself because the unit tests evaluate it as plain TypeScript.
- **Checked:** `tests/ui/theme.test.mjs` in Chrome for Testing: the sign-in button is rgb(91,79,233) in light and rgb(156,144,255) in dark, Inter and Bricolage are actually loaded (`document.fonts.check`), and a stand-in harness page in the frame shows the accent and Inter after curation. The tour screenshots (login, grid, shell, admin, welcome; light and dark; 1280 and 390 px) were viewed.
- **Not verified:** the real harness UI in the frame (the test uses a stand-in that reads the same tokens; harness parts that hard-code colours instead of tokens will keep theirs), real devices, screen readers.
