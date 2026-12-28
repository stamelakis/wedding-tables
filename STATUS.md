# TakeaSeat — STATUS

Updated: 2026-12-28

**Status:** Live runs `0faac12` (2026-12-28), healthy, with batch 1 of the 2026-12-26 review and TakeaSeat's half of the
Amelie table link. Companies phases 3–4 and operations phases 1–6 are live. Not seen for real yet: «Πρόγραμμα» on a real
online plan or on paper, and the fold of the place and table cards on a real printer.

**The free online plan is live** (2026-11-08; HANDOFF §1l): 25 € with ΦΠΑ for everyone, companies included.
Not seen live: the 9th table stopped, and an unlock.

**Not checked live:** signed-in screens (seen on the local copy only; we do not type live keys into pages), the one
real venue's console (pass on anything the venue says), a company plan and its PDF, an iPhone on the demo's kind
picker, a company form, a new due on «Πληρωμές», a morning mail, review batch 1's fixes, a family of six in the
table search.

## In progress / unfinished

- **Amelie's half of the table link:** built in the Amelie project (branch `table-button`, `56d8e77`, 2026-12-28), not
  deployed; the yes for that deploy is asked there. Once it is live, look once at the tick on a real connected plan.
- The keep choice's shorter-period warning was seen only on made-up data (a past event cannot be created on screen);
  its deletion is tested. Look the first time a real customer has an old event.
- Party plans created before 2026-10-17 keep the label «Τραπέζι της γιορτής» until the customer renames it
  (deliberately not rewritten on load). Converting such a plan to another kind still works (LEGACY_HEADS).

## Next

Items 1–3 come from the review; their references are in the report's «A suggested order of work» (lines 1–10).
Read the note under that list before the first commit.

1. [you: approve] **Review batch 2: the planner never loses a change silently** (line 2). Done when: each case is
   reproduced first, then seen fixed in the preview.
2. [you: approve] **Review batch 3: admin, money first** (line 3). Done when: a test for each money path, and
   «Πελάτες» seen at laptop width.
3. [you: approve] **Review batches 4–10** (lines 4–10): promises and texts, Greek wording after Andreas's ticks, phone
   and tablet, venue console, server/mails/PDFs, running the service, English and German.
4. [you: yes to deploy] **Put «Μηνύματα στους καλεσμένους» live** (built 2026-12-28, HANDOFF §1p). Done when: a real phone's
   «Αποστολή…» opens its list of apps and the invitation is marked (it needs https, so only live can show it).
5. [you: only after an agreement with the κτήμα] **Ideas for presenting the site:** a few words from the κτήμα
   (place A). ON HOLD (2026-11-23): the venue on live is where Andreas married, not a customer; he meets it himself
   (below). Do not contact it. No real guests go in before `dpa.html` is signed (lawyer question 14).
6. [you: company, accountant, lawyer] **Phase 7 (online payment).** Provider: Everypay, cards and IRIS
   (Andreas chose B, 2026-11-29; `docs/decisions/payment-provider.md`), by hand until ~30 sales a month.

## Waiting on Andreas

- **Put «Μηνύματα στους καλεσμένους» live: yes or no?** On this PC only, not pushed. The deploy also publishes one new
  sentence in privacy.html and dpa.html. Then try «Αποστολή…» once from your phone (lab.html → ⋯). Greek to read: that
  window in the lab, and the messages in it.
- **Read the new Greek of the Amelie tick** (live; the tick itself waits for Amelie): `GREEK-AMELIE.local.md` (on this PC).
  Say what reads wrong.
- **Read the new Greek of «Για τους καλεσμένους» and the view link** (live since 2026-12-28): the list, by screen,
  is in `GREEK-1.02.local.md` (on this PC). Say what reads wrong.
- **Batch 1's two small follow-ups** (`REVIEW-2026-12-26-followups.local.md`; not part of batch 1): say yes or
  no to each.
- **Read one new Greek sentence** (live since 2026-12-27; the planner says it when a customer has the most extra
  plans online): «Έχετε ήδη
  {n} επιπλέον σχέδια online. Για να ανεβάσετε άλλο, αφαιρέστε πρώτα ένα από το cloud.» The numbers are 20, and 5 on a
  free plan: say if they suit you.
- **Reference 1.06, one more choice:** it is done the way the report's check says. The report's other way (no name
  in a mail that goes out before its address is confirmed) is still open: say if you want it too.
- **Read the review of 2026-12-26 and answer it.** Open `REVIEW-2026-12-26.local.md` in this folder (the full list,
  with filters, is `REVIEW-2026-12-26-all.local.html`). Reply with a letter for each decision D1–D14, or «all as
  recommended»; say which batches under Next to start; tick the Greek suggestions of section 3 you accept. Both
  files are for you only and are never committed.
- **The first real «καλεσμένοι χωρίς θέση» mail** (live since 2026-12-17; goes to direct customers 10 and 3 days before): nobody can get one yet, live has no
  direct customer. When a customer mentions it, say if anything reads wrong.
- **Install the admin page on your phone** (live since 2026-12-15): open https://takeaseat.gr/admin.html in Chrome → ⋮ →
  «Add to Home screen» → «Install» (iPhone: Safari → Share → «Add to Home Screen»). Say if it opens as an app. It asks for the
  owner key on every fresh opening; if that annoys you, say so and a session explains the options.

- **Meet the κτήμα and offer A, the normal free year** (Andreas chose it, 2026-12-02; on 2026-12-17 he said «soon»), with him beside them for the first
  2–3 events. `docs/decisions/ktima-meeting.md` has the preparation (§1), the demo, likely questions and messages. Afterwards
  tell a session what they said, and if the Greek of the sheet reads wrong.
