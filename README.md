# DoorStep Portal

DoorStep builds mobile "tap tag" landing pages (for NFC tags and QR codes) and keeps them live on a church's
website. This repo has the visual page editor and the client portal around it, hosted on Cloudflare Pages
at `doorstep.camdengoff.com`.

Bethany First Church's original editor setup lives in the public repo
`camdengoff/TapDot-Code-Editor-`, which stays as it is so their Squarespace code block keeps working.

## Try the editor on its own

Open `index.html` in a browser. Projects save in that browser, and Copy HTML gives a paste-ready block.

## Client portal (doorstep.camdengoff.com/app/)

The portal gives each church an account: its staff sign in, keep their pages online (not just in one
browser), and publish them. A church pastes one code block into Squarespace per page, once; after that,
every Publish updates the live page.

- **Sign-in:** email and password, or Sign in with Google. Nobody can sign up on their own: an admin or a
  church owner adds their email, then copies them a one-time password link (also used for resets). Google
  sign-in works for anyone who has been added, with no link.
- **Roles:** admins manage every church. Main admins are set in `ADMIN_EMAILS`; a main admin can make
  more admins on the Admin screen (D1 `admins`), who can do everything except manage admins or change
  another admin's account. In a church, owners add and remove people; editors create, edit and publish
  pages; Stats only members see tap stats.
- **Admin sign-in:** admins sign in on the same page as everyone (`/app/login.html`; the old `/admin/` address
  redirects there). After an admin's password or Google, the page asks for a 6-digit code from an authenticator app
  (or a one-time recovery code) before admin powers start (`server/adminauth.js`); an admin who is also in a church
  can skip the code and just sign in to their churches. Codes can't be reused; failed tries are limited (5 per email
  per 30 minutes, 10 per IP address per hour) and listed on the Activity tab; admin sessions (cookie `td_admin`,
  SameSite=Strict) end after 30 idle minutes or 8 hours. Adding the authenticator the first time needs Google (main
  admins), the `SETUP_KEY` secret (main admins), or a one-time setup code a main admin makes for that admin. Making
  or removing admins and resetting someone's authenticator also need a fresh code.
- **Admin screen (admins):** 🛡 Admin in the portal's top bar (`/app/#admin`, API in `server/admin.js`).
  People: every account with its churches, roles, sign-in methods and last sign-in; search and filter;
  add a person (to a church and/or as admin, with a password link); per person: password link (reset),
  sign out everywhere, remove password, unlink Google, rename, change email, add to / remove from
  churches and change roles, make or remove admin, turn the account off (can't sign in, access kept) or
  delete it. Churches: counts of pages, live pages, people, last edit and publish. Activity: sign-ins and
  every change to people, roles, churches and pages (D1 `audit`, kept a year). Main admins can't be
  turned off or changed from here, so nobody gets locked out.
- **Pages:** the editor opens at `/app/editor?church=…&page=…` and autosaves to the account. Visitors see
  only what was last published. If two people edit at once, the second save asks whose version to keep.
- **Live pages:** `/p/<church>/<page>` is the published HTML the code block loads (via `/embed.js`), and
  `/view/<church>/<page>` is the same page on its own, handy for QR codes and tap tags.
- **QR codes:** ⊞ QR codes in a church's bottom bar (or a page's ••• → QR code) makes static QR codes in the
  browser: a page's live link, any web address, email, phone or text, with hex colors, dot/corner shapes, border,
  an optional center logo (switches to error correction H) and a built-in scan check (jsQR from jsDelivr). Downloads
  PNG (any size) or SVG, or copies the picture. Nothing is stored on the server; the look is remembered per church in
  the browser (localStorage `doorstep-qr-<church>`). Encoder: `portal/qrcode-lib.js` (qrcode-generator 1.4.4, MIT),
  drawing in `portal/qr.js`.
- **Claude connector (MCP):** `/mcp` is a remote MCP server (Streamable HTTP, plain JSON replies; `server/mcp.js`)
  so people can connect Claude (Settings → Connectors → Add custom connector → `https://doorstep.camdengoff.com/mcp`)
  and have it list churches and pages, read and edit drafts, make pages, publish and read tap stats. Sign-in is a
  small OAuth 2.1 server (`server/oauth.js`: `/.well-known/oauth-protected-resource`,
  `/.well-known/oauth-authorization-server`, `/oauth/register|authorize|token|revoke`, PKCE S256, rotating refresh
  tokens, hashes only in D1 `oauth_*`). Only Claude's callback (claude.ai/claude.com) and loopback addresses
  (Claude Code) can register. The Allow screen needs the regular church sign-in, so apps get member roles only:
  stats-only stays stats only. An admin who signs in with their authenticator code on the way connects with admin access: that connection reaches every church's pages (D1 `oauth_admin_grants`, 14-day refresh, re-checked on every call), but the Admin screen, connect card answers, people and deleting never go through it.
  Edits run through the editor's own `TD.normalize`, and publishing uses `TD.render` (`server/td.js`). People see
  and disconnect apps under Account → Connected apps; password changes, sign out everywhere and turning an account
  off disconnect them too. Help article: `help/articles/claude-connector.html`.
