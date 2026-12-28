# TakeaSeat — Handoff / Operations Guide

> Read this first. It maps the whole system so a new agent (or developer) can pick it up cold.
> **This repo is PUBLIC — never commit secrets here.** Real keys live in `ACCESS.local.md`
> (git-ignored, on Andreas's PC), in the server's env files, and in Andreas's password manager.
> Last updated: 2026-10-04 (roles & access §1b · email §1c · lifecycle §1d · couple phases & season-only §1e · γάμοι & βαπτίσεις §1i).

## 1. What this is

**TakeaSeat** is a B2B wedding seating-plan SaaS sold to Greek wedding venues (κτήματα).
A venue creates one plan per couple; the couple opens a private link on their phone and places
their guests at tables. Live at **https://takeaseat.gr**.

- **Marketing home** (Greek; venues first, plus a couples tier): https://takeaseat.gr/ (`index.html`)
- **Seat editor** (the planner, 3 languages): `seating-planner-el.html` (EL), `-de.html` (DE), `seating-planner.html` (EN)
- **Lab / sandbox** (Andreas's experimental copy of the planner — Greek, demo data, its own local storage, no login
  gate, never touches real plans): https://takeaseat.gr/lab.html — reachable from anywhere via the **hidden link on the
  year "2026" in the home-page footer**.
- **Owner console** (Andreas, manages venues + licenses): https://takeaseat.gr/admin.html
- **Venue console** (a κτήμα manages its weddings): https://takeaseat.gr/venue.html
- **Legal**: `/privacy.html`, `/terms.html`, `/dpa.html`

**Pricing on the site (since 2026-09-23):** venues **season only, 349 €/year + VAT** (unlimited events; the 9 €/wedding tier
was dropped — old per-wedding licences still work), direct buyers **25 € one-off incl. VAT** (their planner opens after the 14-day
withdrawal period — §1e). Free public demo: `/lab.html` (up to 8 tables). The numbers live in `index.html`, `terms.html`, the three guides, the ready replies in `admin.html`, and `PRICE_PLAN` / `PRICE_SEASON` in the worker (what «Πληρωμές» expects); a test fails if they differ. Couples currently sign up by e-mail (the CTA is a mailto);
fulfil in `admin.html` → **Couples (direct)** → create **with their email** (the claim link is mailed to them when mail
is on — §1c; otherwise send the **claim link** yourself, §1b). Never again as a wedding under a
"Direct couples" venue: those weddings are venue-owned, so the admin could open them.

## 1b. Roles & access (2026-09-18) — who can see and change what

| role | how they get in | what they can do |
|---|---|---|
| **Admin** (Andreas) | `OWNER_KEY` in `admin.html` | venues + licences, sell plans to couples (claim links), see **support invitations**. **Cannot open any couple plan** — no API route returns a couple plan, id or key to the owner key. Two admin powers over a couple plan, both visible to the couple: **reset the access link** (lost link) and **erasure**. |
| **Venue** | console key in `venue.html`; per-wedding venue link `#vkey=` | builds its **space once (template)**, decides **what couples may change** (default + per wedding), creates weddings (copied from the template, no guests), full rights on its weddings, can invite support for a wedding. |
| **Company** (phase 3, 2026-11-04) | console key in `venue.html?co=1` | a `venue:` row with `custType:"company"` and a `per_wedding` licence: the console's rooms, events and old designs, with no client screens and its own words. Ticks `dpa.html` first. One event per «+1 εκδήλωση (25 €)». See section 1j. |
| **Γραφείο εκδηλώσεων** (phase 4, 2026-11-04) | console key in `venue.html?of=1` | a `venue:` row with `custType:"organiser"`: everything a venue can do, with its own word on its and its client's screens. Signs up alone, ticks `dpa.html` first, and may copy names and seats from an old event. See section 1k. |
| **Couple** | edit link `#key=` (from the venue, or claimed from TakeaSeat) | couple-owned plan: everything, incl. inviting support and making new links. Venue plan: guests, seating, groups, invitations, print — plus whatever the venue allows. |
| **Support** | `#support=` link from the admin's support list, only while the owner's invitation lasts (24 h / 3 d / 7 d) | opens **view-only**, "Ενεργοποίηση επεξεργασίας" to fix things; nothing is stored in the helper's browser; cannot delete, rename, copy, extend, or keep access via sync codes. Every open/save is in the owner's access log. |
| **Viewer** | view link `#view=` | read only, and names, seats and group colours only: no guest notes, statuses, group names, invitations, «Συνεργάτες» or «Πρόγραμμα» (section 1o). |

- **Server is the authority** (`wedding-sync-worker.js`): reads need a credential (a plan id alone is not enough);
  couple edits on venue plans pass through `enforcePerms` (locked parts are copied back from the stored plan and the
  fixed plan is returned `{enforced, plan}`; an old planner gets a 409 carrying it). The planner only mirrors the locks
  (`can(perm)`, `ACCESS`, body `lock-*` classes) so nothing locked looks editable.
- **Permissions** (couple rights on venue plans): `floor` (size + material), `decor` (the *venue's* items — couples may
  always add and move their own photo booth etc.; items carry `by: venue|couple`), `layout` (table x/y/rot), `tables`
  (add/delete/merge), `seats` (+ `maxSeats` per table), `labels` (table names). **Locks apply only after the venue put
  its layout in** (`rec.layoutAt`: set by a template copy or the venue's first save) — before that the couple arranges
  the space. Default for venues created after 2026-09-18: only guests/seats/seat count; venues that existed before
  keep "all open" until they save their permissions card.
- **Credentials & generations**: every plan has `editKey` (couple), `readKey` (view), and for venue plans `venueKey`.
  Sync-code device links record the key generation (`keyGen` couple / `venueGen` venue): a reset, the couple's "Νέοι
  σύνδεσμοι", or the venue changing its console key retire older device links. A venue changing its console key also
  renews every per-wedding venue link; after that the admin can no longer read the venue key (only reset it).
- **Claim links** (`#claim=<token>`, fragment only): one-time, explicit button in the planner, 30-day TTL, the same
  device may retry for 15 min (lost response), a second device is told when it was used.
- **POST /plans** now needs proof of purchase (owner key, or the edit key of a couple-owned plan): nobody gets a free,
  unmanaged plan from the ☁ panel any more. One customer keeps at most 20 extra plans online, 5 on a free plan
  (`plans_limit`, §10).
- **Migration**: `migrate(env)` runs once at server start (guarded by `meta:schema`): owner/readKey/venueKey/perms for
  every existing plan, code roles, and a **14-day id-only read grace** for plans that existed before (old tabs, old
  view links, the old Hermes). Owners can end it early from ☁. Each step runs only on a store that has not had it:
  step 3 (`SCHEMA` 3, 2026-12-27) passes every stored plan through `cleanPlan` once (§10) and leaves its `updated`
  stamp alone; the start log prints how many it changed (`cleaned`).
- **Lost links**: with mail on, couples and venues recover on their own and every new link goes straight to their
  email (§1c). With mail off, «New link…» gives the admin a claim link he *could* open himself before the couple
  (logged as «άνοιξε τον νέο σύνδεσμο που έδωσε η TakeaSeat», every old link/device stops) — visible, not impossible.
- **Hermes after a deploy of this change**: the running `takeaseat_control.py` keeps the old code in memory and a new
  launch exits silently while it runs (single-instance guard). End the running pythonw process, start it again through
  the Startup shortcut `TakeaSeatHermes.lnk`, and then **CHECK `%LOCALAPPDATA%\Hermes\apps\TakeaSeat-τραπεζολόγιο.json`:
  it must carry the live port and pid and today's `control_version`.** On 2026-09-22 a restart left that file
  advertising a dead port and pid; Hermes probed the dead port and reported the app "not answering" for nine days while
  it was healthy and serving all along. **It happened again**: from the shim's start on 2026-10-19 until 2026-10-23
  the file still named the 2026-10-01 port and pid while the shim served on another, despite hermes_control's
  self-check; the restart of 2026-10-23 rewrote it. So check the file after every logon too, not only after a change.
  The symptom is invisible from the app's own side — the port answers, the actions
  work, only Hermes is looking in the wrong place. Why that restart failed to rewrite the file was never established.
  (It was NOT the interpreter: the venv `pythonw.exe` on Windows is a redirector that spawns the base interpreter as a
  child, so `.venv\Scripts\pythonw.exe` and the system `pythonw.exe` are one logical process either way — verified
  2026-10-01, pid 3004 → 24844. Hermes's own agent caught me blaming this.)
  Re-copy `C:\Users\andre\hermes\hermes_control.py` over `hermes/hermes_control.py` when it changes; since 2026-10-01 it
  also publishes a `launch` command, which is what lets Hermes wake the shim when it is closed.
- **Honest limit**: this is enforced by the software (API, consoles, planner). Root on the server can still read the
  SQLite file, because the server itself must read plans (wipe guard, history, lock enforcement). End-to-end
  encryption would be a separate project (lost link = lost plan).
- **Tests**: `node tools/test-api.mjs` (every role, migration, legacy, race guards, email — §1c, Amelie — §1g). The build also
  fails on duplicate dictionary keys (a later key silently overrides the earlier one).

## 1c. Email: customers get their own links and recover on their own (2026-09-18)

Every couple and venue has a **recovery email** (`couple.email` / `venue.email`, index `email:<addr>`). With mail ON
the server e-mails every link and key **straight to the customer**, and the owner API never returns them:
- new couple → the **claim link** goes to the couple's email (admin sees "sent", never the link);
- new venue → a **7-day setup link** (`venue.html#recover=`) where the venue creates its own console key;
- **"forgot my link / key"**: couples at `/seating-planner-el.html#recover` (linked from the home page and from every
  used/expired claim screen), venues from the sign-in screen of `venue.html` → `POST /recover` mails one-hour, one-time
  links (answer is the same whether or not the address exists; 3 mails/hour per address, 20/hour per IP);
- admin **Send link** (unopened: the claim link, renewed if expired; opened: a 7-day recovery link), **New link**
  (reset) and venue **Reset key** all go by mail; a venue's current key keeps working until it uses the mailed link;
- changing the address: the customer does it in **Access & support** (planner) / the key panel (venue console) and
  confirms from the new address (`#verify=`); the old address is always told. The admin can also change it
  (PATCH) — the old address is told and it shows in the couple's access log («άλλαξε το email ανάκτησης»).
- Links always use `PUBLIC_URL` (never the request Host). Mails are plain text in el/en/de (`MAILS` in the worker).

**Turning mail on** (`/opt/takeaseat/server/server.env`, then `docker compose … up -d`): `SMTP_HOST`, `SMTP_PORT`
(465 = TLS, else STARTTLS), `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` (e.g. `TakeaSeat <hello@takeaseat.gr>`), optional
`PUBLIC_URL`. The startup log says `mail: SMTP via …` or `mail: off`. Delivery failures are logged (`mail failed to
ab***@…`), not retried — the admin can press Send link again. The sender domain needs SPF + DKIM at Papaki or the
mails land in spam. **With mail OFF** nothing changes: claim links and venue keys are shown in `admin.html` as before.
Dev: `MAIL_LOG=1 node tools/dev.mjs` prints mails to the console with links to the dev server.

The remaining admin power over a couple plan is visible, not impossible: the admin can change a couple's address to
one he controls and press Send link (or reset). The couple's old address is told and both steps are in their log.

## 1d. After the wedding, dates, trash, renewals (2026-09-19)

Owner decisions (Andreas): support 10:00–14:00 & 17:00–21:00, phone/Viber/WhatsApp +30 697 735 5378; after the wedding
the plan is **view-only** and **deleted 7 days later** (admin can change this); venues **renew automatically** unless they
cancel; **no refunds for venues**; deleted weddings are restorable **only by the admin** for 14 days.
- **Wedding date** (`rec.weddingDate`, Athens): venues set it per wedding in the console, couples who bought directly in
  the planner, the admin anywhere. Limits against reusing one paid wedding for another couple: today … +2 years, the first
  date free then 3 changes, never cleared, frozen after the wedding (admin unlimited). Changes are in the access log.
- **Lifecycle** (server computes `life` on every plan GET): `lockAt` = 00:00 Athens the day after the wedding; from then
  every write answers `403 locked` (couple, venue, support alike); `deleteAt` = lockAt + keepDays (default 7). No date →
  fallback 18 months after creation (older plans: 18 months after `meta:lifecycle.since`). Policy = global
  (`meta:settings`, admin "After the wedding") < venue/couple `retention` < plan `retention` (admin "Exceptions" by plan
  id: keep forever / stay editable / extra days; index `retention:index`). **Andreas & Lina** has a plan exception:
  keep forever + stay editable (set after the 2026-09-19 deploy); a private export also lives in
  `C:\Users\andre\Documents\TakeaSeat-archive\` (outside the repo).
- **Hourly sweep** (`sweep()` in the worker, run by server.mjs): lock → keepsake PDF mailed once to couples who bought
  directly (needs mail + PDF) → delete at deleteAt (couple licence keeps name/dates, loses its address) · empty the
  venues' trash after 14 days · renew seasonal licences (same dates next year, `invoiceDue` for the admin) · renewal
  reminder mails 30 and 7 days before (venues with an email).
- **PDF**: `server/pdf.mjs` (pdfkit, DejaVu fonts in the image) — `GET /plans/:id/pdf?mode=floor|keepsake` for stored
  plans (any role that can read, also after the wedding) and stateless `POST /pdf` for the planner (local plans, the lab,
  unsynced edits). 10 PDFs/min per IP.
- **Trash**: a venue's DELETE moves the wedding to `v.trash` (plan gets `deletedAt`, every route answers 410);
  admin.html lists, restores (fresh venue link) or erases now.
- **Admin notes**: `venue.contact` is PUBLIC (shown to that venue's couples); `venue.notes` is private. A couple's
  `contact` is admin-only.
- **Server hardening**: a request body over 1 MB → 413 before it is read (16 KB on the routes that take no key:
  sign-ups, contact, recover, claim, verify, find, door); a request has 60 s to arrive whole; at most 8 bodies may be
  on their way from one address and 64 from everyone, the next one gets 429 (numbers and reasons in
  `server/rate.mjs`). Every 500 is logged (method, path with ids masked, stack — never bodies or keys); admin
  erasures/restores are logged.

## 1e. Couple phases, dates, season-only venues, free lab (2026-09-20)

Why: couples (consumers) may withdraw within 14 days of an online purchase; nobody should get free use, and a plan must
not serve other couples' weddings. Owner decisions (Andreas):
- **Direct couples**: the admin sells with a **required wedding date**; the planner opens **after the 14-day withdrawal period (00:00 on day 15 after payment)**
  (`plan.opensAt`, phase `waiting`: read-only + countdown). **Start now** (admin tick, any date since 2026-11-23; before,
  only < 21 days away) skips the wait when the couple asked in writing and consents that a withdrawal then costs the days
  used (terms §8). The payment reply gives them the sentence to send. Far from the date it opens in `names`.
- **Phases** (server `life.phase`, couple role only — venue, support, admin never limited): `names` until 00:00 Athens
  **30 days before the wedding** (guests, groups, invitations, seating on existing tables, chair counts, table labels, the
  couple's own decor; NOT add/delete/merge/move tables or the floor — enforced server-side, the plan comes back
  `{enforced}`; a first upload while nothing is stored keeps only the starting 8 guest tables + head table), then `full`,
  then `locked` from the day after the wedding. GET returns the couple's EFFECTIVE `perms` (phase ∩ venue perms).
- **One date change** for a direct couple; it freezes the plan (`frozen`, `plan.frozenUntil`) until 00:00 Athens 14 days
  before the new date. The admin can move dates without a freeze and unfreeze (`PATCH /admin/couples/:id {unfreeze}`).
- **Venues**: season deal only (the 9€/wedding tier is gone from site and admin; old per-wedding licences still work);
  every wedding needs a date (`missing_date`); venue couples have no waiting phase, same names/full phases; venues keep
  3 date changes; **new couple link** `POST /venues/:id/weddings/:planId/couple-link` (old link + devices stop, logged).
- **New plans start with 8 round tables + the head table**; **lab.html is a free public demo** limited to 8 guest tables;
  the same 8-table cap applies to any plan kept only on a device (no cloudId), except on devices where the owner signed in
  to admin.html (`localStorage.weddingOwnerDevice`, a non-secret flag). A couple's **extra plans** (POST /plans with
  parentId) can only be put online once the main plan is in the `full` phase (`not_open` otherwise).
- **Invitations editor** in the planner (list, members, rename, delete, add/remove/move people, seat all).
- Hermes «φτιάξε γάμο …» must include the date («… στις 12 Σεπτεμβρίου»); it asks for it otherwise. Only in our own
  venue: naming another place («… στο Κτήμα Ηλιοβασίλεμα») proposes nothing.
- Hermes creation is **two spoken steps** (2026-09-21/22): «φτιάξε / δημιούργησε γάμο …», «… κτήμα …» only *propose* and
  read back what they would create; nothing is written until he says «επιβεβαιώνω στο TakeaSeat» within 3 minutes
  (action `takeaseat_confirmtakeaseat`) — that phrase alone: a question, «αύριο», "won't"… create nothing. Noun phrases
  («νέος γάμος …») no longer route by words: they are inside questions. A question never proposes; a sentence with a
  delete / remove / cancel / «όχι» word never proposes or creates (there is no voice deletion) — «σβήσε το ζευγάρι Μαρία»
  used to create a wedding. Check routing with `hermes/sim_match.py` (pinned pre-change baseline), logic with
  `hermes/test_takeaseat_control.py` (both stub the API; run with the Hermes venv).

## 1f. Invitations panel and the A–Z print (2026-09-21)

Working on paper is the model: you should always see what is already in an invitation and what is not.
- **`#invBtn` in the left panel** ("Προσκλητήρια · N · k χωρίς") opens the index; the invitations are no longer buried in
  the ⋯ menu. Two states on `body`: `invlist` (index of all invitations + a "X people with no invitation" row) and
  `invfill` (one invitation open: its members with ✕, a name field, the filters Όλοι / Χωρίς / Σε αυτό, and a switcher
  back to the index). While filling, the **left panel is replaced** by that panel — the paper-list feeling Andreas asked for.
- **Ticks while choosing** (`.gchip.tickable` + `.gtick`) and a permanent **membership pip** (`.gchip.hasinv::before`, a
  small circle at the top-right of the name box) so a name in some invitation is visible everywhere, not only while filling.
- **Rename = merge**: renaming an invitation onto an existing name merges them (confirm + toast + undo). Four entry
  points: the ⋯ menu, double-click, blur, long-press (550 ms).
- **Print, first and default: the A–Z table** (`printMode: "alpha"`) — a real ruled table, **one row per SEATED person**,
  columns ΟΝΟΜΑ · ΠΡΟΣΚΛΗΤΗΡΙΟ · ΑΤΟΜΑ · ΤΡΑΠΕΖΙ (`printColName/Inv/People/Table`), sorted A–Z by the person's own
  displayed name (`coll` + `guestName`/`caseName`, so the letter-case mode still applies). The `<thead>` repeats on every
  printed page (`display:table-header-group`) and no row splits across a break. ΑΤΟΜΑ = how many people **of that
  invitation appear in this list** (its seated members), empty for someone in no invitation. Membership is decided by the
  SEAT (`assignedGuestIds()`), never by the truthiness of the table label — an unnamed table prints an em dash in ΤΡΑΠΕΖΙ
  and keeps its people. Guests without a seat are not printed; a single quiet footnote row at the end counts them
  (`printHidden` / `printHidden1`), and there is no line at all when the count is zero. The plan-wide counts line
  (`printSub`) is omitted here — the list carries its own «{s} ονόματα · {t} τραπέζια» (`printAllSub`, {t} = the tables
  the rows actually name). **No group legend on any print mode** — the coloured strip is gone everywhere; the small
  colour dot next to a name stays. The other modes (names per table, invitations per table, floor-plan PDF, keepsake)
  are unchanged, below it.
- A mobile layout of the same panel exists (the rail reserves its width via `body.invrail`); it has been tested only at
  375×812 emulation, never on a real handset.

## 1g. Amelie connection — server and planner (2026-09-22)

The couple's Amelie RSVP link (`https://amelie.gr/g/#<key>`) can be connected to a plan; the planner then pulls the
answers and merges them with `mergeGuestList` (step 1, commit 5de45a8). Contract from Amelie's agent: `amelie-guests/1`.
- **Storage**: the key lives on the plan RECORD, `rec.amelie = {key, at, by, lastVersion, lastPullAt, dead, retryAt,
  callAt, ok}` — never in the plan JSON (view links read that), never in a response, log line, URL or error. Responses
  only ever carry `amelie: {connected, at, dead, lastPullAt, canTable, table}` (GET /plans/:id, writer roles only, not on templates).
  The lock after the wedding drops `rec.amelie`, and so do new keys after a leak: the admin's «new keys» reset always;
  the couple's own «new links» and the venue's «new couple link» when the link was connected by a couple key
  (`by === "couple"` — it may be the leaker's own invitation, which would otherwise keep feeding names in). A link the
  venue connected survives the couple's new keys. Each drop is an `amelie_off` entry in the access log; the planner's
  rotate toast says so. (Not done: the venue's console-key rotation does not touch links the venue connected — decide.)
- **Who**: whoever writes guest names — couple edit key, venue key / console key, support while its grant is open, a
  current sync-code device. View links, retired device links: 403. Every connect / disconnect is in the access log
  (`amelie`, `amelie_off`).
- **Routes**: `PUT /plans/:id/amelie {link}` (only `^https://amelie\.gr/g/#[A-Za-z0-9_-]{22,64}$` or the bare key, trimmed;
  else 400 `bad_link`, nothing stored or called; the same dead key pasted again stays dead) · `DELETE /plans/:id/amelie`
  (always allowed, even locked) · `POST /plans/:id/amelie/pull {since?}` → `{doc}` | `{unchanged, version}` | 404
  `amelie_gone` | 429 `amelie_busy` + `retryAfter` (and a Retry-After header) | 502 `amelie_unreachable` | 409
  `not_writable` (locked; for the couple also waiting / frozen; templates) | 412 `not_connected`.
- **The upstream call**: only the constant `https://amelie.gr/api/guests`, POST `{token, since?, format:"json"}`,
  `redirect: "manual"` (any non-200/404 = 502), 8 s for headers AND body, body counted as it streams and cut at 1 MiB,
  only amelie-guests/1 fields passed on (unknown fields are dropped — nothing like diet data can slip through later).
  A 404 counts only with Amelie's own `{"error":"not_found"}` body (an HTML 404 from a broken deploy never kills links).
- **Protecting Amelie's limits** (120/h per link; failed calls 20/h per IP — all of TakeaSeat is one IP):
  one upstream call per plan per 60 s, whoever asks (devices asking meanwhile share the call or get `unchanged` /
  `amelie_busy`); 404 → dead, never called again until a NEW link is pasted; Amelie's 429 Retry-After is stored
  (`retryAt`) and honoured. Calls with a key Amelie never accepted need a slot of an hourly budget (one row,
  `meta:amelie-new` = `{tenant: [[time, slotId], …]}`, never a key): 15 server-wide; 5 per **customer** — a couple's
  licence (`c:<coupleId>`) with all its plans, a venue (`v:<venueId>`) with all its weddings, a plan without a licence
  record (`p:<rootId or id>`; its extra plans carry `rootId`) — never per plan, since extra plans are free to make; a
  customer with one under way only while fewer than 10 are, so the last 5 stay for customers who have not tried this
  hour. A call Amelie accepts (doc / unchanged) gives its slot back at once: only failed calls use the budget, as on
  Amelie's side. Refused → 429 `amelie_busy` with the wait, Amelie not called. server.mjs: 12 pulls/min per IP.
- **The server never merges** and never moves `updated` — the planner merges and saves with `baseUpdated`, so a save
  conflict goes through the normal 409 path. The pull runs **beside** the API queue in server.mjs (it may wait 8 s on
  Amelie; its writes are single atomic `PLANS.update` calls), so nobody's save waits on Amelie.
- **Planner**: ⋯ → Περισσότερα… → «Αρχεία & αντίγραφα» → «Σύνδεση με Amelie…» — only for whoever may write guest names on
  an online plan (never viewers, read-only phases, templates, the lab), and only once GET returns `amelie`. Paste the
  link → PUT; the dialog shows connected / last checked / gone, «Ανανέωση από Amelie», «Αποσύνδεση». Pulls: 0.4 s after
  the plan opens, then every 12 min (`AME.every`) while the page is visible — nothing while hidden, not connected, gone
  or read only; a 429 waits `retryAfter` (at least 60 s, a manual press included). `since` = `state.amelieVer` (the
  Amelie version the list was merged from; it travels WITH the plan, so a 409 that adopts the server's copy adopts its
  version too, and the planner pulls again after 61 s). Merge = step 1's `mergeGuestList(doc,{live:true})`, held while
  the user types / drags / has a dialog open, then ONE save through the normal path (`baseUpdated`). **An automatic merge
  only happens on a device someone is at** (visible, focused, a key / click / touch / mouse move in the last 90 s —
  `ameAttended`): an unattended device that saved on its own made the save of the device someone was typing on come back
  409, and the conflict path adopted the server's copy over the typed names. There the answer waits (`AME.pending`) for
  the first input; a manual «Ανανέωση» merges at once. A held answer whose base version the plan no longer has (another
  device merged, a 409, ↶, a reset) is dropped and asked again. `since` is sent only while the list still holds an
  `amelie:` guest; a reset / «replace names» / an older Amelie FILE that changed Amelie guests also drops
  `state.amelieVer`, so the next pull brings the whole current document. Guests that came in through Amelie's CSV
  (no srcId) are LINKED on the first pull (same name + same invitation, one to one; a different status counts as set by
  hand), not added twice. Read-only phases still show the dialog with «Αποσύνδεση» only. Summary dialog only
  when a seated guest became «ακυρώθηκε» or a hand-set status was kept; otherwise a toast («Amelie: +3 νέοι, 2 άλλαξαν
  απάντηση»), or nothing. 404 → «Η σύνδεση με την Amelie έληξε…» once, pulls stop (also after a reload); a new link works.
  Known: a guest the couple deletes in TakeaSeat comes back as new on the next changed Amelie version (the merge only
  knows srcIds that are still in the plan) — to be decided (remember deleted `amelie:` srcIds, or warn on delete).
- **The table link on the invitation** (2026-12-28, `docs/decisions/amelie-table.md`, B): the couple's tick
  `PUT /plans/:id/amelie/table {on}` (writers; `on:true` is refused as `not_writable`, `table_unsupported`, `amelie_gone`
  or `not_connected`; unticking is always allowed) makes the server keep Amelie showing the finder link while the tick and
  the finder are on. It POSTs `<guests address>/table` with `{token, link}`; `link:""` takes the button down. Only an
  Amelie whose answers say `table_link: true` is offered the tick. `rec.amelie.table = {on, sent, unsure, refused,
  hour, n}` (`unsure`: a write is on its way or its answer was lost, so the next one goes whatever `sent` says, and a
  connection that ends still takes the button down); the planner gets `canTable` and `table {on, state}` (off, removing, sent, pending, refused, waiting). Amelie
  is told on tick / untick, finder on / off / new code, disconnect, another invitation, new keys, trash, restore and
  delete (with the old key); a failed write goes again with the next pull or the hourly sweep (a refused take-down once
  the hour has turned, a refused link only when the tick is pressed again), at most 20 an hour per plan; at the lock nothing is sent (Amelie hides the button at noon). The tick shares the pull's 12 a minute per IP and
  runs beside the queue. In the planner it sits in «Βρες το τραπέζι σου» under the link; after a switch or a new code
  the panel reads the state again at 3 s and 12 s.
- **Dev / tests**: preview `takeaseat-amelie` with `amelie-mock` (`.claude/launch.json`), or
  `AMELIE_API_URL=http://127.0.0.1:8090/api/guests node tools/dev.mjs` with
  `node tools/amelie-mock.mjs` (a fake Amelie: live / gone / busy / slow / redirect / huge test links; controls:
  `/mock/answer {name,count,attending}` answers / changes an answer / shrinks a household, `/mock/remove`, `/mock/revoke`
  (the live link → 404), `/mock/rotate` (a new random live link), `/mock/busy {times,retryAfter}` (429s), `/mock/reset`,
  `GET /mock/calls`). Send Greek names from a node script, not curl on Windows (the console code page mangles them).
  The worker accepts AMELIE_API_URL **only on this machine** (localhost / 127.0.0.1 / [::1]);
  **production sets none**. `tools/test-api.mjs` §11 injects a fake upstream (`env.AMELIE_FETCH`) and switches the real
  network off. Never call the real amelie.gr from a test.
- **Legal**: privacy.html (v. 22/9/2026: guests may come from the couple's Amelie invitation, §2 / §3 / §9, and the
  access-log row lists connecting / disconnecting Amelie) and dpa.html (v. 22/9/2026: the same access-log entry in §3)
  go live together with this feature, not before. v. 28/12/2026 of both says that with the tick only the finder link
  goes to Amelie, and belongs to the table link the same way.
- **Before going live**: check the container reaches `https://amelie.gr` (outbound HTTPS; if Amelie is on the same
  box this goes out and back through Caddy) — e.g. connect a real test invitation on a test plan and pull once.

## 1h. Venue self-signup and the free first year (2026-10-03)

A venue no longer has to be typed into admin.html by hand: it signs itself up at **`/venue.html#signup`** (the venue
CTAs on index.html point there). The form asks for the four things an account and an invoice need — επωνυμία, ΑΦΜ,
email, τηλέφωνο — plus acceptance of the Terms, and nothing else.

- **The ΑΦΜ is the fence.** Nine digits with the official check digit (Σ dᵢ·2⁹⁻ⁱ over the first eight, mod 11, mod 10),
  validated in the form (`AFM_OK`, venue.html) and again in the worker (`validAfm`). One free year per ΑΦΜ, ever.
- **Rows**: `signup:<id>` (what «Εγγραφές» in admin.html shows), `signups:index`, and `afm:<ΑΦΜ>` — the single claim per
  business, `status:"pending"` while the setup link is unopened and `"trial"` once it has been used, which is for ever.
  The venue record itself is created at signup in the NORMAL shape (`afm`, `phone`, `selfSignup`, `signupId`,
  `trial:{startedAt, endsAt, seasonEnd, verifiedAt, signupId}`), so nothing else in the system needs to know.
- **Verification = the setup link.** The signup mails the same `venue-setup` token the admin flow has always mailed
  (`MAILS[*].setup`, 7 days). Until it is opened the venue's key is random and shown to nobody, so there is no usable
  console; opening it sets the venue's own key, confirms the address, flips the signup to `verified` and only THEN
  spends the free year for that ΑΦΜ. An unopened signup expires with its link (`signupSweep`): the venue record is
  deleted and the ΑΦΜ is free again — a mistyped address must never cost a business its free year.
- **The licence** is an ordinary seasonal one, `seasonStart` = today (Athens), `seasonEnd` = +364 days,
  `autoRenew:false`. `onTrial(v)` is true only while `license.seasonEnd === trial.seasonEnd`, i.e. while the licence
  is still the one the signup created. **The 365 days are re-stamped from the day the setup link is opened**
  (`/recover/venue`, only while the licence is still the signup's own): the dates written at signup are provisional,
  because a link that lives 7 days would otherwise cost a venue up to 6 days of the year the Terms promise.
- **The free year is judged on the WEDDING DATE**, not on the day the file was opened: `canCreateWedding(v, date)`
  refuses `after_trial` for a wedding dated past `seasonEnd`, so nobody opens next season's forty weddings on day 360.
  The same gate (`afterTrialDate`) runs on BOTH routes that move an existing date — `PATCH /venues/:id/weddings/:planId`
  and `POST /plans/:id/date` — or the fence would be one drag away from nothing (create inside, move out; 3 changes per
  wedding, a fresh budget per wedding). venue.html also clamps the date picker to `seasonEnd` while the year is on.
- **Reminders** 60 / 30 / 7 days before the end, through `renewSweep` (`trialReminders`, `MAILS[*].trialEnds`). A free
  year never auto-renews: `POST /venues/:id/renewal` answers `on_trial`, and the renewal branch skips it.
- **At the end nothing is deleted**: the console still opens, existing weddings run to their date and stay editable,
  and new ones answer `after_season`.
- **A season is a run of Athens CALENDAR days** — it starts at 00:00 Athens on `seasonStart` and is over at 00:00
  Athens the day after `seasonEnd` (`seasonOverAt()`), like `lockAt` and everything else in the lifecycle. Until
  2026-10-04 `canCreateWedding` and `renewSweep` compared against `Date.parse(ymd)`, i.e. UTC midnight — 02:00 or 03:00
  in Athens — so between 00:00 and 03:00 Athens a venue that had just signed up was told `before_season` and could
  create nothing, a season that ended yesterday still looked current, and `node tools/test-api.mjs` failed at check 593
  and never reached the sections after it. If a suite run ever "passes 592 checks" again, look here first.
- **The answer is always `{ok:true}`.** Whether an ΑΦΜ or an address is already ours is said ONLY by mail, and only to
  the address that is already ours (`afmUsed`, `haveConsole`) — the same shape as `/recover`. A re-submission re-sends
  the existing link instead of making a second venue. **The address that just wrote to us always gets something**: the
  setup link where there is one, otherwise a bare acknowledgement (`MAILS[*].signupAck` — no link, no ΑΦΜ, no venue
  name, just info@takeaseat.gr), because silence left a real business whose ΑΦΜ someone else had registered with
  nothing at all to act on. **An unauthenticated request never rewrites an existing record**: the «waiting» branch
  re-sends the pending link and leaves `afm`, `name` and `phone` exactly as they are — knowing a venue's public email
  address must not be enough to choose its tax number. A mistype has two cures: the signup expires in 7 days and the
  claim goes back, or Andreas deletes the row.
- **ΑΦΜ squatting** (a public number + a throwaway mailbox spends a business's one free year) is NOT auto-released:
  releasing a claim automatically would hand a second free year to a slow but real venue. Instead «Εγγραφές» flags a
  verified signup with no wedding after 45 days (`SIGNUP_IDLE_DAYS`), terms.html promises a disputed ΑΦΜ is released on
  request, and Delete is the release.
- **Limits**: 3 signups a day per client address, counted in the store (`rl:signup:<ip>`, so a restart is not a fresh
  budget) · 5 an hour per address in `server.mjs` (`:signup`) and the shared `:mail` bucket · 3 mails an hour per
  address (`mailAllowed(…, "signup")`) · `SIGNUPS_PENDING_MAX` = 300 on the pending signups **of the last 24 hours**
  (`pendingToday`) → `busy`, so a flood shuts the funnel for hours, not for the 7 days a pending row lives. At 80% of
  that ceiling the owner gets one mail in its own bucket (`ownerFlood`, not the `ownersignup` 8-a-day budget the flood
  itself would spend), «Διαγνωστικά» shows the queue depth, and `POST /admin/signups/prune {hours}` («Clear old pending»)
  drops every untouched pending row older than N hours and hands each ΑΦΜ back. The worker
  reads the client address from `CF-Connecting-IP` / `X-Real-IP`; `server.mjs` OVERWRITES `x-real-ip` with the address
  it measured and drops any `cf-connecting-ip`, so neither can be forged. The IP is a bucket only — never stored.
  `POST /signup/venue` also REQUIRES `Content-Type: application/json` (415) and refuses a foreign `Origin` (403) in
  server.mjs: with `text/plain` it was a CORS simple request, so any page could spend a visitor's IP from the
  visitor's own browser, no preflight to stop it.
- **Andreas**: «Εγγραφές» in admin.html (pending / verified / free year / first wedding, Disable, Delete) plus one
  short mail per new signup to the owner's confirmed recovery address (`MAILS[*].ownerSignup`). Deleting a signup
  erases its venue and gives the ΑΦΜ its free year back — his decision, not bookkeeping. In «Edit venue», changing the
  season dates MOVES a free year; the tick «This is a paid subscription now» (`{trial:false}`) is how it stops being one.
- **Terms** (terms.html v. 3/10/2026, el + en): how you sign up, what the ΑΦΜ is used for, that the free year covers
  weddings dated inside it, that it does NOT turn itself into a paid subscription, and that nothing is deleted at the end.
  index.html's offer box and pricing card say the same.

## 1i. Γάμοι ΚΑΙ βαπτίσεις: one field, and the words that follow it (2026-10-04)

Greece has roughly 52–59k baptisms a year against ~37k marriages, in the same venues, with the same staff and about a
hundred guests each. An event is now a **wedding or a baptism** — `kind: "wedding" | "baptism"` on the plan record —
and that is the whole of the change: **there is no second lifecycle, no second price and no second planner.**

- **The field.** `rec.kind` in `wedding-sync-worker.js` (`EVENT_KINDS` / `normKind` / `kindOf` / `kindIn`, next to the
  email helpers). **Absent = wedding**, so every plan made before today is a wedding and stays one; nothing was
  migrated. It is chosen when the event is created (the venue console's «νέα εκδήλωση», the admin's «Add a customer»,
  the owner's test tool) and **corrected afterwards by exactly whoever may rename the event** — the venue's
  `PATCH /venues/:id/weddings/:planId {kind}`, the planner's `PUT /plans/:id {kind}` (not support, not a restricted
  couple), the admin's `PATCH /admin/couples/:id {kind}`. The planner offers it next to the rename
  («Είδος εκδήλωσης…» in the ⋯ menu of the plan), so a customer who bought their own plan corrects it themselves; the
  request carries the kind ALONE — no plan — so a correction never pushes a starter layout nobody designed. It is returned wherever the plan's state is: `GET /plans/:id`,
  `planCard`, `adminCouple`, the venue console's rows and trash, `testWeddingOut`, and the door list's answers
  (`/find`, the open ones and «closed» alike). An extra plan inherits its parent's kind, whatever its body claims.
- **The words follow the field, from one place each.** Every dictionary resolves a key with a `b_` prefix first when the
  event is a baptism, and falls back to the ordinary key when there is no twin — so only the strings that NAME the
  event are duplicated, and a new one is a dictionary entry rather than a conditional:
  - planner (`planner.src.html`): `let EVK`, `tr()`, `setEventKind()` and `applyStaticI18n()`; `prof.kind` comes from the
    server in `adoptAccess`. ~45 `b_` twins per language (el/en/de), including `b_printTitle` / `b_printWed` (all four
    printed lists), `b_headTable`, `b_groupsDefault`, `b_cVenueLinks`, `b_awCouple`, and — inside the `tour` object,
    which reads its own keys — `b_dFloorNames`. **A twin is only alive if the key is read through `tr()`**: a direct
    `T.<key>` read makes it dead code, which is what `b_groupsDefault` was (`defaultState()` read the dictionary, so
    every baptism opened with the bride's and the groom's sides). A test now fails on any such read.
  - **the starter room is DATA, not chrome.** `makeHeadTable()` and `defaultState()` resolve the head-table label and
    the group names through `tr()`, and whatever they produce is uploaded with the first real edit and then travels to
    the printed lists, the keepsake and the guest at the door. So `applyPulledPlan` calls `setEventKind()` itself,
    right after `adoptAccess`, BEFORE `state=defaultState()` — `applyAccess()` runs after the room is built, and
    relying on it labelled every new plan from whatever plan the device had open before it, in both directions.
  - mails (`MAILS` in the worker): `mailMsg(lang, kind, v, ev)` takes the event kind; `b_keepsake` / `b_keepsakeKeep`
    exist in all three languages. The wish is the Greek one — «Να σας ζήσει!». `trialEnds` is neutral now, because one
    licence covers both kinds.
  - PDFs (`server/pdf.mjs`): `meta.kind` → `W` is a proxy that prefers `b_*` (`b_ourWedding`), and `mark()` draws the
    couple's ♥ for a wedding and a small four-petal flower for a baptism (cover flourish, head-table label, the
    miniature and the «ποιος κάθισε πού» cards).
  - consoles: `venue.html` has `EVW`/`EV(w)` with the Greek cases it needs (`ο γάμος` / `η βάπτιση`, `του γάμου` /
    `της βάπτισης`, `τον γάμο` / `τη βάπτιση`) and the customer word («το ζευγάρι» / «οι γονείς», with the verb
    agreement spelled out); `admin.html` has the English `EVW`. Lists, headings and anything a venue holds of both
    kinds read «εκδήλωση / εκδηλώσεις».
  - the door list (`trapezi.html`): `B` holds the twins; `V.kind` comes from the answer. With **no** token at all the
    page cannot know the kind, so «Σκανάρετε τον κωδικό QR **της εκδήλωσης**» stays neutral on purpose.
- **The lifecycle is the same shape.** The date still drives everything (§1d/§1e): lock at 00:00 the day after,
  delete 7 days later, the couple's phases, the 14-day withdrawal wait, the finder's 7-days-before/2-days-after window,
  the renewals. Nothing branches on the kind except a string.
- **What is sold.** `terms.html` gained **article 0, «Τι σημαίνει εκδήλωση»** in both languages: one definition that
  makes every later «γάμος» in the document read as a baptism too, instead of sixty rewritten sentences. The venue's
  subscription covers both kinds explicitly; the direct package is «Η εκδήλωσή σας» / "Your event" — on index.html too,
  where the 25 € card and both «start» mailtos are neutral and ask the kind outright («Είδος (γάμος ή βάπτιση)»), since
  a mailto is how a direct sale reaches us. **privacy.html (v. 4/10/2026) and dpa.html (v. 4/10/2026) carry the same
  definition** as their own article 0, in both language columns — an interpretation clause in the Terms does not reach
  another document. The Privacy Policy's «Παιδιά» section now says what is true, that at a baptism the honouree IS a
  child and their name is the event's name; and the DPA — the contract a venue signs for the guest data it is
  Controller of — has its subject matter, its categories of data subjects and its documented retention instructions
  written in terms of «εκδήλωση». Both moved in `sitemap.xml`.
- **SEO.** New page **`plano-trapezion-vaptisis.html`** (written for baptisms — νονοί, παιδικό τραπέζι, the whole
  church-then-hall arrival — not the wedding page with the nouns swapped), in `sitemap.xml`, linked from the home page,
  the wedding page and both footers. `index.html`'s title, description, OG tags and JSON-LD now say both kinds. No
  prices were touched.
- **The venue's template is a ROOM, shared by both kinds.** It has no kind of its own and should not get one, but it
  is drawn once (as a wedding) and every event starts from it — so `retypeStarter()` in the worker re-points the words
  the PLANNER wrote (the head-table label, the starter group names, all three languages) to the new event's kind as
  the copy is made. A name the venue typed itself is never rewritten, and a wedding made from a wedding's template is
  word for word what it always was. The same rule runs in the planner (`retypeStarterWords()`) when the type is
  corrected after the fact.
- **Tests.** `node tools/test-api.mjs` — section 20 (`kind: …` / `planner: …` / `print: …` / `venue: …`), 823 checks in all.
- **Still a wedding on purpose (a Κτήμα's only; a company's room has its own kind, section 1j):** the planner's own title for a venue's **template** («Οργάνωση Τραπεζιών Γάμου», with
  a «Νυφικό τραπέζι» starter). A template has no kind, `tr()` is binary, and a third "template" flavour would buy a
  word only the venue ever sees at the price of the whole dictionary rule. What mattered — that those words reached
  every baptism copied from it — is fixed at the copy instead.
- **Not done on purpose:** Hermes still creates weddings only (`takeaseat_control.py` sends no kind, so its events are
  weddings — voice baptisms would be a separate pass); `lab.html` is still a wedding demo; the local, never-synced
  plans in the planner («Ο γάμος μας», «Γάμος {n}») are weddings, because a plan that is not online is not a sale.

## 1j. A company's console (phase 3 of `COMPANIES-PLAN.md`, 2026-11-04)

A company buys events, not a season. It is sold with «+ Εταιρεία» on «Πελάτες», which makes a `venue:` row with
`custType:"company"` and a `per_wedding` licence holding its first event, and hands over the console link (`?co=1`) and key.

- **Paying for one more event.** «+1 εκδήλωση (25 €)» on its card raises the allowance by one and writes the 25 € due, in one
  press. Nothing else moves the allowance. A deleted event still counts; if it was a mistake, press +1 and cancel the due.
- **The agreement.** `POST /venues/:id/agreement` records the tick and its date in `dpaAt`. Until then every other console call
  answers 403 `agreement_required`. The card's «Σύμβαση (DPA)» line shows the date. A Κτήμα still signs on paper.
- **Rooms.** `v.rooms` holds up to 20 (`MAX_ROOMS`); `roomsOf` still reads an old `templateId`, and `setRooms` converts at the
  first write. An event copies a room, so editing a room never changes an event. A company's room has `kind:"company"`, a Κτήμα's
  has no kind. Forgetting a customer removes its rooms.
- **Old designs.** `designFrom` copies a past event's tables. A company may tick names and seats too; a Κτήμα gets
  `people_not_allowed`. Notes never travel (`withoutGuestNotes`). Another customer's plan is refused; a deleted source says so.
- **How long plans are kept.** `PUT /venues/:id/keep`, 1 to 5 years, default 1, for a Κτήμα and a company alike. A shorter choice
  deletes what is already past it within 24 hours, after a warning. Guest notes still go the day after the event.
- **The words.** In the planner `CO_OWNER` makes `tr` look up `o_<key>` before `c_`. A new venue-role string a company can see
  needs an `o_` twin in el, en and de, and a test refuses venue or couple words in them. The console's own words are `isCo()`
  in `venue.html`. A company gets no keepsake mail.
- **Not moved:** live had no `custType` rows when this was built, so there is no tool to move a `couple:` company to a console.
  Admin's dialogs no longer sell one as a `couple:` row, though the API still accepts it and a kind correction can still make one.

## 1k. A γραφείο εκδηλώσεων (phase 4 of `COMPANIES-PLAN.md`, 2026-11-04)

A Κτήμα in everything but its word: same console, rights, phases, price, and one free year per ΑΦΜ through the same `afm:` row.
It signs up itself at `venue.html?of=1#signup`, or picks «Γραφείο εκδηλώσεων» on the form; the row and the signup carry
`custType:"organiser"`. Admin's card says «γραφείο εκδηλώσεων» and its ready replies are «Τιμή γραφείου» and «Υπενθύμιση γραφείου».

- **The agreement.** As a company: the tick at the first opening, `dpaAt`, and 403 `agreement_required` until then.
- **Old designs.** As a company: names and seats on a tick, with a line that this is for the same client only. Notes never travel.
- **The words.** Console: `isOf()`, `ownerW()`, `ownerG()` in `venue.html`. Mails: `setupOffice`, `ownerSignupOffice`. Planner: `OFFICE` and
  the `g_` overlay, on for the γραφείο and for its client through `owner.office` in the plan GET.
- **Public pages.** `grafeio-ekdiloseon.html`, `#grafeia` on the home page, and paragraphs in `terms.html`, `dpa.html` and `privacy.html`.

## 1l. The free online plan (2026-11-06)

Anyone signs up alone at `epikoinonia.html?q=free` (any kind, companies too) with name, email, event date and the
terms tick. `POST /signup/free` makes a `couple:` row with `free:true`, `termsAt`, and a `plan:` with the date; the
claim link is mailed, never answered. An address that already has a plan or console gets its links again
(`recoverMail`), never a second plan. Limits: 3 per IP a day, 100 a day in all (`rl:freesignup:*`), the bot trap,
server.mjs's burst limit and own-Origin check.

- **The cap.** 8 guest tables, on screen (`tableCapFor`, `prof.free` from the plan GET's `free`) and on the server
  (`free_limit` on PUT and on extra plans). The planner's note links `epikoinonia.html?q=unlock`, a contact topic.
- **Unlocking.** Andreas presses «Ξεκλείδωμα (25 €)…» on the card when they paid: `unlockedAt`, a 25 € due on
  «Πληρωμές» (`src:"unlock"`), a mail. From then it is a bought plan: no cap, no idle rule, 5 years' memory, books.
- **Until then.** Phases and retention as a bought direct plan (opensAt null, no withdrawal wait). Memory 2 years
  like a non-buyer; the books keep nothing. Never in «Θέλουν εμένα» for an unopened link.
- **Cleanup** (`freeSweep`): unopened link after 30 days erases the plan; 180 days without an opening sends
  `freeIdle` once, and 14 days later it is erased unless opened (`seenAt`, updated at most daily on open).

## 1m. «We draw your hall from a photo» (improvement A, 2026-12-02)

A κτήμα can ask us to draw its room. Offered on the home page (`#room-photo`, under «Για κτήματα»), in the console
of a κτήμα with no room or with an empty room (never a company or a γραφείο), and on the form as `q=room`
(`kind=venue` only; it reads «Θέλει να του σχεδιάσουμε την αίθουσα από φωτογραφία» on the timeline and in the mail).
- **The photo never passes through our server:** it comes by Viber, WhatsApp or info@. No upload field, on purpose.
- **How Andreas draws it:** the κτήμα signs up, presses «Δημιουργία χώρου», then «Υποστήριξη TakeaSeat…» on the room
  (7 days). The invitation shows in admin's support list; open it, «Ενεργοποίηση επεξεργασίας», draw, save. A κτήμα not
  signed up yet is asked to sign up first (one minute, free year): a room drawn elsewhere cannot be moved into its
  console. About 30–60 minutes a room.
- **Free for now.** If it takes too much time, make it paid or for buyers only; change the four places together.

## 1n. The unseated-guests reminder (improvement B, 2026-12-17)

`seatMail`, called by `lifecycleSweep` for every plan not yet over: one mail 10 and one 3 days before the event, only if
guests still coming have no seat. It says how many, never who; «probable» guests count, cancelled ones do not. Words: `seatsLeft` and its `b_`/`p_`/`c_` twins.
- **Who:** a `couple:` row's main plan with an email, bought or free. Never a venue's event (the venue decides there).
- **When:** 10:00 to 21:00 Athens; a missed day is caught up the day after. Not in a plan's first 24 hours, not within an
  hour of a save, not while the plan is waiting to open or frozen.
- **Once each:** `rec.seatMails = {10: date, 3: date}`, marked before sending and taken back if the mail could not be
  queued. Keyed on the date, so an event that moves is reminded again.
- `noMail` does not stop it: that tick is about related events, this is about their own. privacy.html §2 and §4 say so.

## 1o. Two ways for guests: the view link and «Βρες το τραπέζι σου»

In ☁ one block, «Για τους καλεσμένους», offers both; either can be on, and nothing switches the other off.

- **The view link (`#view=`, role `viewer`)** gets the room, the tables, the names, the seats and the group colours.
  `seatsOnly` in the worker is what it receives: allowlists (`VIEW_PLAN`, `VIEW_TABLE`, `VIEW_FEATURE`, `VIEW_GROUP`,
  `VIEW_GUEST`), no guest notes, statuses, group names, invitations, «Συνεργάτες» or «Πρόγραμμα», and a cancelled guest is left out. The same on the
  old keyless read and on a viewer's PDF. A new field of the plan is not seen by a viewer unless it is added there.
- **The planner** shows a viewer no invitations, group list, «Συνεργάτες» or «Πρόγραμμα», and their CSV, Excel and A–Z lists carry
  names and tables only. A file or a duplicate made from that copy keeps names and seats, no groups (`ownPlan`), and any
  «Αντικατάσταση» import that would erase notes, marks, invitations, groups, partners or programme says how many (`importLosses`). The copy is marked `_seatsOnly`: it is never edited, never sent back (a `PUT` with it is
  refused), and it is replaced by the whole plan as soon as the same browser gets an edit key.
- **The finder** (`trapezi.html`, `POST /find`) is the link to send and the QR for the door. A guest sees their own line
  only; a cancelled guest is not found. It answers from 7 days before the event to 2 days after. Whoever may write guest
  names switches it on, in its own panel. A household's «(συνοδός N)» lines count as one, with its table or tables, so
  a family of six is found by its name; the word «συνοδός» finds nobody; the list at the entrance still shows each person.
  `?lang=el|en|de` before the `#` chooses the page's language (the Amelie invitation passes it). The panel also holds
  the Amelie tick (§1g).
- **Chosen (Andreas, 2026-12-27):** seats only, for every view link. The group colours travel, the group names do not:
  they are the couple's own words. Rejected: keeping «Συνεργάτες» and «Πρόγραμμα» on
  it for the DJ and the photographer; they get those sheets on paper or PDF from whoever prints them.

## 1p. «Μηνύματα στους καλεσμένους» (2026-12-28)

⋯ → «Μηνύματα στους καλεσμένους…», or an invitation's own ⋯: a ready text per invitation (and per guest without one)
with its table. The couple sends it from their own phone; the server sends nothing and never learns a phone number.
Chosen as way B in `docs/decisions/table-messages.md`. Code: `openTell` and `tell*` in the planner.

- **The mark:** `state.told = {guestId: {t: the table's name as told, at}}`, top level and per guest. Not inside
  `parties`: a planner still open on an older version rewrites those and would drop it. It compares names, not ids, so
  a renamed table also shows «Άλλαξε». It means «handed to an app», not «delivered»; it can be set and cleared by hand.
- **It never goes back in time:** ↶ keeps the current marks (`keepTold`), and so does «Ιστορικό» on the server.
- **It stays with this event:** not in a view link, a duplicate, a file or a new event made from an old one.
- **Who:** the couple, a company on its own event, a plan on this device. Not a venue, a γραφείο or support, not after
  the event. Cancelled guests are left out; no message while somebody has no seat.
- Closing the phone's share list marks nobody. Copying does not mark either: the couple presses the button.

## 2. Architecture

```
Browser ──HTTPS──> Caddy (edu-admin-caddy-1, owns :80/:443 on the shared box)
                     │  vhost: takeaseat.gr, www.takeaseat.gr
                     ▼
             takeaseat-api  (Docker container, Node 22)
              ├─ serves the static app files (index/planners/consoles/legal)
              └─ same API logic as the Cloudflare worker, over SQLite
                     ▼
             SQLite  /data/wedding.db  (WAL)  — Docker volume takeaseat_tas_data
```

- The API logic is written **once** in `wedding-sync-worker.js` (originally a Cloudflare Worker).
  At Docker build it's copied to `server/worker.mjs`; `server/server.mjs` wraps it with a tiny
  SQLite-backed KV adapter and a static file server. **Edit the API in `wedding-sync-worker.js` only** —
  `worker.mjs` is generated (git-ignored).
- **Data model**: one SQLite table `kv(key TEXT PRIMARY KEY, value TEXT)`, value = JSON. Keys:
  `venue:<id>`, `plan:<id>`, `code:<synccode>`, plus a venue index. Same shape the Cloudflare KV used.
- **Shared server**: the box `178.104.158.125` (Hetzner, Germany) also runs the **LIVE
  educationproject.gr** business (the `edu-admin` stack — Caddy, Next app, Postgres, E-Lab).
  **Do not break edu.** Caddy is shared; takeaseat is just another vhost on it.

## 3. Repository layout

| Path | What |
|---|---|
| `index.html` | Marketing home page (Greek, B2B + couples tier). Footer links to legal pages; the year "2026" is the hidden link to `/lab.html`. |
| `planner.src.html` | **THE planner source.** One file with all three UI languages embedded (`T_ALL`) and `__LANG__` / `__MODE__` / `__TITLE__` placeholders. Edit only this. |
| `tools/build-planner.mjs` | Builds every planner output from the source: 3 language files + 3 `.artifact.html` twins + `lab.html`. `--check` fails if outputs are stale. |
| `tools/dev.mjs` | Local dev server (`node tools/dev.mjs` → http://127.0.0.1:8080, loopback only): the real server over an in-memory KV. |
| `hermes/takeaseat_control.py` | **Hermes voice shim** (Andreas's local voice/watch assistant, `C:\Users\andre\hermes`). Headless local process that registers "TakeaSeat τραπεζολόγιο" and forwards each spoken question to the live API. Config in git-ignored `hermes/.env` (see `.env.example`). Autostarts via the Startup shortcut `TakeaSeatHermes.lnk`. Writes only ever go to venues listed in `TAKEASEAT_OWN_VENUES` — never to a venue we have sold to. Creating is propose → «επιβεβαιώνω στο TakeaSeat» (§1e). «τι έχει σήμερα το TakeaSeat;» (`takeaseat_dailybrief`) reads admin.html's «Σήμερα» aloud, read-only. `sim_match.py` runs Hermes's real matcher over the registered apps; `test_takeaseat_control.py` tests the shim with the API stubbed. |
| `seating-planner.html` / `-de.html` / `-el.html` | **Generated** seat editor — EN / DE / EL. Do not hand-edit. |
| `seating-planner*.artifact.html` | **Generated** claude.ai-artifact twins (the file minus its `<head>/<body>` wrapper). |
| `lab.html` | **Generated** sandbox build (Greek, `MODE=lab`: demo data, storage under `weddingSeatingPlanner.lab.*`, no gate). |
| `admin.html` | Owner console (create/manage venues, licenses). |
| `venue.html` | Venue console (a κτήμα: log in with venue key → create weddings → copy couple links → 🔑 rotate key). |
| `plano-trapezion-gamou.html` | Long-form couples page («πλάνο τραπεζιών γάμου»), with its own FAQ JSON-LD. |
| `plano-trapezion-vaptisis.html` | The same for parents («πλάνο τραπεζιών βάπτισης», §1i) — its own words, not a copy. In `sitemap.xml`. |
| `dorean-schedio-trapezion.html` | The free online plan's own page («δωρεάν σχέδιο τραπεζιών», §1l): sign-up buttons per kind, demo vs free vs unlock, terms 8Β rules. Tests keep its numbers equal to the terms and the server constants. In `sitemap.xml`. |
| `privacy.html` / `terms.html` / `dpa.html` | Legal (GR+EN). Privacy+Terms are publishable; DPA has per-signature blanks. |
| `wedding-sync-worker.js` | **The API logic** (shared by the Cloudflare worker and the self-host server). |
| `server/server.mjs` | Self-host server: SQLite KV adapter + static server + rate limiting + disk guard. |
| `server/Dockerfile` | Builds `takeaseat-api`. Copies the app html + worker.mjs into the image. |
| `server/docker-compose.yml` | Runs the container (hardened: cap_drop ALL, no-new-privileges, mem/pids limits) on the `edu-admin_internal` network. |
| `server/backup.sh` | Nightly local encrypted SQLite backup (deployed as `/opt/takeaseat-backup.sh`). |
| `server/offsite-push.sh` | Nightly off-site push to Backblaze B2, age-encrypted (deployed as `/opt/offsite-push.sh`). |
| `server/uptime-check.sh` | 5-min health check (`/health` via Caddy, real TLS) + auto-restart + alerts + daily backup-age/disk checks (deployed as `/opt/takeaseat-uptime.sh`). |
| `server/deploy.sh` | The deploy: weekend guard, backup, build with tests, health wait, automatic rollback (runs on the box). |
| `server/alert.sh` | Shared alert mail helper for the host scripts (deployed as `/opt/takeaseat-alert.sh`). |
| `server/pdf.mjs` | PDF renderer (pdfkit + DejaVu fonts): floor plan and keepsake. `node tools/pdf-sample.mjs <plan.json> <out>` renders samples. |
| `server/ops/` | `Caddyfile.takeaseat` (copy of the live site block + planned www redirect), `cron.d/` (the host cron files), `REBUILD.md` (new server from zero). |
| `.github/workflows/monitor.yml` | External uptime monitor (GitHub Actions, every 10 min) — opens/closes the issue "takeaseat.gr down". |

> **Editing rule:** edit `planner.src.html` only, then run `node tools/build-planner.mjs` — it regenerates the three
> language files, their `.artifact.html` twins and `lab.html` in one go. Commit the source **and** the outputs
> (the Docker image copies the outputs). UI strings live in the `T_ALL` dictionary near the top of the script
> (keys must exist in all three languages; missing keys fall back to Greek).
>
> The build refuses to run on two classes of mistake: **i18n** (a key missing from a language, a different set of
> `{placeholders}`, a duplicate key, a `tr()` key that does not exist) and **undeclared identifiers** — `name = …` where
> `name` is never declared anywhere in the file. The planner runs in strict mode, so that throws a ReferenceError the
> moment the path is taken; it shipped once (`invRename` kept assigning a deleted `invRen`, which killed every rename
> and merge) and `node --check` cannot see it. If the second guard ever fires on something legitimate, the fix is a real
> declaration — do not delete the guard.

## 4. How to access everything

Actual keys are in **`ACCESS.local.md`** (git-ignored, next to this file on Andreas's PC) and in
Andreas's password manager. Summary of *what exists*:

- **The server**: SSH as root to `178.104.158.125` with the key `~/.ssh/hetzner`.
- **Owner console** `admin.html`: needs the `OWNER_KEY` (also set in `/opt/takeaseat/server/server.env` on the box).
- **Venue console** `venue.html`: needs a venue key `<venueId>.<secret>`. The owner's own venue is **Jockey**.
- **Seat editor**: no password — the link *is* the credential, always in the URL `#fragment` (never sent to the
  server or logs): couple `?plan=<id>#key=<editKey>`, venue `?plan=<id>#vkey=<venueKey>` (`&preview=1` = as the couple
  sees it), view-only `?plan=<id>#view=<readKey>`, support `?plan=<id>#support=<key>`, new couple `#claim=<token>`.
  Reading a plan needs one of these (or a linked sync code); the plan id alone is not enough since 2026-09-18.
- **Andreas's private quick-access page** (phone-friendly, tap-to-open editor + venue key):
  a private Claude artifact — URL is in `ACCESS.local.md`.
- **Domain/DNS**: takeaseat.gr at **Papaki** (apex + www A-records → the server IP).
- **Email**: `info@takeaseat.gr` is a real **Papaki mailbox** (SecureMail, included with the domain plan). The app sends
  through it: `SMTP_HOST=smtp.securemail.pro`, `SMTP_PORT=587` (STARTTLS — 465 and `mail-gr.securemail.pro` are blocked
  from the box), `SMTP_USER=info@takeaseat.gr`, `SMTP_PASS` in `server.env` (Andreas types it in; I never handle it).
  SPF already covers it; **DKIM is not published yet** and DMARC is `p=none` (§8).
- **Admin key recovery**: if the `OWNER_KEY` is lost, `admin.html` → "Forgot the admin key?" mails a one-hour, one-use
  link to the recovery address on `meta:owner`. The link mints **one** new key, shown once; the server keeps **only its
  SHA-256**, so a copy of the database never opens the console. Claiming it also retires every other link still in
  flight, so the key he has just filed away is the only one. The `OWNER_KEY` in `server.env` always keeps working.
  The address itself is set in the console's **Admin access** card and **only counts once it is confirmed from that
  address** (`verify-owner` token → `/admin.html#verify=…` → `POST /verify`), exactly like couples and venues: a typo
  must never become the only way in, and a stranger who reaches the console once must not be able to keep it. That also
  means **the address cannot be set while the mail sender is off**. Revoking a recovered key needs the `server.env`
  key itself (`would_lock_out` otherwise) — being signed in with the recovered key is not enough.
- **Backblaze B2** (off-site backups), **Cloudflare** (legacy, being retired), **Hetzner** — all Andreas's accounts.

### Recover a lost key from the database
```bash
DB=/var/lib/docker/volumes/takeaseat_tas_data/_data/wedding.db
# a couple's edit key:
sqlite3 "$DB" "select json_extract(value,'\$.editKey') from kv where key='plan:<planId>';"
# a venue key:
sqlite3 "$DB" "select json_extract(value,'\$.key') from kv where key='venue:<venueId>';"
# list everything:
sqlite3 "$DB" "select key from kv;"
```
A venue can also self-rotate its key in the 🔑 panel of `venue.html` (old key dies immediately; after that the owner
API returns `key:null` for it — use **Reset key** in `admin.html` for a venue that lost it). **Do not use the DB to open
a couple-owned plan**: the promise to couples is that TakeaSeat only enters by their invitation (§1b).

## 5. Deploy / update

All changes ship the same way — commit here, then deploy on the box with `deploy.sh`:
```bash
# from your PC:
git add -A && git commit -m "..." && git push origin main
# on the box (Monday–Thursday in the season; Fri–Sun needs --force):
ssh -i ~/.ssh/hetzner root@178.104.158.125
bash /opt/takeaseat/server/deploy.sh
```
`deploy.sh` takes a backup, tags the live image `takeaseat-api:prev`, pulls, builds (the build runs
`tools/test-api.mjs` and the stale-planner check — a failure deploys nothing), starts, and waits up to 60 s for
`https://takeaseat.gr/health` `{"ok":true}`. If it never gets healthy it puts `:prev` back, mails an alert and exits 1.
It ends with the startup log (migration / mail / pdf) and a list of host files that differ from the repo.
- **First run** (done 2026-09-19, commit e75b1e8): deploy.sh was not on the box yet, so it ran as
  `git fetch && git show origin/main:server/deploy.sh > /root/deploy-first.sh && REPO_DIR=/opt/takeaseat bash /root/deploy-first.sh --force`.
  The new host scripts + cron files were installed the same day; the previous copies are in `/root/host-backup-20260919/`.
- **Host files** are copies, not deployed by deploy.sh. Install `alert.sh` first (the others call it):
  `install -m 755 server/alert.sh /opt/takeaseat-alert.sh`, then `backup.sh` → `/opt/takeaseat-backup.sh`,
  `uptime-check.sh` → `/opt/takeaseat-uptime.sh`, `offsite-push.sh` → `/opt/offsite-push.sh`, and
  `install -m 644 server/ops/cron.d/* /etc/cron.d/`. Test with `/opt/takeaseat-alert.sh test "install check"` (one real
  mail) and `/opt/takeaseat-uptime.sh; echo $?` (silent, 0). `/opt/offsite-push.sh` also pushes the amelie, edu and elab
  backups — keep those lines when you edit it.
- **Caddy** changes (rare): edit `/opt/edu-admin/Caddyfile`, **back it up**, run `docker exec edu-admin-caddy-1 caddy validate --config /etc/caddy/Caddyfile`, reload, then verify **both** takeaseat and educationproject.gr return 200.
- **Legacy Cloudflare worker** (`wedding-sync`): dormant, no longer used by the app (client `SYNC_URL=""`,
  GitHub Pages redirects to takeaseat.gr). Safe to ignore or delete. Its KV namespace `wedding-plans`
  was already deleted.

## 6. Operations

**Backups (all in `/opt/backups`, cron in `/etc/cron.d/`):**
- `takeaseat-backup` — 03:10 — WAL-safe snapshot → gzip → **age-encrypt** → `takeaseat-*.db.gz.age`, kept at most 14 days.
  After «backup ok» it writes the time into `backup-ok` beside the database; the app reads it as `/data/backup-ok` and
  «Σήμερα» shows a system line when the last good backup is more than 2 days old (OPERATIONS-PLAN.md §7, phase 6).
- `offsite-push` — 03:40 — age-encrypts every backup (edu + elab too, which are otherwise plaintext) and
  `rclone copy`s them to Backblaze **B2 bucket `TakeaSeat/backups`**, 21-day retention. B2 only ever holds ciphertext.
- The **age private key is OFF the box** (Andreas's password manager). Without it, backups can't be decrypted.
- **Restore:** `rclone copy b2:TakeaSeat/backups/<file>.age . && age -d -i <privkey-file> <file>.age > out.gz && gunzip out.gz`
  (or use a local `/opt/backups/*.age`). Verified working.

- **Backups fail loudly**: `takeaseat-backup` and `offsite-push` exit 1 and mail an alert on any failed step; "backup ok"
  / "off-site push ok" in `/var/log/*.log` means it worked. B2 retention is pruned by the script (`B2_PRUNE=1`, needs a
  key with deleteFiles). With a no-delete key: bucket lifecycle rules (20+1 days; amelie 14+1) and `B2_PRUNE=0` in
  `/etc/cron.d/offsite-push` (steps in §8).

**Monitoring**, two layers:
- **On the box** (`takeaseat-uptime`, */5): `/health` through Caddy with real TLS, restart on failure, alerts through the
  edu-admin app's SMTP (hourly while down, once on recovery); once a day it warns if the newest backup is older than
  26 h or the disk is over 85 %.
- **Outside** (GitHub Actions `monitor`, every 10 min): `/health`, valid TLS, certificate > 14 days. On failure it opens
  the issue "takeaseat.gr down" (GitHub emails Andreas) and closes it on recovery. GitHub pauses scheduled workflows
  after 60 days without repository activity — re-enable in Actions → monitor.
- **Rebuild from zero**: `server/ops/REBUILD.md`.

**Database:** SQLite WAL. The main `.db` file can look small/old because recent writes sit in the `-wal`
sidecar until checkpoint — that's normal; reads through sqlite3 or the app see current data. `PRAGMA
integrity_check` should say `ok`. Not exposed to the internet (only the container reaches it).

## 6b. Data-loss incident 2026-09-09 and the protections that followed

At 09:56 (Athens) the live "Andreas & Lina" plan was overwritten with an untouched default plan pushed by an
in-sync Greek-build device (either the ⋯ → "Επαναφορά σχεδίου" confirm, or the old conflict handler that
adopted the server's timestamp without its plan and then overwrote it). Restored at 10:02 from the 03:10
age-encrypted backup (decrypted on the box with the private key fed via stdin and shredded — never on disk).
Protections now in place:
- **Server keeps the last 30 versions of every plan** (`hist:<planId>`, capped at 3 MB) on every PUT;
  `GET /plans/:id/history` and `POST /plans/:id/restore {updated}` (edit key or sync code). In the planner:
  ⋯ → "🕘 Ιστορικό εκδόσεων" → Επαναφορά.
- A 409 conflict now adopts the whole server plan or retries later — never just its timestamp.
- **The server refuses a save that wipes a plan** (≥5 guests → 0) with `422 wipe_refused` unless the body carries
  `allowWipe:true` (the client sets it only for reset / undo / redo). The client has the same guard and, when it
  fires, marks the profile `unsynced` and re-pulls the server copy.
- A cloud-linked profile whose **local copy is missing or unreadable** (`loadError`, shown as a toast) is marked
  `unsynced`: it force-pulls the server plan and cannot push anything until that pull succeeded.
- Resetting a plan that has guests asks twice, the second time with the guest count.
- To restore from a backup by hand: `age -d -i <key-from-stdin> ... | gunzip | sqlite3 → select value from kv
  where key='plan:<id>'` then `PUT /plans/<id>` with `X-Edit-Key` and `baseUpdated` = current `updated`.

## 7. Security posture (done)

CORS locked to `https://takeaseat.gr`; per-IP rate limiting + disk-full guard on writes; strict
CSP + security headers (via Caddy); container hardened; edit keys are fragment-only; deleting a venue
cascade-purges its plans; venues can rotate their own key; backups encrypted at rest and off-site.

## 8. Open items (need Andreas / a decision)

1. **Company + DPA**: Andreas will register the legal company later. Once he has the **ΑΦΜ / legal name /
   address**, fill the `[bracket]` blanks in `dpa.html` (Processor side) — the public Privacy/Terms are
   already done. A lawyer glance is recommended before signing large venues (not blocking).
2. **2FA**: enable two-factor on the **Hetzner** (controls the whole server), **Cloudflare**, and **Papaki** accounts.
3. **Deferred hardening** (skipped as too risky to do unattended on the live shared box): run the
   container as a **non-root** user and move it off the shared `edu-admin_internal` network onto its own.
4. **First real customers**: only Andreas's own wedding (Andreas & Lina, venue Jockey) + test plans exist so far.
5. **Mail sender** (§1c): the mailbox exists (Papaki/SecureMail `info@takeaseat.gr`, listed as a sub-processor in
   `privacy.html` / `dpa.html` since 2026-09-21). What is left: **Andreas puts `SMTP_PASS` into `server.env`** and
   restarts — the log must say `mail: SMTP login ok` — then one real end-to-end test (a claim mail) before the
   mail-dependent features (recovery, keepsake, renewal reminders, admin key recovery) count as live. Still to ask
   Papaki: **DKIM** for the domain (SPF is fine, DMARC is `p=none`), whether the 500-mails limit is per day, and which
   country the mailbox is hosted in (the privacy page says ΕΕ). Andreas should also forward the mailbox to Gmail.
5b. **Set the admin recovery address** to `andrewstamelakis@gmail.com` in `admin.html` → Admin access. It can only be
   done **after** item 5 (the address is confirmed by a mailed link, so the sender must work), and the confirmation mail
   has to be opened from that address. Until then the `OWNER_KEY` in `server.env` is the only way into the console.
6. **Couples and the 14-day withdrawal right (decision + lawyer)**: the online planner is a *digital service*, so couples
   keep 14 days to withdraw (pro rata → nearly the full 19€ back). The terms now carry a compliant interim clause.
   Options researched 2026-09-19 (scratch notes, summarised): **A** free planner, 19€ buys the downloadable "export pack"
   (PDF floor plan, keepsake, Excel) — the right ends at the first download with express consent (recommended);
   **B** keep the paid plan as is (compliant, weak); **C** 14-day free trial converting to 19€ (card up front).
   Online sales will also need the new withdrawal button (ν. 5317/2026, art. 3ζα). Needs Andreas's choice + a lawyer.
7. **Renewals need mail**: a season renews automatically only after the 30/7-day reminder mail went out; while mail is
   off (or a venue has no email) the licence is flagged `renewSkipped` in admin.html and must be renewed by hand.
7b. **Season length** for venue licences: not decided yet (renewal = same dates next year). Note: creating weddings is
   blocked before `seasonStart` — revisit when the season is defined (venues book next season's weddings in winter).
8. **Monitoring**: a free GitHub Actions monitor (`.github/workflows/monitor.yml`, every 10 min, opens an issue → email)
   runs until Andreas picks a dedicated service (UptimeRobot / Better Stack) — to discuss.
9. **Backblaze key**: the server's B2 key can delete backups (checked 2026-09-19; bucket `TakeaSeat`, region
   eu-central-003 Amsterdam). Andreas: create a key without `deleteFiles` in the Backblaze console, put it in
   `/root/.config/rclone/rclone.conf` on the box, and move the 21-day retention to a bucket lifecycle rule.
10. **Emergency access**: none yet (Andreas's decision) — revisit before the first busy season.
11. **2FA** is still Andreas's to switch on (Hetzner, Cloudflare, Papaki, GitHub). GitHub Pages was turned off 2026-09-19.

## 7b. Product features added 2026-09-19

- **Planner**: search also finds seated guests («→ table», jumps there); **long tables** (shape `rect`, both long sides);
  **Excel**: export guest → table (CSV, UTF-8 BOM, `;`) and import names from CSV/TSV/paste with preview (groups,
  invitations, tables); print dialog «Εκτύπωση & PDF» with **floor-plan PDF** and, after the wedding, the **keepsake PDF**;
  printed lists carry the plan name, wedding date and print time; wedding date in Access (couples on their own plan);
  after the wedding a calm view-only strip; «Βοήθεια & επικοινωνία» in the ⋯ menu. View links are now truly read-only.
- **Venue console**: wedding date required, grouped/sorted list with search, progress and last change per wedding, PDF
  downloads, locked chips, soft delete + «Διαγραμμένοι γάμοι», licence/renewal toggle, help dialog + legal footer.
- **Admin console**: venue «Edit…» (public contact vs private notes, licence with explicit Unlimited, auto-renew,
  per-venue after-the-wedding override), renewal invoice badges, trash restore/erase, "After the wedding" settings with
  plan exceptions (paste a link), couple wedding dates and overrides.
- **Legal pages** (version 19 Sep 2026): both customer types, the real lifecycle, sub-processors (Hetzner DE, Backblaze
  EU-Central NL), honest access wording, interim couples' withdrawal clause + model form, venue auto-renewal. One
  identity block per page with `[bracket]` placeholders until the company exists. A lawyer review is still pending
  (15 points listed by the drafting agent — see the 2026-09-19 session; the main ones are in §8.6).

## 9. Critical gotchas

- **Deploy with `server/deploy.sh`**, not by hand. It refuses Fri–Sun in the season (use `--force` only when no
  wedding can be affected) and rolls back an unhealthy build.
- **Public repo → no secrets in git.** `server.env`, `rclone.conf`, the age private key, edit keys — all stay out.
- **Locally, run `node tools/dev.mjs`, not `node server/server.mjs`.** The server imports `server/worker.mjs`, which is an
  untracked *copy* of `wedding-sync-worker.js`; `dev.mjs` refreshes it first (the Docker build copies it the same way).
  Starting the server directly silently serves whatever the old copy contained — it cost an agent a wrong test result.
- **Shared box runs the live educationproject.gr business.** Caddy owns 80/443. Back up the Caddyfile and
  `caddy validate` before any reload; confirm edu still serves 200 afterward.
- **`worker.mjs` is generated** from `wedding-sync-worker.js` at build — edit the source, not the copy.
- **Planner outputs are generated**: never hand-edit `seating-planner*.html` or `lab.html` — edit `planner.src.html`
  and rebuild (`node tools/build-planner.mjs`), or the next build silently overwrites your change.
- **Planner UX (2026-09-08 redesign)**: tap/click a table → the canvas glides onto it and a seat list opens (right
  panel on PC, bottom sheet on phone); type a name + Enter for the next seat, with suggestions from unseated guests.
  Floor textures are procedural inline SVGs (no asset files; CSP `img-src data:`). Fonts are system stacks — the CSP
  blocks Google Fonts, so don't add `<link>` fonts without also changing the Caddy CSP.
- **Review pass (2026-09-09)**: a 9-lens adversarial review found 83 issues; the real ones were fixed (uncommitted
  seat-row text leaking into another table, Enter seating an unwanted suggestion, XSS via group ids, unbounded
  capacity from a shared plan, server crash on a malformed URL, mobile sheet/drawer stacking, iOS input zoom, print
  clipping, lab talking to the live cloud — now local-only, and more). The Docker build now refuses stale planner
  outputs (`--check --no-twins`) and the build script enforces i18n completeness across the three dictionaries.
- **Controls (2026-09-09)**: undo/redo (↶ ↷ in the app bar and the phone bar; Ctrl+Z / Ctrl+Y) — one snapshot per
  saved change, per plan; "Aa" view menu on both PC and phone: guest names full / short («Ανδρέας Σ.») / initials
  («Α.Σ.»), name size, table-number size, zoom. `state.nameMode` / `state.tableFontScale` are saved with the plan.
- **Table chooser** (`#tablestrip`, chips with occupancy bars): on PC a 176 px column right of the floor, which the
  seat panel replaces when a table is selected (the right side is always "tables"); on phones it sits under the canvas.
- **Phone overview ⇄ table**: under the canvas sits the table chooser.
  In the overview the canvas is sized to the floor fitted to the screen width (`layoutCanvas`) and the list takes
  the rest; tapping a chip glides onto that table and opens the seat sheet; ✕ on the sheet, "⤢ Όλα", or zooming
  all the way out return to the overview. Zooming in (>1.25× fit) grows the canvas and shrinks the list; ⌄/⌃
  collapses it (remembered per device).
- **Guided tour**: starts automatically on a device's first visit (flag `weddingSeatingPlanner.tour.v1` in
  localStorage) and again from ⋯ → "❓ Οδηγός χρήσης" or the "?" button (PC). Two flows chosen by screen width
  (`tourSteps()`). Since 2026-09-10 the tour is OPT-IN: a first visit shows one centred **welcome card**
  (`startWelcome`/`maybeWelcome`, flag `weddingSeatingPlanner.welcome.v1`; texts `welcomeTitle`, `welcome1..3`, the link
  line only when the profile has a cloudId) with "Ξεκινάω" and "Δείξτε μου τα βήματα" (= the spotlight tour).
  Tour cards: phone = tables list → names sheet → 👥/hold → ⋯ (4); PC = guests → seat panel → floor → ☁ → ⋯ (5).
  One sentence per card, every card has ✕ and "Παράλειψη οδηγού". Two testers found longer versions exhausting —
  do not add cards or sentences. Texts live in `T_ALL.<lang>.tour`. Spotlight = `#tourSpot` box-shadow.
- **Contextual hints** (`HINT_ENTER`, `HINT_HOLD` in localStorage): one line inside the seat sheet ("Γράψτε όνομα,
  Enter → επόμενη θέση.") until the first new name is seated; the hold-to-move toast only fires when a finger tried to
  drag a table and the floor panned instead (never on a tap).
- **Phone keyboard** (`syncKeyboard`/`revealField`, CSS `--kb` + `body.kb`): iOS/Android keep the layout viewport
  full-height under the keyboard, so the fixed bottom sheet used to be painted behind it. We measure the hidden strip
  with `visualViewport`, lift `#focus`/the drawer above it and scroll the active row (and its suggestions) into the
  visible part. Cannot be emulated in DevTools — test on a real phone via lab.html.
- **Less at once (tester feedback 2026-09-10)**: ⋯ menu = 4 rows (share, groups, print, guide) + «Περισσότερα…» with
  captions; phone drawer shows guests first with «Τραπέζια & χώρος» folded (`#toolsSec`, remembered per device);
  seat-sheet footer hidden on phones (Γέμισμα/Άδειασμα live under ⚙ via `openFillMenu`/`clearTableSeats`); search box
  hidden until 8+ unseated; `body.far` (zoom < 0.4, hysteresis 0.5) shows one big number per table at overview zoom;
  empty seats drawn as small chairs; pill bottom bar, borderless app bar. Andreas explicitly wants Aa/undo/zoom in the
  bottom bar — keep them.
- **Icons (2026-09-10)**: one monochrome stroke set lives in an inline SVG sprite at the top of `<body>` (`<symbol id="i-…">`),
  used as `<svg class="ic"><use href="#i-name"/></svg>` in markup or `ICON("name")` in JS. `.ic{pointer-events:none}` keeps every
  click on the button (the popover closers compare `e.target`). Dictionary labels carry NO emoji prefixes any more — a button
  that needs an icon holds `<svg>` + `<span data-t="…">`. Text glyphs that stay: ⋯ Aa − ＋ ? ✕ and the arrows in the layer menu.
  Cloud state: `setCloudDot` writes into `#cloudTxt` (hidden on phones) and toggles `on/err/pending` on `#cloudBtn`.
- **Plan name on phones**: `.planname` (ellipsis) with the native `<select>` laid invisibly on top — a tap still opens the
  phone's picker; `#appbar .spacer` is hidden ≤900px so the name gets the whole middle of the bar.
- **Starter plan**: 1800×1400 stage, 4×3 grid centred (DEFAULT_POSITIONS), dance floor at y 1040 under row 3, head table at
  (900,1290); grass retuned to soft sage (`texGrass`, base #8aa970). Existing plans keep their own geometry.
- **Load-order rule (bug found 2026-09-10)**: `let state = loadPlan(...)` runs at the TOP LEVEL of the script, so every
  `const`/`let` that sanitizePlan / migrateLayout / ensureProfiles touch must be declared ABOVE it (function declarations are
  hoisted, consts are not — a TDZ ReferenceError is swallowed by loadPlan's try/catch and the plan silently becomes the
  default). `isNum` and `FEATURE_KINDS` sat below it since the 2026-09-09 review pass: every LOCAL-ONLY plan (the lab, any
  profile without a cloud id) reloaded blank; cloud-linked profiles survived only through the unsynced → force-pull path.
  Smoke test after touching that area: save a plan, reload, check `loadError===""` in the console.
- **Touch: one gesture per thing** (2026-09-10, Andreas: holding a name opened an edit menu on top of the move). On phones a seated
  name is moved by HOLDING it ~⅓ s and dragging (`seatHold`, same feel as tables: lift, glow, drop on another chair = move/swap);
  a TAP picks it (pick bar: tap a chair · edit · unseat); a long press never opens the guest editor on touch (right-click still
  does with a mouse). Seats are `draggable` only with a mouse (iOS would start a native drag session otherwise).
- **Touch drag you can see** (2026-09-11, Andreas: "my finger hides where I'm dropping"): in `seatHold` the lifted pill floats
  `LIFT`=48 screen px above the finger; the drop target is the chair nearest to the PILL (not the finger) within `REACH`=46 px,
  shown enlarged + ringed (`.seat.snap`), and `#dragtag` at the top says "→ 3 · θέση 5" (green) or "↔ Μαρία" (amber = swap).
  Chair positions are measured once at lift and shifted when the floor edge-pans (finger within 36 px of the canvas edge).
  Gotchas fixed by review: the pill's delta is appended AFTER the seat's own `translate(-50%,-50%) rotate(-rot)` (so it stays
  in stage axes on rotated tables) and that base transform is restored on finish; the source `.table` gets z-index 60 for the
  drag (tables are stacking contexts); the snap enlargement uses the separate CSS `scale` property (an inline transform would
  beat a class rule); chairs under the sheet / pick bar are skipped as targets.
- **Desktop feedback pass (2026-09-13)**: grab the empty floor to pan (mouse; `panState`, a drag never counts as the
  floor click); a name dropped / tapped onto a TABLE takes a free chair next to someone (`freeSeatFor`, `placeInTable`,
  `wireDiscDrop`; touch drags fall back to the disc under the pill); the search box is always shown on PC and sticky while
  the list scrolls; empty chairs paint above neighbouring name pills (z-index 2 vs 1); decor/table handles fade out with a
  0.6 s delay and stay while the item is selected (`.sel`, set in makeDraggable's pointerdown, cleared by a floor click);
  a name that would collide takes the NEAREST free spot around its chair (`placeNear`, stage frame): first it slides
  along the chairs (sideways, into the free space beside the table, up to its own width), only then the nearest spot in
  any direction with outward preferred; empty chairs, the disc and already-placed names are obstacles; each moved name is
  tied to its chair by a dot + thin leader (`seatLeader`). A table with no collision renders exactly as before. Head-table
  names do the same along their row. Andreas rejected two earlier versions (2026-09-14): the radial second-ring stagger
  and a shared outer circle ("use the space next to the table, don't drift toward other tables") — keep names hugging
  their own table. Hovering a name brings it (and its table) to the front.
- **Invitations** (`state.parties` [{id,name}], `guest.partyId`): created while typing names ("Οικ. Παπαδόπουλου:" on its
  own line groups the names below it until a blank line), edited per guest in the guest editor (datalist of existing
  invitations), shown as subsections of the guest list (`.pparty` header: tap = pick the whole party, its grip = place
  menu → table seats everyone, drag it on PC, pencil = rename / empty name = dissolve), `placePartyInTable`, auto-seat keeps
  parties together and joins members already seated, print shows "· invitation" after each name plus an "Προσκλήσεις"
  section with every member's table. `pruneParties` drops empty parties; sanitizePlan validates `partyId`.
  Semantics fixed by review: a party gesture (header tap / grip / drag / drop) seats ONLY `partyUnseated(pid)` — members
  already at a table stay put (the header shows "shown / total" under a filter); one save + one undo step per gesture
  (`placeGuestInSeat(…, quiet)` returns the touched tables); renaming to an existing name merges; dropping a name back on
  its own table is a no-op; `seatNeighbours` knows the head table's row + ends.
- **Letter case** (2026-09-13, Andreas: "turn lower case to upper case across all tables/lists, removing τόνους;
  upper → lower only if possible"): a DISPLAY mode in the Aa menu (`state.nameCase` asis/upper/lower) — the stored
  spelling never changes, so ΚΕΦΑΛΑΙΑ ↔ Πεζά is lossless for anything typed with accents. `upperGreek` drops the tonos
  (keeps dialytika: Ναΐμ → ΝΑΪΜ); `lowerGreek` capitalises ALL-CAPS words and restores the accent only for first names in
  `GREEK_FIRST` (~330 names → `GREEK_FIRST_MAP`); other words stay accent-less (a one-time toast says so). `guestName(id)`
  returns the displayed form, `rawName(id)` the stored one; `commitRow` treats a blurred row equal to either as "no rename".
  `partyName`/party headers/print use `caseName` too.
- **Προσκλητήρια from the sheet** (2026-09-13, Andreas: "pick the last 4 people and create a Προσκλητήριο I can name"):
  gear menu → "Προσκλητήριο…" (`#menuParty`) or the PC footer `#fParty` → `startPartySelect(t)`: every occupied row gets a
  check box (`.fchk`, row click toggles, inputs inert), a bar `#partysel` shows the count and a name field pre-filled with
  the surname most of the picked names share (`suggestPartyName`: majority `surnameStems`, shown in the spelling most of
  them use) or an existing invitation of one of them; Enter/Δημιουργία →
  `makePartyFromSelection` (`ensureParty` merges by name, one save). Escape / another table / unfocus end it. Greek wording
  is now "προσκλητήριο" everywhere (was "πρόσκληση"). Print: ⋯ → Εκτύπωση opens `#printModal` — "Ονόματα ανά τραπέζι"
  (as before) or "Προσκλητήρια ανά τραπέζι" (`buildAndPrint("parties")`: per table one line per invitation with how many of
  its people sit there, singles by name; `state.printMode` remembered without an undo step).
- **Merge by drop** (2026-09-13, Andreas: "drag a table on another should merge them and even increase the seats"):
  `makeDraggable` got `hooks` {move, clear, drop}; `tableHooks()` highlights the table under the dragged centre
  (`mergeTargetFor`: inside the disc, or the head table's rotated rectangle; `.table.mergeto`, `#dragtag.merge`
  "Συγχώνευση με «3»") and on drop puts the table back where it was and asks (`confirmAction`, own skip key
  `MERGE_SKIP_KEY`, title "Συγχώνευση τραπεζιών"). `mergeTables(src,dst)`: `resizeSeats(dst, max(capacity, seated+incoming))`,
  everyone moves over, the source is removed, one save, toast with ↶. `confirmDelete` is now a wrapper of `confirmAction`.
- **Auto-seat v2** (2026-09-13, Andreas: "auto-fill by group and name similarity"): chunks = whole invitations, then
  families (unseated names sharing a surname stem inside one colour group — union-find over `surnameStems`: tokens that
  are not known first names with the Greek ending dropped, ΚΟΤΣΩΝΑΣ/ΚΟΤΣΩΝΑ → ΚΟΤΣΩΝ), then singles; ordered by colour
  group then size; each chunk goes to the table with the best affinity (rest of its invitation +8, same surname +4, own
  group +2 / only strangers −3), ties to the first table with room; a chunk bigger than any free block is split over the
  emptiest tables.
- Review fixes for the four features (15 confirmed): Σοφία wins over Σοφιά (first spelling wins in the map); the merge
  toast key clashed with the guest-import key (now `tTablesMerged`); a merge that would pass 30 seats is refused with a
  toast (the sanitizer clamps capacity at 30 — a bigger table would lose chairs on reload); a name still being typed is
  flushed before a merge; the invitation suggestion uses the stored spelling; the selection survives a second press of
  the button, ticks never steal focus from the name field, and names removed from the table (×, undo, move) drop out of
  the ticks (`partySelIds`); the footer is a real 2×2; the ⋯ "ask again" entry covers merging; auto-seat orders
  stragglers-of-a-seated-invitation → bigger chunks → colour group (group-first fragmented the free blocks);
  `surnameStems` yields at most one stem per guest (last usable non-first-name token, "+ συνοδός" ignored) so shared
  first names cannot chain strangers into one "family"; `surnameToken` prefers the last non-first-name token.
- **Whole-table group** (2026-09-13, Andreas: "choose a table and make everyone sitting there part of a group, like
  Bride's family"): gear menu → "Ομάδα για όλο το τραπέζι…" (full-width `#menuGroup`) and, on PC, the sheet footer
  `#fGroup`. `openTableGroupMenu(t, anc)` reuses `#groupmenu`: one row per group with the count of the table's people
  already in it (row `.on` when all share it), an inline "Νέα ομάδα…" input + ＋ (creates with the next unused colour and
  assigns at once; becomes `activeGroupId` like the manager's Add), "Χωρίς ομάδα", "Διαχείριση ομάδων…".
  `setTableGroup(t, gid)` sets `groupId` on every seated guest — one save = one undo step — and toasts
  "«Οικογένεια νύφης»: όλοι στο «3» (8)". An empty table only toasts. The openers stop propagation (the document
  click-outside closer would otherwise shut the popover on the same click); `reanchorSheetMenus` re-anchors it to the
  sheet ⚙ on phones (`dataset.fromSheet`).
  Review fixes: the openers let the click bubble and the document closer exempts `#fGroup,#menuGroup` (a
  stopPropagation kept the Fill / gear popovers open underneath); creating a group here does NOT move the pool filter
  (`activeGroupId` — everyone in the new group is seated, the list would go empty); the ＋ path checks the table still
  exists; `deleteTable` and `restoreSnapshot` close `#groupmenu`; `editGroup` resets `fromSheet`; sanitizePlan nulls a
  `groupId` that points at no group; the footer button has its own full-width row (the label overflowed a third of the
  footer); focus returns to the footer/⚙ after the gesture so a stray Backspace stays inside the panel guard.
- **Delete key** (2026-09-13, Andreas: "delete tables by choosing and pressing delete, with a warning I can silence"):
  on PC, Delete or Backspace (not while typing, not while a modal is open, no key repeat) removes the thing chosen last —
  a decor item carrying `.feature.hsel` (set on pointerdown; grabbing a table clears it), else the focused table. Every
  delete (gear menu, decor menu, key) goes through `confirmDelete(text, onYes)` → `#delModal` (`.modal.narrow`) with a
  "Να μην ξαναρωτηθώ" checkbox stored in `weddingSeatingPlanner.skipDeleteConfirm`; when set, deletes run at once.
  `deleteTable` / `deleteFeature` save, re-render and toast "Διαγράφηκε «…» — ↶ για αναίρεση"; ↶ brings it back.
  The native `confirm()` is gone from these paths. Phones have no Delete key: the gear-menu path shows the same modal.
  Review fixes: no delete while the tour runs, during a pointer gesture (drag/resize/rotate) or from Backspace inside the
  names panel (Enter on the last row lands on the Fill button); undo/redo pause while any modal is open; a pick lifted from
  the deleted table is dropped; decor is resolved by position (`dataset.fi`, imported files may repeat ids); focusing a
  table by any path clears `.hsel`; the skip flag is per planner (`PBASE`) and ⋯ → Περισσότερα → "Ρώτα ξανά πριν τη
  διαγραφή" appears while it is set; every dismiss path runs the same close (handlers cleared, focus restored, clicks
  inside never reach the click-outside closers).
- **Import modes** (2026-09-13, Andreas built a plan in the lab and wanted only names + seating in Andreas & Lina): the
  import modal has a radio chooser — `new` (old behaviour: separate profile), `appendNames`, `appendAll` (file tables added as
  new tables with their people), `replaceNames` (list replaced, tables emptied, layout kept), `replaceSeating` (file tables paired
  with ours by shape + name, then by order; capacity grows if needed; extras appended; layout kept), `replaceAll`
  (restoreSnapshot + save, so ↶ undoes it). `mergePlanInto` remaps every guest id, matches groups and invitations by name.
  A guest-list file ({importGuests}) still goes to mergeGuestList whatever the mode.
  Review fixes: a confirmed replace opens the wipe window (`wipeAllowedUntil`, like resetPlan) so an emptied list is not
  reverted by the cloud guard; pairing never crosses shapes (a round table cannot land on the head table); appended tables
  step +40/+40 aside from an occupied spot; sanitizePlan drops a guest id that appears in two chairs (first wins) on every
  ingest path; the Load / Choose-file row is sticky on phones; the toast says how many tables were added or enlarged.
- **Place handle** (2026-09-11, second tester could not guess that names on the floor are interactive and looked for a
  handle in the list): every unseated name in the list and every occupied row of the table sheet carries a grip icon
  (`.grip`, `i-grip`). Click/tap → `openPlaceMenu` (#placemenu): "Διαλέξτε καρέκλα στην κάτοψη" (hands over to the
  existing pick flow) or a table list (free/total) → its seats (taken ones dimmed, the guest's own seat marked ←) →
  `placeGuestInSeat`. On PC the chip is also draggable from the handle. While a name is picked, free chairs pulse green
  and occupied chairs get an amber ring (drop = swap/replace); the picked seat keeps the accent ring (`.seat.picked`).
- **One-time tips** (`showTip`/`checkTips`, `weddingSeatingPlanner.tips`): a small dark card (top-right on phones, over the floor
  on PC) shown once per device at the moment the action becomes useful: first seated name → "hold/drag a name to another chair";
  names added to the list → "tap a name then a chair" / "drag or Auto-seat"; ≥6 guests none grouped → the dot changes the group;
  a table becomes full → the gear changes its seats; ≥20 guests and ≥80 % seated → ⋯ → Print. Never while the tour, a modal or
  another tip is up. Add a tip only when it answers a moment, not as a feature list.
- **Seat sheet**: "‹ Τραπέζια" (back) replaces ✕; each row has a colour dot — on an occupied row it changes that
  guest's group, on an empty row it picks the group new names will join. "⚙ Διαχείριση ομάδων…" (also ⋯ →
  Ομάδες… and the "＋ ομάδα" chip) opens the groups manager: rename inline, palette recolour, delete, add.
- **Touch moving**: on phones a finger on a table or decor PANS the floor; holding still ~⅓ s lifts it (haptic tick +
  glow) and only then does dragging move it. Mouse drags immediately. One-time hint toast explains it.
- **Performance**: textures are rasterised to JPEG bitmaps at load (the SVG noise filters were re-rendered on every
  zoom step); only the touched table(s) re-render on a seat change (`renderTables([ids])`); pinch/wheel zoom sets
  `will-change` on the stage for the gesture; touch devices drop the soft shadows and the dotted paper.
- **Venue console**: weddings can be renamed (✎ → `PATCH /venues/:id/weddings/:planId {label}`, also renames the
  plan) and couple links can be generated in ΕΛ/EN/DE (language select next to "Νέος γάμος").
- **Memory**: if the next agent is Claude Code on Andreas's PC, the memory files (`wedding-tables-app.md`,
  `takeaseat-owner-access.md`) already carry this state and the access links.

## 10. Decisions on the planner, the kinds and keeping data

Moved word for word from `CLAUDE.md` on 2026-11-05; `CLAUDE.md` keeps one line per decision so a session still sees the rule.

- **The table on a guest's Amelie invitation goes as a link, never as data** (Andreas chose B, 2026-12-28;
  `docs/decisions/amelie-table.md`). The couple ticks it; TakeaSeat sends Amelie only the finder page's link, over the
  connection that reads the replies, and takes it down by itself. Rejected: Amelie showing «Τραπέζι 7» itself (tables
  would live in two products, Amelie does not know who holds the phone, late changes must arrive in time), and pasting
  the link by hand only (A; still there for couples who have not connected the two).

- **A γιορτή starts with NO honour table** (decided 2026-10-10, built 2026-10-17). A γάμος and a
  βάπτιση each have exactly one table the evening is about; a γιορτή may have none, one or several, so
  it becomes an opt-in table from the toolbar. Rejected: copying the wedding's pattern — Andreas's
  point was that the pattern is not universal, and the language agrees: Greek has no attested phrase
  for such a table at a party.
- **If one is added it is «Κεντρικό τραπέζι».** Rejected: «Τραπέζι της γιορτής» (in real Greek that is
  the Christmas table/menu), «Τιμητικό τραπέζι» (the honorific *banquet*, i.e. the whole event),
  «Τραπέζι των οικοδεσποτών» (zero attestation), «Τραπέζι τιμής» (reserved by the suite, see the Gotchas in `CLAUDE.md`).
- **The baptism starter adds exactly one thing, the children's corner.** The filter is "does it change
  a seating decision", not "is it common at a baptism" — τούρτα, candy bar and μπομπονιέρες are all
  common and all two taps away in the decor menu, so putting them in the starter only gives the
  customer something to delete.
- **The lab keeps one demo per kind** (2026-10-17). A link naming a kind (`?ev=party`) opens the visitor's
  demo of that kind or adds one beside the old (`labDoor`); a bare `lab.html` reopens what they had. Rejected:
  rebuilding the open demo from the link — it silently threw away what a returning visitor had built.
- **A server-side 8-table cap, for free online plans only** (2026-11-06, replacing the 2026-10-18 "no cap").
  Andreas decided to offer a free online plan of 8 guest tables, so the server now refuses a 9th on any plan whose
  couple is `free` and not `unlockedAt`. Counted as the planner counts (`guestTables`: the first head table is free).
  A save that adds no table always passes, so an old plan is never stuck. Rejected: a free tier with no account
  (nothing to unlock, nobody to warn) and a server cap for every plan (bought plans have no limit).
- **`lab.html` is the one indexed planner build**; the three app builds carry `noindex` instead,
  because their URLs carry `?plan=` invite tokens and a plan link must never be indexable. If the lab
  ever goes back to noindex, remove it from `sitemap.xml` in the same commit.
- **«Δεν σβήνουμε ποτέ» must never be written anywhere.** Storage is irrelevant (a 300-guest plan is
  6.9 KB gzipped; keeping everything for a decade costs cents), but GDPR storage limitation does not
  allow "we keep it until you ask us to delete it", and for a venue's weddings TakeaSeat is the
  *processor* — the 7-day deletion is the venue's documented instruction in `dpa.html` §4 and cannot
  be changed unilaterally. The honest promises are a fixed period («ένας χρόνος μετά την εκδήλωση»)
  and an opt-in with the free-text note field stripped, because that field holds allergies.
- **Every plan is kept one year after the event, automatically** — a couple's own and a venue's wedding,
  past events included (Andreas, 2026-10-16). Rejected: an opt-in box, a 7-day exception for venues ("why
  make an exception?"), and "forever" (GDPR, above). For venues the year is their instruction in `dpa.html`
  §4: change the default and the agreement together, never one. Read-only from the day after the event.
  The hourly sweep skips finished plans via `meta:archive` (full pass nightly after 04:00) — keep that, or
  a year of plans is read every hour.
- **Guest notes are erased the day after the event**, from the plan and every `hist:` version; names and
  seats stay. The note field is where allergies (health data) end up, and it serves the evening, not the
  year. The pages say so; do not drop the erasure without changing privacy, terms and dpa. The planner
  says it only in the Excel import (the one way a customer brings notes in) and only on an online plan:
  the erasure is the server's, so a device-only plan keeps its notes and must not be told otherwise.
- **Greek is reviewed by Andreas himself.** Strings a customer reads are written per language and
  cross-checked, never find-replaced: 36 `p_*` strings contain «γιορτ» and name the *event*, while
  only five name the *table*.
- **A plan is cleaned on the way in, on both sides** (2026-12-27). A plan is whatever its writer sent, and it is
  opened by other people: the couple, the venue, anyone with the view link, support. So the server puts two things
  right before it stores one (`cleanPlan`: a new plan, a save, a version brought back, and once over every stored
  plan in `migrate` step 3) and the planner does the same to a plan it opens (`sanitizePlan`): a table id is a
  number (anything else gets a fresh number above every number in use, and `_uid` follows), and nothing has a key
  named `toString` (`String(v)`, `+v` and a template all throw on such a value, and a plan that throws is one nobody
  can open, save or print). Only the key or the id changes, the rest of the plan stays. A new route that stores a
  plan must call `cleanPlan`; in the planner a text from a plan goes through `planText`, never `String()`, and a
  table id written into the page goes through `escapeHtml`. Rejected: refusing such a save (a plan already stored
  that way could never be saved again), cleaning in the planner only (the PDF and the mails read the stored plan),
  and dropping the whole table or guest (the customer's work goes with it).
- **A customer keeps at most 20 extra plans online, 5 on a free plan** (`EXTRA_PLANS`, `EXTRA_PLANS_FREE`,
  2026-12-27). Each may be as large as a plan gets, so without a ceiling one link could store without end. Only
  plans that still exist count, so removing one from the cloud makes room, and the licence's list drops the removed
  ids at the next upload. The answer is `403 plans_limit` with `max`, which the planner says in words (`cUploadMax`).
  A plan with no licence record (made with the admin key) has no list to count: 20 a day through its links instead,
  answered `429 rate_limited` like any spent limit, because removing a plan makes no room there (the planner says
  «try again in a while», `recRate`). Rejected: counting every plan ever made (a deleted one would hold its place
  for ever).
- **«Νέοι σύνδεσμοι» renews every plan the customer has, and the one claim link brings them all back**
  (2026-12-27). A leaked link may be to any of the customer's plans, so the reset gives new keys to the extra ones
  too, ends their support access and writes `admin/reset` in each audit. The customer is sent one link; `POST /claim`
  answers with the first plan as before plus `more` (id, keys, name of each other plan of the same `coupleId`), and
  the planner adds them to its list (`doClaim`). Returning them there is the design, not a leak: the claim link is
  single-use and goes to the customer's own address. Rejected: one mail per plan, and leaving the extra plans'
  links as they were.
- **A typed name enters a mail on one line and without a web address** (`mailName`, 2026-12-27). Sign-up mails go to
  an address nobody has confirmed yet and carry a name a stranger typed, so a line break or a link in it would read
  as ours. The cleaning is in the mail only (`fill` does it for `{name}`); the stored name stays what was typed,
  except a venue's sign-up name, which is stored on one line. It removes `scheme://…` and `www.…` and nothing
  else, because a real business name may have a dot in it. «Επιβεβαίωση email» is also limited to five a day per
  customer and five a day per address (`VERIFY_PER_DAY`), counted in `rl:` and `rlmailday:` rows that the sweep
  removes a day later. `forgetEmail` removes at once every mail count kept under a forgotten address, hourly and
  daily (`MAIL_COUNTS`: recover, verify, signup, contact), and a forgotten contact's address goes the same way
  (`eraseLead`). Only the owner's actions and the clocks of a real customer or contact forget. The two expiries a
  stranger can set going with somebody else's address, a sign-up nobody confirmed (`dropSignupVenue`) and a free
  plan nobody opened (`free_unopened`), never call it: their counts wait for the sweep, so an expiry never gives
  an address its mail limits back. Do not add the call there «to tidy up».