- **When the first answers to the day-after questions arrive** (replies in info@, the day after a direct buyer's
  event): say if the Greek reads right in your mail app. Put a quote on the site only after the customer's yes; send it
  to a session here with the name they agreed to (first name only is safest until the lawyer answers question 13).

- **Have the English read by a native speaker** (live since 2026-11-28). The page
  (https://takeaseat.gr/seating-plan-wedding-greece.html), the English demo's words (https://takeaseat.gr/lab-en.html; it uses the
  English app's words, already live), and the 7 English ready replies (in admin.html, «Έτοιμο μήνυμα» on a contact,
  then «English»). Say what reads wrong.

- **The next direct buyer who asks to start at once:** tick «Άμεση έναρξη» only after their written request (the
  sentence in the «Στοιχεία πληρωμής» reply) is in your mail, and keep that mail.
- **Read the Greek of «Είσοδος (αφίξεις)»** on live: the door page (`eisodos.html`, opened from a
  company plan's ⋯ → «Είσοδος (αφίξεις)…» → the link), the panel's hints, and the new lines in privacy.html («Αφίξεις
  στην είσοδο») and dpa.html («Δεδομένα», and the retention list). Say what reads wrong.

- **Read the Greek of «Συνεργάτες»:** in lab.html → ⋯ → «Συνεργάτες…» (the hint at the top, the placeholders), and the
  new words in privacy.html («Περιεχόμενο σχεδίου» row) and dpa.html («Υποκείμενα», «Δεδομένα»). Say what reads wrong.
  («Πρόγραμμα» was read on live on 2026-11-09 with no corrections.)
- **Print one page of place cards and one table card on a real printer** (lab.html → ⋯ → Εκτύπωση → «Καρτελάκια
  θέσεων» / «Κάρτες τραπεζιών»), cut and fold them, and say if the fold lands right and the names read well.
- **Read the Greek of the new free-plan page** (https://takeaseat.gr/dorean-schedio-trapezion.html) and the one new
  sentence in each event page's «Θέλετε πρώτα να το δείτε;» box. Say what reads wrong.
- **The first real free sign-up:** when one shows in «Πελάτες» (marked free), say if anything reads wrong. When one
  asks to unlock, press «Ξεκλείδωμα (25 €)…» on its card after the payment. If a company should pay differently from 25 €, say so.

- **The first real company:** sell it with «+ Εταιρεία», press «+1 εκδήλωση (25 €)» when it buys another, and say if anything reads wrong. Its screens have not been seen signed in on live. You can also open «Πελάτες» once and check nothing named ΔΟΚΙΜΗ is there.
- **When something comes up in «Σήμερα»:** try «αύριο» on a line and «Επαναφορά» under «Κρυμμένα». The 08:00 mail comes
  only on days the list is not empty. When one does come, say if the wording reads right in your mail app.
- **When the next real payment comes in:** record it in «Πληρωμές» («+ Πληρωμή», only the amount is needed) and say if
  anything is off. A new customer's card should read 25 € or 349 € + ΦΠΑ; that has not been seen on live with a real one.
- **Send one real form from the live site** with your own email, choosing «Εταιρεία» so it covers the new type too
  (sending was only tested on the local copy): https://takeaseat.gr/epikoinonia.html. Check that you get the "we got it" mail, that the mail to info@ arrives and Reply answers your own address, and that the
  contact shows in «Πελάτες» as «Νέα επαφή». Then «Σβήσε την επαφή…» on its card. Tell the session if anything is off.
- **Send the bank details for the payment text**: δικαιούχος, IBAN, IRIS number, and the bank's BIC (the English
  reply asks for it, because a bank abroad needs it; put them in chat; they are not secret, they go on every payment
  message). Until then the live payment reply shows «[ΣΥΜΠΛΗΡΩΣΕ…]» and warns on
  copy. Then fill `REPLY_PAY` in admin.html and deploy.
- **Next time a customer is waiting on a link,** paste «Αντιγραφή μηνύματος» to yourself first: the βάπτιση/γιορτή
  endings and the English and German texts (`CLAIM_MSG` in admin.html) have not been read by a native speaker.
- **The design question about the owner key and a venue's key** (the admin box shows a venue's key until the venue
  sets its own) is now decision D6 of the review, with its options.
- **Accountant and lawyer: send the two letters as they are, yes/no?** Every open question for them is in
  `docs/decisions/accountant-lawyer-questions.md`, in Greek and ready to copy into a mail: 9 for the accountant, 14 for
  the lawyer. The review's decision D13 would add its legal wording points to the lawyer's letter first, so answer D13
  before sending. Paste the answers into a session here; the file's last table says what each answer changes.
  **Company registration** — later.

## Known problems

- **Do not run the `install` line `deploy.sh` prints for `/opt/offsite-push.sh`** (seen 2026-12-28): the server's copy
  is the newer one, it also sends «Μας αφορά»'s backups off the box. The repo's `server/offsite-push.sh` needs that line.
- **Shared-box disk:** edu-admin's Docker build cache filled it to 85 % on 2026-10-06 (cleared). It recurs unless
  edu-admin's Dockerfile stops rebuilding node_modules every time; TakeaSeat's own share was 0.1 GB.
- **Hermes's registration file can go stale** (2026-09-22, 2026-10-19 to 10-23): it names a dead port, so Hermes says
  TakeaSeat is "not answering". Fix: restart through `TakeaSeatHermes.lnk`, check the file (HANDOFF). The cause is in
  Hermes's `hermes_control.py`, another project.
- **This PC's C: drive is nearly full** (20 GB free on 2026-12-28). The server's is not (55 %, 33 GB free).
- On a phone, the free plan's 8-table note shows behind the open tools drawer; it is seen once the drawer closes
  (it stays 12 seconds). The lab behaves the same.