- **Templates (admins):** 🧩 Templates in the portal's top bar lists the starting points churches see on
  + New page. Edit one in the editor (`/app/editor?tpl=<id>`, no publishing), rename it, add a description,
  hide or show it, reorder, duplicate, delete, or make a new one (blank, a copy, or any church page via
  its ••• menu → Save as template). Stored in D1 `templates` and KV `template:<id>`. The first visit
  saves the editor's built-in starters there; until then the built-in ones are offered.
- **Tap stats:** each page card shows visits this week, button taps and a 14-day chart; click it for 7, 30,
  90 or 365 days and a list of which buttons people tapped. Live pages send a beacon to `/api/track`; a
  visit counts once per browser tab every 30 minutes. Only daily counts per page and button label are kept
  (D1 table `stats`, about 400 days), with no cookies and nothing about the visitor. The Activity log under
  the stats lists each visit and tap with its time for any day (D1 table `events`, kept 90 days), with taps
  grouped under their visit by a random per-tab id.
- **Stats link (for churches you edit for):** owners and admins click 📊 Share stats on a church to make a
  link to a read-only page (`/app/stats#<code>`) with only that church's tap stats: totals, a chart, each
  page's visits and top buttons, and the details/activity log. No sign-in, nothing can be edited. A
  checkbox also shows connect card answers. New link replaces the old one; Turn off stops it (D1 `shares`).
- **Photo and PDF viewer:** any button or link can "Show a photo or PDF (full screen)", with optional pill
  buttons pinned along the bottom of the viewer. In the portal the file is uploaded to `/api/files/<church>`
  and kept in KV as `file:<church>/<id>` (up to 20 MB, JPG/PNG/GIF/WebP/PDF), served publicly at
  `/f/<church>/<id>`, so it doesn't slow down the page itself. PDFs are drawn with PDF.js from cdnjs the
  first time one opens. Outside the portal the file is saved inside the page (up to 4 MB). On upload (or
  🔍 Find links) the editor reads links, web/email addresses and QR codes in the file (PDF.js, jsQR, and
  Tesseract.js to read text in photos and scanned PDFs) and adds them as buttons named after the words next
  to them ("Email Pastor Thaddeus", "Serve"). On a PDF each button shows only on its own page.
- **Connect card:** a form block (name, email, phone, pick-one, checkboxes, long answers). On pages published
  from the portal, answers go to `/api/form/<church>/<page>` and show on the page card as "connect card
  answers", with a download for Excel. Spam is slowed by a hidden field, a minimum fill time and 5 sends per
  visitor every 10 minutes. Email is hidden in the editor for now (`TD.FORM_EMAIL = false` in
  `editor/schema.js`); to turn it on and also email answers to the addresses set on the block, add `RESEND_API_KEY`
  (Secret) and `MAIL_FROM` (Text, e.g. `DoorStep <forms@camdengoff.com>`, on a domain verified at resend.com).

### One-time setup in Cloudflare

1. Workers & Pages → Create → Pages → Connect to Git, and pick this repo. Build command
   `node tools/build.js`, build output directory `dist`. Pages picks up the `functions/` folder (the API)
   by itself, and every push to `main` redeploys.

2. Storage & Databases → D1 → Create database (e.g. `tapdot-portal`). The tables are created on first use.
3. Storage & Databases → KV → Create namespace (e.g. `tapdot-pages`).
4. Pages project → Settings → Bindings: add the D1 database as `DB` and the KV namespace as `PAGES`.
5. Pages project → Settings → Variables and secrets (Production):
   - `ADMIN_EMAILS`: your email (comma-separate several).
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (secrets): from Google, below.
   - `SETUP_KEY` (secret, optional): on the sign-in page, lets a main admin set a password and add
     their authenticator app (or replace a lost one). Delete it once you're set up.
6. Pages project → Custom domains: add `doorstep.camdengoff.com`.
7. Deployments → Retry the latest deployment so the settings take effect, then open
   `https://doorstep.camdengoff.com/app/`.

### Sign in with Google

1. console.cloud.google.com → create a project (e.g. DoorStep).
2. APIs & Services → OAuth consent screen: External, app name DoorStep, your email as support contact.
   Publish the app so it isn't limited to test users (the email/profile scopes need no Google review).
3. APIs & Services → Credentials → Create credentials → OAuth client ID → Web application.
   Authorized redirect URI: `https://doorstep.camdengoff.com/api/auth/google/callback`.
4. Copy the client ID and secret into the Cloudflare secrets above.

### Run it locally

```sh
npx wrangler pages dev dist --d1 DB=local-db --kv PAGES
```

with a `.dev.vars` file (not committed) such as `ADMIN_EMAILS=you@example.com` and `SETUP_KEY=anything`.
Run `node tools/build.js` after changing `portal/`, `public/` or the editor.

## What it does

