// TakeaSeat API (was the Cloudflare Worker for cloud sync; now runs self-hosted via server/server.mjs over SQLite KV).
// Binding: KV namespace PLANS {get, put, delete, update?, list?}. `update(key, fn)` is the atomic read-modify-write and
// `list(prefix)` the key listing the self-hosted backends offer (server.mjs also runs requests one at a time).
//
// Roles & access (2026-09-18)
// ---------------------------
// Every plan has an OWNER: a couple (bought directly) or a venue (κτήμα). The credential decides the ROLE:
//   X-Edit-Key == editKey   → couple   (couple-owned plan: full control · venue-owned plan: only what rec.perms allows)
//   X-Edit-Key == venueKey  → venue    (venue-owned plans; the per-plan key the venue console opens the planner with)
//   X-Venue-Key == console  → venue    (the owning venue's console key)
//   X-Support-Key           → support  (a time-limited grant the plan's OWNER created — the only way TakeaSeat gets in)
//   X-Sync-Code             → the role recorded when this device linked the plan, valid only for that key generation
//   X-View-Key == readKey   → viewer   (read only)
// Reads need a credential (a plan id alone is not enough; plans that existed before 2026-09-18 keep id-only reads for a
// 14-day grace). The owner key (admin) never opens a plan: the admin console sees licence metadata and the support
// invitations owners chose to send. Admin powers over a couple plan are exactly two, both visible to the couple: reset
// the access link (a lost link) and erasure. Venue locks are enforced HERE (enforcePerms); the planner only mirrors them.
//
// Routes
//   GET    /health
//   POST   /plans                 {name, plan, parentId?}  (owner key, or the edit key of a couple-owned plan)
//   GET    /plans/:id  ·  PUT /plans/:id {name?, plan?, baseUpdated?, allowWipe?}  ·  DELETE /plans/:id
//   GET    /plans/:id/history  ·  POST /plans/:id/restore {updated, allowWipe?}
//   POST   /plans/:id/support {hours, message}  ·  DELETE /plans/:id/support      (the plan's owner)
//   POST   /plans/:id/rotate      (couple of a couple-owned plan: new links, other devices signed out)
//   POST   /plans/:id/legacy-off  (end the 14-day id-only grace early)
//   PUT    /plans/:id/amelie {link} · DELETE /plans/:id/amelie · POST /plans/:id/amelie/pull {since?}
//          (the couple's Amelie RSVP link — any role that writes guest names; see "Amelie" below)
//   PUT    /plans/:id/find {on, rotate?}   (the door-list QR: any role that writes guest names; the key is returned, to print)
//   POST   /find {token, q}       PUBLIC, no credential: a guest at the door is told their own table and nothing else
//   POST   /claim {token, nonce}  (a couple opens the link TakeaSeat sent — once)
//   POST   /recover {email, lang} · POST /recover/couple {token, nonce} · POST /recover/venue {token, secret?}
//   POST   /verify {token} · POST /plans/:id/email {email} · POST /venues/:id/email {email}
// Lifecycle: every plan has a wedding date (POST /plans/:id/date, venue console, admin). The day after it the plan becomes
// view-only for everyone and N days later (default 7) it is deleted — the admin can change this globally, per venue, per
// couple, per plan. Couples who bought directly get a keepsake PDF by mail. GET /plans/:id/pdf renders floor plan / keepsake.
// Email (env.MAIL, optional): with mail on, every link and key goes straight to the couple's / venue's own email and the
// admin API never returns one; people recover on their own. Without mail, links are shown to the admin as before.
//   GET/POST/DELETE /codes/:code  (device linking; the code is a shared secret)
//   /admin/venues[/:id[/reset-key]] · /admin/couples[/:id[/reset]] · GET /admin/support          (X-Owner-Key)
//   GET /admin/customers[/:key]  «Πελάτες»: one row per customer, and its card — state only, never inside a plan   (X-Owner-Key)
//   /admin/customers/:key/notes · /next[/done] · /timeline[/:id] · /forget   his notes, next step, contacts; «Ξέχασέ τον»
//   GET /admin/books   what the books keep of a forgotten customer: the name and the dates of what was bought   (X-Owner-Key)
//   GET /admin/today · POST /admin/today/hide {id, how}   «Σήμερα»: what needs him today; «έγινε» / «αύριο»   (X-Owner-Key)
//   Εργαλεία (X-Owner-Key, see "Εργαλεία" below): POST /admin/test/wedding · DELETE /admin/test/wedding/:planId · GET/DELETE /admin/test/data
//          · GET /admin/lookup?q= · GET /admin/diagnostics · POST /admin/test/email {email} · POST /admin/find-test {link|token, q}
//   POST /admin/recover {email} · POST /admin/recover/claim {token, nonce}   (public: the owner forgot the admin key)
//   /venues/:id · /rotate · /defaults · /template · /weddings[/:planId]                           (X-Venue-Key)
//   /venues/:id/weddings/:planId/card · /client · /sent · /venues/:id/clients/:cid[/join] · /memory   the venue's own clients
//          (phase 3: their contact, its notes and next step, the memory) — venue key only, never in an /admin/ answer

const CORS = {
  "Access-Control-Allow-Origin": "https://takeaseat.gr",
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "Content-Type, X-Edit-Key, X-Sync-Code, X-Owner-Key, X-Venue-Key, X-View-Key, X-Support-Key, X-Client",
  "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "Access-Control-Max-Age": "86400",
};
const MAX_PLAN_BYTES = 512 * 1024;
const MIN_CODE_LEN = 12;
const SUPPORT_MAX_H = 168, SUPPORT_DEFAULT_H = 72;
const AUDIT_MAX = 50;
const CLAIM_TTL = 30 * 86400000, CLAIM_RETRY = 15 * 60000;
const LEGACY_GRACE = 14 * 86400000;
const SCHEMA = 3;

// ---- couple permissions on venue-owned plans (true = the couple may change it; maxSeats 0 = no limit) ----
const PERM_KEYS = ["floor", "decor", "layout", "tables", "seats", "labels"];
const ALL_OPEN = { floor: true, decor: true, layout: true, tables: true, seats: true, labels: true, maxSeats: 0 };
const VENUE_DEFAULT = { floor: false, decor: false, layout: false, tables: false, seats: true, labels: true, maxSeats: 0 };
function normPerms(p, fallback) {
  const o = {}; for (const k of PERM_KEYS) o[k] = (p && typeof p[k] === "boolean") ? p[k] : fallback[k];
  const m = (p && p.maxSeats != null && Number.isFinite(+p.maxSeats)) ? Math.round(+p.maxSeats) : fallback.maxSeats;
  o.maxSeats = Math.max(0, Math.min(30, m || 0));
  return o;
}

// ---- what kind of event a plan is (2026-10-03) ----
// ONE field on the plan record. A venue's licence and a couple's purchase cover both kinds; the date, the phases, the
// retention and the door list are identical — only the words follow this. Anything without it is a wedding, which is
// what every plan made before today is, so no stored plan changes meaning.
const EVENT_KINDS = ["wedding", "baptism", "party", "company"];
// One place decides which dictionary a kind reads from. A wedding is the unprefixed original, so adding a kind is a
// row here plus its twins — never a new `=== "baptism"` test somewhere, which is how the second kind leaked.
const KIND_PFX = { wedding: "", baptism: "b_", party: "p_", company: "c_" };
const normKind = k => (typeof k === "string" && EVENT_KINDS.includes(k)) ? k : "wedding";
const kindOf = rec => normKind(rec && rec.kind);
// `undefined` when the body did not mention it (leave it alone), otherwise the normalised kind.
const kindIn = b => (b && b.kind !== undefined) ? normKind(b.kind) : undefined;

// ---- email ----
const EMAIL_RE = /^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[A-Za-z]{2,}$/;
const normEmail = x => { x = String(x || "").trim().toLowerCase(); return (x.length <= 200 && EMAIL_RE.test(x)) ? x : ""; };
const maskEmail = e => { const [u, d] = String(e || "").split("@"); return d ? (u.slice(0, 2) + "***@" + d) : ""; };
const mailOn = env => !!(env.MAIL && env.MAIL.enabled && typeof env.MAIL.send === "function");
const PLANNER_FILE = { el: "seating-planner-el.html", en: "seating-planner.html", de: "seating-planner-de.html" };
const langOf = l => (typeof l === "string" && Object.prototype.hasOwnProperty.call(PLANNER_FILE, l)) ? l : "el";
const baseUrl = env => String(env.PUBLIC_URL || "https://takeaseat.gr").replace(/\/+$/, "");   // never from the request's Host
const plannerUrl = (env, lang) => baseUrl(env) + "/" + PLANNER_FILE[langOf(lang)];
const RECOVER_TTL = 3600000, SETUP_TTL = 7 * 86400000, VERIFY_TTL = 86400000, TOKEN_RETRY = 15 * 60000;
const MAILS_PER_HOUR = 3, OWNER_MAILS_PER_DAY = 8;   // an admin mailbox should never be usable as a bullhorn
// «Επιβεβαίωση email» goes to an address its sender only typed, and carries the customer's name. In a day, one customer
// asks for at most this many and one address gets at most this many: a wrong letter and a second thought fit, a mailing does not.
const VERIFY_PER_DAY = 5;
// ---- venue self-signup (the public write) ----
// A signup is PENDING until its setup link is opened: that is the email verification, and only then is the free year
// spent for this ΑΦΜ. A link that is never opened expires with itself and gives the business its chance back.
const TRIAL_DAYS = 365, TRIAL_REMIND = [7, 30, 60];   // ascending: the sweep takes the nearest pending mark
const SIGNUP_TTL = SETUP_TTL;                 // pending for exactly as long as the setup link lives
const SIGNUP_KEEP_DAYS = 30;                  // an expired row stays in the admin list this long, then goes
const SIGNUPS_PER_IP_DAY = 3;                 // one person signing up their venue does it once, maybe twice
const SIGNUPS_PENDING_MAX = 300;              // the whole pending queue — a flood cannot fill the database
// The site's contact form (OPERATIONS-PLAN.md phase 4): a stranger's message becomes a «Νέα επαφή». It opens no account,
// so its fences are lighter than the signup's, but it does mail a stranger — and that reply quotes nothing they typed.
const CONTACT_PER_IP_DAY = 5;                 // a family with a question writes once, maybe again with a correction
const CONTACT_DAY_MAX = 50;                   // the whole form, per 24 hours: a flood can never fill «Πελάτες» (LEAD_MAX)
const CONTACT_MSG_MAX = 1000, CONTACT_TEXT_MAX = 120;
// The free year is in force only while the licence is still the one the signup created. The moment Andreas sells that
// venue a real season («Edit…», new dates), the trial stops governing and the venue is an ordinary subscriber again:
// it renews, it is reminded like one, and its weddings are no longer judged on their date.
const onTrial = v => !!(v && v.trial && v.trial.seasonEnd && v.license && v.license.seasonEnd === v.trial.seasonEnd);
// COMPANIES-PLAN.md phase 3: a console holds a list of saved rooms, each a plan outside the weddings list (never counted,
// never a client link). A venue from before the list has `templateId`: it reads as the first room, and the first write
// turns it into the list. There is nothing to migrate.
const MAX_ROOMS = 20;
const roomsOf = v => Array.isArray(v && v.rooms) ? v.rooms : (v && v.templateId) ? [{ planId: v.templateId, name: "" }] : [];
const setRooms = (v, rooms) => { v.rooms = rooms; delete v.templateId; };
// A company has this console too, paying per event instead of per year. Every link it is sent carries ?co=1, so that the
// login screen, which cannot know whose key will be typed, already speaks to a company.
const isCompany = v => !!(v && v.custType === "company");
// A γραφείο εκδηλώσεων (phase 4) has a Κτήμα's console, rights and price, in its own word; ?of=1 does for its links what ?co=1 does for a company's.
const isOffice = v => !!(v && v.custType === "organiser");
const consolePath = v => "/venue.html" + (isCompany(v) ? "?co=1" : isOffice(v) ? "?of=1" : "");
// The caller's address, as the ONE hop in front of us states it. server.mjs overwrites X-Real-IP with the address it
// measured and drops any CF-Connecting-IP the client invented, so neither header can be forged from outside; without a
// hop (tests, a direct call) everyone shares the bucket named "unknown", which is the strict side to fail on.
const clientIp = request => String(request.headers.get("CF-Connecting-IP") || request.headers.get("X-Real-IP") || "").trim().slice(0, 45) || "unknown";
// Greek ΑΦΜ: nine digits whose last one is a check digit — Σ dᵢ·2⁹⁻ⁱ over the first eight, mod 11, mod 10.
// → the normalised ΑΦΜ, or "" if it is not one. "000000000" passes the arithmetic and is not a tax id.
function validAfm(x) {
  const s = String(x == null ? "" : x).replace(/[\s.\-]/g, "");
  if (!/^\d{9}$/.test(s) || s === "000000000") return "";
  let sum = 0;
  for (let i = 0; i < 8; i++) sum += Number(s[i]) * (1 << (8 - i));
  return (sum % 11) % 10 === Number(s[8]) ? s : "";
}
// A phone we can actually ring: 10–15 digits, written however the venue writes it.
function normPhone(x) {
  const s = String(x == null ? "" : x).trim();
  const d = s.replace(/\D/g, "");
  return (s.length <= 30 && /^[+(\d][\d\s()./+-]*$/.test(s) && d.length >= 10 && d.length <= 15) ? s : "";
}
// A JSON object body, or {} (never null / an array / a string).
async function readBody(request) { const b = await request.json().catch(() => null); return (b && typeof b === "object" && !Array.isArray(b)) ? b : {}; }
// Links sent by mail carry the record's link generation (lgen): a new email address, a new key or a newer mailed link
// retires every link sent before it.
const nextGen = o => { o.lgen = (o.lgen || 0) + 1; return o.lgen; };
// ---- wedding date & lifecycle ----
const DAY = 86400000, FALLBACK_DAYS = 548, TRASH_DAYS = 14, DATE_CHANGES = 3, DATE_AHEAD_DAYS = 730, MAX_KEEP_DAYS = 3650;
// Every plan is kept one year after the event (Andreas, 2026-10-16). For a venue's wedding that is the venue's own
// instruction to us as its processor, in the agreement it accepts (dpa.html §4) — change the two together, never one.
const DEFAULT_RETENTION = { keepDays: 365, lockAfter: true, keep: false };
const COUPLE_RETENTION = { keepDays: 365 };   // couples have their own setting (settings.coupleRetention), same default
// Couple phases: a couple who buys directly waits out the 14-day withdrawal period (the payment day doesn't count, so the
// planner opens at 00:00 on day 15), unless they asked in writing to start at once («Άμεση έναρξη», any date since
// 2026-11-23; terms §8: a withdrawal then keeps the part for the days of access); everyone
// arranges the room only in the last 30 days; a couple's one date change freezes the plan until 14 days before the new date.
const OPEN_DELAY_DAYS = 15, FULL_WINDOW_DAYS = 30, COUPLE_DATE_CHANGES = 1, FREEZE_BEFORE_DAYS = 14;
const NAMES_PERMS = { floor: false, decor: true, layout: false, tables: false, seats: true, labels: true, maxSeats: 0 };   // decor: the couple's own items (venue items follow the venue's permission)
const STARTER_GUEST_TABLES = 8;   // a new plan starts with 8 guest tables + the head table
// ---- the free online plan (2026-11-06) ----
// Anyone signs up alone, by email (POST /signup/free), for one event of any kind: a couple record with `free:true`, up to
// FREE_TABLES guest tables, counted as the planner counts them (the first honour table is free). Andreas unlocks it when
// they pay 25 € (PATCH /admin/couples/:id {unlock}); after that it is an ordinary bought plan. It opens at once (nothing was
// bought, so no withdrawal period) and follows a bought plan's phases, date rules and keeping. Two more rules, because
// nothing was bought: a first-opening link never opened is erased when it expires, and a plan nobody opens for
// FREE_IDLE_DAYS is erased FREE_IDLE_WARN_DAYS after a warning mail. The books keep nothing of a free customer.
const FREE_TABLES = STARTER_GUEST_TABLES, FREE_PER_IP_DAY = 3, FREE_DAY_MAX = 100, FREE_IDLE_DAYS = 180, FREE_IDLE_WARN_DAYS = 14;
const freeCapped = c => !!(c && c.free && !c.unlockedAt);
// Plans one customer may keep online beside the first (POST /plans with parentId): more than anyone arranging one event
// needs, and a ceiling on what one link can store here, since each may be as large as a plan gets. Only plans that
// still exist count, so removing one makes room. The planner says so in words (cUploadMax).
const EXTRA_PLANS = 20, EXTRA_PLANS_FREE = 5;
const guestTables = p => { const t = (p && Array.isArray(p.tables)) ? p.tables : []; return t.length - Math.min(1, t.filter(x => x && x.shape === "head").length); };   // = the planner's guestTableCount
const andPerms = (p, q) => { const o = {}; for (const k of PERM_KEYS) o[k] = !!(p[k] && q[k]); o.maxSeats = p.maxSeats || 0; return o; };
const ymdOk = s => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && (d => !isNaN(d) && d.toISOString().slice(0, 10) === s)(new Date(s + "T00:00:00Z"));
const addDays = (ymd, n) => new Date(Date.parse(ymd + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const addYears = (ymd, n) => { const [y, m, d] = ymd.split("-").map(Number); const dd = (m === 2 && d === 29) ? 28 : d; return `${y + n}-${String(m).padStart(2, "0")}-${String(dd).padStart(2, "0")}`; };
const todayAthens = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const seasonOverAt = ymd => athensMidnight(addDays(ymd, 1));   // 00:00 Athens the day AFTER the season's last day
function athensMidnight(ymd) {   // 00:00 Europe/Athens of that day, in ms (EET/EEST; DST never switches at midnight)
  const utc = Date.parse(ymd + "T00:00:00Z");
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date(utc)).filter(x => x.type !== "literal").map(x => [x.type, +x.value]));
  return utc - (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - utc);
}
function normRetention(x) {   // {keepDays?, lockAfter?, keep?} — only what was given; null if nothing
  if (!x || typeof x !== "object") return null;
  const o = {};
  if (x.keepDays != null && x.keepDays !== "") { const k = parseInt(x.keepDays, 10); if (Number.isFinite(k)) o.keepDays = Math.max(0, Math.min(MAX_KEEP_DAYS, k)); }
  if (typeof x.lockAfter === "boolean") o.lockAfter = x.lockAfter;
  if (typeof x.keep === "boolean") o.keep = x.keep;
  return Object.keys(o).length ? o : null;
}
function policyOf(settings, ...layers) {   // global settings < venue / couple < plan — the venue weddings' rules
  const out = { ...DEFAULT_RETENTION, ...(normRetention(settings && settings.retention) || {}) };
  for (const l of layers) Object.assign(out, normRetention(l) || {});
  return out;
}
// The same for a couple's own plan: its own global setting (settings.coupleRetention), never the venues' one. The venues'
// setting is stored with keepDays filled in as soon as the admin saves it once, so it cannot be the couples' default.
const couplePolicyOf = (settings, ...layers) =>
  policyOf({ retention: { ...COUPLE_RETENTION, ...(normRetention(settings && settings.coupleRetention) || {}) } }, ...layers);
const policyFor = (own, settings, ...layers) => (own.type === "venue" ? policyOf : couplePolicyOf)(settings, ...layers);
// The 1–5 year choice in the console (COMPANIES-PLAN.md decision 3), written as `keepDays` so the sweep needs no new rule.
// null when the owner has arranged something else for this venue: the console then offers no choice.
const DAYS_PER_KEEP_YEAR = 365;
function keepYearsOf(settings, v) { const pol = policyOf(settings, v.retention), y = pol.keepDays / DAYS_PER_KEEP_YEAR; return !pol.keep && VCLI_YEARS.includes(y) ? y : null; }
async function getSettings(env) { return safeParse(await env.PLANS.get("meta:settings")) || {}; }
async function lifecycleSince(env) {   // plans older than this feature count their fallback from its first day
  const m = safeParse(await env.PLANS.get("meta:lifecycle"));
  if (m && m.since) return m.since;
  const since = Date.now(); await env.PLANS.put("meta:lifecycle", JSON.stringify({ since })); return since;
}
// lockAt = the day after the wedding (Athens). No date yet: 18 months after the plan was made (so a plan is never reused forever).
function lifeOf(rec, pol, since, dateOverride) {
  if (!rec || rec.template) return { weddingDate: null, lockAt: null, deleteAt: null, over: false, locked: false, keep: true, fallback: false, phase: "full", opensAt: null, fullAt: null, frozenUntil: null };
  const wd = ymdOk(rec.weddingDate) ? rec.weddingDate : (ymdOk(dateOverride) ? dateOverride : null);
  const now = Date.now();
  const lockAt = wd ? athensMidnight(addDays(wd, 1)) : (rec.createdAt || since || now) + FALLBACK_DAYS * DAY;
  const over = now >= lockAt, locked = over && !!pol.lockAfter;
  // the couple's phase (venues, support and the admin are never limited by it)
  const opensAt = rec.opensAt || null, frozenUntil = (rec.frozenUntil && rec.frozenUntil > now) ? rec.frozenUntil : null;
  const fullAt = wd ? athensMidnight(addDays(wd, -FULL_WINDOW_DAYS)) : null;
  const phase = locked ? "locked" : over ? "full" : (opensAt && now < opensAt) ? "waiting" : frozenUntil ? "frozen" : (fullAt && now < fullAt) ? "names" : "full";
  return { weddingDate: wd, lockAt, deleteAt: pol.keep ? null : lockAt + pol.keepDays * DAY, over, locked, keep: !!pol.keep, fallback: !wd, phase, opensAt, fullAt, frozenUntil };
}
// What a couple may change right now: the venue's permissions, narrowed by the phase. null = nothing (waiting / frozen).
function couplePerms(a, L) {
  const base = (a.restricted && a.layoutSet) ? a.perms : { ...ALL_OPEN };
  if (L.phase === "waiting" || L.phase === "frozen") return null;
  return L.phase === "names" ? andPerms(base, NAMES_PERMS) : base;
}
// A couple's extra plans (made with parentId) have no life of their own: they follow the licence's main plan — its date,
// its lock, its deletion — so one paid wedding can never become a second one.
async function planLife(env, rec, id, ctx) {
  ctx = ctx || {};
  const settings = ctx.settings || await getSettings(env), since = ctx.since || await lifecycleSince(env);
  const own = ownerOf(rec); let layer = null;
  if (own.type === "venue") { const v = ctx.venue !== undefined ? ctx.venue : safeParse(await env.PLANS.get("venue:" + own.venueId)); layer = v && v.retention; }
  else if (rec.coupleId) {
    const c = ctx.couple !== undefined ? ctx.couple : safeParse(await env.PLANS.get("couple:" + rec.coupleId)); layer = c && c.retention;
    if (c && c.planId && c.planId !== id) {
      const main = c.purgedAt ? null : safeParse(await env.PLANS.get("plan:" + c.planId));
      if (!main) { const now = Date.now(); return { weddingDate: null, lockAt: now, deleteAt: now, over: true, locked: true, keep: false, fallback: false, child: true }; }
      const L = lifeOf({ ...rec, weddingDate: main.weddingDate || null, createdAt: main.createdAt || rec.createdAt, opensAt: main.opensAt || null, frozenUntil: main.frozenUntil || null },
        couplePolicyOf(settings, layer, main.retention, rec.retention), since);
      return { ...L, child: true };
    }
  }
  return lifeOf(rec, policyFor(own, settings, layer, rec.retention), since);
}
// Setting the date: from today up to 2 years ahead, the first time free then 3 changes, never cleared, not after the wedding.
// These limits stop one paid wedding from being reused for others; the admin is not limited.
function applyDate(rec, date, L, byAdmin, maxChanges, freeze) {
  if (date === null && byAdmin) { rec.weddingDate = null; return null; }
  if (!ymdOk(date)) return "bad_date";
  if (!byAdmin) {
    if (L && (L.over || L.locked || L.child)) return L.child ? "unauthorized" : "locked";   // after the wedding the date is frozen, even when the plan stays editable
    const today = todayAthens();
    if (date < today || date > addDays(today, DATE_AHEAD_DAYS)) return "bad_date";
    if (rec.weddingDate && rec.weddingDate !== date) {
      if ((rec.dateChanges || 0) >= (maxChanges || DATE_CHANGES)) return "no_more_changes";
      rec.dateChanges = (rec.dateChanges || 0) + 1;
      if (freeze) { const until = athensMidnight(addDays(date, -FREEZE_BEFORE_DAYS)); rec.frozenUntil = until > Date.now() ? until : null; }   // a couple's change: view-only until 14 days before
    }
  }
  rec.weddingDate = date; return null;
}
const lifeOut = (L, rec, canEdit, maxChanges) => { const max = maxChanges || DATE_CHANGES;
  return { ...L, dateEditable: !!canEdit && !L.over && !L.locked && !L.child && (!rec.weddingDate || (rec.dateChanges || 0) < max),
    dateChangesLeft: Math.max(0, max - (rec.dateChanges || 0)) }; };
const PDF_WORDS = { el: ["κάτοψη", "αναμνηστικό"], en: ["floor plan", "keepsake"], de: ["Grundriss", "Erinnerung"] };
const wellFormed = x => (typeof x.toWellFormed === "function" ? x.toWellFormed() : x);
const pdfName = (name, mode, lang) => ([...wellFormed(String(name || "TakeaSeat"))].slice(0, 80).join("").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim() || "TakeaSeat")
  + " — " + PDF_WORDS[langOf(lang)][mode === "keepsake" ? 1 : 0] + ".pdf";
function pdfResponse(render, name, mode, lang) {   // render: a Promise of the bytes — consumed after the request left the API queue
  const body = new ReadableStream({ async start(ctrl) { try { ctrl.enqueue(new Uint8Array(await render)); ctrl.close(); } catch (e) { ctrl.error(e); } } });
  return new Response(body, { status: 200, headers: { ...CORS, "Content-Type": "application/pdf", "Cache-Control": "no-store",
    "Content-Disposition": "attachment; filename=\"takeaseat.pdf\"; filename*=UTF-8''" + encodeURIComponent(pdfName(name, mode, lang)) } });
}
// `tag` ({k:"couple"|"venue", id}) is how the host tells us afterwards whether SMTP really took the message: send()
// itself only ever means "queued". Untagged messages (reminders, keepsakes) are fire-and-forget as before.
function send(env, to, msg, tag) { if (!mailOn(env) || !to) return false; try { return env.MAIL.send({ to, subject: msg.subject, text: msg.text, ...(msg.attachments ? { attachments: msg.attachments } : {}), ...(msg.replyTo ? { replyTo: msg.replyTo } : {}), ...(tag ? { tag } : {}) }) !== false; } catch (e) { return false; } }
// Called by the host once a tagged message has finally been accepted or finally refused — never on a retry that is
// still pending. Without it the support card would keep saying «στάλθηκε» for a link that never left the building.
export async function mailOutcome(env, tag, ok, code) {
  const id = tag && typeof tag.id === "string" ? tag.id : "";
  const pfx = tag && tag.k === "couple" ? "couple:" : tag && tag.k === "venue" ? "venue:" : "";
  if (!pfx || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return false;
  const r = await kvUpdate(env, pfx + id, cur => {
    if (!cur) return null;
    if (ok) { if (!cur.mailFailedAt && !cur.mailError) return null; cur.mailFailedAt = null; cur.mailError = null; return cur; }
    cur.mailFailedAt = Date.now(); cur.mailError = String(code || "error").slice(0, 40); return cur;
  });
  return !!r.obj;
}
// Plain-text emails (names are user text: never HTML). {x} placeholders.
const MAILS = {
  el: {
    claim: ["Το τραπεζολόγιό σας — TakeaSeat", "Γεια σας!\n\nΤο τραπεζολόγιο «{name}» σας περιμένει. Ανοίξτε τον σύνδεσμο στο Chrome ή στο Safari και πατήστε «Άνοιγμα του σχεδίου μου»:\n\n{link}\n\nΟ σύνδεσμος ανοίγει μία φορά και ισχύει 30 ημέρες. Η TakeaSeat δεν ανοίγει το σχέδιό σας χωρίς πρόσκλησή σας — κάθε πρόσβαση καταγράφεται.\nΑν χάσετε τον σύνδεσμο, ζητήστε νέο με αυτό το email: {recover}\n\nTakeaSeat"],
    freeClaim: ["Το δωρεάν σχέδιό σας — TakeaSeat", "Γεια σας!\n\nΤο δωρεάν σχέδιο «{name}» είναι έτοιμο. Ανοίξτε τον σύνδεσμο στο Chrome ή στο Safari και πατήστε «Άνοιγμα του σχεδίου μου»:\n\n{link}\n\nΟ σύνδεσμος ανοίγει μία φορά και ισχύει 30 ημέρες· αν δεν τον ανοίξετε ως τότε, το σχέδιο διαγράφεται.\n\nΤο δωρεάν σχέδιο χωράει έως {n} τραπέζια καλεσμένων και μένει online, ώστε να το ανοίγετε από κινητό και υπολογιστή. Αν χρειαστείτε περισσότερα, το ξεκλειδώνετε με 25 € (εφάπαξ, με ΦΠΑ) και κρατάτε ό,τι έχετε ήδη φτιάξει. Αν δεν το ανοίξετε για 6 μήνες, θα σας στείλουμε email και θα διαγραφεί 14 ημέρες μετά.\n\nΗ TakeaSeat δεν ανοίγει το σχέδιό σας χωρίς πρόσκλησή σας — κάθε πρόσβαση καταγράφεται.\nΑν χάσετε τον σύνδεσμο, ζητήστε νέο με αυτό το email: {recover}\n\nΑν δεν κάνατε εσείς την εγγραφή, αγνοήστε αυτό το μήνυμα· το σχέδιο διαγράφεται μόνο του.\n\nTakeaSeat"],
    freeIdle: ["Το σχέδιό σας θα διαγραφεί — TakeaSeat", "Γεια σας!\n\nΤο δωρεάν σχέδιο «{name}» δεν έχει ανοίξει εδώ και 6 μήνες. Αν δεν το ανοίξετε ως τις {until}, θα διαγραφεί οριστικά, μαζί με τους καλεσμένους του.\n\nΓια να το κρατήσετε, αρκεί να το ανοίξετε από τη συσκευή σας. Αν δεν έχετε πια τον σύνδεσμο, ζητήστε νέο με αυτό το email: {recover}\n\nΑν δεν το χρειάζεστε, δεν χρειάζεται να κάνετε τίποτα.\n\nTakeaSeat"],
    freeUnlocked: ["Το σχέδιό σας ξεκλειδώθηκε — TakeaSeat", "Γεια σας!\n\nΤο σχέδιο «{name}» δεν έχει πια όριο τραπεζιών. Ό,τι έχετε ήδη φτιάξει μένει όπως ήταν· ανοίξτε το όπως πάντα.\n\nΕυχαριστούμε!\n\nTakeaSeat"],
    // Guests still without a seat, 10 and 3 days before (seatMail); {short} and {who} come from the words under it.
    seatsLeft: ["Σε {days} ημέρες ο γάμος σας: {short} — TakeaSeat", "Γεια σας!\n\nΣε {days} ημέρες ({date}) είναι ο γάμος σας και στο σχέδιο «{name}» {who}.\n\nΑνοίξτε το σχέδιο από τη συσκευή σας για να συμπληρώσετε τις θέσεις. Όσους τελικά δεν θα έρθουν, σημειώστε τους ως «ακυρώθηκε» και δεν θα μετράνε.\n\nΑν δεν έχετε πια τον σύνδεσμο, ζητήστε νέο με αυτό το email: {recover}\n\nΑν τα έχετε ήδη κανονίσει, δεν χρειάζεται να κάνετε τίποτα.\n\nTakeaSeat"],
    b_seatsLeft: ["Σε {days} ημέρες η βάπτιση: {short} — TakeaSeat", "Γεια σας!\n\nΣε {days} ημέρες ({date}) είναι η βάπτιση και στο σχέδιο «{name}» {who}.\n\nΑνοίξτε το σχέδιο από τη συσκευή σας για να συμπληρώσετε τις θέσεις. Όσους τελικά δεν θα έρθουν, σημειώστε τους ως «ακυρώθηκε» και δεν θα μετράνε.\n\nΑν δεν έχετε πια τον σύνδεσμο, ζητήστε νέο με αυτό το email: {recover}\n\nΑν τα έχετε ήδη κανονίσει, δεν χρειάζεται να κάνετε τίποτα.\n\nTakeaSeat"],
    p_seatsLeft: ["Σε {days} ημέρες η γιορτή σας: {short} — TakeaSeat", "Γεια σας!\n\nΣε {days} ημέρες ({date}) είναι η γιορτή σας και στο σχέδιο «{name}» {who}.\n\nΑνοίξτε το σχέδιο από τη συσκευή σας για να συμπληρώσετε τις θέσεις. Όσους τελικά δεν θα έρθουν, σημειώστε τους ως «ακυρώθηκε» και δεν θα μετράνε.\n\nΑν δεν έχετε πια τον σύνδεσμο, ζητήστε νέο με αυτό το email: {recover}\n\nΑν τα έχετε ήδη κανονίσει, δεν χρειάζεται να κάνετε τίποτα.\n\nTakeaSeat"],
    c_seatsLeft: ["Σε {days} ημέρες η εκδήλωσή σας: {short} — TakeaSeat", "Γεια σας!\n\nΣε {days} ημέρες ({date}) είναι η εκδήλωσή σας και στο σχέδιο «{name}» {who}.\n\nΑνοίξτε το σχέδιο από τη συσκευή σας για να συμπληρώσετε τις θέσεις. Όσους τελικά δεν θα έρθουν, σημειώστε τους ως «ακυρώθηκε» και δεν θα μετράνε.\n\nΑν δεν έχετε πια τον σύνδεσμο, ζητήστε νέο με αυτό το email: {recover}\n\nΑν τα έχετε ήδη κανονίσει, δεν χρειάζεται να κάνετε τίποτα.\n\nTakeaSeat"],
    seatsShort: ["1 καλεσμένος χωρίς θέση", "{n} καλεσμένοι χωρίς θέση"], seatsWho: ["1 καλεσμένος δεν έχει ακόμη θέση", "{n} καλεσμένοι δεν έχουν ακόμη θέση"],
    recover: ["Οι σύνδεσμοί σας — TakeaSeat", "Γεια σας!\n\nΖητήσατε πρόσβαση στο TakeaSeat με αυτό το email:\n\n{items}\n\nΚάθε σύνδεσμος ανοίγει μία φορά. Οι σύνδεσμοι ανάκτησης ισχύουν μία ώρα. Αν δεν το ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα — τίποτα δεν αλλάζει.\n\nTakeaSeat"],
    itemCouple: "Τραπεζολόγιο «{name}»: {link}", itemClaim: "Τραπεζολόγιο «{name}» (πρώτο άνοιγμα — ισχύει έως {until}): {link}", itemVenue: "Κονσόλα «{name}» — ορίστε νέο κωδικό: {link}",
    relink: ["Ο σύνδεσμός σας — TakeaSeat", "Γεια σας!\n\nΚατόπιν αιτήματός σας, ορίστε σύνδεσμος για να ανοίξετε ξανά το τραπεζολόγιο «{name}» σε αυτή ή σε νέα συσκευή:\n\n{link}\n\nΙσχύει 7 ημέρες και ανοίγει μία φορά. Αν δεν το ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.\n\nTakeaSeat"],
    venueReset: ["Νέος κωδικός κονσόλας — TakeaSeat", "Γεια σας,\n\nΟρίστε νέο κωδικό για την κονσόλα «{name}» εδώ (ο σύνδεσμος ισχύει 7 ημέρες και ανοίγει μία φορά):\n\n{link}\n\nΟ τωρινός κωδικός λειτουργεί μέχρι να χρησιμοποιήσετε τον σύνδεσμο. Αν δεν το ζητήσατε εσείς, γράψτε μας στο info@takeaseat.gr.\n\nTakeaSeat"],
    setupCompany: ["Η κονσόλα της εταιρείας σας — TakeaSeat", "Καλώς ήρθατε στο TakeaSeat!\n\nΟρίστε τον κωδικό της κονσόλας για την εταιρεία «{name}» εδώ (ο σύνδεσμος ισχύει 7 ημέρες):\n\n{link}\n\nΑπό την κονσόλα φτιάχνετε τις εκδηλώσεις σας, κρατάτε τους χώρους σας και ξεκινάτε από παλιά σχέδια. Την πρώτη φορά θα σας ζητηθεί να αποδεχτείτε τη σύμβαση επεξεργασίας δεδομένων.\n\nΟ κωδικός δεν εμφανίζεται πουθενά αλλού — ούτε στη διαχείριση της TakeaSeat. Αν τον ξεχάσετε, ζητήστε νέο με αυτό το email από την κονσόλα.\n\nTakeaSeat"],
    setupOffice: ["Η κονσόλα του γραφείου σας — TakeaSeat", "Καλώς ήρθατε στο TakeaSeat!\n\nΟρίστε τον κωδικό της κονσόλας για το γραφείο «{name}» εδώ (ο σύνδεσμος ισχύει 7 ημέρες):\n\n{link}\n\nΑπό την κονσόλα φτιάχνετε μία εκδήλωση για κάθε πελάτη σας, κρατάτε τους χώρους όπου δουλεύετε και ξεκινάτε από παλιά σχέδια. Την πρώτη φορά θα σας ζητηθεί να αποδεχτείτε τη σύμβαση επεξεργασίας δεδομένων.\n\nΟ κωδικός δεν εμφανίζεται πουθενά αλλού — ούτε στη διαχείριση της TakeaSeat. Αν τον ξεχάσετε, ζητήστε νέο με αυτό το email από την κονσόλα.\n\nTakeaSeat"],
    setup: ["Η κονσόλα του κτήματός σας — TakeaSeat", "Καλώς ήρθατε στο TakeaSeat!\n\nΟρίστε τον κωδικό της κονσόλας για το «{name}» εδώ (ο σύνδεσμος ισχύει 7 ημέρες):\n\n{link}\n\nΟ κωδικός δεν εμφανίζεται πουθενά αλλού — ούτε στη διαχείριση της TakeaSeat. Αν τον ξεχάσετε, ζητήστε νέο με αυτό το email από την κονσόλα.\n\nTakeaSeat"],
    verify: ["Επιβεβαίωση email — TakeaSeat", "Γεια σας!\n\nΕπιβεβαιώστε ότι αυτό το email θα χρησιμοποιείται για την ανάκτηση του «{name}» (ο σύνδεσμος ισχύει 24 ώρες):\n\n{link}\n\nΑν δεν το ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.\n\nTakeaSeat"],
    changed: ["Το email ανάκτησης άλλαξε — TakeaSeat", "Γεια σας,\n\nΤο email ανάκτησης για το «{name}» άλλαξε σε {email} ({by}).\nΑν δεν το περιμένατε, γράψτε μας αμέσως στο info@takeaseat.gr.\n\nTakeaSeat"],
    byOwner: "από εσάς", byAdmin: "από την TakeaSeat, κατόπιν αιτήματος",
    keepsake: ["Το αναμνηστικό του γάμου σας — TakeaSeat", "Συγχαρητήρια!\n\nΣας στέλνουμε, ως μικρό αναμνηστικό, το τραπεζολόγιο του γάμου σας «{name}» ({date}): όλοι όσοι γιόρτασαν μαζί σας και πού κάθισαν. Θα το βρείτε συνημμένο σε PDF.\n\nΤο σχέδιο είναι πλέον μόνο για προβολή και θα διαγραφεί οριστικά στις {until}. Αν θέλετε να το κρατήσετε, αποθηκεύστε το συνημμένο αρχείο.\n\n{ask}Σας ευχόμαστε κάθε ευτυχία!\nTakeaSeat"],
    ownerVerify: ["Επιβεβαίωση διεύθυνσης ανάκτησης — TakeaSeat", "Γεια σας,\n\nΑυτή η διεύθυνση ζητήθηκε ως διεύθυνση ανάκτησης για τη διαχείριση του TakeaSeat. Ανοίξτε τον σύνδεσμο για να την επιβεβαιώσετε:\n\n{link}\n\nΜέχρι να την επιβεβαιώσετε δεν ισχύει. Ο σύνδεσμος ισχύει μία ημέρα. Αν δεν το ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.\n\nTakeaSeat"],
    ownerRecover: ["Πρόσβαση στη διαχείριση TakeaSeat", "Γεια σας,\n\nΖητήθηκε νέο κλειδί διαχείρισης για το TakeaSeat. Ανοίξτε τον σύνδεσμο και πατήστε το κουμπί για να δημιουργηθεί:\n\n{link}\n\nΟ σύνδεσμος ισχύει μία ώρα και ανοίγει μία φορά. Αν δεν το ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα — δεν αλλάζει τίποτα.\n\nTakeaSeat"],
    ownerNewKey: ["Νέο κλειδί διαχείρισης — TakeaSeat", "Γεια σας,\n\nΔημιουργήθηκε νέο κλειδί διαχείρισης στις {at} μέσω του συνδέσμου ανάκτησης. Το προηγούμενο κλειδί ανάκτησης έπαψε να ισχύει.\n\nΑν δεν το κάνατε εσείς, μπείτε αμέσως στη διαχείριση και ακυρώστε το ή αλλάξτε το κλειδί στον διακομιστή.\n\nTakeaSeat"],
    ownerEmailSet: ["Διεύθυνση ανάκτησης διαχείρισης — TakeaSeat", "Γεια σας,\n\nΑυτή η διεύθυνση ορίστηκε ως διεύθυνση ανάκτησης για τη διαχείριση του TakeaSeat. Από εδώ θα μπορείτε να ζητήσετε νέο κλειδί αν το ξεχάσετε.\n\nTakeaSeat"],
    selftest: ["Δοκιμαστικό μήνυμα — TakeaSeat", "Γεια σας,\n\nΔοκιμαστικό μήνυμα από τα «Εργαλεία» της διαχείρισης ({host}), {at}.\n\nΑν το λάβατε, η αποστολή email δουλεύει.\n\nTakeaSeat"],
    ownerEmailChanged: ["Η διεύθυνση ανάκτησης άλλαξε — TakeaSeat", "Γεια σας,\n\nΗ διεύθυνση ανάκτησης της διαχείρισης άλλαξε σε {email}. Αν δεν το κάνατε εσείς, ελέγξτε αμέσως τον διακομιστή.\n\nTakeaSeat"],
    renewSoon: ["Η συνδρομή σας ανανεώνεται στις {date} — TakeaSeat", "Γεια σας,\n\nΗ συνδρομή του «{name}» στο TakeaSeat ανανεώνεται αυτόματα στις {date} για την επόμενη σεζόν ({from} – {to}).\n\nΑν δεν θέλετε να ανανεωθεί, απενεργοποιήστε την αυτόματη ανανέωση από την κονσόλα σας έως τότε: {link}\n\nΓια οποιαδήποτε ερώτηση: info@takeaseat.gr · 697 735 5378 (10:00–14:00 και 17:00–21:00).\n\nTakeaSeat"],
    keepsakeKeep: ["Το αναμνηστικό του γάμου σας — TakeaSeat", "Συγχαρητήρια!\n\nΣας στέλνουμε, ως μικρό αναμνηστικό, το τραπεζολόγιο του γάμου σας «{name}» ({date}): όλοι όσοι γιόρτασαν μαζί σας και πού κάθισαν. Θα το βρείτε συνημμένο σε PDF.\n\n{ask}Σας ευχόμαστε κάθε ευτυχία!\nTakeaSeat"],
    // The baptism twins of the two keepsake mails. The keepsake belongs to the child's family, so the wish is the one
    // Greeks actually say at a baptism — «να σας ζήσει» — not the couple's.
    b_keepsake: ["Το αναμνηστικό της βάπτισης — TakeaSeat", "Συγχαρητήρια!\n\nΣας στέλνουμε, ως μικρό αναμνηστικό, το τραπεζολόγιο της βάπτισης «{name}» ({date}): όλοι όσοι γιόρτασαν μαζί σας και πού κάθισαν. Θα το βρείτε συνημμένο σε PDF.\n\nΤο σχέδιο είναι πλέον μόνο για προβολή και θα διαγραφεί οριστικά στις {until}. Αν θέλετε να το κρατήσετε, αποθηκεύστε το συνημμένο αρχείο.\n\n{ask}Να σας ζήσει!\nTakeaSeat"],
    b_keepsakeKeep: ["Το αναμνηστικό της βάπτισης — TakeaSeat", "Συγχαρητήρια!\n\nΣας στέλνουμε, ως μικρό αναμνηστικό, το τραπεζολόγιο της βάπτισης «{name}» ({date}): όλοι όσοι γιόρτασαν μαζί σας και πού κάθισαν. Θα το βρείτε συνημμένο σε PDF.\n\n{ask}Να σας ζήσει!\nTakeaSeat"],
    c_keepsake: ["Το τραπεζολόγιο της εκδήλωσης — TakeaSeat", "Γεια σας,\n\nΣας στέλνουμε το τραπεζολόγιο της εκδήλωσης «{name}» ({date}): όλοι οι καλεσμένοι και πού κάθισαν. Θα το βρείτε συνημμένο σε PDF.\n\nΤο σχέδιο είναι πλέον μόνο για προβολή και θα διαγραφεί οριστικά στις {until}. Αν θέλετε να το κρατήσετε, αποθηκεύστε το συνημμένο αρχείο.\n\n{ask}Με εκτίμηση,\nTakeaSeat"],
    c_keepsakeKeep: ["Το τραπεζολόγιο της εκδήλωσης — TakeaSeat", "Γεια σας,\n\nΣας στέλνουμε το τραπεζολόγιο της εκδήλωσης «{name}» ({date}): όλοι οι καλεσμένοι και πού κάθισαν. Θα το βρείτε συνημμένο σε PDF.\n\n{ask}Με εκτίμηση,\nTakeaSeat"],
    p_keepsake: ["Το αναμνηστικό της γιορτής — TakeaSeat", "Γεια σας,\n\nΣας στέλνουμε, ως μικρό αναμνηστικό, το τραπεζολόγιο της γιορτής «{name}» ({date}): όλοι όσοι γιόρτασαν μαζί σας και πού κάθισαν. Θα το βρείτε συνημμένο σε PDF.\n\nΤο σχέδιο είναι πλέον μόνο για προβολή και θα διαγραφεί οριστικά στις {until}. Αν θέλετε να το κρατήσετε, αποθηκεύστε το συνημμένο αρχείο.\n\n{ask}Με τις καλύτερες ευχές,\nTakeaSeat"],
    p_keepsakeKeep: ["Το αναμνηστικό της γιορτής — TakeaSeat", "Γεια σας,\n\nΣας στέλνουμε, ως μικρό αναμνηστικό, το τραπεζολόγιο της γιορτής «{name}» ({date}): όλοι όσοι γιόρτασαν μαζί σας και πού κάθισαν. Θα το βρείτε συνημμένο σε PDF.\n\n{ask}Με τις καλύτερες ευχές,\nTakeaSeat"],
    // ---- self-signup. The API answers every signup the same way; what really happened is said HERE, to the address
    // that the business already registered — so a stranger who probes an ΑΦΜ or an email learns nothing.
    afmUsed: ["Ο δωρεάν χρόνος αυτής της επιχείρησης — TakeaSeat", "Γεια σας,\n\nΛάβαμε εγγραφή για δωρεάν πρώτο χρόνο με το ΑΦΜ {afm}. Η επιχείρηση αυτή έχει ήδη πάρει τον δωρεάν της χρόνο — δίνεται μία φορά ανά ΑΦΜ.\n\nΔεν δημιουργήθηκε δεύτερος λογαριασμός και δεν χρεωθήκατε τίποτα. Για να συνεχίσετε με συνδρομή, ή αν νομίζετε ότι έγινε λάθος, γράψτε μας στο info@takeaseat.gr ή τηλεφωνήστε στο 697 735 5378 (10:00–14:00 και 17:00–21:00).\n\nTakeaSeat"],
    haveConsole: ["Έχετε ήδη κονσόλα — TakeaSeat", "Γεια σας,\n\nΛάβαμε εγγραφή με αυτό το email. Υπάρχει ήδη κονσόλα σε αυτή τη διεύθυνση, οπότε δεν φτιάξαμε δεύτερη.\n\nΑν ξεχάσατε τον κωδικό, ζητήστε νέο εδώ: {link}\n\nΑν η εγγραφή αφορούσε άλλη επιχείρηση, γράψτε μας στο info@takeaseat.gr.\n\nTakeaSeat"],
    trialEnds: ["Ο δωρεάν χρόνος σας λήγει στις {date} — TakeaSeat", "Γεια σας,\n\nΟ δωρεάν πρώτος χρόνος του «{name}» λήγει στις {date} — σε {days} ημέρες.\n\nΤι γίνεται τότε: δεν διαγράφεται τίποτα. Η κονσόλα ανοίγει κανονικά και οι εκδηλώσεις που έχετε ήδη δημιουργήσει (γάμοι και βαπτίσεις) συνεχίζουν ως την ημερομηνία τους. Για να δημιουργείτε νέες εκδηλώσεις χρειάζεται συνδρομή.\n\nΓια να συνεχίσετε: info@takeaseat.gr · 697 735 5378 (10:00–14:00 και 17:00–21:00). Η κονσόλα σας: {link}\n\nTakeaSeat"],
    ownerSignupOffice: ["Νέα εγγραφή γραφείου εκδηλώσεων: {name}", "Νέα εγγραφή από τη σελίδα, ως γραφείο εκδηλώσεων.\n\nΌνομα: {name}\nΑΦΜ: {afm}\nEmail: {email}\nΤηλέφωνο: {phone}\n\nΟ σύνδεσμος ρύθμισης στάλθηκε· ο δωρεάν χρόνος μετράει από τη στιγμή που θα τον ανοίξουν, για 365 ημέρες. Στη διαχείριση: {link}\n\nTakeaSeat"],
    ownerSignup: ["Νέα εγγραφή κτήματος: {name}", "Νέα εγγραφή από τη σελίδα.\n\nΌνομα: {name}\nΑΦΜ: {afm}\nEmail: {email}\nΤηλέφωνο: {phone}\n\nΟ σύνδεσμος ρύθμισης στάλθηκε· ο δωρεάν χρόνος μετράει από τη στιγμή που θα τον ανοίξουν, για 365 ημέρες. Στη διαχείριση: {link}\n\nTakeaSeat"],
    // Sent to whoever just filled the form, in the branches where the real answer goes to someone else's mailbox: a
    // business must never be left in silence because another address registered its ΑΦΜ first.
    signupAck: ["Λάβαμε την εγγραφή σας — TakeaSeat", "Γεια σας,\n\nΛάβαμε εγγραφή από αυτή τη διεύθυνση.\n\nΑν η επιχείρηση ή η διεύθυνση είναι ήδη καταχωρημένη, η απάντηση πηγαίνει στη διεύθυνση που την καταχώρησε — όχι απαραίτητα σε αυτή. Δεύτερος λογαριασμός δεν δημιουργείται και δεν χρεωθήκατε τίποτα.\n\nΑν περιμένετε σύνδεσμο ρύθμισης και δεν ήρθε, ή αν νομίζετε ότι το ΑΦΜ σας το δήλωσε κάποιος άλλος, γράψτε μας στο info@takeaseat.gr ή τηλεφωνήστε στο 697 735 5378 (10:00–14:00 και 17:00–21:00).\n\nTakeaSeat"],
    ownerFlood: ["Η ουρά εγγραφών γεμίζει — TakeaSeat", "Εκκρεμείς εγγραφές το τελευταίο 24ωρο: {open} από {max}.\n\nΌταν γεμίσει, η φόρμα απαντά «δεν είναι διαθέσιμη» σε όλους μέχρι να αδειάσει. Στη διαχείριση, στις εγγραφές (Signups), το «Clear old pending» σβήνει μαζικά όσες εκκρεμούν και δεν τις άνοιξε ποτέ κανείς.\n\n{link}\n\nTakeaSeat"],
    // ---- the site's contact form. The reply to the stranger is one fixed text: no name, no message, nothing typed, so
    // the form can never be used to deliver someone else's words to an address they do not own.
    contactAck: ["Λάβαμε το μήνυμά σας — TakeaSeat", "Γεια σας,\n\nΛάβαμε το μήνυμά σας από τη φόρμα επικοινωνίας του TakeaSeat. Θα σας απαντήσουμε σύντομα, συνήθως την ίδια ή την επόμενη μέρα.\n\nΑν βιάζεστε, τηλεφωνήστε μας στο 697 735 5378 (10:00–14:00 και 17:00–21:00) ή στείλτε μας μήνυμα στο Viber ή στο WhatsApp, στον ίδιο αριθμό.\n\nΑν δεν μας γράψατε εσείς, αγνοήστε αυτό το email· δεν χρειάζεται να κάνετε τίποτα.\n\nTakeaSeat"],
    ownerContact: ["Νέο μήνυμα από τη σελίδα: {name}", "Νέο μήνυμα από τη φόρμα επικοινωνίας.\n\n{topic}\n\nΌνομα: {name}\nΕκδήλωση: {kind}\nΗμερομηνία: {date}\nΠού: {place}\nEmail: {email}\nΤηλέφωνο: {phone}{nomail}{known}{again}\n\nΜήνυμα:\n{message}\n\nΗ απάντηση σε αυτό το email πηγαίνει κατευθείαν στον αποστολέα. Η επαφή είναι ήδη στους «Πελάτες»: {link}\n\nTakeaSeat"],
    ownerContactFull: ["Η φόρμα επικοινωνίας έκλεισε για σήμερα — TakeaSeat", "Η φόρμα επικοινωνίας δέχτηκε {max} μηνύματα μέσα σε 24 ώρες. Είναι το όριο που βάλαμε, ώστε ένα μαζικό σπαμ να μη γεμίσει τους «Πελάτες».\n\nΜέχρι να περάσει το 24ωρο, όποιος τη στέλνει διαβάζει ότι δεν είναι διαθέσιμη και βλέπει το τηλέφωνο και το email. Μετά ανοίγει ξανά μόνη της.\n\nΔες τις τελευταίες επαφές: {link}\n\nTakeaSeat"],
    contactKnown: "\n\nΓνωστός πελάτης: {list}", contactAgain: "\n\nΈχει ξαναγράψει: το μήνυμα μπήκε στην επαφή που υπήρχε ήδη.", contactNoMail: "\n\nΔεν θέλει μηνύματα για άλλη εκδήλωση.",
  },
  en: {
    claim: ["Your seating plan — TakeaSeat", "Hello!\n\nYour seating plan “{name}” is ready. Open the link in Chrome or Safari and press “Open my plan”:\n\n{link}\n\nThe link opens once and is valid for 30 days. TakeaSeat never opens your plan without your invitation — every access is logged.\nIf you lose the link, ask for a new one with this email: {recover}\n\nTakeaSeat"],
    freeClaim: ["Your free plan — TakeaSeat", "Hello!\n\nYour free plan “{name}” is ready. Open the link in Chrome or Safari and press “Open my plan”:\n\n{link}\n\nThe link opens once and is valid for 30 days; if it is not opened by then, the plan is deleted.\n\nThe free plan holds up to {n} guest tables and stays online, so you can open it on your phone and your computer. If you need more, you unlock it for 25 € (one-off, VAT included) and keep everything you have already made. If you do not open it for 6 months, we will email you and it will be deleted 14 days later.\n\nTakeaSeat never opens your plan without your invitation — every access is logged.\nIf you lose the link, ask for a new one with this email: {recover}\n\nIf you did not sign up, ignore this message; the plan deletes itself.\n\nTakeaSeat"],
    freeIdle: ["Your plan will be deleted — TakeaSeat", "Hello!\n\nYour free plan “{name}” has not been opened for 6 months. If it is not opened by {until}, it will be deleted for good, together with its guests.\n\nTo keep it, just open it on your device. If you no longer have the link, ask for a new one with this email: {recover}\n\nIf you do not need it, there is nothing to do.\n\nTakeaSeat"],
    freeUnlocked: ["Your plan is unlocked — TakeaSeat", "Hello!\n\nYour plan “{name}” no longer has a table limit. Everything you have made stays as it was; open it as always.\n\nThank you!\n\nTakeaSeat"],
    seatsLeft: ["Your wedding is in {days} days: {short} — TakeaSeat", "Hello!\n\nYour wedding is in {days} days ({date}), and in the plan “{name}” {who}.\n\nOpen the plan on your device to finish the seating. If someone is not coming after all, mark them as “cancelled” and they will no longer be counted.\n\nIf you no longer have the link, ask for a new one with this email: {recover}\n\nIf you have already sorted this out, there is nothing to do.\n\nTakeaSeat"],
    b_seatsLeft: ["The christening is in {days} days: {short} — TakeaSeat", "Hello!\n\nThe christening is in {days} days ({date}), and in the plan “{name}” {who}.\n\nOpen the plan on your device to finish the seating. If someone is not coming after all, mark them as “cancelled” and they will no longer be counted.\n\nIf you no longer have the link, ask for a new one with this email: {recover}\n\nIf you have already sorted this out, there is nothing to do.\n\nTakeaSeat"],
    p_seatsLeft: ["Your celebration is in {days} days: {short} — TakeaSeat", "Hello!\n\nYour celebration is in {days} days ({date}), and in the plan “{name}” {who}.\n\nOpen the plan on your device to finish the seating. If someone is not coming after all, mark them as “cancelled” and they will no longer be counted.\n\nIf you no longer have the link, ask for a new one with this email: {recover}\n\nIf you have already sorted this out, there is nothing to do.\n\nTakeaSeat"],
    c_seatsLeft: ["Your event is in {days} days: {short} — TakeaSeat", "Hello!\n\nYour event is in {days} days ({date}), and in the plan “{name}” {who}.\n\nOpen the plan on your device to finish the seating. If someone is not coming after all, mark them as “cancelled” and they will no longer be counted.\n\nIf you no longer have the link, ask for a new one with this email: {recover}\n\nIf you have already sorted this out, there is nothing to do.\n\nTakeaSeat"],
    seatsShort: ["1 guest without a seat", "{n} guests without a seat"], seatsWho: ["1 guest still has no seat", "{n} guests still have no seat"],
    recover: ["Your links — TakeaSeat", "Hello!\n\nYou asked for access to TakeaSeat with this email:\n\n{items}\n\nEach link opens once. Recovery links are valid for one hour. If this was not you, ignore this message — nothing changes.\n\nTakeaSeat"],
    itemCouple: "Seating plan “{name}”: {link}", itemClaim: "Seating plan “{name}” (first opening — valid until {until}): {link}", itemVenue: "Console “{name}” — set a new key: {link}",
    relink: ["Your link — TakeaSeat", "Hello!\n\nAs you asked, here is a link to open your seating plan “{name}” again on this or a new device:\n\n{link}\n\nIt is valid for 7 days and opens once. If this was not you, ignore this message.\n\nTakeaSeat"],
    venueReset: ["New console key — TakeaSeat", "Hello,\n\nSet a new key for the console “{name}” here (the link is valid for 7 days and opens once):\n\n{link}\n\nYour current key keeps working until you use the link. If this was not you, write to info@takeaseat.gr.\n\nTakeaSeat"],
    setupCompany: ["Your company console — TakeaSeat", "Welcome to TakeaSeat!\n\nSet the key of the console for “{name}” here (the link is valid for 7 days):\n\n{link}\n\nIn the console you create your events, keep your rooms and start from old designs. The first time, you will be asked to accept the data processing agreement.\n\nThe key is not shown anywhere else — not even in TakeaSeat's own admin. If you forget it, ask for a new one with this email from the console.\n\nTakeaSeat"],
    setupOffice: ["Your agency console — TakeaSeat", "Welcome to TakeaSeat!\n\nSet the key of the console for the agency “{name}” here (the link is valid for 7 days):\n\n{link}\n\nIn the console you create one event for each client, keep the rooms you work in and start from old designs. The first time, you will be asked to accept the data processing agreement.\n\nThe key is not shown anywhere else — not even in TakeaSeat's own admin. If you forget it, ask for a new one with this email from the console.\n\nTakeaSeat"],
    setup: ["Your venue console — TakeaSeat", "Welcome to TakeaSeat!\n\nSet the key of the console for “{name}” here (the link is valid for 7 days):\n\n{link}\n\nThe key is not shown anywhere else — not even in TakeaSeat's own admin. If you forget it, ask for a new one with this email from the console.\n\nTakeaSeat"],
    verify: ["Confirm your email — TakeaSeat", "Hello!\n\nPlease confirm that this email will be used to recover “{name}” (the link is valid for 24 hours):\n\n{link}\n\nIf this was not you, ignore this message.\n\nTakeaSeat"],
    changed: ["Your recovery email changed — TakeaSeat", "Hello,\n\nThe recovery email for “{name}” was changed to {email} ({by}).\nIf you did not expect this, write to info@takeaseat.gr right away.\n\nTakeaSeat"],
    byOwner: "by you", byAdmin: "by TakeaSeat, on request",
    keepsake: ["A keepsake of your wedding — TakeaSeat", "Congratulations!\n\nAs a small keepsake, here is the seating plan of your wedding “{name}” ({date}): everyone who celebrated with you and where they sat. You will find it attached as a PDF.\n\nThe plan is now view-only and will be deleted for good on {until}. If you want to keep it, save the attached file.\n\n{ask}Wishing you every happiness!\nTakeaSeat"],
    ownerVerify: ["Confirm the recovery address — TakeaSeat", "Hello,\n\nThis address was asked to be the recovery address for the TakeaSeat admin console. Open the link to confirm it:\n\n{link}\n\nUntil you confirm it, it does not count. The link is valid for one day. If this was not you, ignore this message.\n\nTakeaSeat"],
    ownerRecover: ["TakeaSeat admin access", "Hello,\n\nA new admin key was requested for TakeaSeat. Open the link and press the button to create it:\n\n{link}\n\nThe link is valid for one hour and opens once. If this was not you, ignore this message — nothing changes.\n\nTakeaSeat"],
    ownerNewKey: ["New admin key — TakeaSeat", "Hello,\n\nA new admin key was created on {at} through the recovery link. The previous recovery key stopped working.\n\nIf this was not you, open the admin console at once and revoke it, or change the key on the server.\n\nTakeaSeat"],
    ownerEmailSet: ["Admin recovery address — TakeaSeat", "Hello,\n\nThis address is now the recovery address for the TakeaSeat admin console. From here you can ask for a new key if you forget it.\n\nTakeaSeat"],
    selftest: ["Test message — TakeaSeat", "Hello,\n\nA test message from the admin console tools ({host}), {at}.\n\nIf it reached you, mail delivery works.\n\nTakeaSeat"],
    ownerEmailChanged: ["The admin recovery address changed — TakeaSeat", "Hello,\n\nThe admin recovery address was changed to {email}. If this was not you, check the server right away.\n\nTakeaSeat"],
    renewSoon: ["Your subscription renews on {date} — TakeaSeat", "Hello,\n\nThe TakeaSeat subscription of “{name}” renews automatically on {date} for the next season ({from} – {to}).\n\nIf you do not want it to renew, turn automatic renewal off in your console before then: {link}\n\nAny questions: info@takeaseat.gr · +30 697 735 5378 (10:00–14:00 and 17:00–21:00, Greek time).\n\nTakeaSeat"],
    keepsakeKeep: ["A keepsake of your wedding — TakeaSeat", "Congratulations!\n\nAs a small keepsake, here is the seating plan of your wedding “{name}” ({date}): everyone who celebrated with you and where they sat. You will find it attached as a PDF.\n\n{ask}Wishing you every happiness!\nTakeaSeat"],
    b_keepsake: ["A keepsake of the christening — TakeaSeat", "Congratulations!\n\nAs a small keepsake, here is the seating plan of the christening “{name}” ({date}): everyone who celebrated with you and where they sat. You will find it attached as a PDF.\n\nThe plan is now view-only and will be deleted for good on {until}. If you want to keep it, save the attached file.\n\n{ask}May the little one have a long and happy life!\nTakeaSeat"],
    b_keepsakeKeep: ["A keepsake of the christening — TakeaSeat", "Congratulations!\n\nAs a small keepsake, here is the seating plan of the christening “{name}” ({date}): everyone who celebrated with you and where they sat. You will find it attached as a PDF.\n\n{ask}May the little one have a long and happy life!\nTakeaSeat"],
    c_keepsake: ["The seating plan of your event — TakeaSeat", "Hello,\n\nHere is the seating plan of “{name}” ({date}): all your guests and where they sat. You will find it attached as a PDF.\n\nThe plan is now view-only and will be permanently deleted on {until}. If you want to keep it, save the attached file.\n\n{ask}Kind regards,\nTakeaSeat"],
    c_keepsakeKeep: ["The seating plan of your event — TakeaSeat", "Hello,\n\nHere is the seating plan of “{name}” ({date}): all your guests and where they sat. You will find it attached as a PDF.\n\n{ask}Kind regards,\nTakeaSeat"],
    p_keepsake: ["A keepsake of the celebration — TakeaSeat", "Hello,\n\nAs a small keepsake, here is the seating plan of “{name}” ({date}): everyone who celebrated with you and where they sat. You will find it attached as a PDF.\n\nThe plan is now view-only and will be deleted for good on {until}. If you want to keep it, save the attached file.\n\n{ask}With our best wishes,\nTakeaSeat"],
    p_keepsakeKeep: ["A keepsake of the celebration — TakeaSeat", "Hello,\n\nAs a small keepsake, here is the seating plan of “{name}” ({date}): everyone who celebrated with you and where they sat. You will find it attached as a PDF.\n\n{ask}With our best wishes,\nTakeaSeat"],
    afmUsed: ["This business has already had its free year — TakeaSeat", "Hello,\n\nWe received a signup for a free first year with the tax number (ΑΦΜ) {afm}. This business has already had its free year — it is given once per ΑΦΜ.\n\nNo second account was created and you were not charged. To continue with a subscription, or if you think this is a mistake, write to info@takeaseat.gr or call +30 697 735 5378 (10:00–14:00 and 17:00–21:00, Greek time).\n\nTakeaSeat"],
    haveConsole: ["You already have a console — TakeaSeat", "Hello,\n\nWe received a signup with this email. There is already a console on this address, so we did not make a second one.\n\nIf you forgot the key, ask for a new one here: {link}\n\nIf the signup was for a different business, write to info@takeaseat.gr.\n\nTakeaSeat"],
    trialEnds: ["Your free year ends on {date} — TakeaSeat", "Hello,\n\nThe free first year of “{name}” ends on {date} — in {days} days.\n\nWhat happens then: nothing is deleted. The console still opens and the events you have already created — weddings and christenings alike — run to their date. Creating new events needs a subscription.\n\nTo continue: info@takeaseat.gr · +30 697 735 5378 (10:00–14:00 and 17:00–21:00, Greek time). Your console: {link}\n\nTakeaSeat"],
    ownerSignupOffice: ["New event agency signup: {name}", "A new signup from the site, as an event agency.\n\nName: {name}\nΑΦΜ: {afm}\nEmail: {email}\nPhone: {phone}\n\nThe setup link has been sent; the free year starts when they open it and runs 365 days. In the admin console: {link}\n\nTakeaSeat"],
    ownerSignup: ["New venue signup: {name}", "A new signup from the site.\n\nName: {name}\nΑΦΜ: {afm}\nEmail: {email}\nPhone: {phone}\n\nThe setup link has been sent; the free year starts when they open it and runs 365 days. In the admin console: {link}\n\nTakeaSeat"],
    signupAck: ["We received your signup — TakeaSeat", "Hello,\n\nWe received a signup from this address.\n\nIf the business or the address is already registered, the answer goes to the address that registered it — not necessarily to this one. No second account is created and you were not charged.\n\nIf you are waiting for a setup link and it has not arrived, or you think someone else registered your ΑΦΜ, write to info@takeaseat.gr or call +30 697 735 5378 (10:00–14:00 and 17:00–21:00, Greek time).\n\nTakeaSeat"],
    ownerFlood: ["The signup queue is filling up — TakeaSeat", "Pending signups in the last 24 hours: {open} of {max}.\n\nWhen it is full the form answers “not available” to everyone until it drains. In the admin console, under Signups, “Clear old pending” removes in one go the pending rows nobody ever opened.\n\n{link}\n\nTakeaSeat"],
    contactAck: ["We received your message — TakeaSeat", "Hello,\n\nWe received your message from the TakeaSeat contact form. We will answer soon, usually the same day or the next.\n\nIf it is urgent, call us on +30 697 735 5378 (10:00–14:00 and 17:00–21:00, Greek time) or message us on Viber or WhatsApp at the same number.\n\nIf you did not write to us, please ignore this email; there is nothing you need to do.\n\nTakeaSeat"],
    ownerContact: ["New message from the site: {name}", "A new message from the contact form.\n\n{topic}\n\nName: {name}\nEvent: {kind}\nDate: {date}\nWhere: {place}\nEmail: {email}\nPhone: {phone}{nomail}{known}{again}\n\nMessage:\n{message}\n\nReplying to this email goes straight to the sender. The contact is already in «Πελάτες»: {link}\n\nTakeaSeat"],
    ownerContactFull: ["The contact form is closed for today — TakeaSeat", "The contact form took {max} messages within 24 hours. That is the limit we set, so that a spam flood can never fill «Πελάτες».\n\nUntil the 24 hours have passed, anyone sending it reads that it is not available and sees the phone and the email. Then it opens again by itself.\n\nSee the latest contacts: {link}\n\nTakeaSeat"],
    contactKnown: "\n\nKnown customer: {list}", contactAgain: "\n\nHas written before: the message was added to the existing contact.", contactNoMail: "\n\nDoes not want mails about another event.",
  },
  de: {
    claim: ["Ihr Sitzplan — TakeaSeat", "Hallo!\n\nIhr Sitzplan „{name}“ ist bereit. Öffnen Sie den Link in Chrome oder Safari und tippen Sie auf „Meinen Plan öffnen“:\n\n{link}\n\nDer Link öffnet einmal und gilt 30 Tage. TakeaSeat öffnet Ihren Plan nie ohne Ihre Einladung — jeder Zugriff wird protokolliert.\nWenn Sie den Link verlieren, fordern Sie mit dieser E-Mail einen neuen an: {recover}\n\nTakeaSeat"],
    freeClaim: ["Ihr kostenloser Plan — TakeaSeat", "Hallo!\n\nIhr kostenloser Plan „{name}“ ist bereit. Öffnen Sie den Link in Chrome oder Safari und tippen Sie auf „Meinen Plan öffnen“:\n\n{link}\n\nDer Link öffnet einmal und gilt 30 Tage; wird er bis dahin nicht geöffnet, wird der Plan gelöscht.\n\nDer kostenlose Plan fasst bis zu {n} Gästetische und bleibt online, sodass Sie ihn auf Handy und Computer öffnen können. Brauchen Sie mehr, schalten Sie ihn für 25 € frei (einmalig, inkl. MwSt.) und behalten alles, was Sie schon erstellt haben. Öffnen Sie ihn 6 Monate lang nicht, schreiben wir Ihnen eine E-Mail, und 14 Tage später wird er gelöscht.\n\nTakeaSeat öffnet Ihren Plan nie ohne Ihre Einladung — jeder Zugriff wird protokolliert.\nWenn Sie den Link verlieren, fordern Sie mit dieser E-Mail einen neuen an: {recover}\n\nWenn Sie sich nicht angemeldet haben, ignorieren Sie diese Nachricht; der Plan löscht sich von selbst.\n\nTakeaSeat"],
    freeIdle: ["Ihr Plan wird gelöscht — TakeaSeat", "Hallo!\n\nIhr kostenloser Plan „{name}“ wurde seit 6 Monaten nicht geöffnet. Wird er bis zum {until} nicht geöffnet, wird er endgültig gelöscht, mit allen Gästen.\n\nUm ihn zu behalten, öffnen Sie ihn einfach auf Ihrem Gerät. Wenn Sie den Link nicht mehr haben, fordern Sie mit dieser E-Mail einen neuen an: {recover}\n\nWenn Sie ihn nicht brauchen, müssen Sie nichts tun.\n\nTakeaSeat"],
    freeUnlocked: ["Ihr Plan ist freigeschaltet — TakeaSeat", "Hallo!\n\nIhr Plan „{name}“ hat keine Tischgrenze mehr. Alles, was Sie erstellt haben, bleibt wie es war; öffnen Sie ihn wie immer.\n\nVielen Dank!\n\nTakeaSeat"],
    seatsLeft: ["In {days} Tagen ist Ihre Hochzeit: {short} — TakeaSeat", "Hallo!\n\nIn {days} Tagen ({date}) ist Ihre Hochzeit, und im Plan „{name}“ {who}.\n\nÖffnen Sie den Plan auf Ihrem Gerät, um die offenen Plätze zu vergeben. Wer doch nicht kommt, den markieren Sie als „abgesagt“, dann zählt er nicht mehr mit.\n\nWenn Sie den Link nicht mehr haben, fordern Sie mit dieser E-Mail einen neuen an: {recover}\n\nWenn Sie das schon geregelt haben, müssen Sie nichts tun.\n\nTakeaSeat"],
    b_seatsLeft: ["In {days} Tagen ist die Taufe: {short} — TakeaSeat", "Hallo!\n\nIn {days} Tagen ({date}) ist die Taufe, und im Plan „{name}“ {who}.\n\nÖffnen Sie den Plan auf Ihrem Gerät, um die offenen Plätze zu vergeben. Wer doch nicht kommt, den markieren Sie als „abgesagt“, dann zählt er nicht mehr mit.\n\nWenn Sie den Link nicht mehr haben, fordern Sie mit dieser E-Mail einen neuen an: {recover}\n\nWenn Sie das schon geregelt haben, müssen Sie nichts tun.\n\nTakeaSeat"],
    p_seatsLeft: ["In {days} Tagen ist Ihre Feier: {short} — TakeaSeat", "Hallo!\n\nIn {days} Tagen ({date}) ist Ihre Feier, und im Plan „{name}“ {who}.\n\nÖffnen Sie den Plan auf Ihrem Gerät, um die offenen Plätze zu vergeben. Wer doch nicht kommt, den markieren Sie als „abgesagt“, dann zählt er nicht mehr mit.\n\nWenn Sie den Link nicht mehr haben, fordern Sie mit dieser E-Mail einen neuen an: {recover}\n\nWenn Sie das schon geregelt haben, müssen Sie nichts tun.\n\nTakeaSeat"],
    c_seatsLeft: ["In {days} Tagen ist Ihre Veranstaltung: {short} — TakeaSeat", "Hallo!\n\nIn {days} Tagen ({date}) ist Ihre Veranstaltung, und im Plan „{name}“ {who}.\n\nÖffnen Sie den Plan auf Ihrem Gerät, um die offenen Plätze zu vergeben. Wer doch nicht kommt, den markieren Sie als „abgesagt“, dann zählt er nicht mehr mit.\n\nWenn Sie den Link nicht mehr haben, fordern Sie mit dieser E-Mail einen neuen an: {recover}\n\nWenn Sie das schon geregelt haben, müssen Sie nichts tun.\n\nTakeaSeat"],
    seatsShort: ["1 Gast ohne Platz", "{n} Gäste ohne Platz"], seatsWho: ["hat 1 Gast noch keinen Platz", "haben {n} Gäste noch keinen Platz"],
    recover: ["Ihre Links — TakeaSeat", "Hallo!\n\nSie haben mit dieser E-Mail Zugang zu TakeaSeat angefordert:\n\n{items}\n\nJeder Link öffnet einmal. Wiederherstellungslinks gelten eine Stunde. Wenn Sie das nicht waren, ignorieren Sie diese Nachricht — nichts ändert sich.\n\nTakeaSeat"],
    itemCouple: "Sitzplan „{name}“: {link}", itemClaim: "Sitzplan „{name}“ (erstes Öffnen — gültig bis {until}): {link}", itemVenue: "Konsole „{name}“ — neuen Schlüssel festlegen: {link}",
    relink: ["Ihr Link — TakeaSeat", "Hallo!\n\nWie gewünscht, hier ein Link, um Ihren Sitzplan „{name}“ auf diesem oder einem neuen Gerät wieder zu öffnen:\n\n{link}\n\nEr gilt 7 Tage und öffnet einmal. Wenn Sie das nicht waren, ignorieren Sie diese Nachricht.\n\nTakeaSeat"],
    venueReset: ["Neuer Konsolen-Schlüssel — TakeaSeat", "Hallo,\n\nLegen Sie hier einen neuen Schlüssel für die Konsole „{name}“ fest (der Link gilt 7 Tage und öffnet einmal):\n\n{link}\n\nIhr jetziger Schlüssel funktioniert, bis Sie den Link benutzen. Wenn Sie das nicht waren, schreiben Sie an info@takeaseat.gr.\n\nTakeaSeat"],
    setupCompany: ["Ihre Firmen-Konsole — TakeaSeat", "Willkommen bei TakeaSeat!\n\nLegen Sie hier den Schlüssel der Konsole für „{name}“ fest (der Link gilt 7 Tage):\n\n{link}\n\nIn der Konsole erstellen Sie Ihre Veranstaltungen, speichern Ihre Räume und starten von alten Entwürfen. Beim ersten Mal werden Sie gebeten, den Auftragsverarbeitungsvertrag anzunehmen.\n\nDer Schlüssel wird nirgendwo sonst angezeigt — auch nicht in der Verwaltung von TakeaSeat. Wenn Sie ihn vergessen, fordern Sie in der Konsole mit dieser E-Mail einen neuen an.\n\nTakeaSeat"],
    setupOffice: ["Ihre Agentur-Konsole — TakeaSeat", "Willkommen bei TakeaSeat!\n\nLegen Sie hier den Schlüssel der Konsole für die Agentur „{name}“ fest (der Link gilt 7 Tage):\n\n{link}\n\nIn der Konsole erstellen Sie für jeden Kunden eine Veranstaltung, speichern die Räume, in denen Sie arbeiten, und starten von alten Entwürfen. Beim ersten Mal werden Sie gebeten, den Auftragsverarbeitungsvertrag anzunehmen.\n\nDer Schlüssel wird nirgendwo sonst angezeigt — auch nicht in der Verwaltung von TakeaSeat. Wenn Sie ihn vergessen, fordern Sie in der Konsole mit dieser E-Mail einen neuen an.\n\nTakeaSeat"],
    setup: ["Ihre Location-Konsole — TakeaSeat", "Willkommen bei TakeaSeat!\n\nLegen Sie hier den Schlüssel der Konsole für „{name}“ fest (der Link gilt 7 Tage):\n\n{link}\n\nDer Schlüssel wird nirgendwo sonst angezeigt — auch nicht in der Verwaltung von TakeaSeat. Wenn Sie ihn vergessen, fordern Sie in der Konsole mit dieser E-Mail einen neuen an.\n\nTakeaSeat"],
    verify: ["E-Mail bestätigen — TakeaSeat", "Hallo!\n\nBitte bestätigen Sie, dass diese E-Mail zur Wiederherstellung von „{name}“ verwendet wird (der Link gilt 24 Stunden):\n\n{link}\n\nWenn Sie das nicht waren, ignorieren Sie diese Nachricht.\n\nTakeaSeat"],
    changed: ["Ihre Wiederherstellungs-E-Mail wurde geändert — TakeaSeat", "Hallo,\n\nDie Wiederherstellungs-E-Mail für „{name}“ wurde auf {email} geändert ({by}).\nWenn Sie das nicht erwartet haben, schreiben Sie sofort an info@takeaseat.gr.\n\nTakeaSeat"],
    byOwner: "von Ihnen", byAdmin: "von TakeaSeat, auf Anfrage",
    keepsake: ["Eine Erinnerung an Ihre Hochzeit — TakeaSeat", "Herzlichen Glückwunsch!\n\nAls kleine Erinnerung senden wir Ihnen den Sitzplan Ihrer Hochzeit „{name}“ ({date}): alle, die mit Ihnen gefeiert haben, und wo sie saßen. Sie finden ihn als PDF im Anhang.\n\nDer Plan ist jetzt nur noch lesbar und wird am {until} endgültig gelöscht. Wenn Sie ihn behalten möchten, speichern Sie die angehängte Datei.\n\n{ask}Alles Glück der Welt!\nTakeaSeat"],
    ownerVerify: ["Wiederherstellungsadresse bestätigen — TakeaSeat", "Hallo,\n\nDiese Adresse wurde als Wiederherstellungsadresse für die TakeaSeat-Verwaltung angefordert. Öffnen Sie den Link, um sie zu bestätigen:\n\n{link}\n\nBis zur Bestätigung gilt sie nicht. Der Link ist einen Tag gültig. Wenn Sie das nicht waren, ignorieren Sie diese Nachricht.\n\nTakeaSeat"],
    ownerRecover: ["TakeaSeat-Verwaltungszugang", "Hallo,\n\nFür TakeaSeat wurde ein neuer Verwaltungsschlüssel angefordert. Öffnen Sie den Link und drücken Sie die Schaltfläche, um ihn zu erstellen:\n\n{link}\n\nDer Link gilt eine Stunde und öffnet einmal. Wenn Sie das nicht waren, ignorieren Sie diese Nachricht — es ändert sich nichts.\n\nTakeaSeat"],
    ownerNewKey: ["Neuer Verwaltungsschlüssel — TakeaSeat", "Hallo,\n\nAm {at} wurde über den Wiederherstellungslink ein neuer Verwaltungsschlüssel erstellt. Der vorherige Wiederherstellungsschlüssel gilt nicht mehr.\n\nWenn Sie das nicht waren, öffnen Sie sofort die Verwaltung und widerrufen Sie ihn, oder ändern Sie den Schlüssel auf dem Server.\n\nTakeaSeat"],
    ownerEmailSet: ["Wiederherstellungsadresse der Verwaltung — TakeaSeat", "Hallo,\n\nDiese Adresse ist jetzt die Wiederherstellungsadresse für die TakeaSeat-Verwaltung. Von hier aus können Sie einen neuen Schlüssel anfordern, wenn Sie ihn vergessen.\n\nTakeaSeat"],
    selftest: ["Testnachricht — TakeaSeat", "Hallo,\n\neine Testnachricht aus den Werkzeugen der Verwaltung ({host}), {at}.\n\nWenn sie angekommen ist, funktioniert der E-Mail-Versand.\n\nTakeaSeat"],
    ownerEmailChanged: ["Die Wiederherstellungsadresse wurde geändert — TakeaSeat", "Hallo,\n\nDie Wiederherstellungsadresse der Verwaltung wurde auf {email} geändert. Wenn Sie das nicht waren, prüfen Sie sofort den Server.\n\nTakeaSeat"],
    renewSoon: ["Ihr Abonnement verlängert sich am {date} — TakeaSeat", "Hallo,\n\nDas TakeaSeat-Abonnement von „{name}“ verlängert sich am {date} automatisch für die nächste Saison ({from} – {to}).\n\nWenn Sie keine Verlängerung wünschen, schalten Sie die automatische Verlängerung vorher in Ihrer Konsole aus: {link}\n\nFragen: info@takeaseat.gr · +30 697 735 5378 (10:00–14:00 und 17:00–21:00, griechische Zeit).\n\nTakeaSeat"],
    keepsakeKeep: ["Eine Erinnerung an Ihre Hochzeit — TakeaSeat", "Herzlichen Glückwunsch!\n\nAls kleine Erinnerung senden wir Ihnen den Sitzplan Ihrer Hochzeit „{name}“ ({date}): alle, die mit Ihnen gefeiert haben, und wo sie saßen. Sie finden ihn als PDF im Anhang.\n\n{ask}Alles Glück der Welt!\nTakeaSeat"],
    b_keepsake: ["Eine Erinnerung an die Taufe — TakeaSeat", "Herzlichen Glückwunsch!\n\nAls kleine Erinnerung senden wir Ihnen den Sitzplan der Taufe „{name}“ ({date}): alle, die mit Ihnen gefeiert haben, und wo sie saßen. Sie finden ihn als PDF im Anhang.\n\nDer Plan ist jetzt nur noch lesbar und wird am {until} endgültig gelöscht. Wenn Sie ihn behalten möchten, speichern Sie die angehängte Datei.\n\n{ask}Alles Gute für Ihr Kind!\nTakeaSeat"],
    b_keepsakeKeep: ["Eine Erinnerung an die Taufe — TakeaSeat", "Herzlichen Glückwunsch!\n\nAls kleine Erinnerung senden wir Ihnen den Sitzplan der Taufe „{name}“ ({date}): alle, die mit Ihnen gefeiert haben, und wo sie saßen. Sie finden ihn als PDF im Anhang.\n\n{ask}Alles Gute für Ihr Kind!\nTakeaSeat"],
    c_keepsake: ["Der Sitzplan Ihrer Veranstaltung — TakeaSeat", "Hallo,\n\nhier ist der Sitzplan von „{name}“ ({date}): alle Ihre Gäste und wo sie saßen. Sie finden ihn als PDF im Anhang.\n\nDer Plan ist jetzt nur noch zum Ansehen und wird am {until} endgültig gelöscht. Wenn Sie ihn behalten möchten, speichern Sie die angehängte Datei.\n\n{ask}Mit freundlichen Grüßen\nTakeaSeat"],
    c_keepsakeKeep: ["Der Sitzplan Ihrer Veranstaltung — TakeaSeat", "Hallo,\n\nhier ist der Sitzplan von „{name}“ ({date}): alle Ihre Gäste und wo sie saßen. Sie finden ihn als PDF im Anhang.\n\n{ask}Mit freundlichen Grüßen\nTakeaSeat"],
    p_keepsake: ["Eine Erinnerung an die Feier — TakeaSeat", "Hallo,\n\nAls kleine Erinnerung senden wir Ihnen den Sitzplan von „{name}“ ({date}): alle, die mit Ihnen gefeiert haben, und wo sie saßen. Sie finden ihn als PDF im Anhang.\n\nDer Plan ist jetzt nur noch lesbar und wird am {until} endgültig gelöscht. Wenn Sie ihn behalten möchten, speichern Sie die angehängte Datei.\n\n{ask}Mit den besten Wünschen,\nTakeaSeat"],
    p_keepsakeKeep: ["Eine Erinnerung an die Feier — TakeaSeat", "Hallo,\n\nAls kleine Erinnerung senden wir Ihnen den Sitzplan von „{name}“ ({date}): alle, die mit Ihnen gefeiert haben, und wo sie saßen. Sie finden ihn als PDF im Anhang.\n\n{ask}Mit den besten Wünschen,\nTakeaSeat"],
    afmUsed: ["Dieses Unternehmen hatte sein Gratisjahr bereits — TakeaSeat", "Hallo,\n\nwir haben eine Anmeldung für ein kostenloses erstes Jahr mit der Steuernummer (ΑΦΜ) {afm} erhalten. Dieses Unternehmen hat sein Gratisjahr bereits erhalten — es wird einmal pro ΑΦΜ vergeben.\n\nEs wurde kein zweites Konto angelegt und Ihnen nichts berechnet. Für ein Abonnement, oder wenn Sie das für einen Fehler halten, schreiben Sie an info@takeaseat.gr oder rufen Sie +30 697 735 5378 an (10:00–14:00 und 17:00–21:00, griechische Zeit).\n\nTakeaSeat"],
    haveConsole: ["Sie haben bereits eine Konsole — TakeaSeat", "Hallo,\n\nwir haben eine Anmeldung mit dieser E-Mail erhalten. Unter dieser Adresse gibt es bereits eine Konsole, deshalb haben wir keine zweite angelegt.\n\nWenn Sie den Schlüssel vergessen haben, fordern Sie hier einen neuen an: {link}\n\nWenn die Anmeldung ein anderes Unternehmen betraf, schreiben Sie an info@takeaseat.gr.\n\nTakeaSeat"],
    trialEnds: ["Ihr Gratisjahr endet am {date} — TakeaSeat", "Hallo,\n\ndas kostenlose erste Jahr von „{name}“ endet am {date} — in {days} Tagen.\n\nWas dann passiert: nichts wird gelöscht. Die Konsole öffnet weiterhin und die bereits angelegten Veranstaltungen — Hochzeiten wie Taufen — laufen bis zu ihrem Datum. Für neue Veranstaltungen brauchen Sie ein Abonnement.\n\nZum Weitermachen: info@takeaseat.gr · +30 697 735 5378 (10:00–14:00 und 17:00–21:00, griechische Zeit). Ihre Konsole: {link}\n\nTakeaSeat"],
    ownerSignupOffice: ["Neue Anmeldung einer Eventagentur: {name}", "Eine neue Anmeldung über die Website, als Eventagentur.\n\nName: {name}\nΑΦΜ: {afm}\nE-Mail: {email}\nTelefon: {phone}\n\nDer Einrichtungslink wurde gesendet; das Gratisjahr beginnt, sobald er geöffnet wird, und läuft 365 Tage. In der Verwaltung: {link}\n\nTakeaSeat"],
    ownerSignup: ["Neue Location-Anmeldung: {name}", "Eine neue Anmeldung über die Website.\n\nName: {name}\nΑΦΜ: {afm}\nE-Mail: {email}\nTelefon: {phone}\n\nDer Einrichtungslink wurde gesendet; das Gratisjahr beginnt, sobald er geöffnet wird, und läuft 365 Tage. In der Verwaltung: {link}\n\nTakeaSeat"],
    signupAck: ["Wir haben Ihre Anmeldung erhalten — TakeaSeat", "Hallo,\n\nwir haben von dieser Adresse eine Anmeldung erhalten.\n\nWenn das Unternehmen oder die Adresse bereits registriert ist, geht die Antwort an die Adresse, die sie registriert hat — nicht unbedingt an diese. Es wird kein zweites Konto angelegt und Ihnen nichts berechnet.\n\nWenn Sie auf einen Einrichtungslink warten und keiner angekommen ist, oder wenn Sie glauben, dass jemand anderes Ihre ΑΦΜ angemeldet hat, schreiben Sie an info@takeaseat.gr oder rufen Sie +30 697 735 5378 an (10:00–14:00 und 17:00–21:00, griechische Zeit).\n\nTakeaSeat"],
    ownerFlood: ["Die Anmelde-Warteschlange füllt sich — TakeaSeat", "Offene Anmeldungen in den letzten 24 Stunden: {open} von {max}.\n\nIst sie voll, antwortet das Formular allen „nicht verfügbar“, bis sie sich leert. In der Verwaltung, unter Signups, entfernt „Clear old pending“ in einem Schritt die offenen Zeilen, die nie jemand geöffnet hat.\n\n{link}\n\nTakeaSeat"],
    contactAck: ["Wir haben Ihre Nachricht erhalten — TakeaSeat", "Hallo,\n\nwir haben Ihre Nachricht über das Kontaktformular von TakeaSeat erhalten. Wir antworten bald, meist am selben oder am nächsten Tag.\n\nWenn es eilt, rufen Sie uns an unter +30 697 735 5378 (10:00–14:00 und 17:00–21:00, griechische Zeit) oder schreiben Sie uns über Viber oder WhatsApp an dieselbe Nummer.\n\nWenn Sie uns nicht geschrieben haben, ignorieren Sie diese E-Mail bitte; Sie müssen nichts tun.\n\nTakeaSeat"],
    ownerContact: ["Neue Nachricht von der Seite: {name}", "Eine neue Nachricht über das Kontaktformular.\n\n{topic}\n\nName: {name}\nAnlass: {kind}\nDatum: {date}\nWo: {place}\nE-Mail: {email}\nTelefon: {phone}{nomail}{known}{again}\n\nNachricht:\n{message}\n\nEine Antwort auf diese E-Mail geht direkt an den Absender. Der Kontakt ist bereits in «Πελάτες»: {link}\n\nTakeaSeat"],
    ownerContactFull: ["Das Kontaktformular ist für heute geschlossen — TakeaSeat", "Das Kontaktformular hat innerhalb von 24 Stunden {max} Nachrichten angenommen. Das ist die Grenze, die wir gesetzt haben, damit eine Spam-Welle «Πελάτες» nie füllen kann.\n\nBis die 24 Stunden vorbei sind, liest jeder, der es absendet, dass es nicht verfügbar ist, und sieht Telefon und E-Mail. Danach öffnet es sich von selbst wieder.\n\nDie letzten Kontakte: {link}\n\nTakeaSeat"],
    contactKnown: "\n\nBekannter Kunde: {list}", contactAgain: "\n\nHat schon einmal geschrieben: die Nachricht kam zum bestehenden Kontakt.", contactNoMail: "\n\nMöchte keine E-Mails zu einem anderen Anlass.",
  },
};
const fmtDay = (t, lang) => { try { return new Date(t).toLocaleDateString(langOf(lang) === "de" ? "de-DE" : langOf(lang) === "en" ? "en-GB" : "el-GR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Athens" }); } catch (e) { return new Date(t).toISOString().slice(0, 10); } };
// The two questions the day after (docs/decisions/improvements-2026-11.md, D): asked inside the keepsake mail a direct
// buyer already gets, never in a mail of their own, and left out for anyone who said no to related mails (`noMail`).
// Answers come back as an ordinary reply to info@; nothing is stored. Each ends in a blank line, so "" leaves no gap.
const KEEPSAKE_ASK = {
  el: "Δύο μικρές ερωτήσεις, αν έχετε ένα λεπτό: πώς σας φάνηκε το TakeaSeat, από το 1 έως το 5; Και μπορούμε να γράψουμε τη γνώμη σας στη σελίδα μας; Αρκεί να απαντήσετε σε αυτό το μήνυμα.\n\n",
  en: "Two quick questions, if you have a minute: how did you find TakeaSeat, from 1 to 5? And may we quote what you think on our website? Just reply to this email.\n\n",
  de: "Zwei kurze Fragen, wenn Sie eine Minute haben: Wie hat Ihnen TakeaSeat gefallen, von 1 bis 5? Und dürfen wir Ihre Meinung auf unserer Website zitieren? Antworten Sie einfach auf diese E-Mail.\n\n" };
const REPLY_ADDR = "info@takeaseat.gr";
// {name} is whatever somebody typed (a plan, a venue, a sign-up form), and several of these mails go to an address
// nobody has confirmed yet. So in a mail it stands on one line and without a web address, which a mail app would
// turn into a link under our name. Only the mail: the stored name stays what was typed.
const mailName = x => oneLine(String(x), 200).replace(/(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.)\S*/gi, " ").replace(/\s+/g, " ").trim() || "\u2014";
const fill = (t, v) => String(t).replace(/\{(\w+)\}/g, (m, k) => (v[k] == null ? m : k === "name" ? mailName(v[k]) : String(v[k])));
// `ev` is the event kind: a mail whose words name the event has a `b_` twin for baptisms (see b_keepsake); every other
// mail has one text and ignores it. One lookup, so a new type-aware mail is a dictionary entry, never a conditional.
function mailMsg(lang, kind, v, ev) { const L = MAILS[langOf(lang)]; const p = KIND_PFX[normKind(ev)]; const m = (p && L[p + kind]) || L[kind]; return { subject: fill(m[0], v), text: fill(m[1], v) }; }
async function indexEmail(env, email, kind, id, add) {
  if (!email) return;
  await kvUpdate(env, "email:" + email, ix => { ix = ix || {}; ix.couples = ix.couples || []; ix.venues = ix.venues || []; const k = kind === "venue" ? "venues" : "couples";
    const has = (ix[k] || []).includes(id); if (add === has) return null;
    ix[k] = add ? [...(ix[k] || []), id] : (ix[k] || []).filter(x => x !== id);
    return (ix.couples.length || ix.venues.length) ? ix : { __del: true }; });
}
// Every way in this address has, in one mail: /recover, and a free sign-up from an address that already has a plan.
async function recoverMail(env, email, lang, ix) {
  const items = [];
  for (const cid of (ix.couples || [])) {
    const c = safeParse(await env.PLANS.get("couple:" + cid)); if (!c || c.email !== email) continue;
    const main = safeParse(await env.PLANS.get("plan:" + c.planId)); if (!main || main.coupleId !== c.id) continue;
    const cl = c.lang || lang;
    const ct = c.claimToken ? await freshClaim(env, c, main) : null;
    if (ct) { items.push(fill(MAILS[lang].itemClaim, { name: c.name, until: fmtDay((c.claimAt || c.resetAt || c.createdAt) + CLAIM_TTL, lang), link: plannerUrl(env, cl) + "#claim=" + ct }));
      await markMailed(env, c.id, email); }
    else { const t = await mintToken(env, { kind: "couple-recover", cid: c.id, gen: main.keyGen || 0, lg: c.lgen || 0, email }, RECOVER_TTL);
      items.push(fill(MAILS[lang].itemCouple, { name: c.name, link: plannerUrl(env, cl) + "#recover=" + t })); }
  }
  for (const vid of (ix.venues || [])) {
    const v = safeParse(await env.PLANS.get("venue:" + vid)); if (!v || v.email !== email) continue;
    const t = await mintToken(env, { kind: "venue-recover", vid: v.id, lg: v.lgen || 0, email }, RECOVER_TTL);
    items.push(fill(MAILS[lang].itemVenue, { name: v.name, link: baseUrl(env) + consolePath(v) + "#recover=" + t }));
  }
  if (items.length) send(env, email, mailMsg(lang, "recover", { items: items.join("\n\n") }));
  return items.length;
}
async function freshClaim(env, c, main, force) {
  const gen = (main && main.keyGen) || 0;
  if (c.claimToken && force) { await env.PLANS.delete("claim:" + c.claimToken); c.claimToken = null; }
  if (c.claimToken) {
    const cl = safeParse(await env.PLANS.get("claim:" + c.claimToken));
    if (cl && cl.usedAt) return null;   // opened meanwhile
    if (cl && Date.now() - (cl.createdAt || 0) < CLAIM_TTL - 86400000 && (cl.gen || 0) === gen) return c.claimToken;
    if (cl) await env.PLANS.delete("claim:" + c.claimToken);
  }
  const token = rnd(32), now = Date.now();
  await env.PLANS.put("claim:" + token, JSON.stringify({ cid: c.id, planId: c.planId, createdAt: now, gen, reset: gen > 0 }));
  await kvUpdate(env, "couple:" + c.id, cp => { if (!cp) return null; cp.claimToken = token; cp.claimAt = now; cp.mailed = false; return cp; });
  c.claimToken = token; c.claimAt = now; c.mailed = false;
  return token;
}
async function mintToken(env, data, ttl) { const t = rnd(32); await env.PLANS.put("tok:" + t, JSON.stringify({ ...data, createdAt: Date.now(), ttl })); return t; }
// One use; the same device (nonce) may retry for 15 minutes when a response got lost.
async function takeToken(env, token, kinds, nonce) {
  token = String(token || ""); if (token.length < 20) return { error: "token_invalid" };
  const r = await kvUpdate(env, "tok:" + token, t => {
    if (!t || !kinds.includes(t.kind)) return { __res: { error: "token_invalid" } };
    if (Date.now() - t.createdAt > t.ttl) return { __res: { error: "token_expired" } };
    if (t.usedAt) return (nonce && t.nonce === nonce && Date.now() - t.usedAt < TOKEN_RETRY) ? { __res: { data: t, again: true } } : { __res: { error: "token_used", at: t.usedAt } };
    t.usedAt = Date.now(); t.nonce = String(nonce || "").slice(0, 64);
    return { __obj: t, __res: { data: t } };
  });
  return r.res || { error: "token_invalid" };
}
async function mailAllowed(env, email, bucket, perDay) {   // at most MAILS_PER_HOUR recovery (or confirmation) mails per address
  const r = await kvUpdate(env, "rlmail:" + bucket + ":" + email, a => { a = (Array.isArray(a) ? a : []).filter(t => Date.now() - t < 3600000);
    if (a.length >= MAILS_PER_HOUR) return { __res: false }; a.push(Date.now()); return { __obj: a, __res: true }; });
  if (!r.res || !perDay) return !!r.res;
  const d = await kvUpdate(env, "rlmailday:" + bucket + ":" + email, a => { a = (Array.isArray(a) ? a : []).filter(t => Date.now() - t < 86400000);
    if (a.length >= perDay) return { __res: false }; a.push(Date.now()); return { __obj: a, __res: true }; });
  return !!d.res;
}
// A counter in the store, for the few limits that must survive a restart (a signup is rare and costly; the host's
// in-memory limiter in server.mjs forgets everything on deploy). Takes a slot, or returns false. Swept with `rl:`.
async function rateTake(env, bucket, who, limit, windowMs) {
  const r = await kvUpdate(env, "rl:" + bucket + ":" + who, a => { a = (Array.isArray(a) ? a : []).filter(t => Date.now() - t < windowMs);
    if (a.length >= limit) return { __res: false }; a.push(Date.now()); return { __obj: a, __res: true }; });
  return !!r.res;
}
// The admin key: the one in server.env, or a recovery key the owner issued by mail. Only its SHA-256 is stored, so a
// copy of the database never hands anyone the admin console.
async function sha256hex(x) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(x)));
  return [...new Uint8Array(b)].map(v => v.toString(16).padStart(2, "0")).join("");
}
const ownerRec = async env => safeParse(await env.PLANS.get("meta:owner")) || {};
async function ownerOk(request, env) {
  const k = request.headers.get("X-Owner-Key") || "";
  if (!k) return false;
  if (env.OWNER_KEY && eq(k, env.OWNER_KEY)) return true;
  const o = await ownerRec(env);
  return !!o.keyHash && eq(await sha256hex(k), o.keyHash);
}
async function markMailed(env, cid, email) { await kvUpdate(env, "couple:" + cid, cp => { if (!cp) return null; cp.mailed = true; cp.mailedTo = email; return cp; }); }
// Housekeeping (the server runs it hourly): expired one-time links, old rate-limit rows, old claim rows.
export async function sweep(env) {
  const started = Date.now();
  const out = { tok: 0, rlmail: 0, rl: 0, claim: 0, find: 0 };
  // «Διαγνωστικά» answers "when did the hourly sweep last run and what did it do" from this one row.
  const record = async o => { try { await env.PLANS.put("meta:sweep", JSON.stringify({ at: started, ms: Date.now() - started, ...o })); } catch (e) {} };
  if (typeof env.PLANS.list !== "function") { await record({ skipped: "no list()", out }); return out; }
  const now = Date.now();
  for (const k of (await env.PLANS.list("find:")) || []) {   // a finder row outlives its plan only until the next sweep
    const f = safeParse(await env.PLANS.get(k));
    const p = (f && f.id) ? safeParse(await env.PLANS.get("plan:" + f.id)) : null;
    if (!p || !p.find || p.find.key !== k.slice(5)) { await env.PLANS.delete(k); out.find++; }
  }
  for (const k of (await env.PLANS.list("door:")) || []) {   // the same for the door staff's link…
    const f = safeParse(await env.PLANS.get(k));
    const p = (f && f.id) ? safeParse(await env.PLANS.get("plan:" + f.id)) : null;
    if (!p || !p.door || p.door.key !== k.slice(5)) { await env.PLANS.delete(k); out.find++; }
  }
  for (const k of (await env.PLANS.list("arr:")) || []) {   // … and arrivals whose plan is gone, or whose door link was ended
    const p = safeParse(await env.PLANS.get("plan:" + k.slice(4)));
    if (!p || !p.door) { await env.PLANS.delete(k); out.find++; }
  }
  for (const k of (await env.PLANS.list("tok:")) || []) {
    const t = safeParse(await env.PLANS.get(k));
    const gone = t && ((t.cid && !(await env.PLANS.get("couple:" + t.cid))) || (t.vid && !(await env.PLANS.get("venue:" + t.vid))));
    if (!t || gone || now - (t.createdAt || 0) > (t.ttl || 0) + TOKEN_RETRY) { await env.PLANS.delete(k); out.tok++; }
  }
  for (const k of (await env.PLANS.list("rlmail:")) || []) {
    const a = safeParse(await env.PLANS.get(k));
    if (!Array.isArray(a) || a.every(x => now - x > 3600000)) { await env.PLANS.delete(k); out.rlmail++; }
  }
  // `rlmailday:` — the daily count beside the hourly one (mailAllowed). Its key holds a plain address, so it goes as
  // soon as its day has passed: nothing of an address may outlive the customer it belonged to.
  for (const k of (await env.PLANS.list("rlmailday:")) || []) {
    const a = safeParse(await env.PLANS.get(k));
    if (!Array.isArray(a) || a.every(x => now - x > 86400000)) { await env.PLANS.delete(k); out.rlmail++; }
  }
  // `rl:` — the counters that must outlive a restart (signups). The longest window here is a day.
  for (const k of (await env.PLANS.list("rl:")) || []) {
    const a = safeParse(await env.PLANS.get(k));
    if (!Array.isArray(a) || a.every(x => now - x > 86400000)) { await env.PLANS.delete(k); out.rl++; }
  }
  for (const k of (await env.PLANS.list("claim:")) || []) {
    const c = safeParse(await env.PLANS.get(k));
    if (!c || now - (c.createdAt || 0) > CLAIM_TTL + 86400000) { await env.PLANS.delete(k); out.claim++; }
  }
  Object.assign(out, await lifecycleSweep(env, now), await renewSweep(env, now), await signupSweep(env, now), await freeSweep(env, now), await memorySweep(env, now));
  try { Object.assign(out, await morningMail(env, now)); } catch (e) { console.error("morning mail failed", e); }   // phase 6: «Σήμερα» by mail
  await record({ out });
  return out;
}
// The archive list (meta:archive): plans with nothing left to happen but their deletion — view-only, door list closed,
// keepsake sent — each with the time it is due (0 = kept). The hourly sweep reads this one row and skips them instead of
// opening every plan a year of keeping would pile up. Whatever can move a deletion date (a retention setting, a date the
// admin sets, a venue's delete) calls unarchive(); and once a night every plan is read again, so nothing is missed for
// more than a day.
const ARCHIVE_KEY = "meta:archive", FULL_PASS_HOUR = 4;   // the nightly full pass: the first sweep after 04:00 Athens
async function unarchive(env, id) {   // one plan, or (no id) the whole list: the next sweep reads every plan again
  if (!id) { await env.PLANS.delete(ARCHIVE_KEY); return; }
  await kvUpdate(env, ARCHIVE_KEY, a => { if (!a || !a.plans || !(id in a.plans)) return null; delete a.plans[id]; return a; });
}
const hasGuestNotes = p => !!(p && p.guests && typeof p.guests === "object" && Object.values(p.guests).some(g => g && g.note != null));
function withoutGuestNotes(p) {
  if (!hasGuestNotes(p)) return p;
  const guests = {};
  for (const [gid, g] of Object.entries(p.guests)) { if (g && g.note != null) { const { note, ...rest } = g; guests[gid] = rest; } else guests[gid] = g; }
  return { ...p, guests };
}
const athensParts = ms => Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Athens", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit" })
  .formatToParts(new Date(ms)).filter(x => x.type !== "literal").map(x => [x.type, x.value]));
// Guests still without a seat: one mail 10 and one 3 days before the event, with how many (never who), to OUR customers
// only: a couple: row's main plan, bought or free. A venue's client never hears from us: for those events the venue decides.
// Sent from 10:00 to 21:00 Athens, never in the plan's first day nor within an hour of a save (they are working on it);
// a missed day is caught up the day after. Marked per date, so an event that moves is reminded again. It is about their
// own event, so `noMail` (related events only) does not stop it.
const SEAT_MAIL_DAYS = [10, 3], SEAT_MAIL_HOURS = [10, 21];
async function seatMail(env, rec, id, c, L, ap, now) {
  if (!c || c.planId !== id || !c.email || !L.weddingDate || L.phase !== "full" || !mailOn(env)) return false;
  if (+ap.hour < SEAT_MAIL_HOURS[0] || +ap.hour >= SEAT_MAIL_HOURS[1]) return false;
  const left = Math.round((Date.parse(L.weddingDate) - Date.parse(ap.year + "-" + ap.month + "-" + ap.day)) / DAY);
  const step = SEAT_MAIL_DAYS.find(d => left === d || left === d - 1);
  if (!step || now - (rec.createdAt || 0) < DAY || now - (rec.updated || 0) < 3600000) return false;
  if (rec.seatMails && rec.seatMails[step] === L.weddingDate) return false;
  const s = seatCount(rec.plan), n = s.coming - s.seated;
  if (n < 1) return false;
  // Marked first, so a mail can go missing but never go twice; taken back if it could not even be queued.
  const took = await kvUpdate(env, "plan:" + id, cur => { if (!cur || (cur.seatMails && cur.seatMails[step] === L.weddingDate)) return { __res: false };
    cur.seatMails = { ...(cur.seatMails || {}), [step]: L.weddingDate }; return { __obj: cur, __res: true }; });
  if (!took.res) return false;
  const lang = langOf(c.lang), M = MAILS[lang], pick = k => fill(M[k][n === 1 ? 0 : 1], { n });
  const sent = send(env, c.email, { ...mailMsg(lang, "seatsLeft", { days: left, date: fmtDay(Date.parse(L.weddingDate + "T12:00:00Z"), lang), name: rec.name,
    short: pick("seatsShort"), who: pick("seatsWho"), recover: plannerUrl(env, lang) + "#recover" }, kindOf(rec)), replyTo: REPLY_ADDR });
  if (!sent) await kvUpdate(env, "plan:" + id, cur => { if (!cur || !cur.seatMails) return null; delete cur.seatMails[step]; return cur; });
  return sent;
}
// After the wedding: view only (+ a keepsake PDF by mail to couples who bought directly), deleted keepDays later.
async function lifecycleSweep(env, now) {
  const out = { seatMails: 0, locked: 0, keepsakes: 0, purged: 0, trash: 0, findEnded: 0, notesGone: 0, archived: 0, skipped: 0, full: false };
  const settings = await getSettings(env), since = await lifecycleSince(env);
  const venues = new Map(), couples = new Map();
  const cached = async (map, key) => { if (!map.has(key)) map.set(key, safeParse(await env.PLANS.get(key))); return map.get(key); };
  const ap = athensParts(now), day = ap.year + "-" + ap.month + "-" + ap.day;
  const arcRaw = await env.PLANS.get(ARCHIVE_KEY), arc = safeParse(arcRaw);
  const full = !arc || !arc.plans || (arc.fullDay !== day && +ap.hour >= FULL_PASS_HOUR);
  const plans = full ? {} : { ...arc.plans }, listed = new Set();
  out.full = full;
  for (const k of (await env.PLANS.list("plan:")) || []) {
    const id = k.slice(5); listed.add(id);
    if (id in plans) {   // archived: untouched until its deletion is due
      if (!plans[id] || now < plans[id]) { out.skipped++; continue; }
      delete plans[id];
    }
    const rec = safeParse(await env.PLANS.get(k)); if (!rec) continue;
    const own = ownerOf(rec);
    if (rec.amelie && rec.amelie.table) later(env, amelieTableSync(env, id));   // a table link Amelie has not got (or not dropped) yet
    if (rec.deletedAt) {   // a venue's trash
      if (now >= (rec.purgeAt || rec.deletedAt + TRASH_DAYS * DAY)) {
        await purgePlan(env, id); out.trash++;
        if (own.type === "venue") {
          const vr = await kvUpdate(env, "venue:" + own.venueId, v => { if (!v) return null; const t = (v.trash || []).find(x => x.planId === id); v.trash = (v.trash || []).filter(x => x.planId !== id); return { __obj: v, __res: t || null }; });
          await clientEventGone(env, own.venueId, vr.res, rec, now, true);
        }
      }
      continue;
    }
    if (rec.template) continue;
    const v = own.type === "venue" ? await cached(venues, "venue:" + own.venueId) : null;
    const c = rec.coupleId ? await cached(couples, "couple:" + rec.coupleId) : null;
    const L = await planLife(env, rec, id, { settings, since, venue: v, couple: c });
    if (!L.over) { if (await seatMail(env, rec, id, c, L, ap, now)) out.seatMails++; continue; }
    if (L.locked && !rec.lockedAt) {
      await kvUpdate(env, k, cur => { if (!cur) return null; cur.lockedAt = now; cur.support = null; delete cur.amelie; addAudit(cur, "system", "locked"); return cur; });   // a view-only plan never pulls again: the Amelie key goes too
      AMELIE_MEM.delete(id);
      await removeIndex(env, "support:index", id); out.locked++;
      if (own.type === "venue" && rec.support) await mirrorVenueSupport(env, own.venueId, id, null);
    }
    // Guest notes go the day after: they serve the evening (an allergy, a high chair), not the year the plan is kept, and
    // they are where health data ends up. From the plan and from every saved version; again if an editable plan gets new ones.
    // While a plan stays editable its history is checked every pass: a note typed and removed again leaves it only in an
    // older version, where the live plan cannot show it. History goes first, so notesGoneAt is never set over a failed scrub.
    const notesInPlan = !rec.notesGoneAt || hasGuestNotes(rec.plan);
    if (notesInPlan || !L.locked) {
      let hit = false;
      await kvUpdate(env, "hist:" + id, h => { if (!Array.isArray(h) || !h.some(v => v && hasGuestNotes(v.plan))) return null;
        hit = true; return h.map(v => v ? { ...v, plan: withoutGuestNotes(v.plan) } : v); });
      if (notesInPlan) {
        const r = await kvUpdate(env, k, cur => { if (!cur) return null; cur.plan = withoutGuestNotes(cur.plan); cur.notesGoneAt = cur.notesGoneAt || now; return cur; });
        if (r.obj) rec.plan = r.obj.plan;
      }
      if (notesInPlan || hit) out.notesGone++;
    }
    // The door list dies at the END of its window (2 days after the wedding), not at the lock the night before: the QR on
    // the door has to answer while the last guests are still arriving. Then the key goes, and every printed QR is an
    // unknown token from that moment on.
    let findOpen = !!(rec.find && rec.find.key);
    if (findOpen && now >= findEndsAt(L)) {
      await env.PLANS.delete("find:" + rec.find.key);
      await kvUpdate(env, k, cur => { if (!cur || !cur.find) return null; delete cur.find; return cur; });
      out.findEnded++; findOpen = false;
    }
    // «Είσοδος»: at 12:00 the day after the event the staff link goes, and every arrival with it — who came is the
    // evening's business, not the year the plan is kept. A plan that ever had a door link stays off the archive until then.
    let doorLive = !!rec.door;
    if (doorLive && now >= doorEndsAt(L)) {
      if (rec.door.key) await env.PLANS.delete("door:" + rec.door.key);
      await env.PLANS.delete("arr:" + id);
      await kvUpdate(env, k, cur => { if (!cur || !cur.door) return null; delete cur.door; return cur; });
      out.doorEnded = (out.doorEnded || 0) + 1; doorLive = false;
    }
    // The keepsake: once, to a couple who bought directly (main plan) — before any deletion; if it could not be made or
    // sent, the plan waits up to 3 more days for another try rather than disappearing without it.
    let holdPurge = false, keepsakeDue = false;
    if (!rec.keepsakeSentAt && c && c.planId === id && c.email && mailOn(env) && env.PDF && typeof env.PDF.render === "function"
        && isPlan(rec.plan) && rec.plan.tables.length) {
      let sent = false;
      try {
        const lang = langOf(c.lang), goneSoon = L.deleteAt && now < L.deleteAt, ev = kindOf(rec);
        const pdf = await env.PDF.render(rec.plan, { name: rec.name, weddingDate: L.weddingDate, venueName: "", mode: "keepsake", lang, kind: ev });
        const msg = mailMsg(lang, goneSoon ? "keepsake" : "keepsakeKeep", { name: rec.name, date: L.weddingDate ? fmtDay(Date.parse(L.weddingDate + "T12:00:00Z"), lang) : "",
          until: goneSoon ? fmtDay(L.deleteAt - 1, lang) : "", ask: c.noMail ? "" : KEEPSAKE_ASK[lang] }, ev);
        sent = send(env, c.email, { ...msg, replyTo: REPLY_ADDR, attachments: [{ filename: pdfName(rec.name, "keepsake", lang), content: pdf, contentType: "application/pdf" }] });
        if (sent) { await kvUpdate(env, k, cur => { if (!cur) return null; cur.keepsakeSentAt = now; return cur; }); rec.keepsakeSentAt = now; out.keepsakes++; }
      } catch (e) { console.error("keepsake failed for a plan: " + ((e && e.message) || e)); }
      if (!sent && L.deleteAt && now < L.deleteAt + 3 * DAY) holdPurge = true;
      keepsakeDue = !sent;
    }
    if (L.deleteAt && now >= L.deleteAt && !holdPurge) {
      await purgePlan(env, id); out.purged++;
      // The plan goes; the customer's memory card stays (OPERATIONS-PLAN.md §2 rule 5, phase 2): the name, the address and
      // his notes, plus the kind and dates of the event in `past` — until the memory clock runs out (memorySweep).
      if (own.type === "venue") {   // …and the venue's own client card keeps the event too, with its name (phase 3)
        const vr = await kvUpdate(env, "venue:" + own.venueId, vv => { if (!vv) return null; const w = (vv.weddings || []).find(x => x.planId === id);
          vv.weddings = (vv.weddings || []).filter(x => x.planId !== id); pushPast(vv, pastOf(rec, now)); return { __obj: vv, __res: w || null }; });
        await clientEventGone(env, own.venueId, vr.res, rec, now, false);
      }
      else if (c && c.planId === id) {   // the extra plans go with the main one; so does every way back into a plan
        const gone = [pastOf(rec, now)];
        for (const pid of (c.plans || [])) { const pr = safeParse(await env.PLANS.get("plan:" + pid)); if (pr && pr.coupleId === c.id) { gone.push(pastOf(pr, now, true)); await purgePlan(env, pid); out.purged++; } }
        if (c.claimToken) await env.PLANS.delete("claim:" + c.claimToken);
        await kvUpdate(env, "couple:" + c.id, cp => { if (!cp) return null;
          Object.assign(cp, { purgedAt: now, plans: [], pendingVerify: null, claimToken: null, mailed: false, mailedTo: null, mailFailedAt: null, mailError: null });
          for (const e of gone) pushPast(cp, e); return cp; });
        couples.delete("couple:" + c.id);
        // Nothing is left to recover, so the address leaves the recovery index; it stays on the card only.
        if (c.email) { await indexEmail(env, c.email, "couple", c.id, false); await forgetEmail(env, c.email); }
      } else if (c) await kvUpdate(env, "couple:" + c.id, cp => { if (!cp) return null; cp.plans = (cp.plans || []).filter(x => x !== id); pushPast(cp, pastOf(rec, now, true)); return cp; });
      console.log("lifecycle: deleted a " + own.type + " plan after the wedding");
      continue;
    }
    // Nothing left to do but delete it (or keep it): on the archive list until then.
    if (L.locked && !findOpen && !doorLive && !keepsakeDue && !holdPurge) { plans[id] = L.deleteAt || 0; out.archived++; }
  }
  for (const id of Object.keys(plans)) if (!listed.has(id)) delete plans[id];   // deleted some other way
  const arcNew = JSON.stringify({ fullDay: full ? day : arc.fullDay, plans });
  if (arcNew !== arcRaw) await env.PLANS.put(ARCHIVE_KEY, arcNew);
  if (out.purged || out.trash) {   // device-link rows must not keep the names of plans that no longer exist
    for (const k of (await env.PLANS.list("code:")) || []) {
      const idx = safeParse(await env.PLANS.get(k)); if (!idx || !Array.isArray(idx.plans)) continue;
      const keep = [];
      for (const e of idx.plans) if (e && e.id && await env.PLANS.get("plan:" + e.id)) keep.push(e);
      if (keep.length !== idx.plans.length) await kvUpdate(env, k, cur => { if (!cur || !Array.isArray(cur.plans)) return null; const ids = new Set(keep.map(e => e.id)); cur.plans = cur.plans.filter(e => e && ids.has(e.id)); return cur; });
    }
  }
  return out;
}
// Seasonal licences renew by themselves (same dates, next year) unless the venue turned renewal off; the admin invoices.
// The venue is reminded by mail 30 and 7 days before (it can turn renewal off in its console until then).
function nextSeason(lic) {
  const len = ymdOk(lic.seasonStart) ? (Date.parse(lic.seasonEnd) - Date.parse(lic.seasonStart)) / DAY : 364;
  const years = Math.max(1, Math.ceil((len + 1) / 366));
  return { start: ymdOk(lic.seasonStart) ? addYears(lic.seasonStart, years) : addDays(lic.seasonEnd, 1), end: addYears(lic.seasonEnd, years) };
}
async function renewSweep(env, now) {
  const out = { renewed: 0, reminded: 0, trialReminded: 0 };
  for (const k of (await env.PLANS.list("venue:")) || []) {
    let v = safeParse(await env.PLANS.get(k)), L = v && v.license;
    if (L && ((L.seasonEnd && !ymdOk(L.seasonEnd)) || (L.seasonStart && !ymdOk(L.seasonStart)))) {   // older records: one date format everywhere
      const r0 = await kvUpdate(env, k, cur => { if (!cur || !cur.license) return null; cur.license = { ...cur.license, seasonStart: normYmd(cur.license.seasonStart), seasonEnd: normYmd(cur.license.seasonEnd) }; return cur; });
      v = r0.obj; L = v && v.license;
    }
    // A free first year never renews itself into a charge nobody agreed to, so it is reminded on its own schedule —
    // 60, 30 and 7 days before it ends — and then simply ends (see canCreateWedding: nothing is deleted).
    if (onTrial(v) && v.trial.verifiedAt && ymdOk(L.seasonEnd) && v.email && mailOn(env) && v.active !== false) {
      const endAt = seasonOverAt(L.seasonEnd), left = (endAt - now) / DAY;
      for (const d of TRIAL_REMIND) {   // ascending: the nearest pending one only
        if (left > 0 && left <= d && !(v.trialReminders || {})[L.seasonEnd + ":" + d]) {
          const lang = langOf(v.lang);
          const sent = send(env, v.email, mailMsg(lang, "trialEnds", { name: v.name, date: fmtDay(Date.parse(L.seasonEnd + "T12:00:00Z"), lang),
            days: Math.max(1, Math.ceil(left)), link: baseUrl(env) + consolePath(v) }));
          if (sent) {   // a venue that signed up late gets one mail, not three: every farther mark counts as done too
            await kvUpdate(env, k, cur => { if (!cur) return null; const m = { ...(cur.trialReminders || {}) };
              for (const dd of TRIAL_REMIND) if (dd >= d) m[L.seasonEnd + ":" + dd] = m[L.seasonEnd + ":" + dd] || now;
              cur.trialReminders = m; return cur; });
            out.trialReminded++;
          }
          break;
        }
      }
    }
    if (L && L.type !== "per_wedding" && L.autoRenew !== false && !onTrial(v) && ymdOk(L.seasonEnd) && v.email && mailOn(env) && v.active !== false) {
      const renewAt = seasonOverAt(L.seasonEnd), left = (renewAt - now) / DAY;
      for (const d of [7, 30]) {   // the nearest pending reminder only (a venue created late gets one mail, not two)
        const tag = L.seasonEnd + ":" + d;
        if (left > 0 && left <= d && !(v.renewReminders || {})[tag]) {
          const ns = nextSeason(L), lang = langOf(v.lang);
          const ok = send(env, v.email, mailMsg(lang, "renewSoon", { name: v.name, date: fmtDay(renewAt, lang), from: fmtDay(Date.parse(ns.start + "T12:00:00Z"), lang), to: fmtDay(Date.parse(ns.end + "T12:00:00Z"), lang), link: baseUrl(env) + consolePath(v) }));
          if (ok) { await kvUpdate(env, k, cur => { if (!cur) return null; cur.renewReminders = { ...(cur.renewReminders || {}), [L.seasonEnd + ":7"]: d === 7 ? now : (cur.renewReminders || {})[L.seasonEnd + ":7"], [L.seasonEnd + ":30"]: now }; return cur; }); out.reminded++; }
          break;
        }
      }
    }
    if (!L || L.type === "per_wedding" || L.autoRenew === false || onTrial(v) || !ymdOk(L.seasonEnd) || now < seasonOverAt(L.seasonEnd)) continue;
    // The terms promise a reminder 30 and 7 days before: no reminder sent (no email, mail off, a season that ended before
    // this feature) or an inactive venue → no automatic renewal; the admin sees the flag and renews by hand if agreed.
    const reminded = !!((v.renewReminders || {})[L.seasonEnd + ":7"] || (v.renewReminders || {})[L.seasonEnd + ":30"]);
    if (!reminded || v.active === false) {
      if (L.renewSkipped !== L.seasonEnd) { await kvUpdate(env, k, cur => { if (!cur || !cur.license) return null; cur.license = { ...cur.license, renewSkipped: cur.license.seasonEnd }; return cur; });
        console.log("licence: venue " + v.id + " season ended without automatic renewal (" + (v.active === false ? "inactive" : "no reminder sent") + ")"); }
      continue;
    }
    const r = await kvUpdate(env, k, cur => { const lic = cur && cur.license; if (!lic || lic.autoRenew === false || !ymdOk(lic.seasonEnd) || now < seasonOverAt(lic.seasonEnd)) return null;
      const { start, end } = nextSeason(lic);
      cur.license = { ...lic, seasonStart: start, seasonEnd: end, renewedAt: now, invoiceDue: true, renewSkipped: null };
      cur.renewals = [...(cur.renewals || []), { at: now, from: start, to: end }].slice(-20);
      return cur; });
    if (r.obj && r.obj.license && r.obj.license.renewedAt === now) {
      out.renewed++; console.log("licence: venue " + v.id + " renewed automatically to " + r.obj.license.seasonEnd);
      await addDue(env, "v:" + v.id, r.obj, seasonDue(r.obj.license, "renew", addDays(r.obj.license.seasonStart || ymdOfMs(now), DUE_RENEW_DAYS)));
    }
  }
  return out;
}
// Every mail count kept under an address goes with whoever it belonged to, at once: the sweep would leave the hourly
// ones for an hour and the daily ones for a day. MAIL_COUNTS are the mailAllowed buckets that take a customer's address
// (the owner's own buckets hold his). Nobody resets a count this way: the owner forgets, or a clock of somebody who
// really was a customer or a contact. The two expiries a stranger can set going with somebody else's address, a sign-up
// nobody confirmed and a free plan nobody opened, never come here: their counts wait for the sweep.
const MAIL_COUNTS = ["recover", "verify", "signup", "contact"];
async function forgetEmail(env, email) { if (email) for (const b of MAIL_COUNTS) { await env.PLANS.delete("rlmail:" + b + ":" + email); await env.PLANS.delete("rlmailday:" + b + ":" + email); } }
// ---- venue self-signup ----
// Three rows per signup: `signup:<id>` (what Andreas sees), `afm:<ΑΦΜ>` (the one claim per business — "pending" while
// the setup link is unopened, "trial" once it has been used, and that is for ever) and the venue itself, created at
// once in the normal shape so nothing else in the system needs to know a signup happened. Nobody can open that venue:
// its key is random and is shown to no one, so the e-mailed setup link is the only way in — opening it IS the email
// verification. The IP is never stored; it is only ever a rate-limit bucket.
const signupOut = s => ({ id: s.id, name: s.name, afm: s.afm, email: s.email, phone: s.phone, lang: langOf(s.lang), custType: s.custType || "",
  status: s.status, createdAt: s.createdAt, expiresAt: s.expiresAt || null, expiredAt: s.expiredAt || null,
  verifiedAt: s.verifiedAt || null, trialEndsAt: s.trialEndsAt || null, venueId: s.venueId || null,
  resent: s.resent || 0, resentAt: s.resentAt || null });
async function signupCard(env, s) {
  const v = s.venueId ? safeParse(await env.PLANS.get("venue:" + s.venueId)) : null;
  const ws = (v && v.weddings) || [];
  const first = ws.reduce((a, w) => (w && w.createdAt && (!a || w.createdAt < a)) ? w.createdAt : a, 0);
  // The free year is read from the venue, not from the signup's snapshot of it: the owner may have moved it since.
  return { ...signupOut(s), trialEndsAt: (v && v.trial && v.trial.endsAt) || s.trialEndsAt || null,
    venueGone: !v, venueActive: v ? v.active !== false : null, keySet: !!(v && v.keyRotated),
    weddingCount: ws.length, firstWeddingAt: first || null, mailFailedAt: (v && v.mailFailedAt) || null, mailError: (v && v.mailError) || null,
    season: (v && v.license) ? { start: v.license.seasonStart || null, end: v.license.seasonEnd || null } : null };
}
// The setup link: a fresh one-use token, 7 days. nextGen retires every link mailed before it, so a re-send always wins.
async function mailSetupLink(env, v, email) {
  const g = await kvUpdate(env, "venue:" + v.id, cur => { if (!cur) return null; return { __obj: cur, __res: nextGen(cur) }; });
  if (!g.obj) return false;
  const t = await mintToken(env, { kind: "venue-setup", vid: v.id, lg: g.res, email }, SETUP_TTL);
  return send(env, email, mailMsg(v.lang, isOffice(v) ? "setupOffice" : "setup", { name: v.name, link: baseUrl(env) + consolePath(v) + "#recover=" + t }), { k: "venue", id: v.id });
}
// How full the signup queue is right now: pending rows from the last 24 hours only. Both the public route's ceiling
// and «Διαγνωστικά» read this one number.
async function pendingToday(env, now) {
  let open = 0;
  for (const sid of (safeParse(await env.PLANS.get("signups:index")) || [])) {
    const s = safeParse(await env.PLANS.get("signup:" + sid));
    if (s && s.status === "pending" && (now - (s.createdAt || 0)) < DAY) open++;
  }
  return open;
}
// The queue filling up is the one thing Andreas has to hear about while it happens — and the one thing his per-signup
// mail budget (8 a day) is spent on by the flood itself. Its own bucket, so it still gets through.
async function floodAlert(env, open) {
  const o = await ownerRec(env);
  if (!o.email || !o.emailVerified || !mailOn(env)) return;
  if (!(await mailAllowed(env, o.email, "ownerflood", 3))) return;
  send(env, o.email, mailMsg(o.lang, "ownerFlood", { open: String(open), max: String(SIGNUPS_PENDING_MAX), link: baseUrl(env) + "/admin.html" }));
  console.log("signup: the pending queue is at " + open + " of " + SIGNUPS_PENDING_MAX + " — the owner was told");
}
// Undo what a pending signup reserved: the venue nobody ever opened, its address index and the pending ΑΦΜ claim.
// A mistyped address must never cost a business its free year, so the claim really does go back.
async function dropSignupVenue(env, s) {
  const v = s.venueId ? safeParse(await env.PLANS.get("venue:" + s.venueId)) : null;
  if (v && !(v.weddings || []).length && !roomsOf(v).length && !(v.trial && v.trial.verifiedAt)) {
    await env.PLANS.delete("venue:" + v.id);
    await removeIndex(env, "venues:index", v.id);
    await indexEmail(env, v.email, "venue", v.id, false);   // its mail counts stay for the sweep (see forgetEmail): nobody proved the address was theirs
  }
  if (s.afm) await kvUpdate(env, "afm:" + s.afm, c => (c && c.signupId === s.id && c.status === "pending") ? { __del: true } : null);
}
async function signupSweep(env, now) {
  const out = { signupsExpired: 0, signupsDropped: 0 };
  for (const sid of (safeParse(await env.PLANS.get("signups:index")) || [])) {
    const s = safeParse(await env.PLANS.get("signup:" + sid));
    if (!s) { await removeIndex(env, "signups:index", sid); continue; }
    if (s.status === "pending" && now > (s.expiresAt || 0)) {
      await dropSignupVenue(env, s);
      await kvUpdate(env, "signup:" + sid, cur => { if (!cur || cur.status !== "pending") return null; cur.status = "expired"; cur.expiredAt = now; cur.venueId = null; return cur; });
      out.signupsExpired++;
      console.log("signup: a pending signup expired unopened — that ΑΦΜ is free again");
      continue;
    }
    // An expired row stays a month, then goes. ("deleted" is a status only rows from before phase 2 can have: an erased
    // venue now takes its signup row with it at once.)
    if ((s.status === "expired" || s.status === "deleted") && now - (s.expiredAt || s.createdAt || 0) > SIGNUP_KEEP_DAYS * DAY) {
      await env.PLANS.delete("signup:" + sid); await env.PLANS.delete("act:s:" + sid); await removeIndex(env, "signups:index", sid); out.signupsDropped++;
    }
  }
  return out;
}
// The free plans' two extra rules (see FREE_TABLES). Only a plan that is still free: unlocked, it is a bought one.
//  1. Its first-opening link expired unopened: nobody ever used it, so it goes with no word (the sign-up mail said so).
//  2. Nobody opened it for FREE_IDLE_DAYS: one warning mail, then erased FREE_IDLE_WARN_DAYS later unless it is opened
//     (an opening clears the warning, see GET /plans/:id). No mail could leave: no warning, so nothing is erased.
async function freeSweep(env, now) {
  const out = { freeUnopened: 0, freeWarned: 0, freeIdle: 0 };
  for (const cid of (safeParse(await env.PLANS.get("couples:index")) || [])) {
    const c = safeParse(await env.PLANS.get("couple:" + cid));
    if (!freeCapped(c)) continue;
    if (!c.claimedAt && !c.resetAt && now - (c.claimAt || c.createdAt || now) > CLAIM_TTL) {
      await eraseCouple(env, c.id, "free_unopened"); out.freeUnopened++; console.log("free: a free plan whose link was never opened was erased"); continue;
    }
    if (!(await env.PLANS.get("plan:" + c.planId))) continue;   // its plan already went the ordinary way: the memory clock has the card
    const seen = Math.max(c.createdAt || 0, c.claimedAt || 0, c.resetAt || 0, c.seenAt || 0);
    if (c.idleWarnedAt) {
      if (now - c.idleWarnedAt > FREE_IDLE_WARN_DAYS * DAY) { await eraseCouple(env, c.id, "free_idle"); out.freeIdle++; console.log("free: an unused free plan was erased after its warning"); }
      continue;
    }
    if (now - seen <= FREE_IDLE_DAYS * DAY || !c.email || !mailOn(env)) continue;
    const until = fmtDay(now + FREE_IDLE_WARN_DAYS * DAY, c.lang);
    if (!send(env, c.email, mailMsg(c.lang, "freeIdle", { name: c.name, until, recover: plannerUrl(env, c.lang) + "#recover" }), { k: "couple", id: c.id })) continue;
    await kvUpdate(env, "couple:" + c.id, cp => { if (!cp || cp.idleWarnedAt) return null; cp.idleWarnedAt = now; return cp; });
    out.freeWarned++;
  }
  return out;
}
// Erase a venue and everything that only exists because of it: «Ξέχασέ τον» on its card, the delete of a signup, and the
// memory clock. Only what the books need stays (keepBooks).
async function eraseVenue(env, id, why) {
  const dv = safeParse(await env.PLANS.get("venue:" + id));
  if (dv) {
    await keepBooks(env, "v:" + dv.id, venueBooks(dv), why || "request");
    for (const w of (dv.weddings || [])) if (w && w.planId) await purgeVenuePlan(env, dv.id, w.planId);
    for (const r of roomsOf(dv)) await purgeVenuePlan(env, dv.id, r.planId);
    for (const t of (dv.trash || [])) if (t && t.planId) await purgeVenuePlan(env, dv.id, t.planId);
    console.log("admin: erased venue " + dv.id);
    await indexEmail(env, dv.email, "venue", dv.id, false); await forgetEmail(env, dv.email);
    // The owner deleting a venue gives its business the free year back — his call, not an accident of bookkeeping.
    if (dv.afm) await kvUpdate(env, "afm:" + dv.afm, c => (c && c.venueId === dv.id) ? { __del: true } : null);
    // Its signup row (name, ΑΦΜ, email, phone) goes with it, now: privacy.html promises the card goes at once.
    if (dv.signupId) { await env.PLANS.delete("signup:" + dv.signupId); await env.PLANS.delete("act:s:" + dv.signupId); await removeIndex(env, "signups:index", dv.signupId); }
  }
  await env.PLANS.delete("venue:" + id);
  await env.PLANS.delete("act:v:" + id);
  await eraseLedger(env, "v:" + id);
  for (const k of (await env.PLANS.list("vcli:" + id + ":")) || []) await env.PLANS.delete(k);   // the venue's own client cards
  await removeIndex(env, "venues:index", id);
  return !!dv;
}
function json(obj, status = 200, extra) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS, ...(extra || {}) } });   // never cached: a 410 must not outlive a restore
}
function safeParse(raw) { try { return raw ? JSON.parse(raw) : null; } catch (e) { return null; } }
function tooBig(v) { try { return JSON.stringify(v ?? null).length > MAX_PLAN_BYTES; } catch (e) { return true; } }
const isPlan = p => !!(p && typeof p === "object" && !Array.isArray(p) && Array.isArray(p.tables));
function eq(a, b) {   // constant-time compare; a missing or empty credential never matches anything
  if (typeof a !== "string" || typeof b !== "string" || !a || !b || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
// Atomic read-modify-write on one key. fn(obj|null) returns: an object (write it) · null/undefined (no change) ·
// {__obj, __res} (write __obj, return __res) · {__res} (no write) · {__del:true, __res?} (delete). → {obj, res}
async function kvUpdate(env, key, fn) {
  const step = raw => {
    const cur = safeParse(raw); const out = fn(cur);
    if (out && out.__del) return { del: true, result: { obj: null, res: out.__res } };
    if (out && "__res" in out && !out.__obj) return { result: { obj: cur, res: out.__res } };
    const obj = out && out.__obj ? out.__obj : out;
    if (obj) return { value: JSON.stringify(obj), result: { obj, res: out && out.__res } };
    return { result: { obj: cur } };
  };
  if (typeof env.PLANS.update === "function") return (await env.PLANS.update(key, step)) || { obj: null };
  const s = step(await env.PLANS.get(key));   // non-atomic fallback (plain KV)
  if (s.del) await env.PLANS.delete(key); else if (s.value != null) await env.PLANS.put(key, s.value);
  return s.result;
}
function ownerOf(rec) {
  if (rec && rec.owner && rec.owner.type === "venue" && rec.owner.venueId) return { type: "venue", venueId: rec.owner.venueId };
  if (rec && rec.owner && rec.owner.type === "couple") return { type: "couple" };
  return (rec && rec.venueId) ? { type: "venue", venueId: rec.venueId } : { type: "couple" };
}
// Access log entries are codes the planner translates: invite(h) · revoke · open · save · restore · reset · claim · rotate ·
// find_on · find_off · find_rotated (the door-list QR: only that it was switched on, off or rotated, and by which role).
function addAudit(rec, who, what, throttleMs, extra) {
  const a = Array.isArray(rec.audit) ? rec.audit : [];
  const last = a[a.length - 1];
  if (throttleMs && last && last.who === who && last.what === what && Date.now() - last.t < throttleMs) { last.n = (last.n || 1) + 1; last.last = Date.now(); rec.audit = a; return true; }
  a.push({ t: Date.now(), who, what, ...(extra || {}) }); while (a.length > AUDIT_MAX) a.shift(); rec.audit = a; return true;
}
function supportActive(rec) { return !!(rec && rec.support && typeof rec.support.key === "string" && Date.now() < rec.support.expires); }
function device(request) {   // a coarse device name for the access log — never the full user agent
  const ua = request.headers.get("User-Agent") || "";
  return /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : "";
}
// Decor items the venue placed (template copies, venue saves) are the venue's; items the couple adds are the couple's.
const venueItem = (f, ownerIsVenue) => !!f && (f.by === "venue" || (f.by === undefined && ownerIsVenue));

// Who is asking? → {role, full, write, restricted, perms, owner, layoutSet} | null
async function access(request, env, id, rec) {
  const own = ownerOf(rec);
  const mk = role => {
    const restricted = role === "couple" && own.type === "venue";
    const layoutSet = !!rec.layoutAt;
    return { role, owner: own, restricted, layoutSet, write: role !== "viewer",
      full: role === "venue" || role === "support" || (role === "couple" && own.type === "couple"),
      perms: (restricted && layoutSet) ? normPerms(rec.perms, ALL_OPEN) : { ...ALL_OPEN } };
  };
  const ek = request.headers.get("X-Edit-Key") || "";
  if (ek) {
    if (eq(ek, rec.editKey)) return mk("couple");
    if (own.type === "venue" && eq(ek, rec.venueKey)) return mk("venue");
  }
  const vk = request.headers.get("X-Venue-Key") || "";
  if (vk && own.type === "venue") {
    const v = safeParse(await env.PLANS.get("venue:" + own.venueId));
    if (v && eq(vk, v.key)) return mk("venue");
  }
  const sk = request.headers.get("X-Support-Key") || "";
  if (sk && supportActive(rec) && eq(sk, rec.support.key)) return mk("support");
  const code = (request.headers.get("X-Sync-Code") || "").toLowerCase();
  if (code.length >= MIN_CODE_LEN) {
    const idx = safeParse(await env.PLANS.get("code:" + code));
    const e = idx && (idx.plans || []).find(p => p && p.id === id);
    if (e) {
      const role = (e.role === "venue" && own.type === "venue") ? "venue" : "couple";
      const gen = role === "venue" ? (rec.venueGen || 0) : (rec.keyGen || 0);
      if ((e.gen || 0) === gen) return mk(role);   // a reset / new link / venue key change retires older device links
    }
  }
  const rk = request.headers.get("X-View-Key") || "";
  if (rk && eq(rk, rec.readKey)) return mk("viewer");
  return null;
}
const CRED_HEADERS = ["X-Edit-Key", "X-Venue-Key", "X-Support-Key", "X-Sync-Code", "X-View-Key"];
const noCred = request => !CRED_HEADERS.some(h => request.headers.get(h));
function denied(request, rec) {
  if (noCred(request)) return json({ error: "key_required" }, 401);
  if (rec && rec.resetAt && Date.now() - rec.resetAt < 30 * 86400000) return json({ error: "key_reset", at: rec.resetAt }, 403);
  return json({ error: "unauthorized" }, 403);
}

// The couple of a venue plan cannot change what the venue locked: those parts come from the stored plan.
function enforcePerms(cur, next, perms, ownerIsVenue) {
  if (!isPlan(cur) || !isPlan(next)) return next;
  const out = { ...next };
  if (!perms.floor) { out.stage = cur.stage; out.stageMaterial = cur.stageMaterial; }
  const curF = Array.isArray(cur.features) ? cur.features.filter(f => f && typeof f === "object") : [];
  const nextF = Array.isArray(next.features) ? next.features.filter(f => f && typeof f === "object") : [];
  const curVenueIds = new Set(curF.filter(f => venueItem(f, ownerIsVenue)).map(f => String(f.id)));
  if (!perms.decor) {   // the venue's items stay exactly as the venue left them; the couple's own items are theirs
    out.features = curF.filter(f => venueItem(f, ownerIsVenue)).concat(nextF.filter(f => !curVenueIds.has(String(f.id))).map(f => ({ ...f, by: "couple" })));
  } else {
    const curById = new Map(curF.map(f => [String(f.id), f]));
    out.features = nextF.map(f => { const c = curById.get(String(f.id)); return { ...f, by: (c && c.by) ? c.by : (c ? (ownerIsVenue ? "venue" : "couple") : "couple") }; });
  }
  const curTables = cur.tables.filter(t => t && typeof t === "object");
  const byId = new Map(curTables.map(t => [String(t.id), t]));
  let tables = next.tables.filter(t => t && typeof t === "object").map(t => ({ ...t }));
  if (!perms.tables) {   // exactly the venue's tables, in the venue's order; a missing one comes back empty
    const nextById = new Map(tables.map(t => [String(t.id), t]));
    tables = curTables.map(ct => nextById.get(String(ct.id)) || { ...ct, seats: (Array.isArray(ct.seats) ? ct.seats : []).map(() => null) });
    tables.forEach(t => { const ct = byId.get(String(t.id)); if (ct) t.shape = ct.shape; });
  }
  for (const t of tables) {
    const ct = byId.get(String(t.id));
    if (ct) {
      if (!perms.layout) { t.x = ct.x; t.y = ct.y; if (ct.rot === undefined) delete t.rot; else t.rot = ct.rot; }
      if (!perms.labels) t.label = ct.label;
    }
    let cap = Math.min(30, Math.max(1, Math.floor(+t.capacity) || 10));   // the chair count the planner will show
    if (!perms.seats) cap = ct ? ct.capacity : Math.min(cap, 10);          // seat counts locked: a new table gets at most the default
    else if (perms.maxSeats) cap = Math.min(cap, Math.max(perms.maxSeats, ct ? ct.capacity : 0));   // honour tables too: the venue's own keeps its size (ct), one the couple adds gets the maximum
    if (cap !== t.capacity) { t.capacity = cap; const s = (Array.isArray(t.seats) ? t.seats : []).slice(0, cap); while (s.length < cap) s.push(null); t.seats = s; }
  }
  out.tables = tables;
  return unshiftRefused(cur, next, out, perms, ownerIsVenue);
}
// The planner grows the room to the LEFT/UP by enlarging it and moving EVERY table and decor item by the same offset (the
// room's corner stays 0,0). A role that may not move some of them — or may not change the room — never gets that offer,
// but a device that has not yet heard its rights changed can still send it. Copying back only the locked parts would leave
// the rest shifted against them (every table off from the room and the decor by the whole growth). So when the change is
// such a shift and part of it is refused, the shift is refused as a whole: the kept positions and the room lose the offset
// again — the plan comes back as it was, plus whatever else was allowed. Never half of it.
function unshiftRefused(cur, next, out, perms, ownerIsVenue) {
  const num = v => typeof v === "number" && isFinite(v);
  const cs = cur.stage, ns = next.stage;
  if (!cs || !ns || typeof cs !== "object" || typeof ns !== "object" || !num(cs.w) || !num(cs.h) || !num(ns.w) || !num(ns.h)) return out;
  const cw = cs.w !== ns.w, chg = cs.h !== ns.h; if (!cw && !chg) return out;   // a left/up shift always changes the room's size
  const obj = x => x && typeof x === "object";
  const curT = new Map(cur.tables.filter(obj).map(t => [String(t.id), t]));
  const curF = new Map((Array.isArray(cur.features) ? cur.features : []).filter(obj).map(f => [String(f.id), f]));
  const rev = [], kept = [];   // [cur, next] pairs: positions the server copies back / keeps from `next`
  const pair = (a, b, list) => { if (obj(a) && obj(b) && num(a.x) && num(a.y) && num(b.x) && num(b.y)) list.push([a, b]); };
  next.tables.filter(obj).forEach(t => pair(curT.get(String(t.id)), t, perms.layout ? kept : rev));
  (Array.isArray(next.features) ? next.features : []).filter(obj).forEach(f => { const c = curF.get(String(f.id)); pair(c, f, (!perms.decor && venueItem(c, ownerIsVenue)) ? rev : kept); });
  const key = ([a, b]) => Math.round((b.x - a.x) * 100) / 100 + "," + Math.round((b.y - a.y) * 100) / 100;
  const all = rev.concat(kept), cnt = new Map(); all.forEach(p => { const k = key(p); cnt.set(k, (cnt.get(k) || 0) + 1); });
  let best = null, bc = 0; cnt.forEach((c, k) => { if (c > bc) { bc = c; best = k; } });
  if (!best || best === "0,0" || bc * 2 <= all.length) return out;
  const [dx, dy] = best.split(",").map(Number);
  if ((dx && !cw) || (dy && !chg)) return out;
  if (all.length < 3 && ((dx && ns.w - cs.w !== dx) || (dy && ns.h - cs.h !== dy))) return out;   // too few items to tell a shift from a drag: the room must have grown by exactly that
  const share = list => list.filter(p => key(p) === best).length * 2 > list.length;
  const refused = !perms.floor || (rev.length > 0 && share(rev));   // the room goes back, or the moved-by-it items do
  if (!refused || (kept.length && !share(kept))) return out;
  // take the offset off everything `out` keeps from `next`; an item that only rode along gets its old position exactly
  const back = (o, c) => { if (!obj(o) || !num(o.x) || !num(o.y)) return o;
    if (c && num(c.x) && num(c.y) && Math.abs(o.x - dx - c.x) < 1e-6 && Math.abs(o.y - dy - c.y) < 1e-6) return { ...o, x: c.x, y: c.y };
    return { ...o, x: o.x - dx, y: o.y - dy }; };
  const nextT = new Set(next.tables.filter(obj).map(t => String(t.id)));
  const res = { ...out };
  res.tables = out.tables.map(t => { const id = String(t && t.id), c = curT.get(id);
    return (!nextT.has(id) || (c && !perms.layout)) ? t : back(t, c); });   // copied from cur (locked position / a table put back): already right
  const curVenue = new Set([...curF.values()].filter(f => venueItem(f, ownerIsVenue)).map(f => String(f.id)));
  res.features = (Array.isArray(out.features) ? out.features : []).map(f => { if (!obj(f)) return f; const id = String(f.id);
    return (!perms.decor && curVenue.has(id)) ? f : back(f, curF.get(id)); });
  if (perms.floor) {   // the room keeps whatever else changed (its right/bottom side), without the left/top part
    const w = ns.w - dx, h = ns.h - dy;
    res.stage = (w >= 700 && h >= 600 && w <= 20000 && h <= 20000) ? { ...ns, w, h } : cs;
  }
  return res;
}
// For every role: an old client can never make everyone's planner rebuild the layout (layoutVersion) or reuse ids (_uid).
const cnt = v => { v = +v; return Number.isSafeInteger(v) && v >= 0 && v <= 1e9 ? v : 0; };
function pinCounters(cur, next) {
  if (!isPlan(next)) return next;
  const c = isPlan(cur) ? cur : {};
  const lv = Math.max(cnt(c.layoutVersion), cnt(next.layoutVersion)), uid = Math.max(cnt(c._uid), cnt(next._uid));
  if (next.layoutVersion === lv && next._uid === uid) return next;
  const out = { ...next }; if (lv) out.layoutVersion = lv; else delete out.layoutVersion; if (uid) out._uid = uid; else delete out._uid; return out;
}
// A plan is whatever its writer sent. Two things are put right before one is stored (a new plan, a save, a version
// brought back) and once for every plan already stored (migrate, step 3); the planner does the same to a plan it opens
// (sanitizePlan in planner.src.html):
//  · A table id is a number. The planner writes nothing else there, and the id goes into the page and into selectors,
//    so anything else gets a fresh number above every number in use, and the id counter follows it.
//  · Nothing in it has a key named toString. String(v), +v and a template all throw on such a value, in this file and
//    in the planner, and a plan that throws is one nobody can open or save. Only the key goes, the rest stays.
// Changes the plan in place and says whether it changed anything. Tables are matched by id between a save and the
// stored plan (enforcePerms), so this runs before any of that.
function cleanPlan(plan) {
  if (!isPlan(plan)) return false;
  let changed = false;
  for (const todo = [plan]; todo.length;) {   // a list, not recursion: a plan can be nested as deep as its size allows
    const o = todo.pop();
    if (Object.prototype.hasOwnProperty.call(o, "toString")) { delete o.toString; changed = true; }
    for (const k of Object.keys(o)) { const v = o[k]; if (v && typeof v === "object") todo.push(v); }
  }
  const num = v => typeof v === "number" && isFinite(v);
  const tables = plan.tables.filter(t => t && typeof t === "object");
  if (tables.some(t => !num(t.id))) {
    const used = new Set(); let mx = Math.max(2001, cnt(plan._uid));
    for (const t of tables) if (num(t.id)) { used.add(t.id); if (Number.isSafeInteger(t.id) && t.id <= 1e9) mx = Math.max(mx, t.id); }
    for (const t of tables) if (!num(t.id)) { do { mx++; } while (used.has(mx)); used.add(mx); t.id = mx; }
    plan._uid = mx; changed = true;
  }
  return changed;
}
// A venue save: items the venue adds become the venue's; the authorship of existing items is kept.
function stampVenue(cur, next) {
  if (!isPlan(next)) return next;
  const curById = new Map((isPlan(cur) && Array.isArray(cur.features) ? cur.features : []).filter(f => f && typeof f === "object").map(f => [String(f.id), f]));
  return { ...next, features: (Array.isArray(next.features) ? next.features : []).filter(f => f && typeof f === "object").map(f => { const c = curById.get(String(f.id)); return { ...f, by: c && c.by ? c.by : "venue" }; }) };
}
const sameJSON = (a, b) => { try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; } };
// "Enforced" means a locked change was reverted — stamping who placed each decor item does not count.
const noBy = p => isPlan(p) ? { ...p, features: (Array.isArray(p.features) ? p.features : []).map(f => { if (!f || typeof f !== "object") return f; const { by, ...rest } = f; return rest; }) } : p;
const LEGACY_HEAD = /^💑\s*(νυφικό τραπέζι|head table|brauttisch)$/i;
const clampLabels = p => isPlan(p) ? { ...p,
  tables: p.tables.map(t => (t && typeof t === "object") ? { ...t, label: (l => (t.shape === "head" && LEGACY_HEAD.test(l)) ? l.replace(/^💑\s*/, "") : l)(String(t.label ?? "").slice(0, 60)) } : t),
  features: (Array.isArray(p.features) ? p.features : []).map(f => (f && typeof f === "object" && f.label != null) ? { ...f, label: String(f.label).slice(0, 80) } : f) } : p;
const reverted = (e, p) => !sameJSON(noBy(clampLabels(e)), noBy(clampLabels(p)));

// A new wedding (or a template made from a wedding) takes the space and the tables — never the people.
const DEFAULT_GROUPS = ["Πλευρά νύφης", "Πλευρά γαμπρού", "Φίλοι", "Οικογένεια"].map((name, i) => ({ id: "grp" + (i + 1), name, color: ["#e26d8a", "#4a90d9", "#3aa657", "#e0a030"][i] }));
function layoutOnly(src, fromWedding) {
  if (!isPlan(src)) return null;
  const p = { guests: {}, parties: [] };
  for (const k of ["stage", "stageMaterial", "groups", "layoutVersion", "seatFontScale", "tableFontScale", "_uid"]) if (src[k] !== undefined) p[k] = JSON.parse(JSON.stringify(src[k]));
  if (fromWedding) p.groups = JSON.parse(JSON.stringify(DEFAULT_GROUPS));   // a couple's own group names never travel to other couples
  p.features = (Array.isArray(src.features) ? src.features : []).filter(f => f && typeof f === "object" && !(fromWedding && f.by === "couple")).map(f => ({ ...JSON.parse(JSON.stringify(f)), by: "venue" }));
  p.tables = src.tables.filter(t => t && typeof t === "object").map(t => ({ ...JSON.parse(JSON.stringify(t)), seats: (Array.isArray(t.seats) ? t.seats : []).map(() => null) }));
  return p;
}

// «Ξεκίνα από παλιό σχέδιο» (COMPANIES-PLAN.md phase 3). The room and tables always. A company is copying from itself, so
// its groups and decor stay; a venue's copy drops its last client's, as between any two clients. Names and seats only when
// asked for, and never the notes, whatever the age of the source.
function designFrom(src, own, people) {
  const p = layoutOnly(src, !own);
  if (!p || !people) return p;
  const from = withoutGuestNotes(src);
  p.guests = JSON.parse(JSON.stringify(from.guests || {}));
  p.parties = JSON.parse(JSON.stringify(Array.isArray(from.parties) ? from.parties : []));
  p.tables = from.tables.filter(t => t && typeof t === "object").map(t => JSON.parse(JSON.stringify(t)));
  return p;
}

// What a view link reads: the room, the tables, the names, the seats and the group colours, and nothing else. No notes,
// no group names, no «πιθανή» / «ακυρώθηκε», no invitations, no «Συνεργάτες», no «Πρόγραμμα», and a guest marked
// «ακυρώθηκε» is not in it at all.
// Written as what goes, never as what is taken away: a field added later stays with the writers until someone adds it
// here. `_seatsOnly` marks the copy, so it is never saved back over the plan it was cut from (PUT /plans/:id below).
const VIEW_PLAN = ["stage", "stageMaterial", "layoutVersion", "_uid", "nameMode", "nameCase", "printMode", "seatFontScale", "tableFontScale"];
const VIEW_TABLE = ["id", "shape", "label", "x", "y", "rot", "capacity"];
const VIEW_FEATURE = ["id", "kind", "icon", "label", "material", "x", "y", "w", "h", "rot", "cls", "text"];   // cls, text: decor of an old plan
const VIEW_GROUP = ["id", "color"];   // never the name: it is the couple's own word
const VIEW_GUEST = ["name", "groupId"];
const only = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
const onlyEach = (list, keys) => (Array.isArray(list) ? list : []).filter(o => o && typeof o === "object").map(o => only(o, keys));
const isCut = g => !!(g && typeof g === "object" && g.status === "cut");   // «ακυρώθηκε»
function seatsOnly(p) {
  if (!isPlan(p)) return null;   // a plan not drawn yet stays empty
  const all = (p.guests && typeof p.guests === "object" && !Array.isArray(p.guests)) ? p.guests : {};
  const guests = Object.fromEntries(Object.entries(all).filter(([, g]) => g && typeof g === "object" && !isCut(g)).map(([id, g]) => [id, only(g, VIEW_GUEST)]));
  const kept = new Set(Object.keys(guests));
  const tables = p.tables.filter(t => t && typeof t === "object").map(t => ({ ...only(t, VIEW_TABLE),
    seats: (Array.isArray(t.seats) ? t.seats : []).map(id => (typeof id === "string" && kept.has(id)) ? id : null) }));
  return { ...only(p, VIEW_PLAN), tables, guests, groups: onlyEach(p.groups, VIEW_GROUP), features: onlyEach(p.features, VIEW_FEATURE), _seatsOnly: true };
}

// The planner's own starter words (planner.src.html: headTable / b_headTable, groupsDefault / b_groupsDefault), per
// language. The server needs them for one thing only: a venue's template is a ROOM, shared by both kinds, so it
// carries whichever words the room was first drawn with — and without this a baptism copied from a template opens
// with «Νυφικό τραπέζι» and the bride's and the groom's sides, which is the one thing this whole field exists to
// prevent. Only a label the PLANNER wrote is re-pointed; anything the venue typed itself is left exactly as it is,
// and a wedding copied from a wedding's template gets back the words it already had.
// Head-table words the planner once wrote and no longer does, per language in STARTER_WORDS order. Matching only the
// current words would stop recognising an older plan's label as planner-written. The planner keeps the same list.
const LEGACY_HEADS = [["Τραπέζι της γιορτής"], [], []];
const STARTER_WORDS = [
  { wedding: { head: "Νυφικό τραπέζι", groups: ["Πλευρά νύφης", "Πλευρά γαμπρού", "Φίλοι", "Οικογένεια"] },
    baptism: { head: "Τραπέζι της οικογένειας", groups: ["Πλευρά μητέρας", "Πλευρά πατέρα", "Νονοί", "Φίλοι"] },
    party: { head: "Κεντρικό τραπέζι", groups: ["Οικογένεια", "Φίλοι", "Συνάδελφοι", "Παιδιά"] },
    company: { head: "Κεντρικό τραπέζι", groups: ["Διοίκηση", "Συνάδελφοι", "Πελάτες", "Συνεργάτες"] } },
  { wedding: { head: "Head table", groups: ["Bride's side", "Groom's side", "Friends", "Family"] },
    baptism: { head: "Family table", groups: ["Mother's side", "Father's side", "Godparents", "Friends"] },
    party: { head: "Celebration table", groups: ["Family", "Friends", "Colleagues", "Children"] },
    company: { head: "Main table", groups: ["Management", "Colleagues", "Clients", "Partners"] } },
  { wedding: { head: "Brauttisch", groups: ["Seite der Braut", "Seite des Bräutigams", "Freunde", "Familie"] },
    baptism: { head: "Familientisch", groups: ["Seite der Mutter", "Seite des Vaters", "Paten", "Freunde"] },
    party: { head: "Festtisch", groups: ["Familie", "Freunde", "Kollegen", "Kinder"] },
    company: { head: "Haupttisch", groups: ["Geschäftsleitung", "Kollegen", "Kunden", "Partner"] } },
];
function retypeStarter(plan, kind) {
  if (!plan) return plan;
  const want = normKind(kind);
  STARTER_WORDS.forEach((L, li) => {
    for (const t of (plan.tables || [])) {
      if (t && t.shape === "head" && (EVENT_KINDS.some(k => t.label === L[k].head) || LEGACY_HEADS[li].includes(t.label))) t.label = L[want].head;
    }
    const names = (plan.groups || []).map(g => g && g.name);
    for (const from of EVENT_KINDS) {
      if (names.length === L[from].groups.length && names.every((n, i) => n === L[from].groups[i])) {
        plan.groups = plan.groups.map((g, i) => ({ ...g, name: L[want].groups[i] }));
        break;
      }
    }
  });
  return plan;
}

// ---- Amelie (amelie.gr digital invitations): the couple's RSVP answers become the plan's guest list ----
// The key of the couple's link (https://amelie.gr/g/#<key>) lives on the plan RECORD as rec.amelie = {key, at, by,
// lastVersion, lastPullAt, dead, retryAt, callAt, ok} — never in the plan JSON (view links read that), never in a
// response, a log line, a URL or an error. Only whether it exists and its state are ever returned (amelieOut).
// The server only fetches: the planner merges (mergeGuestList) and saves through its normal path with baseUpdated. A merge
// here would bump `updated`, and the planner's next 409 would adopt this plan over what the user was typing.
// Amelie's limits: 120 calls/hour per link; FAILED calls (wrong / dead keys) count per IP, 20/hour — and all of TakeaSeat
// is one IP. Hence: a 404 kills the key for good (no call with it ever again), one upstream call per plan per minute
// whoever asks, and calls with a key Amelie never accepted are budgeted (per customer and server-wide, see amelieReserve).
const AMELIE_URL = "https://amelie.gr/api/guests";   // the only address ever called — never one from a request (SSRF)
const AMELIE_LINK = /^https:\/\/amelie\.gr\/g\/#([A-Za-z0-9_-]{22,64})$/, AMELIE_KEY = /^[A-Za-z0-9_-]{22,64}$/, AMELIE_VER = /^[A-Za-z0-9_-]{1,64}$/;
const AMELIE_TIMEOUT = 8000, AMELIE_MAX_BYTES = 1024 * 1024, AMELIE_WINDOW = 60000, HOUR = 3600000;
// Calls with a key Amelie has not accepted yet, per rolling hour (Amelie allows 20 FAILED calls per IP, and all of TakeaSeat
// is one IP): 15 server-wide · 5 per customer — a couple's licence with ALL its plans, a venue with all its weddings, never
// one plan (extra plans are free to make) · a customer who already has one under way only while fewer than 10 are, so the
// last 5 stay for customers who have not tried this hour. A call Amelie ACCEPTS (doc / unchanged) frees its slot at once:
// only failed calls use the budget, as on Amelie's side.
const AMELIE_NEW_PER_HOUR = 15, AMELIE_NEW_SHARED = 10, AMELIE_NEW_PER_TENANT = 5;
// This process's memory of each plan's last upstream call (≤ 60 s): lets several devices share one call and its answer.
const AMELIE_MEM = new Map();   // planId → {gen, callAt, flight: {promise, resolve} | null, res}
// `canTable`: Amelie says it can show the guest finder's link; `table`: the tick and whether Amelie has it (amelieTableOut).
const amelieOut = (am, rec, env) => (am && am.key) ? { connected: true, at: am.at || null, dead: !!am.dead, lastPullAt: am.lastPullAt || null,
    canTable: !!am.canTable, table: amelieTableOut(env, rec, am) }
  : { connected: false, at: null, dead: false, lastPullAt: null };
// New keys because a key leaked (the admin's reset, the couple's own new links, the venue's new couple link): an Amelie link
// connected with the OLD key (by === role; null = whoever) may be the leaker's own invitation, which would keep feeding names
// into the list — it goes too, and the access log says so. A link the venue connected survives the couple's new keys.
function amelieDropFor(rec, role, who) {   // → the connection dropped, so its table link can be taken down (amelieTableDrop), or null
  if (!rec.amelie || (role && rec.amelie.by !== role)) return null;
  const gone = rec.amelie; delete rec.amelie; addAudit(rec, who, "amelie_off"); return gone;
}
function amelieKeyOf(link) {   // the pasted link (or the bare key) → the key, or null
  if (typeof link !== "string" || link.length > 200) return null;
  const s = link.trim(), m = AMELIE_LINK.exec(s);
  return m ? m[1] : (AMELIE_KEY.test(s) ? s : null);
}
function amelieUrl(env) {   // tests / local dev only: AMELIE_API_URL may point at a mock ON THIS MACHINE; production sets none
  if (!env.AMELIE_API_URL) return AMELIE_URL;
  try { const u = new URL(env.AMELIE_API_URL); if (/^https?:$/.test(u.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return u.href; } catch (e) {}
  return null;   // anything else fails closed: a stray setting can never send a key somewhere else
}
// Whose budget a not-yet-accepted key uses: the customer's, never just the plan's.
function amelieTenant(rec, id) {
  const o = ownerOf(rec);
  if (o.type === "venue") return "v:" + o.venueId;
  if (rec.coupleId) return "c:" + rec.coupleId;
  return "p:" + (rec.rootId || id);   // a couple plan without a licence record: its extra plans (rootId) count with it
}
// The budget row meta:amelie-new = {tenant: [[time, slotId], …]}, only the last hour kept. Never holds a key.
function amelieSlots(o, now) {
  const out = Object.create(null);
  if (o && typeof o === "object" && !Array.isArray(o)) for (const k of Object.keys(o)) {
    const l = (Array.isArray(o[k]) ? o[k] : []).filter(e => Array.isArray(e) && typeof e[0] === "number" && now - e[0] < HOUR);
    if (l.length) out[k] = l;
  }
  return out;
}
const amSlotWait = (list, limit, now) => { const ts = list.map(e => e[0]).sort((a, b) => a - b); return amSecs(ts[Math.max(0, ts.length - limit)] + HOUR - now); };   // until one too many has aged out
// One atomic step: take a slot for this customer → {slot} | {wait: seconds}.
async function amelieReserve(env, tenant, now) {
  const slot = rnd(12);
  const r = await kvUpdate(env, "meta:amelie-new", cur => {
    const s = amelieSlots(cur, now), mine = s[tenant] || [], all = Object.values(s).flat();
    if (mine.length >= AMELIE_NEW_PER_TENANT) return { __res: { wait: amSlotWait(mine, AMELIE_NEW_PER_TENANT, now) } };
    const cap = mine.length ? AMELIE_NEW_SHARED : AMELIE_NEW_PER_HOUR;
    if (all.length >= cap) return { __res: { wait: amSlotWait(all, cap, now) } };
    s[tenant] = [...mine, [now, slot]];
    return { __obj: s, __res: { slot } };
  });
  return (r && r.res) || { wait: 60 };
}
async function amelieRelease(env, tenant, slot) {   // Amelie accepted the key: that call was not a failed one
  await kvUpdate(env, "meta:amelie-new", cur => {
    const s = amelieSlots(cur, Date.now());
    if (s[tenant]) { s[tenant] = s[tenant].filter(e => e[1] !== slot); if (!s[tenant].length) delete s[tenant]; }
    return { __obj: s };
  });
}
// The same rule as a guest-name save (PUT /plans/:id): nobody after the lock, the couple not while waiting / frozen.
async function amelieWritable(env, rec, id, a) {
  if (rec.template) return false;   // a venue's default space never has guests
  const L = await planLife(env, rec, id);
  return !L.locked && !(a.role === "couple" && couplePerms(a, L) === null);
}
// Only the fields of amelie-guests/1 reach the browser — nothing Amelie might add one day (never health data).
const amPrim = (v, strOnly) => typeof v === "string" ? v.slice(0, 500) : (!strOnly && ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean")) ? v : undefined;
function amPick(o, keys, strOnly) { const out = {}; if (o && typeof o === "object" && !Array.isArray(o)) for (const k of keys) { const v = amPrim(o[k], strOnly); if (v !== undefined) out[k] = v; } return out; }
const amObjs = a => (Array.isArray(a) ? a : []).filter(x => x && typeof x === "object" && !Array.isArray(x));
function amelieDoc(d) {
  if (!d || typeof d !== "object" || Array.isArray(d) || d.format !== "amelie-guests/1" || typeof d.version !== "string" || !AMELIE_VER.test(d.version) || !Array.isArray(d.importGuests)) return null;
  const inv = (d.invitation && typeof d.invitation === "object") ? d.invitation : {};
  return { ok: true, format: d.format, version: d.version, generated_at: amPrim(d.generated_at, true) ?? null,
    invitation: { names: amPick(inv.names, ["a", "b"], true), ...amPick(inv, ["date", "status", "rsvp_open"]) },
    options: amObjs(d.options).map(o => amPick(o, ["key", "label", "attending"], true)),
    totals: amPick(d.totals, ["parties", "answers", "people_yes", "people_ceremony", "people_unknown", "parties_no"]),
    parties: amObjs(d.parties).map(p => amPick(p, ["id", "name", "named", "count", "choice", "label", "attending", "people", "answers", "first_at", "updated_at"])),
    importGuests: amObjs(d.importGuests).map(g => amPick(g, ["name", "party", "status", "note", "srcId"], true)) };
}
function retryAfterSecs(h) {   // Retry-After: seconds or an HTTP date → 1 s … 1 day (60 s when missing or unreadable)
  const s = String(h == null ? "" : h).trim();
  let n = /^\d+$/.test(s) ? parseInt(s, 10) : Math.ceil((Date.parse(s) - Date.now()) / 1000);
  if (!Number.isFinite(n)) n = 60;
  return Math.max(1, Math.min(86400, n));
}
// One request to Amelie. No redirects, ~8 s for everything (headers AND body), the body counted as it streams and cut at
// 1 MB. → {kind: "res", status, b} (b: the body of a 200, 400 or 404, parsed, or undefined) | {kind: "busy", retryAfter} |
// {kind: "fail", why}.
async function amelieSend(env, url, payload) {
  if (!url) return { kind: "fail", why: "AMELIE_API_URL is not on this machine" };
  const go = typeof env.AMELIE_FETCH === "function" ? env.AMELIE_FETCH : fetch;   // AMELIE_FETCH: the tests' fake Amelie
  const ctrl = new AbortController(); let timer = null, reader = null;
  const readCapped = async r => {   // Content-Length is only a hint; the count is what decides
    if (+(r.headers.get("content-length") || 0) > AMELIE_MAX_BYTES) return null;
    if (!r.body) return "";
    reader = r.body.getReader(); const chunks = []; let n = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.byteLength; if (n > AMELIE_MAX_BYTES) return null; chunks.push(value); }
    const all = new Uint8Array(n); let o = 0; for (const c of chunks) { all.set(c, o); o += c.byteLength; }
    return new TextDecoder().decode(all);
  };
  const work = (async () => {
    let r;
    try {
      r = await go(url, { method: "POST", redirect: "manual", signal: ctrl.signal,
        headers: { "Content-Type": "application/json", "Accept": "application/json", "User-Agent": "TakeaSeat (+https://takeaseat.gr)" },
        body: JSON.stringify(payload) });
    } catch (e) { return { kind: "fail", why: ctrl.signal.aborted ? "timeout" : "network" }; }
    try {
      if (r.type === "opaqueredirect" || (r.status >= 300 && r.status < 400)) return { kind: "fail", why: "redirect" };
      if (r.status === 429) return { kind: "busy", retryAfter: retryAfterSecs(r.headers.get("retry-after")) };
      if (r.status !== 200 && r.status !== 400 && r.status !== 404) return { kind: "fail", why: "status " + r.status };
      const text = await readCapped(r);
      if (text === null) return { kind: "fail", why: "too large" };
      let b; try { b = JSON.parse(text); } catch (e) { b = undefined; }
      return { kind: "res", status: r.status, b };
    } catch (e) { return { kind: "fail", why: ctrl.signal.aborted ? "timeout" : "read" }; }
  })();
  const timeout = new Promise(res => { timer = setTimeout(() => res({ kind: "fail", why: "timeout" }), +env.AMELIE_TIMEOUT_MS || AMELIE_TIMEOUT); });
  try { return await Promise.race([work, timeout]); }
  finally { clearTimeout(timer); ctrl.abort(); if (reader) reader.cancel().catch(() => {}); }
}
// The pull: → {kind: "doc", doc, canTable} | {kind: "unchanged", version, canTable} | {kind: "gone"} | busy | fail.
async function amelieCall(env, key, since) {
  const x = await amelieSend(env, amelieUrl(env), since ? { token: key, since, format: "json" } : { token: key, format: "json" });
  if (x.kind !== "res") return x;
  const b = x.b;
  if (x.status === 400) return { kind: "fail", why: "status 400" };
  // 404 counts only as Amelie's own answer: a misrouted deploy's HTML 404 must never kill every connected plan
  if (x.status === 404) return (b && b.error === "not_found") ? { kind: "gone" } : { kind: "fail", why: "status 404" };
  if (b === undefined) return { kind: "fail", why: "bad json" };
  const canTable = !!(b && b.table_link === true);   // this Amelie can show the finder link (the tick appears only then)
  if (b && b.unchanged === true && typeof b.version === "string" && AMELIE_VER.test(b.version)) return { kind: "unchanged", version: b.version, canTable };
  const doc = amelieDoc(b);
  return doc ? { kind: "doc", doc, canTable } : { kind: "fail", why: "not amelie-guests/1" };
}
const amSecs = ms => Math.max(1, Math.ceil(ms / 1000));
const amelieBusy = s => json({ error: "amelie_busy", retryAfter: s }, 429, { "Retry-After": String(s) });
function amelieReply(res, since) {
  const canTable = !!res.canTable;
  if (res.kind === "doc") return (since && since === res.doc.version) ? json({ unchanged: true, version: since, canTable }) : json({ doc: res.doc, canTable });
  if (res.kind === "unchanged") return json({ unchanged: true, version: res.version, canTable });
  if (res.kind === "gone") return json({ error: "amelie_gone" }, 404);
  if (res.kind === "busy") return amelieBusy(res.retryAfter);
  if (res.kind === "none") return json({ error: "not_connected" }, 412);
  return json({ error: "amelie_unreachable" }, 502);
}
// Inside the minute after an upstream call: answer from what the server knows, never from Amelie.
async function amelieFromWindow(id, am, since) {
  const mem = AMELIE_MEM.get(id);
  const res = (mem && mem.gen === am.at && mem.callAt === am.callAt) ? (mem.flight ? await mem.flight.promise : mem.res) : null;   // a call still running: wait for its answer
  if (res && (res.kind === "doc" || res.kind === "gone" || res.kind === "busy" || res.kind === "none")) return amelieReply(res, since);
  const known = (res && res.kind === "unchanged") ? res.version : am.lastVersion;   // the newest version Amelie confirmed
  if (since && since === known) return json({ unchanged: true, version: since, canTable: !!am.canTable });
  if (res && res.kind === "fail") return json({ error: "amelie_unreachable" }, 502);   // Amelie just failed — not asked again this minute
  return amelieBusy(amSecs(am.callAt + AMELIE_WINDOW - Date.now()));   // this device needs the list, which only a new call brings
}
async function ameliePull(env, id, since) {
  const now = Date.now();
  for (const [k, e] of AMELIE_MEM) if (!e.flight && (now - e.callAt >= AMELIE_WINDOW || AMELIE_MEM.size > 500)) AMELIE_MEM.delete(k);
  // Decide and reserve in one atomic step: whoever gets here first in a minute calls Amelie; everyone else is answered.
  const r = await kvUpdate(env, "plan:" + id, cur => {
    const am = cur && cur.amelie;
    if (!am || !am.key) return { __res: { out: "not_connected" } };
    if (am.dead) return { __res: { out: "gone" } };
    if (am.retryAt && now < am.retryAt) return { __res: { out: "busy", s: amSecs(am.retryAt - now) } };
    if (am.callAt && now - am.callAt < AMELIE_WINDOW) return { __res: { out: "window", am } };
    am.callAt = now;
    let resolve; const flight = { promise: new Promise(ok => { resolve = ok; }), resolve: v => resolve(v) };
    AMELIE_MEM.set(id, { gen: am.at, callAt: now, flight, res: null });
    return { __obj: cur, __res: { out: "call", key: am.key, ok: !!am.ok, flight, tenant: amelieTenant(cur, id) } };
  });
  const d = (r && r.res) || { out: "not_connected" };
  if (d.out === "not_connected") return json({ error: "not_connected" }, 412);
  if (d.out === "gone") return json({ error: "amelie_gone" }, 404);
  if (d.out === "busy") return amelieBusy(d.s);
  if (d.out === "window") return amelieFromWindow(id, d.am, since);
  let got = { kind: "fail", why: "error" }, res = got, held = null;
  try {
    if (!d.ok) {   // Amelie has never accepted this key: it may be a typo or long dead — it needs a slot of the hourly budget
      held = await amelieReserve(env, d.tenant, now);
      if (held.wait) { res = got = { kind: "busy", retryAfter: held.wait, budget: true }; held = null; }   // not asked; told when to try again
    }
    if (!got.budget) {
      res = got = await amelieCall(env, d.key, since);
      if (held && (got.kind === "doc" || got.kind === "unchanged")) { const h = held; held = null; await amelieRelease(env, d.tenant, h.slot); }
      const w = await kvUpdate(env, "plan:" + id, cur => {
        const am = cur && cur.amelie;
        if (!am || !am.key) return { __res: "removed" };
        if (am.key !== d.key) return { __res: "replaced" };   // nothing Amelie said about the old link may land on the new one
        const t = Date.now();
        if (got.kind === "doc" || got.kind === "unchanged") { am.ok = true; am.lastPullAt = t; am.lastVersion = got.kind === "doc" ? got.doc.version : got.version; am.retryAt = null; am.canTable = !!got.canTable; }
        else if (got.kind === "gone") { am.dead = true; am.deadAt = t; }
        else if (got.kind === "busy") am.retryAt = t + got.retryAfter * 1000;
        else return { __res: "ok" };
        return { __obj: cur, __res: "ok" };   // `updated` never moves: this is not a change to the plan
      });
      // Disconnected while Amelie answered → not connected; a new link pasted meanwhile → "ask again now" (it has its own minute).
      if (w && w.res === "removed") res = { kind: "none" }; else if (w && w.res === "replaced") res = { kind: "busy", retryAfter: 1 };
      else if ((got.kind === "doc" || got.kind === "unchanged") && w && w.obj && w.obj.amelie && w.obj.amelie.table) later(env, amelieTableSync(env, id));   // a table link still to send or take down goes now
    }
  } catch (e) { console.error("amelie: pull error " + ((e && e.name) || "")); }
  finally {
    const mem = AMELIE_MEM.get(id);
    if (mem && mem.flight === d.flight) { mem.flight = null; mem.res = res; }
    d.flight.resolve(res);
  }
  if (got.budget) console.log("amelie: a link Amelie has not accepted yet waits for the hourly budget (" + got.retryAfter + " s)");
  else if (got.kind === "fail") console.error("amelie: pull failed (" + got.why + ")");
  else if (got.kind === "gone") console.log("amelie: a link was revoked on Amelie" + (res === got ? " — marked, never called again" : ""));
  else if (got.kind === "busy") console.log("amelie: Amelie asked to wait " + got.retryAfter + " s");
  return amelieReply(res, since);
}

// ---- the guest finder's link on the Amelie invitation («Βρείτε το τραπέζι σας»; docs/decisions/amelie-table.md, B) ----
// Ticked once in the finder panel; the server keeps Amelie right: the finder link of this plan while the tick and the
// finder are on, "" (Amelie takes its button down) otherwise: after a new code, a switch off, an untick, a disconnect, a
// trashed event. The one thing ever written, with the key that reads the answers: POST <the guests address>/table
// {token, link}. Amelie takes only a takeaseat.gr/trapezi.html#… link, and says in its answers that it can (table_link).
// rec.amelie.table = {on, sent, unsure, refused, hour, n}. The link never goes into a log line or an API answer.
// unsure: a write is on its way, or its answer was lost, so Amelie may show something other than `sent`: the next write
// goes whatever `sent` says, and a connection that ends still takes the button down.
const AMELIE_TABLE_PER_HOUR = 20;   // writes per plan: a tick toggled in a loop cannot eat Amelie's 120 calls an hour
const AMELIE_TABLE_Q = new Map();   // planId → the end of its queue: one write at a time, in the order asked
// Work that outlives the answer (nobody waits on amelie.gr, not even the server's queue). env.AFTER: the tests' way to wait.
const later = (env, p) => { if (typeof env.AFTER === "function") env.AFTER(p); };
const amelieTableWant = (env, rec) => {
  const am = rec && rec.amelie, f = rec && rec.find;
  return (am && am.table && am.table.on && !rec.deletedAt && f && f.on && f.key) ? baseUrl(env) + "/trapezi.html#" + f.key : "";
};
// For the planner: off · removing (unticked, Amelie still has it) · sent · pending (tried again by itself) · refused · waiting (the finder is off).
function amelieTableOut(env, rec, am) {
  const t = am.table || {};
  if (!t.on) return { on: false, state: t.sent || t.unsure ? "removing" : "off" };
  const want = amelieTableWant(env, rec);
  return { on: true, state: !want ? "waiting" : t.sent === want && !t.unsure ? "sent" : t.refused === want ? "refused" : "pending" };
}
// → {kind: "ok"} | {kind: "refused"} | {kind: "busy", retryAfter} | {kind: "fail", why}
async function amelieTableCall(env, key, link) {
  let url = amelieUrl(env);
  if (url) { const u = new URL(url); u.pathname = u.pathname.replace(/\/*$/, "/table"); url = u.href; }
  const x = await amelieSend(env, url, { token: key, link });
  if (x.kind !== "res") return x;
  if (x.status === 200) return (x.b && x.b.ok === true) ? { kind: "ok" } : { kind: "fail", why: "bad answer" };
  return { kind: "refused" };   // 400, or 404 (a revoked key, or an Amelie without this address): not asked again with this link
}
function amelieInTurn(id, job) {
  const p = (AMELIE_TABLE_Q.get(id) || Promise.resolve()).then(job).catch(e => console.error("amelie: table link error " + ((e && e.name) || "")));
  AMELIE_TABLE_Q.set(id, p);
  p.then(() => { if (AMELIE_TABLE_Q.get(id) === p) AMELIE_TABLE_Q.delete(id); });
  return p;
}
// Make Amelie match the plan (see above). Resolves when Amelie has been told, or could not be: then the next pull, change
// or hourly sweep tries again.
const amelieTableSync = (env, id) => amelieInTurn(id, async () => {
  for (let pass = 0; pass < 3; pass++) {   // the wish may move while a write is on its way: look again
    const d = (await kvUpdate(env, "plan:" + id, cur => {
      const am = cur && cur.amelie, t = am && am.table;
      if (!t || !am.key || am.dead || !am.canTable) return { __res: null };
      const want = amelieTableWant(env, cur), hour = Math.floor(Date.now() / HOUR), was = !!t.unsure;
      // Nothing new to say, or a link Amelie refused: not asked again. A refused take-down is not dropped like that (its
      // button may still be up): it is tried again once the hour has turned.
      if ((!was && want === (t.sent || "")) || (want === t.refused && (want || t.hour === hour))) return { __res: null };
      if (t.hour === hour && t.n >= AMELIE_TABLE_PER_HOUR) return { __res: null };
      t.n = t.hour === hour ? t.n + 1 : 1; t.hour = hour; t.unsure = true;
      return { __obj: cur, __res: { key: am.key, want, was } };
    })).res;
    if (!d) return;
    const got = await amelieTableCall(env, d.key, d.want);
    await kvUpdate(env, "plan:" + id, cur => {
      const am = cur && cur.amelie, t = am && am.table;
      if (!t || am.key !== d.key) return null;   // another link now: whoever replaced it takes this one down
      if (got.kind === "ok") { t.sent = d.want; delete t.refused; delete t.unsure; return cur; }
      if (got.kind === "refused") t.refused = d.want;
      if (got.kind !== "fail" && !d.was) delete t.unsure;   // refused or asked to wait: Amelie changed nothing
      return cur;
    });
    if (got.kind !== "ok") { console.log("amelie: a table link waits (" + got.kind + (got.why ? ", " + got.why : "") + ")"); return; }
  }
});
// The connection is ending (disconnect, a new link, new keys, a purged plan): take the button down with the key it was sent
// with. One try — the key is forgotten either way.
function amelieTableDrop(env, id, am) {
  if (!am || !am.key || am.dead || !am.table || !(am.table.sent || am.table.unsure)) return;
  later(env, amelieInTurn(id, async () => {
    const got = await amelieTableCall(env, am.key, "");
    if (got.kind !== "ok") console.log("amelie: a table link could not be taken down (" + got.kind + ")");
  }));
}

// ---- the guest finder: the QR on the door list («βρες το τραπέζι σου») ----
// The only public, unauthenticated read of guest data in the product. It answers ONE line to someone who already knows the
// name they are looking for — never the list. Every other key (editKey, readKey, venueKey) opens the whole plan; this one
// must not, so it is its own credential and nothing else.
//   · rec.find = {key, on, at, by, rotatedAt} lives on the plan RECORD, never in the plan JSON (view links read that).
//   · find:<key> → {id, day, n} is the only way from a token to a plan, and holds the token's daily cap, so the rule
//     survives a move back to Cloudflare (where server.mjs's per-IP limiters would not exist).
//   · The guest's page keeps the token in the URL FRAGMENT, so it never reaches us in a URL, a Referer or an access log —
//     hence the POST body, and a token in the query string is refused outright.
//   · Nothing a guest types is stored or logged: not the query, not a name, not a match. This code writes no log line.
//   · Off by default; only the plan's own writers switch it on, and rotating the key stops every QR already printed.
//   · It outlives the lock: the plan goes view-only at 00:00 the day after the wedding, the door list answers to the end
//     of its window (2 days after). A locked plan takes no NEW door list, but switching the running one off always works.
const FIND_KEY_LEN = 26, FIND_TOKEN = /^[A-Za-z0-9]{22,64}$/;
const FIND_BEFORE_DAYS = 7, FIND_AFTER_DAYS = 2;   // 00:00 Athens 7 days before the wedding → 23:59 Athens 2 days after it
const FIND_MAX = 5, FIND_Q_MAX = 40, FIND_Q_MIN = 3, FIND_PER_TOKEN_DAY = 1500;
const findOut = f => (f && f.key) ? { on: !!f.on, key: f.key, at: f.at || null, rotatedAt: f.rotatedAt || null }
  : { on: false, key: null, at: null, rotatedAt: null };
// Case- and accent-insensitive, the way the planner's own search is, plus the final sigma (ΠΑΠΠΑΣ = παππάς) and runs of
// spaces. Dialytika go with the other marks, so ΝΑΪΜ is found by «ναιμ».
const findFold = s => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/ς/g, "σ").replace(/\s+/g, " ").trim();
const findResetSecs = () => Math.max(1, Math.ceil((athensMidnight(addDays(todayAthens(), 1)) - Date.now()) / 1000));
// When the door list is over for good: 00:00 Athens the day AFTER the last day it answers. The lock does NOT end it —
// the plan becomes view-only at 00:00 the day after the wedding, but the reception is still going and the guests are
// still arriving, so the finder (a read, never a write) outlives it by the two days the window promises. A plan with no
// date has no window at all; it loses its key when it locks. A purged plan has no record left, so it answers nothing.
const findEndsAt = L => (L && L.weddingDate) ? athensMidnight(addDays(L.weddingDate, FIND_AFTER_DAYS + 1)) : ((L && L.lockAt) || 0);
function findOpen(L) {
  if (!L || !L.weddingDate) return false;
  const now = Date.now();
  return now >= athensMidnight(addDays(L.weddingDate, -FIND_BEFORE_DAYS)) && now < findEndsAt(L);
}
// The guest's own line and nothing else: the name as the plan displays it and the label of their table (null = no seat yet).
// Never a note, a status, an invitation, a group, a seat index, an id, another guest, or any count but "too many".
// `coming` leaves out whoever is marked «ακυρώθηκε» (the finder); the door list keeps them, marked, for the staff.
// `households` (the finder): an Amelie answer for six names one person and «(συνοδός 1…5)». A companion is found by that one
// name and counted with it (findHouseholds), or a family of six would always be «too many»; the word «συνοδός» itself finds
// nobody, or it would name every family. The door list keeps them one by one: each person arrives.
const FIND_COMPANION = /^(.*\S) ?\(συνοδοσ(?: \d+)?\)$/;   // on the folded name
function findMatches(plan, q, coming, households) {
  const guests = (plan && plan.guests && typeof plan.guests === "object" && !Array.isArray(plan.guests)) ? plan.guests : {};
  const seat = new Map();   // guest id → the label of the table they sit at
  for (const t of (plan && Array.isArray(plan.tables) ? plan.tables : [])) {
    if (!t || typeof t !== "object") continue;
    const label = String(t.label == null ? "" : t.label).slice(0, 60).trim() || null;
    for (const g of (Array.isArray(t.seats) ? t.seats : [])) if (g && !seat.has(String(g))) seat.set(String(g), label);
  }
  const out = [];
  for (const id of Object.keys(guests)) {
    const g = guests[id];
    if (coming && isCut(g)) continue;
    const name = String(((g && typeof g === "object") ? g.name : g) ?? "").trim();
    const f = findFold(name);
    if (!name || !f) continue;
    const companion = households ? FIND_COMPANION.exec(f) : null, s = companion ? companion[1] : f;   // what the query is looked for in
    let rank = -1, at = 0;                                   // prefix on the whole name first, then on a word, then anywhere
    if (s.startsWith(q)) rank = 0;
    else {
      const i = s.split(" ").findIndex(w => w.startsWith(q));
      if (i >= 0) { rank = 1; at = i; }
      else { const p = s.indexOf(q); if (p >= 0) { rank = 2; at = p; } }
    }
    if (rank < 0) continue;
    const hit = { rank, at, id, name: name.slice(0, 120), table: seat.has(id) ? seat.get(id) : null };   // the id is for the door list only; the finder's answer never carries it
    if (households) {
      // The household: Amelie's (srcId «amelie:<household>:<k>»; its first position is the person who answered), else the name.
      const a = /^amelie:([^:]+):(\d+)$/.exec(g && typeof g.srcId === "string" ? g.srcId : "");
      hit.companion = !!companion; hit.home = (a && (companion || a[2] === "1")) ? "a:" + a[1] : "n:" + s;
    }
    out.push(hit);
  }
  out.sort((a, b) => a.rank - b.rank || a.at - b.at || a.name.length - b.name.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}
// One line for each household that has companion lines among the hits, with its table or tables; everyone else as before.
function findHouseholds(hits) {
  const homes = new Set(hits.filter(h => h.companion).map(h => h.home)), at = new Map(), out = [];
  for (const h of hits) {   // ranked already: a household takes the place of its best hit
    if (!homes.has(h.home)) { out.push({ name: h.name, tables: h.table ? [h.table] : [] }); continue; }
    let e = at.get(h.home);
    if (!e) { at.set(h.home, e = { name: h.name.replace(/\s*\([^()]*\)$/, ""), tables: [], head: false }); out.push(e); }
    if (!h.companion && !e.head) { e.name = h.name; e.head = true; }
    if (h.table && !e.tables.includes(h.table)) e.tables.push(h.table);
  }
  return out.map(e => ({ name: e.name, table: e.tables.length ? e.tables.sort((a, b) => a.localeCompare(b, "el", { numeric: true })).join(", ") : null,
    ...(e.tables.length > 1 ? { tables: e.tables } : {}) }));
}

// One lookup, for the guest at the door and for the owner's finder tester. `probe` (the tester) resolves the token and
// answers exactly the same way, but spends none of the token's 1,500 a day — testing a customer's QR must not eat the
// budget their guests will need that evening. `why` and `window` are for the tester only; the guest is handed `body`
// and nothing else, so no public answer ever says which of the three reasons made it a 404.
async function findLookup(env, token, raw, probe) {
  const q = findFold((typeof raw === "string" ? raw : "").slice(0, FIND_Q_MAX));   // only a typed string is a query
  if (q.length < FIND_Q_MIN) return { status: 400, body: { error: "too_short" }, why: "too_short" };
  token = typeof token === "string" ? token.trim() : "";
  if (!FIND_TOKEN.test(token)) return { status: 404, body: { error: "not_found" }, why: "bad_token" };   // unknown, rotated, switched off: one answer for all three
  const day = todayAthens();
  let d;
  if (probe) {
    const cur = safeParse(await env.PLANS.get("find:" + token));
    const n = (cur && cur.day === day) ? (cur.n || 0) : 0;
    d = (!cur || !cur.id) ? { miss: true } : (n >= FIND_PER_TOKEN_DAY ? { over: true } : { id: String(cur.id), spent: n });
  } else {
    // Resolve the token and spend one of its 1,500 lookups a day in a single atomic step. An unknown token writes nothing.
    const idx = await kvUpdate(env, "find:" + token, cur => {
      if (!cur || typeof cur !== "object" || !cur.id) return { __res: { miss: true } };
      const n = (cur.day === day ? (cur.n || 0) : 0) + 1;
      if (n > FIND_PER_TOKEN_DAY) return { __res: { over: true } };
      cur.day = day; cur.n = n;
      return { __obj: cur, __res: { id: String(cur.id), spent: n } };
    });
    d = (idx && idx.res) || { miss: true };
  }
  if (d.miss) return { status: 404, body: { error: "not_found" }, why: "unknown_token" };
  if (d.over) { const s = findResetSecs(); return { status: 429, body: { error: "busy", retryAfter: s }, headers: { "Retry-After": String(s) }, why: "token_cap" }; }
  const rec = safeParse(await env.PLANS.get("plan:" + d.id));
  if (!rec || rec.deletedAt || !rec.find || !rec.find.on || !eq(rec.find.key, token))
    return { status: 404, body: { error: "not_found" },
      why: !rec ? "plan_gone" : rec.deletedAt ? "plan_deleted" : !rec.find ? "never_on" : !rec.find.on ? "switched_off" : "rotated" };
  const L = await planLife(env, rec, d.id);
  const win = findWindow(L, rec, d.spent);
  // The kind rides along with every answer this token gets, «closed» included: the page says «πριν τον γάμο» or
  // «πριν τη βάπτιση», and it tells the holder of this QR nothing the open answer would not already tell them.
  const ev = kindOf(rec);
  if (!findOpen(L)) return { status: 403, body: { error: "closed", kind: ev }, why: Date.now() < (win.opensAt || 0) ? "too_early" : "too_late", window: win, planId: d.id };
  const hits = findHouseholds(findMatches(rec.plan, q, true, true));
  // Too many: a count and no names at all — the guest types more of their name rather than being handed a list.
  // The wedding's name and date ride along, as they do on every other answer: at 300 guests «too many» is the
  // commonest FIRST answer a guest gets, and that answer has to be able to show them they scanned the right
  // wedding's QR before it asks them to type more. It gives nothing away that this token could not already read
  // — a query matching nobody returns the same two fields.
  if (hits.length > FIND_MAX) return { status: 200, body: { ok: true, tooMany: true, count: hits.length, event: String(rec.name || ""), kind: ev, date: L.weddingDate }, why: "too_many", window: win, planId: d.id };
  return { status: 200, body: { ok: true, event: String(rec.name || ""), kind: ev, date: L.weddingDate, matches: hits },
    why: hits.length ? "match" : "no_match", window: win, planId: d.id };
}
// When the door list answers, and how much of today's budget this token has spent. Never the key itself.
const findWindow = (L, rec, spent) => ({
  weddingDate: L ? L.weddingDate : null,
  opensAt: (L && L.weddingDate) ? athensMidnight(addDays(L.weddingDate, -FIND_BEFORE_DAYS)) : null,
  closesAt: findEndsAt(L) || null,
  open: findOpen(L),
  on: !!(rec && rec.find && rec.find.on),
  since: (rec && rec.find && rec.find.at) || null,
  rotatedAt: (rec && rec.find && rec.find.rotatedAt) || null,
  spentToday: spent == null ? null : spent, perDay: FIND_PER_TOKEN_DAY,
});
// A pasted «βρες το τραπέζι σου» link (the token lives in the fragment) or the bare key → the key, or "".
function findTokenOf(s) {
  let t = String(s == null ? "" : s).trim();
  const h = t.lastIndexOf("#"); if (h >= 0) t = t.slice(h + 1);
  t = t.trim();
  return FIND_TOKEN.test(t) ? t : "";
}

// ---- the door list («Είσοδος»): who has arrived, marked at the entrance of a COMPANY event ----
// The staff at the door hold their own link (eisodos.html#<key>), never the plan's edit link: it can look a guest up and
// mark them arrived, and nothing else. It works on the day of the event only, until 12:00 the next day.
//   · rec.door = {key, on, at, by, rotatedAt} on the plan RECORD, like rec.find; door:<key> → {id, day, n} is the way in.
//   · The arrivals live in their own row, arr:<planId> = {g: {guestId: ms}}, NEVER in the plan: three phones at the door
//     and a laptop moving seats would otherwise overwrite each other (a plan save replaces the whole plan). Each tap is
//     one atomic update of that one row.
//   · Arrivals are erased with the door key at the end of the window (lifecycleSweep), and with the plan (purgePlan).
//   · Company events only (kindOf(rec) === "company"); a plan whose kind changes away stops answering.
const DOOR_MAX = 8, DOOR_Q_MIN = 2, DOOR_PER_TOKEN_DAY = 20000, DOOR_AFTER_HOURS = 12;
const doorOut = findOut;   // the same four fields as the finder's
const doorOpensAt = L => (L && L.weddingDate) ? athensMidnight(L.weddingDate) : null;
const doorEndsAt = L => (L && L.weddingDate) ? athensMidnight(addDays(L.weddingDate, 1)) + DOOR_AFTER_HOURS * 3600000 : ((L && L.lockAt) || 0);
function doorOpen(L) { const a = doorOpensAt(L); return !!a && Date.now() >= a && Date.now() < doorEndsAt(L); }
const doorWindow = L => ({ weddingDate: L ? L.weddingDate : null, opensAt: doorOpensAt(L), closesAt: doorEndsAt(L) || null, open: doorOpen(L) });
const arrOf = row => (row && row.g && typeof row.g === "object" && !Array.isArray(row.g)) ? row.g : {};
// Who is expected (every guest but those who said no) and how many of THEM are marked. A mark for a guest since deleted
// from the plan is not counted, and never shown.
function doorCounts(plan, marks) {
  const guests = (plan && plan.guests && typeof plan.guests === "object" && !Array.isArray(plan.guests)) ? plan.guests : {};
  let total = 0, arrived = 0;
  for (const [id, g] of Object.entries(guests)) {
    const cut = !!(g && typeof g === "object" && g.status === "cut");
    if (!cut) total++;
    if (marks[id]) arrived++;
  }
  return { arrived, total };
}
// Resolve a door token: spend one of its daily calls, check the switch, the kind and the window. One answer (404) for
// unknown, rotated, switched off and gone; 403 closed carries the window so the page can say when it opens.
async function doorResolve(env, raw) {
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!FIND_TOKEN.test(token)) return { status: 404, body: { error: "not_found" } };
  const day = todayAthens();
  const idx = await kvUpdate(env, "door:" + token, cur => {
    if (!cur || typeof cur !== "object" || !cur.id) return { __res: { miss: true } };
    const n = (cur.day === day ? (cur.n || 0) : 0) + 1;
    if (n > DOOR_PER_TOKEN_DAY) return { __res: { over: true } };
    cur.day = day; cur.n = n;
    return { __obj: cur, __res: { id: String(cur.id) } };
  });
  const d = (idx && idx.res) || { miss: true };
  if (d.miss) return { status: 404, body: { error: "not_found" } };
  if (d.over) { const s = findResetSecs(); return { status: 429, body: { error: "busy", retryAfter: s }, headers: { "Retry-After": String(s) } }; }
  const rec = safeParse(await env.PLANS.get("plan:" + d.id));
  if (!rec || rec.deletedAt || rec.template || !rec.door || !rec.door.on || !eq(rec.door.key, token) || kindOf(rec) !== "company")
    return { status: 404, body: { error: "not_found" } };
  const L = await planLife(env, rec, d.id);
  const w = doorWindow(L);
  if (!w.open) return { status: 403, body: { error: "closed", event: String(rec.name || ""), date: L.weddingDate, opensAt: w.opensAt, closesAt: w.closesAt } };
  return { id: d.id, rec, L, w };
}
async function doorLookup(env, b) {
  const r = await doorResolve(env, b.token);
  if (!r.rec) return r;
  const marks = arrOf(safeParse(await env.PLANS.get("arr:" + r.id)));
  const base = { ok: true, event: String(r.rec.name || ""), date: r.L.weddingDate, closesAt: r.w.closesAt, ...doorCounts(r.rec.plan, marks) };
  const q = findFold((typeof b.q === "string" ? b.q : "").slice(0, FIND_Q_MAX));
  if (q.length < DOOR_Q_MIN) return { status: 200, body: base };   // no query: the counter only
  const guests = (r.rec.plan && r.rec.plan.guests) || {};
  const hits = findMatches(r.rec.plan, q);
  if (hits.length > DOOR_MAX) return { status: 200, body: { ...base, tooMany: true, count: hits.length } };
  return { status: 200, body: { ...base, matches: hits.map(h => ({ id: h.id, name: h.name, table: h.table, at: marks[h.id] || null,
    ...((guests[h.id] && guests[h.id].status === "cut") ? { cut: true } : {}) })) } };
}
async function doorMark(env, b) {
  if (typeof b.on !== "boolean" || typeof b.guest !== "string" || !b.guest || b.guest.length > 64) return { status: 400, body: { error: "bad_request" } };
  const r = await doorResolve(env, b.token);
  if (!r.rec) return r;
  const guests = (r.rec.plan && r.rec.plan.guests) || {};
  if (!Object.prototype.hasOwnProperty.call(guests, b.guest)) return { status: 404, body: { error: "no_guest" } };
  const now = Date.now();
  const u = await kvUpdate(env, "arr:" + r.id, cur => {
    const g = { ...arrOf(cur) };
    if (b.on) { if (g[b.guest]) return { __res: g }; g[b.guest] = now; }   // a second tap keeps the first time
    else { if (!g[b.guest]) return { __res: g }; delete g[b.guest]; }
    return { __obj: { g }, __res: g };
  });
  const marks = (u && u.res) || {};
  return { status: 200, body: { ok: true, guest: b.guest, at: marks[b.guest] || null, ...doorCounts(r.rec.plan, marks) } };
}

// ======================= Εργαλεία (admin console) =======================
// Three things the owner used to need a shell for: a wedding to play with, one card per customer, and the numbers he is
// asked for on the phone. All of it sits behind the owner key (the admin block checks it before any of this runs).
//
// The line none of it crosses: the admin never sees INSIDE a couple's plan. The cards below carry state and metadata —
// dates, phases, who was mailed, the access log's role codes — and never a guest name, a table or a count of either.
// They also never carry the finder's key: handing the owner that key would turn the finder tester into a way to read a
// couple's guest list, which is the one thing this product promises he cannot do.

const TEST_VENUE_ID = "tasdokimi0";          // one test venue, at a constant id in the shape of a real one
const TEST_MARK = "ΔΟΚΙΜΗ";
const TEST_VENUE_NAME = TEST_MARK + " — δοκιμαστικός χώρος";
const TEST_DAYS_AHEAD = 3;                   // inside every window: the room is open, the door list answers, the lock is still ahead
const isTest = x => !!(x && x.test === true);
// Test data is marked on the RECORD (test: true) and in the name. `test` is never read from a request body anywhere in
// this file — the only two sources are the admin tools below and the TEST VENUE'S OWN record (a wedding or template
// made from its console inherits the flag). So no customer record can ever acquire it, the delete refuses anything
// without it, and the listing of test data believes the flag rather than which venue a record happens to sit in.

const TEST_MEN = ["Γιώργος", "Νίκος", "Δημήτρης", "Κώστας", "Γιάννης", "Βασίλης", "Παναγιώτης", "Θανάσης", "Στέλιος", "Αντώνης", "Μιχάλης", "Σπύρος", "Λευτέρης", "Χρήστος", "Αλέξανδρος"];
const TEST_WOMEN = ["Μαρία", "Ελένη", "Κατερίνα", "Σοφία", "Δήμητρα", "Αγγελική", "Ιωάννα", "Βασιλική", "Χριστίνα", "Ευαγγελία", "Αναστασία", "Παρασκευή", "Ζωή", "Ειρήνη", "Αθηνά"];
const TEST_SUR = [["Παπαδόπουλος", "Παπαδοπούλου"], ["Γεωργίου", "Γεωργίου"], ["Νικολάου", "Νικολάου"], ["Δημητρίου", "Δημητρίου"],
  ["Αντωνίου", "Αντωνίου"], ["Βασιλείου", "Βασιλείου"], ["Ιωάννου", "Ιωάννου"], ["Οικονόμου", "Οικονόμου"],
  ["Παπαγεωργίου", "Παπαγεωργίου"], ["Μακρής", "Μακρή"], ["Καραγιάννης", "Καραγιάννη"], ["Σταματίου", "Σταματίου"],
  ["Αθανασίου", "Αθανασίου"], ["Λαμπρόπουλος", "Λαμπροπούλου"], ["Χατζής", "Χατζή"], ["Ανδρέου", "Ανδρέου"],
  ["Μιχαηλίδης", "Μιχαηλίδου"], ["Σαμαράς", "Σαμαρά"], ["Βλάχος", "Βλάχου"], ["Ρούσσος", "Ρούσσου"]];
// The Greek starter words of each kind, taken from the one table that already holds them, so a test plan can never
// drift from what the planner actually writes. STARTER_WORDS[0] is Greek.
const TEST_WORDS = STARTER_WORDS[0];
const TEST_COLORS = ["#e26d8a", "#4a90d9", "#3aa657", "#e0a030"];
const TEST_POS = [[450, 250], [750, 250], [1050, 250], [1350, 250], [450, 540], [750, 540], [1050, 540], [1350, 540]];   // the planner's own 4×2 starter
// Math.random lives here and nowhere else in this file: these pick names for a demo wedding, never a credential (rnd()).
const tpick = a => a[Math.floor(Math.random() * a.length)];
const testGuestName = (k, woman) => (woman ? TEST_WOMEN[k % TEST_WOMEN.length] : TEST_MEN[k % TEST_MEN.length]) + " " + TEST_SUR[k % TEST_SUR.length][woman ? 1 : 0];

// 60 guests on 8 round tables + the head table: 4 invitations, 54 seated, 4 still without a seat, a few «πιθανόν»
// and a few notes — the same shape a real plan has, so everything in the planner has something to show.
function testWeddingPlan(a1, a2, kind) {   // a wedding: the couple; a baptism: the parents; a party: the host
  const tables = TEST_POS.map((p, i) => ({ id: 1001 + i, label: String(i + 1), shape: "round", x: p[0], y: p[1], capacity: 10, seats: Array(10).fill(null) }));
  const ev = normKind(kind), bap = ev === "baptism";
  tables.push({ id: 2000, label: TEST_WORDS[ev].head, shape: "head", x: 900, y: 1110, capacity: 10, seats: Array(10).fill(null) });
  const groups = TEST_WORDS[ev].groups.map((n, i) => ({ id: "grp" + (i + 1), name: n, color: TEST_COLORS[i] }));
  const features = [
    { id: "f-ent", kind: "label", x: 900, y: 60, w: 190, h: 28, label: "Είσοδος καλεσμένων" },
    { id: "f-kiosk", kind: "prop", x: 1500, y: 66, w: 150, h: 64, label: "Ποτό υποδοχής", icon: "🍹" },
    { id: "f-floor", kind: "zone", x: 900, y: 860, w: 460, h: 340, label: "Πίστα χορού", material: "parquet" },
    { id: "f-dj", kind: "marker", x: 1190, y: 860, w: 78, h: 34, label: "DJ" },
  ];
  const gid = n => "tg" + n, guests = {}, parties = [];
  guests[gid(1)] = { name: a1, groupId: "grp1", status: "confirmed" };
  guests[gid(2)] = { name: a2, groupId: "grp2", status: "confirmed" };
  tables[8].seats[4] = gid(1); tables[8].seats[5] = gid(2);
  for (let k = 0; k < 58; k++) {
    const g = { name: testGuestName(k, k % 2 === 1), groupId: "grp" + ((k % 4) + 1), status: k % 9 === 4 ? "probable" : "confirmed" };
    if (k === 6) g.note = "Χορτοφάγος";
    if (k === 17) g.note = "Αλλεργία στα θαλασσινά";
    if (k === 31) g.note = "Παιδικό μενού";
    guests[gid(k + 3)] = g;
  }
  for (let p = 0; p < 4; p++) {   // four invitations of three, so the invitations panel is not empty
    const first = 3 + p * 3, party = { id: "pty" + (p + 1), name: "Οικογένεια " + guests[gid(first)].name.split(" ").pop() };
    parties.push(party);
    for (let j = 0; j < 3; j++) guests[gid(first + j)].partyId = party.id;
  }
  let n = 3;
  for (const t of tables.slice(0, 8)) for (let s = 0; s < 7 && n <= 56; s++, n++) t.seats[s] = gid(n);   // 54 seated; tg57…tg60 wait
  return { _uid: 2100, tables, guests, groups, parties, activeGroupId: null, features,
    seatFontScale: 1, tableFontScale: 1, nameMode: "full", stage: { w: 1800, h: 1220 }, stageMaterial: "grass", layoutVersion: 5 };
}
// The one test venue. A record already sitting at that id that is NOT flagged is never touched or overwritten.
async function ensureTestVenue(env) {
  const cur = safeParse(await env.PLANS.get("venue:" + TEST_VENUE_ID));
  if (cur) return isTest(cur) ? cur : null;
  const v = { id: TEST_VENUE_ID, name: TEST_VENUE_NAME, contact: "", notes: "Φτιάχνεται από τα «Εργαλεία» του admin. Ό,τι υπάρχει εδώ είναι δοκιμαστικό.",
    email: "", lang: "el", key: TEST_VENUE_ID + "." + rnd(28), keyRotated: false,
    license: normLicense({ type: "seasonal", quota: 0, cap: 0, autoRenew: false }), used: 0, weddings: [], trash: [],
    active: true, test: true, createdAt: Date.now(), defaultPerms: { ...ALL_OPEN } };
  await env.PLANS.put("venue:" + TEST_VENUE_ID, JSON.stringify(v));
  await addIndex(env, "venues:index", TEST_VENUE_ID);
  console.log("admin: the test venue was created");
  return v;
}
const testLinks = (env, rec, id) => {
  const p = plannerUrl(env, "el") + "?plan=" + id;
  return { venue: p + "#vkey=" + rec.venueKey, couple: p + "#key=" + rec.editKey, view: p + "#view=" + rec.readKey,
    find: (rec.find && rec.find.key) ? baseUrl(env) + "/trapezi.html#" + rec.find.key : null };
};
// A test wedding, with its four links and its counts. It is the owner's own data, so counts are fine here —
// a customer's card (planCard) never carries them.
async function testWeddingOut(env, rec, id) {
  const L = await planLife(env, rec, id);
  const st = planStats(rec.plan);
  return { planId: id, name: rec.name, kind: kindOf(rec), weddingDate: rec.weddingDate, createdAt: rec.createdAt || null, updated: rec.updated || null,
    phase: L.phase, lockAt: L.lockAt, deleteAt: L.deleteAt, findOn: !!(rec.find && rec.find.on), findOpen: findOpen(L),
    tables: st.tables, guests: st.guests, seated: st.seated, links: testLinks(env, rec, id) };
}

// ---- υποστήριξη πελάτη: one card per customer ----
const LOOKUP_MAX = 12;
// A pasted planner link (…?plan=<id>#…) or a bare id.
function planIdOf(s) {
  const t = String(s == null ? "" : s).trim();
  const m = /[?&]plan=([A-Za-z0-9_-]{8,64})/.exec(t);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{8,64}$/.test(t) ? t : "";
}
// How far the seating is, as ONE number (OPERATIONS-PLAN.md, decision 5): the share of the guests still coming who have
// a seat, in whole percent; null with no guests yet. Never who, never how many.
function seatedPct(p) { const s = seatCount(p); return s.coming ? Math.round(100 * s.seated / s.coming) : null; }
function seatCount(p) {   // guests still coming, and how many of them have a seat
  const g = (p && p.guests && typeof p.guests === "object") ? p.guests : {};
  const coming = new Set(Object.keys(g).filter(id => !(g[id] && g[id].status === "cut")));   // «κόπηκε»: needs no seat
  const seated = new Set();
  for (const t of (p && Array.isArray(p.tables) ? p.tables : [])) for (const s of (Array.isArray(t && t.seats) ? t.seats : [])) if (coming.has(s)) seated.add(s);
  return { coming: coming.size, seated: seated.size };
}
// State and metadata of ONE plan. Never a guest, a table, a count of either, or the finder's key — those belong to the
// people who own the plan; the seating progress only as a percentage. The plan id is here on purpose: the retention
// exception and the access log are keyed on it, and the owner can already act on any id he types (it opens nothing
// without a key). The customer sheet («Πελάτες») takes only what custEvent picks from this — never the id.
async function planCard(env, rec, id, ctx) {
  const L = await planLife(env, rec, id, ctx);
  return {
    planId: id, name: String(rec.name || ""), kind: kindOf(rec), test: isTest(rec), template: !!rec.template,
    createdAt: rec.createdAt || null, updated: rec.updated || null, seatedPct: seatedPct(rec.plan),
    weddingDate: L.weddingDate, phase: L.phase, opensAt: L.opensAt || null, fullAt: L.fullAt || null, frozenUntil: L.frozenUntil || null,
    lockAt: L.lockAt, deleteAt: L.deleteAt, locked: !!L.locked, over: !!L.over, keep: !!L.keep, fallback: !!L.fallback, child: !!L.child,
    retention: rec.retention || null,
    find: findWindow(L, rec, null),
    support: supportActive(rec) ? { expires: rec.support.expires, createdAt: rec.support.createdAt || null, message: String(rec.support.message || "") } : null,
    amelie: amelieOut(rec.amelie, rec, env),
    deletedAt: rec.deletedAt || null, purgeAt: rec.purgeAt || null,
    dateChanges: rec.dateChanges || 0, resetAt: rec.resetAt || null,
    // the access log the plan's own people see: role codes and times, never what was changed
    audit: (Array.isArray(rec.audit) ? rec.audit : []).slice(-8).reverse()
      .map(a => ({ t: a.t || null, who: a.who || "", what: a.what || "", n: a.n || 1, last: a.last || null, dev: a.dev || null,
        d: a.what === "date" ? (a.d || null) : null })),   // `d` is the new date there; on other codes it may be a device, which stays out
  };
}
async function coupleCard(env, c, focus) {
  const rec = safeParse(await env.PLANS.get("plan:" + c.planId));
  const extra = [];
  for (const pid of (c.plans || [])) { const p = safeParse(await env.PLANS.get("plan:" + pid)); if (p) extra.push(await planCard(env, p, pid, { couple: c })); }
  return { kind: "couple", id: c.id, focus: focus || null, couple: await adminCouple(env, c),
    plan: rec ? await planCard(env, rec, c.planId, { couple: c }) : null, extraPlans: extra };
}
async function venueCard(env, v, focus) {
  const weddings = [];
  for (const w of (v.weddings || [])) { const p = safeParse(await env.PLANS.get("plan:" + w.planId)); if (p) weddings.push(await planCard(env, p, w.planId, { venue: v })); }
  const rooms = [];
  for (const r of roomsOf(v)) { const t = safeParse(await env.PLANS.get("plan:" + r.planId)); if (t) rooms.push({ updated: t.updated || null, support: supportActive(t) ? { expires: t.support.expires } : null }); }
  const lic = v.license || {};
  // «Πότε ανανεώνεται;» answered the way renewSweep really decides it, not from the dates alone: it renews only after
  // a renewal reminder has actually gone out, which needs an address, mail on and an active venue. When one of those
  // is missing the card gives the reason instead of a date the server has already decided will never come.
  const seasonal = lic.type !== "per_wedding" && ymdOk(lic.seasonEnd);
  const renewWhy = !seasonal ? null
    : lic.autoRenew === false ? "off"
    : v.active === false ? "inactive"
    : !v.email ? "no_email"
    : !mailOn(env) ? "mail_off"
    : lic.renewSkipped === lic.seasonEnd ? "skipped" : null;
  const renewsAt = (seasonal && !renewWhy) ? addDays(lic.seasonEnd, 1) : null;
  return { kind: "venue", id: v.id, focus: focus || null, test: isTest(v), venue: adminVenue(v),
    // "has their link been sent": with mail on, a venue that never used its setup link still has keyPrivate set
    setup: { mailed: !!v.keyPrivate, keySet: !!v.keyRotated, resetAt: v.keyResetAt || null, failedAt: v.mailFailedAt || null, error: v.mailError || null },
    licence: { active: canCreateWedding(v).ok, reason: canCreateWedding(v).reason || null, renewsAt, renewWhy,
      next: renewsAt ? nextSeason(lic) : null, invoiceDue: !!lic.invoiceDue, renewSkipped: lic.renewSkipped || null },
    weddings, rooms,
    trash: (v.trash || []).map(t => ({ planId: t.planId, label: t.label, kind: normKind(t.kind), deletedAt: t.deletedAt, purgeAt: t.purgeAt, date: t.date || null })) };
}

// ---- «Πελάτες» (OPERATIONS-PLAN.md, phase 1): one row per customer, and the card behind it ----
// Every venue, every direct customer, and a pending signup that has somehow lost its venue — each exactly once — built
// from the support cards above, so the sheet and the card can never disagree with each other or with «Υποστήριξη
// πελάτη». State, dates, counts and the seating percentage only: never a guest, a plan id, a key, a token, a link, a
// support message, or the label of a venue's wedding (that label is the venue's client, and what a venue keeps about
// its clients is not ours to see). Stages are the four the system works out by itself (§3: 4 Ενεργοποίηση · 5 Ενεργός ·
// 6 Ανανέωση · 7 Ολοκληρώθηκε); a contact of phase 4 has the ones he sets by hand (1–3, 8). Keys: v:<venueId> · c:<coupleId>
// · s:<signupId> · l:<leadId>.
const CUST_LINK_DAYS = 3, CUST_FIRST_EVENT_DAYS = 14, CUST_ENDING_DAYS = 60;
const CUST_TYPE = { wedding: "couple", baptism: "parents", party: "party", company: "company" };
// COMPANIES-PLAN.md: a company and a γραφείο εκδηλώσεων are venue records told apart by `custType`. A γραφείο (phase 4) pays and works as a
// Κτήμα does, in its own word. A company (phase 3) pays per event and has its own console screens. A couple record can
// still say `custType: "company"` when its kind was corrected to one; no sale makes one any more.
const venueType = v => (v && (v.custType === "organiser" || v.custType === "company")) ? v.custType : "venue";
const coupleType = (c, kind) => (c && c.custType === "company") ? "company" : (CUST_TYPE[kind] || "couple");
const ymdOfMs = t => t ? normYmd(new Date(t).toISOString()) : null;
const daysTo = (from, to) => Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / DAY);
// A number to call, from a field or from free text («τηλ. 697 735 5378 · info@…»): a Greek number as +30 and ten digits,
// a foreign one as typed with its +; "" when nothing in it is clearly a phone number (a wrong number is worse than none).
function phonesOf(...xs) {   // every such number, in order: «Γνωστός πελάτης» looks at all of them, the sheet shows the first
  const out = [];
  for (const x of xs) for (const mm of String(x || "").matchAll(/\+?\d[\d\s.()-]{7,}\d/g)) {
    let d = mm[0].replace(/\D/g, "");
    if (d.startsWith("0030")) d = d.slice(4); else if (d.length === 12 && d.startsWith("30")) d = d.slice(2);
    const p = (d.length === 10 && /^(2|69)/.test(d)) ? "+30" + d : (mm[0].startsWith("+") && d.length >= 8 && d.length <= 15) ? "+" + d : "";
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}
const phoneOf = (...xs) => phonesOf(...xs)[0] || "";
// The part of a plan card the sheet may carry. Picked field by field, so nothing added to planCard later leaks here.
const custEvent = (p, extra) => ({ kind: p.kind, date: p.weddingDate || null, phase: p.phase, over: !!p.over, locked: !!p.locked,
  opensAt: p.opensAt, fullAt: p.fullAt, frozenUntil: p.frozenUntil, lockAt: p.lockAt, deleteAt: p.deleteAt, keep: !!p.keep, fallback: !!p.fallback,
  retention: p.retention || null, seatedPct: p.seatedPct ?? null, support: p.support ? { expires: p.support.expires } : null,
  createdAt: p.createdAt, updated: p.updated, dateChanges: p.dateChanges || 0, audit: p.audit, ...(extra ? { extra: true } : {}) });
// The customer's own last move on a plan: a save, or an access-log entry that was not ours or the sweep's.
const custTouch = e => Math.max(e.updated || 0, ...(e.audit || []).filter(a => a.who !== "admin" && a.who !== "system").map(a => Math.max(a.t || 0, a.last || 0)));
function custRow(o) {   // the columns that come from the events, worked out the same way for every kind of customer
  const { events, nextStep, contactAt, ...rest } = o, mine = events.filter(e => !e.extra), live = mine.filter(e => !e.over);
  rest.last = Math.max(rest.last || 0, contactAt || 0) || null;   // a customer coming to us again (phase 4) is a movement; his own notes are not
  const next = live.filter(e => e.date).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))[0] || null;
  // His «Επόμενο βήμα»: on its day the customer joins «Θέλουν εμένα» (phase 2).
  const step = stepOut(nextStep), flags = (step && step.due && step.due <= todayAthens()) ? [...rest.flags, "next_due"] : rest.flags;
  return { ...rest, flags, step, next: next ? next.date : null, nextKind: next ? next.kind : null, nextPct: next ? next.seatedPct : null,
    upcoming: live.length, total: mine.length };
}
async function venueCustomer(env, v, now, today) {
  const vc = await venueCard(env, v);
  const s = v.signupId ? safeParse(await env.PLANS.get("signup:" + v.signupId)) : null;
  const events = vc.weddings.filter(p => !p.test && !p.template).map(p => custEvent(p)).sort((a, b) => String(a.date || "~").localeCompare(String(b.date || "~")));
  const lic = v.license || {}, seasonal = lic.type !== "per_wedding" && ymdOk(lic.seasonEnd);
  const over = seasonal && now >= seasonOverAt(lic.seasonEnd), left = seasonal ? daysTo(today, lic.seasonEnd) : null;
  const on = v.active !== false, trial = onTrial(v);
  // "It opened the link and got going": its own key, a floor plan, an event, or a confirmed signup.
  const started = !!(v.keyRotated || roomsOf(v).length || (v.weddings || []).length || (v.trash || []).length || v.used || (v.trial && v.trial.verifiedAt));
  const sentAt = Math.max(v.createdAt || 0, (s && s.resentAt) || 0, v.keyResetAt || 0);
  const flags = [];
  if (on && !over && !started && now - sentAt > CUST_LINK_DAYS * DAY) flags.push("setup_unopened");
  if (on && !over && started && !events.length && !(v.trash || []).length && !v.used
    && now - ((v.trial && v.trial.verifiedAt) || v.createdAt || now) > CUST_FIRST_EVENT_DAYS * DAY) flags.push("no_event");
  if (lic.invoiceDue) flags.push("invoice_due");
  if (seasonal && lic.renewSkipped && lic.renewSkipped === lic.seasonEnd) flags.push("renew_skipped");
  if (on && trial && seasonal && !over && left <= CUST_ENDING_DAYS) flags.push("trial_ending");
  if (vc.weddings.some(p => p.support) || vc.rooms.some(r => r.support)) flags.push("support_open");
  const stage = !on ? 7 : flags.includes("renew_skipped") ? 6 : over ? 7
    : (lic.invoiceDue || (seasonal && left <= CUST_ENDING_DAYS)) ? 6 : !started ? 4 : 5;
  const row = custRow({ key: "v:" + v.id, type: venueType(v), name: v.name || "", stage, flags, events,
    until: seasonal ? lic.seasonEnd : null, untilKind: seasonal ? (trial ? "trial" : "season") : null,
    last: Math.max(v.createdAt || 0, (v.trial && v.trial.verifiedAt) || 0, (s && s.createdAt) || 0, ...vc.rooms.map(r => r.updated || 0),
      ...(v.weddings || []).map(w => w.createdAt || 0), ...events.map(custTouch)) || null,
    email: v.email || "", phone: phoneOf(v.phone, v.contact, v.notes), afm: v.afm || "", createdAt: v.createdAt || null, active: on, nextStep: v.nextStep, contactAt: v.contactAt });
  return { row, card: { venue: vc.venue, setup: vc.setup, licence: vc.licence, signup: s ? await signupCard(env, s) : null,
    rooms: vc.rooms, events } };
}
async function coupleCustomer(env, c, now) {
  const cc = await coupleCard(env, c);
  const { claimToken, ...couple } = cc.couple;   // with mail off the old list still offers an unused link to copy; the sheet never carries one
  const main = cc.plan ? custEvent(cc.plan) : null;
  const events = [...(main ? [main] : []), ...cc.extraPlans.map(p => custEvent(p, true))];
  const done = !main || main.over;
  const flags = [];
  if (couple.pendingClaim && !done && !freeCapped(c) && now - (couple.claimIssuedAt || couple.createdAt || now) > CUST_LINK_DAYS * DAY) flags.push("claim_unused");   // a free sign-up never opened is no work of his: it goes by itself
  if (events.some(e => e.support)) flags.push("support_open");
  const stage = done ? 7 : (couple.pendingClaim || main.phase === "waiting") ? 4 : 5;
  const row = custRow({ key: "c:" + c.id, type: coupleType(c, couple.kind), name: c.name || "", stage, flags, events,
    until: (main && !main.keep && main.deleteAt) ? ymdOfMs(main.deleteAt - 1) : null, untilKind: main ? (main.keep ? "keep" : "plan") : null,
    last: Math.max(c.createdAt || 0, c.claimedAt || 0, ...events.map(custTouch)) || null,
    email: c.email || "", phone: phoneOf(c.contact), afm: c.afm || "", createdAt: c.createdAt || null, active: true, nextStep: c.nextStep, contactAt: c.contactAt,
    ...(freeCapped(c) ? { free: true } : {}) });
  return { row, card: { couple, events } };
}
async function signupCustomer(env, s, now) {   // only a pending signup whose venue is gone: every other one IS its venue's row
  const flags = now - (s.resentAt || s.createdAt || now) > CUST_LINK_DAYS * DAY ? ["setup_unopened"] : [];
  const row = custRow({ key: "s:" + s.id, type: s.custType === "organiser" ? "organiser" : "venue", name: s.name || "", stage: 4, flags, events: [], until: null, untilKind: null,
    last: Math.max(s.createdAt || 0, s.resentAt || 0) || null, email: s.email || "", phone: phoneOf(s.phone, s.notes), afm: s.afm || "", createdAt: s.createdAt || null, active: true, nextStep: s.nextStep, contactAt: s.contactAt });
  return { row, card: { signup: await signupCard(env, s), events: [] } };
}
// ---- phase 4: a contact who has not bought (yet) — `lead:<id>`, key l:<id> ----
// Someone who called, wrote or was sent by someone: what he typed in «+ Νέα επαφή», nothing else. The stages are the ones
// he sets by hand (§3: 1 Νέα επαφή · 2 Σε συζήτηση · 3 Αναμένεται πληρωμή · 8 Δεν προχώρησε, with a reason). «Έγινε
// πελάτης» turns it into a direct customer or a venue (the create routes' `fromLead`), which takes its history with it
// and ends the lead. Never bought, so forgotten LEAD_YEARS after the last contact (§2 rule 5), each contact restarting it.
const LEAD_YEARS = 2, LEAD_MAX = 3000, LEAD_NAME_MAX = 120, LEAD_PLACE_MAX = 120, MOVES_MAX = 50;
// "form" is the site's contact form: only POST /contact writes it (admin.html never offers it as a chip)
const LEAD_SOURCES = ["phone", "email", "viber", "whatsapp", "facebook", "instagram", "amelie", "referral", "other", "form"];
const LEAD_TYPES = ["venue", "couple", "parents", "party", "company", "organiser"], LEAD_STAGES = [1, 2, 3], LEAD_LOST = ["price", "no_reply", "other_tool", "cancelled", "other"];
const LEAD_KIND = { couple: "wedding", parents: "baptism", party: "party", company: "company" };
const AFM_TYPES = ["venue", "company", "organiser"];   // the businesses: anyone else's ΑΦΜ would only be a number nobody asked for
const LEAD_ID = /^[A-Za-z0-9]{1,64}$/;
const leadStage = l => l.lost ? 8 : LEAD_STAGES.includes(l.stage) ? l.stage : 1;
// The fields of «+ Νέα επαφή» and its «Επεξεργασία…», checked; `cur` is the lead being edited (a field left out stays).
// → {lead} or {error}. A phone must be one we can ring back: a Greek number, or a foreign one written with its +.
function leadFields(b, cur) {
  const has = k => b[k] !== undefined && b[k] !== null, str = (k, max) => String(b[k]).trim().slice(0, max);
  const o = { ...(cur || {}) };
  if (has("name")) o.name = str("name", LEAD_NAME_MAX);
  if (has("source") || !cur) o.source = LEAD_SOURCES.includes(b.source) ? b.source : "other";
  if (has("type") || !cur) o.type = LEAD_TYPES.includes(b.type) ? b.type : "couple";
  if (has("date")) { if (b.date !== "" && !ymdOk(b.date)) return { error: "bad_date" }; o.date = b.date || null; }
  if (has("place")) o.place = str("place", LEAD_PLACE_MAX);
  if (has("email")) { const e = normEmail(b.email); if (String(b.email).trim() && !e) return { error: "bad_email" }; o.email = e; }
  if (has("phone")) { const p = String(b.phone).trim() ? phoneOf(b.phone) : ""; if (String(b.phone).trim() && !p) return { error: "bad_phone" }; o.phone = p; }
  if (has("afm")) { const a = String(b.afm).trim() ? validAfm(b.afm) : ""; if (String(b.afm).trim() && !a) return { error: "bad_afm" }; o.afm = a; }
  if (!AFM_TYPES.includes(o.type)) o.afm = "";
  if (!o.name && !o.email && !o.phone) return { error: "empty" };   // someone he can find again: a name, a phone or an address
  return { lead: o };
}
const leadOut = l => ({ id: l.id, name: l.name || "", source: l.source || "other", type: l.type || "couple", date: l.date || null, place: l.place || "",
  email: l.email || "", phone: l.phone || "", afm: l.afm || "", stage: leadStage(l), lost: l.lost ? { reason: l.lost.reason, at: l.lost.at || null } : null,
  noMail: !!l.noMail, lang: l.lang === "en" ? "en" : "el", createdAt: l.createdAt || null });   // lang: the ready replies open in it (admin.html)
// ---- the site's contact form (POST /contact) ----
// A fixed list of fields, each with its own cap; anything else in the body is ignored. Typed by a stranger, so every
// one-line field loses its control characters (a line break in a name would otherwise reach a mail subject).
const CONTACT_KINDS = { wedding: "couple", baptism: "parents", party: "party", company: "company", venue: "venue", organiser: "organiser" };
const CONTACT_NO_DATE = ["venue", "organiser"];   // they write about their business, not about one evening
const CONTACT_TOPICS = ["start", "ask", "demo", "room", "unlock", "other"];   // unlock: the free plan's «more tables» link · room: a κτήμα asks us to draw its hall from a photo
// how the timeline and his mail say what they asked for; he reads Greek, whatever language the form was in
const CONTACT_TOPIC_EL = { start: "Θέλει το TakeaSeat", ask: "Ρωτά αν το κτήμα του δουλεύει με το TakeaSeat", demo: "Ζητά demo για το κτήμα", room: "Θέλει να του σχεδιάσουμε την αίθουσα από φωτογραφία", unlock: "Θέλει να ξεκλειδώσει το δωρεάν σχέδιο (25 €)", other: "Ερώτηση" };
const contactTopicEl = f => (f.kind === "organiser" && f.topic === "demo") ? "Ζητά demo για το γραφείο" : CONTACT_TOPIC_EL[f.topic];   // a γραφείο has no κτήμα
const CONTACT_WORDS = {
  el: { wedding: "γάμος", baptism: "βάπτιση", party: "γιορτή", company: "εταιρεία", venue: "κτήμα ή χώρος εκδηλώσεων", organiser: "γραφείο εκδηλώσεων", none: "—" },
  en: { wedding: "wedding", baptism: "baptism", party: "party", company: "company", venue: "venue", organiser: "event agency", none: "—" },
  de: { wedding: "Hochzeit", baptism: "Taufe", party: "Feier", company: "Firma", venue: "Location", organiser: "Eventagentur", none: "—" },
};
const oneLine = (x, max) => (typeof x === "string" ? x : "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const manyLines = (x, max) => (typeof x === "string" ? x : "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/g, " ")
  .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
// → {f} or {error}. A date must be one still to come (and within five years): the form offers nothing else.
function contactFields(b) {
  const kind = Object.prototype.hasOwnProperty.call(CONTACT_KINDS, b.kind) ? b.kind : null;
  if (!kind) return { error: "bad_kind" };
  const name = oneLine(b.name, LEAD_NAME_MAX), email = normEmail(typeof b.email === "string" ? b.email : "");
  if (!name) return { error: "bad_name" };
  if (!email) return { error: "bad_email" };
  const phoneIn = oneLine(b.phone, 40), phone = phoneIn ? phoneOf(phoneIn) : "";
  if (phoneIn && !phone) return { error: "bad_phone" };
  const date = typeof b.date === "string" && b.date ? b.date : "";
  if (date && (!ymdOk(date) || CONTACT_NO_DATE.includes(kind) || date < todayAthens() || date > addYears(todayAthens(), 5))) return { error: "bad_date" };
  return { f: { kind, type: CONTACT_KINDS[kind], name, email, phone, date: date || null, place: oneLine(b.place, LEAD_PLACE_MAX),
    topic: CONTACT_TOPICS.includes(b.topic) ? b.topic : "other", message: manyLines(b.message, CONTACT_MSG_MAX),
    noMail: b.noMail === true, lang: b.lang === "en" ? "en" : "el" } };
}
// the line on the timeline: what they asked for, then their own words
const contactText = f => contactTopicEl(f) + (f.message ? " — " + f.message : "");
function leadCustomer(l) {
  const stage = leadStage(l), type = LEAD_TYPES.includes(l.type) ? l.type : "couple", today = todayAthens();
  const row = custRow({ key: "l:" + l.id, type, name: l.name || "", stage, flags: stage === 1 ? ["lead_new"] : [], events: [], until: null, untilKind: null,
    last: Math.max(l.createdAt || 0, ...(l.moves || []).map(mv => (mv && mv.at) || 0)) || null,
    email: l.email || "", phone: l.phone || "", afm: l.afm || "", createdAt: l.createdAt || null, active: true, nextStep: l.nextStep, contactAt: l.contactAt });
  // the date they named is the row's next event, while there is still a chance of one
  if (stage !== 8 && ymdOk(l.date) && l.date >= today) { row.next = l.date; row.nextKind = LEAD_KIND[type] || null; }
  return { row, card: { lead: leadOut(l), events: [] } };
}
async function eraseLead(env, id, why) {
  const row = await env.PLANS.get("lead:" + id), l = safeParse(row);
  if (row) console.log("admin: erased a contact (" + why + ")");
  if (l) await forgetEmail(env, l.email);   // the contact form counted its mails under this address
  await env.PLANS.delete("lead:" + id);
  await env.PLANS.delete("act:l:" + id);
  await removeIndex(env, "leads:index", id);
}
// The create routes' `fromLead`: → the lead, null when none was named, false when it is gone (converted twice, forgotten).
const leadToAdopt = async (env, b) => {
  if (b.fromLead == null || b.fromLead === "") return null;
  const id = String(b.fromLead);
  return (LEAD_ID.test(id) && safeParse(await env.PLANS.get("lead:" + id))) || false;
};
// «Έγινε πελάτης»: the new customer takes the contact's timeline, its next step if it has none, and how it found us; the
// lead then goes. Called after the customer was created, so a failure here leaves a lead to convert again, never a hole.
async function adoptLead(env, id, key, recKey) {
  const l = safeParse(await env.PLANS.get("lead:" + id));
  if (!l) return false;
  // its stage moves come along as entries of their own: on the customer's card they are history, not a stage
  const acts = [...await actsOf(env, "l:" + id), ...(l.moves || []).filter(mv => mv && mv.at).map(mv => ({ id: rnd(10), t: mv.at, kind: "stage", stage: mv.stage, ...(mv.reason ? { reason: mv.reason } : {}) }))];
  if (acts.length) await kvUpdate(env, "act:" + key, a => [...acts, ...(Array.isArray(a) ? a : [])].sort((x, y) => (x.t || 0) - (y.t || 0)).slice(-ACT_MAX));
  await kvUpdate(env, recKey, cur => { if (!cur) return null;
    cur.fromLead = { source: l.source || "other", at: l.createdAt || null };
    if (l.noMail) cur.noMail = true;   // decision 6: a "no" given on the form follows them, never the other way round
    const met = Math.max(l.createdAt || 0, l.contactAt || 0); if (met > (cur.contactAt || 0)) cur.contactAt = met;
    if (!cur.nextStep && stepOut(l.nextStep)) cur.nextStep = l.nextStep;
    return cur; });
  await eraseLead(env, id, "converted");
  return true;
}
// «Γνωστός πελάτης»: every card with this email, phone or ΑΦΜ — the venue for a pending signup of its own, a signup row only
// when its venue is gone, the same as the sheet. → up to 5 cards, each with what he needs to recognise them.
async function knownCustomers(env, q, except) {
  const email = normEmail(q.email), phone = String(q.phone || "").trim() ? phoneOf(q.phone) : "", afm = String(q.afm || "").trim() ? validAfm(q.afm) : "";
  if (!email && !phone && !afm) return [];
  const hits = new Map();
  const hit = (key, how) => { if (key === except) return; const h = hits.get(key) || new Set(); h.add(how); hits.set(key, h); };
  const test = (key, emails, phones, afms) => {
    if (email && emails.some(e => normEmail(e) === email)) hit(key, "email");
    if (phone && phones.includes(phone)) hit(key, "phone");
    if (afm && afms.includes(afm)) hit(key, "afm");
  };
  for (const vid of (safeParse(await env.PLANS.get("venues:index")) || [])) {
    const v = safeParse(await env.PLANS.get("venue:" + vid));
    if (v && !isTest(v)) test("v:" + v.id, [v.email], phonesOf(v.phone, v.contact, v.notes), [v.afm || ""]);
  }
  for (const cid of (safeParse(await env.PLANS.get("couples:index")) || [])) {
    const c = safeParse(await env.PLANS.get("couple:" + cid));
    if (c) test("c:" + c.id, [c.email], phonesOf(c.contact), [c.afm || ""]);
  }
  for (const sid of (safeParse(await env.PLANS.get("signups:index")) || [])) {
    const s = safeParse(await env.PLANS.get("signup:" + sid));
    if (!s || s.status !== "pending") continue;
    const own = s.venueId && await env.PLANS.get("venue:" + s.venueId);
    test(own ? "v:" + s.venueId : "s:" + s.id, [s.email], phonesOf(s.phone, s.notes), [s.afm || ""]);
  }
  for (const lid of (safeParse(await env.PLANS.get("leads:index")) || [])) {
    const l = safeParse(await env.PLANS.get("lead:" + lid));
    if (l) test("l:" + l.id, [l.email], phonesOf(l.phone, l.notes), [l.afm || ""]);
  }
  const out = [];
  for (const [key, how] of [...hits].slice(0, 5)) {
    const cd = await customerCard(env, key);
    if (!cd) continue;
    const c = cd.customer, said = (cd.timeline || []).filter(e => e.code === "act" && e.text).slice(0, 3).map(e => ({ at: e.at, act: e.act, text: e.text }));
    out.push({ key, how: [...how], name: c.name, type: c.type, stage: c.stage, last: c.last, email: c.email, phone: c.phone,
      events: [...cd.events.map(e => ({ kind: e.kind, date: e.date })), ...(cd.past || []).map(p => ({ kind: p.kind, date: p.date, gone: true }))].slice(0, 6),
      lead: cd.lead ? { date: cd.lead.date, place: cd.lead.place, source: cd.lead.source } : null,
      notes: String(cd.notes || "").slice(0, 200), said });
  }
  return out;
}
// each (phase 6, «Σήμερα»): called with every row and what it was made from — {row, x (the card parts), rec, ledger, ps}.
async function customerList(env, each) {
  const now = Date.now(), today = todayAthens(), out = [], seen = new Set();
  const put = (row, x, rec, ledger, ps) => { out.push(row); if (each) each({ row, x, rec, ledger, ps }); };
  for (const vid of (safeParse(await env.PLANS.get("venues:index")) || [])) {
    const v = safeParse(await env.PLANS.get("venue:" + vid));
    if (!v || isTest(v) || seen.has("v:" + v.id)) continue;   // the test venue is his playground, not a customer
    seen.add("v:" + v.id);
    const x = await venueCustomer(env, v, now, today), lg = await ledgerOf(env, "v:" + v.id), ps = paySummary("v", v, lg, today);
    put(withPay(x.row, ps), x, v, lg, ps);
  }
  for (const cid of (safeParse(await env.PLANS.get("couples:index")) || [])) {
    const c = safeParse(await env.PLANS.get("couple:" + cid));
    if (!c || seen.has("c:" + c.id)) continue;
    seen.add("c:" + c.id);
    const x = await coupleCustomer(env, c, now), lg = await ledgerOf(env, "c:" + c.id), ps = paySummary("c", c, lg, today);
    put(withPay(x.row, ps), x, c, lg, ps);
  }
  for (const sid of (safeParse(await env.PLANS.get("signups:index")) || [])) {
    const s = safeParse(await env.PLANS.get("signup:" + sid));
    if (!s || s.status !== "pending" || (s.venueId && seen.has("v:" + s.venueId)) || seen.has("s:" + s.id)) continue;
    seen.add("s:" + s.id); const x = await signupCustomer(env, s, now); put(x.row, x, s, null, null);
  }
  for (const lid of (safeParse(await env.PLANS.get("leads:index")) || [])) {
    const l = safeParse(await env.PLANS.get("lead:" + lid));
    if (!l || seen.has("l:" + l.id)) continue;
    seen.add("l:" + l.id); const x = leadCustomer(l); put(x.row, x, l, null, null);
  }
  return { at: now, today, customers: out };
}
// ---- phase 2: the card becomes where he works, and remembers (OPERATIONS-PLAN.md §4) ----
// His own words about a customer live on the customer's record: one notes box (a venue's private `notes`, a couple's
// `contact` — the very fields the old lists edited, so nothing moves) and one «Επόμενο βήμα». His contacts
// («Τηλεφώνησα», «Viber», …) live in `act:<customerKey>`, capped. System events are never stored twice: the timeline
// reads them from the records and the plans each time, and from `past` once a plan is gone (kind and dates only, never
// the label: a venue's event label is its client's name).
const NOTES_MAX = 2000, STEP_MAX = 200, ACT_TEXT_MAX = 300, ACT_MAX = 500, PAST_MAX = 300, TIMELINE_MAX = 200;
const ACT_KINDS = ["call", "viber", "email", "offer", "meeting", "other"];   // «contact» (a new contact, with how it came) is written by its own route
// The memory card (§2 rule 5): forgotten MEMORY_YEARS after the last contact, purchase or event, each one restarting the
// clock. Andreas chose 5 years for every customer of this phase, the venue that only had its free year included
// (2026-10-18; the plan's 2 years are for phase 4's contacts who never bought). The clock never runs while a plan is
// still there, nor for a venue whose licence can still make one: only once nothing is left but the memory.
const MEMORY_YEARS = 5, MEMORY_KEY = "meta:memory";
// A season ends by itself. A company's unused event never would, so it does not hold the clock: its card and rooms still go
// five years after the last contact.
const licenceHolds = v => !isCompany(v) && canCreateWedding(v).ok;
const CUST_REC = { v: "venue:", c: "couple:", s: "signup:", l: "lead:" }, NOTES_FIELD = { v: "notes", c: "contact", s: "notes", l: "notes" };
const custKeyOf = key => { const mm = /^([vcsl]):([A-Za-z0-9_-]{1,64})$/.exec(key || ""); return mm ? { key: mm[0], t: mm[1], id: mm[2], rec: CUST_REC[mm[1]] + mm[2] } : null; };
const stepOut = s => (s && typeof s.text === "string" && s.text) ? { text: s.text, due: ymdOk(s.due) ? s.due : null, at: s.at || null } : null;
const actsOf = async (env, key) => { const a = safeParse(await env.PLANS.get("act:" + key)); return Array.isArray(a) ? a : []; };
// What stays of a plan once the sweep deletes it: the kind of event and its dates, for the memory card.
const pastOf = (rec, now, extra) => ({ kind: kindOf(rec), date: rec.weddingDate || null, createdAt: rec.createdAt || null,
  keepsakeAt: rec.keepsakeSentAt || null, goneAt: now, ...(extra ? { extra: true } : {}) });
const pushPast = (o, e) => { o.past = [...(Array.isArray(o.past) ? o.past : []), e].slice(-PAST_MAX); };
const pastOut = rec => (Array.isArray(rec.past) ? rec.past : []).map(p => ({ kind: normKind(p.kind), date: ymdOk(p.date) ? p.date : null,
  createdAt: p.createdAt || null, goneAt: p.goneAt || null, extra: !!p.extra })).reverse();
// When the card will be forgotten, and why its clock is not running yet ("plans" · "licence" · null = it is running).
function memoryOf(t, rec, x, acts, now, ledger) {   // ledger: a payment is a purchase, so it restarts the clock too
  if (t === "s") return null;   // a pending signup whose venue is gone leaves by itself within a month (signupSweep)
  if (t === "l") {   // a contact who never bought: only contacts count (the date they named is not one), and nothing holds the clock
    const last = Math.max(rec.createdAt || 0, ...(rec.moves || []).map(mv => (mv && mv.at) || 0), ...acts.map(a => a.t || 0)) || now;
    const lastTouch = ymdOfMs(Math.min(last, now));
    return { lastTouch, forgetAt: addYears(lastTouch, LEAD_YEARS), years: LEAD_YEARS, held: null };
  }
  const today = ymdOfMs(now);
  const dayMs = ymd => ymdOk(ymd) ? Date.parse((ymd <= today ? ymd : today) + "T12:00:00Z") : 0;   // an event still ahead counts as today
  const last = Math.max(x.row.last || 0, rec.createdAt || 0, rec.paidAt || 0, rec.claimedAt || 0,
    (rec.trial && rec.trial.verifiedAt) || 0, (rec.trial && rec.trial.endedAt) || 0, (rec.license && rec.license.renewedAt) || 0,
    ...(rec.renewals || []).map(r => (r && r.at) || 0), ...x.card.events.map(e => dayMs(e.date)),
    ...(Array.isArray(rec.past) ? rec.past : []).map(p => dayMs(p.date)), ...acts.map(a => a.t || 0),
    ...((ledger && ledger.pays) || []).map(p => p.at || 0)) || now;
  const lastTouch = ymdOfMs(Math.min(last, now));
  const held = (x.card.events.length || (t === "v" && ((rec.weddings || []).length || (rec.trash || []).length))) ? "plans"
    : (t === "v" && licenceHolds(rec)) ? "licence" : null;
  const years = (t === "c" && freeCapped(rec)) ? LEAD_YEARS : MEMORY_YEARS;   // a free plan never bought: a non-buyer's 2 years
  return { lastTouch, forgetAt: addYears(lastTouch, years), years, held };
}
// The timeline, newest first: his entries and what the system already knows. Codes only (admin.html words them), a time,
// sometimes a kind of event or a date — never a label, a name from a plan, a key or a device.
const AUDIT_TL = { c: ["recover", "invite", "open", "date", "email", "unfreeze", "locked", "rotate"], v: ["invite", "open", "date"] };
function timelineOf(t, rec, x, acts, ledger) {
  const out = [], add = (at, code, more) => { if (at) out.push({ at, code, ...(more || {}) }); };
  const mails = (marks, code) => {   // one entry per mail actually sent: a late signup's single mail marks several days at once
    const by = new Map();
    for (const [k, at] of Object.entries(marks || {})) { const n = +String(k).split(":").pop(); if (at && (!by.has(at) || n < by.get(at))) by.set(at, n); }
    for (const [at, n] of by) add(at, code, { n: Number.isFinite(n) ? n : null });
  };
  for (const a of acts) {
    if (a.kind === "stage") add(a.t, "stage", { stage: a.stage, reason: a.reason || null });   // a converted contact's moves (adoptLead)
    else add(a.t, "act", { id: a.id, act: a.kind, text: String(a.text || ""), ...(a.source ? { src: a.source } : {}) });
  }
  if (t === "l") {
    for (const mv of (rec.moves || [])) if (mv) add(mv.at, "stage", { stage: mv.stage, reason: mv.reason || null });
  } else if (t === "v") {
    const s = x.card.signup;
    add(rec.selfSignup ? ((s && s.createdAt) || rec.createdAt) : rec.createdAt, rec.selfSignup ? "signup" : "created");
    if (s) add(s.resentAt, "setup_resent");
    add(rec.trial && rec.trial.verifiedAt, "trial_started");
    add(rec.trial && rec.trial.endedAt, "trial_converted");
    add(rec.keyResetAt, "key_reset");
    for (const r of (rec.renewals || [])) if (r) add(r.at, "renewed", { d: r.to || null });
    mails(rec.trialReminders, "trial_mail"); mails(rec.renewReminders, "renew_mail");
  } else if (t === "c") {
    if (rec.free) { add(rec.createdAt, "free_signup", { kind: normKind(rec.kind) }); add(rec.unlockedAt, "unlocked"); add(rec.idleWarnedAt, "free_idle_mail"); }
    else add(rec.paidAt || rec.createdAt, "bought", { kind: normKind(rec.kind) });
    add(rec.claimedAt, "claimed");
    add(rec.resetAt, "key_reset");
    add(x.card.couple && x.card.couple.keepsakeSentAt, "keepsake");
  } else {
    add(rec.createdAt, "signup");
    add(rec.resentAt, "setup_resent");
  }
  add(rec.mailFailedAt, "mail_failed");
  for (const p of ((ledger && ledger.pays) || [])) {   // phase 5: what came in, what went back, what was cancelled
    add(p.at, p.refundOf ? "refund" : "paid", { amount: p.amount, method: p.method });
    if (p.cancelled) add(p.cancelled.at, "pay_cancel", { amount: p.amount, refund: !!p.refundOf });
  }
  for (const d of ((ledger && ledger.dues) || [])) if (d.waived) add(d.waived.at, "due_waived", { amount: d.amount });
  for (const e of x.card.events) {
    add(e.createdAt, "event_new", { kind: e.kind, d: e.date || null, extra: !!e.extra });
    for (const a of (e.audit || [])) if ((AUDIT_TL[t] || []).includes(a.what) && (t === "c" || a.who === "admin" || a.what !== "date"))
      add(a.last || a.t, "audit", { what: a.what, who: a.who, d: a.d || null, n: a.n || 1 });
  }
  for (const p of pastOut(rec)) {
    add(p.createdAt, "event_new", { kind: p.kind, d: p.date, extra: p.extra });
    add(p.keepsakeAt, "keepsake");
    add(p.goneAt, "plan_gone", { kind: p.kind, d: p.date, extra: p.extra });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, TIMELINE_MAX);
}
async function customerCard(env, key) {   // → {customer, …details} or null
  const k = custKeyOf(key);
  if (!k) return null;
  const now = Date.now(), rec = safeParse(await env.PLANS.get(k.rec));
  if (!rec) return null;
  const x = k.t === "v" ? (isTest(rec) ? null : await venueCustomer(env, rec, now, todayAthens()))
    : k.t === "c" ? await coupleCustomer(env, rec, now) : k.t === "l" ? leadCustomer(rec) : await signupCustomer(env, rec, now);
  if (!x) return null;
  const acts = await actsOf(env, k.key), ledger = (k.t === "v" || k.t === "c") ? await ledgerOf(env, k.key) : null;
  const payments = ledger ? paySummary(k.t, rec, ledger, todayAthens()) : null;
  // how they found us: a contact's own answer, or the one a customer brought with it from «Έγινε πελάτης»
  const source = k.t === "l" ? (rec.source || "other") : (rec.fromLead && rec.fromLead.source) || null;
  return { customer: payments ? withPay(x.row, payments) : x.row, ...x.card, source, noMail: !!rec.noMail, notes: String(rec[NOTES_FIELD[k.t]] || ""),
    nextStep: stepOut(rec.nextStep), past: pastOut(rec), memory: memoryOf(k.t, rec, x, acts, now, ledger), timeline: timelineOf(k.t, rec, x, acts, ledger), payments };
}
// Only what the books need outlives «Ξέχασέ τον» and the clock (Andreas, 2026-10-18): the name and the dates of what was
// bought, under `books:<customerKey>`. Its own namespace on purpose: nothing live (the sheet, the sweeps, recovery) lists
// it, so a stub can never come back as a customer. How long it stays is the accountant's answer; nothing deletes it yet.
function venueBooks(v) {   // a venue that only ever had its free year bought nothing, so there is nothing to keep
  if (!v || isTest(v) || (v.trial && !v.trial.endedAt && !(v.renewals || []).length)) return null;
  const lic = v.license || {};
  return { type: "venue", ...(v.custType ? { custType: v.custType } : {}), name: v.name || "", licence: lic.type === "per_wedding" ? "per_wedding" : "seasonal", since: ymdOfMs(v.createdAt),
    paidFrom: (v.trial && v.trial.endedAt) ? ymdOfMs(v.trial.endedAt) : null, season: { from: lic.seasonStart || null, to: lic.seasonEnd || null },
    renewals: (v.renewals || []).filter(Boolean).map(r => ({ at: ymdOfMs(r.at), from: r.from || null, to: r.to || null })) };
}
const coupleBooks = c => ({ type: "couple", ...(c.custType ? { custType: c.custType } : {}), name: c.name || "", kind: normKind(c.kind), paidAt: ymdOfMs(c.paidAt || c.unlockedAt || c.createdAt) });
async function keepBooks(env, key, o, why) {
  if (!o) return false;
  await env.PLANS.put("books:" + key, JSON.stringify({ key, ...o, erasedAt: Date.now(), why }));
  await addIndex(env, "books:index", key);
  return true;
}
async function eraseCouple(env, id, why) {   // «Ξέχασέ τον», the old «Delete», and the memory clock
  const c = safeParse(await env.PLANS.get("couple:" + id));
  if (c) {
    console.log("admin: erased couple " + c.id + " (" + why + ")");
    for (const pid of [c.planId, ...(c.plans || [])]) { const pr = safeParse(await env.PLANS.get("plan:" + pid)); if (pr && pr.coupleId === c.id) await purgePlan(env, pid); }
    if (c.claimToken) await env.PLANS.delete("claim:" + c.claimToken);
    await indexEmail(env, c.email, "couple", c.id, false);
    if (why !== "free_unopened") await forgetEmail(env, c.email);   // a link nobody opened: the counts of that address wait for the sweep
    await keepBooks(env, "c:" + c.id, freeCapped(c) ? null : coupleBooks(c), why);   // a free plan bought nothing: the books keep nothing
  }
  await env.PLANS.delete("couple:" + id);
  await env.PLANS.delete("act:c:" + id);
  await eraseLedger(env, "c:" + id);
  await removeIndex(env, "couples:index", id);
  return !!c;
}
async function eraseSignup(env, s, why) {   // the venue, everything in it, and the free year goes back
  if (s.venueId) await eraseVenue(env, s.venueId, why);
  if (s.afm) await kvUpdate(env, "afm:" + s.afm, c => (c && c.signupId === s.id) ? { __del: true } : null);
  await env.PLANS.delete("signup:" + s.id);
  await env.PLANS.delete("act:s:" + s.id);
  await removeIndex(env, "signups:index", s.id);
}
async function forgetCustomer(env, k, why) {
  if (k.t === "v") await eraseVenue(env, k.id, why);
  else if (k.t === "c") await eraseCouple(env, k.id, why);
  else if (k.t === "l") await eraseLead(env, k.id, why);   // bought nothing, so the books keep nothing
  else { const s = safeParse(await env.PLANS.get(k.rec)); if (s) await eraseSignup(env, s, why); }
  return { books: !!(await env.PLANS.get("books:" + k.key)) };
}
// Once a night (the first sweep after 04:00 Athens): every card whose clock has run out is forgotten, and a timeline row
// whose customer is gone some other way goes with it.
async function memorySweep(env, now) {
  const out = { forgotten: 0, actsDropped: 0 };
  const ap = athensParts(now), day = ap.year + "-" + ap.month + "-" + ap.day;
  if (+ap.hour < FULL_PASS_HOUR || (safeParse(await env.PLANS.get(MEMORY_KEY)) || {}).day === day) return out;
  for (const vid of (safeParse(await env.PLANS.get("venues:index")) || [])) {
    const v = safeParse(await env.PLANS.get("venue:" + vid));
    if (!v || isTest(v) || (v.weddings || []).length || (v.trash || []).length || licenceHolds(v)) continue;
    const x = await venueCustomer(env, v, now, day), mem = memoryOf("v", v, x, await actsOf(env, "v:" + v.id), now, await ledgerOf(env, "v:" + v.id));
    if (mem && !mem.held && mem.forgetAt <= day) { await eraseVenue(env, v.id, "clock"); out.forgotten++; console.log("memory: forgot a venue, " + MEMORY_YEARS + " years after its last contact"); }
  }
  for (const cid of (safeParse(await env.PLANS.get("couples:index")) || [])) {
    const c = safeParse(await env.PLANS.get("couple:" + cid));
    if (!c) continue;
    let live = false;
    for (const pid of [c.planId, ...(c.plans || [])]) if (pid && await env.PLANS.get("plan:" + pid)) { live = true; break; }
    if (live) continue;
    const x = await coupleCustomer(env, c, now), mem = memoryOf("c", c, x, await actsOf(env, "c:" + c.id), now, await ledgerOf(env, "c:" + c.id));
    if (mem && !mem.held && mem.forgetAt <= day) { await eraseCouple(env, c.id, "clock"); out.forgotten++; console.log("memory: forgot a direct customer, " + mem.years + " years after the last contact"); }
  }
  for (const lid of (safeParse(await env.PLANS.get("leads:index")) || [])) {
    const l = safeParse(await env.PLANS.get("lead:" + lid));
    if (!l) { await removeIndex(env, "leads:index", lid); continue; }
    const mem = memoryOf("l", l, leadCustomer(l), await actsOf(env, "l:" + l.id), now);
    if (mem.forgetAt <= day) { await eraseLead(env, l.id, "clock"); out.forgotten++; console.log("memory: forgot a contact, " + LEAD_YEARS + " years after the last contact"); }
  }
  for (const k of (await env.PLANS.list("act:")) || []) {
    const ck = custKeyOf(k.slice(4));
    if (!ck || !(await env.PLANS.get(ck.rec))) { await env.PLANS.delete(k); out.actsDropped++; }
  }
  // The venues' own client cards: the same clock, run on the venue's chosen years (phase 3).
  out.clientsForgotten = 0;
  const vs = new Map();
  for (const k of (await env.PLANS.list("vcli:")) || []) {
    const c = safeParse(await env.PLANS.get(k)), vid = k.split(":")[1];
    if (!vs.has(vid)) vs.set(vid, safeParse(await env.PLANS.get("venue:" + vid)));
    const v = vs.get(vid);
    const mem = (c && v) ? clientMemory(v, c, clientEvents(v, c.id), day) : null;
    if (!mem || (!mem.held && mem.forgetAt <= day)) { await env.PLANS.delete(k); out.clientsForgotten++; }
  }
  await env.PLANS.put(MEMORY_KEY, JSON.stringify({ day, at: now, ...out }));
  return out;
}

// ---- phase 5: payments (OPERATIONS-PLAN.md §4) ----
// TakeaSeat records the money; Λογιστής issues every receipt (§2 rule 3). One `ledger:<customerKey>` row per customer who
// ever owed or paid anything: what is expected (`dues`) and what came in (`pays`), in cents. One row on purpose: "already
// paid", a refund's ceiling and "no cancelling a refunded payment" are checked in the same atomic write that records it.
// A payment is never deleted and its amount never edited: a mistake is cancelled with a reason and entered again, and a
// refund is its own entry pointing at the payment. VAT is what he typed, never computed, until the accountant answers.
// The row outlives its customer: an erasure keeps the name and the amounts (the books) and drops notes and open dues.
// Dues appear by themselves for what is bought from now on (a couple, a venue made by hand, a free year turned into a
// season, an automatic renewal); older customers owe nothing on screen, since nobody can know whether they paid —
// except a renewal still marked «invoice due», and a free year ending within 60 days (expected, never late).
const PRICE_SEASON = 34900, PRICE_PLAN = 2500;   // a venue's season (+ ΦΠΑ) · a couple's plan (ΦΠΑ included). What the site says; a test compares them. A new price reaches new dues only
const PAY_METHODS = ["bank", "iris", "card", "cash", "other"], PAY_WHAT = ["season", "plan", "extra", "other"];
const PAY_MAX = 500, DUE_MAX = 100, PAY_NOTE_MAX = 300, PAY_REASON_MAX = 200, PAY_ABOUT_MAX = 80, PAY_RECEIPT_MAX = 40;
const PAY_AMOUNT_MAX = 10000000, PAY_FIRST_DAY = "2020-01-01";   // €100,000 · nothing older is a TakeaSeat payment
const companyEventDue = () => ({ id: rnd(10), what: "plan", kind: "company", amount: PRICE_PLAN, plusVat: false, due: addDays(todayAthens(), DUE_NEW_DAYS), src: "company" });
const DUE_NEW_DAYS = 7, DUE_RENEW_DAYS = 30;   // a new customer: late a week after · a renewal: a month into the new season
const ledgerOf = async (env, key) => { const l = safeParse(await env.PLANS.get("ledger:" + key));
  return { dues: [], pays: [], ...(l && typeof l === "object" ? l : {}) }; };
const cents = x => (Number.isInteger(x) && x > 0 && x <= PAY_AMOUNT_MAX) ? x : null;
const payText = (x, max) => typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";
// What a payment counts towards its due: the whole amount, or without the VAT he typed when the price is «+ ΦΠΑ».
const payNet = (p, d) => p.amount - ((d && d.plusVat) ? (p.vat || 0) : 0);
const refundsOf = (pays, id) => pays.filter(x => x.refundOf === id && !x.cancelled);
// Money given back closes a due ("refunded"), it never reopens it: nobody refunds a discount or a cancelled event and then
// waits to be paid again — reopened, it would turn into «καθυστερεί πληρωμή» a week later.
function dueState(d, pays, today) {
  let paid = 0, back = false;
  for (const p of pays) if (p.dueId === d.id && !p.refundOf && !p.cancelled) {
    const r = refundsOf(pays, p.id); if (r.length) back = true;
    paid += payNet(p, d) - r.reduce((s, x) => s + payNet(x, d), 0);
  }
  const left = Math.max(0, d.amount - paid);
  const state = d.waived ? "waived" : left === 0 ? "paid" : back ? "refunded" : (!d.prospect && today > d.due) ? "late" : "due";
  return { paid, left, state };
}
// The two dues nobody stored: a renewal marked «invoice due» before this ledger existed, and the season a free year is
// about to become (shown from 60 days before its end, gone if it ends unconverted). Paying or waiving one stores it.
function derivedDues(t, rec, ledger, today) {
  if (t !== "v" || !rec) return [];
  const out = [], lic = rec.license || {}, has = from => ledger.dues.some(d => d.what === "season" && d.from === from);
  if (lic.invoiceDue && ymdOk(lic.seasonStart) && !has(lic.seasonStart))
    out.push({ id: "inv-" + lic.seasonStart, what: "season", from: lic.seasonStart, to: lic.seasonEnd || null, amount: PRICE_SEASON, plusVat: true,
      due: addDays(lic.seasonStart, DUE_RENEW_DAYS), src: "invoice", derived: true });
  if (onTrial(rec) && rec.active !== false && ymdOk(lic.seasonEnd) && Date.now() < seasonOverAt(lic.seasonEnd)
    && daysTo(today, lic.seasonEnd) <= CUST_ENDING_DAYS && !ledger.dues.some(d => d.src === "trial")) {
    const from = addDays(lic.seasonEnd, 1);
    if (!has(from)) out.push({ id: "trial-" + lic.seasonEnd, what: "season", from, to: addYears(lic.seasonEnd, 1), amount: PRICE_SEASON, plusVat: true,
      due: from, src: "trial", derived: true, prospect: true });
  }
  return out;
}
const dueOut = (d, st) => ({ id: d.id, what: d.what, about: d.about || "", kind: d.kind || null, from: d.from || null, to: d.to || null,
  amount: d.amount, plusVat: !!d.plusVat, due: d.due, at: d.at || null, src: d.src || null, derived: !!d.derived, prospect: !!d.prospect,
  waived: d.waived ? { reason: d.waived.reason, at: d.waived.at } : null, ...st });
const payOut = (p, pays) => ({ id: p.id, amount: p.amount, vat: p.vat ?? null, date: p.date, method: p.method, what: p.what, about: p.about || "",
  kind: p.kind || null, from: p.from || null, to: p.to || null, dueId: p.dueId || null, receipt: p.receipt || "", note: p.note || "", at: p.at,
  refundOf: p.refundOf || null, reason: p.reason || "", cancelled: p.cancelled ? { reason: p.cancelled.reason, at: p.cancelled.at } : null,
  ...(p.refundOf ? {} : { refunded: refundsOf(pays, p.id).reduce((s, x) => s + x.amount, 0) }) });
// The card's «Πληρωμές» and the sheet's column: πληρωμένος · αναμένεται · καθυστερεί · δωρεάν έτος (null: nothing to say).
function paySummary(t, rec, ledger, today) {
  const dues = [...ledger.dues, ...derivedDues(t, rec, ledger, today)].map(d => dueOut(d, dueState(d, ledger.pays, today)));
  const open = dues.filter(d => d.state === "due" || d.state === "late");
  const lic = (rec && rec.license) || {}, freeYear = t === "v" && onTrial(rec) && ymdOk(lic.seasonEnd) && Date.now() < seasonOverAt(lic.seasonEnd);
  const state = open.some(d => d.state === "late") ? "late" : open.length ? "due" : freeYear ? "trial"
    : ledger.pays.some(p => !p.refundOf && !p.cancelled && p.amount > refundsOf(ledger.pays, p.id).reduce((s, x) => s + x.amount, 0)) ? "paid" : null;   // a refund in full is no payment
  return { state, owed: open.reduce((s, d) => s + d.left, 0),
    dues: dues.sort((a, b) => String(b.due).localeCompare(String(a.due))),
    pays: ledger.pays.map(p => payOut(p, ledger.pays)).sort((a, b) => b.date.localeCompare(a.date) || b.at - a.at) };
}
const withPay = (row, ps) => ({ ...row, pay: { state: ps.state, owed: ps.owed }, flags: ps.state === "late" ? [...row.flags, "pay_overdue"] : row.flags });
const seasonName = (from, to) => (ymdOk(from) && ymdOk(to)) ? (from.slice(0, 4) === to.slice(0, 4) ? from.slice(0, 4) : from.slice(0, 4) + "–" + to.slice(2, 4)) : "";   // «2027», «2026–27»
const payType = (t, rec) => t === "v" ? venueType(rec) : coupleType(rec, normKind(rec && rec.kind));
// A new due, written once: one per season (its first day) and one per purchase.
async function addDue(env, key, rec, d) {
  const t = key[0];
  return kvUpdate(env, "ledger:" + key, l => {
    l = { dues: [], pays: [], ...(l || {}) };
    if (l.dues.some(x => x.id === d.id || (d.from && x.what === "season" && d.what === "season" && x.from === d.from)) || l.dues.length >= DUE_MAX) return null;
    l.cust = key; l.name = (rec && rec.name) || l.name || ""; l.type = payType(t, rec);
    l.dues.push({ ...d, at: d.at || Date.now() });
    return l;
  });
}
const seasonDue = (lic, src, due) => ({ id: rnd(10), what: "season", from: lic.seasonStart || null, to: lic.seasonEnd, amount: PRICE_SEASON, plusVat: true, due, src });
// Paying or waiving the season a venue's licence is in clears its «invoice due»: the money question is answered.
async function settleInvoice(env, key, ledger, due) {
  if (key[0] !== "v" || !due || due.what !== "season") return;
  const st = dueState(due, ledger.pays, todayAthens()).state;
  if (st !== "paid" && st !== "waived") return;
  await kvUpdate(env, "venue:" + key.slice(2), v => (v && v.license && v.license.invoiceDue && v.license.seasonStart === due.from)
    ? (v.license = { ...v.license, invoiceDue: false }, v) : null);
}
// A payment's own fields (POST pay, and a refund's subset): every one checked, nothing else read.
function payFields(b, today, refund) {
  const amount = cents(b.amount);
  if (!amount) return { error: "bad_amount" };
  const vat = b.vat == null || b.vat === "" ? null : (Number.isInteger(b.vat) && b.vat >= 0 && b.vat <= amount) ? b.vat : undefined;
  if (vat === undefined) return { error: "bad_vat" };
  if (!ymdOk(b.date) || b.date < PAY_FIRST_DAY || b.date > today) return { error: "bad_date" };
  if (!PAY_METHODS.includes(b.method)) return { error: "bad_method" };
  const o = { amount, vat, date: b.date, method: b.method, receipt: payText(b.receipt, PAY_RECEIPT_MAX), note: payText(b.note, PAY_NOTE_MAX) };
  if (refund) { o.reason = payText(b.reason, PAY_REASON_MAX); if (!o.reason) return { error: "bad_reason" }; return { pay: o }; }
  if (!PAY_WHAT.includes(b.what)) return { error: "bad_what" };
  o.what = b.what; o.about = payText(b.about, PAY_ABOUT_MAX);
  if (b.what === "other" && !o.about) return { error: "bad_about" };
  return { pay: o };
}
// Every payment, for the «Πληρωμές» screen, with totals per month, per year and per season (cancelled ones count nowhere;
// a refund counts against the month it was paid back in).
async function paymentsList(env) {
  // No prototype: a season's typed description is a key here, and «__proto__» must stay just a word.
  const today = todayAthens(), out = [], months = Object.create(null), years = Object.create(null), seasons = Object.create(null);
  const bump = (o, k, p, sign) => { const b = o[k] || (o[k] = { in: 0, out: 0, net: 0, vat: 0, count: 0 });
    if (sign > 0) b.in += p.amount; else b.out += p.amount; b.net += sign * p.amount; b.vat += sign * (p.vat || 0); b.count++; };
  for (const k of (await env.PLANS.list("ledger:")) || []) {
    const l = safeParse(await env.PLANS.get(k));
    if (!l || !Array.isArray(l.pays) || !l.pays.length) continue;
    const key = k.slice(7), ck = custKeyOf(key), rec = ck ? safeParse(await env.PLANS.get(ck.rec)) : null;
    const name = (rec && rec.name) || l.name || "", type = rec ? payType(ck.t, rec) : (l.type || null);
    for (const p of l.pays) {
      out.push({ key, name, type, gone: !rec, ...payOut(p, l.pays) });
      if (p.cancelled) continue;
      const sign = p.refundOf ? -1 : 1;
      bump(months, p.date.slice(0, 7), p, sign); bump(years, p.date.slice(0, 4), p, sign);
      if (p.what === "season") bump(seasons, seasonName(p.from, p.to) || p.about || "—", p, sign);
    }
  }
  const y = today.slice(0, 4);
  return { today, payments: out.sort((a, b) => b.date.localeCompare(a.date) || b.at - a.at), totals: { months, years, seasons },
    ytd: { year: y, ...(years[y] || { in: 0, out: 0, net: 0, vat: 0, count: 0 }) } };
}
// An erased customer: the books keep who paid what and when, and why a payment was cancelled or refunded — not his notes.
async function eraseLedger(env, key) {
  await kvUpdate(env, "ledger:" + key, l => {
    if (!l) return null;
    if (!(l.pays || []).length) return { __del: true };
    l.erasedAt = Date.now(); l.dues = []; l.pays = l.pays.map(p => ({ ...p, note: "" }));
    return l;
  });
}

// ---- phase 6: «Σήμερα» and the morning mail (OPERATIONS-PLAN.md §4) ----
// One list of what needs him today, worked out on request from the sheet's own rows, the ledgers and the server's health —
// never stored. What he hid is the only thing kept: `meta:today` {hide: {itemId: {how, fp, until?, at}}}. «αύριο» hides an
// item until tomorrow; «έγινε» hides it until its situation changes (`fp`), and a money item (a late payment, a receipt to
// issue) comes back after TODAY_MONEY_DAYS if it is still true, so money never leaves the list for good. On a new contact
// and a next step «έγινε» is the card's own action (Σε συζήτηση · next/done), which admin.html calls; this route refuses it.
// The words are Greek and written here, once: the screen, the morning mail and Hermes all read `text`.
const TODAY_GROUPS = [["lead", "Νέες επαφές"], ["next", "Επόμενα βήματα"], ["late", "Πληρωμές που καθυστερούν"], ["receipt", "Αποδείξεις για έκδοση"],
  ["renew", "Ανανεώσεις σε 30 ημέρες"], ["stuck", "Ενεργοποιήσεις που κόλλησαν"], ["support", "Αιτήματα υποστήριξης"], ["system", "Σύστημα"]];
const TODAY_KEY = "meta:today", MORNING_KEY = "meta:morning", TODAY_HIDE_MAX = 2000;
const TODAY_RENEW_DAYS = 30, TODAY_MONEY_DAYS = 7, TODAY_SWEEP_HOURS = 3, TODAY_BACKUP_HOURS = 48, TODAY_DISK_PCT = 85;
const MORNING_HOUR = 8, MORNING_LAST_HOUR = 11;   // the first sweep from 08:00 Athens; a server down all morning skips the day
const TODAY_CARD_DONE = ["lead", "next"], TODAY_MONEY = ["late", "receipt"];
const STUCK_WORDS = { setup_unopened: "δεν άνοιξε τον σύνδεσμο ρύθμισης", claim_unused: "δεν άνοιξε τον σύνδεσμο του σχεδίου", no_event: "δεν έχει φτιάξει καμία εκδήλωση" };
const KIND_MANY = { wedding: ["γάμος", "γάμοι"], baptism: ["βάπτιση", "βαπτίσεις"], party: ["γιορτή", "γιορτές"], company: ["εταιρική εκδήλωση", "εταιρικές εκδηλώσεις"] };
const eur = c => (c / 100).toLocaleString("el-GR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
const dm = ymd => ymdOk(ymd) ? (+ymd.slice(8, 10)) + "/" + (+ymd.slice(5, 7)) : "";
const inDays = n => n === 0 ? "σήμερα" : n === 1 ? "αύριο" : "σε " + n + " ημέρες";
const athensYmd = ms => { const a = athensParts(ms); return a.year + "-" + a.month + "-" + a.day; };
const athensHm = ms => { try { return new Date(ms).toLocaleString("el-GR", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "Europe/Athens" }); } catch (e) { return ""; } };
// The weekend the list talks about: from Monday to Thursday the coming one, from Friday to Sunday the one we are in.
function weekendOf(today) {
  const dow = new Date(today + "T12:00:00Z").getUTCDay();   // 0 Sunday … 6 Saturday
  const fri = dow === 0 ? addDays(today, -2) : dow === 6 ? addDays(today, -1) : addDays(today, 5 - dow);
  return { from: fri < today ? today : fri, fri, to: addDays(fri, 2) };
}
async function todayList(env, now = Date.now(), sweeping = false) {   // sweeping: called by the sweep itself, which is running
  const today = athensYmd(now), items = [], wk = weekendOf(today), kinds = { wedding: 0, baptism: 0, party: 0, company: 0 };
  const add = (group, id, o) => items.push({ id, group, ...o });
  await customerList(env, ({ row, x, rec, ps }) => {
    const key = row.key, name = row.name || "(χωρίς όνομα)", who = { key, name, type: row.type }, fl = row.flags || [];
    for (const e of (x.card.events || [])) if (e.date && e.date >= wk.from && e.date <= wk.to) kinds[normKind(e.kind)]++;
    if (fl.includes("lead_new")) add("lead", "lead:" + key, { ...who, code: "lead_new", at: rec.createdAt || null, fp: "1",
      text: name + " — νέα επαφή, περιμένει απάντηση" + (rec.source === "form" ? " (από τη φόρμα)" : "") });
    if (fl.includes("next_due") && row.step) add("next", "next:" + key, { ...who, code: "next_due", d: row.step.due, fp: String(row.step.at || ""),
      text: name + " — " + row.step.text + (row.step.due < today ? " (από " + dm(row.step.due) + ")" : "") });
    if (ps) {
      const late = ps.dues.filter(d => d.state === "late"), owed = late.reduce((s, d) => s + d.left, 0), first = late.map(d => d.due).sort()[0];
      if (late.length) add("late", "late:" + key, { ...who, code: "pay_overdue", amount: owed, d: first, fp: late.map(d => d.id + "=" + d.left).sort().join(","),
        text: name + " — καθυστερεί πληρωμή " + eur(owed) + " από " + dm(first) });
      for (const p of ps.pays) if (!p.refundOf && !p.cancelled && !p.receipt && p.amount > (p.refunded || 0))
        add("receipt", "receipt:" + key + ":" + p.id, { ...who, code: "no_receipt", amount: p.amount, d: p.date, fp: p.id,
          text: name + " — " + eur(p.amount) + " στις " + dm(p.date) + ", χωρίς απόδειξη" });
    }
    if (key[0] === "v") {
      const left = row.until ? daysTo(today, row.until) : null;
      const code = fl.includes("renew_skipped") ? "renew_skipped" : fl.includes("invoice_due") ? "invoice_due"
        : (row.active !== false && left != null && left >= 0 && left <= TODAY_RENEW_DAYS) ? (row.untilKind === "trial" ? "trial_ending" : "season_ending") : null;
      if (code) add("renew", "renew:" + key, { ...who, code, d: row.until, fp: code + "@" + (row.until || ""),
        text: name + " — " + (code === "renew_skipped" ? "η σεζόν έληξε χωρίς ανανέωση" : code === "invoice_due" ? "εκκρεμεί το τιμολόγιο της ανανέωσης"
          : (code === "trial_ending" ? "ο δωρεάν χρόνος λήγει " : "η σεζόν λήγει ") + dm(row.until) + " (" + inDays(left) + ")") });
    }
    for (const f of ["setup_unopened", "claim_unused", "no_event"]) if (fl.includes(f))
      add("stuck", "stuck:" + key, { ...who, code: f, fp: f + "@" + (row.last || 0), text: name + " — " + STUCK_WORDS[f] });
    if (fl.includes("support_open")) {
      const exp = Math.max(0, ...(x.card.events || []).map(e => (e.support && e.support.expires) || 0), ...(x.card.rooms || []).map(r => (r.support && r.support.expires) || 0));
      add("support", "support:" + key, { ...who, code: "support_open", fp: String(exp), text: name + " — ζητά υποστήριξη" });
    }
    if (rec.mailFailedAt && (key[0] === "v" || key[0] === "c"))
      add("system", "mail:" + key, { ...who, code: "mail_failed", at: rec.mailFailedAt, fp: String(rec.mailFailedAt),
        text: name + " — ένα email δεν παραδόθηκε (" + athensHm(rec.mailFailedAt) + ")" });
  });
  // the server itself: the hourly sweep, the mail login, the disk and the nightly backup — where the server can see them
  let host = null; try { if (typeof env.HOST_INFO === "function") host = env.HOST_INFO(); } catch (e) { host = null; }
  const sw = safeParse(await env.PLANS.get("meta:sweep"));
  if (!sweeping && sw && sw.at && now - sw.at > TODAY_SWEEP_HOURS * 3600000)
    add("system", "sys:sweep", { code: "sweep_late", at: sw.at, fp: String(sw.at), text: "Ο ωριαίος έλεγχος δεν έχει τρέξει από " + athensHm(sw.at) });
  let st = {}; try { if (mailOn(env) && typeof env.MAIL.status === "function") st = env.MAIL.status() || {}; } catch (e) { st = {}; }
  if (st.smtp && st.smtp.login === "failed")
    add("system", "sys:smtp", { code: "smtp_failed", at: st.smtp.at || null, fp: String(st.smtp.at || ""), text: "Ο server δεν μπορεί να συνδεθεί στο email (SMTP): τα emails δεν φεύγουν" });
  if (host && host.disk && host.disk.size > 0) {
    const pct = Math.round(100 * (1 - host.disk.free / host.disk.size));
    if (pct >= TODAY_DISK_PCT) add("system", "sys:disk", { code: "disk_full", n: pct, fp: String(Math.floor(pct / 5)), text: "Ο δίσκος του server είναι γεμάτος κατά " + pct + " %" });
  }
  if (host && host.backup) {
    const at = host.backup.at;
    if (!at) add("system", "sys:backup", { code: "backup_unknown", fp: "0", text: "Δεν φαίνεται πότε έγινε το τελευταίο αντίγραφο ασφαλείας" });
    else if (now - at > TODAY_BACKUP_HOURS * 3600000) add("system", "sys:backup", { code: "backup_old", at, fp: String(at),
      text: "Το τελευταίο αντίγραφο ασφαλείας είναι από " + athensHm(at) + " (" + Math.floor((now - at) / DAY) + " ημέρες πριν)" });
  }
  // what he hid
  const hide = ((safeParse(await env.PLANS.get(TODAY_KEY)) || {}).hide) || {};
  const shown = [], later = [];
  for (const it of items) {
    const h = hide[it.id];
    const hidden = !!h && (h.how === "tomorrow" ? today < h.until : (h.fp === it.fp && (!h.until || today < h.until)));
    it.done = it.group === "lead" ? "stage" : it.group === "next" ? "step" : "hide";
    (hidden ? later : shown).push(hidden ? { ...it, hidden: { how: h.how, until: h.until || null, at: h.at || null } } : it);
  }
  const order = it => TODAY_GROUPS.findIndex(g => g[0] === it.group);
  shown.sort((a, b) => order(a) - order(b));
  const n = kinds.wedding + kinds.baptism + kinds.party + kinds.company;
  const weekend = n ? { from: wk.from, to: wk.to, n, kinds, text: (wk.from === wk.fri ? "Αυτό το Σαββατοκύριακο: " : "Μέχρι την Κυριακή: ") + n + (n === 1 ? " εκδήλωση" : " εκδηλώσεις")
    + " (" + Object.entries(kinds).filter(([, c]) => c).map(([k, c]) => c + " " + KIND_MANY[k][c === 1 ? 0 : 1]).join(", ") + ")" } : null;
  return { at: now, today, count: shown.length, top: shown.slice(0, 3).map(it => it.text), weekend,
    groups: TODAY_GROUPS.map(([id, title]) => ({ id, title, items: shown.filter(it => it.group === id) })).filter(g => g.items.length),
    later, ids: items.map(it => it.id) };
}
// «αύριο» · «έγινε» · «show» (back on the list). Entries whose item has gone, or whose day has passed, are dropped here.
async function todayHide(env, id, how) {
  if (!["done", "tomorrow", "show"].includes(how)) return { error: "bad_how", status: 400 };
  const L = await todayList(env), it = [...L.groups.flatMap(g => g.items), ...L.later].find(x => x.id === id);
  if (!it) return { error: "not_found", status: 404 };
  if (how === "done" && TODAY_CARD_DONE.includes(it.group)) return { error: "use_card", status: 400 };
  const live = new Set(L.ids), at = Date.now();
  await kvUpdate(env, TODAY_KEY, cur => {
    const hide = {};
    for (const [k, h] of Object.entries((cur && cur.hide) || {})) if (live.has(k) && h && !(h.until && h.until <= L.today)) hide[k] = h;
    if (how === "show") delete hide[id];
    else hide[id] = how === "tomorrow" ? { how, until: addDays(L.today, 1), at }
      : { how, fp: it.fp, at, ...(TODAY_MONEY.includes(it.group) ? { until: addDays(L.today, TODAY_MONEY_DAYS) } : {}) };
    const keys = Object.keys(hide); for (const k of keys.slice(0, Math.max(0, keys.length - TODAY_HIDE_MAX))) delete hide[k];
    return { hide };
  });
  return { ok: true, today: await todayList(env) };
}
// The morning mail: once a day, from the first sweep after 08:00 Athens, to him only, and only when the list is not empty.
// The day is claimed before anything is read, so two sweeps at once can never both send it.
async function morningMail(env, now) {
  const ap = athensParts(now), day = ap.year + "-" + ap.month + "-" + ap.day, hour = +ap.hour;
  if (hour < MORNING_HOUR || hour > MORNING_LAST_HOUR) return { morning: null };
  const claim = await kvUpdate(env, MORNING_KEY, cur => (cur && cur.day === day) ? null : { __obj: { day, at: now }, __res: true });
  if (!claim.res) return { morning: null };
  const L = await todayList(env, now, true), o = await ownerRec(env);
  let sent = false;
  if (L.count && o.email && o.emailVerified && mailOn(env)) {
    const lines = ["Καλημέρα. Αυτά περιμένουν από σένα σήμερα:", ""];
    for (const g of L.groups) {
      lines.push(g.title + " (" + g.items.length + ")");
      for (const it of g.items.slice(0, 8)) lines.push("· " + it.text.replace(/[\u0000-\u001f\u007f]/g, " "));
      if (g.items.length > 8) lines.push("· … και " + (g.items.length - 8) + " ακόμη");
      lines.push("");
    }
    if (L.weekend) lines.push(L.weekend.text + ".", "");
    lines.push("Άνοιξε το «Σήμερα»: " + baseUrl(env) + "/admin.html#today", "", "Αυτό το email φεύγει μόνο τις μέρες που κάτι σε περιμένει.", "", "TakeaSeat");
    sent = send(env, o.email, { subject: "TakeaSeat σήμερα: " + L.count + (L.count === 1 ? " πράγμα σε περιμένει" : " πράγματα σε περιμένουν"), text: lines.join("\n") });
  }
  await kvUpdate(env, MORNING_KEY, cur => (cur && cur.day === day) ? { ...cur, n: L.count, sent } : null);
  return { morning: { n: L.count, sent } };
}

// ---- a venue's own clients (OPERATIONS-PLAN.md, phase 3) ----
// One card per client of a venue, `vcli:<venueId>:<clientId>`: the name, phone and email the venue typed, its private notes
// and next step, and what is left of the client's events once their plans are gone. The venue is the controller and
// TakeaSeat only processes this for it (dpa.html): it is read and written with the venue key alone, the client's own link
// never receives a word of it, and no /admin/ answer carries it. An event points at its card from the venue's own row
// (`w.clientId`, also on a trash row), so the plan itself holds nothing of it. The card outlives its plans for the years the
// venue chose (1–5, default 5) after the client's last event, then the nightly pass erases it; the venue can erase it at once.
const VCLI_MAX = 3000, VCLI_YEARS = [1, 2, 3, 4, 5], VCLI_DEFAULT_YEARS = 5, VCLI_NAME_MAX = 120;
const VCLI_ID = /^[A-Za-z0-9]{8,40}$/;
const vcliKey = (vid, cid) => "vcli:" + vid + ":" + cid;
const clientYears = v => VCLI_YEARS.includes(v && v.clientYears) ? v.clientYears : VCLI_DEFAULT_YEARS;
async function venueClients(env, vid) {
  const out = [];
  for (const k of (await env.PLANS.list("vcli:" + vid + ":")) || []) { const c = safeParse(await env.PLANS.get(k)); if (c && c.id) out.push(c); }
  return out;
}
// The client's events that still exist: live ones, and ones in the venue's trash (those still hold the card too).
const clientEvents = (v, cid) => [
  ...(v.weddings || []).filter(w => w.clientId === cid).map(w => ({ planId: w.planId, label: w.label || "", kind: normKind(w.kind), date: w.date || null })),
  ...(v.trash || []).filter(t => t.clientId === cid).map(t => ({ label: t.label || "", kind: normKind(t.kind), date: t.date || null, deleted: true }))];
// Forgotten `years` after the client's last event (an event still ahead counts as today), never while one still exists.
function clientMemory(v, c, events, today) {
  const dayOf = ymd => ymdOk(ymd) ? (ymd <= today ? ymd : today) : null;
  const dates = [ymdOfMs(c.createdAt), ...events.map(e => dayOf(e.date)), ...(Array.isArray(c.past) ? c.past : []).map(p => dayOf(p.date))].filter(Boolean).sort();
  const lastTouch = dates.pop() || today, years = clientYears(v);
  return { lastTouch, forgetAt: addYears(lastTouch, years), years, held: events.length > 0 };
}
// "Is this the same family?": another card of the same venue with the same phone (last 10 digits) or the same email.
const phoneKey = p => { const d = String(p || "").replace(/\D/g, ""); return d.length >= 10 ? d.slice(-10) : ""; };
function clientMatches(all, c) {
  const pk = phoneKey(c.phone), em = c.email || "";
  return (pk || em) ? all.filter(o => o.id !== c.id && ((pk && phoneKey(o.phone) === pk) || (em && o.email === em))) : [];
}
const clientPast = c => (Array.isArray(c.past) ? c.past : []).map(p => ({ kind: normKind(p.kind), date: ymdOk(p.date) ? p.date : null, label: String(p.label || ""),
  createdAt: p.createdAt || null, goneAt: p.goneAt || null, ...(p.deleted ? { deleted: true } : {}) })).sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
// The client's most recent event, live or gone: what the sheet shows for a card whose plans are all gone.
function clientLast(v, c, withDeleted) {   // withDeleted: the memory row's fallback, when a deleted event is all a past client had
  const all = [...clientEvents(v, c.id), ...clientPast(c)].filter(e => withDeleted || !e.deleted);
  return all.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))[0] || null;
}
function clientOut(v, c, all, today) {
  const events = clientEvents(v, c.id);
  return { id: c.id, name: c.name || "", phone: c.phone || "", email: c.email || "", notes: c.notes || "", next: stepOut(c.next),
    events, past: clientPast(c), memory: clientMemory(v, c, events, today), createdAt: c.createdAt || null, updatedAt: c.updatedAt || null,
    matches: clientMatches(all, c).map(o => ({ id: o.id, name: o.name || "", phone: o.phone || "", email: o.email || "", last: clientLast(v, o) })) };
}
const clientRow = c => ({ id: c.id, name: c.name || "", phone: c.phone || "", email: c.email || "", next: stepOut(c.next) });
// The fields the venue types, checked the same way on every route. Changes `c` in place → an error code, or null.
function clientFields(c, b) {
  if (b.name !== undefined) c.name = String(b.name == null ? "" : b.name).trim().slice(0, VCLI_NAME_MAX);
  if (b.phone !== undefined) { const s = String(b.phone == null ? "" : b.phone).trim(); if (s && !normPhone(s)) return "bad_phone"; c.phone = s ? normPhone(s) : ""; }
  if (b.email !== undefined) { const s = String(b.email == null ? "" : b.email).trim(); if (s && !normEmail(s)) return "bad_email"; c.email = s ? normEmail(s) : ""; }
  if (b.notes !== undefined) c.notes = String(b.notes == null ? "" : b.notes).slice(0, NOTES_MAX);
  if (b.next !== undefined) {
    if (b.next === null) c.next = null;
    else {
      const text = String((b.next && b.next.text) || "").trim().slice(0, STEP_MAX), due = b.next && b.next.due;
      if (!text || (due != null && due !== "" && !ymdOk(due))) return "bad_step";
      c.next = { text, due: ymdOk(due) ? due : null, at: Date.now() };
    }
  }
  c.updatedAt = Date.now();
  return null;
}
// An event of a card is gone (deleted a year after it, or emptied from the trash): the card keeps its kind, date and name.
async function clientEventGone(env, vid, row, rec, now, deleted) {
  if (!row || !row.clientId) return;
  const e = { kind: rec ? kindOf(rec) : normKind(row.kind), date: (rec && rec.weddingDate) || row.date || null, label: String(row.label || (rec && rec.name) || "").slice(0, VCLI_NAME_MAX),
    createdAt: (rec && rec.createdAt) || row.createdAt || null, goneAt: now, ...(deleted ? { deleted: true } : {}) };
  await kvUpdate(env, vcliKey(vid, row.clientId), c => { if (!c) return null; pushPast(c, e); return c; });
}
// What the venue sees happen on one event, newest first: codes and times (venue.html words them), never a device.
const VTL_AUDIT = ["date", "rotate", "invite", "revoke", "open", "save", "restore", "locked", "amelie", "amelie_off", "amelie_table", "amelie_table_off", "find_on", "find_off"];
function eventTimeline(w, p) {
  const out = [], add = (at, code, more) => { if (at) out.push({ at, code, ...(more || {}) }); };
  add(w.createdAt, "created");
  add(w.linkAt, "sent");
  add(p.seenAt, "seen");
  add(p.clientSavedAt, "saved");
  add(p.notesGoneAt, "notes_gone");
  for (const a of (Array.isArray(p.audit) ? p.audit : []))
    if (VTL_AUDIT.includes(a.what) && (a.who === "support" || !["open", "save", "restore"].includes(a.what)))
      add(a.last || a.t, "audit", { what: a.what, who: a.who || "", n: a.n || 1, ...(a.what === "date" ? { d: a.d || null } : {}), ...(a.what === "invite" && a.h ? { h: a.h } : {}) });
  return out.sort((a, b) => b.at - a.at).slice(0, TIMELINE_MAX);
}
// Events created before the console learnt when a link was sent and opened have no such dates: the console does not
// call them "not sent" or "never opened". Set once, the first time it is needed.
async function clientTrackSince(env) {
  const m = safeParse(await env.PLANS.get("meta:clienttrack"));
  if (m && m.since) return m.since;
  const since = Date.now(); await env.PLANS.put("meta:clienttrack", JSON.stringify({ since })); return since;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const parts = new URL(request.url).pathname.replace(/^\/+|\/+$/g, "").split("/");
    const newClient = request.headers.get("X-Client") === "2";
    try {
      if (parts[0] === "health" && parts.length === 1 && request.method === "GET") {
        await env.PLANS.get("meta:schema");
        return json({ ok: true, mail: mailOn(env) });
      }
      // ---------------- plans ----------------
      if (parts[0] === "plans") {
        if (parts.length === 1 && request.method === "POST") {
          // New couple plans come from a purchase (admin / claim link). A couple who already has one may put more online.
          const body = await request.json().catch(() => ({}));
          if (body.plan != null && !isPlan(body.plan)) return json({ error: "bad_plan" }, 422);
          if (tooBig(body.plan)) return json({ error: "plan too large" }, 413);
          if (body.plan) delete body.plan._seatsOnly;   // a new plan made from a view link's copy is an ordinary plan
          let coupleId = null, rootId = null, parentKind = null, ok = await ownerOk(request, env);
          if (!ok && body.parentId) {
            const parent = safeParse(await env.PLANS.get("plan:" + String(body.parentId)));
            if (parent && ownerOf(parent).type === "couple" && eq(request.headers.get("X-Edit-Key") || "", parent.editKey)) {
              const PL = await planLife(env, parent, String(body.parentId));
              if (PL.over) return json({ error: "wedding_over" }, 403);   // no new plans after the wedding
              if (PL.phase !== "full") return json({ error: "not_open", life: lifeOut(PL, parent, false) }, 403);   // extra plans only once the room is open
              ok = true; coupleId = parent.coupleId || null; parentKind = kindOf(parent);   // an extra plan is part of the same event
              if (!coupleId) rootId = parent.rootId || String(body.parentId);   // no licence record: the first plan stands for the customer (Amelie's budget)
            }
          }
          if (!ok) return json({ error: "not_allowed" }, 403);
          cleanPlan(body.plan);
          const holder = coupleId ? safeParse(await env.PLANS.get("couple:" + coupleId)) : null, gone = [];
          if (coupleId && guestTables(body.plan) > FREE_TABLES && freeCapped(holder)) return json({ error: "free_limit", max: FREE_TABLES }, 403);   // a free plan's extra plans hold no more than it does
          if (coupleId) {   // the ceiling on extra plans: the licence lists them; one that was removed since makes room, and leaves the list below
            const max = freeCapped(holder) ? EXTRA_PLANS_FREE : EXTRA_PLANS; let live = 0;
            for (const pid of new Set((holder && holder.plans) || [])) { if (await env.PLANS.get("plan:" + pid)) live++; else gone.push(pid); }
            if (live >= max) return json({ error: "plans_limit", max }, 403);
          } else if (rootId && !(await rateTake(env, "extraplans", rootId, EXTRA_PLANS, DAY))) return json({ error: "rate_limited" }, 429, { "Retry-After": "3600" });   // no licence record, so no list to count (only a plan made with the admin key): the same number, per day. A limit of time, so the answer of a spent limit: removing a plan would not make room
          const id = rnd(22), editKey = rnd(28), readKey = rnd(24);
          const rec = { name: String(body.name || "Untitled").slice(0, 120), plan: body.plan ?? null, editKey, readKey, owner: { type: "couple" }, coupleId, ...(rootId ? { rootId } : {}), kind: parentKind || normKind(body.kind), keyGen: 0, createdAt: Date.now(), updated: Date.now() };
          if (coupleId) {   // an extra plan of a couple who bought TakeaSeat: recorded on the licence (erased with it)
            const lic = await kvUpdate(env, "couple:" + coupleId, cp => { if (!cp || cp.deletedAt) return null; cp.plans = [...(cp.plans || []).filter(x => !gone.includes(x)), id]; return cp; });
            if (!lic.obj || lic.obj.deletedAt) return json({ error: "not_allowed" }, 403);
          }
          await env.PLANS.put("plan:" + id, JSON.stringify(rec));
          return json({ id, editKey, readKey, updated: rec.updated });
        }
        const id = parts[1], key = "plan:" + id;
        if (!id) return json({ error: "not found" }, 404);
        const rec = safeParse(await env.PLANS.get(key));
        if (!rec) return (parts.length === 2 && request.method === "DELETE") ? json({ ok: true }) : json({ error: "not found" }, 404);
        if (rec.deletedAt) return json({ error: "deleted" }, 410);   // in the venue's trash: only the admin can bring it back
        const a = await access(request, env, id, rec);

        if (parts.length === 2 && request.method === "GET") {
          if (!a) {   // plans that existed before the change keep id-only reads for a short grace (old tabs, old view links)
            const noKey = !["X-Edit-Key", "X-Venue-Key", "X-Support-Key", "X-View-Key"].some(h => request.headers.get(h));
            if (noKey && rec.legacyOpenUntil && Date.now() < rec.legacyOpenUntil) return json({ name: rec.name, plan: seatsOnly(rec.plan), updated: rec.updated, role: "viewer", legacy: true });
            return denied(request, rec);
          }
          let readKey = rec.readKey;
          if (!readKey && (a.role === "couple" || a.role === "venue")) {   // safety net; the boot migration mints these
            const r = await kvUpdate(env, key, cur => { if (!cur) return null; if (!cur.readKey) cur.readKey = rnd(24); return { __obj: cur, __res: cur.readKey }; });
            readKey = r && r.res;
          }
          const out = { name: rec.name, plan: a.role === "viewer" ? seatsOnly(rec.plan) : rec.plan, updated: rec.updated, role: a.role, perms: a.perms, owner: { type: a.owner.type }, template: !!rec.template, kind: kindOf(rec) };
          if (a.owner.type === "venue") {
            const v = safeParse(await env.PLANS.get("venue:" + a.owner.venueId));
            if (v) { out.owner.venueName = v.name; if (a.role === "couple") out.owner.venueContact = v.contact || ""; if (a.role === "venue" && isCompany(v)) out.owner.company = true; if (isOffice(v)) out.owner.office = true; }
          }
          if (a.role === "couple" && a.owner.type === "couple" && rec.coupleId) {   // the couple's own recovery email
            const c = safeParse(await env.PLANS.get("couple:" + rec.coupleId));
            if (c && c.planId === id) { out.email = c.email || null; out.mail = mailOn(env); }
            // A free plan counts as opened at most once a day: that is what keeps it from the idle cleanup (freeSweep).
            if (c && c.free && (!c.seenAt || Date.now() - c.seenAt > DAY || c.idleWarnedAt))
              await kvUpdate(env, "couple:" + c.id, cp => { if (!cp) return null; cp.seenAt = Date.now(); delete cp.idleWarnedAt; return cp; });
          }
          if (rec.coupleId && a.role !== "viewer" && freeCapped(safeParse(await env.PLANS.get("couple:" + rec.coupleId)))) out.free = { max: FREE_TABLES };   // the planner stops at this many
          if (a.role === "couple" || a.role === "venue") { out.readKey = readKey || null; if (rec.legacyOpenUntil > Date.now()) out.legacyOpenUntil = rec.legacyOpenUntil; }
          if (a.role === "venue" && !rec.template) { out.couplePerms = normPerms(rec.perms, ALL_OPEN); out.layoutSet = a.layoutSet; }
          if (a.role === "support") {
            out.supportExpires = rec.support.expires;
            await kvUpdate(env, key, cur => (cur && addAudit(cur, "support", "open", 30 * 60000)) ? cur : null);
          }
          // The venue's sheet asks one thing of its client's link: has it ever been opened. The first open only, never each one.
          if (a.role === "couple" && a.owner.type === "venue" && !rec.seenAt && !rec.template)
            await kvUpdate(env, key, cur => { if (!cur || cur.seenAt) return null; cur.seenAt = Date.now(); return cur; });
          if (a.role !== "viewer") {
            out.support = supportActive(rec) ? { expires: rec.support.expires, by: rec.support.by || "", ...(a.full ? { message: rec.support.message || "" } : {}) } : null;
            out.audit = (rec.audit || []).slice(-20);
            if (rec.resetAt) out.resetAt = rec.resetAt;
            if (!rec.template) out.amelie = amelieOut(rec.amelie, rec, env);   // whether a link is connected and its state — never the key
            if (!rec.template) out.find = findOut(rec.find);   // the door-list QR: its token IS given to a writer, who prints it — never to a view link
            if (!rec.template && kindOf(rec) === "company") out.door = doorOut(rec.door);   // «Είσοδος»: the staff link, company events only
          }
          const L = await planLife(env, rec, id), directCouple = a.role === "couple" && a.owner.type === "couple";
          out.life = lifeOut(L, rec, directCouple || a.role === "venue", directCouple ? COUPLE_DATE_CHANGES : DATE_CHANGES);   // never for extra plans
          if (a.role === "couple") { const cp = couplePerms(a, L); out.perms = cp || andPerms(a.perms, { floor: false, decor: false, layout: false, tables: false, seats: false, labels: false }); }
          return json(out);
        }
        if (parts.length === 2 && request.method === "PUT") {
          if (!a) return denied(request, rec);
          if (!a.write) return json({ error: "read_only" }, 403);
          const PL = await planLife(env, rec, id);
          if (PL.locked) return json({ error: "locked", life: lifeOut(PL, rec, false) }, 403);   // after the wedding: view only
          const phasePerms = a.role === "couple" ? couplePerms(a, PL) : undefined;
          if (phasePerms === null) return json({ error: "not_open", life: lifeOut(PL, rec, false) }, 403);   // not yet open / frozen after a date change
          const body = await request.json().catch(() => ({}));
          // A seats-only copy (what a view link reads) is never saved over the plan it was cut from: the writer who sends
          // one is answered with the full plan, as after any conflict.
          const seatsCopy = !!(body.plan && typeof body.plan === "object" && body.plan._seatsOnly);
          if (seatsCopy || (body.baseUpdated != null && rec.updated && body.baseUpdated < rec.updated)) {
            return json({ error: "conflict", updated: rec.updated, name: rec.name, plan: rec.plan }, 409);
          }
          let plan, enforced = false;
          if (body.plan !== undefined) {
            if (!isPlan(body.plan)) return json({ error: "bad_plan" }, 422);
            if (tooBig(body.plan)) return json({ error: "plan too large" }, 413);
            cleanPlan(body.plan);
            plan = pinCounters(rec.plan, body.plan);
            if (rec.plan && Array.isArray(rec.plan.tables)) {
              const longs = new Set(rec.plan.tables.filter(t => t && t.shape === "rect").map(t => String(t.id)));
              if (longs.size) plan.tables.forEach(t => { if (t && t.shape === "round" && longs.has(String(t.id))) t.shape = "rect"; });
            }
            const actsForVenue = a.owner.type === "venue" && (a.role === "venue" || a.role === "support");   // on a venue plan only the venue can invite support
            if (actsForVenue) plan = stampVenue(rec.plan, plan);
            else if (phasePerms && PL.phase === "names" && !isPlan(rec.plan)) {   // first upload: the starting room, no more
              // Counted exactly as the planner's local cap counts (guestTableCount / labTrim): the first honour table is free,
              // any further honour table is one of the 8. A plan the planner allowed must arrive whole.
              let rest = 0, head = false;
              const keep = plan.tables.filter(t => { if (t && t.shape === "head" && !head) return head = true; return ++rest <= STARTER_GUEST_TABLES; });
              if (keep.length !== plan.tables.length) { plan = { ...plan, tables: keep }; enforced = true; }
            }
            else if (phasePerms && PL.phase === "names") { const e = enforcePerms(rec.plan, plan, phasePerms, a.owner.type === "venue"); enforced = reverted(e, plan); plan = e; }   // the room opens 30 days before
            else if (a.restricted && a.layoutSet) { const e = enforcePerms(rec.plan, plan, a.perms, true); enforced = reverted(e, plan); plan = e; }
            else if (a.owner.type === "venue") plan = enforcePerms(rec.plan, plan, ALL_OPEN, true);   // keeps the authorship of decor items
            const before = planStats(rec.plan), after = planStats(plan);
            if (before.guests >= 5 && after.guests === 0 && body.allowWipe !== true) {
              return json({ error: "wipe_refused", guests: before.guests, updated: rec.updated }, 422);
            }
            // A free plan: never more than FREE_TABLES guest tables, whoever saves. A save that adds none is let through,
            // so a plan can never be stuck unable to save its names.
            if (rec.coupleId && guestTables(plan) > FREE_TABLES && guestTables(plan) > guestTables(rec.plan)
              && freeCapped(safeParse(await env.PLANS.get("couple:" + rec.coupleId)))) return json({ error: "free_limit", max: FREE_TABLES, updated: rec.updated }, 403);
          }
          const newName = (body.name && !a.restricted && a.role !== "support") ? String(body.name).slice(0, 120) : null;   // support never renames
          // The type is corrected by exactly whoever may rename the event: the same mistake, the same hand.
          const newKind = (!a.restricted && a.role !== "support" && !rec.template) ? kindIn(body) : undefined;
          const now = Date.now();
          const r = await kvUpdate(env, key, cur => {
            if (!cur) return { __res: "gone" };
            if (cur.updated !== rec.updated) return { __res: "raced" };
            if (plan !== undefined) { cur.plan = plan; if ((a.role === "venue" || a.role === "support") && !cur.layoutAt && a.owner.type === "venue") cur.layoutAt = now; }
            if (newName) cur.name = newName;
            if (newKind !== undefined) cur.kind = newKind;
            if (a.role === "support") addAudit(cur, "support", "save", 30 * 60000);
            if (a.role === "couple" && a.owner.type === "venue") { cur.clientSavedAt = now; if (!cur.seenAt) cur.seenAt = now; }   // the venue's sheet: the client's last change (phase 3)
            cur.updated = now;
            return { __obj: cur, __res: "ok" };
          });
          if (r.res === "gone") return json({ error: "not found" }, 404);
          if (r.res === "raced") { const c = safeParse(await env.PLANS.get(key)) || rec; return json({ error: "conflict", updated: c.updated, name: c.name, plan: c.plan }, 409); }
          if (plan !== undefined && rec.plan) await pushHistory(env, id, rec);
          if ((a.role === "venue" || a.role === "support") && a.owner.type === "venue" && plan !== undefined && !rec.layoutAt) await markVenueLayout(env, a.owner.venueId, id);
          if (newName && a.owner.type === "venue" && a.role === "venue") await renameVenueWedding(env, a.owner.venueId, id, newName);
          if (newKind !== undefined && a.owner.type === "venue") await kvUpdate(env, "venue:" + a.owner.venueId, v => { if (!v) return null; const w = (v.weddings || []).find(x => x.planId === id); if (!w || w.kind === newKind) return null; w.kind = newKind; return v; });
          // An old planner ignores {enforced}; a 409 makes it adopt the whole (enforced) plan.
          if (enforced && !newClient) return json({ error: "conflict", updated: now, name: newName || rec.name, plan }, 409);
          return json({ ok: true, updated: now, ...(enforced ? { enforced: true, plan } : {}) });
        }
        if (parts.length === 2 && request.method === "DELETE") {
          if (!a) return denied(request, rec);
          if (a.owner.type === "venue") return json({ error: "use_console" }, 403);   // a venue's wedding is deleted from the venue console
          if (a.role !== "couple") return json({ error: "unauthorized" }, 403);        // support can't delete a couple's plan
          await purgePlan(env, id, rec);
          if (rec.coupleId) await kvUpdate(env, "couple:" + rec.coupleId, c => { if (!c || c.planId !== id) return null; c.deletedAt = Date.now(); return c; });
          return json({ ok: true });
        }
        if (parts.length === 3 && parts[2] === "history" && request.method === "GET") {
          if (!a) return denied(request, rec);
          if (!a.write) return json({ error: "read_only" }, 403);
          const h = safeParse(await env.PLANS.get("hist:" + id)) || [];
          return json({ versions: h.slice().reverse().map(v => ({ updated: v.updated, name: v.name, ...planStats(v.plan) })) });
        }
        if (parts.length === 3 && parts[2] === "restore" && request.method === "POST") {
          if (!a) return denied(request, rec);
          if (!a.write) return json({ error: "read_only" }, 403);
          const RL = await planLife(env, rec, id);
          if (RL.locked) return json({ error: "locked", life: lifeOut(RL, rec, false) }, 403);
          const rPerms = a.role === "couple" ? couplePerms(a, RL) : undefined;
          if (rPerms === null) return json({ error: "not_open", life: lifeOut(RL, rec, false) }, 403);
          const body = await request.json().catch(() => ({}));
          const h = safeParse(await env.PLANS.get("hist:" + id)) || [];
          const v = h.find(x => x.updated === Number(body.updated));
          if (!v || !isPlan(v.plan)) return json({ error: "version not found" }, 404);
          cleanPlan(v.plan);   // a version kept from before plans were cleaned on the way in
          let plan = pinCounters(rec.plan, v.plan), enforced = false;
          if (rPerms && RL.phase === "names") { const e = enforcePerms(rec.plan, plan, rPerms, a.owner.type === "venue"); enforced = reverted(e, plan); plan = e; }
          else if (a.restricted && a.layoutSet) { const e = enforcePerms(rec.plan, plan, a.perms, true); enforced = reverted(e, plan); plan = e; }   // an old version never undoes the venue's locks
          // Who was told their table: a message that has gone out is not undone by bringing an older version back, or its
          // old mark would call a guest «told» who has since been told another table. A plan with no marks takes the version's.
          if (rec.plan && rec.plan.told != null) plan = { ...plan, told: rec.plan.told };
          const before = planStats(rec.plan), after = planStats(plan);
          if (before.guests >= 5 && after.guests === 0 && body.allowWipe !== true) return json({ error: "wipe_refused", guests: before.guests }, 422);
          if (rec.plan) await pushHistory(env, id, rec);
          const now = Date.now();
          const r = await kvUpdate(env, key, cur => { if (!cur) return null; cur.plan = plan; if (v.name && !a.restricted && a.role !== "support") cur.name = v.name;
            if (a.role === "support") addAudit(cur, "support", "restore"); cur.updated = now; return cur; });
          return json({ ok: true, updated: now, name: r.obj ? r.obj.name : rec.name, plan, enforced });
        }
        // ---- support invitation: the owner lets TakeaSeat in for a while ----
        if (parts.length === 3 && parts[2] === "support" && (request.method === "POST" || request.method === "DELETE")) {
          if (!a) return denied(request, rec);
          if (!a.full || a.role === "support") return json({ error: "unauthorized" }, 403);
          if (request.method === "POST") {
            const body = await request.json().catch(() => ({}));
            const hours = Math.max(1, Math.min(SUPPORT_MAX_H, parseInt(body.hours, 10) || SUPPORT_DEFAULT_H));
            const grant = { key: rnd(28), expires: Date.now() + hours * 3600000, message: String(body.message || "").slice(0, 500), createdAt: Date.now(), by: a.role };
            await kvUpdate(env, key, cur => { if (!cur) return null; cur.support = grant; addAudit(cur, a.role, "invite", 0, { h: hours }); return cur; });
            await addIndex(env, "support:index", id);
            if (a.owner.type === "venue") await mirrorVenueSupport(env, a.owner.venueId, id, grant.expires);
            return json({ ok: true, expires: grant.expires });
          }
          await kvUpdate(env, key, cur => { if (!cur) return null; if (cur.support) { cur.support = null; addAudit(cur, a.role, "revoke"); } return cur; });
          await removeIndex(env, "support:index", id);
          if (a.owner.type === "venue") await mirrorVenueSupport(env, a.owner.venueId, id, null);
          return json({ ok: true });
        }
        // ---- a couple's own "new links": other devices and old links stop working ----
        if (parts.length === 3 && parts[2] === "rotate" && request.method === "POST") {
          if (!a) return denied(request, rec);
          if (!(a.role === "couple" && a.owner.type === "couple")) return json({ error: "unauthorized" }, 403);
          let gone = null;
          const r = await kvUpdate(env, key, cur => { if (!cur) return null;
            cur.editKey = rnd(28); cur.readKey = rnd(24); cur.keyGen = (cur.keyGen || 0) + 1; cur.legacyOpenUntil = null; addAudit(cur, "couple", "rotate");
            gone = amelieDropFor(cur, "couple", "couple"); return cur; });
          AMELIE_MEM.delete(id);
          amelieTableDrop(env, id, gone);
          return json({ ok: true, editKey: r.obj.editKey, readKey: r.obj.readKey });
        }
        if (parts.length === 3 && parts[2] === "email" && request.method === "POST") {   // the couple changes its recovery email (confirmed by mail)
          if (!a) return denied(request, rec);
          if (!(a.role === "couple" && a.owner.type === "couple" && rec.coupleId)) return json({ error: "unauthorized" }, 403);
          const c = safeParse(await env.PLANS.get("couple:" + rec.coupleId));
          if (!c || c.planId !== id) return json({ error: "unauthorized" }, 403);   // the licence's main plan only
          if (!mailOn(env)) return json({ error: "mail_off" }, 503);
          const b = await readBody(request);
          const email = normEmail(b.email); if (!email) return json({ error: "bad_email" }, 400);
          if (!(await rateTake(env, "verify", "c:" + c.id, VERIFY_PER_DAY, DAY)) || !(await mailAllowed(env, email, "verify", VERIFY_PER_DAY))) return json({ error: "rate_limited" }, 429);
          const t = await mintToken(env, { kind: "verify-couple", cid: c.id, email }, VERIFY_TTL);
          await kvUpdate(env, "couple:" + c.id, cp => { if (!cp) return null; cp.pendingVerify = t; return cp; });
          if (!send(env, email, mailMsg(b.lang || c.lang, "verify", { name: c.name, link: plannerUrl(env, b.lang || c.lang) + "#verify=" + t }))) return json({ error: "mail_failed" }, 503);
          return json({ ok: true, pending: maskEmail(email) });
        }
        if (parts.length === 3 && parts[2] === "date" && request.method === "POST") {   // the wedding date: the couple on its own plan, the venue on its wedding
          if (!a) return denied(request, rec);
          if (!((a.role === "couple" && a.owner.type === "couple") || (a.role === "venue" && !rec.template))) return json({ error: "unauthorized" }, 403);
          const b = await readBody(request);
          const L = await planLife(env, rec, id);
          if (L.child) return json({ error: "unauthorized" }, 403);   // an extra plan follows the main plan's date
          const direct = a.role === "couple";   // a couple who bought directly: one change, then view-only until 14 days before
          if (direct && (L.phase === "waiting" || L.phase === "frozen")) return json({ error: "not_open", life: lifeOut(L, rec, false) }, 403);
          if (a.role === "venue" && a.owner.type === "venue") {   // the free year is judged on the date here too (see afterTrialDate)
            const ov = safeParse(await env.PLANS.get("venue:" + a.owner.venueId));
            if (afterTrialDate(ov, normYmd(b.date))) return trialDenied(ov);
          }
          let err = null;
          const r = await kvUpdate(env, key, cur => { if (!cur) return null; const before = cur.weddingDate || null; err = applyDate(cur, b.date, L, false, direct ? COUPLE_DATE_CHANGES : DATE_CHANGES, direct);
            if (err) return { __res: null };
            if (before !== cur.weddingDate) addAudit(cur, a.role, "date", 0, { d: cur.weddingDate });
            return cur; });
          if (err) return json({ error: err }, err === "bad_date" ? 400 : 403);
          if (!r.obj) return json({ error: "not found" }, 404);
          if (a.owner.type === "venue") await kvUpdate(env, "venue:" + a.owner.venueId, v => { if (!v) return null; const w = (v.weddings || []).find(x => x.planId === id); if (!w || w.date === r.obj.weddingDate) return null; w.date = r.obj.weddingDate; return v; });
          return json({ ok: true, life: lifeOut(await planLife(env, r.obj, id), r.obj, true, direct ? COUPLE_DATE_CHANGES : DATE_CHANGES) });
        }
        if (parts.length === 3 && parts[2] === "pdf" && request.method === "GET") {   // floor plan / keepsake — also after the wedding
          if (!a) return denied(request, rec);
          if (!env.PDF || typeof env.PDF.render !== "function") return json({ error: "pdf_off" }, 503);
          const q = new URL(request.url).searchParams;
          const mode = q.get("mode") === "keepsake" ? "keepsake" : "floor", lang = langOf(q.get("lang"));
          const L = await planLife(env, rec, id);
          let venueName = "";
          if (a.owner.type === "venue") { const v = safeParse(await env.PLANS.get("venue:" + a.owner.venueId)); venueName = v ? v.name : ""; }
          const drawn = a.role === "viewer" ? seatsOnly(rec.plan) : rec.plan;   // a view link's PDF holds no more than its screen
          const render = env.PDF.render(isPlan(drawn) ? drawn : { tables: [] }, { name: rec.name, weddingDate: L.weddingDate, venueName, mode, lang, kind: kindOf(rec) });
          render.catch(() => {});   // failures surface while the body streams (the server answers 500)
          return pdfResponse(render, rec.name, mode, lang);
        }
        if (parts.length === 3 && parts[2] === "legacy-off" && request.method === "POST") {
          if (!a) return denied(request, rec);
          if (!(a.role === "couple" || a.role === "venue")) return json({ error: "unauthorized" }, 403);
          await kvUpdate(env, key, cur => { if (!cur || !cur.legacyOpenUntil) return null; cur.legacyOpenUntil = null; return cur; });
          return json({ ok: true });
        }
        // ---- Amelie: connect / disconnect the couple's RSVP link, and fetch its answers for the planner to merge ----
        // Whoever may write guest names (couple, venue, support with an open grant); a view link never. `updated` never moves.
        if (parts[2] === "amelie" && ((parts.length === 3 && (request.method === "PUT" || request.method === "DELETE")) || (parts.length === 4 && parts[3] === "pull" && request.method === "POST") || (parts.length === 4 && parts[3] === "table" && request.method === "PUT"))) {
          if (!a) return denied(request, rec);
          if (!a.write) return json({ error: "read_only" }, 403);
          if (request.method === "DELETE") {   // forgetting the key is always allowed, even after the lock
            let gone = null;
            await kvUpdate(env, key, cur => { if (!cur || !cur.amelie) return null; gone = cur.amelie; delete cur.amelie; addAudit(cur, a.role, "amelie_off"); return cur; });
            AMELIE_MEM.delete(id);
            amelieTableDrop(env, id, gone);
            return json({ amelie: amelieOut(null) });
          }
          if (parts[3] === "table") {   // the tick «send the finder link to the invitation»: beside the server's queue, like a pull
            if (!rec.amelie || !rec.amelie.key) return json({ error: "not_connected" }, 412);
            const b = await readBody(request);
            if (typeof b.on !== "boolean") return json({ error: "bad_request" }, 400);
            if (b.on) {   // unticking is always allowed, like switching the finder off
              if (rec.amelie.dead) return json({ error: "amelie_gone" }, 404);
              if (!(await amelieWritable(env, rec, id, a))) return json({ error: "not_writable" }, 409);
              if (!rec.amelie.canTable) return json({ error: "table_unsupported" }, 409);
            }
            await kvUpdate(env, key, cur => { const am = cur && cur.amelie; if (!am) return null;
              const t = am.table || {};
              if (!!t.on === b.on && !(b.on && t.refused)) return null;
              if (!!t.on !== b.on) addAudit(cur, a.role, b.on ? "amelie_table" : "amelie_table_off", 30 * 60000);
              am.table = { ...t, on: b.on }; delete am.table.refused;   // ticking again asks once more
              return cur; });
            await amelieTableSync(env, id);   // the answer says whether Amelie has it
            const now = safeParse(await env.PLANS.get(key));
            return json({ amelie: amelieOut(now && now.amelie, now, env) });
          }
          if (parts.length === 4) {
            if (!rec.amelie || !rec.amelie.key) return json({ error: "not_connected" }, 412);
            if (rec.amelie.dead) return json({ error: "amelie_gone" }, 404);   // never asked again with this key
            if (!(await amelieWritable(env, rec, id, a))) return json({ error: "not_writable" }, 409);
            const b = await readBody(request);
            return ameliePull(env, id, (typeof b.since === "string" && AMELIE_VER.test(b.since)) ? b.since : null);   // any other `since` is simply not sent
          }
          if (!(await amelieWritable(env, rec, id, a))) return json({ error: "not_writable" }, 409);
          const b = await readBody(request);
          const k = amelieKeyOf(b.link);
          if (!k) return json({ error: "bad_link" }, 400);   // checked here, before anything is stored or anyone is called
          let gone = null;
          const r = await kvUpdate(env, key, cur => { if (!cur) return null; const old = cur.amelie, now = Date.now();
            gone = (old && old.key !== k) ? old : null;   // another invitation: our table link comes off the old one
            // The same key again keeps what Amelie said about it (a dead key stays dead: pasting it again costs no failed call).
            cur.amelie = (old && old.key === k) ? { ...old, at: now, by: a.role }
              : { key: k, at: now, by: a.role, lastVersion: null, lastPullAt: null, dead: false, retryAt: null, callAt: null, ok: false };
            addAudit(cur, a.role, "amelie"); return cur; });
          AMELIE_MEM.delete(id);
          if (!r.obj) return json({ error: "not found" }, 404);
          amelieTableDrop(env, id, gone);
          return json({ amelie: amelieOut(r.obj.amelie, r.obj, env) });
        }
        // ---- the guest finder: switch the door-list QR on or off, or rotate its key ----
        // Whoever may write guest names (couple, venue, support with an open grant); a view link never. The key IS returned
        // to them — they print it on the QR. `updated` never moves: this is not a change to the plan.
        if (parts.length === 3 && parts[2] === "find" && request.method === "PUT") {
          if (!a) return denied(request, rec);
          if (!a.write) return json({ error: "read_only" }, 403);
          const L = await planLife(env, rec, id);
          const b = await readBody(request);
          if (typeof b.on !== "boolean") return json({ error: "bad_request" }, 400);
          // A locked plan takes no new door list — but switching the one that is running OFF (and dropping the printed
          // QR's key with it) must never be refused: the window outlives the lock by two days, and the venue's only
          // stop button is this one.
          if (L.locked && b.on) return json({ error: "locked", life: lifeOut(L, rec, false) }, 403);
          const rotate = b.rotate === true, now = Date.now();
          if (b.on && !L.weddingDate) return json({ error: "no_date" }, 409);   // without a date the window cannot exist
          let minted = null, dropped = null;
          const r = await kvUpdate(env, key, cur => {
            if (!cur) return null;
            const old = (cur.find && typeof cur.find === "object") ? cur.find : null;
            if (!b.on && !old) return { __res: "none" };   // nothing to switch off: nothing is stored, nothing is logged
            const f = { key: (old && old.key) || null, on: b.on, at: (old && old.at) || now, by: a.role, rotatedAt: (old && old.rotatedAt) || null };
            if (!f.key || rotate) { dropped = (old && old.key) || null; minted = f.key = rnd(FIND_KEY_LEN); if (dropped) f.rotatedAt = now; }
            if (b.on && !(old && old.on)) f.at = now;       // `at` = since when it has been on
            cur.find = f;
            // Only a real change is logged. A no-op call (switching on what is already on) is a supported, repeatable
            // call, and the log holds 50 entries: logging every one of them would let anyone with a writing key — support
            // included — flush the plan's whole access log in a loop. The throttle folds a burst of real changes into one.
            const changed = !old || !old.key || !!old.on !== !!b.on || !!dropped;
            if (changed) addAudit(cur, a.role, dropped ? "find_rotated" : b.on ? "find_on" : "find_off", 30 * 60000);   // a first key is not a rotation
            if (changed && dropped && !b.on) addAudit(cur, a.role, "find_off", 30 * 60000);   // rotated and switched off in one go: the log says both
            return { __obj: cur, __res: "ok" };
          });
          if (r.res === "none") return json({ find: findOut(null) });
          if (!r.obj) return json({ error: "not found" }, 404);
          if (dropped) await env.PLANS.delete("find:" + dropped);   // every QR already printed with the old key stops working
          if (minted) await env.PLANS.put("find:" + minted, JSON.stringify({ id, day: todayAthens(), n: 0 }));
          else await kvUpdate(env, "find:" + r.obj.find.key, cur => (cur && cur.id === id) ? null : { __obj: { id, day: todayAthens(), n: 0 } });   // repair a lost index row without clearing today's count
          if (r.obj.amelie && r.obj.amelie.table) later(env, amelieTableSync(env, id));   // a new code or a switch reaches the invitation too
          return json({ find: findOut(r.obj.find) });
        }
        // ---- «Είσοδος»: switch the door staff's link on or off, or give it a new key. The same rules as the finder's
        // switch, plus: company events only. Switching OFF keeps the arrivals already marked (it may come back on).
        if (parts.length === 3 && parts[2] === "door" && request.method === "PUT") {
          if (!a) return denied(request, rec);
          if (!a.write) return json({ error: "read_only" }, 403);
          if (rec.template) return json({ error: "bad_request" }, 400);
          const L = await planLife(env, rec, id);
          const b = await readBody(request);
          if (typeof b.on !== "boolean") return json({ error: "bad_request" }, 400);
          if (b.on && kindOf(rec) !== "company") return json({ error: "not_company" }, 409);
          if (L.locked && b.on && !doorOpen(L)) return json({ error: "locked", life: lifeOut(L, rec, false) }, 403);
          if (b.on && !L.weddingDate) return json({ error: "no_date" }, 409);
          const rotate = b.rotate === true, now = Date.now();
          let minted = null, dropped = null;
          const r = await kvUpdate(env, key, cur => {
            if (!cur) return null;
            const old = (cur.door && typeof cur.door === "object") ? cur.door : null;
            if (!b.on && !old) return { __res: "none" };
            const f = { key: (old && old.key) || null, on: b.on, at: (old && old.at) || now, by: a.role, rotatedAt: (old && old.rotatedAt) || null };
            if (!f.key || rotate) { dropped = (old && old.key) || null; minted = f.key = rnd(FIND_KEY_LEN); if (dropped) f.rotatedAt = now; }
            if (b.on && !(old && old.on)) f.at = now;
            cur.door = f;
            const changed = !old || !old.key || !!old.on !== !!b.on || !!dropped;
            if (changed) addAudit(cur, a.role, dropped ? "door_rotated" : b.on ? "door_on" : "door_off", 30 * 60000);
            if (changed && dropped && !b.on) addAudit(cur, a.role, "door_off", 30 * 60000);
            return { __obj: cur, __res: "ok" };
          });
          if (r.res === "none") return json({ door: doorOut(null) });
          if (!r.obj) return json({ error: "not found" }, 404);
          if (dropped) await env.PLANS.delete("door:" + dropped);   // every phone holding the old link stops working
          if (minted) await env.PLANS.put("door:" + minted, JSON.stringify({ id, day: todayAthens(), n: 0 }));
          else await kvUpdate(env, "door:" + r.obj.door.key, cur => (cur && cur.id === id) ? null : { __obj: { id, day: todayAthens(), n: 0 } });
          await unarchive(env, id);   // the sweep must see this plan again, to erase the arrivals when the window ends
          return json({ door: doorOut(r.obj.door), window: doorWindow(L) });
        }
        // Who has arrived: for whoever works on the plan (never a view link). Ids and times only; the planner has the names.
        if (parts.length === 3 && parts[2] === "arrivals" && request.method === "GET") {
          if (!a) return denied(request, rec);
          if (a.role === "viewer" || rec.template) return json({ error: "read_only" }, 403);
          const L = await planLife(env, rec, id);
          const marks = arrOf(safeParse(await env.PLANS.get("arr:" + id)));
          return json({ arrivals: marks, ...doorCounts(rec.plan, marks), window: doorWindow(L), door: doorOut(rec.door) });
        }
      }
      // ---------------- the guest finder: PUBLIC, no credential — a guest at the door scans the QR and types their name ----------------
      if (parts[0] === "find" && parts.length === 1) {
        if (request.method !== "POST") return json({ error: "method" }, 405);
        // Nothing is ever taken from the URL: the token belongs in the fragment on the guest's page and in this body, so
        // that it is never in a URL we are sent, in a Referer, or in anybody's access log.
        if ([...new URL(request.url).searchParams.keys()].length) return json({ error: "bad_request" }, 400);
        const b = await readBody(request);
        const a = await findLookup(env, b.token, b.q, false);   // the one lookup; the owner's tester calls it with probe = true
        return json(a.body, a.status, a.headers);               // the guest is told the answer and never the reason behind it
      }
      // ---------------- «Είσοδος»: the door staff's phone. The token in the body, never the URL, as with /find ----------------
      if (parts[0] === "door" && (parts.length === 1 || (parts.length === 2 && parts[1] === "mark"))) {
        if (request.method !== "POST") return json({ error: "method" }, 405);
        if ([...new URL(request.url).searchParams.keys()].length) return json({ error: "bad_request" }, 400);
        const b = await readBody(request);
        const r = parts.length === 1 ? await doorLookup(env, b) : await doorMark(env, b);
        return json(r.body, r.status, r.headers);
      }
      // ---------------- claim: a couple opens the link TakeaSeat sent (once; the same device may retry briefly) ----------------
      if (parts[0] === "claim" && parts.length === 1 && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const token = String(body.token || ""), nonce = String(body.nonce || "").slice(0, 64);
        if (token.length < 20) return json({ error: "claim_invalid" }, 404);
        const r = await kvUpdate(env, "claim:" + token, c => {
          if (!c) return { __res: { error: "claim_invalid" } };
          if (c.usedAt) {
            if (nonce && c.nonce === nonce && Date.now() - c.usedAt < CLAIM_RETRY) return { __res: { again: c } };
            return { __res: { error: "claim_used", at: c.usedAt } };
          }
          if (Date.now() - (c.createdAt || 0) > CLAIM_TTL) return { __res: { error: "claim_expired" } };
          c.usedAt = Date.now(); c.nonce = nonce;
          return { __obj: c, __res: { first: c } };
        });
        const res = r.res || {};
        if (res.error) return json({ error: res.error, at: res.at || null }, res.error === "claim_invalid" ? 404 : 410);
        const c = res.first || res.again;
        const done = await kvUpdate(env, "plan:" + c.planId, cur => { if (!cur) return null;
          if ((cur.keyGen || 0) !== (c.gen || 0)) return { __res: null };   // the keys changed since this link was issued (reset / new links)
          const out = { id: c.planId, editKey: cur.editKey, readKey: cur.readKey, name: cur.name, updated: cur.updated };
          if (res.first) { addAudit(cur, "couple", c.reset ? "claim_reset" : "claim", 0, { d: device(request) }); return { __obj: cur, __res: out }; }
          return { __res: out }; });
        if (!done.res) return json({ error: "claim_used", at: c.usedAt || null }, 410);
        // The customer's other plans come with the same link (`more`): when TakeaSeat renews the links, theirs are
        // renewed too, and this is the one link the customer is sent. The planner adds them to its list (doClaim).
        const lic = c.cid ? safeParse(await env.PLANS.get("couple:" + c.cid)) : null, more = [];
        for (const pid of new Set((lic && lic.plans) || [])) {
          if (pid === c.planId) continue;
          const x = await kvUpdate(env, "plan:" + pid, cur => { if (!cur || cur.coupleId !== c.cid) return null;
            const out = { id: pid, editKey: cur.editKey, readKey: cur.readKey, name: cur.name, updated: cur.updated };
            if (res.first) { addAudit(cur, "couple", c.reset ? "claim_reset" : "claim", 0, { d: device(request) }); return { __obj: cur, __res: out }; }
            return { __res: out }; });
          if (x.res) more.push(x.res);
        }
        if (res.first && c.cid) await kvUpdate(env, "couple:" + c.cid, cp => { if (!cp) return null; cp.claimedAt = Date.now(); cp.claimToken = null; if (cp.mailed && cp.mailedTo && cp.mailedTo === cp.email) cp.emailVerified = true; return cp; });
        return json(more.length ? { ...done.res, more } : done.res);
      }
      // ---------------- email: self-service recovery and verified changes ----------------
      if (parts[0] === "recover" && parts.length === 1 && request.method === "POST") {
        if (!mailOn(env)) return json({ error: "mail_off" }, 503);
        const b = await readBody(request);
        const email = normEmail(b.email); if (!email) return json({ error: "bad_email" }, 400);
        const lang = langOf(b.lang);
        const ix = safeParse(await env.PLANS.get("email:" + email));
        if (ix && await mailAllowed(env, email, "recover")) await recoverMail(env, email, lang, ix);   // the answer is the same whether or not the address is ours
        return json({ ok: true });
      }
      if (parts[0] === "recover" && parts[1] === "couple" && parts.length === 2 && request.method === "POST") {
        const b = await readBody(request);
        const t = await takeToken(env, b.token, ["couple-recover"], b.nonce);
        if (t.error) return json({ error: t.error, at: t.at || null }, t.error === "token_invalid" ? 404 : 410);
        const c = safeParse(await env.PLANS.get("couple:" + t.data.cid)); if (!c) return json({ error: "token_invalid" }, 404);
        if ((c.lgen || 0) !== (t.data.lg || 0)) return json({ error: "token_used" }, 410);   // the address changed after this link was sent
        const plans = [];
        for (const pid of [c.planId, ...(c.plans || [])]) {
          const r = await kvUpdate(env, "plan:" + pid, cur => { if (!cur || cur.coupleId !== c.id) return null;
            if (pid === c.planId && (cur.keyGen || 0) !== (t.data.gen || 0)) return { __res: "stale" };   // keys changed since the mail was sent
            const out = { id: pid, editKey: cur.editKey, readKey: cur.readKey, name: cur.name, updated: cur.updated };
            if (!t.again) { addAudit(cur, "couple", "recover", 0, { d: device(request) }); return { __obj: cur, __res: out }; }
            return { __res: out }; });
          if (r.res === "stale") return json({ error: "token_used" }, 410);
          if (r.res) plans.push(r.res);
        }
        return json({ plans });
      }
      if (parts[0] === "recover" && parts[1] === "venue" && parts.length === 2 && request.method === "POST") {
        const b = await readBody(request);
        const provided = b.secret != null && String(b.secret).trim() !== "";
        let secret = provided ? String(b.secret).replace(/[^A-Za-z0-9]/g, "") : "";
        if (provided && secret.length < 12) return json({ error: "too_short" }, 400);   // checked before the link is used up
        const t = await takeToken(env, b.token, ["venue-recover", "venue-setup"], b.nonce);
        if (t.error) return json({ error: t.error, at: t.at || null }, t.error === "token_invalid" ? 404 : 410);
        const v = safeParse(await env.PLANS.get("venue:" + t.data.vid)); if (!v) return json({ error: "token_invalid" }, 404);
        const mark = String(b.token).slice(0, 16);
        if (t.again) return v.keyTok === mark ? json({ ok: true, key: v.key, venueId: v.id }) : json({ error: "token_used" }, 410);
        if ((v.lgen || 0) !== (t.data.lg || 0)) return json({ error: "token_used" }, 410);   // a newer key, address or link retired this one
        if (!provided) secret = rnd(28);
        const newKey = v.id + "." + secret;
        await rotateVenueCredentials(env, v.id, newKey, true);
        await kvUpdate(env, "venue:" + v.id, cur => { if (!cur) return null; if (t.data.email && t.data.email === cur.email) cur.emailVerified = true; cur.keyPrivate = true; cur.keyTok = mark; return cur; });
        // A self-signup becomes real here: opening the link proves the address, and only now is the free year spent
        // for that ΑΦΜ. Until this moment the claim is "pending" and expires with the link.
        if (v.trial && v.signupId && !v.trial.verifiedAt) {
          const at = Date.now();
          // The 365 days start HERE, not when the form was filled in: the link lives a week and until it is opened
          // there is no usable console, so a venue that opens it on the sixth day would get 359 days of the year the
          // terms promise. The dates written at signup were only a provisional label on an account nobody could use.
          const startYmd = todayAthens(), endYmd = addDays(startYmd, TRIAL_DAYS - 1), endsAt = athensMidnight(addDays(endYmd, 1));
          const rv = await kvUpdate(env, "venue:" + v.id, cur => { if (!cur || !cur.trial || cur.trial.verifiedAt) return null;
            const fresh = onTrial(cur);   // untouched since the signup — if Andreas has already sold them a season, his dates stand
            if (fresh) { cur.license = { ...cur.license, seasonStart: startYmd, seasonEnd: endYmd };
              cur.trial = { ...cur.trial, startedAt: at, endsAt, seasonEnd: endYmd, verifiedAt: at }; }
            else cur.trial = { ...cur.trial, verifiedAt: at };
            cur.emailVerified = true; return { __obj: cur, __res: fresh }; });
          const fresh = !!(rv && rv.res);
          await kvUpdate(env, "signup:" + v.signupId, s => { if (!s || s.status !== "pending") return null; s.status = "verified"; s.verifiedAt = at; if (fresh) s.trialEndsAt = endsAt; return s; });
          if (v.afm) await kvUpdate(env, "afm:" + v.afm, c => { if (!c || c.status === "trial") return null; c.status = "trial"; c.at = at; return c; });
          console.log("signup: a venue opened its setup link — the free year is now spent for that ΑΦΜ");
        }
        return json({ ok: true, key: newKey, venueId: v.id });
      }
      // ---------------- the public signup: a venue gives itself a console ----------------
      // The ONLY unauthenticated write that creates an account, so it is written to tell a stranger nothing. Every
      // outcome below answers {ok:true}; what actually happened is said by mail, and only to an address that is
      // already ours — exactly as /recover does. The guards are, in order: a shape the form already checked, three
      // signups a day per address (the ip bucket), the mail limits per address, and a ceiling on the pending queue.
      if (parts[0] === "signup" && parts[1] === "venue" && parts.length === 2 && request.method === "POST") {
        if (!mailOn(env)) return json({ error: "mail_off" }, 503);   // the setup link IS the signup — there is no other way in
        const b = await readBody(request);
        const name = oneLine(b.name, 120);   // one line: it is shown in lists and goes into mails
        const afm = validAfm(b.afm), email = normEmail(b.email), phone = normPhone(b.phone), lang = langOf(b.lang);
        if (!name) return json({ error: "bad_name" }, 400);
        if (!afm) return json({ error: "bad_afm" }, 400);
        if (!email) return json({ error: "bad_email" }, 400);
        if (!phone) return json({ error: "bad_phone" }, 400);
        if (b.terms !== true) return json({ error: "terms_required" }, 400);
        const office = b.custType === "organiser";   // the only other word this route takes: a company buys through Andreas, per event
        if (!(await rateTake(env, "signup", clientIp(request), SIGNUPS_PER_IP_DAY, 86400000))) return json({ error: "rate_limited" }, 429, { "Retry-After": "3600" });
        const now = Date.now();
        const claim = safeParse(await env.PLANS.get("afm:" + afm));
        // Every branch below answers the same thing and ends by leaving SOMETHING in the mailbox that just wrote to
        // us: the setup link if there is one to send, otherwise a line that says nothing about this ΑΦΜ or that
        // address. Silence was the worst answer we had — a real business whose number someone else had already used
        // was told nothing at all, on screen or by mail, and had nothing to act on.
        const ack = async to => { if (to && await mailAllowed(env, to, "signup")) send(env, to, mailMsg(lang, "signupAck", {})); };
        // 1. This business has already had its free year. Said in plain Greek — by mail, to the address it registered.
        if (claim && claim.status === "trial") {
          if (claim.email && await mailAllowed(env, claim.email, "signup")) send(env, claim.email, mailMsg(claim.lang || lang, "afmUsed", { afm }));
          if (email !== claim.email) await ack(email);
          console.log("signup: refused — that ΑΦΜ has already had its free year");
          return json({ ok: true });
        }
        // 2. A signup for this business is already waiting: re-send ITS link to ITS address. Never a second venue,
        //    and never to an address someone else has just typed in.
        if (claim && claim.status === "pending") {
          const s = safeParse(await env.PLANS.get("signup:" + claim.signupId));
          const sv = (s && s.venueId) ? safeParse(await env.PLANS.get("venue:" + s.venueId)) : null;
          if (s && sv && await mailAllowed(env, s.email, "signup") && await mailSetupLink(env, sv, s.email))
            await kvUpdate(env, "signup:" + s.id, cur => { if (!cur) return null; cur.resentAt = now; cur.resent = (cur.resent || 0) + 1; return cur; });
          if (!s || email !== s.email) await ack(email);
          console.log("signup: a pending signup for that ΑΦΜ was asked for again");
          return json({ ok: true });
        }
        // 3. This address is already ours. One pending signup per address: the link is sent again, and NOTHING on the
        //    pending record moves. This request proves only that someone knows the address — a venue's address is on
        //    its own website — so it may not rewrite that venue's ΑΦΜ or its name. A real mistype has two honest
        //    cures: the signup expires in 7 days and the claim goes back, or Andreas deletes the row.
        const ix = safeParse(await env.PLANS.get("email:" + email));
        const mine = (ix && Array.isArray(ix.venues)) ? ix.venues : [];
        let waiting = null;
        for (const vid of mine) { const vv = safeParse(await env.PLANS.get("venue:" + vid)); if (vv && vv.signupId && vv.trial && !vv.trial.verifiedAt) { waiting = vv; break; } }
        if (waiting) {
          console.log("signup: a pending signup on that address was asked for again");
          if (await mailAllowed(env, email, "signup") && await mailSetupLink(env, waiting, email))
            await kvUpdate(env, "signup:" + waiting.signupId, cur => { if (!cur) return null; cur.resentAt = now; cur.resent = (cur.resent || 0) + 1; return cur; });
          return json({ ok: true });
        }
        if (mine.length) {
          if (await mailAllowed(env, email, "signup")) send(env, email, mailMsg(lang, "haveConsole", { link: baseUrl(env) + "/venue.html" + (office ? "?of=1" : "") + "#recover" }));
          console.log("signup: refused — that address already runs a console");
          return json({ ok: true });
        }
        // 4. A new business.
        // The ceiling counts only the signups of the last DAY. Counting every pending row meant a flood could close
        // the route for the whole seven days a row lives — the funnel shut by strangers, with nothing in the console
        // saying so. Windowed, the door opens again by itself tomorrow, and Andreas is told while it is closing.
        const open = await pendingToday(env, now);
        if (open >= SIGNUPS_PENDING_MAX) { console.log("signup: the pending queue is full — refused"); await floodAlert(env, open); return json({ error: "busy" }, 503, { "Retry-After": "3600" }); }
        if (open + 1 >= Math.floor(SIGNUPS_PENDING_MAX * 0.8)) await floodAlert(env, open + 1);
        const id = rnd(10), sid = rnd(16);
        const startYmd = todayAthens(), endYmd = addDays(startYmd, TRIAL_DAYS - 1), trialEndsAt = athensMidnight(addDays(endYmd, 1));
        const v = { id, name, contact: "", notes: "", email, lang,
          key: id + "." + rnd(28), keyRotated: false, keyPrivate: true,   // random and shown to nobody: the mailed link is the only door
          license: normLicense({ type: "seasonal", seasonStart: startYmd, seasonEnd: endYmd, autoRenew: false }),
          used: 0, weddings: [], active: true, createdAt: now, defaultPerms: { ...VENUE_DEFAULT },
          afm, phone, selfSignup: true, signupId: sid, termsAt: now, ...(office ? { custType: "organiser" } : {}),
          trial: { startedAt: now, endsAt: trialEndsAt, seasonEnd: endYmd, verifiedAt: null, signupId: sid } };
        await env.PLANS.put("venue:" + id, JSON.stringify(v));
        await addIndex(env, "venues:index", id);
        await indexEmail(env, email, "venue", id, true);
        const s = { id: sid, venueId: id, name, afm, email, phone, lang, status: "pending", termsAt: now, ...(office ? { custType: "organiser" } : {}),
          createdAt: now, expiresAt: now + SIGNUP_TTL, verifiedAt: null, trialEndsAt };
        await env.PLANS.put("signup:" + sid, JSON.stringify(s));
        await addIndex(env, "signups:index", sid);
        await env.PLANS.put("afm:" + afm, JSON.stringify({ afm, status: "pending", signupId: sid, venueId: id, email, lang, at: now }));
        // If the mail cannot leave, nothing above is usable — the signup simply stays pending, a second try re-sends
        // it (case 2), and the sweep gives the ΑΦΜ back in 7 days. The admin console shows the failure meanwhile.
        if (await mailAllowed(env, email, "signup")) await mailSetupLink(env, v, email);
        const o = await ownerRec(env);   // Andreas is the only person who runs this: one short line, not a database row
        if (o.email && o.emailVerified && await mailAllowed(env, o.email, "ownersignup", OWNER_MAILS_PER_DAY))
          send(env, o.email, mailMsg(o.lang, office ? "ownerSignupOffice" : "ownerSignup", { name, afm, email, phone, until: fmtDay(trialEndsAt - 1, o.lang), link: baseUrl(env) + "/admin.html" }));
        console.log("signup: a new venue signed itself up (free year to " + endYmd + ")");
        return json({ ok: true });
      }
      // ---------------- the free online plan: anyone gives themselves one, by email ----------------
      // Like the venue signup, every outcome answers {ok:true} and only mail says what happened, so the form tells a
      // stranger nothing about an address. An address that already has anything with us gets its own links again
      // (exactly /recover's mail), never a second plan. The plan exists from here, but nobody can open it until the mailed
      // link is opened, and a link never opened takes the plan with it when it expires (freeSweep).
      if (parts[0] === "signup" && parts[1] === "free" && parts.length === 2 && request.method === "POST") {
        if (!mailOn(env)) return json({ error: "mail_off" }, 503);   // the mailed link IS the way in
        const b = await readBody(request);
        const name = oneLine(b.name, 120), email = normEmail(b.email), lang = langOf(b.lang), kind = normKind(b.kind), date = String(b.date || "");
        if (!name) return json({ error: "bad_name" }, 400);
        if (!email) return json({ error: "bad_email" }, 400);
        const today = todayAthens();
        if (!ymdOk(date) || date < today || date > addDays(today, DATE_AHEAD_DAYS)) return json({ error: "bad_date" }, 400);
        if (b.terms !== true) return json({ error: "terms_required" }, 400);
        if (!(await rateTake(env, "freesignup", clientIp(request), FREE_PER_IP_DAY, DAY))) return json({ error: "rate_limited" }, 429, { "Retry-After": "3600" });
        if (typeof b.website === "string" && b.website.trim()) { console.log("free: the bot trap caught one"); return json({ ok: true }); }
        const ix = safeParse(await env.PLANS.get("email:" + email));
        if (ix && ((ix.couples || []).length || (ix.venues || []).length)) {
          if (await mailAllowed(env, email, "signup")) await recoverMail(env, email, lang, ix);
          console.log("free: that address already has a plan or a console — its links went to it again");
          return json({ ok: true });
        }
        if (!(await rateTake(env, "freesignup", "all", FREE_DAY_MAX, DAY))) {   // a flood can never fill the database: the door opens again by itself tomorrow
          console.log("free: the sign-up is at its daily ceiling — refused");
          return json({ error: "busy" }, 503, { "Retry-After": "3600" });
        }
        const now = Date.now(), cid = rnd(10), planId = rnd(22), token = rnd(32);
        await env.PLANS.put("plan:" + planId, JSON.stringify({ name, plan: null, editKey: rnd(28), readKey: rnd(24), owner: { type: "couple" }, coupleId: cid, kind, keyGen: 0,
          weddingDate: date, opensAt: null, createdAt: now, updated: now, audit: [] }));
        const c = { id: cid, name, kind, contact: "", email, lang, createdAt: now, free: true, termsAt: now, claimAt: now, planId, claimToken: token, claimedAt: null,
          ...(kind === "company" ? { custType: "company" } : {}) };
        const mailed = !!(await mailAllowed(env, email, "signup")) && send(env, email, mailMsg(lang, "freeClaim",
          { name, n: String(FREE_TABLES), link: plannerUrl(env, lang) + "#claim=" + token, recover: plannerUrl(env, lang) + "#recover" }), { k: "couple", id: cid });
        c.mailed = !!mailed; if (mailed) c.mailedTo = email;
        await env.PLANS.put("couple:" + cid, JSON.stringify(c));
        await env.PLANS.put("claim:" + token, JSON.stringify({ cid, planId, createdAt: now, gen: 0 }));
        await addIndex(env, "couples:index", cid);
        await indexEmail(env, email, "couple", cid, true);
        console.log("free: a new free plan (" + kind + ")");
        return json({ ok: true });
      }
      // ---------------- the site's contact form: a stranger's message becomes a «Νέα επαφή» ----------------
      // Phase 4 of OPERATIONS-PLAN.md. Every accepted message answers {ok:true}, whether it made a new contact or joined
      // one with the same address, so the form tells nobody whether an address is known. The guards, in order: the shape
      // (a fixed field list, each capped), five a day per address (ip), the bot trap, and a ceiling on the whole form per
      // day, so a flood can never fill «Πελάτες» or crowd out his own «+ Νέα επαφή». server.mjs adds a burst limit and
      // demands JSON from our own origin, as for the signup.
      if (parts[0] === "contact" && parts.length === 1 && request.method === "POST") {
        const b = await readBody(request);
        const c = contactFields(b);
        if (c.error) return json({ error: c.error }, 400);
        const f = c.f;
        if (!(await rateTake(env, "contact", clientIp(request), CONTACT_PER_IP_DAY, 86400000))) return json({ error: "rate_limited" }, 429, { "Retry-After": "3600" });
        // the trap: a field no person sees. A bot that fills it is told "sent", and nothing is written or mailed.
        if (typeof b.website === "string" && b.website.trim()) { console.log("contact: the bot trap caught one"); return json({ ok: true }); }
        const o = await ownerRec(env);
        if (!(await rateTake(env, "contact", "all", CONTACT_DAY_MAX, 86400000))) {
          console.log("contact: the form is at its daily ceiling — refused");
          if (o.email && o.emailVerified && await mailAllowed(env, o.email, "contactfull", 1))
            send(env, o.email, mailMsg(o.lang, "ownerContactFull", { max: String(CONTACT_DAY_MAX), link: baseUrl(env) + "/admin.html" }));
          return json({ error: "busy" }, 503, { "Retry-After": "3600" });
        }
        const now = Date.now(), act = { id: rnd(10), t: now, kind: "contact", source: "form", text: contactText(f) };
        // The same address writing again joins its contact instead of a second row. One that «Δεν προχώρησε» has a new
        // message nobody has answered: «Νέα επαφή» again. A contact at 2 or 3 keeps its stage; his mail says it wrote.
        let lead = null;
        for (const lid of [...(safeParse(await env.PLANS.get("leads:index")) || [])].reverse()) {
          const l = safeParse(await env.PLANS.get("lead:" + lid));
          if (l && l.email === f.email) { lead = l; break; }
        }
        const again = !!lead;
        if (lead) {
          const r = await kvUpdate(env, "lead:" + lead.id, cur => { if (!cur) return null;
            if (cur.lost) { delete cur.lost; cur.stage = 1; cur.moves = [...(cur.moves || []), { at: now, stage: 1 }].slice(-MOVES_MAX); }
            if (!cur.name) cur.name = f.name;
            if (!cur.phone && f.phone) cur.phone = f.phone;
            if (!cur.date && f.date) cur.date = f.date;
            if (!cur.place && f.place) cur.place = f.place;
            if (f.noMail) cur.noMail = true;   // a "no" sticks; ticking nothing the second time is not a "yes"
            cur.contactAt = now; cur.updatedAt = now; return cur; });
          lead = r.obj || lead;
          await kvUpdate(env, "act:l:" + lead.id, a => [...(Array.isArray(a) ? a : []), act].slice(-ACT_MAX));
          console.log("contact: a known address wrote again — added to its contact");
        } else {
          if ((safeParse(await env.PLANS.get("leads:index")) || []).length >= LEAD_MAX) { console.log("contact: «Πελάτες» is full — refused"); return json({ error: "busy" }, 503, { "Retry-After": "3600" }); }
          const id = rnd(12);
          lead = { id, name: f.name, source: "form", type: f.type, date: f.date, place: f.place, email: f.email, phone: f.phone, afm: "",
            stage: 1, notes: "", lang: f.lang, ...(f.noMail ? { noMail: true } : {}), createdAt: now, updatedAt: now, moves: [] };
          await env.PLANS.put("lead:" + id, JSON.stringify(lead));
          await env.PLANS.put("act:l:" + id, JSON.stringify([act]));
          await addIndex(env, "leads:index", id);
          console.log("contact: a new contact from the site's form");
        }
        // their "we got it": three an hour and three a day per address, like every mail to an address we were only told
        if (await mailAllowed(env, f.email, "contact", 3)) send(env, f.email, mailMsg(f.lang, "contactAck", {}));
        // his: bounded by the ceiling above, so no per-hour cap that would drop the fourth real message of a busy evening
        if (o.email && o.emailVerified) {
          const L = langOf(o.lang), W = CONTACT_WORDS[L] || CONTACT_WORDS.el, M = MAILS[L];
          const known = (await knownCustomers(env, { email: f.email, phone: f.phone }, "l:" + lead.id)).slice(0, 3).map(k => k.name || k.email || k.phone).filter(Boolean);
          send(env, o.email, { ...mailMsg(L, "ownerContact", { topic: contactTopicEl(f), name: f.name, kind: W[f.kind],
            date: f.date ? fmtDay(Date.parse(f.date + "T12:00:00Z"), L) : W.none, place: f.place || W.none, email: f.email, phone: f.phone || W.none,
            message: f.message || W.none, nomail: lead.noMail ? M.contactNoMail : "", known: known.length ? fill(M.contactKnown, { list: known.join(", ") }) : "",
            again: again ? M.contactAgain : "", link: baseUrl(env) + "/admin.html" }), replyTo: f.email });
        }
        return json({ ok: true });
      }
      if (parts[0] === "verify" && parts.length === 1 && request.method === "POST") {
        const b = await readBody(request);
        const t = await takeToken(env, b.token, ["verify-couple", "verify-venue", "verify-owner"], b.nonce);
        if (t.error) return json({ error: t.error }, t.error === "token_invalid" ? 404 : 410);
        if (t.again) return json({ ok: true, email: t.data.email });
        const email = normEmail(t.data.email); if (!email) return json({ error: "token_invalid" }, 404);
        if (t.data.kind === "verify-owner") {   // the address becomes the way back into the admin console only from here
          const tk = String(b.token);
          const r = await kvUpdate(env, "meta:owner", cur => { cur = cur || {}; if (cur.pendingVerify !== tk) return { __res: null };
            const old = cur.email || "";
            return { __obj: { ...cur, email, emailVerified: true, pendingVerify: null, pendingEmail: "", lgen: (cur.lgen || 0) + 1 }, __res: old }; });
          if (r.res === null) return json({ error: "token_used" }, 410);   // a newer confirmation link replaced this one
          const lang = langOf(r.obj && r.obj.lang);
          if (r.res && r.res !== email) send(env, r.res, mailMsg(lang, "ownerEmailChanged", { email: maskEmail(email) }));
          else send(env, email, mailMsg(lang, "ownerEmailSet", {}));
          console.log("admin: the recovery address was confirmed");
          return json({ ok: true, email });
        }
        if (t.data.kind === "verify-couple") {
          const tk = String(b.token);
          const r = await kvUpdate(env, "couple:" + t.data.cid, c => { if (!c) return null; if (c.pendingVerify !== tk) return { __res: null };
            const old = c.email || ""; c.email = email; c.emailVerified = true; c.pendingVerify = null; if (old !== email) nextGen(c); return { __obj: c, __res: old }; });
          if (!r.obj) return json({ error: "token_invalid" }, 404);
          if (r.res === null) return json({ error: "token_used" }, 410);   // a newer confirmation link replaced this one
          const old = r.res; await indexEmail(env, old, "couple", t.data.cid, false); await indexEmail(env, email, "couple", t.data.cid, true);
          await kvUpdate(env, "plan:" + r.obj.planId, cur => { if (!cur) return null; addAudit(cur, "couple", "email"); return cur; });
          if (old && old !== email) send(env, old, mailMsg(r.obj.lang, "changed", { name: r.obj.name, email: maskEmail(email), by: MAILS[langOf(r.obj.lang)].byOwner }));
          return json({ ok: true, email });
        }
        const tk = String(b.token);
        const r = await kvUpdate(env, "venue:" + t.data.vid, v => { if (!v) return null; if (v.pendingVerify !== tk) return { __res: null };
          const old = v.email || ""; v.email = email; v.emailVerified = true; v.pendingVerify = null; if (old !== email) nextGen(v); return { __obj: v, __res: old }; });
        if (!r.obj) return json({ error: "token_invalid" }, 404);
        if (r.res === null) return json({ error: "token_used" }, 410);
        const old = r.res; await indexEmail(env, old, "venue", t.data.vid, false); await indexEmail(env, email, "venue", t.data.vid, true);
        if (old && old !== email) send(env, old, mailMsg(r.obj.lang, "changed", { name: r.obj.name, email: maskEmail(email), by: MAILS[langOf(r.obj.lang)].byOwner }));
        return json({ ok: true, email });
      }
      // ---------------- codes (device linking; the code is a shared secret) ----------------
      if (parts[0] === "codes" && parts.length === 2 && parts[1]) {
        const code = parts[1].toLowerCase();
        if (code.length < MIN_CODE_LEN) return json({ error: "code too short" }, 400);
        const key = "code:" + code;
        if (request.method === "GET") {
          const idx = safeParse(await env.PLANS.get(key)) || { plans: [] };
          return json({ plans: (idx.plans || []).filter(Boolean).map(p => ({ id: p.id, name: p.name, updated: p.updated })) });   // never keys
        }
        if (request.method === "POST") {
          const body = await request.json().catch(() => ({}));
          if (!body.id) return json({ error: "missing id" }, 400);
          const rec = safeParse(await env.PLANS.get("plan:" + body.id));
          if (!rec) return json({ error: "unknown plan" }, 404);
          const idx = safeParse(await env.PLANS.get(key)) || { plans: [] };
          const prev = (idx.plans || []).find(p => p && p.id === body.id);
          // Only the couple's edit key or the plan's venue key can link a device (never support, view or console keys).
          const ek = request.headers.get("X-Edit-Key") || "";
          let role = null;
          if (eq(ek, rec.editKey)) role = "couple";
          else if (ownerOf(rec).type === "venue" && eq(ek, rec.venueKey)) role = "venue";
          if (role === "couple" && prev && prev.role === "venue" && ownerOf(rec).type === "venue" && (prev.gen || 0) === (rec.venueGen || 0)) role = "venue";
          if (!prev && !role) return json({ error: "unauthorized" }, 403);
          const entry = role
            ? { id: body.id, role, gen: role === "venue" ? (rec.venueGen || 0) : (rec.keyGen || 0) }
            : { id: body.id, role: prev.role || "couple", gen: prev.gen || 0 };   // a keyless refresh never changes role or generation
          entry.name = String(body.name || rec.name || "Untitled").slice(0, 120); entry.updated = body.updated || rec.updated || Date.now();
          const r = await kvUpdate(env, key, ix => { ix = ix || { plans: [] }; ix.plans = (ix.plans || []).filter(p => p && p.id !== body.id); ix.plans.push(entry); if (ix.plans.length > 200) ix.plans = ix.plans.slice(-200); return { __obj: ix, __res: ix.plans.length }; });
          return json({ ok: true, count: r.res });
        }
        if (request.method === "DELETE") {
          const body = await request.json().catch(() => ({}));
          await kvUpdate(env, key, ix => { if (!ix) return null; ix.plans = (ix.plans || []).filter(p => p && p.id !== (body && body.id)); return ix; });
          return json({ ok: true });
        }
      }
      // ---------------- admin (owner key): venues, couples, support invitations — never plan contents ----------------
      if (parts[0] === "admin") {
        // Public — the owner forgot the admin key. The answer never says whether an address is the right one.
        if (parts[1] === "recover" && request.method === "POST" && (parts.length === 2 || (parts.length === 3 && parts[2] === "claim"))) {
          if (parts.length === 2 && !mailOn(env)) return json({ error: "mail_off" }, 503);   // a link already in a mailbox stays usable
          const b = await readBody(request);
          const o = await ownerRec(env);
          if (parts.length === 2) {
            const email = normEmail(b.email); if (!email) return json({ error: "bad_email" }, 400);
            if (o.email && o.emailVerified && email === o.email && await mailAllowed(env, email, "owner", OWNER_MAILS_PER_DAY)) {
              const t = await mintToken(env, { kind: "owner-recover", lg: o.lgen || 0, email }, RECOVER_TTL);
              send(env, email, mailMsg(o.lang, "ownerRecover", { link: baseUrl(env) + "/admin.html#recover=" + t }));
              console.log("admin: recovery link sent to the owner's address");
            }
            return json({ ok: true });
          }
          const t = await takeToken(env, b.token, ["owner-recover"], b.nonce);   // one link, one key
          if (t.error) return json({ error: t.error }, t.error === "token_invalid" ? 404 : 410);
          if (t.again) return json({ error: "token_used" }, 410);   // the key for this link was already made and mailed: never mint a second one
          if (!o.email || o.email !== t.data.email || (o.lgen || 0) !== (t.data.lg || 0)) return json({ error: "token_used" }, 410);   // the address changed after the link was sent
          const key = rnd(40), hash = await sha256hex(key), now = Date.now();
          // Retires any earlier recovery key AND every link still in flight — the key he has just filed away is the only one.
          await kvUpdate(env, "meta:owner", cur => { cur = cur || {}; return { ...cur, keyHash: hash, keyAt: now, lgen: (cur.lgen || 0) + 1 }; });
          send(env, o.email, mailMsg(o.lang, "ownerNewKey", { at: fmtDay(now, o.lang) }));
          console.log("admin: a new admin key was issued through the recovery link");
          return json({ ok: true, key });
        }
        const dbKey = !!(await ownerRec(env)).keyHash;
        if (!env.OWNER_KEY && !dbKey) return json({ error: "admin disabled — set OWNER_KEY" }, 503);
        if (!(await ownerOk(request, env))) return json({ error: "unauthorized" }, 403);
        // The owner's recovery address — the only way back into the admin console without opening the server.
        if (parts[1] === "owner" && parts.length === 2 && (request.method === "GET" || request.method === "PUT" || request.method === "PATCH")) {
          const o = await ownerRec(env);
          const state = x => ({ email: x.email || "", emailVerified: !!x.emailVerified, pending: x.pendingEmail || "", lang: langOf(x.lang), hasRecoveryKey: !!x.keyHash, keyAt: x.keyAt || null, mail: mailOn(env) });
          if (request.method === "GET") return json(state(o));
          const b = await readBody(request);
          const hasEmail = Object.prototype.hasOwnProperty.call(b, "email");
          if (request.method === "PUT" && !hasEmail) return json({ error: "bad_email" }, 400);
          if (!hasEmail) {   // PATCH without an address touches nothing but the language of the mails
            const r = await kvUpdate(env, "meta:owner", cur => { cur = cur || {}; return { ...cur, lang: langOf(b.lang || cur.lang) }; });
            return json({ ok: true, ...state(r.obj) });
          }
          const email = (b.email === "" || b.email === null) ? "" : normEmail(b.email);
          if (b.email !== "" && b.email !== null && !email) return json({ error: "bad_email" }, 400);
          if (!email) {   // removing the address needs no confirmation — it takes nothing away from anyone
            const r = await kvUpdate(env, "meta:owner", cur => { cur = cur || {}; const old = cur.email || "";
              return { __obj: { ...cur, email: "", emailVerified: false, pendingVerify: null, pendingEmail: "", lang: langOf(b.lang || cur.lang), lgen: (cur.lgen || 0) + 1 }, __res: old }; });   // links already sent stop
            if (r.res) send(env, r.res, mailMsg(r.obj.lang, "ownerEmailChanged", { email: "\u2014" }));
            console.log("admin: recovery address removed");
            return json({ ok: true, ...state(r.obj) });
          }
          // A new address counts only once it is confirmed FROM that address: one typo must never become the only way in,
          // and a stranger who reaches this console once must not be able to keep it. Same rule as couples and venues.
          if (!mailOn(env)) return json({ error: "mail_off" }, 503);
          if (!(await mailAllowed(env, email, "ownerset", OWNER_MAILS_PER_DAY))) return json({ error: "rate_limited" }, 429);
          const lang = langOf(b.lang || o.lang);
          const tok = await mintToken(env, { kind: "verify-owner", email }, VERIFY_TTL);
          if (!send(env, email, mailMsg(lang, "ownerVerify", { link: baseUrl(env) + "/admin.html#verify=" + tok }))) return json({ error: "mail_failed" }, 503);
          const r = await kvUpdate(env, "meta:owner", cur => { cur = cur || {}; return { ...cur, lang, pendingVerify: tok, pendingEmail: email }; });   // the live address does not change yet
          console.log("admin: a confirmation link was sent to a new recovery address");
          return json({ ok: true, ...state(r.obj) });
        }
        if (parts[1] === "owner" && parts[2] === "key" && parts.length === 3 && request.method === "DELETE") {
          // "There is another way in" means the env key AUTHENTICATES, not merely that it is set: a key that no longer
          // matches (a stray space in server.env, a rotated file nobody reloaded) would leave nothing behind.
          if (!env.OWNER_KEY || !eq(request.headers.get("X-Owner-Key") || "", env.OWNER_KEY)) return json({ error: "would_lock_out" }, 409);
          const r = await kvUpdate(env, "meta:owner", cur => { if (!cur) return null; return { ...cur, keyHash: null, keyAt: null, lgen: (cur.lgen || 0) + 1 }; });
          console.log("admin: the mailed admin key was revoked");
          return json({ ok: true, hasRecoveryKey: false });
        }
        if (parts[1] === "mail" && parts.length === 2 && request.method === "GET") {
          const st = (mailOn(env) && typeof env.MAIL.status === "function") ? env.MAIL.status() : {};
          return json({ enabled: mailOn(env), from: mailOn(env) ? String(env.MAIL.from || "") : "", ...st });
        }
        if (parts[1] === "settings" && parts.length === 2) {   // what happens after a wedding, for everyone (overridable below)
          if (request.method === "GET") {
            const st = await getSettings(env), ids = safeParse(await env.PLANS.get("retention:index")) || [];
            const ex = [];
            for (const pid of ids) { const r = safeParse(await env.PLANS.get("plan:" + pid)); if (r && r.retention) ex.push({ planId: pid, ...r.retention, weddingDate: r.weddingDate || null, owner: ownerOf(r).type }); }
            const pol = policyOf(st), cpol = couplePolicyOf(st);
            return json({ retention: { keepDays: pol.keepDays, lockAfter: pol.lockAfter }, coupleRetention: { keepDays: cpol.keepDays, lockAfter: cpol.lockAfter }, planExceptions: ex });
          }
          if (request.method === "PUT" || request.method === "PATCH") {
            // `retention` = venue weddings, `coupleRetention` = couples' own plans; either may be left out.
            const b = await readBody(request), ret = normRetention(b.retention), cret = normRetention(b.coupleRetention);
            const r = await kvUpdate(env, "meta:settings", st => { st = st || {}; const pol = policyOf(st), cpol = couplePolicyOf(st);
              if (ret) st.retention = { keepDays: ret.keepDays ?? pol.keepDays, lockAfter: ret.lockAfter ?? pol.lockAfter };
              if (cret) st.coupleRetention = { keepDays: cret.keepDays ?? cpol.keepDays, lockAfter: cret.lockAfter ?? cpol.lockAfter };
              return st; });
            await unarchive(env);
            const pol = policyOf(r.obj), cpol = couplePolicyOf(r.obj);
            console.log("admin: lifecycle settings " + JSON.stringify({ venues: r.obj.retention || null, couples: r.obj.coupleRetention || null }));
            return json({ ok: true, retention: { keepDays: pol.keepDays, lockAfter: pol.lockAfter }, coupleRetention: { keepDays: cpol.keepDays, lockAfter: cpol.lockAfter } });
          }
        }
        if (parts[1] === "plans" && parts.length === 4 && parts[3] === "retention" && (request.method === "PUT" || request.method === "DELETE")) {
          const pid = parts[2], ret = request.method === "PUT" ? normRetention(await readBody(request)) : null;
          if (request.method === "PUT" && !ret) return json({ error: "bad_request" }, 400);
          const r = await kvUpdate(env, "plan:" + pid, rec => { if (!rec) return null; if (ret) rec.retention = ret; else delete rec.retention; return rec; });
          if (!r.obj) return json({ error: "not found" }, 404);
          if (ret) await addIndex(env, "retention:index", pid); else await removeIndex(env, "retention:index", pid);
          await unarchive(env);   // its extra plans follow it, so not just this one entry
          console.log("admin: plan exception " + (ret ? JSON.stringify(ret) : "removed") + " for " + pid);
          const L = await planLife(env, r.obj, pid);
          return json({ ok: true, life: { weddingDate: L.weddingDate, lockAt: L.lockAt, deleteAt: L.deleteAt, locked: L.locked, keep: L.keep } });
        }
        if (parts[1] === "venues") {
          if (parts.length === 2 && request.method === "POST") {
            const b = await readBody(request);
            const id = rnd(10), key = id + "." + rnd(28), email = normEmail(b.email), lang = langOf(b.lang);
            if (b.email && !email) return json({ error: "bad_email" }, 400);
            const afm = String(b.afm || "").trim() ? validAfm(b.afm) : "";
            if (String(b.afm || "").trim() && !afm) return json({ error: "bad_afm" }, 400);
            const lead = await leadToAdopt(env, b);
            if (lead === false) return json({ error: "lead_gone" }, 409);
            const company = b.custType === "company";   // sold with its first event: one more comes with each «+1 εκδήλωση»
            const v = { id, name: String(b.name || "Venue").slice(0, 120), contact: String(b.contact || "").slice(0, 200), notes: String(b.notes || "").slice(0, NOTES_MAX), email, lang,
              key, keyRotated: false, license: normLicense(company ? { type: "per_wedding", quota: 1 } : b.license), used: 0, weddings: [], active: true, createdAt: Date.now(), defaultPerms: { ...VENUE_DEFAULT },
              ...(b.custType === "organiser" || company ? { custType: b.custType } : {}),
              ...(afm ? { afm } : {}) };   // shown and matched («Γνωστός πελάτης»); the free-year fence is the signup's own `afm:` row, not this
            // With mail and an address, the venue sets its own key from the e-mailed link: the admin never sees one.
            let mailed = false;
            if (email && mailOn(env)) {
              v.keyPrivate = true;
              const t = await mintToken(env, { kind: "venue-setup", vid: id, lg: 0, email }, SETUP_TTL);
              mailed = send(env, email, mailMsg(lang, company ? "setupCompany" : isOffice(v) ? "setupOffice" : "setup", { name: v.name, link: baseUrl(env) + consolePath(v) + "#recover=" + t }), { k: "venue", id });
              if (!mailed) v.keyPrivate = false;
            }
            await env.PLANS.put("venue:" + id, JSON.stringify(v));
            await addIndex(env, "venues:index", id);
            await indexEmail(env, email, "venue", id, true);
            if (v.license.type === "seasonal" && ymdOk(v.license.seasonEnd)) await addDue(env, "v:" + id, v, seasonDue(v.license, "venue", addDays(todayAthens(), DUE_NEW_DAYS)));
            if (company) await addDue(env, "v:" + id, v, companyEventDue());
            if (lead) await adoptLead(env, lead.id, "v:" + id, "venue:" + id);
            return json(mailed ? { id, venue: adminVenue(v), mailed: true } : { id, key, venue: adminVenue(v), mailed: false });
          }
          if (parts.length === 2 && request.method === "GET") {
            const ids = safeParse(await env.PLANS.get("venues:index")) || [];
            const out = [];
            for (const vid of ids) { const v = safeParse(await env.PLANS.get("venue:" + vid)); if (v) out.push(adminVenue(v)); }
            return json({ venues: out });
          }
          if (parts.length === 3 && request.method === "GET") {
            const v = safeParse(await env.PLANS.get("venue:" + parts[2])); if (!v) return json({ error: "not found" }, 404);
            // Once the venue has its own key (set from an e-mailed link or changed in the console), only the venue knows it.
            const hidden = !!(v.keyRotated || v.keyPrivate);
            return json({ venue: adminVenue(v), key: hidden ? null : v.key, keyRotated: hidden });
          }
          if (parts.length === 4 && parts[3] === "reset-key" && request.method === "POST") {
            const v = safeParse(await env.PLANS.get("venue:" + parts[2])); if (!v) return json({ error: "not found" }, 404);
            if (v.email && mailOn(env)) {   // the venue gets a link to set a new key; its current key keeps working until then
              const g = await kvUpdate(env, "venue:" + v.id, cur => { if (!cur) return null; return { __obj: cur, __res: nextGen(cur) }; });   // older mailed links retire
              const t = await mintToken(env, { kind: "venue-recover", vid: v.id, lg: g.res, email: v.email }, SETUP_TTL);
              if (!send(env, v.email, mailMsg(v.lang, "venueReset", { name: v.name, link: baseUrl(env) + consolePath(v) + "#recover=" + t }), { k: "venue", id: v.id })) return json({ error: "mail_failed" }, 503);
              return json({ ok: true, mailed: true, to: maskEmail(v.email) });
            }
            const newKey = v.id + "." + rnd(28);
            await rotateVenueCredentials(env, v.id, newKey, false);
            return json({ ok: true, key: newKey, mailed: false });
          }
          if (parts.length === 4 && parts[3] === "events" && request.method === "POST") {   // a company bought one more event: it can make it at once, and the 25 € is expected
            const v0 = safeParse(await env.PLANS.get("venue:" + parts[2])); if (!v0) return json({ error: "not found" }, 404);
            if (!isCompany(v0)) return json({ error: "not_company" }, 409);
            const r = await kvUpdate(env, "venue:" + parts[2], v => { if (!v) return null; v.license = { ...normLicense(v.license, v.license), quota: ((v.license || {}).quota || 0) + 1 }; return v; });
            await addDue(env, "v:" + r.obj.id, r.obj, companyEventDue());
            return json({ ok: true, venue: adminVenue(r.obj) });
          }
          if (parts.length === 4 && parts[3] === "invoiced" && request.method === "POST") {   // the renewal invoice was sent
            const r = await kvUpdate(env, "venue:" + parts[2], v => { if (!v) return null; v.license = { ...normLicense(v.license, v.license), invoiceDue: false }; return v; });
            if (!r.obj) return json({ error: "not found" }, 404);
            return json({ venue: adminVenue(r.obj) });
          }
          if (parts[3] === "trash" && parts.length >= 4) {   // weddings a venue deleted: 14 days, restored only here
            const v = safeParse(await env.PLANS.get("venue:" + parts[2])); if (!v) return json({ error: "not found" }, 404);
            if (parts.length === 4 && request.method === "GET")
              return json({ trash: (v.trash || []).map(t => ({ planId: t.planId, label: t.label, kind: normKind(t.kind), deletedAt: t.deletedAt, purgeAt: t.purgeAt, date: t.date || null })) });
            const t = (v.trash || []).find(x => x.planId === parts[4]);
            if (parts.length === 6 && parts[5] === "restore" && request.method === "POST") {
              if (!t) return json({ error: "not found" }, 404);
              const tp = safeParse(await env.PLANS.get("plan:" + t.planId));
              if (tp) { const L = await planLife(env, tp, t.planId, { venue: v }); if (L.deleteAt && L.deleteAt <= Date.now() + 3600000) return json({ error: "past_retention", deleteAt: L.deleteAt }, 409); }
              const r = await kvUpdate(env, "plan:" + t.planId, rec => { if (!rec || !rec.deletedAt) return null; const o = ownerOf(rec); if (o.type !== "venue" || o.venueId !== v.id) return null;
                delete rec.deletedAt; delete rec.purgeAt; rec.venueKey = rnd(28); rec.venueGen = (rec.venueGen || 0) + 1; return rec; });   // fresh venue link: the console key may have changed meanwhile
              if (!r.obj || r.obj.deletedAt || ownerOf(r.obj).venueId !== v.id) return json({ error: "gone" }, 410);
              if (r.obj.amelie && r.obj.amelie.table) later(env, amelieTableSync(env, t.planId));   // back with its invitation's button
              await kvUpdate(env, "venue:" + v.id, cur => { if (!cur) return null; cur.trash = (cur.trash || []).filter(x => x.planId !== t.planId);
                cur.weddings = [...(cur.weddings || []), { planId: t.planId, label: r.obj.name || t.label, createdAt: r.obj.createdAt || t.deletedAt, editKey: r.obj.editKey,
                  venueKey: r.obj.venueKey, perms: normPerms(r.obj.perms, ALL_OPEN), layoutSet: !!r.obj.layoutAt, date: r.obj.weddingDate || null, kind: kindOf(r.obj),
                  ...(t.clientId ? { clientId: t.clientId } : {}), ...(t.linkAt ? { linkAt: t.linkAt } : {}) }]; return cur; });   // its client card follows it back
              console.log("admin: restored wedding " + t.planId + " of venue " + v.id);
              return json({ ok: true });
            }
            if (parts.length === 5 && request.method === "DELETE") {   // erase now (e.g. an erasure request)
              if (t) await purgeVenuePlan(env, v.id, t.planId);
              await kvUpdate(env, "venue:" + v.id, cur => { if (!cur) return null; cur.trash = (cur.trash || []).filter(x => x.planId !== parts[4]); return cur; });
              if (t) await clientEventGone(env, v.id, t, null, Date.now(), true);   // as the sweep does: the venue's client card keeps the event's kind, date and name
              console.log("admin: erased deleted wedding " + parts[4] + " of venue " + v.id);
              return json({ ok: true });
            }
            return json({ error: "not found" }, 404);
          }
          if (parts.length === 3 && (request.method === "PATCH" || request.method === "PUT")) {
            const b = await readBody(request);
            const email = b.email != null ? normEmail(b.email) : null;
            if (b.email != null && String(b.email).trim() && !email) return json({ error: "bad_email" }, 400);
            const afm = String(b.afm || "").trim() ? validAfm(b.afm) : "";
            if (String(b.afm || "").trim() && !afm) return json({ error: "bad_afm" }, 400);
            let trialEnd = null;   // set when this edit turns a free year into a paid season
            const r = await kvUpdate(env, "venue:" + parts[2], v => { if (!v) return null; const old = v.email || "";
              trialEnd = null; const freeTo = (v.trial && !v.trial.endedAt) ? v.trial.seasonEnd : null;   // before a licence edit moves it
              if (b.name != null) v.name = String(b.name).slice(0, 120);
              if (b.contact != null) v.contact = String(b.contact).slice(0, 200);   // PUBLIC: shown to this venue's couples
              if (b.notes != null) v.notes = String(b.notes).slice(0, NOTES_MAX);   // private: admin only (the card's notes box)
              // only a γραφείο's or a company's: a Κτήμα's ΑΦΜ may be its free-year claim (`afm:`), which this edit would leave behind
              if (b.afm != null && v.custType && !v.signupId) { if (afm) v.afm = afm; else delete v.afm; }
              if (b.retention !== undefined) { const ret = normRetention(b.retention); if (ret) v.retention = ret; else delete v.retention; }
              if (b.active != null) v.active = !!b.active;
              // Editing the dates of a venue that is on its free year MOVES the free year ("two more months"); it does
              // not quietly turn it into a paid season that renews itself. `trial:false` is how the owner says
              // "this is a subscription now" — the record keeps when it signed up, for the signups list.
              if (b.license && !isCompany(v)) { const was = onTrial(v); v.license = normLicense(b.license, v.license);   // a company's only moves by «+1 εκδήλωση»
                if (was && v.trial) v.trial = { ...v.trial, seasonEnd: v.license.seasonEnd,
                  endsAt: ymdOk(v.license.seasonEnd) ? athensMidnight(addDays(v.license.seasonEnd, 1)) : v.trial.endsAt }; }
              if (b.trial === false && v.trial) { if (!v.trial.endedAt) trialEnd = freeTo || ymdOfMs(Date.now()); v.trial = { ...v.trial, seasonEnd: null, endedAt: Date.now() }; }
              if (b.lang != null) v.lang = langOf(b.lang);
              if (email != null && email !== old) { v.email = email; v.emailVerified = false; v.pendingVerify = null; nextGen(v); }   // links sent to the old address retire
              return { __obj: v, __res: old }; });
            if (!r.obj) return json({ error: "not found" }, 404);
            if (b.retention !== undefined) await unarchive(env);   // its weddings' deletion dates may have moved
            // A free year turned into a season is the season bought: expected from the day the free year ends, a week at least.
            if (trialEnd && r.obj.license && r.obj.license.type === "seasonal" && ymdOk(r.obj.license.seasonEnd)) {
              const ld = await ledgerOf(env, "v:" + r.obj.id), due = [addDays(trialEnd, 1), addDays(todayAthens(), DUE_NEW_DAYS)].sort()[1];
              if (!ld.dues.some(d => d.src === "trial" && !d.waived)) await addDue(env, "v:" + r.obj.id, r.obj, seasonDue(r.obj.license, "convert", due));
            }
            if (email != null && email !== r.res) {
              await indexEmail(env, r.res, "venue", r.obj.id, false); await indexEmail(env, email, "venue", r.obj.id, true);
              if (r.res) send(env, r.res, mailMsg(r.obj.lang, "changed", { name: r.obj.name, email: maskEmail(email) || "—", by: MAILS[langOf(r.obj.lang)].byAdmin }));
            }
            return json({ venue: adminVenue(r.obj) });
          }
          if (parts.length === 3 && request.method === "DELETE") {   // erasure: the venue, its weddings and its template
            await eraseVenue(env, parts[2], "request");
            return json({ ok: true });
          }
        }
        // ---------------- the signups Andreas watches ----------------
        if (parts[1] === "signups") {
          if (parts.length === 2 && request.method === "GET") {
            const ids = safeParse(await env.PLANS.get("signups:index")) || [];
            const out = [];
            for (const sid of ids) { const s = safeParse(await env.PLANS.get("signup:" + sid)); if (s) out.push(await signupCard(env, s)); }
            return json({ signups: out });
          }
          // «Καθάρισμα»: every pending row older than `hours` that nobody ever opened goes, in one press, and each
          // ΑΦΜ goes back with it. One at a time was no answer to three hundred rows left by a flood.
          if (parts.length === 3 && parts[2] === "prune" && request.method === "POST") {
            const b = await readBody(request);
            const hours = Math.max(1, Math.min(24 * 30, Math.round(+b.hours || 24))), now = Date.now();
            let dropped = 0;
            for (const sid of (safeParse(await env.PLANS.get("signups:index")) || [])) {
              const s0 = safeParse(await env.PLANS.get("signup:" + sid));
              if (!s0 || s0.status !== "pending" || now - (s0.createdAt || 0) < hours * 3600000) continue;
              const v0 = s0.venueId ? safeParse(await env.PLANS.get("venue:" + s0.venueId)) : null;
              if (v0 && (v0.keyRotated || (v0.weddings || []).length || roomsOf(v0).length || (v0.trial && v0.trial.verifiedAt))) continue;   // somebody is using it: not ours to drop
              await dropSignupVenue(env, s0);
              await kvUpdate(env, "signup:" + sid, cur => { if (!cur || cur.status !== "pending") return null; cur.status = "expired"; cur.expiredAt = now; cur.venueId = null; return cur; });
              dropped++;
            }
            console.log("admin: cleared " + dropped + " pending signups older than " + hours + "h — their ΑΦΜ are free again");
            return json({ ok: true, dropped, pendingToday: await pendingToday(env, now) });
          }
          const s = parts[2] ? safeParse(await env.PLANS.get("signup:" + parts[2])) : null;
          if (!s) return json({ error: "not found" }, 404);
          if (parts.length === 4 && parts[3] === "active" && request.method === "POST") {   // switch the console off without touching anything in it
            const b = await readBody(request);
            if (typeof b.active !== "boolean") return json({ error: "bad_request" }, 400);
            const r = s.venueId ? await kvUpdate(env, "venue:" + s.venueId, v => { if (!v) return null; v.active = b.active; return v; }) : { obj: null };
            if (!r.obj) return json({ error: "gone" }, 410);
            console.log("admin: signup " + s.id + " — its venue is now " + (b.active ? "active" : "off"));
            return json({ signup: await signupCard(env, s) });
          }
          if (parts.length === 3 && request.method === "DELETE") {   // the venue, everything in it, and the free year goes back
            await eraseSignup(env, s, "request");
            console.log("admin: deleted a signup and gave its ΑΦΜ back");
            return json({ ok: true });
          }
          return json({ error: "not found" }, 404);
        }
        if (parts[1] === "couples") {
          // With mail and an address the claim link goes straight to the couple: the admin never sees it.
          const mailClaim = (c, token) => send(env, c.email, mailMsg(c.lang, "claim", { name: c.name, link: plannerUrl(env, c.lang) + "#claim=" + token, recover: plannerUrl(env, c.lang) + "#recover" }), { k: "couple", id: c.id });
          if (parts.length === 2 && request.method === "POST") {   // a couple bought TakeaSeat: a plan only they can open
            const b = await readBody(request);
            const email = normEmail(b.email), lang = langOf(b.lang);
            if (b.email && !email) return json({ error: "bad_email" }, 400);
            if (!b.weddingDate) return json({ error: "missing_date" }, 400);
            if (!ymdOk(b.weddingDate)) return json({ error: "bad_date" }, 400);
            if (b.weddingDate < todayAthens() && b.allowPast !== true) return json({ error: "past_date" }, 400);
            // The planner opens 14 days after payment (the couple's withdrawal period), or at once when the buyer asked for it in
            // writing ("start now", any date: it opens in the names phase until 30 days before, like any plan).
            const startNow = b.startNow === true;
            const paidAt = Date.now(), opensAt = startNow ? null : athensMidnight(addDays(todayAthens(), OPEN_DELAY_DAYS));
            if (opensAt && opensAt >= athensMidnight(b.weddingDate)) return json({ error: "never_opens" }, 400);   // it would open only after the wedding: "start now" or check the date
            const company = b.custType === "company" || normKind(b.kind) === "company", afm = company && String(b.afm || "").trim() ? validAfm(b.afm) : "";   // a private buyer's ΑΦΜ is never kept
            if (company && String(b.afm || "").trim() && !afm) return json({ error: "bad_afm" }, 400);
            const lead = await leadToAdopt(env, b);
            if (lead === false) return json({ error: "lead_gone" }, 409);
            const cid = rnd(10), planId = rnd(22), token = rnd(32);
            const kind = normKind(b.kind);   // a parent buying for a baptism buys exactly what a couple buys
            const name = String(b.name || (kind === "baptism" ? "Baptism" : "Wedding")).slice(0, 120);
            await env.PLANS.put("plan:" + planId, JSON.stringify({ name, plan: null, editKey: rnd(28), readKey: rnd(24), owner: { type: "couple" }, coupleId: cid, kind, keyGen: 0,
              weddingDate: b.weddingDate, opensAt, createdAt: paidAt, updated: paidAt, audit: [] }));
            const c = { id: cid, name, kind, contact: String(b.contact || "").slice(0, NOTES_MAX), email, lang, createdAt: paidAt, paidAt, startNow, claimAt: paidAt, planId, claimToken: token, claimedAt: null,
              ...(company ? { custType: "company", ...(afm ? { afm } : {}) } : {}) };
            const cret = normRetention(b.retention); if (cret) c.retention = cret;
            const mailed = !!(email && mailOn(env)) && mailClaim(c, token);
            c.mailed = mailed; if (mailed) c.mailedTo = email;
            await env.PLANS.put("couple:" + cid, JSON.stringify(c));
            await env.PLANS.put("claim:" + token, JSON.stringify({ cid, planId, createdAt: Date.now(), gen: 0 }));
            await addIndex(env, "couples:index", cid);
            await indexEmail(env, email, "couple", cid, true);
            await addDue(env, "c:" + cid, c, { id: rnd(10), what: "plan", kind, amount: PRICE_PLAN, plusVat: false, due: addDays(todayAthens(), DUE_NEW_DAYS), src: "couple" });
            if (lead) await adoptLead(env, lead.id, "c:" + cid, "couple:" + cid);
            return json(mailed ? { couple: await adminCouple(env, c), mailed: true } : { couple: await adminCouple(env, c), claimToken: token, mailed: false });
          }
          if (parts.length === 2 && request.method === "GET") {
            const ids = safeParse(await env.PLANS.get("couples:index")) || [];
            const out = [];
            for (const cid of ids) { const c = safeParse(await env.PLANS.get("couple:" + cid)); if (c) out.push(await adminCouple(env, c)); }
            return json({ couples: out });
          }
          if (parts.length === 3 && (request.method === "PATCH" || request.method === "PUT")) {
            const b = await readBody(request);
            const email = b.email != null ? normEmail(b.email) : null;
            if (b.email != null && String(b.email).trim() && !email) return json({ error: "bad_email" }, 400);
            if (b.weddingDate !== undefined && b.weddingDate !== null && b.weddingDate !== "" && !ymdOk(b.weddingDate)) return json({ error: "bad_date" }, 400);
            const afm = String(b.afm || "").trim() ? validAfm(b.afm) : "";
            if (String(b.afm || "").trim() && !afm) return json({ error: "bad_afm" }, 400);
            const newKind = kindIn(b);
            if (b.weddingDate !== undefined || b.unfreeze === true || newKind !== undefined) {   // the admin may set any date (or clear it) — it never freezes; and may unfreeze
              const cc = safeParse(await env.PLANS.get("couple:" + parts[2]));
              if (cc) await kvUpdate(env, "plan:" + cc.planId, rec => { if (!rec || rec.coupleId !== cc.id) return null; let dirty = false;
                if (newKind !== undefined && kindOf(rec) !== newKind) { rec.kind = newKind; dirty = true; }   // the type, corrected
                if (b.weddingDate !== undefined) { const before = rec.weddingDate || null; applyDate(rec, b.weddingDate || null, null, true);
                  if (before !== rec.weddingDate) { addAudit(rec, "admin", "date", 0, { d: rec.weddingDate }); if (rec.frozenUntil) rec.frozenUntil = null; dirty = true; } }
                if (b.unfreeze === true && rec.frozenUntil) { rec.frozenUntil = null; addAudit(rec, "admin", "unfreeze"); dirty = true; }
                return dirty ? rec : null; });
            }
            const unlockAt = Date.now(); let unlockedNow = false;   // set only by the call that really unlocked: a second press, even in the same millisecond, adds no second due
            const r = await kvUpdate(env, "couple:" + parts[2], c => { if (!c) return null; const old = c.email || "";
              if (b.unlock === true && c.free && !c.unlockedAt) { c.unlockedAt = unlockAt; delete c.idleWarnedAt; unlockedNow = true; }   // they paid: no table limit, an ordinary bought plan from here
              if (b.name != null) c.name = String(b.name).slice(0, 120);
              if (newKind !== undefined) { c.kind = newKind;
                // the company kind makes the customer a company; a correction to a γάμος or βάπτιση undoes it, ΑΦΜ included (a private buyer's is never kept)
                if (newKind === "company") c.custType = "company";
                else if (newKind !== "party" && c.custType === "company") { delete c.custType; delete c.afm; } }
              if (b.contact != null) c.contact = String(b.contact).slice(0, NOTES_MAX);   // his private notes (the card's notes box)
              if (b.lang != null) c.lang = langOf(b.lang);
              if (b.afm != null && c.custType === "company") { if (afm) c.afm = afm; else delete c.afm; }
              if (b.retention !== undefined) { const ret = normRetention(b.retention); if (ret) c.retention = ret; else delete c.retention; }
              if (email != null && email !== old) { c.email = email; c.emailVerified = false; c.pendingVerify = null; nextGen(c); }   // links sent to the old address retire
              return { __obj: c, __res: old }; });
            if (!r.obj) return json({ error: "not found" }, 404);
            if (b.weddingDate !== undefined || b.retention !== undefined) await unarchive(env);   // a deletion date may have moved
            let c = r.obj, mailed = null;
            if (unlockedNow) {   // the 25 € goes on «Πληρωμές» as a new customer's does, and the customer is told
              await addDue(env, "c:" + c.id, c, { id: rnd(10), what: "plan", kind: normKind(c.kind), amount: PRICE_PLAN, plusVat: false, due: addDays(todayAthens(), DUE_NEW_DAYS), src: "unlock" });
              if (c.email && mailOn(env)) mailed = !!send(env, c.email, mailMsg(c.lang, "freeUnlocked", { name: c.name }));
              console.log("admin: a free plan was unlocked");
            }
            if (email != null && email !== r.res) {   // changing a couple's address is visible to them: old address told, access log entry
              await indexEmail(env, r.res, "couple", c.id, false); await indexEmail(env, email, "couple", c.id, true);
              if (r.res) send(env, r.res, mailMsg(c.lang, "changed", { name: c.name, email: maskEmail(email) || "—", by: MAILS[langOf(c.lang)].byAdmin }));
              await kvUpdate(env, "plan:" + c.planId, cur => { if (!cur || cur.coupleId !== c.id) return null; addAudit(cur, "admin", "email"); return cur; });
              if (c.claimToken) {   // a first-opening link that went to the old address stops; a new one goes to the new address
                const main = safeParse(await env.PLANS.get("plan:" + c.planId));
                const ct = await freshClaim(env, c, main, true);
                mailed = !!(email && mailOn(env)) && mailClaim(c, ct);
                if (mailed) await markMailed(env, c.id, email);
                c = safeParse(await env.PLANS.get("couple:" + c.id)) || c;
              }
            }
            return json({ couple: await adminCouple(env, c), mailed });
          }
          // Send the couple its link again (not opened yet) or a recovery link (already opened) — by mail, never to the admin.
          if (parts.length === 4 && parts[3] === "send" && request.method === "POST") {
            const c = safeParse(await env.PLANS.get("couple:" + parts[2])); if (!c) return json({ error: "not found" }, 404);
            if (!c.email || !mailOn(env)) return json({ error: "mail_off" }, 503);
            const main = safeParse(await env.PLANS.get("plan:" + c.planId)); if (!main || main.coupleId !== c.id) return json({ error: "plan_gone" }, 410);
            const ct = c.claimToken ? await freshClaim(env, c, main) : null;
            if (ct) { if (!mailClaim(c, ct)) return json({ error: "mail_failed" }, 503); await markMailed(env, c.id, c.email); return json({ ok: true, mailed: true, to: maskEmail(c.email) }); }
            const t = await mintToken(env, { kind: "couple-recover", cid: c.id, gen: main.keyGen || 0, lg: c.lgen || 0, email: c.email }, SETUP_TTL);
            if (!send(env, c.email, mailMsg(c.lang, "relink", { name: c.name, link: plannerUrl(env, c.lang) + "#recover=" + t }))) return json({ error: "mail_failed" }, 503);
            return json({ ok: true, mailed: true, to: maskEmail(c.email) });
          }
          // New keys (a leaked link the couple cannot fix themselves): every old key, view link and linked device stops
          // working, open support access ends; the new link goes to the couple's email (to the admin only without mail).
          // That is every plan the customer has, the extra ones too (`c.plans`): a leaked link may be to any of them.
          // The one link we send brings them all back (POST /claim, `more`).
          if (parts.length === 4 && parts[3] === "reset" && request.method === "POST") {
            const c = safeParse(await env.PLANS.get("couple:" + parts[2])); if (!c) return json({ error: "not found" }, 404);
            const token = rnd(32), now = Date.now();
            const renew = async pid => {
              let gone = null;
              const r = await kvUpdate(env, "plan:" + pid, cur => { if (!cur || cur.coupleId !== c.id) return null;
                cur.editKey = rnd(28); cur.readKey = rnd(24); cur.keyGen = (cur.keyGen || 0) + 1; cur.support = null; cur.legacyOpenUntil = null; cur.resetAt = now;
                addAudit(cur, "admin", "reset"); gone = amelieDropFor(cur, null, "admin"); return cur; });   // whoever held the old key may have connected an invitation of their own
              if (!r.obj || r.obj.resetAt !== now) return null;
              AMELIE_MEM.delete(pid);
              amelieTableDrop(env, pid, gone);
              await removeIndex(env, "support:index", pid);
              return r.obj; };
            const main = await renew(c.planId);
            if (!main) return json({ error: "plan_gone" }, 410);
            for (const pid of new Set(c.plans || [])) if (pid !== c.planId) await renew(pid);
            if (c.claimToken) await env.PLANS.delete("claim:" + c.claimToken);
            await env.PLANS.put("claim:" + token, JSON.stringify({ cid: c.id, planId: c.planId, createdAt: now, gen: main.keyGen || 0, reset: true }));
            const mailed = !!(c.email && mailOn(env)) && mailClaim(c, token);
            await kvUpdate(env, "couple:" + c.id, cp => { if (!cp) return null; cp.claimToken = token; cp.claimedAt = null; cp.resetAt = now; cp.claimAt = now; cp.mailed = mailed; cp.mailedTo = mailed ? c.email : null; nextGen(cp); return cp; });
            return json(mailed ? { ok: true, mailed: true, to: maskEmail(c.email) } : { ok: true, claimToken: token, mailed: false });
          }
          if (parts.length === 3 && request.method === "DELETE") {   // erasure on request (the card's «Ξέχασέ τον» does the same)
            await eraseCouple(env, parts[2], "request");
            return json({ ok: true });
          }
        }
        // «Πελάτες»: the sheet, and one customer's card (read-only in phase 1 of OPERATIONS-PLAN.md).
        if (parts[1] === "customers" && parts.length === 2 && request.method === "GET") return json(await customerList(env));
        // Phase 6: «Σήμερα» — GET the list · POST hide {id, how: done|tomorrow|show}
        if (parts[1] === "today" && parts.length === 2 && request.method === "GET") return json(await todayList(env));
        if (parts[1] === "today" && parts[2] === "hide" && parts.length === 3 && request.method === "POST") {
          const b = await readBody(request);
          const r = await todayHide(env, typeof b.id === "string" ? b.id.slice(0, 200) : "", b.how);
          return r.error ? json({ error: r.error }, r.status) : json(r);
        }
        if (parts[1] === "customers" && parts.length === 3 && request.method === "GET") {
          let key = ""; try { key = decodeURIComponent(parts[2]); } catch (e) { key = ""; }
          const card = await customerCard(env, key);
          if (!card) return json({ error: "not found" }, 404);
          // a contact (the form's above all: nobody looked it up while typing) shows whoever already has its address or number
          if (card.lead) card.known = await knownCustomers(env, { email: card.lead.email, phone: card.lead.phone, afm: card.lead.afm }, key);
          return json(card);
        }
        // Phase 2: what he writes on a card, and «Ξέχασέ τον».
        //   PUT notes {notes} · PUT next {text, due?} · DELETE next · POST next/done · POST timeline {kind, text?}
        //   · DELETE timeline/:id · POST forget
        if (parts[1] === "customers" && parts.length >= 4) {
          let key = ""; try { key = decodeURIComponent(parts[2]); } catch (e) { key = ""; }
          const k = custKeyOf(key), cur0 = k ? safeParse(await env.PLANS.get(k.rec)) : null;
          if (!cur0 || (k.t === "v" && isTest(cur0))) return json({ error: "not found" }, 404);
          const sub = parts.slice(3).join("/"), M = request.method, now = Date.now();
          const onRec = fn => kvUpdate(env, k.rec, cur => cur ? fn(cur) : null);
          if (sub === "notes" && M === "PUT") {   // saved as he types: the whole box each time
            const b = await readBody(request);
            if (typeof b.notes !== "string") return json({ error: "bad_request" }, 400);
            const notes = b.notes.slice(0, NOTES_MAX);
            const r = await onRec(cur => { cur[NOTES_FIELD[k.t]] = notes; cur.notesAt = now; return cur; });
            if (!r.obj) return json({ error: "not found" }, 404);
            return json({ ok: true, notes, at: now });
          }
          if (sub === "next" && M === "PUT") {
            const b = await readBody(request);
            const text = typeof b.text === "string" ? b.text.trim().slice(0, STEP_MAX) : "";
            if (!text) return json({ error: "bad_request" }, 400);
            if (b.due != null && b.due !== "" && !ymdOk(b.due)) return json({ error: "bad_date" }, 400);
            const step = { text, due: b.due || null, at: now };
            const r = await onRec(cur => { cur.nextStep = step; return cur; });
            if (!r.obj) return json({ error: "not found" }, 404);
            return json({ ok: true, nextStep: stepOut(step) });
          }
          if (sub === "next" && M === "DELETE") {
            await onRec(cur => { if (!cur.nextStep) return null; delete cur.nextStep; return cur; });
            return json({ ok: true, nextStep: null });
          }
          if (sub === "next/done" && M === "POST") {   // done: it leaves the box and lands on the timeline
            const r = await onRec(cur => { const st = stepOut(cur.nextStep); delete cur.nextStep; return { __obj: cur, __res: st }; });
            if (!r.res) return json({ error: "no_step" }, 409);
            const entry = { id: rnd(10), t: now, kind: "done", text: r.res.text, due: r.res.due };
            await kvUpdate(env, "act:" + k.key, a => [...(Array.isArray(a) ? a : []), entry].slice(-ACT_MAX));
            return json({ ok: true, entry: { at: entry.t, code: "act", id: entry.id, act: entry.kind, text: entry.text } });
          }
          if (sub === "timeline" && M === "POST") {   // «Τηλεφώνησα», «Viber», … : one tap, and a line of text if he wants
            const b = await readBody(request);
            if (!ACT_KINDS.includes(b.kind)) return json({ error: "bad_kind" }, 400);
            const text = typeof b.text === "string" ? b.text.trim().slice(0, ACT_TEXT_MAX) : "";
            const entry = { id: rnd(10), t: now, kind: b.kind, text };
            await kvUpdate(env, "act:" + k.key, a => [...(Array.isArray(a) ? a : []), entry].slice(-ACT_MAX));
            return json({ ok: true, entry: { at: entry.t, code: "act", id: entry.id, act: entry.kind, text: entry.text } });
          }
          if (parts.length === 5 && parts[3] === "timeline" && M === "DELETE") {   // only his own entries: system events are not stored here
            const r = await kvUpdate(env, "act:" + k.key, a => (Array.isArray(a) && a.some(e => e && e.id === parts[4])) ? { __obj: a.filter(e => e && e.id !== parts[4]), __res: true } : null);
            return r.res ? json({ ok: true }) : json({ error: "not found" }, 404);
          }
          // Phase 4. A new contact from someone already on a card («Γνωστός πελάτης»): it lands on that card's timeline with
          // how it came, restarting its clock, instead of a second row. On a contact it may also move the stage; one that
          // «Δεν προχώρησε» and calls again is back in play.
          if (sub === "contact" && M === "POST") {
            const b = await readBody(request);
            const source = LEAD_SOURCES.includes(b.source) ? b.source : "other";
            const text = typeof b.text === "string" ? b.text.trim().slice(0, ACT_TEXT_MAX) : "";
            const st = b.next && typeof b.next.text === "string" ? b.next.text.trim().slice(0, STEP_MAX) : "";
            if (st && b.next.due != null && b.next.due !== "" && !ymdOk(b.next.due)) return json({ error: "bad_date" }, 400);
            if (k.t === "l" && b.stage != null && !LEAD_STAGES.includes(b.stage)) return json({ error: "bad_stage" }, 400);
            const entry = { id: rnd(10), t: now, kind: "contact", source, text };
            await kvUpdate(env, "act:" + k.key, a => [...(Array.isArray(a) ? a : []), entry].slice(-ACT_MAX));
            await onRec(cur => {
              cur.contactAt = now;   // the sheet's «Τελευταία κίνηση» (custRow)
              if (st) cur.nextStep = { text: st, due: b.next.due || null, at: now };
              if (k.t === "l") {
                const to = LEAD_STAGES.includes(b.stage) ? b.stage : cur.lost ? 2 : null;
                if (to && to !== leadStage(cur)) { delete cur.lost; cur.stage = to; cur.moves = [...(cur.moves || []), { at: now, stage: to }].slice(-MOVES_MAX); }
              }
              return cur;
            });
            return json({ ok: true, entry: { at: entry.t, code: "act", id: entry.id, act: entry.kind, text: entry.text, src: source } });
          }
          if (k.t === "l" && sub === "lead" && (M === "PATCH" || M === "PUT")) {   // «Επεξεργασία…» of a contact
            const b = await readBody(request);
            const f = leadFields(b, cur0);
            if (f.error) return json({ error: f.error }, 400);
            const r = await onRec(cur => { const g = leadFields(b, cur); if (g.error) return null; g.lead.updatedAt = now; return g.lead; });
            if (!r.obj) return json({ error: "not found" }, 404);
            return json({ ok: true, lead: leadOut(r.obj) });
          }
          if (k.t === "l" && sub === "stage" && M === "POST") {   // Σε συζήτηση · Αναμένεται πληρωμή · back to Νέα επαφή · Δεν προχώρησε + why
            const b = await readBody(request);
            const lost = b.stage === 8;
            if (!lost && !LEAD_STAGES.includes(b.stage)) return json({ error: "bad_stage" }, 400);
            if (lost && !LEAD_LOST.includes(b.reason)) return json({ error: "bad_reason" }, 400);
            const text = typeof b.text === "string" ? b.text.trim().slice(0, ACT_TEXT_MAX) : "";
            const r = await onRec(cur => {
              if (lost) { cur.lost = { reason: b.reason, at: now }; delete cur.nextStep; }   // nothing is next for someone who went elsewhere
              else { delete cur.lost; cur.stage = b.stage; }
              cur.moves = [...(cur.moves || []), { at: now, stage: b.stage, ...(lost ? { reason: b.reason } : {}) }].slice(-MOVES_MAX);
              return cur;
            });
            if (!r.obj) return json({ error: "not found" }, 404);
            if (text) await kvUpdate(env, "act:" + k.key, a => [...(Array.isArray(a) ? a : []), { id: rnd(10), t: now, kind: "other", text }].slice(-ACT_MAX));
            return json({ ok: true, lead: leadOut(r.obj) });
          }
          // Phase 5: «Πληρωμές», a venue's or a direct customer's dues and payments.
          //   POST pay · PATCH pay/:id {receipt?, note?} · POST pay/:id/refund · POST pay/:id/cancel {reason}
          //   · POST dues · POST dues/:id/waive {reason} · POST dues/:id/unwaive      → { ok, payments }
          if (parts[3] === "pay" || parts[3] === "dues") {
            if (k.t !== "v" && k.t !== "c") return json({ error: "no_payments" }, 400);
            const b = await readBody(request), today = todayAthens();
            const derived = derivedDues(k.t, cur0, await ledgerOf(env, k.key), today);
            const stamp = l0 => { const l = { dues: [], pays: [], ...(l0 || {}) }; l.cust = k.key; l.name = cur0.name || l.name || ""; l.type = payType(k.t, cur0); return l; };
            // a derived due (a renewal marked «invoice due», a free year about to end) is stored the first time it is used
            const findDue = (l, id) => { let d = l.dues.find(x => x.id === id);
              if (!d) { const dd = derived.find(x => x.id === id); if (dd) { const { derived: _, ...keep } = dd; d = { ...keep, at: now }; l.dues.push(d); } }
              return d; };
            const fail = (error, status, more) => ({ __res: { error, status, ...(more || {}) } });
            const done = async (r, dueId) => {
              if (r.res && r.res.error) { const { status, ...e } = r.res; return json(e, status); }
              const d = dueId && r.obj.dues.find(x => x.id === dueId);
              if (d) await settleInvoice(env, k.key, r.obj, d);
              const rec = safeParse(await env.PLANS.get(k.rec)) || cur0;
              return json({ ok: true, ...(r.res && r.res.id ? { id: r.res.id } : {}), payments: paySummary(k.t, rec, r.obj, today) });
            };
            const pid = parts[4] || "";
            if (sub === "pay" && M === "POST") {   // «Καταχώρηση πληρωμής»
              const dueId = typeof b.dueId === "string" && b.dueId ? b.dueId : null;
              const f = payFields(dueId ? { what: "plan", ...b } : b, today, false);   // a due says what the payment is for
              if (f.error) return json({ error: f.error }, 400);
              const p = { id: rnd(12), ...f.pay, at: now };
              const r = await kvUpdate(env, "ledger:" + k.key, l0 => {
                const l = stamp(l0);
                if (l.pays.length >= PAY_MAX) return fail("full", 409);
                if (dueId) {
                  const d = findDue(l, dueId);
                  if (!d) return fail("no_due", 404);
                  if (d.waived) return fail("waived", 409);
                  const st = dueState(d, l.pays, today);
                  if (st.left === 0 && b.force !== true) return fail("already_paid", 409, { paid: st.paid });   // the same season twice: he confirms first
                  Object.assign(p, { dueId: d.id, what: d.what, about: p.about || d.about || "" },
                    d.kind ? { kind: d.kind } : {}, d.from ? { from: d.from } : {}, d.to ? { to: d.to } : {});
                }
                l.pays.push(p);
                return { __obj: l, __res: { id: p.id } };
              });
              if (!r.res || !r.res.error) console.log("admin: payment recorded for " + k.key + " (" + p.amount + " cents, " + p.method + ")");
              return done(r, dueId);
            }
            if (parts.length === 6 && parts[3] === "pay" && parts[5] === "refund" && M === "POST") {   // a refund, against one payment
              const f = payFields(b, today, true);
              if (f.error) return json({ error: f.error }, 400);
              let dueId = null;
              const r = await kvUpdate(env, "ledger:" + k.key, l0 => {
                const l = stamp(l0), o = l.pays.find(x => x.id === pid);
                if (!o || o.refundOf) return fail("not found", 404);
                if (o.cancelled) return fail("cancelled", 409);
                if (l.pays.length >= PAY_MAX) return fail("full", 409);
                if (f.pay.date < o.date) return fail("bad_date", 400);
                const left = o.amount - refundsOf(l.pays, o.id).reduce((s, x) => s + x.amount, 0);
                if (f.pay.amount > left) return fail("more_than_paid", 409, { left });
                const p = { id: rnd(12), ...f.pay, refundOf: o.id, what: o.what, about: o.about || "", at: now };
                for (const x of ["dueId", "kind", "from", "to"]) if (o[x]) p[x] = o[x];
                dueId = o.dueId || null;
                l.pays.push(p);
                return { __obj: l, __res: { id: p.id } };
              });
              return done(r, dueId);
            }
            if (parts.length === 6 && parts[3] === "pay" && parts[5] === "cancel" && M === "POST") {   // a mistake: never deleted
              const reason = payText(b.reason, PAY_REASON_MAX);
              if (!reason) return json({ error: "bad_reason" }, 400);
              const r = await kvUpdate(env, "ledger:" + k.key, l0 => {
                const l = stamp(l0), o = l.pays.find(x => x.id === pid);
                if (!o) return fail("not found", 404);
                if (o.cancelled) return fail("already_cancelled", 409);
                if (!o.refundOf && refundsOf(l.pays, o.id).length) return fail("has_refunds", 409);   // its refunds first
                o.cancelled = { reason, at: now };
                return l;
              });
              return done(r, null);
            }
            if (parts.length === 5 && parts[3] === "pay" && (M === "PATCH" || M === "PUT")) {   // the receipt number comes later
              if (typeof b.receipt !== "string" && typeof b.note !== "string") return json({ error: "bad_request" }, 400);
              const r = await kvUpdate(env, "ledger:" + k.key, l0 => {
                const l = stamp(l0), o = l.pays.find(x => x.id === pid);
                if (!o) return fail("not found", 404);
                if (typeof b.receipt === "string") o.receipt = payText(b.receipt, PAY_RECEIPT_MAX);
                if (typeof b.note === "string") o.note = payText(b.note, PAY_NOTE_MAX);
                return l;
              });
              return done(r, null);
            }
            if (sub === "dues" && M === "POST") {   // «+ Αναμενόμενη πληρωμή», for what no rule foresaw
              const amount = cents(b.amount), about = payText(b.about, PAY_ABOUT_MAX);
              if (!amount) return json({ error: "bad_amount" }, 400);
              if (!PAY_WHAT.includes(b.what)) return json({ error: "bad_what" }, 400);
              if (b.what === "other" && !about) return json({ error: "bad_about" }, 400);
              if (!ymdOk(b.due)) return json({ error: "bad_date" }, 400);
              const season = b.what === "season" && (b.from || b.to);
              if (season && !(ymdOk(b.from) && ymdOk(b.to) && b.from <= b.to)) return json({ error: "bad_season" }, 400);
              const d = { id: rnd(10), what: b.what, about, amount, plusVat: b.plusVat === true, due: b.due, src: "manual",
                ...(season ? { from: b.from, to: b.to } : {}), ...(b.what === "plan" && k.t === "c" ? { kind: normKind(cur0.kind) } : {}) };
              const r = await addDue(env, k.key, cur0, d);
              if (!r.obj || !r.obj.dues.some(x => x.id === d.id)) return json({ error: "exists" }, 409);
              return done(r, null);
            }
            if (parts.length === 6 && parts[3] === "dues" && (parts[5] === "waive" || parts[5] === "unwaive") && M === "POST") {
              const waive = parts[5] === "waive", reason = payText(b.reason, PAY_REASON_MAX);
              if (waive && !reason) return json({ error: "bad_reason" }, 400);
              const r = await kvUpdate(env, "ledger:" + k.key, l0 => {
                const l = stamp(l0), d = waive ? findDue(l, pid) : l.dues.find(x => x.id === pid);
                if (!d) return fail("not found", 404);
                if (!!d.waived === waive) return fail(waive ? "already_waived" : "not_waived", 409);
                if (waive) d.waived = { reason, at: now }; else delete d.waived;   // «Δεν οφείλεται», and its undo
                return l;
              });
              return done(r, waive ? pid : null);
            }
            return json({ error: "not found" }, 404);
          }
          if (sub === "forget" && M === "POST") {   // «Ξέχασέ τον»: everything goes but what the books need
            const r = await forgetCustomer(env, k, "request");
            console.log("admin: a customer was forgotten on request" + (r.books ? " (books kept)" : ""));
            return json({ ok: true, books: r.books });
          }
          return json({ error: "not found" }, 404);
        }
        // Phase 4: «+ Νέα επαφή», and «Γνωστός πελάτης» as he types an email, a phone or an ΑΦΜ. The lookup is a POST so the
        // address or number he types never sits in a URL (or an access log).
        if (parts[1] === "leads" && parts.length === 2 && request.method === "POST") {
          const b = await readBody(request);
          const f = leadFields(b, null);
          if (f.error) return json({ error: f.error }, 400);
          const stage = LEAD_STAGES.includes(b.stage) ? b.stage : 1;
          const st = b.next && typeof b.next.text === "string" ? b.next.text.trim().slice(0, STEP_MAX) : "";
          if (st && b.next.due != null && b.next.due !== "" && !ymdOk(b.next.due)) return json({ error: "bad_date" }, 400);
          if ((safeParse(await env.PLANS.get("leads:index")) || []).length >= LEAD_MAX) return json({ error: "full" }, 409);
          const now = Date.now(), id = rnd(12);
          const lead = { ...f.lead, id, stage, notes: "", createdAt: now, updatedAt: now, moves: [],
            ...(st ? { nextStep: { text: st, due: b.next.due || null, at: now } } : {}) };
          const text = typeof b.text === "string" ? b.text.trim().slice(0, ACT_TEXT_MAX) : "";
          await env.PLANS.put("lead:" + id, JSON.stringify(lead));
          await env.PLANS.put("act:l:" + id, JSON.stringify([{ id: rnd(10), t: now, kind: "contact", source: lead.source, text }]));
          await addIndex(env, "leads:index", id);
          return json({ ok: true, key: "l:" + id, lead: leadOut(lead) });
        }
        if (parts[1] === "match" && parts.length === 2 && request.method === "POST") {
          const b = await readBody(request);
          return json({ matches: await knownCustomers(env, b, typeof b.except === "string" ? b.except : "") });
        }
        if (parts[1] === "payments" && parts.length === 2 && request.method === "GET") return json(await paymentsList(env));   // phase 5: «Πληρωμές»
        if (parts[1] === "books" && parts.length === 2 && request.method === "GET") {   // what the books keep of forgotten customers
          const out = [];
          for (const key of (safeParse(await env.PLANS.get("books:index")) || [])) { const b = safeParse(await env.PLANS.get("books:" + key)); if (b) out.push(b); }
          return json({ books: out.sort((a, b) => (b.erasedAt || 0) - (a.erasedAt || 0)) });
        }
        if (parts[1] === "support" && parts.length === 2 && request.method === "GET") {   // invitations owners chose to send
          const ids = safeParse(await env.PLANS.get("support:index")) || [];
          const out = [], dead = [];
          for (const pid of ids) {
            const rec = safeParse(await env.PLANS.get("plan:" + pid));
            if (!supportActive(rec)) { dead.push(pid); continue; }
            const own = ownerOf(rec); let venueName = "";
            if (own.type === "venue") { const v = safeParse(await env.PLANS.get("venue:" + own.venueId)); venueName = v ? v.name : ""; }
            out.push({ planId: pid, key: rec.support.key, name: rec.name, message: rec.support.message || "", expires: rec.support.expires,
              createdAt: rec.support.createdAt, kind: own.type, venueName, template: !!rec.template });
          }
          if (dead.length) await kvUpdate(env, "support:index", cur => Array.isArray(cur) ? cur.filter(x => !dead.includes(x)) : null);
          return json({ requests: out });
        }
        // ================= Εργαλεία: test and support tools (owner key, checked above) =================
        // 1. ΔΟΚΙΜΑΣΤΙΚΟΣ ΓΑΜΟΣ — a whole wedding to play with, in its own test venue, counting against nobody's licence.
        if (parts[1] === "test" && parts[2] === "wedding" && parts.length === 3 && request.method === "POST") {
          const b = await readBody(request);
          const v = await ensureTestVenue(env);
          if (!v) return json({ error: "not_test" }, 409);   // something else already sits at the test venue's id: never touched
          const dRaw = parseInt(b.days, 10);
          const days = Number.isFinite(dRaw) ? Math.max(0, Math.min(FIND_BEFORE_DAYS - 1, dRaw)) : TEST_DAYS_AHEAD;
          const date = addDays(todayAthens(), days);
          const kind = normKind(b.kind);   // the owner can make a test baptism as easily as a test wedding
          const bride = tpick(TEST_WOMEN), groom = tpick(TEST_MEN), child = tpick(TEST_WOMEN.concat(TEST_MEN));
          const id = rnd(22), editKey = rnd(28), venueKey = rnd(28), readKey = rnd(24), findKey = rnd(FIND_KEY_LEN), now = Date.now();
          const rec = { name: TEST_MARK + " — " + (kind === "baptism" ? "Βάπτιση " + child : bride + " & " + groom), plan: testWeddingPlan(bride, groom, kind),
            editKey, venueKey, readKey, owner: { type: "venue", venueId: v.id }, venueId: v.id, test: true, kind,
            perms: { ...ALL_OPEN }, layoutAt: now, keyGen: 0, venueGen: 0, weddingDate: date, createdAt: now, updated: now,
            find: { key: findKey, on: true, at: now, by: "admin", rotatedAt: null }, audit: [] };
          addAudit(rec, "admin", "find_on");
          await env.PLANS.put("plan:" + id, JSON.stringify(rec));
          await env.PLANS.put("find:" + findKey, JSON.stringify({ id, day: todayAthens(), n: 0 }));
          // `used` is deliberately NOT touched and the licence is not consulted: a test wedding costs no quota, no cap.
          await kvUpdate(env, "venue:" + v.id, cur => { if (!isTest(cur)) return null;
            cur.weddings = [...(cur.weddings || []), { planId: id, label: rec.name, kind, createdAt: now, editKey, venueKey, perms: { ...ALL_OPEN }, layoutSet: true, date, test: true }];
            return cur; });
          console.log("admin: a test wedding was created (" + days + " days ahead)");
          return json({ wedding: await testWeddingOut(env, rec, id), venueConsole: { url: baseUrl(env) + "/venue.html", key: v.key, name: v.name } });
        }
        // What test data exists right now — so nothing is ever left behind.
        if (parts[1] === "test" && parts[2] === "data" && parts.length === 3 && request.method === "GET") {
          const v = safeParse(await env.PLANS.get("venue:" + TEST_VENUE_ID));
          const weddings = [], strays = [];
          const inVenue = new Set();
          // Sitting in the test venue is NOT what makes a record a test: only the flag on the record is. Anything else
          // in there is reported as a stray — without the ΔΟΚΙΜΗ badge, without its keys, and without a delete button
          // that would only be refused. (The same flag the delete below keys on, so the two ends can never disagree.)
          if (isTest(v)) for (const w of (v.weddings || [])) {
            inVenue.add(w.planId);
            const p = safeParse(await env.PLANS.get("plan:" + w.planId));
            if (!p) strays.push({ planId: w.planId, what: "dangling_row", name: String(w.label || "") });   // a row in the venue whose plan is gone
            else if (isTest(p)) weddings.push(await testWeddingOut(env, p, w.planId));
            else strays.push({ planId: w.planId, what: "not_flagged", name: String(p.name || "") });
          }
          // Anything else flagged as test, wherever it ended up.
          if (typeof env.PLANS.list === "function") for (const k of (await env.PLANS.list("plan:")) || []) {
            const pid = k.slice(5); if (inVenue.has(pid)) continue;
            const p = safeParse(await env.PLANS.get(k));
            if (isTest(p)) strays.push({ planId: pid, what: "orphan_plan", name: String(p.name || "") });
          }
          return json({ venue: isTest(v) ? { id: v.id, name: v.name, key: v.key, createdAt: v.createdAt, url: baseUrl(env) + "/venue.html" } : null,
            weddings, strays, mark: TEST_MARK });
        }
        // Delete one test wedding. It refuses anything that is not flagged as test, whatever id is typed.
        if (parts[1] === "test" && parts[2] === "wedding" && parts.length === 4 && request.method === "DELETE") {
          const pid = parts[3];
          const rec = safeParse(await env.PLANS.get("plan:" + pid));
          // 409, never 403: in the admin block a 403 means "wrong owner key" and the console signs itself out on one.
          if (rec && !isTest(rec)) return json({ error: "not_test" }, 409);
          const row = await kvUpdate(env, "venue:" + TEST_VENUE_ID, cur => { if (!isTest(cur)) return null;
            const had = (cur.weddings || []).some(w => w.planId === pid) || (cur.trash || []).some(t => t.planId === pid);
            if (!had) return { __res: false };
            cur.weddings = (cur.weddings || []).filter(w => w.planId !== pid);
            cur.trash = (cur.trash || []).filter(t => t.planId !== pid);
            return { __obj: cur, __res: true }; });
          if (!rec && !row.res) return json({ error: "not found" }, 404);
          if (rec) await purgePlan(env, pid, rec);
          console.log("admin: a test wedding was deleted");
          return json({ ok: true, purged: !!rec });
        }
        // Delete everything the test button ever made, the test venue included. Never a record without the flag.
        if (parts[1] === "test" && parts[2] === "data" && parts.length === 3 && request.method === "DELETE") {
          const v = safeParse(await env.PLANS.get("venue:" + TEST_VENUE_ID));
          if (v && !isTest(v)) return json({ error: "not_test" }, 409);
          const ids = new Set();
          if (v) { for (const w of (v.weddings || [])) ids.add(w.planId); for (const t of (v.trash || [])) ids.add(t.planId); for (const r of roomsOf(v)) ids.add(r.planId); }
          if (typeof env.PLANS.list === "function") for (const k of (await env.PLANS.list("plan:")) || []) { if (isTest(safeParse(await env.PLANS.get(k)))) ids.add(k.slice(5)); }
          let plans = 0; const keptIds = [], gone = new Set();
          for (const pid of ids) { const p = safeParse(await env.PLANS.get("plan:" + pid));
            if (!p) continue;
            if (!isTest(p)) { keptIds.push(pid); continue; }   // a plan without the flag is left exactly where it is
            await purgePlan(env, pid, p); plans++; gone.add(pid); }
          // A plan we refused to purge keeps its venue: deleting the test venue under it would strand it with no
          // console, no owner and no way back. The venue goes only when nothing is left standing in it.
          const keepVenue = !!v && keptIds.length > 0;
          if (v && !keepVenue) { await env.PLANS.delete("venue:" + TEST_VENUE_ID); await removeIndex(env, "venues:index", TEST_VENUE_ID);
            for (const k of (await env.PLANS.list("vcli:" + TEST_VENUE_ID + ":")) || []) await env.PLANS.delete(k); }
          else if (keepVenue) await kvUpdate(env, "venue:" + TEST_VENUE_ID, cur => { if (!isTest(cur)) return null;   // …but its rows for the plans that did go are cleared
            cur.weddings = (cur.weddings || []).filter(w => !gone.has(w.planId));
            cur.trash = (cur.trash || []).filter(t => !gone.has(t.planId));
            setRooms(cur, roomsOf(cur).filter(r => !gone.has(r.planId)));
            return cur; });
          console.log("admin: test data erased (" + plans + " plans" + (v ? (keepVenue ? ", the test venue kept for " + keptIds.length + " record(s) that are not test data" : " + the test venue") : "") + ")");
          return json({ ok: true, plans, venue: !!v && !keepVenue, kept: keptIds.length, keptIds, venueKept: keepVenue });
        }

        // 2. ΥΠΟΣΤΗΡΙΞΗ ΠΕΛΑΤΗ — one box: an email, a venue name, a couple's name, an id or a pasted link.
        // State and metadata only: no route below ever reaches inside a plan.
        if (parts[1] === "lookup" && parts.length === 2 && request.method === "GET") {
          const qRaw = (new URL(request.url).searchParams.get("q") || "").trim().slice(0, 200);
          if (qRaw.length < 2) return json({ error: "too_short" }, 400);
          const fold = findFold(qRaw);   // the same accent/case folding the planner's own search uses
          const results = [], seen = new Set();
          const refocus = (kind, id, focus) => { const e = results.find(x => x.kind === kind && x.id === id); if (e && focus) e.focus = focus; };
          const addCouple = async (c, focus) => { if (!c) return; if (seen.has("c:" + c.id)) return refocus("couple", c.id, focus);
            seen.add("c:" + c.id); results.push(await coupleCard(env, c, focus)); };
          const addVenue = async (v, focus) => { if (!v) return; if (seen.has("v:" + v.id)) return refocus("venue", v.id, focus);
            seen.add("v:" + v.id); results.push(await venueCard(env, v, focus)); };
          const em = normEmail(qRaw);
          if (em) {
            const ix = safeParse(await env.PLANS.get("email:" + em)) || {};
            for (const cid of (ix.couples || [])) await addCouple(safeParse(await env.PLANS.get("couple:" + cid)));
            for (const vid of (ix.venues || [])) await addVenue(safeParse(await env.PLANS.get("venue:" + vid)));
          }
          const pid = planIdOf(qRaw);
          if (pid) {
            const rec = safeParse(await env.PLANS.get("plan:" + pid));
            if (rec) {
              const own = ownerOf(rec);
              const key = own.type === "venue" ? "v:" + own.venueId : (rec.coupleId ? "c:" + rec.coupleId : "");
              if (own.type === "venue") await addVenue(safeParse(await env.PLANS.get("venue:" + own.venueId)), pid);
              else if (rec.coupleId) await addCouple(safeParse(await env.PLANS.get("couple:" + rec.coupleId)), pid);
              if (!key || !seen.has(key)) { seen.add("p:" + pid); results.push({ kind: "plan", id: pid, focus: pid, plan: await planCard(env, rec, pid) }); }   // a plan with no licence record behind it
            }
          }
          const hit = (...xs) => xs.some(x => x && findFold(x).includes(fold));
          for (const cid of (safeParse(await env.PLANS.get("couples:index")) || [])) {
            if (results.length >= LOOKUP_MAX) break;
            const c = safeParse(await env.PLANS.get("couple:" + cid));
            if (c && (cid === qRaw || hit(c.name, c.email, c.contact))) await addCouple(c);
          }
          for (const vid of (safeParse(await env.PLANS.get("venues:index")) || [])) {
            if (results.length >= LOOKUP_MAX) break;
            const v = safeParse(await env.PLANS.get("venue:" + vid));
            if (v && (vid === qRaw || hit(v.name, v.email, v.contact, v.notes))) await addVenue(v);
          }
          return json({ q: qRaw, results: results.slice(0, LOOKUP_MAX), capped: results.length >= LOOKUP_MAX });
        }

        // 3. ΔΙΑΓΝΩΣΤΙΚΑ — the numbers he is asked for on the phone.
        if (parts[1] === "diagnostics" && parts.length === 2 && request.method === "GET") {
          const now = Date.now(), soon = now + 7 * DAY;
          const listed = typeof env.PLANS.list === "function";
          // Test data is counted apart from customers' everywhere, not only for venues: these are the numbers he
          // quotes on the phone, and a few presses of «δοκιμαστικός γάμος» must not move any of them.
          const c = { venues: 0, testVenues: 0, couples: 0, plans: 0, testPlans: 0, testFinders: 0, templates: 0, inTrash: 0,
            findersOn: 0, findersOpen: 0, support: 0, locked: 0, noDate: 0, lockIn7: 0, deleteIn7: 0 };
          if (listed) {
            const settings = await getSettings(env), since = await lifecycleSince(env);
            for (const k of (await env.PLANS.list("venue:")) || []) { const v = safeParse(await env.PLANS.get(k)); if (!v) continue; isTest(v) ? c.testVenues++ : c.venues++; }
            for (const k of (await env.PLANS.list("couple:")) || []) { if (safeParse(await env.PLANS.get(k))) c.couples++; }
            for (const k of (await env.PLANS.list("plan:")) || []) {
              const p = safeParse(await env.PLANS.get(k)); if (!p) continue;
              if (isTest(p)) { c.testPlans++; if (p.find && p.find.on) c.testFinders++; continue; }   // his own playground, in its own two tiles and nowhere else
              c.plans++; if (p.template) c.templates++; if (p.deletedAt) c.inTrash++;
              if (supportActive(p)) c.support++;
              const L = await planLife(env, p, k.slice(5), { settings, since });
              if (p.find && p.find.on) { c.findersOn++; if (findOpen(L)) c.findersOpen++; }
              if (L.locked) c.locked++;
              if (!L.weddingDate) c.noDate++;
              if (L.lockAt && L.lockAt > now && L.lockAt <= soon) c.lockIn7++;
              if (L.deleteAt && L.deleteAt > now && L.deleteAt <= soon) c.deleteIn7++;
            }
          }
          // The signup queue: how full the public route's own ceiling is. Nothing else in the console showed it, and
          // it is the number that decides whether a venue can sign up at all right now.
          c.signupsToday = await pendingToday(env, now);
          c.signupsMax = SIGNUPS_PENDING_MAX;
          const st = (mailOn(env) && typeof env.MAIL.status === "function") ? env.MAIL.status() : {};
          let host = null; try { if (typeof env.HOST_INFO === "function") host = env.HOST_INFO(); } catch (e) { host = null; }
          return json({ at: now, today: todayAthens(), listed, counts: c,
            mail: { enabled: mailOn(env), from: mailOn(env) ? String(env.MAIL.from || "") : "", ...st },
            sweep: safeParse(await env.PLANS.get("meta:sweep")) || null,
            retention: policyOf(await getSettings(env)), coupleRetention: couplePolicyOf(await getSettings(env)), host });
        }
        // One real message, to an address he types: delivery proved in ten seconds.
        if (parts[1] === "test" && parts[2] === "email" && parts.length === 3 && request.method === "POST") {
          if (!mailOn(env)) return json({ error: "mail_off" }, 503);
          const b = await readBody(request);
          const email = normEmail(b.email); if (!email) return json({ error: "bad_email" }, 400);
          if (!(await mailAllowed(env, email, "selftest", OWNER_MAILS_PER_DAY))) return json({ error: "rate_limited" }, 429);
          const o = await ownerRec(env), lang = langOf(b.lang || o.lang), at = Date.now();
          if (!send(env, email, mailMsg(lang, "selftest", { at: fmtDay(at, lang), host: baseUrl(env) }))) return json({ error: "mail_failed" }, 503);
          console.log("admin: a test email was sent");
          return json({ ok: true, to: maskEmail(email), at });
        }

        // 4. ΔΟΚΙΜΗ «ΒΡΕΣ ΤΟ ΤΡΑΠΕΖΙ ΣΟΥ» — what the guest at the door sees, plus why.
        // The key must be PASTED: no admin route hands one out, so this can only ever test a door list he was given.
        if (parts[1] === "find-test" && parts.length === 2 && request.method === "POST") {
          const b = await readBody(request);
          const token = findTokenOf(b.link != null ? b.link : b.token);
          if (!token) return json({ ok: true, status: 404, why: "bad_token", guest: { error: "not_found" } });   // what the page shows for a mistyped link
          const a = await findLookup(env, token, b.q, true);
          return json({ ok: true, status: a.status, why: a.why || null, guest: a.body, window: a.window || null, planId: a.planId || null });
        }

        return json({ error: "not found" }, 404);
      }
      // ---------------- venue console (venue key) ----------------
      if (parts[0] === "venues" && parts[1]) {
        const vkey = "venue:" + parts[1];
        const v = safeParse(await env.PLANS.get(vkey));
        if (!v) return json({ error: "not found" }, 404);
        if (!eq(request.headers.get("X-Venue-Key") || "", v.key)) return json({ error: "unauthorized" }, 403);
        const ownPlan = async pid => { const r = safeParse(await env.PLANS.get("plan:" + pid)); const o = ownerOf(r); return (r && o.type === "venue" && o.venueId === v.id) ? r : null; };
        // A company or a γραφείο answers for its guest lists and we store them for it, as for a venue (dpa.html). One is sold by hand,
        // the other signs itself up, so it accepts here, at its first opening, and nothing works until it has: no event, so no link to any plan.
        if ((isCompany(v) || isOffice(v)) && !v.dpaAt) {
          if (parts.length === 3 && parts[2] === "agreement" && request.method === "POST") {
            const b = await readBody(request);
            if (b.accept !== true) return json({ error: "bad_request" }, 400);
            await kvUpdate(env, vkey, cur => { if (!cur) return null; cur.dpaAt = cur.dpaAt || Date.now(); return cur; });
            console.log("venue " + v.id + ": accepted the agreement at its first opening");
            return json({ ok: true });
          }
          if (parts.length === 2 && request.method === "GET") return json({ venue: { ...publicVenue(v), email: v.email || "" }, needsAgreement: true });
          return json({ error: "agreement_required" }, 403);
        }
        if (parts.length === 2 && request.method === "GET") {
          // Safety net for weddings the boot migration did not see: never overwrites perms or owner.
          let changed = false;
          for (const w of (v.weddings || [])) {
            if (w.venueKey && w.perms) continue;
            const r = await kvUpdate(env, "plan:" + w.planId, cur => { if (!cur) return null; const o = ownerOf(cur); if (o.type !== "venue" || o.venueId !== v.id) return null;
              let dirty = false;
              if (!cur.owner) { cur.owner = { type: "venue", venueId: v.id }; dirty = true; }
              if (!cur.venueKey) { cur.venueKey = rnd(28); dirty = true; }
              if (!cur.readKey) { cur.readKey = rnd(24); dirty = true; }
              if (!cur.perms) { cur.perms = { ...ALL_OPEN }; dirty = true; }
              return dirty ? cur : { __res: true }; });
            if (r.obj && r.obj.venueKey && ownerOf(r.obj).venueId === v.id) { w.venueKey = r.obj.venueKey; w.perms = normPerms(r.obj.perms, ALL_OPEN); w.layoutSet = !!r.obj.layoutAt; changed = true; }
          }
          if (changed) await kvUpdate(env, vkey, cur => { if (!cur) return null; const byId = new Map((v.weddings || []).map(w => [w.planId, w]));
            (cur.weddings || []).forEach(w => { const m = byId.get(w.planId); if (m && m.venueKey) { w.venueKey = m.venueKey; w.perms = m.perms; w.layoutSet = m.layoutSet; } }); return cur; });
          const rooms = [];
          for (const r of roomsOf(v)) { const t = await ownPlan(r.planId);
            if (t) rooms.push({ planId: r.planId, name: r.name || t.name || "", venueKey: t.venueKey, updated: t.updated, tables: planStats(t.plan).tables, supportExpires: supportActive(t) ? t.support.expires : null }); }
          const gate = canCreateWedding(v);
          const live = x => (x && x > Date.now()) ? x : null;
          const settings = await getSettings(env), since = await lifecycleSince(env), rows = [];
          const clients = await venueClients(env, v.id), byId = new Map(clients.map(c => [c.id, c])), today = ymdOfMs(Date.now());
          for (const w of (v.weddings || [])) {   // date, progress and lifecycle of each wedding
            const p = await ownPlan(w.planId), c = w.clientId ? byId.get(w.clientId) : null;
            const L = p ? lifeOf(p, policyOf(settings, v.retention, p.retention), since) : null;
            rows.push({ planId: w.planId, label: w.label, kind: p ? kindOf(p) : normKind(w.kind), createdAt: w.createdAt, editKey: w.editKey, venueKey: w.venueKey, room: w.room || null,
              perms: normPerms(w.perms, ALL_OPEN), layoutSet: w.layoutSet !== false, supportExpires: live(w.supportExpires),
              date: p ? (p.weddingDate || null) : (w.date || null), updated: p ? p.updated : null, stats: p ? planStats(p.plan) : null,
              life: L ? { lockAt: L.lockAt, deleteAt: L.deleteAt, over: L.over, locked: L.locked, keep: L.keep, fallback: L.fallback, phase: L.phase, fullAt: L.fullAt } : null,
              dateChangesLeft: p ? Math.max(0, DATE_CHANGES - (p.dateChanges || 0)) : 0,
              // the venue's sheet (phase 3): its client, when it sent the link, when the client first opened it and last saved
              client: c ? clientRow(c) : null, linkAt: w.linkAt || null, seenAt: (p && p.seenAt) || null, savedAt: (p && p.clientSavedAt) || null });
          }
          // Cards whose events are all gone: the venue's memory of its clients, until the years it chose run out.
          const memory = clients.filter(c => !clientEvents(v, c.id).length).map(c => ({ ...clientRow(c), last: clientLast(v, c) || clientLast(v, c, true), forgetAt: clientMemory(v, c, [], today).forgetAt }));
          return json({ venue: { ...publicVenue(v), email: v.email || "", emailVerified: !!v.emailVerified, mail: mailOn(env) }, rooms, keepYears: keepYearsOf(settings, v), defaultPerms: normPerms(v.defaultPerms, ALL_OPEN), canCreate: gate.ok, reason: gate.reason,
            weddings: rows, trash: (v.trash || []).map(t => ({ label: t.label, kind: normKind(t.kind), deletedAt: t.deletedAt, purgeAt: t.purgeAt, date: t.date || null })),
            clients: memory, clientYears: clientYears(v), trackSince: await clientTrackSince(env) });
        }
        // The venue sets its OWN key: from then on the admin can't read it, and every per-wedding venue link is renewed.
        if (parts.length === 3 && parts[2] === "rotate" && request.method === "POST") {
          const body = await request.json().catch(() => ({}));
          const provided = body.secret != null && String(body.secret).trim() !== "";
          let secret = provided ? String(body.secret).replace(/[^A-Za-z0-9]/g, "") : "";
          if (provided && secret.length < 12) return json({ error: "too_short" }, 400);
          if (!provided) secret = rnd(28);
          const newKey = v.id + "." + secret;
          await rotateVenueCredentials(env, v.id, newKey, true);
          return json({ ok: true, key: newKey });
        }
        if (parts.length === 3 && parts[2] === "email" && request.method === "POST") {   // the venue changes its recovery email (confirmed by mail)
          if (!mailOn(env)) return json({ error: "mail_off" }, 503);
          const b = await readBody(request);
          const email = normEmail(b.email); if (!email) return json({ error: "bad_email" }, 400);
          if (!(await rateTake(env, "verify", "v:" + v.id, VERIFY_PER_DAY, DAY)) || !(await mailAllowed(env, email, "verify", VERIFY_PER_DAY))) return json({ error: "rate_limited" }, 429);
          const t = await mintToken(env, { kind: "verify-venue", vid: v.id, email }, VERIFY_TTL);
          await kvUpdate(env, vkey, cur => { if (!cur) return null; cur.pendingVerify = t; return cur; });
          if (!send(env, email, mailMsg(b.lang || v.lang, "verify", { name: v.name, link: baseUrl(env) + consolePath(v) + "#verify=" + t }))) return json({ error: "mail_failed" }, 503);
          return json({ ok: true, pending: maskEmail(email) });
        }
        if (parts.length === 3 && parts[2] === "renewal" && request.method === "POST") {   // the venue stops (or restarts) the automatic renewal
          const b = await readBody(request);
          if (typeof b.autoRenew !== "boolean") return json({ error: "bad_request" }, 400);
          if (onTrial(v)) return json({ error: "on_trial" }, 403);   // a free year never renews itself into a second free year
          const r = await kvUpdate(env, vkey, cur => { if (!cur) return null; cur.license = { ...normLicense(cur.license, cur.license), autoRenew: b.autoRenew }; return cur; });
          console.log("venue " + v.id + ": auto-renewal " + (b.autoRenew ? "on" : "off"));
          return json({ ok: true, license: publicLicense(r.obj.license) });
        }
        // What a couple may change in NEW weddings (and, if asked, in every existing one).
        if (parts.length === 3 && parts[2] === "defaults" && (request.method === "PUT" || request.method === "PATCH")) {
          const b = await readBody(request);
          const perms = normPerms(b.perms, normPerms(v.defaultPerms, ALL_OPEN));
          let applied = 0;
          if (b.applyToAll) for (const w of (v.weddings || [])) {
            const r = await kvUpdate(env, "plan:" + w.planId, rec => { if (!rec) return null; const o = ownerOf(rec); if (o.type !== "venue" || o.venueId !== v.id) return null; rec.perms = perms; return rec; });
            if (r.obj && ownerOf(r.obj).venueId === v.id) applied++;
          }
          await kvUpdate(env, vkey, cur => { if (!cur) return null; cur.defaultPerms = perms; if (b.applyToAll) (cur.weddings || []).forEach(w => { w.perms = perms; }); return cur; });
          return json({ ok: true, defaultPerms: perms, applied });
        }
        // The saved rooms: a new one, empty or from one of its own events (only its space).
        if (parts.length === 3 && parts[2] === "rooms" && request.method === "POST") {
          if (roomsOf(v).length >= MAX_ROOMS) return json({ error: "too_many_rooms" }, 409);
          const b = await readBody(request);
          let plan = null;
          if (b.fromPlanId) {
            const src = (v.weddings || []).some(w => w.planId === b.fromPlanId) ? await ownPlan(b.fromPlanId) : null;
            if (!src) return json({ error: "not found" }, 404);
            plan = layoutOnly(src.plan, !isCompany(v));
          }
          const id = rnd(22), name = String(b.name || "").trim().slice(0, 120) || String(v.name || "").slice(0, 120);
          const rec = { name, plan, editKey: rnd(28), venueKey: rnd(28), readKey: rnd(24),
            owner: { type: "venue", venueId: v.id }, venueId: v.id, ...(isTest(v) ? { test: true } : {}), template: true, ...(isCompany(v) ? { kind: "company" } : {}), perms: { ...ALL_OPEN }, keyGen: 0, venueGen: 0, createdAt: Date.now(), updated: Date.now() };   // a company's room speaks of a stage and groups of colleagues, never of a bride
          await env.PLANS.put("plan:" + id, JSON.stringify(rec));
          await kvUpdate(env, vkey, cur => { if (!cur) return null; setRooms(cur, [...roomsOf(cur), { planId: id, name }]); return cur; });
          return json({ planId: id, name, venueKey: rec.venueKey, updated: rec.updated });
        }
        if (parts.length === 4 && parts[2] === "rooms" && (request.method === "PATCH" || request.method === "PUT")) {
          if (!roomsOf(v).some(r => r.planId === parts[3])) return json({ error: "not found" }, 404);
          const b = await readBody(request), name = String(b.name || "").trim().slice(0, 120);
          if (!name) return json({ error: "missing_name" }, 400);
          await kvUpdate(env, "plan:" + parts[3], rec => { if (!rec) return null; rec.name = name; return rec; });
          await kvUpdate(env, vkey, cur => { if (!cur) return null; setRooms(cur, roomsOf(cur).map(r => r.planId === parts[3] ? { ...r, name } : r)); return cur; });
          return json({ ok: true, name });
        }
        if (parts.length === 4 && parts[2] === "rooms" && request.method === "DELETE") {   // the events made from it keep their copy
          if (!roomsOf(v).some(r => r.planId === parts[3])) return json({ ok: true });
          await purgeVenuePlan(env, v.id, parts[3]);
          await kvUpdate(env, vkey, cur => { if (!cur) return null; setRooms(cur, roomsOf(cur).filter(r => r.planId !== parts[3])); return cur; });
          console.log("venue " + v.id + ": a saved room deleted");
          return json({ ok: true });
        }
        if (parts.length === 3 && parts[2] === "weddings" && request.method === "POST") {
          const b = await readBody(request);
          const dated = {};
          if (b.date == null || b.date === "") return json({ error: "missing_date" }, 400);   // the date drives the couple's phases and the lifecycle
          { const e = applyDate(dated, b.date, null, false); if (e) return json({ error: e }, 400); }   // checked before a wedding is counted
          // The date first, then the licence: a trial is gated on the wedding's date, so the gate has to know it.
          const gate = canCreateWedding(v, dated.weddingDate);
          if (!gate.ok) return json({ error: gate.reason, ...(gate.reason === "after_trial" ? { until: (v.license || {}).seasonEnd || null } : {}) }, 403);
          const co = isCompany(v), kind = co ? "company" : normKind(b.kind);   // «νέα εκδήλωση»: the console sends the type, anything else is a wedding
          let plan = null, room = null;
          // the room is the venue's and is shared by every kind; only the words the planner itself wrote follow this event
          if (b.fromPlanId) {   // «Ξεκίνα από παλιό σχέδιο»: only an event of this console that still exists
            const src = (v.weddings || []).some(w => w.planId === b.fromPlanId) ? await ownPlan(b.fromPlanId) : null;
            if (!src) return json({ error: "source_gone" }, 404);
            const office = isOffice(v);
            if (b.people && !co && !office) return json({ error: "people_not_allowed" }, 403);   // a Κτήμα's old guests belong to its previous client
            // A γραφείο may bring them for a client who repeats an event (Andreas, 2026-11-04). Without them its copy is between two clients, as a Κτήμα's is.
            plan = retypeStarter(designFrom(src.plan, co || (office && !!b.people), !!b.people), kind);
          } else {   // no roomId: the first room, as when a venue had only one · "": none, the room is drawn in the event
            const rooms = roomsOf(v), pick = b.roomId == null ? rooms[0] : rooms.find(r => r.planId === b.roomId);
            if (b.roomId && !pick) return json({ error: "room_gone" }, 404);
            const t = pick && await ownPlan(pick.planId);
            if (t) { plan = retypeStarter(layoutOnly(t.plan), kind); if (plan) room = pick.name || t.name || null; }
          }
          const id = rnd(22), editKey = rnd(28), venueKey = rnd(28);
          const perms = normPerms(b.perms || v.defaultPerms, ALL_OPEN);
          const now = Date.now();
          // Locks apply once the venue has put its layout in: from the template now, or at the venue's first save.
          // A wedding made from the TEST venue's own console is test data too — the flag comes from the venue record,
          // never from the request body, so only the one venue the admin tools created can pass it on.
          const label0 = String(b.label || (co ? "Εκδήλωση" : kind === "baptism" ? "Baptism" : "Wedding")).slice(0, 120);
          const label = isTest(v) && !label0.includes(TEST_MARK) ? (TEST_MARK + " — " + label0).slice(0, 120) : label0;   // the mark travels with the record, in the test venue too
          const rec = { name: label, plan, editKey, venueKey, readKey: rnd(24),
            owner: { type: "venue", venueId: v.id }, venueId: v.id, ...(isTest(v) ? { test: true } : {}), kind, perms, layoutAt: plan ? now : null, keyGen: 0, venueGen: 0, weddingDate: dated.weddingDate || null, createdAt: now, updated: now };
          await env.PLANS.put("plan:" + id, JSON.stringify(rec));
          // The gate again, in the write that counts: an event a company paid for must not be made twice by two requests at once.
          const { res: late } = await kvUpdate(env, vkey, cur => { if (!cur) return null;
            const again = canCreateWedding(cur, rec.weddingDate); if (!again.ok) return { __res: again };
            cur.weddings = cur.weddings || []; cur.weddings.push({ planId: id, label: rec.name, kind, createdAt: now, editKey, venueKey, perms, layoutSet: !!plan, date: rec.weddingDate, ...(room ? { room } : {}), ...(isTest(cur) ? { test: true } : {}) });
            cur.used = (cur.used || 0) + 1; return cur; });
          if (late) { await env.PLANS.delete("plan:" + id); return json({ error: late.reason }, 403); }
          return json({ planId: id, editKey, venueKey, kind, updated: now, fromTemplate: !!plan });
        }
        // Rename a wedding and/or change what its couple may change.
        if (parts.length === 4 && parts[2] === "weddings" && (request.method === "PATCH" || request.method === "PUT")) {
          const b = await readBody(request);
          const w = (v.weddings || []).find(x => x.planId === parts[3]);
          const wp = w ? await ownPlan(parts[3]) : null;
          if (!w || !wp) return json({ error: "not found" }, 404);
          if ((b.label != null || b.perms || b.kind !== undefined) && (await planLife(env, wp, parts[3], { venue: v })).locked) return json({ error: "locked" }, 403);
          const label = b.label != null ? String(b.label).trim().slice(0, 120) : null;
          if (b.label != null && !label) return json({ error: "missing label" }, 400);
          const kind = isCompany(v) ? undefined : kindIn(b);   // a company has only company events · a wedding entered as a baptism (or the other way round) is corrected here
          const perms = b.perms ? normPerms(b.perms, normPerms(w.perms, ALL_OPEN)) : null;
          let date = null;
          if (b.date !== undefined) {   // same limits as everywhere: a wedding date is not a way to reuse a paid wedding
            // …and on the free year, the same date gate the create route uses: a wedding opened inside the year
            // cannot be moved past its end. Otherwise the fence is one step of work away from being no fence.
            if (afterTrialDate(v, normYmd(b.date))) return trialDenied(v);
            const p = await ownPlan(parts[3]), L = await planLife(env, p, parts[3], { venue: v });
            let err = null;
            const r = await kvUpdate(env, "plan:" + parts[3], rec => { if (!rec) return null; const before = rec.weddingDate || null; err = applyDate(rec, b.date, L, false);
              if (err) return { __res: null }; if (before === rec.weddingDate) return { __res: null }; addAudit(rec, "venue", "date", 0, { d: rec.weddingDate }); return rec; });
            if (err) return json({ error: err }, err === "bad_date" ? 400 : 403);
            date = (r.obj && r.obj.weddingDate) || null;
          }
          await kvUpdate(env, vkey, cur => { if (!cur) return null; const cw = (cur.weddings || []).find(x => x.planId === parts[3]); if (!cw) return null;
            if (label) cw.label = label; if (perms) cw.perms = perms; if (date) cw.date = date; if (kind !== undefined) cw.kind = kind; return cur; });
          await kvUpdate(env, "plan:" + parts[3], rec => { if (!rec) return null;
            if (label) rec.name = label;          // metadata: `updated` stays, so nobody's next save conflicts
            if (perms) rec.perms = perms;
            if (kind !== undefined) rec.kind = kind;
            return rec; });
          return json({ ok: true, label: label || w.label, kind: kind !== undefined ? kind : normKind((wp && wp.kind) || w.kind), perms: perms || normPerms(w.perms, ALL_OPEN), date: date || w.date || null });
        }
        if (parts.length === 5 && parts[2] === "weddings" && parts[4] === "couple-link" && request.method === "POST") {   // a leaked couple link: new keys, the old link and its devices stop
          const w = (v.weddings || []).find(x => x.planId === parts[3]);
          const wp = w ? await ownPlan(parts[3]) : null;
          if (!w || !wp) return json({ error: "not found" }, 404);
          if ((await planLife(env, wp, parts[3], { venue: v })).locked) return json({ error: "locked" }, 403);
          // A new link is a link nobody has been sent or opened yet: the sheet starts those two dates again.
          let gone = null;
          const r = await kvUpdate(env, "plan:" + parts[3], rec => { if (!rec) return null;
            rec.editKey = rnd(28); rec.readKey = rnd(24); rec.keyGen = (rec.keyGen || 0) + 1; rec.legacyOpenUntil = null; rec.seenAt = null; addAudit(rec, "venue", "rotate");
            gone = amelieDropFor(rec, "couple", "venue"); return rec; });
          AMELIE_MEM.delete(parts[3]);
          amelieTableDrop(env, parts[3], gone);
          await kvUpdate(env, vkey, cur => { if (!cur) return null; const cw = (cur.weddings || []).find(x => x.planId === parts[3]); if (!cw) return null; cw.editKey = r.obj.editKey; cw.linkAt = null; return cur; });
          console.log("venue " + v.id + ": new couple link for " + parts[3]);
          return json({ ok: true, editKey: r.obj.editKey, readKey: r.obj.readKey });
        }
        if (parts.length === 4 && parts[2] === "weddings" && request.method === "DELETE") {   // into the trash for 14 days (only TakeaSeat restores)
          const w = (v.weddings || []).find(x => x.planId === parts[3]);
          if (!w) return json({ ok: true });
          const p = await ownPlan(parts[3]), now = Date.now(), purgeAt = now + TRASH_DAYS * DAY;
          if (p) {
            await kvUpdate(env, "plan:" + parts[3], rec => { if (!rec) return null; rec.deletedAt = now; rec.purgeAt = purgeAt; rec.support = null; return rec; });
            if (p.amelie && p.amelie.table) later(env, amelieTableSync(env, parts[3]));   // the finder answers nothing now: the invitation's button goes
            await unarchive(env, parts[3]);   // the trash empties on its own date, not the wedding's
            await removeIndex(env, "support:index", parts[3]);
          }
          await kvUpdate(env, vkey, cur => { if (!cur) return null; cur.weddings = (cur.weddings || []).filter(x => x.planId !== parts[3]);
            if (p) cur.trash = [...(cur.trash || []), { planId: parts[3], label: w.label, kind: kindOf(p), deletedAt: now, purgeAt, date: p.weddingDate || null,
              createdAt: w.createdAt || null, ...(w.clientId ? { clientId: w.clientId } : {}), ...(w.linkAt ? { linkAt: w.linkAt } : {}) }];
            return cur; });
          console.log("venue " + v.id + ": wedding " + parts[3] + " moved to the trash");
          return json({ ok: true, purgeAt: p ? purgeAt : null });
        }
        // ---- the venue's own clients (phase 3): the sheet, the event card, the memory. Venue key only. ----
        const today = ymdOfMs(Date.now());
        const rowOf = pid => (v.weddings || []).find(x => x.planId === pid);
        if (parts.length === 5 && parts[2] === "weddings" && parts[4] === "sent" && request.method === "POST") {   // the venue copied the client's link
          if (!rowOf(parts[3])) return json({ error: "not found" }, 404);
          const r = await kvUpdate(env, vkey, cur => { if (!cur) return null; const cw = (cur.weddings || []).find(x => x.planId === parts[3]); if (!cw) return null;
            if (cw.linkAt) return { __res: cw.linkAt }; cw.linkAt = Date.now(); return { __obj: cur, __res: cw.linkAt }; });
          return json({ ok: true, linkAt: r.res || null });
        }
        if (parts.length === 5 && parts[2] === "weddings" && parts[4] === "card" && request.method === "GET") {
          const w = rowOf(parts[3]), p = w ? await ownPlan(parts[3]) : null;
          if (!w || !p) return json({ error: "not found" }, 404);
          const all = await venueClients(env, v.id), c = w.clientId ? all.find(x => x.id === w.clientId) : null;
          return json({ client: c ? clientOut(v, c, all, today) : null, timeline: eventTimeline(w, p) });
        }
        if (parts.length === 5 && parts[2] === "weddings" && parts[4] === "client" && request.method === "PUT") {   // the event's client: made on the first word typed
          const w = rowOf(parts[3]); if (!w) return json({ error: "not found" }, 404);
          const b = await readBody(request);
          let cid = w.clientId && (await env.PLANS.get(vcliKey(v.id, w.clientId))) ? w.clientId : null;
          if (!cid) {
            if (((await env.PLANS.list("vcli:" + v.id + ":")) || []).length >= VCLI_MAX) return json({ error: "too_many" }, 409);
            const c = { id: rnd(16), venueId: v.id, name: "", phone: "", email: "", notes: "", next: null, past: [], createdAt: Date.now(), ...(isTest(v) ? { test: true } : {}) };
            const err = clientFields(c, b); if (err) return json({ error: err }, 400);
            await env.PLANS.put(vcliKey(v.id, c.id), JSON.stringify(c));
            const link = await kvUpdate(env, vkey, cur => { if (!cur) return null; const cw = (cur.weddings || []).find(x => x.planId === parts[3]); if (!cw) return null;
              if (cw.clientId && cw.clientId !== c.id) return { __res: cw.clientId }; cw.clientId = c.id; return { __obj: cur, __res: c.id }; });
            if (link.res === c.id) {
              const v2 = safeParse(await env.PLANS.get(vkey)) || v, all = await venueClients(env, v.id);
              return json({ client: clientOut(v2, c, all, today) });
            }
            // Another write made this event's card first (two saves at once): ours goes, and these fields go to that one.
            await env.PLANS.delete(vcliKey(v.id, c.id));
            if (!link.res) return json({ error: "not found" }, 404);
            cid = link.res;
          }
          const r = await kvUpdate(env, vcliKey(v.id, cid), c => { if (!c) return { __res: "gone" }; const err = clientFields(c, b); return err ? { __res: err } : { __obj: c, __res: null }; });
          if (r.res) return json({ error: r.res }, r.res === "gone" ? 404 : 400);
          return json({ client: clientOut(v, r.obj, await venueClients(env, v.id), today) });
        }
        if (parts[2] === "clients" && parts.length >= 4) {
          if (!VCLI_ID.test(parts[3] || "")) return json({ error: "not found" }, 404);
          const ck = vcliKey(v.id, parts[3]);
          if (parts.length === 4 && request.method === "GET") {
            const all = await venueClients(env, v.id), c = all.find(x => x.id === parts[3]);
            return c ? json({ client: clientOut(v, c, all, today) }) : json({ error: "not found" }, 404);
          }
          if (parts.length === 4 && (request.method === "PUT" || request.method === "PATCH")) {
            const b = await readBody(request);
            const r = await kvUpdate(env, ck, c => { if (!c) return { __res: "gone" }; const err = clientFields(c, b); return err ? { __res: err } : { __obj: c, __res: null }; });
            if (r.res) return json({ error: r.res }, r.res === "gone" ? 404 : 400);
            return json({ client: clientOut(v, r.obj, await venueClients(env, v.id), today) });
          }
          // Erase a card now (the client asked, or the venue no longer needs it). Its events stay; they just have no card.
          if (parts.length === 4 && request.method === "DELETE") {
            if (!(await env.PLANS.get(ck))) return json({ error: "not found" }, 404);
            await env.PLANS.delete(ck);
            await kvUpdate(env, vkey, cur => { if (!cur) return null; let hit = false;
              for (const x of [...(cur.weddings || []), ...(cur.trash || [])]) if (x.clientId === parts[3]) { delete x.clientId; hit = true; }
              return hit ? cur : null; });
            console.log("venue " + v.id + ": erased a client card");
            return json({ ok: true });
          }
          // «Ο ίδιος πελάτης»: the card `from` joins this one — its events, its past, its notes. The details typed last win.
          if (parts.length === 5 && parts[4] === "join" && request.method === "POST") {
            const b = await readBody(request), from = String(b.from || "");
            if (!VCLI_ID.test(from) || from === parts[3]) return json({ error: "bad_request" }, 400);
            const A = safeParse(await env.PLANS.get(ck)), B = safeParse(await env.PLANS.get(vcliKey(v.id, from)));
            if (!A || !B) return json({ error: "not found" }, 404);
            const [nw, old] = (B.updatedAt || 0) >= (A.updatedAt || 0) ? [B, A] : [A, B];
            const notes = [A.notes, B.notes].map(s => String(s || "").trim()).filter(Boolean);
            const joined = { ...A, name: nw.name || old.name || "", phone: nw.phone || old.phone || "", email: nw.email || old.email || "",
              notes: [...new Set(notes)].join("\n\n").slice(0, NOTES_MAX), next: nw.next || old.next || null,
              past: [...(A.past || []), ...(B.past || [])].sort((a, b) => String(a.date || "").localeCompare(String(b.date || ""))).slice(-PAST_MAX),
              createdAt: Math.min(A.createdAt || Date.now(), B.createdAt || Date.now()), updatedAt: Date.now() };
            await env.PLANS.put(ck, JSON.stringify(joined));
            await kvUpdate(env, vkey, cur => { if (!cur) return null;
              for (const x of [...(cur.weddings || []), ...(cur.trash || [])]) if (x.clientId === from) x.clientId = parts[3];
              return cur; });
            await env.PLANS.delete(vcliKey(v.id, from));
            const v2 = safeParse(await env.PLANS.get(vkey)) || v;
            return json({ client: clientOut(v2, joined, await venueClients(env, v.id), today) });
          }
          return json({ error: "not found" }, 404);
        }
        if (parts.length === 3 && parts[2] === "keep" && (request.method === "PUT" || request.method === "PATCH")) {   // how long its plans are kept after the event (dpa.html §4)
          const b = await readBody(request), years = Number(b.years);
          if (!VCLI_YEARS.includes(years)) return json({ error: "bad_years" }, 400);
          await kvUpdate(env, vkey, cur => { if (!cur) return null; cur.retention = { ...(normRetention(cur.retention) || {}), keepDays: years * DAYS_PER_KEEP_YEAR }; return cur; });
          await unarchive(env);   // its events' deletion dates have moved
          console.log("venue " + v.id + ": plans kept " + years + " year(s)");
          return json({ ok: true, keepYears: years });
        }
        if (parts.length === 3 && parts[2] === "memory" && (request.method === "PUT" || request.method === "PATCH")) {   // how long its cards outlive their plans
          const b = await readBody(request), years = Number(b.years);
          if (!VCLI_YEARS.includes(years)) return json({ error: "bad_years" }, 400);
          await kvUpdate(env, vkey, cur => { if (!cur) return null; cur.clientYears = years; return cur; });
          return json({ ok: true, clientYears: years });
        }
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      console.error("api error " + request.method + " " + new URL(request.url).pathname.replace(/[A-Za-z0-9_-]{16,}/g, "…") + ": " + ((e && e.stack) || e));
      return json({ error: "server error" }, 500);      // never leak internal exception text
    }
  },
};

// ---- one-time data migration at boot (idempotent; guarded by meta:schema). Needs PLANS.list(prefix). ----
export async function migrate(env) {
  if (typeof env.PLANS.list !== "function") return { skipped: "no list()" };
  const meta = safeParse(await env.PLANS.get("meta:schema")) || {};
  if (meta.v >= SCHEMA) return { skipped: "done", v: meta.v };
  // Each step runs only on a store that has not had it: a store on version 2 gets step 3 alone.
  const from = meta.v || 0, now = Date.now(), stats = {};
  if (from < 2) {   // roles and access: owner, keys and rights on every plan, mirrored on its venue
    Object.assign(stats, { plans: 0, venues: 0, codes: 0 });
    const venueIds = new Set();
    for (const k of await env.PLANS.list("venue:")) venueIds.add(k.slice(6));
    for (const k of await env.PLANS.list("plan:")) {
      await kvUpdate(env, k, rec => {
        if (!rec) return null;
        if (!rec.owner) rec.owner = (rec.venueId && venueIds.has(rec.venueId)) ? { type: "venue", venueId: rec.venueId } : { type: "couple" };   // an orphan (venue gone) belongs to its couple
        if (!rec.readKey) rec.readKey = rnd(24);
        if (rec.keyGen == null) rec.keyGen = 0;
        if (rec.owner.type === "venue") {
          if (!rec.venueKey) rec.venueKey = rnd(28);
          if (!rec.perms) rec.perms = { ...ALL_OPEN };                        // existing couples keep every freedom they had
          if (rec.venueGen == null) rec.venueGen = 0;
          if (rec.layoutAt === undefined) rec.layoutAt = isPlan(rec.plan) ? (rec.updated || now) : null;
        }
        if (rec.legacyOpenUntil === undefined) rec.legacyOpenUntil = now + LEGACY_GRACE;   // old tabs / links keep reading for 14 days
        stats.plans++; return rec;
      });
    }
    for (const vid of venueIds) {
      const v = safeParse(await env.PLANS.get("venue:" + vid)); if (!v) continue;
      for (const w of (v.weddings || [])) {
        const rec = safeParse(await env.PLANS.get("plan:" + w.planId));
        if (rec && ownerOf(rec).type === "venue" && ownerOf(rec).venueId === vid) { w.venueKey = rec.venueKey; w.perms = normPerms(rec.perms, ALL_OPEN); w.layoutSet = !!rec.layoutAt; }
      }
      if (v.keyRotated === undefined) v.keyRotated = false;
      await env.PLANS.put("venue:" + vid, JSON.stringify(v)); stats.venues++;
    }
    for (const k of await env.PLANS.list("code:")) {
      await kvUpdate(env, k, ix => { if (!ix || !Array.isArray(ix.plans)) return null; ix.plans = ix.plans.filter(Boolean).map(p => ({ ...p, role: p.role || "couple", gen: p.gen || 0 })); stats.codes++; return ix; });
    }
  }
  if (from < 3) {   // every stored plan through cleanPlan, once: plans are cleaned on the way in only from this version on
    // Its version stamp stays (as in step 2): nothing a planner wrote has changed, and a device that still holds
    // the old copy has its next save cleaned on the way in like any other.
    stats.cleaned = 0;
    for (const k of await env.PLANS.list("plan:")) {
      await kvUpdate(env, k, rec => { if (!rec || !cleanPlan(rec.plan)) return null; stats.cleaned++; return rec; });
    }
  }
  await env.PLANS.put("meta:schema", JSON.stringify({ v: SCHEMA, at: now, stats }));
  return stats;
}

// ---- plan version history (key hist:<planId>): the last HIST_MAX versions, oldest first, capped in bytes ----
const HIST_MAX = 30, HIST_BYTES = 3 * 1024 * 1024;
function planStats(p) {
  const tables = (p && Array.isArray(p.tables)) ? p.tables : [];
  const seated = new Set(); tables.forEach(t => (Array.isArray(t && t.seats) ? t.seats : []).forEach(g => { if (g) seated.add(g); }));
  return { tables: tables.length, guests: (p && p.guests && typeof p.guests === "object") ? Object.keys(p.guests).length : 0, seated: seated.size };
}
async function pushHistory(env, id, rec) {
  await kvUpdate(env, "hist:" + id, h => {
    h = Array.isArray(h) ? h : [];
    if (h.length && h[h.length - 1].updated === rec.updated) return null;
    h.push({ updated: rec.updated, name: rec.name, plan: rec.plan });
    while (h.length > HIST_MAX) h.shift();
    let s = JSON.stringify(h);
    while (s.length > HIST_BYTES && h.length > 1) { h.shift(); s = JSON.stringify(h); }
    return h;
  });
}
async function purgePlan(env, id, rec) {
  const r = rec !== undefined ? rec : safeParse(await env.PLANS.get("plan:" + id));
  if (r && r.find && r.find.key) await env.PLANS.delete("find:" + r.find.key);   // a purged plan's QR stops working with it
  if (r && r.door && r.door.key) await env.PLANS.delete("door:" + r.door.key);   // … and so does its door staff's link
  if (r && r.amelie) amelieTableDrop(env, id, r.amelie);   // … and its button on the invitation comes off
  await env.PLANS.delete("arr:" + id);
  await env.PLANS.delete("plan:" + id);
  await env.PLANS.delete("hist:" + id);
  await removeIndex(env, "support:index", id);
}
async function purgeVenuePlan(env, venueId, id) {   // only ever deletes a plan that really belongs to that venue
  const rec = safeParse(await env.PLANS.get("plan:" + id)); const o = ownerOf(rec);
  if (rec && o.type === "venue" && o.venueId === venueId) await purgePlan(env, id);
}
// New console key → new per-plan venue keys for every wedding and the template; older venue-role device links retire.
async function rotateVenueCredentials(env, venueId, newKey, byVenue) {
  const v = safeParse(await env.PLANS.get("venue:" + venueId)); if (!v) return;
  const fresh = {};
  for (const pid of (v.weddings || []).map(w => w.planId).concat(roomsOf(v).map(r => r.planId))) {
    const r = await kvUpdate(env, "plan:" + pid, rec => { if (!rec) return null; const o = ownerOf(rec); if (o.type !== "venue" || o.venueId !== venueId) return null;
      rec.venueKey = rnd(28); rec.venueGen = (rec.venueGen || 0) + 1; return { __obj: rec, __res: rec.venueKey }; });
    if (r.res) fresh[pid] = r.res;
  }
  await kvUpdate(env, "venue:" + venueId, cur => { if (!cur) return null;
    cur.key = newKey; cur.keyRotated = !!byVenue; if (!byVenue) { cur.keyResetAt = Date.now(); delete cur.keyPrivate; }
    delete cur.keyTok; nextGen(cur);
    (cur.weddings || []).forEach(w => { if (fresh[w.planId]) w.venueKey = fresh[w.planId]; }); return cur; });
}
async function markVenueLayout(env, venueId, planId) {
  await kvUpdate(env, "venue:" + venueId, v => { if (!v) return null; const w = (v.weddings || []).find(x => x.planId === planId); if (!w || w.layoutSet) return null; w.layoutSet = true; return v; });
}
async function mirrorVenueSupport(env, venueId, planId, expires) {
  await kvUpdate(env, "venue:" + venueId, v => { if (!v) return null; const w = (v.weddings || []).find(x => x.planId === planId); if (!w) return null; w.supportExpires = expires; return v; });
}
async function renameVenueWedding(env, venueId, planId, name) {
  await kvUpdate(env, "venue:" + venueId, v => { if (!v) return null; const w = (v.weddings || []).find(x => x.planId === planId); if (!w || w.label === name) return null; w.label = name; return v; });
}

function rnd(n) {
  const c = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const out = [];
  while (out.length < n) {   // rejection sampling: no modulo bias
    const a = crypto.getRandomValues(new Uint8Array(n * 2));
    for (const x of a) { if (x < 248) out.push(c[x % 62]); if (out.length === n) break; }
  }
  return out.join("");
}

// ---- venue helpers ----
// A licence date as YYYY-MM-DD (Athens); older records may hold other date strings.
const normYmd = s => { if (!s) return null; if (ymdOk(s)) return s; const t = Date.parse(s); return isNaN(t) ? null : new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t)); };
function normLicense(l, prev) {   // renewal bookkeeping (renewedAt, invoiceDue, renewSkipped) only ever comes from the stored licence
  l = l || {}; prev = prev || {};
  const type = l.type === "per_wedding" ? "per_wedding" : "seasonal";
  const seasonEnd = normYmd(l.seasonEnd);
  return {
    type,
    seasonStart: normYmd(l.seasonStart),
    seasonEnd,
    renewSkipped: (prev.renewSkipped && prev.renewSkipped === seasonEnd) ? prev.renewSkipped : null,
    quota: Math.max(0, parseInt(l.quota, 10) || 0),
    cap: Math.max(0, parseInt(l.cap, 10) || 0),
    autoRenew: typeof l.autoRenew === "boolean" ? l.autoRenew : (typeof prev.autoRenew === "boolean" ? prev.autoRenew : true),
    renewedAt: prev.renewedAt || null,
    invoiceDue: !!prev.invoiceDue,
  };
}
const publicLicense = l => { if (!l) return l; const { invoiceDue, ...rest } = l; return { autoRenew: true, ...rest, seasonStart: normYmd(l.seasonStart), seasonEnd: normYmd(l.seasonEnd) }; };
// `date` — the wedding's own date (YYYY-MM-DD), when there is one yet. The free first year is the one licence that is
// judged on it: it covers the weddings that HAPPEN inside the year, not the files opened inside it, or a venue would
// spend day 360 opening next season's forty weddings. A paid season is unchanged (it renews, so the question is moot).
function canCreateWedding(v, date) {
  if (!v.active) return { ok: false, reason: "inactive" };
  const L = v.license || {};
  if (L.type === "per_wedding") {
    if (isCompany(v) ? (v.used || 0) >= (L.quota || 0) : (L.quota && (v.used || 0) >= L.quota)) return { ok: false, reason: "quota_reached" };   // a company has what it bought: for it 0 is none, never "no limit"
    return { ok: true };
  }
  const now = Date.now();
  if (ymdOk(L.seasonStart) && now < athensMidnight(L.seasonStart)) return { ok: false, reason: "before_season" };
  if (ymdOk(L.seasonEnd) && now >= seasonOverAt(L.seasonEnd)) return { ok: false, reason: "after_season" };
  if (date && onTrial(v) && ymdOk(L.seasonEnd) && date > L.seasonEnd) return { ok: false, reason: "after_trial" };
  if (L.cap && (v.weddings || []).length >= L.cap) return { ok: false, reason: "cap_reached" };
  return { ok: true };
}
// The same rule, for the routes that MOVE a wedding's date. Creating is not the only way to end up with a wedding
// dated after the free year: open one inside it and drag it out, and the year has paid for next season. Every date a
// venue sets goes through here — the admin's own hand does not (he must be able to fix a date by phone).
const afterTrialDate = (v, date) => !!(v && date && onTrial(v) && ymdOk((v.license || {}).seasonEnd) && date > v.license.seasonEnd);
const trialDenied = v => json({ error: "after_trial", until: (v.license || {}).seasonEnd || null }, 403);
const publicTrial = v => v.trial ? { startedAt: v.trial.startedAt || null, endsAt: v.trial.endsAt || null,
  verifiedAt: v.trial.verifiedAt || null, seasonEnd: v.trial.seasonEnd || null, inForce: onTrial(v) } : null;
function publicVenue(v) {   // returned to the venue itself (no key)
  return { id: v.id, name: v.name, contact: v.contact, license: publicLicense(v.license), used: v.used || 0,
    active: v.active, createdAt: v.createdAt, weddingCount: (v.weddings || []).length, keyRotated: !!(v.keyRotated || v.keyPrivate), roomCount: roomsOf(v).length,
    ...(isCompany(v) || isOffice(v) ? { custType: v.custType } : {}), trial: publicTrial(v) };
}
function adminVenue(v) {     // returned to the owner — counts only: no plan ids, no keys, no wedding names
  return { ...publicVenue(v), email: v.email || "", emailVerified: !!v.emailVerified, lang: v.lang || "el", notes: v.notes || "", retention: v.retention || null,
    afm: v.afm || "", custType: v.custType || "", dpaAt: v.dpaAt || null, phone: v.phone || "", selfSignup: !!v.selfSignup, signupId: v.signupId || null,
    license: v.license ? { autoRenew: true, ...v.license } : v.license, trashCount: (v.trash || []).length, renewals: (v.renewals || []).slice(-5) };
}
async function adminCouple(env, c) {   // licence metadata only — never the plan id, a key, or anything inside the plan
  const rec = safeParse(await env.PLANS.get("plan:" + c.planId));
  return { id: c.id, name: c.name, custType: c.custType || "", afm: c.afm || "", kind: rec ? kindOf(rec) : normKind(c.kind), contact: c.contact, email: c.email || "", emailVerified: !!c.emailVerified, lang: c.lang || "el", mailed: !!c.mailed,
    // `mailed` only ever meant "queued"; these two say what SMTP finally did with it (see mailOutcome).
    mailFailedAt: c.mailFailedAt || null, mailError: c.mailError || null,
    createdAt: c.createdAt, claimedAt: c.claimedAt || null, resetAt: c.resetAt || null,
    exists: !!rec, deletedAt: c.deletedAt || null, lastEdit: rec ? rec.updated : null, pendingClaim: !!c.claimToken,
    claimToken: (c.claimToken && !c.mailed) ? c.claimToken : null,   // a link that went by mail is never shown to the admin
    claimIssuedAt: c.claimToken ? (c.claimAt || c.resetAt || c.createdAt) : null,
    support: supportActive(rec) ? { expires: rec.support.expires } : null,
    weddingDate: rec ? (rec.weddingDate || null) : null, retention: c.retention || null, keepsakeSentAt: rec ? (rec.keepsakeSentAt || null) : null, purgedAt: c.purgedAt || null,
    life: rec ? (L => ({ lockAt: L.lockAt, deleteAt: L.deleteAt, over: L.over, locked: L.locked, keep: L.keep, fallback: L.fallback,
      phase: L.phase, opensAt: L.opensAt, fullAt: L.fullAt, frozenUntil: L.frozenUntil }))(await planLife(env, rec, c.planId, { couple: c })) : null,
    startNow: !!c.startNow, paidAt: c.free ? (c.unlockedAt || null) : (c.paidAt || c.createdAt),
    ...(c.free ? { free: true, freeMax: FREE_TABLES, unlockedAt: c.unlockedAt || null, seenAt: c.seenAt || null, idleWarnedAt: c.idleWarnedAt || null } : {}) };
}
async function addIndex(env, key, id) { await kvUpdate(env, key, ids => { ids = Array.isArray(ids) ? ids : []; if (ids.includes(id)) return null; ids.push(id); return ids; }); }
async function removeIndex(env, key, id) { await kvUpdate(env, key, ids => Array.isArray(ids) && ids.includes(id) ? ids.filter(x => x !== id) : null); }