- The 🛟 on the «Υποστήριξη έως …» badge shows as an empty box on Windows 10 browsers (no such emoji there).

## History

- 2026-12-28: **«Μηνύματα στους καλεσμένους», built** (way B; not live). Text per invitation, mark, warning when a table changes.
  2273 checks, seen at phone size with a stand-in share list, security review (nothing high or medium). The checks found
  a hint naming a missing button, typed words lost on a redraw and a mark lost on ↶; all fixed.
- 2026-12-28: prep for the personal table messages: three ways, draft Greek and a phone mockup in `docs/decisions/table-messages.md`.
- 2026-12-28: **The table link on Amelie invitations, TakeaSeat's half, live** (deployed as `0faac12`, pre-deploy
  backup `/opt/backups/takeaseat-20261228-142048.db.gz.age`; on live only public pages were read). The tick in «Βρες το τραπέζι σου», `?lang=` and
  two tables on the guest page, a household as one search line, privacy and dpa. 2256 checks, screens against the
  stand-in, security review (nothing high or medium). The checks found three faults, all fixed: an unanswered write
  could leave the button up for good, a refused take-down was never retried, «Τραπέζι» broke in two on a phone.
- 2026-12-28: **The table on a guest's Amelie invitation, prep** (no product code; nothing changed in Amelie):
  ways A–D and a recommendation in `docs/decisions/amelie-table.md`; Andreas chose B the same day.
  Found on the way: the table search cannot find a household of six or more by its name (Known problems).
- 2026-12-28: **Review batch 1, the rest, live** (code in `29958d7` and `9a5acb5`, deployed as `65c9ea6`, pre-deploy
  backup `/opt/backups/takeaseat-20261228-092748.db.gz.age`). Reference 1.02, and in ☁ «Για τους καλεσμένους»: the
  whole plan, or each guest's own table with a ready message. 2178 checks, security review, screens on the local copy;
  on live only public pages were read (health ok, the new text is there, the demo planner opens without errors).
- 2026-12-27: **Review batch 1, live** (code in `8310b60` and `feac027`, deployed as `fc9515b`). References 1.01, 2.08, 1.03, 1.06, 1.08, 1.09, 1.11; 1.02 left out
  (waits on D1). 61 new checks (2129 in all, section 31 of the suite): on the code before the batch 43 of them fail
  and 6 more are not reached, all in that section. Each planner case was reproduced on the local copy first and seen
  fixed there; the host's new limits were measured against the old code; the console's new tabs were tried in a real
  browser. A second agent then tried all seven references as a user would: all passed; two of its remarks were fixed
  in the batch's second commit and two are the follow-ups named under Next #1. Security review: nothing open in the first change; one point on the last small change,
  fixed with its check before the commit. The suite also passes on Node 22, the server's version. Planner outputs up
  to date. The new rules are in `CLAUDE.md` and HANDOFF §10. Before the push the deploy guard was asked: no event near.
  After the deploy: the server's build passed the 2129 checks, healthy after 3 s, the start log shows
  `migration: {"cleaned":0}` (no stored plan needed cleaning), the 22 public pages answer 200, seven live pages equal
  the repo byte for byte, the box's other sites answer. The fixes themselves were not tried by hand on live.
- 2026-12-26: **Full review of the platform** on Andreas's eight points (security, bugs, wording, screens at four sizes,
  practicality, speed, unfinished, anything else). 55 helper reviewers in three rounds on two local copies; the live
  site was only read. 520 findings stand, each rated and double-checked where it mattered; 17 were dismissed. Nothing
  was fixed and no product file changed (suite: 2068 passed; planner outputs up to date). The report stays on this PC,
  git-ignored: `REVIEW-2026-12-26.local.md`, `-all.local.html`, `-findings.local.json` (the rule is in `.gitignore`).
- 2026-12-17: **Unseated-guests reminder (improvement B), live** (`00c419f`, deployed as `4c19b87`). Mails 10 and 3 days before to our own customers
  only. 38 new checks (2068 in all), the suite also run with the sending hours open all day; mails read in el/en/de, privacy.html seen on screen.
  After the deploy: six pages answer 200, live privacy.html equals the repo, the running worker has the code. No mail sent to a real inbox; live had 0 `couple:` rows.
  An independent check passed; it noted that guests marked «πιθανός» count as needing a seat, as in the planner.
- 2026-12-15: **admin.html installs on a phone** (live, `04a12b9`). It had no manifest and no icon. Added `admin.webmanifest`,
  `admin-icon-192.png`, `admin-icon-512.png`, the links in the page, the file type in `server.mjs`, both Dockerfile lists, 5 checks.
  Chrome's own installability check on live: `no-manifest` before, no errors after. Not seen on a real phone.
- **2026-12-02: Prep: the meeting with the κτήμα.** `docs/decisions/ktima-meeting.md`; demo steps walked on the local copy
  with the admin's test event. Two gaps found and put in the lawyer's letter: who signs `dpa.html` while there is no company
  (new question 14), and terms §3 forbids health data in notes while the κτήμα's console says allergies go there (question 12).

- **2026-12-02: «We draw your hall from a photo» (improvement A), live** (`a67f480`, deployed as `b036427`; the box seen on live; Andreas read it: «looks good»). When a κτήμα sends a photo: HANDOFF §1m. A box under
  «Για κτήματα» on the home page; a new form topic `q=room` (κτήμα only, el/en) with where to send the photo (Viber,
  WhatsApp, info@; never through our server); a hint in a κτήμα's console when its room is missing or empty, pointing
  to «Υποστήριξη TakeaSeat…». HANDOFF §1m, a CLAUDE.md decision. Suite 2025 checks (7 new); seen on screen locally.