- **Blocks**: hero image or fading slideshow, section heading with "See all" link, text, buttons
  (scrolling row, wrapping row, 2/3-across grid, full-width stack), banner cards, image card rows,
  dropdowns (FAQ style), swipeable slides, single image, photo grid with tap-to-zoom,
  copy boxes (Wi-Fi, address, giving info), live Squarespace events list, live RSS feed list (list, big cards or
  side-scrolling cards, with category filter buttons and a details sheet; read through the portal's `/api/feed`, which takes any page link and finds its RSS, Atom or JSON feed, adding Squarespace tags from "Tags: …" SEO descriptions), YouTube/Vimeo video,
  countdown, spacer/divider and custom HTML.
- **Button actions**: open a link, open a page in a pop-up sheet, open your own pop-up menu
  (like "Next Steps"), copy text with a confirmation message, call, text, email, scroll to a block, share.
- **Images**: paste a link or upload. Uploads are resized and compressed, then embedded in the export.
- **Theme**: hex colors with an opacity %, typed or picked (with presets), card and button corner radius, spacing, fonts, load animation,
  and a centered phone-width column or full width on tablet and desktop.
  Every block can override colors, radius and spacing. Every size slider also has a box to type an exact value.
- **Time tabs**: the Blocks list has a tab for the normal page plus one per special time
  (for example "Chapel", Tue/Thu 10:00–11:30 CT, or a date range for a season). Pick a tab to see and
  edit that version; the eye button shows or hides a block during that time. The preview follows the tab
  you're editing, or can show what's live right now.
- **Word colors**: text fields show formatted text. Highlight words and tap a color (or Accent, 🎨 for
  any color, bold, italic, link); tapping another color replaces it. Behind the scenes it is stored as
  simple markup such as `[[#ef4444|words]]` and `**bold**`.
- **Export**: copy or download the HTML. Options for the Squarespace fixes, full-screen vs inline layout,
  and keeping an editable copy inside the HTML so it can be reopened later.
- **Version history** (🕘 History): save named versions, and one is kept automatically when you copy or
  download the HTML and every 10 minutes while editing. Open any version to go back to it (Undo returns).
  Versions live in that browser; use Save project for a copy elsewhere.
- Autosaves in the browser, plus Save project (`.json`), Open, undo/redo and drag-to-reorder.

## Help center (doorstep.camdengoff.com/help/)

Text tutorials for churches: getting started, the editor, publishing, each feature, stats and people,
troubleshooting and an FAQ, with a search box. Linked from the homepage, the portal's top bar, the
sign-in page and the editor (in the portal only).

- Each article is an HTML fragment in `help/articles/<name>.html`, served at `/help/<name>`. A comment at
  the top gives its `title`, `summary`, `section` (an id from `help/sections.json`) and `order`.
- Handy markup: `<ol class="steps">` with `<li><b>Step title</b>text</li>`, `<div class="callout tip|warn|key">`
  with a `<b>` label, `<span class="ui">Button</span>` for something on screen, and tables wrapped in
  `<div class="tw">`.
- `tools/build-help.js` (run by `tools/build.js`) wraps them in the shared layout, adds the article list
  and "On this page", writes `dist/help/search.json` for the search box, and stops the build if a link to
  `/help/<name>` or `/help/<name>#part` points at something that doesn't exist.
- Admin-only tools (adding churches, the Templates panel) are left out on purpose, since churches read it.

## Files

- `index.html`: editor shell
- `editor/schema.js`: block types, theme options and templates
- `editor/render.js`: turns a project into the exported HTML (including the small runtime script)
- `editor/app.js`: editor UI
- `editor/popup-worker.js`: the copy-and-paste pop-up worker code
- `editor/styles.css`: editor styles
- `tools/build.js`: builds `dist/` for Cloudflare Pages, including `dist/tapdot-editor.js`, the single-file editor
- `portal/`: the client portal pages (copied to `dist/app/` by the build)
- `public/embed.js`: the loader that the live-page code block uses
- `help/` and `tools/build-help.js`: the help center (built into `dist/help/`)
- `functions/` and `server/`: the portal API on Cloudflare Pages Functions (`server/api.js` routes,
  `server/auth.js` sign-in, `server/db.js` tables, `server/stats.js` tap stats, `server/forms.js` connect card answers, `server/templates.js` templates, `server/shares.js` stats links)

## Pop-up proxy (for sites that won't open in a pop-up)

Many sites send headers that forbid being shown inside another page, so "Open page in pop-up sheet"
shows a blank box. A small Cloudflare Worker fetches the page, removes those headers, and hands it back.

Each church can make its own from **Export → Pop-up proxy → Set up your own worker**: it walks through
creating a free Hello World worker and has a **Copy worker code** button. The code
(`editor/popup-worker.js`) comes with the sites ticked under "Sites that go through your worker" already
filled in, and only those sites are proxied, so nobody can use the worker as an open proxy. The editor
asks the worker which sites it allows and says when the code needs pasting again.

There is no default worker: until a page has one, pop-up links open in a new tab. The Bethany template
uses BFC's own worker (`https://bethanynaz-proxy.cgoff.workers.dev`), whose links look like
`https://<worker>/prayer` for `https://bethanynaz.org/prayer`; `worker/popup-proxy.js` is that worker's
newer code. Logins, payments and some forms may not work when proxied; open those as normal links, or
use "Skip the pop-up proxy for this link".