- **2026-11-29: Day-after questions (improvement D), live** (`fc1753f`; live privacy.html checked). Two questions (1 to 5; may we quote you) in the
  24 keepsake mails (4 kinds × 2 × 3 languages) via `{ask}`, left out on `noMail`, Reply-To info@; privacy.html (el/en)
  says so with its legal basis. Suite 2018 checks (7 new). Lawyer letter gained question 13 about it.

- **2026-11-29: Prep: question sheets for the accountant and the lawyer.** `docs/decisions/accountant-lawyer-questions.md`:
  two Greek letters (9 + 12 questions, each saying what we do today) gathered from STATUS, `COMPANIES-PLAN.md` §4,
  `OPERATIONS-PLAN.md` §2/§6 and `payment-provider.md`, checked against the live privacy and dpa wording; new: buyers abroad (VAT/OSS),
  refunds as credit notes, dpa by a tick under GDPR art. 28. The three scattered bullets in «Waiting on Andreas» became one.

- 2026-11-28: Prep for phase 7: online-payment providers compared (Stripe, Everypay, Viva; banks and Cardlink
  dropped) in `docs/decisions/payment-provider.md`, recommending Stripe with IRIS by hand. No code changed.
  2026-11-29: phase 7 is to be built so other projects can copy it; Andreas chose B, Everypay (same doc).

- 2026-11-28: the English page for weddings in Greece (item 3, [auto]); deployed the same day on Andreas's «deploy» (health-checked: the new and changed pages answer 200, sitemap and hreflang live). `seating-plan-wedding-greece.html`
  (couples: free plan, demo, unlock by bank transfer, timeline, FAQ with matching structured data; planners: what the
  γραφείο console does, first year free then 349 € + VAT, «Talk to us» to `epikoinonia.html?kind=organiser&lang=en`,
  says the console and dpa are Greek today). `lab-en.html` built from `planner.src.html` with its own storage, its
  «more tables» note pointing to the English page, the help's legal links to `#en`. hreflang: the page ↔
  `plano-trapezion-gamou.html`, `lab.html` ↔ `lab-en.html`. Sitemap and both Dockerfile lists (and the check stage)
  carry both. The contact form in English sends «Home» and «Free demo» to the English pages. admin.html: all 7 ready
  replies have English twins, opened in the contact's language (`lead.lang`, now on the card), one button switches;
  the English payment reply adds BIC. 26 new checks (2011). Checked on screen on the local copy: the page at 1280 and
  375 px (no sideways scroll), the demo at both sizes (English, christening, separate from the Greek demo), the form,
  and the reply box with a made-up English contact (opens in English, switches both ways, all 7 × 4 texts render).

- 2026-11-28: Andreas chose C, the English page for weddings in Greece (couples and planners on one page, English
  demo, English ready replies); written into Next as [auto]. A, B, D stay for later.
- 2026-11-28: prep for the next improvement: the four options side by side in
  `docs/decisions/improvements-2026-11.md`, recommending A (room from a photo). No product code changed.
- 2026-11-23: «Άμεση έναρξη» for any date (Andreas's choice; was: only an event under 21 days away). The server and
  admin.html set no date limit; far from the date the plan opens in the names phase. The payment reply gives the buyer
  the sentence that asks for it. terms §8 (EL/EN), the home price box and the wedding, baptism and γιορτή pages say
  so; HANDOFF updated. 1985 checks pass. Live as `deploy-2026-11-23-1` with the singular trimmed-tables note; live
  smoke test passed (health, 7 pages without console errors, the new texts, the lab draws a room). Not seen live: the
  singular note itself (needs trimming in the lab). The repo's `server/offsite-push.sh` now matches the host copy
  (webstudio and cozybistro added there on 2026-11-22; installing the old repo copy would have dropped them).
- 2026-11-23: prep for the κτήμα's words: the Greek message to send, rules for using the words, and places A/B/C
  (recommended A) in `docs/decisions/ktima-words.md`. No product code changed.
- 2026-11-19: the lab's trimmed-tables note reads in the singular for one table: «…— ένα ακόμη δεν μπήκε (οι
  καλεσμένοι του είναι στη λίστα)», and the plural «3 ακόμη δεν μπήκαν» for more; the same for a file whose tables do
  not fit («Ένα τραπέζι του αρχείου δεν χωράει»), in el, en and de (`labCapCut1`, `labCapSkip1`, `labCutMsg`). Suite
  1975 checks pass (3 new); seen in the lab preview with 1 and 3 extra tables, no console errors. Not deployed.
- 2026-11-19: OneDrive check. The project lives at `C:\Users\andre\Documents\GitHub\wedding-tables`, a local folder
  outside OneDrive, so nothing moved. It matches GitHub; live runs `9bc8a5d` (only STATUS.md newer here). The stale July
  copy `OneDrive\Documents\wedding tables` (1 MB, a superseded Cloudflare sync draft) was deleted on Andreas's yes.
- 2026-11-09: «Είσοδος (αφίξεις)» live as `deploy-2026-11-09-6`. A company plan's ⋯ menu switches on a separate door
  link (`eisodos.html#key`); staff type a name, see the table, tap «Ήρθε»; the panel shows arrived / not yet and prints
  the not-yet list. Works on the event day until 12:00 next day, then link and arrivals are erased. Checked locally: two
  phones at once, catch-up within 20 s, counter equal, print, switch-off, el/en/de, 375px. Live: health, pages 200,
  noindex, robots, `/door` answers, no console errors. Not seen: a real phone on a real event, the German panel. The
  first deploy try stopped in the build (check stage lacked server.mjs/robots.txt; a test date helper counted 24 h
  across the October clock change); both fixed in `9bc8a5d`, nothing shipped from the failed try.

- 2026-11-09: «Πρόγραμμα» (`openTimeline`, `printTimeline`, `state.timeline`, ≤ 60 lines, time HH:MM or empty): built like «Συνεργάτες», no server change. Order of the night via `tlnKey` (00:00–05:59 after 23:59, no time last). The phone on paper only when «who» equals a vendor's role or name (`tlnPhones`). Deployed as `deploy-2026-11-09-5`; live smoke test by DOM only (the pane screenshot timed out).
- 2026-11-04 (moved from the status block): Checked on live for phase 3: read-only, `/health`, 14 pages, `/admin/customers` refusing without a key, the company login's words, terms 8Α, dpa, privacy and the company guide at 375px with no console errors, the company demo. Then a test company through the API on the running server, 32 of 32: agreement gate, rooms, an event from a room, the allowance (three requests at once made one event on the real database), «+1 εκδήλωση», an old design with names and no note, the keep choice, delete, forget. Afterwards it and its two `books:` rows were removed; nothing on live names it. Backup just before that delete: `/opt/backups/takeaseat-20261104-164035.db.gz.age`.
- 2026-11-09: «Συνεργάτες» (`openVendors`, `printVendors`, `state.vendors`, ≤ 40 rows, time HH:MM or empty): no server change, since `layoutOnly`/`designFrom` copy named parts only, so vendors never travel; not in `PERM_KEYS`. Role suggestions per kind; `c_mVendors` avoids clashing with the company group «Συνεργάτες». Empty rows go when the dialog closes. 16 new checks, 1909 pass. Checked locally (wedding, γιορτή, company, en, de, 375px, view-only) and live in the lab. Live as `743fa73` (`deploy-2026-11-09-4`).
- 2026-11-09: Place cards and table cards in the planner's print window (`printCards`): tent cards, upper face upside down, every sheet ≤ 170 × 228 mm (checked as PDF on A4 and Letter at default and 20 mm margins: no extra sheet); no QR, no credit on a place card; el/en/de; 11 new checks, 1893 pass. Ideas agreed next: «Συνεργάτες» sheet, run-of-show, door check-in for companies (the per-table menu sheet was dropped: most venues serve buffet). Live as `7d7534e` (`deploy-2026-11-09-3`).

- 2026-11-09: Home hero rewritten in Andreas's words so it speaks to couples, families and companies too, not only the κτήμα; «Δείτε πώς λειτουργεί» (#features) and «Δοκιμάστε το» (lab); four equal outlined doors. Live as `bc7574b` (`deploy-2026-11-09-2`), checked live at desktop and 375px.

- 2026-11-09: «Ποιοι είμαστε» page (`poioi-eimaste.html`): story (made for our own wedding, Θήβα, 2026), six «πώς δουλεύουμε» cards, 9 site-wide FAQ with matching JSON-LD and an Organization entry with no person and no legal name; linked from every public footer; 6 new checks, 1882 pass. Live as `d1e4823` (`deploy-2026-11-09-1`); live smoke test passed.

- 2026-11-08: New landing page «Δωρεάν σχέδιο τραπεζιών» (`dorean-schedio-trapezion.html`): what the free plan gives, device demo vs free vs 25 € unlock, timeline, terms 8Β rules, 10 FAQ with matching JSON-LD; linked from home and the four event pages; 12 checks, 1874 pass. Live as `9e5f069` (`deploy-2026-11-08-3`); live smoke test passed.
- 2026-11-08: Home page hero now has four doors (κτήματα, γραφεία, εταιρείες, ζευγάρια & οικογένειες), the title names all four events, and the free online plan is named in the hero and both couple cards. Live as `2eeebf6` (`deploy-2026-11-08-2`); checked live at 375px, no console errors.
- 2026-11-08: Deployed the free online plan as `94f43ab` (`deploy-2026-11-08-1`). Live smoke test passed; one sign-up with Andreas's email got the mail and opened (`claimedAt`, `seenAt` set), then was forgotten (backup just before: `/opt/backups/takeaseat-20261107-230825.db.gz.age`; no card, no `books:` line).
- 2026-11-06: Built the free online plan (8 guest tables, unlock 25 €, idle cleanup), commits `42b1a24` and the wrap commit; not deployed. CLAUDE.md's "no server-side cap" decision replaced.
- 2026-11-06: Fixed the guided tour's `TypeError … 'prep'`: a second quick click on a card not yet redrawn moved the tour past its last step (or below the first with «Πίσω»). Buttons now ignore a click once the tour left their step; 3 checks, 1799 pass. Live as `fa76fde` (`deploy-2026-11-06-1`); on live, five quick clicks moved one step and «Τέλος» closed cleanly, no console errors.
- 2026-11-06: The Google, link-preview and structured-data descriptions (index.html, epikoinonia.html) now name «εταιρική εκδήλωση»; titles kept. Live as `c557b34`; the new text was read back from live.
- 2026-11-05: CLAUDE.md trimmed from 216 to 128 lines: one line per decision; the full records moved to `COMPANIES-PLAN.md` §7, `HANDOFF.md` §10 and `OPERATIONS-PLAN.md` §9 (`257b864`).
- 2026-11-05: Phase 4 of `COMPANIES-PLAN.md` finished: a test γραφείο went through the live site, then both test customers were removed by hand.
- 2026-11-04: Phase 3 of `COMPANIES-PLAN.md` live: a company's console, saved rooms, old designs, the 1–5 year choice (`9a092f8`, `deploy-2026-11-04-1`). Live test company passed 32 of 32 through the API and was removed.
- 2026-11-04: **Phase 4 (the γραφείο εκδηλώσεων) is live and done.** Andreas signed a test γραφείο up on the live site on 2026-11-04: the setup mail, the agreement at first opening, two saved rooms, a γάμος and a γιορτή from Αίγλη, and he reported no «κτήμα». The event from the second room, a βάπτιση from Ανατολή, was made by the session through the API on the running server with that γραφείο's own key, and it recorded Ανατολή. Both rooms had the same tables, so that proves the room's name and not different tables; the room dropdown itself worked on the local copy and was never chosen on live. Both test customers were then removed by hand: 15 rows, plus their entries in `venues:index` and `signups:index`; nothing on live names them, and Jockey's row is unchanged. Backup just before that delete: `/opt/backups/takeaseat-20261104-224121.db.gz.age`. Also checked on live, read-only with no sign-in and no form sent: `/health`, 13 pages, `/admin/customers` refusing without a key, the sitemap, the home section, the guide, the γραφείο's login and sign-up form at 375px with no console errors, a bare `venue.html` still saying Κτήμα, the new paragraphs in terms, dpa and privacy, the γιορτή demo loading. 1796 checks pass, on the local copy and in the server's build; `/security-review` found nothing. Seen at 375px on the local copy: sign-up, its mail, the agreement, console, two rooms, two events, the planner as γραφείο and as client, the old-design dialog, guide and home section, admin's card and ready replies. Rooms with tables were seen in a client's wedding and γιορτή, opened from their links, built through the API. **Not seen on screen:** a βάπτιση on a γραφείο's plan (scans only), English and German (tests only), the room saved from inside the planner and not through the API. Andreas read the new Greek on 2026-11-04 and changed nothing.
- 2026-11-03: The last five lines name company events: the 25 € price, how a venue makes an event, the console's welcome, the γιορτή guide, the Greek terms (`be68c33`, `deploy-2026-11-03-8`).
- 2026-11-03: Ten more lines on the home page and the γιορτή and βάπτιση guides name company events (`507b44f`, `deploy-2026-11-03-7`).
- 2026-11-03: Six more sentences on the home page, venue console and admin's copied text name company events (`5d48212`, `deploy-2026-11-03-6`).
- 2026-11-03: The home page's subscription line now names company events (`1ade6c9`, `deploy-2026-11-03-5`).
- 2026-11-03: Phase 2 of `COMPANIES-PLAN.md`, the fourth kind «Εταιρική εκδήλωση», live (`bf431d9`, `deploy-2026-11-03-4`). The first deploy died in the server's build: two files a new test reads were not in the check stage; nothing went live, and a check now refuses that on the local copy. Fixed the clipped ⋯ button at 375px on the way.

- 2026-11-03 — «Πληρωμές» now expects what the site says, 25 € with ΦΠΑ and 349 € + ΦΠΑ, after Andreas's yes (it said 19 € and
  129 € since the ledger was written). Deployed the same day (`2fb509c`, `deploy-2026-11-03-3`) after his second yes. The live database had no ledger rows, no couples and one venue with
  nothing owed, so no recorded due needed correcting; none was changed. 1497 checks pass; a new one fails the build if the
  pages and the ledger ever differ again (replayed against the old numbers: it fails). Seen at phone width on the local
  copy: a new couple 25,00 €, a new venue 349,00 € + ΦΠΑ. `/security-review` found nothing. After the deploy the ledger was
  still empty, the running code held the new numbers, and the two other sites on the box answered.
- 2026-11-03 — second deploy the same day (`40204ad`, `deploy-2026-11-03-2`): the contact page's header fits a phone (under
  520px it drops «Αρχική», since the logo links home), and `privacy.html` says we keep a company's or γραφείο's ΑΦΜ (new
  version date, 3 November 2026).
- 2026-11-03 — phase 1 of `COMPANIES-PLAN.md` built and deployed (`924490c`, `deploy-2026-11-03-1`) after Andreas's yes:
  «Εταιρεία» and «Γραφείο εκδηλώσεων» in «+ Νέα επαφή», «Πελάτες» and the contact form, ΑΦΜ kept and found by «Γνωστός
  πελάτης», sold through «+ Ιδιώτης» (γιορτή) and «+ Κτήμα».
- 2026-11-03 — `COMPANIES-PLAN.md` written and approved by Andreas (a fourth kind, «Γραφείο εκδηλώσεων», old designs, a 1–5
  year choice, guest notes still erased with the company keeping its own CSV); no code changed. Andreas's live look at «Σήμερα», «Πληρωμές», «Πελάτες», the card and «+ Νέα επαφή»: fine.
- 2026-10-23 — phase 6 («Σήμερα», morning mail, Hermes) built (`122e233`, `d81e3ff`, `dc987a2`, `01eb974`) and deployed
  (`deploy-2026-10-23-2`) after Andreas read the Greek; `backup.sh` with the backup stamp installed on the host; the
  Hermes shim restarted (its registration had pointed at a dead port since 2026-10-19).
- 2026-10-23 — phase 5 (payments) deployed (`3e2888e`, `deploy-2026-10-23-1`) after Andreas read its Greek; his two
  asks added first (a forgotten customer's row says why it opens nothing; «Ποσό — μόνο αυτό χρειάζεται»). Pre-deploy
  backup `/opt/backups/takeaseat-20261023-145601.db.gz.age`; live smoke test passed (pages load, payment routes 403
  without the owner key).
- 2026-10-22 — operations phase 5 built (`db46296` server, `5a182f7` screens, `6ae079a`): one `ledger:` row per
  customer, dues that appear by themselves, late ones flagged, refunds and cancellations, the «Πληρωμές» screen with
  the €10,000 meter, an Excel and a «Για τον Λογιστή» import file. 1336 checks, a hand-worked total, `/security-review`
  clean, screen check at desktop and 375 px.
- 2026-10-22 — phase 4 part B deployed (`bd33f4a`, `deploy-2026-10-22-1`) after Andreas read its Greek (no changes);
  pre-deploy backup `/opt/backups/takeaseat-20261022-123540.db.gz.age`; live smoke test passed.
- 2026-10-22 — operations phase 4 part B built, not deployed (`5262ee2`): the site's contact form
  (`epikoinonia.html` → `POST /contact` → «Νέα επαφή»), "we got it" mail el/en, owner mail with Reply-To, spam limits,
  opt-out tick (decision 6), privacy updated. 1241 checks; screen check at 375 px; `/security-review` clean.
- 2026-10-21 — phase 4 part A deployed (`373419e`, `deploy-2026-10-21-7`) after Andreas read its Greek; his fixes
  A–D in the ready replies (closing line, «Δεν υπάρχει αυτόματη χρέωση», «Κάθε πελάτης σας», immediate start asked
  «γραπτώς»). 1196 checks; replies checked on the local copy at 375 px; live smoke test of five pages passed.
- 2026-10-21 — operations phase 4 part A built, not deployed (`67a99e6`, `70ba96e`): contacts (`lead:` rows) on
  «Πελάτες» with «+ Νέα επαφή», a live «Γνωστός πελάτης» match (email, phone, ΑΦΜ), «Έγινε πελάτης» carrying the
  history (stage moves included), «Δεν προχώρησε» + reason and the 2-year clock, five ready replies (copied or opened
  in his mail app, never mailed by the server). Changed from the plan: "send by mail from the card" became mailto.
  1196 checks (new: owner-key-only, 2-year clock, no guest names or keys in answers, admin.html scripts parse);
  verifier on desktop and 375 px, its eight findings fixed and rechecked; `/security-review` found nothing.
- 2026-10-21 — the βάπτιση guide names the γιορτή, deployed (`45071e7`, tag `deploy-2026-10-21-6`) after Andreas read
  the Greek: its three «η συνδρομή … καλύπτει τους γάμους και τις βαπτίσεις το ίδιο» (FAQ data, FAQ, top note) now say
  «καλύπτει εξίσου γάμους, βαπτίσεις και γιορτές», as in the console. The two-kind check reads this page too; the
  γιορτή guide stays out, because its «Οργανώνετε γάμο ή βάπτιση;» rightly points to the other two kinds. 1137 checks,
  healthy after 3 s, pre-deploy backup `takeaseat-20261021-183415.db.gz.age`; on the live page both visible lines show,
  the FAQ data parses, no console errors; /, venue and the γιορτή guide still 200 with no two-kind list. Verifier at
  phone width (375 px): /, venue and the βάπτιση guide wrap cleanly, no horizontal scroll, no console errors.
- 2026-10-21 — index.html and venue.html name the γιορτή, deployed (`1560286`, tag `deploy-2026-10-21-5`) after
  Andreas read the Greek. About twenty two-kind lists, not the eight first counted: on the home page the link-preview
  title and text, the search-engine data (description, audience, both priced offers), the venue section («νέος
  γάμος», «νέα βάπτιση» ή «νέα γιορτή»; «διπλάσιες μέρες» → «περισσότερες γεμάτες μέρες»), pricing, the three
  pre-filled mails («Είδος (γάμος, βάπτιση ή γιορτή)») and a footer link to the γιορτή guide; in the console the
  intro («…με κάθε πελάτη σας»), both free-year notes and «Η συνδρομή σας καλύπτει εξίσου γάμους, βαπτίσεις και
  γιορτές». Two new checks: no two-kind list on either page (attributes, across tags, percent-encoded mail bodies;
  it trips on every spot of the old pages) and the JSON-LD parses and names the γιορτή. 1137 checks locally, the box's check
  stage passed, healthy after 3 s, pre-deploy backup `takeaseat-20261021-182153.db.gz.age`; the live pages carry
  the new wording and no two-kind list. Verifier smoke test of six live pages (/, venue, venue#signup, the γιορτή
  guide, lab?ev=party, terms) passed, no console errors (nothing behind a sign-in was opened, phone width not checked).
- 2026-10-21 — terms.html and privacy.html name the γιορτή, deployed (`ce16a3e`, tag `deploy-2026-10-21-4`) after
  Andreas read the Greek. Both §0s define «γιορτή» (γενέθλια, ονομαστική εορτή, επέτειος, εταιρικό δείπνο) and say
  «το ζευγάρι» there is whoever organises it; privacy §12 names it and a child's birthday; seven two-kind lists in
  terms.html (opening, §1, §4, §7 ×3 incl. the free year, the 25 € price in §8) name all three kinds. terms.html
  version 18 → 21 October 2026 (privacy was already 21). Two new checks: both §0s name it in both languages, and no
  two-kind list is left on either page (it finds 15 on the old pages). 1135 checks on the box, healthy after 3 s,
  pre-deploy backup `takeaseat-20261021-173926.db.gz.age`; live pages carry the new date and wording. Verifier smoke
  test of seven live pages (/, terms, privacy, dpa, venue, lab?ev=party, the γιορτή guide) passed, no console errors.
- 2026-10-21 — Operations phase 3 deployed (`23e0ad0`, tag `deploy-2026-10-21-3`) after Andreas read the Greek:
  1133 checks on the box, healthy after 3 s, pre-deploy backup `takeaseat-20261021-171711.db.gz.age`; live
  dpa/privacy show version 21 October 2026 and the new lines; verifier smoke test of seven live pages passed,
  no console errors (nothing behind a sign-in was opened).
- 2026-10-21 — Operations phase 3 built (not deployed): venue.html sheet and event card, `vcli:` client cards, the
  three dates, the venue's 1–5 year memory, dpa/privacy lines. 1133 checks; security review clean; verifier passed
  desktop and phone. Commits `04074ec`, `1bcc6ae`, `cf5788d`, `53305a8`, `1e2e1fa`.

- 2026-10-21 — Deployed `e51c05a` (tag `deploy-2026-10-21-2`): «Αντιγραφή μηνύματος» ends per kind (σύντροφο only for a
  γάμο) and speaks the link's language (el/en/de, the planner's own words); the venue's copied key says «Κωδικός
  κτήματος»; a quick change of link language no longer leaves the customer on the wrong one. 1057 checks; all 9
  messages and 3 quick-switch runs checked on a local copy; live pages smoke-tested.
- 2026-10-21 — Deployed `6e30131` (tag `deploy-2026-10-21-1`): admin.html's dialogs in Greek — «+ Ιδιώτης»,
  «+ Κτήμα», «Επεξεργασία…» of a customer and a venue, the «Κάδος», the key and link boxes and all their
  confirms and toasts, with Greek dates and `lang="el"` on the dialog. Fixed on the way: the trash showed a
  γιορτή as "Wedding"; «Μετά τον γάμο» became «Μετά την εκδήλωση». Andreas approved the Greek. Suite 1046;
  every dialog checked on screen locally (also at 375 px); live smoke test after the deploy.
- 2026-10-18 — Deployed `aed530c` (tag `deploy-2026-10-18-3`): operations phase 2. `4e329ac` server (notes,
  next step, timeline, memory clock, «Ξέχασέ τον», books), `83bcd96` (a forgotten self-signup venue takes its
  signup row at once), and the admin card; the old lists are gone. Andreas decided: free-year venues remembered
  5 years (not 2); forgetting keeps only what the books need; he approved the Greek of the card, privacy and
  terms. Also fixed on the way: the couple edit dialog never sent the event type it offered, and offered no
  γιορτή. Suite 1046, `/security-review` clean. Live check: admin.html serves the card, privacy and terms say 5
  years, the new routes answer 403 without the owner key or with a wrong one, no errors in the log.
- 2026-10-18 — Deployed `33a84df` (tag `deploy-2026-10-18-2`): operations phase 1, «Πελάτες» in admin.html.
  It has one row per customer, the six «Θέλουν εμένα» flags, seating %, a read-only card and Excel. The
  privacy test proves no guest name, key, token or link leaves the endpoints. Suite now 981. Andreas
  approved the Greek as it is, including «Ενεργός» for a κτήμα, the shared row words for two links,
  «12:00 π.μ.», and «Ανανέωση» for both reload and renewal. Live check: the endpoints refuse anyone without
  the owner key, and the sheet's one row matches the old lists. The verifier smoke-tested the public pages.

- 2026-10-18 — `OPERATIONS-PLAN.md` written and approved: seven phases from one customer sheet to online
  payment, a customer memory on a restarting 5-/2-year clock, the venues' own client sheet; all seven
  decisions accepted as suggested. Nothing built yet.

- 2026-10-18 — Deployed `4534cf2`: the Excel import window says guest notes are erased the day after the
  event (el/en/de, Greek approved by Andreas), shown only on an online plan. The planner has no typed note
  field. New test: every inline planner script parses (a stray `//` once blanked the planner locally with
  all 917 checks green). First deploy attempt stopped in the Docker check stage (the test read `lab.html`,
  which that stage does not carry) — nothing went live; fixed and redeployed. 918 checks.

- 2026-10-18 — STATUS corrected: the "server 8-table cap" was not a gap (no free way onto the server);
  Search Console and DKIM checked by Andreas; party head table stays «Celebration table» / «Festtisch» in en/de.
- 2026-10-17 — Lab fix deployed (`e1d7098`): the selected kind button was invisible (undefined `--brand`
  colour, since 2026-10-04 — Andreas saw «Γάμος · Βάπτιση» and no Γιορτή); a returning visitor's saved demo
  no longer beats `?ev=` (one demo per kind, nothing overwritten; a bare lab.html keeps what they had). The
  γιορτή page picture lost its head table. Live smoke test passed, 916 checks.

- 2026-10-17 — Party head table: no head table in a γιορτή starter, opt-in «Κεντρικό τραπέζι», old label kept as an alias; landing page updated. Deployed d026190, live smoke test passed, 910 checks.

- 2026-10-16 (evening) — Deployed `b7beb77`, retention: **every plan (couple's own and venue wedding, past
  events too) is kept one year after the event**; guest notes are erased the day after, from the plan and every
  saved version; dpa.html §4 says a year for new venues. The hourly sweep skips finished plans (`meta:archive`,
  full pass nightly after 04:00). privacy/terms/dpa/index/landing pages reworded, Greek approved by Andreas.
  903 checks. Live `meta:settings` had no stored rule, so both defaults are 365 (confirmed via the admin API).

- 2026-10-16 — Deployed `eb2f0cb` (the five commits since 2026-10-04, tag `deploy-2026-10-16-1`), then
  `534f2c1` (tag `-2`): a venue's seat maximum now covers an honour table the couple adds (it was exempt),
  and the first upload counts honour tables as the planner does (a second one was silently dropped).
  870 checks. DKIM switched on at Papaki. Retention decided: one year, automatic, couples' own plans.
- 2026-10-10 — Researched the γιορτή honour table: Greek has no attested phrase for it; decided no
  head table in the starter, «Κεντρικό τραπέζι» if added. Costed archiving (6 cents/year at 10 years).
- 2026-10-06 — Diagnosed the full disk: Docker build cache, 40 GB of it edu-admin's.
- 2026-10-04 — `eb2f0cb` third landing page + the three kinds visible on the home page; `b399d95` the
  lab can show all three kinds; `3567539` the planner's half of «γιορτή»; `4ec5ceb` the server's half;
  `b9b5aad` the lab becomes indexable; `946563d` baptism starter room + two fixes **(deployed)**;
  `253510a` sitemap guard; `7061df5` Dockerfile test stage; `19c8f92` data-driven deploy guard;
  `7e74041` baptisms + Amelie cross-links.
