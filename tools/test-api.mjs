// API tests for roles & access: the real worker over an in-memory KV with the same atomic update + list the server offers.
//   node tools/test-api.mjs        → prints each check, exits 1 on the first failure
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = await import(pathToFileURL(path.join(root, 'wedding-sync-worker.js')).href);
const worker = mod.default, migrate = mod.migrate;
// The host's rate-limit bookkeeping: the one piece of «Διαγνωστικά» the worker does not compute itself.
const { ratePressure, rateClient } = await import(pathToFileURL(path.join(root, 'server', 'rate.mjs')).href);

const m = new Map();
const PLANS = { get: async k => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); }, delete: async k => { m.delete(k); },
  update: async (k, fn) => { const out = fn(m.has(k) ? m.get(k) : null) || {}; if (out.del) m.delete(k); else if (out.value != null) m.set(k, out.value); return out.result; },
  list: async prefix => [...m.keys()].filter(k => k.startsWith(prefix)) };
const env = { OWNER_KEY: 'owner-test-key', PLANS };
const raw = k => JSON.parse(m.get(k));
// Editing a plan behind the API's back (moving its date into the past, say) is time travel the archive list cannot see:
// drop the list, as the API's own date and retention routes do. The archive tests below set it up themselves.
const patchRaw = (k, fn) => { const o = raw(k); fn(o); m.set(k, JSON.stringify(o)); if (k.startsWith('plan:')) m.delete('meta:archive'); };
const NEW = { 'X-Client': '2' };

// Calendar days from today in Athens, never n × 24 h: across a clock change (late October) the hours land on the
// wrong day between 23:00 and midnight, which once stopped a deploy.
const athensDay = n => {
  const d = new Date(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Athens', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()) + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
async function call(method, url, body, headers = {}) {
  // Phase shim for the sections written before phases existed: their plans are edited right away (a wedding 10 days
  // out, "start now"). New tests opt out by passing weddingDate / date / startNow explicitly (undefined = omit).
  if (method === 'POST' && url === '/admin/couples' && body) {
    if (!('weddingDate' in body)) body = { ...body, weddingDate: athensDay(10), startNow: true };
    else if (!('startNow' in body) && body.weddingDate >= athensDay(0) && body.weddingDate < athensDay(21)) body = { ...body, startNow: true };
  }
  if (method === 'POST' && /^\/venues\/[^/]+\/weddings$/.test(url) && body && !('date' in body)) body = { ...body, date: athensDay(10) };
  const r = await worker.fetch(new Request('http://t' + url, { method, headers: { 'Content-Type': 'application/json', ...NEW, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  let d = null; try { d = await r.json(); } catch (e) {}
  return { status: r.status, d };
}
let n = 0;
function ok(cond, label, extra) { n++; if (!cond) { console.error('✗ ' + label, extra !== undefined ? JSON.stringify(extra).slice(0, 500) : ''); process.exit(1); } console.log('✓ ' + label); }
const OWN = { 'X-Owner-Key': 'owner-test-key' };
const layout = (over = {}) => ({ tables: [{ id: 1, shape: 'round', x: 100, y: 100, label: '1', capacity: 8, seats: Array(8).fill(null) },
  { id: 2, shape: 'round', x: 300, y: 100, label: '2', capacity: 8, seats: Array(8).fill(null) }],
  features: [{ id: 'f1', kind: 'zone', x: 500, y: 500, w: 200, h: 200, label: 'Πίστα' }], stage: { w: 2000, h: 1400 }, stageMaterial: 'grass',
  guests: {}, groups: [{ id: 'grp1', name: 'Νύφη', color: '#e26d8a' }], parties: [], layoutVersion: 5, _uid: 50, ...over });

// ---------- 0. legacy data + the boot migration ----------
m.set('venue:legacyV', JSON.stringify({ id: 'legacyV', name: 'Jockey', contact: '210 000', key: 'legacyV.secretsecretsecret', license: { type: 'seasonal' }, used: 1, active: true,
  weddings: [{ planId: 'legacyPlan000000000000', label: 'Andreas & Lina', createdAt: 1, editKey: 'legacyEditKey' }] }));
m.set('venues:index', JSON.stringify(['legacyV']));
m.set('plan:legacyPlan000000000000', JSON.stringify({ name: 'Andreas & Lina', plan: layout({ guests: { a: { name: 'x' }, b: { name: 'y' } } }), editKey: 'legacyEditKey', updated: 5, venueId: 'legacyV' }));
m.set('plan:orphanPlan0000000000', JSON.stringify({ name: 'Orphan', plan: layout(), editKey: 'orphanKey', updated: 3, venueId: 'goneVenue' }));
m.set('code:legacycodelegacy', JSON.stringify({ plans: [{ id: 'legacyPlan000000000000', name: 'A&L', updated: 5 }] }));
let r0 = await migrate(env);
ok(r0.plans === 2 && r0.venues === 1 && r0.codes === 1, 'boot migration touches every plan, venue and code', r0);
ok((await migrate(env)).skipped === 'done', 'the migration runs once');
const L = raw('plan:legacyPlan000000000000');
ok(L.owner.type === 'venue' && L.venueKey && L.readKey && Object.values(L.perms).filter(x => typeof x === 'boolean').every(Boolean) && L.layoutAt === 5 && L.updated === 5, 'legacy wedding: venue-owned, keys minted, all open, version untouched', L);
ok(raw('plan:orphanPlan0000000000').owner.type === 'couple', 'a plan whose venue is gone belongs to its couple');
ok(raw('code:legacycodelegacy').plans[0].role === 'couple' && raw('code:legacycodelegacy').plans[0].gen === 0, 'legacy device links become couple links of generation 0');
ok(raw('venue:legacyV').weddings[0].venueKey === L.venueKey, 'the venue record mirrors the per-wedding venue key');
let r = await call('GET', '/plans/legacyPlan000000000000');
ok(r.status === 200 && r.d.role === 'viewer' && r.d.legacy && !r.d.readKey, 'grace: an old tab / view link still reads a legacy plan (as viewer, no keys)', r.d);
ok((await call('PUT', '/plans/legacyPlan000000000000', { plan: layout() })).status === 401, 'grace never allows writing without a key');
r = await call('GET', '/plans/legacyPlan000000000000', undefined, { 'X-Edit-Key': 'legacyEditKey' });
ok(r.d.role === 'couple' && r.d.readKey === L.readKey && r.d.legacyOpenUntil > Date.now() && r.d.owner.venueName === 'Jockey' && r.d.owner.venueContact === '210 000' && !('venueId' in r.d.owner), 'legacy couple link: couple, view key, grace date, venue name + contact (never the venue id)', r.d);
ok((await call('GET', '/plans/legacyPlan000000000000', undefined, { 'X-Sync-Code': 'legacycodelegacy' })).d.role === 'couple', 'legacy sync-code devices still read');
ok((await call('GET', '/plans/legacyPlan000000000000', undefined, { 'X-Venue-Key': 'legacyV.secretsecretsecret' })).d.role === 'venue', 'the owning venue key reads it as venue (Hermes path)');
r = await call('PUT', '/plans/legacyPlan000000000000', { plan: layout({ guests: { a: { name: 'x' }, b: { name: 'y' }, c: { name: 'z' } } }), baseUpdated: 5 }, { 'X-Edit-Key': 'legacyEditKey' });
ok(r.status === 200 && !r.d.enforced, 'legacy couple saves as before');
ok((await call('PUT', '/plans/legacyPlan000000000000', { plan: layout(), baseUpdated: 5 }, { 'X-Edit-Key': 'legacyEditKey' })).status === 409, 'optimistic concurrency still refuses a stale save');
ok((await call('POST', '/plans/legacyPlan000000000000/legacy-off', {}, { 'X-Edit-Key': 'legacyEditKey' })).status === 200 && (await call('GET', '/plans/legacyPlan000000000000')).status === 401, 'the owner can end the grace early');
ok((await call('GET', '/health')).d.ok === true, 'keyless health check');

// ---------- 1. new plans need a purchase ----------
ok((await call('POST', '/plans', { name: 'free', plan: layout() })).status === 403, 'nobody gets a free plan without a credential');
let rr = await call('POST', '/plans', { name: 'Μαρία & Νίκος', plan: layout() }, OWN);
ok(rr.status === 200 && rr.d.editKey && rr.d.readKey, 'the admin can create a couple plan directly');
const C = rr.d;
ok((await call('GET', '/plans/' + C.id)).status === 401, 'a new plan: the id alone reads nothing (401)');
ok((await call('GET', '/plans/' + C.id, undefined, { 'X-Edit-Key': 'wrong' })).status === 403, 'a wrong key is refused (403)');
ok((await call('GET', '/plans/' + C.id, undefined, { 'X-View-Key': '' })).status === 401, 'an empty key header is not a credential');
r = await call('GET', '/plans/' + C.id, undefined, { 'X-Edit-Key': C.editKey });
ok(r.d.role === 'couple' && r.d.owner.type === 'couple' && r.d.perms.layout && r.d.readKey === C.readKey, 'couple: full rights, own view key', r.d);
r = await call('GET', '/plans/' + C.id, undefined, { 'X-View-Key': C.readKey });
ok(r.d.role === 'viewer' && !r.d.readKey && r.d.support === undefined && r.d.audit === undefined, 'viewer: no keys, no support info, no log', r.d);
ok((await call('PUT', '/plans/' + C.id, { plan: layout() }, { 'X-View-Key': C.readKey })).status === 403, 'viewer cannot write');
ok((await call('POST', '/plans', { name: 'second', plan: layout(), parentId: C.id }, { 'X-Edit-Key': C.editKey })).status === 200, 'a couple who owns a plan may put another one online');
ok((await call('PUT', '/plans/' + C.id, { plan: { tables: 'x' } }, { 'X-Edit-Key': C.editKey })).status === 422, 'a malformed plan is refused');
r = await call('PUT', '/plans/' + C.id, { plan: layout({ layoutVersion: 1, _uid: 3 }) }, { 'X-Edit-Key': C.editKey });
const cp = raw('plan:' + C.id).plan;
ok(cp.layoutVersion === 5 && cp._uid === 50, 'nobody can turn the layout version or the id counter back');

// ---------- 2. admin sells a plan to a couple — and cannot open it ----------
r = await call('POST', '/admin/couples', { name: 'Ελένη & Γιώργος', contact: 'eg@example.com' }, OWN);
ok(r.status === 200 && r.d.claimToken && !JSON.stringify(r.d.couple).includes('planId'), 'admin creates a couple licence: claim token, no plan id', r.d);
const token = r.d.claimToken, cid = r.d.couple.id;
r = await call('GET', '/admin/couples', undefined, OWN);
const cplan = raw('couple:' + cid).planId, cplanRec = raw('plan:' + cplan);
ok(!JSON.stringify(r.d).includes(cplan) && !JSON.stringify(r.d).includes(cplanRec.editKey) && !JSON.stringify(r.d).includes(cplanRec.readKey), 'admin couple list: no plan id, no key');
ok(r.d.couples[0].pendingClaim && r.d.couples[0].claimToken === token, 'an unused claim link can be copied again');
ok((await call('GET', '/admin/couples', undefined, { 'X-Owner-Key': 'nope' })).status === 403, 'admin routes need the owner key');
ok((await call('POST', '/claim', { token: 'short' })).status === 404, 'a bogus claim token is refused');
r = await call('POST', '/claim', { token, nonce: 'phone-1' }, { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' });
ok(r.status === 200 && r.d.id === cplan && r.d.editKey && r.d.readKey, 'couple claims: gets id + keys');
const CP = r.d;
r = await call('POST', '/claim', { token, nonce: 'phone-1' });
ok(r.status === 200 && r.d.editKey === CP.editKey, 'the same device can retry within 15 minutes (lost response)');
r = await call('POST', '/claim', { token, nonce: 'other' });
ok(r.status === 410 && r.d.error === 'claim_used' && r.d.at, 'a second device is told when the link was used', r.d);
patchRaw('claim:' + token, o => { o.usedAt -= 20 * 60000; });
ok((await call('POST', '/claim', { token, nonce: 'phone-1' })).status === 410, 'after 15 minutes even the same device cannot reuse it');
r = await call('GET', '/admin/couples', undefined, OWN);
ok(r.d.couples[0].claimedAt && !r.d.couples[0].claimToken, 'admin sees it was claimed, the token is gone');
ok((await call('GET', '/plans/' + cplan, undefined, OWN)).status === 401, 'the owner key does not open a couple plan');
ok((await call('PUT', '/plans/' + CP.id, { plan: layout({ guests: { g1: { name: 'Α' } } }) }, { 'X-Edit-Key': CP.editKey })).status === 200, 'couple saves');
r = await call('GET', '/plans/' + CP.id, undefined, { 'X-Edit-Key': CP.editKey });
ok(r.d.audit.some(e => e.what === 'claim' && e.d === 'iPhone'), 'the log shows the first opening and the device type');
// expired claim links
r = await call('POST', '/admin/couples', { name: 'Late' }, OWN);
patchRaw('claim:' + r.d.claimToken, o => { o.createdAt -= 31 * 86400000; });
ok((await call('POST', '/claim', { token: r.d.claimToken, nonce: 'x' })).d.error === 'claim_expired', 'claim links expire after 30 days');

// ---------- 3. the support invitation ----------
ok((await call('GET', '/admin/support', undefined, OWN)).d.requests.length === 0, 'no invitation → the admin support list is empty');
r = await call('POST', '/plans/' + CP.id + '/support', { hours: 24, message: 'Χάθηκαν ονόματα <b>' }, { 'X-Edit-Key': CP.editKey });
ok(r.status === 200 && r.d.expires > Date.now(), 'couple invites support for 24 h');
r = await call('GET', '/admin/support', undefined, OWN);
ok(r.d.requests.length === 1 && r.d.requests[0].message === 'Χάθηκαν ονόματα <b>' && r.d.requests[0].key && r.d.requests[0].kind === 'couple', 'admin sees the invitation with its key (text is escaped by the console)', r.d);
const SK = r.d.requests[0].key;
r = await call('GET', '/plans/' + CP.id, undefined, { 'X-Support-Key': SK });
ok(r.d.role === 'support' && !r.d.readKey && r.d.supportExpires, 'support opens it (no view key handed out)', r.d);
ok((await call('PUT', '/plans/' + CP.id, { plan: layout({ guests: { g1: { name: 'Α' }, g2: { name: 'Β' } } }), name: '🛟 renamed' }, { 'X-Support-Key': SK })).status === 200, 'support can fix the plan');
ok(raw('plan:' + CP.id).name === 'Ελένη & Γιώργος', 'support never renames the plan');
ok((await call('DELETE', '/plans/' + CP.id, undefined, { 'X-Support-Key': SK })).status === 403, 'support cannot delete it');
ok((await call('POST', '/plans/' + CP.id + '/support', { hours: 168 }, { 'X-Support-Key': SK })).status === 403, 'support cannot extend its own access');
ok((await call('POST', '/plans/' + CP.id + '/rotate', {}, { 'X-Support-Key': SK })).status === 403, 'support cannot take the couple\'s keys');
ok((await call('POST', '/codes/abcdefghijklmnop', { id: CP.id }, { 'X-Edit-Key': SK })).status === 403, 'support cannot keep access through a sync code');
r = await call('GET', '/plans/' + CP.id, undefined, { 'X-Edit-Key': CP.editKey });
ok(r.d.support && r.d.audit.some(a => a.who === 'support' && a.what === 'open') && r.d.audit.some(a => a.who === 'support' && a.what === 'save') && r.d.audit.some(a => a.what === 'invite' && a.h === 24), 'couple sees the open access and what support did', r.d.audit);
ok((await call('DELETE', '/plans/' + CP.id + '/support', undefined, { 'X-Edit-Key': CP.editKey })).status === 200, 'couple ends the access');
ok((await call('GET', '/plans/' + CP.id, undefined, { 'X-Support-Key': SK })).status === 403, 'the support key is dead at once');
ok((await call('GET', '/admin/support', undefined, OWN)).d.requests.length === 0, 'and the invitation left the admin list');
await call('POST', '/plans/' + CP.id + '/support', { hours: 1 }, { 'X-Edit-Key': CP.editKey });
const SK2 = raw('plan:' + CP.id).support.key;
ok(SK2 !== SK, 'every invitation gets a new key');
patchRaw('plan:' + CP.id, o => { o.support.expires = Date.now() - 1000; });
ok((await call('GET', '/plans/' + CP.id, undefined, { 'X-Support-Key': SK2 })).status === 403, 'an expired invitation stops working by itself');
ok((await call('GET', '/admin/support', undefined, OWN)).d.requests.length === 0, 'expired invitations are not listed');

// ---------- 4. device links retire with every key change ----------
ok((await call('POST', '/codes/couplesphone1234', { id: CP.id }, { 'X-Edit-Key': CP.editKey })).status === 200, 'the couple links a second device with a sync code');
ok((await call('GET', '/plans/' + CP.id, undefined, { 'X-Sync-Code': 'couplesphone1234' })).d.role === 'couple', 'that device reads as couple');
r = await call('POST', '/plans/' + CP.id + '/rotate', {}, { 'X-Edit-Key': CP.editKey });
ok(r.status === 200 && r.d.editKey !== CP.editKey && r.d.readKey !== CP.readKey, 'the couple can issue new links themselves');
ok((await call('GET', '/plans/' + CP.id, undefined, { 'X-Sync-Code': 'couplesphone1234' })).status === 403, 'older device links stop working with the new links');
ok((await call('GET', '/plans/' + CP.id, undefined, { 'X-View-Key': CP.readKey })).status === 403, 'and the old view link too');
const CP2 = { id: CP.id, editKey: r.d.editKey, readKey: r.d.readKey };
await call('POST', '/codes/couplesphone1234', { id: CP.id }, { 'X-Edit-Key': CP2.editKey });
ok((await call('GET', '/plans/' + CP.id, undefined, { 'X-Sync-Code': 'couplesphone1234' })).d.role === 'couple', 'relinking with the new key works');
// admin reset (lost link)
r = await call('POST', '/admin/couples/' + cid + '/reset', {}, OWN);
ok(r.status === 200 && r.d.claimToken, 'admin can issue a new claim link for a lost link');
const resetTok = r.d.claimToken;
r = await call('PUT', '/plans/' + CP.id, { plan: layout() }, { 'X-Edit-Key': CP2.editKey });
ok(r.status === 403 && r.d.error === 'key_reset' && r.d.at, 'old devices are told TakeaSeat reset the access', r.d);
ok((await call('GET', '/plans/' + CP.id, undefined, { 'X-Sync-Code': 'couplesphone1234' })).status === 403, 'a reset also retires sync-code devices');
ok((await call('GET', '/plans/' + CP.id, undefined, { 'X-View-Key': CP2.readKey })).status === 403, 'and the view link');
r = await call('POST', '/claim', { token: resetTok, nonce: 'n2' });
r = await call('GET', '/plans/' + CP.id, undefined, { 'X-Edit-Key': r.d.editKey });
ok(r.d.audit.some(a => a.who === 'admin' && a.what === 'reset') && r.d.resetAt, 'the reset is in the log the couple sees');

// ---------- 5. a venue: template, locks, weddings ----------
r = await call('POST', '/admin/venues', { name: 'Κτήμα Test', contact: '6900000000', license: { type: 'per_wedding', quota: 10 } }, OWN);
const V = r.d; const VH = { 'X-Venue-Key': V.key };
r = await call('GET', '/admin/venues/' + V.id, undefined, OWN);
ok(r.d.key === V.key && !r.d.keyRotated, 'admin can read a key the venue has not changed yet');
r = await call('POST', '/venues/' + V.id + '/weddings', { label: 'Χωρίς πρότυπο' }, VH);
const W0 = r.d;
ok(!r.d.fromTemplate, 'a wedding before any template starts empty');
r = await call('GET', '/plans/' + W0.planId, undefined, { 'X-Edit-Key': W0.editKey });
ok(r.d.role === 'couple' && Object.values(r.d.perms).filter(x => typeof x === 'boolean').every(Boolean), 'no venue layout yet → the couple may change everything', r.d.perms);
await call('PUT', '/plans/' + W0.planId, { plan: layout() }, { 'X-Edit-Key': W0.editKey });
r = await call('PUT', '/plans/' + W0.planId, { plan: layout({ tables: [{ id: 1, shape: 'round', x: 700, y: 700, label: '1', capacity: 8, seats: Array(8).fill(null) }] }) }, { 'X-Edit-Key': W0.editKey });
ok(r.status === 200 && !r.d.enforced, 'the couple\'s own layout is not "locked" against them');
r = await call('GET', '/plans/' + W0.planId, undefined, { 'X-Edit-Key': W0.venueKey });
ok(r.d.role === 'venue' && r.d.layoutSet === false && r.d.couplePerms.layout === false, 'venue sees the locks it chose, and that they are not active yet', r.d);
await call('PUT', '/plans/' + W0.planId, { plan: r.d.plan }, { 'X-Edit-Key': W0.venueKey });
r = await call('GET', '/plans/' + W0.planId, undefined, { 'X-Edit-Key': W0.editKey });
ok(r.d.perms.layout === false, 'once the venue saves the layout, its locks apply');
ok((await call('GET', '/venues/' + V.id, undefined, VH)).d.weddings.find(w => w.planId === W0.planId).layoutSet === true, 'the console knows the layout is set');
// template
r = await call('POST', '/venues/' + V.id + '/rooms', { fromPlanId: W0.planId }, VH);
const T = r.d;
ok(r.status === 200 && T.venueKey, 'venue creates its template from one of its weddings');
const tplan = raw('plan:' + T.planId).plan;
ok(tplan.tables.length === 1 && tplan.tables[0].x === 700 && Object.keys(tplan.guests).length === 0 && tplan.features.every(f => f.by === 'venue'), 'the template takes the space and tables, no people; decor marked as the venue\'s');
ok((await call('GET', '/venues/' + V.id, undefined, VH)).d.venue.weddingCount === 1 && raw('venue:' + V.id).used === 1, 'the template is not a wedding and costs no licence credit');
r = await call('PUT', '/plans/' + T.planId, { plan: layout({ guests: { x: { name: 'should not copy' } } }) }, { 'X-Edit-Key': T.venueKey });
ok(r.status === 200, 'venue edits the template in the planner');
r = await call('GET', '/plans/' + T.planId, undefined, { 'X-Edit-Key': T.venueKey });
ok(r.d.role === 'venue' && r.d.template === true && r.d.couplePerms === undefined, 'template opens as venue, marked as template');
ok((await call('POST', '/venues/' + V.id + '/rooms', { fromPlanId: C.id }, VH)).status === 404 && (await call('GET', '/venues/' + V.id, undefined, VH)).d.rooms.length === 1, 'a room is never copied from someone else\'s plan');
r = await call('PUT', '/venues/' + V.id + '/defaults', { perms: { floor: false, decor: false, layout: false, tables: false, seats: true, labels: false, maxSeats: 10 } }, VH);
ok(r.status === 200 && r.d.defaultPerms.labels === false && r.d.defaultPerms.maxSeats === 10, 'venue sets what couples may change, with a seat maximum');
r = await call('POST', '/venues/' + V.id + '/weddings', { label: 'Άννα & Πέτρος' }, VH);
ok(r.status === 200 && r.d.fromTemplate && r.d.editKey && r.d.venueKey, 'a new wedding is created from the template');
const W = r.d;
const wplan = raw('plan:' + W.planId).plan;
ok(wplan.tables.length === 2 && Object.keys(wplan.guests).length === 0 && wplan.tables.every(t => t.seats.every(s => s === null)) && wplan._uid === 50, 'the copy has the space, the tables and the id counter — no people');
r = await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.editKey });
ok(r.d.role === 'couple' && r.d.perms.layout === false && r.d.perms.seats === true && r.d.perms.labels === false && r.d.perms.maxSeats === 10, 'couple link: the venue\'s locks', r.d.perms);
ok(!JSON.stringify(r.d).includes(W.venueKey) && !JSON.stringify(r.d).includes(V.id), 'the couple never receives the venue key or the venue id');
const base = r.d.plan, upd0 = r.d.updated;
const tampered = JSON.parse(JSON.stringify(base));
tampered.tables[0].x = 999; tampered.tables[0].rot = 45; tampered.tables[0].label = 'ΑΛΛΑΓΗ'; tampered.tables[0].capacity = 14; tampered.tables[0].seats = Array(14).fill(null);
tampered.tables[0].seats[0] = 'g1'; tampered.tables[0].seats[12] = 'g2'; tampered.guests = { g1: { name: 'Κώστας' }, g2: { name: 'Ελένη' } };
tampered.tables.splice(1, 1); tampered.tables.push({ id: 99, shape: 'round', x: 1, y: 1, label: 'new', capacity: 8, seats: Array(8).fill(null) });
tampered.features[0].x = 1; tampered.features.push({ id: 'fc', kind: 'prop', x: 10, y: 10, w: 40, h: 40, label: 'Photo booth', by: 'venue' });
tampered.stage = { w: 100, h: 100 }; tampered.stageMaterial = 'sand'; tampered.layoutVersion = 1;
r = await call('PUT', '/plans/' + W.planId, { plan: tampered, baseUpdated: upd0, name: 'hijack' }, { 'X-Edit-Key': W.editKey });
ok(r.status === 200 && r.d.enforced === true && r.d.plan, 'a locked change is enforced by the server and the fixed plan comes back', r.d);
const after = raw('plan:' + W.planId);
const t1 = after.plan.tables.find(t => t.id === 1);
ok(t1.x === 100 && t1.rot === undefined && t1.label === '1', 'position, rotation and name stay the venue\'s', t1);
ok(t1.capacity === 10 && t1.seats.length === 10 && t1.seats[0] === 'g1' && !t1.seats.includes('g2'), 'seats may grow only up to the venue maximum (the 13th chair was cut)', t1);
ok(after.plan.tables.length === 2 && after.plan.tables.some(t => t.id === 2) && !after.plan.tables.some(t => t.id === 99), 'the deleted table came back, the added one was dropped');
const fv = after.plan.features.find(f => f.id === 'f1'), fc = after.plan.features.find(f => f.id === 'fc');
ok(fv && fv.x === 500 && fc && fc.by === 'couple', 'the venue\'s dance floor stays put; the couple\'s own photo booth is theirs (cannot claim to be the venue\'s)', after.plan.features);
ok(after.plan.stage.w === 2000 && after.plan.stageMaterial === 'grass' && after.plan.layoutVersion === 5, 'floor untouched, layout version pinned');
ok(after.name === 'Άννα & Πέτρος' && Object.keys(after.plan.guests).length === 2, 'the couple cannot rename the wedding; the guests are theirs');
const moved = JSON.parse(JSON.stringify(after.plan)); moved.features.find(f => f.id === 'fc').x = 77;
r = await call('PUT', '/plans/' + W.planId, { plan: moved, baseUpdated: after.updated }, { 'X-Edit-Key': W.editKey });
ok(!r.d.enforced && raw('plan:' + W.planId).plan.features.find(f => f.id === 'fc').x === 77, 'the couple moves its own decor freely');
// «Συνεργάτες»: not one of the venue's locks — the couple of a locked plan writes the list, the venue reads the same one
{
  const c3 = raw('plan:' + W.planId), withV = JSON.parse(JSON.stringify(c3.plan));
  withV.vendors = [{ id: 'v1', role: 'Φωτογράφος', name: 'Γιάννης Φωτό', phone: '6900000001', time: '17:30', where: 'δίπλα στην πίστα' }];
  r = await call('PUT', '/plans/' + W.planId, { plan: withV, baseUpdated: c3.updated }, { 'X-Edit-Key': W.editKey });
  ok(r.status === 200 && !r.d.enforced && raw('plan:' + W.planId).plan.vendors[0].phone === '6900000001', 'vendors: the couple of a locked venue plan keeps the vendors it wrote', r.d);
  r = await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.venueKey });
  ok(r.status === 200 && r.d.plan.vendors.length === 1 && r.d.plan.vendors[0].time === '17:30', 'vendors: the venue reads the same list', r.d.plan.vendors);
}
// «Πρόγραμμα»: the same — the couple of a locked plan writes the timeline, the venue reads the same one
{
  const c3 = raw('plan:' + W.planId), withT = JSON.parse(JSON.stringify(c3.plan));
  withT.timeline = [{ id: 't1', time: '21:30', what: 'Πρώτος χορός', who: 'DJ', note: 'το τραγούδι μας' }];
  r = await call('PUT', '/plans/' + W.planId, { plan: withT, baseUpdated: c3.updated }, { 'X-Edit-Key': W.editKey });
  ok(r.status === 200 && !r.d.enforced && raw('plan:' + W.planId).plan.timeline[0].what === 'Πρώτος χορός', 'timeline: the couple of a locked venue plan keeps the timeline it wrote', r.d);
  r = await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.venueKey });
  ok(r.status === 200 && r.d.plan.timeline.length === 1 && r.d.plan.timeline[0].time === '21:30' && r.d.plan.vendors.length === 1, 'timeline: the venue reads the same timeline, the vendors still there', r.d.plan.timeline);
}
const cur2 = raw('plan:' + W.planId);
const t2 = JSON.parse(JSON.stringify(cur2.plan)); t2.tables[0].x = 5;
r = await call('PUT', '/plans/' + W.planId, { plan: t2, baseUpdated: cur2.updated }, { 'X-Edit-Key': W.editKey, 'X-Client': '1' });
ok(r.status === 409 && r.d.plan && r.d.plan.tables[0].x === 100, 'an old planner gets a 409 carrying the enforced plan, so it adopts it');
ok((await call('PUT', '/plans/' + W.planId, { plan: null, allowWipe: true }, { 'X-Edit-Key': W.editKey })).status === 422, 'nobody can replace a plan with nothing');
ok((await call('DELETE', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.editKey })).status === 403, 'the couple cannot delete a venue wedding');
ok((await call('POST', '/plans/' + W.planId + '/support', { hours: 24 }, { 'X-Edit-Key': W.editKey })).status === 403, 'the couple of a venue wedding cannot invite support (the venue decides)');
ok((await call('POST', '/plans/' + W.planId + '/rotate', {}, { 'X-Edit-Key': W.editKey })).status === 403, 'the couple cannot rotate a venue wedding\'s keys');
// restore cannot undo locks
r = await call('PUT', '/plans/' + W.planId, { plan: layout() }, { 'X-Edit-Key': W.venueKey });
ok(r.status === 200 && !r.d.enforced, 'the venue changes anything');
const cur3 = raw('plan:' + W.planId); patchRaw('plan:' + W.planId, o => { o.plan.tables[0].x = 555; });
const hist = raw('hist:' + W.planId); const oldV = hist[0];
r = await call('POST', '/plans/' + W.planId + '/restore', { updated: oldV.updated }, { 'X-Edit-Key': W.editKey });
ok(r.status === 200 && r.d.plan && raw('plan:' + W.planId).plan.tables.find(t => t.id === 1).x === 555, 'a restore by the couple keeps the venue\'s current layout', r.d);
// per-wedding permissions, applying defaults to all
r = await call('PATCH', '/venues/' + V.id + '/weddings/' + W.planId, { perms: { layout: true } }, VH);
ok(r.status === 200 && r.d.perms.layout === true && r.d.perms.labels === false, 'venue opens one permission for one wedding');
ok((await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.editKey })).d.perms.layout === true, 'the couple gets it at once');
r = await call('PUT', '/venues/' + V.id + '/defaults', { perms: { layout: false }, applyToAll: true }, VH);
ok(r.d.applied === 2 && (await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.editKey })).d.perms.layout === false, 'the default can be applied to every existing wedding');
// venue support + key rotation
r = await call('POST', '/plans/' + W.planId + '/support', { hours: 24, message: 'Βοήθεια' }, VH);
ok(r.status === 200, 'the venue can invite support for one of its weddings');
r = await call('GET', '/venues/' + V.id, undefined, VH);
ok(r.d.weddings.find(w => w.planId === W.planId).supportExpires > Date.now() && r.d.rooms.length === 1 && r.d.rooms[0].planId === T.planId, 'the console shows the open access and the room');
ok((await call('GET', '/admin/support', undefined, OWN)).d.requests.some(q => q.kind === 'venue' && q.venueName === 'Κτήμα Test'), 'admin sees the venue invitation');
r = await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.editKey });
ok(r.d.support && r.d.support.by === 'venue', 'the couple sees that support was let in by the venue');
ok((await call('POST', '/codes/venuedevice12345', { id: W.planId }, { 'X-Edit-Key': W.venueKey })).status === 200 && raw('code:venuedevice12345').plans[0].role === 'venue', 'a venue device links as venue');
r = await call('POST', '/venues/' + V.id + '/rotate', {}, VH);
const VK2 = r.d.key;
ok((await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.venueKey })).status === 403, 'rotating the console key renews every per-wedding venue link');
ok((await call('GET', '/plans/' + W.planId, undefined, { 'X-Sync-Code': 'venuedevice12345' })).status === 403, 'and retires venue device links');
ok((await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.editKey })).d.role === 'couple', 'couple links keep working');
r = await call('GET', '/venues/' + V.id, undefined, { 'X-Venue-Key': VK2 });
const W2vk = r.d.weddings.find(w => w.planId === W.planId).venueKey;
ok(W2vk !== W.venueKey && (await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W2vk })).d.role === 'venue', 'the console hands out the new venue links');
r = await call('GET', '/admin/venues/' + V.id, undefined, OWN);
ok(r.d.key === null && r.d.keyRotated === true, 'after the venue sets its own key, the admin cannot read it');
ok(!JSON.stringify((await call('GET', '/admin/venues', undefined, OWN)).d).includes(W.planId), 'the admin venue list shows no wedding ids');
r = await call('POST', '/admin/venues/' + V.id + '/reset-key', {}, OWN);
ok(r.status === 200 && (await call('GET', '/venues/' + V.id, undefined, { 'X-Venue-Key': VK2 })).status === 403, 'an admin reset gives a new key and the venue notices (its key dies)');
// isolation between tenants
r = await call('POST', '/admin/venues', { name: 'Άλλο κτήμα' }, OWN);
const V2 = r.d;
ok((await call('GET', '/plans/' + W.planId, undefined, { 'X-Venue-Key': V2.key })).status === 403, 'another venue cannot read it');
await call('DELETE', '/venues/' + V2.id + '/weddings/' + W.planId, undefined, { 'X-Venue-Key': V2.key });
ok(m.has('plan:' + W.planId), 'another venue cannot delete it by id');
ok((await call('PATCH', '/venues/' + V2.id + '/weddings/' + W.planId, { perms: { layout: true } }, { 'X-Venue-Key': V2.key })).status === 404, 'another venue cannot change its permissions');
ok((await call('POST', '/venues/' + V2.id + '/rooms', { fromPlanId: W.planId }, { 'X-Venue-Key': V2.key })).status === 404, 'another venue cannot copy its layout');
ok((await call('GET', '/plans/' + C.id, undefined, { 'X-Venue-Key': V2.key })).status === 403, 'a venue key never opens a couple-owned plan');

// ---------- 6. sync-code roles ----------
r = await call('POST', '/codes/couplecodecouple', { id: W.planId }, { 'X-Edit-Key': W.editKey });
ok(raw('code:couplecodecouple').plans[0].role === 'couple', 'a couple device links as couple');
await call('POST', '/codes/couplecodecouple', { id: W.planId, name: 'x' });
ok(raw('code:couplecodecouple').plans[0].role === 'couple', 'a keyless refresh never upgrades the role');
r = await call('GET', '/plans/' + W.planId, undefined, { 'X-Sync-Code': 'couplecodecouple' });
ok(r.d.role === 'couple' && r.d.perms.labels === false, 'code auth keeps the couple restricted');

// ---------- 6b. review fixes ----------
{ // a used claim link's retry never outlives a reset
  const c2 = (await call('POST', '/admin/couples', { name: 'Retry' }, OWN)).d;
  const k1 = (await call('POST', '/claim', { token: c2.claimToken, nonce: 'devX' })).d;
  await call('POST', '/admin/couples/' + c2.couple.id + '/reset', {}, OWN);
  ok((await call('POST', '/claim', { token: c2.claimToken, nonce: 'devX' })).status === 410, 'after a reset, the old link\'s retry gives nothing');
  const cid2 = c2.couple.id; const tok2 = raw('couple:' + cid2).claimToken;
  const k2 = (await call('POST', '/claim', { token: tok2, nonce: 'real' })).d;
  const lg = (await call('GET', '/plans/' + k2.id, undefined, { 'X-Edit-Key': k2.editKey })).d.audit;
  ok(lg.some(e => e.what === 'claim_reset'), 'opening a reset link is labelled as such in the couple\'s log');
  // extra plans are erased with the licence and refused after it
  const child = (await call('POST', '/plans', { name: 'child', plan: layout({ guests: { g: { name: 'Γιαγιά' } } }), parentId: k2.id }, { 'X-Edit-Key': k2.editKey })).d;
  ok(child.id && raw('couple:' + cid2).plans.includes(child.id), 'an extra plan is recorded on the couple\'s licence');
  await call('DELETE', '/admin/couples/' + cid2, undefined, OWN);
  ok(!m.has('plan:' + child.id) && !m.has('plan:' + k2.id), 'erasure removes the extra plans too');
}
{ // a room grown to the LEFT/UP moves every item: when part of that is refused, all of it is (never a half-shifted plan)
  const V5 = (await call('POST', '/admin/venues', { name: 'V5' }, OWN)).d, H5 = { 'X-Venue-Key': V5.key };
  const W5 = (await call('POST', '/venues/' + V5.id + '/weddings', { label: 'W5' }, H5)).d;
  const room = () => ({ ...layout(), tables: [1, 2, 3].map(i => ({ id: i, shape: 'round', x: 100.25 * i + 0.13, y: 300.7, label: String(i), capacity: 8, seats: Array(8).fill(null) })),
    features: [{ id: 'fa', kind: 'zone', x: 378.18, y: 1554, w: 2167, h: 296, label: 'Wood' }, { id: 'fb', kind: 'prop', x: 41, y: 1554, w: 100, h: 60, label: 'WC' }] });
  const setRoom = async perms => { await call('PUT', '/plans/' + W5.planId, { plan: room() }, { 'X-Edit-Key': W5.venueKey });
    await call('PATCH', '/venues/' + V5.id + '/weddings/' + W5.planId, { perms }, H5);
    return (await call('GET', '/plans/' + W5.planId, undefined, { 'X-Edit-Key': W5.editKey })).d; };
  const shifted = (p, dx, dy, dw, dh) => { const q = JSON.parse(JSON.stringify(p)); q.tables.forEach(t => { t.x += dx; t.y += dy; }); q.features.forEach(f => { f.x += dx; f.y += dy; }); q.stage = { ...q.stage, w: q.stage.w + dw, h: q.stage.h + dh }; return q; };
  const same = (s, p) => s.stage.w === p.stage.w && s.stage.h === p.stage.h && s.tables.every((t, i) => t.x === p.tables[i].x && t.y === p.tables[i].y) && s.features.every((f, i) => f.x === p.features[i].x && f.y === p.features[i].y);
  const pos = s => [s.stage, s.tables.map(t => [t.x, t.y]), s.features.map(f => [f.x, f.y])];
  let g = await setRoom({ floor: true, decor: true, layout: false, tables: true, seats: true, labels: true });
  let pr = await call('PUT', '/plans/' + W5.planId, { plan: shifted(g.plan, 140, 0, 140, 0), baseUpdated: g.updated }, { 'X-Edit-Key': W5.editKey });
  let st = raw('plan:' + W5.planId).plan;
  ok(pr.d.enforced && same(st, room()), 'room grown left while tables are locked: refused as a whole — the room, every table and the decor exactly as they were', pos(st));
  g = await setRoom({ floor: true, decor: false, layout: true, tables: true, seats: true, labels: true });
  pr = await call('PUT', '/plans/' + W5.planId, { plan: shifted(g.plan, 0, 90, 0, 90), baseUpdated: g.updated }, { 'X-Edit-Key': W5.editKey });
  st = raw('plan:' + W5.planId).plan;
  ok(pr.d.enforced && same(st, room()), 'room grown up while the venue\'s decor is locked: tables back too, the room as it was', pos(st));
  g = await setRoom({ floor: true, decor: true, layout: false, tables: true, seats: true, labels: true });
  pr = await call('PUT', '/plans/' + W5.planId, { plan: shifted(g.plan, 140, 0, 200, 0), baseUpdated: g.updated }, { 'X-Edit-Key': W5.editKey });
  st = raw('plan:' + W5.planId).plan;
  ok(st.stage.w === 2060 && same({ ...st, stage: room().stage }, room()), 'grown left 140 and right 60 in one save, tables locked: the right side stays (the floor is open), the left shift goes', pos(st));
  g = await setRoom({ floor: false, decor: true, layout: true, tables: true, seats: true, labels: true });
  pr = await call('PUT', '/plans/' + W5.planId, { plan: shifted(g.plan, 140, 60, 140, 60), baseUpdated: g.updated }, { 'X-Edit-Key': W5.editKey });
  st = raw('plan:' + W5.planId).plan;
  ok(pr.d.enforced && same(st, room()), 'floor locked, everything else open: the room stays and so do the items (not shifted against it)', pos(st));
  g = await setRoom({ floor: true, decor: true, layout: true, tables: true, seats: true, labels: true });
  pr = await call('PUT', '/plans/' + W5.planId, { plan: shifted(g.plan, 140, 60, 140, 60), baseUpdated: g.updated }, { 'X-Edit-Key': W5.editKey });
  st = raw('plan:' + W5.planId).plan;
  ok(!pr.d.enforced && st.stage.w === 2140 && st.tables[0].x === 100.25 + 0.13 + 140 && st.features[0].x === 378.18 + 140, 'with every right the growth to the left/up is kept as sent', pos(st));
  g = await setRoom({ floor: true, decor: true, layout: false, tables: true, seats: true, labels: true });
  const one = JSON.parse(JSON.stringify(g.plan)); one.tables[1].x += 50; one.features[1].x += 30; one.stage = { ...one.stage, w: one.stage.w + 300 };
  pr = await call('PUT', '/plans/' + W5.planId, { plan: one, baseUpdated: g.updated }, { 'X-Edit-Key': W5.editKey });
  st = raw('plan:' + W5.planId).plan;
  ok(st.stage.w === 2300 && st.tables[1].x === room().tables[1].x && st.features[1].x === 41 + 30 && st.features[0].x === 378.18, 'no shift: a table move is refused alone, the decor move and the room grown right are kept', pos(st));
  const add = shifted(g.plan, 0, 75, 0, 75); add.tables.push({ id: 9, shape: 'round', x: 500, y: 40, label: '9', capacity: 8, seats: Array(8).fill(null) }); add.tables[0].seats[0] = 'gz'; add.guests = { gz: { name: 'Ζωή' } };
  g = await setRoom({ floor: true, decor: true, layout: false, tables: true, seats: true, labels: true });
  pr = await call('PUT', '/plans/' + W5.planId, { plan: add, baseUpdated: g.updated }, { 'X-Edit-Key': W5.editKey });
  st = raw('plan:' + W5.planId).plan;
  ok(same({ ...st, tables: st.tables.slice(0, 3) }, room()) && st.tables[3].id === 9 && st.tables[3].y === 40 - 75 && st.tables[0].seats[0] === 'gz', 'a table added in the same save keeps its place in the room as it was; names and seats stay', pos(st));
}
{ // capacity coercion, poisoned counters, label normalisation, support acting for the venue, the venue's message
  const V3 = (await call('POST', '/admin/venues', { name: 'V3' }, OWN)).d, H3 = { 'X-Venue-Key': V3.key };
  const T3 = (await call('POST', '/venues/' + V3.id + '/rooms', {}, H3)).d;
  const longName = 'Τραπέζι με ένα πολύ πολύ μακρύ όνομα που ξεπερνά τους εξήντα χαρακτήρες σίγουρα';
  const lay = layout(); lay.tables[0].label = longName;
  await call('PUT', '/plans/' + T3.planId, { plan: lay }, { 'X-Edit-Key': T3.venueKey });
  await call('PUT', '/venues/' + V3.id + '/defaults', { perms: { floor: false, decor: false, layout: false, tables: false, seats: true, labels: false, maxSeats: 8 } }, H3);
  const W3 = (await call('POST', '/venues/' + V3.id + '/weddings', { label: 'W3' }, H3)).d;
  let g = (await call('GET', '/plans/' + W3.planId, undefined, { 'X-Edit-Key': W3.editKey })).d;
  const shown = JSON.parse(JSON.stringify(g.plan)); shown.tables[0].label = longName.slice(0, 60); shown.guests = { a: { name: 'A' } };
  let pr = await call('PUT', '/plans/' + W3.planId, { plan: shown, baseUpdated: g.updated }, { 'X-Edit-Key': W3.editKey });
  ok(pr.status === 200 && !pr.d.enforced, 'a label the planner trimmed is not reported as a locked change');
  g = (await call('GET', '/plans/' + W3.planId, undefined, { 'X-Edit-Key': W3.editKey })).d;
  const zero = JSON.parse(JSON.stringify(g.plan)); zero.tables[0].capacity = 0; zero.tables[0].seats = Array(10).fill(null).map((x, i) => 'g' + i);
  pr = await call('PUT', '/plans/' + W3.planId, { plan: zero, baseUpdated: g.updated }, { 'X-Edit-Key': W3.editKey });
  const t0c = raw('plan:' + W3.planId).plan.tables[0];
  ok(t0c.capacity === 8 && t0c.seats.length === 8, 'capacity 0 cannot sneak past the seat maximum', t0c);
  {   // the seat maximum covers an honour table the couple adds (it was exempt: a way around the venue's layout); the venue's own keeps its size
    const lay4 = layout(); lay4.tables.push({ id: 3, shape: 'head', x: 900, y: 1200, label: 'H', capacity: 14, seats: Array(14).fill(null) });
    await call('PUT', '/plans/' + T3.planId, { plan: lay4 }, { 'X-Edit-Key': T3.venueKey });
    await call('PUT', '/venues/' + V3.id + '/defaults', { perms: { floor: false, decor: false, layout: false, tables: true, seats: true, labels: false, maxSeats: 8 } }, H3);
    const W4 = (await call('POST', '/venues/' + V3.id + '/weddings', { label: 'W4' }, H3)).d, H4 = { 'X-Edit-Key': W4.editKey };
    const g4 = (await call('GET', '/plans/' + W4.planId, undefined, H4)).d;
    const addH = JSON.parse(JSON.stringify(g4.plan)); addH.tables.push({ id: 40, shape: 'head', x: 900, y: 300, label: 'H2', capacity: 30, seats: Array(30).fill(null) });
    const r4 = await call('PUT', '/plans/' + W4.planId, { plan: addH, baseUpdated: g4.updated }, H4);
    const p4 = raw('plan:' + W4.planId).plan, h40 = p4.tables.find(t => t.id === 40), h3 = p4.tables.find(t => t.id === 3);
    ok(r4.status === 200 && h40 && h40.capacity === 8 && h40.seats.length === 8, 'a venue\'s seat maximum covers an honour table the couple adds', h40 && h40.capacity);
    ok(h3 && h3.capacity === 14, 'the venue\'s own honour table keeps the size the venue gave it', h3 && h3.capacity);
    await call('PUT', '/plans/' + T3.planId, { plan: lay }, { 'X-Edit-Key': T3.venueKey });
    await call('PUT', '/venues/' + V3.id + '/defaults', { perms: { floor: false, decor: false, layout: false, tables: false, seats: true, labels: false, maxSeats: 8 } }, H3);
  }
  g = (await call('GET', '/plans/' + W3.planId, undefined, { 'X-Edit-Key': W3.editKey })).d;
  const poison = JSON.parse(JSON.stringify(g.plan)); poison._uid = 2 ** 53;
  await call('PUT', '/plans/' + W3.planId, { plan: poison, baseUpdated: g.updated }, { 'X-Edit-Key': W3.editKey });
  ok(raw('plan:' + W3.planId).plan._uid === 50, 'an absurd id counter is ignored');
  await call('POST', '/plans/' + W3.planId + '/support', { hours: 24, message: 'μόνο για την υποστήριξη' }, H3);
  g = (await call('GET', '/plans/' + W3.planId, undefined, { 'X-Edit-Key': W3.editKey })).d;
  ok(g.support && g.support.message === undefined, 'the couple does not see the venue\'s message to support');
  const SK3 = raw('plan:' + W3.planId).support.key;
  const sp = JSON.parse(JSON.stringify(g.plan)); sp.features.push({ id: 'cake', kind: 'prop', x: 1, y: 1, w: 10, h: 10, label: 'Τούρτα' });
  await call('PUT', '/plans/' + W3.planId, { plan: sp, baseUpdated: g.updated }, { 'X-Support-Key': SK3 });
  ok(raw('plan:' + W3.planId).plan.features.find(f => f.id === 'cake').by === 'venue', 'support let in by the venue places items for the venue');
  // a couple-key refresh never downgrades a venue device link
  await call('POST', '/codes/venuedev99999999', { id: W3.planId }, { 'X-Edit-Key': W3.venueKey });
  await call('POST', '/codes/venuedev99999999', { id: W3.planId }, { 'X-Edit-Key': W3.editKey });
  ok((await call('GET', '/plans/' + W3.planId, undefined, { 'X-Sync-Code': 'venuedev99999999' })).d.role === 'venue', 'a venue device link stays venue when a couple key refreshes it');
  // template from a wedding drops the couple's group names and own decor
  const withCouple = JSON.parse(JSON.stringify(raw('plan:' + W3.planId).plan)); withCouple.groups = [{ id: 'grp1', name: 'Θείοι της Μαρίας', color: '#e26d8a' }]; withCouple.features.push({ id: 'pb', kind: 'prop', x: 5, y: 5, w: 5, h: 5, label: 'Photo booth', by: 'couple' });
  patchRaw('plan:' + W3.planId, o => { o.plan = withCouple; });
  const V4 = (await call('POST', '/admin/venues', { name: 'V4' }, OWN)).d, H4 = { 'X-Venue-Key': V4.key };
  const W4 = (await call('POST', '/venues/' + V4.id + '/weddings', { label: 'W4' }, H4)).d;
  patchRaw('plan:' + W4.planId, o => { o.plan = withCouple; });
  const T4 = (await call('POST', '/venues/' + V4.id + '/rooms', { fromPlanId: W4.planId }, H4)).d;
  const tp = raw('plan:' + T4.planId).plan;
  ok(!tp.groups.some(x => /Μαρίας/.test(x.name)) && !tp.features.some(f => f.id === 'pb'), 'a template made from a wedding carries no couple group names and no couple decor');
}
{ // grace: a device with a sync code still gets the legacy read
  m.set('plan:legacyTwo0000000000', JSON.stringify({ name: 'L2', plan: layout(), editKey: 'l2', readKey: 'rk2', updated: 1, owner: { type: 'couple' }, legacyOpenUntil: Date.now() + 1e6 }));
  ok((await call('GET', '/plans/legacyTwo0000000000', undefined, { 'X-Sync-Code': 'someothercode9999' })).d.legacy === true, 'the grace read ignores an unrelated sync code');
}

// ---------- 7. erasure ----------
r = await call('DELETE', '/admin/couples/' + cid, undefined, OWN);
ok(r.status === 200 && !m.has('plan:' + cplan) && !m.has('couple:' + cid), 'admin erasure deletes the couple plan and licence');
r = await call('DELETE', '/plans/' + C.id, undefined, { 'X-Edit-Key': C.editKey });
ok(r.status === 200 && !m.has('plan:' + C.id), 'a couple can delete its own plan');
r = await call('DELETE', '/admin/venues/' + V.id, undefined, OWN);
ok(!m.has('plan:' + W.planId) && !m.has('plan:' + T.planId) && !m.has('venue:' + V.id), 'deleting a venue erases its weddings and its template');

// ---------- 8. email: links and keys go to the customer, never through the admin ----------
{
  ok((await call('POST', '/recover', { email: 'a@b.gr' })).status === 503 && (await call('GET', '/admin/mail', undefined, OWN)).d.enabled === false, 'without mail: recovery answers mail_off, admin sees mail off');
  const noMail = (await call('POST', '/admin/couples', { name: 'NoMail', email: 'nm@example.com' }, OWN)).d;
  ok(noMail.claimToken && noMail.mailed === false, 'without mail the admin still gets the claim link (today\'s flow)');
  const sent = [];
  env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { sent.push(msg); return true; } };
  env.PUBLIC_URL = 'https://takeaseat.gr';
  const last = () => sent[sent.length - 1];
  const tok = (msg, kind) => { const x = new RegExp('#' + kind + '=([A-Za-z0-9]+)').exec(msg.text); return x && x[1]; };
  ok((await call('GET', '/admin/mail', undefined, OWN)).d.enabled === true, 'admin sees mail on');
  ok((await call('POST', '/admin/couples', { name: 'X', email: 'not an email' }, OWN)).status === 400, 'a malformed address is refused');

  // couple: the claim link goes by mail only
  let r = await call('POST', '/admin/couples', { name: 'Νίκος & Ελένη', email: ' Couple@Example.COM ', lang: 'en' }, OWN);
  const cp = r.d.couple;
  ok(r.status === 200 && r.d.mailed === true && !r.d.claimToken && !cp.claimToken && cp.pendingClaim && cp.email === 'couple@example.com', 'with mail: the claim link is e-mailed and never returned to the admin', r.d);
  ok(last().to === 'couple@example.com' && last().text.includes('https://takeaseat.gr/seating-planner.html#claim=') && last().text.includes('Νίκος & Ελένη'), 'the mail carries the claim link on the public URL, in the couple\'s language', last());
  ok(!(await call('GET', '/admin/couples', undefined, OWN)).d.couples.some(c => c.claimToken && c.id === cp.id), 'the admin list never shows a mailed claim link');
  const claimT = tok(last(), 'claim');
  r = await call('POST', '/claim', { token: claimT, nonce: 'n1' });
  const cPlan = r.d.id, cKey = r.d.editKey;
  ok(r.status === 200 && cKey && raw('couple:' + cp.id).emailVerified === true, 'the couple opens the mailed link; that proves the address');
  ok(raw('email:couple@example.com').couples.includes(cp.id), 'the address is indexed for recovery');

  // self-service recovery
  let before = sent.length;
  r = await call('POST', '/recover', { email: 'nobody@example.com' });
  ok(r.status === 200 && sent.length === before, 'recovery answers the same for an unknown address and sends nothing');
  ok((await call('POST', '/recover', { email: 'bad' })).status === 400, 'recovery refuses a malformed address');
  r = await call('POST', '/recover', { email: 'COUPLE@example.com', lang: 'el' });
  ok(r.status === 200 && sent.length === before + 1 && last().to === 'couple@example.com' && last().text.includes('#recover=') && last().subject.includes('σύνδεσμοί'), 'a known address gets one mail with a recovery link', last());
  const recT = tok(last(), 'recover');
  r = await call('POST', '/recover/couple', { token: recT, nonce: 'dev1' });
  ok(r.status === 200 && r.d.plans.length === 1 && r.d.plans[0].id === cPlan && r.d.plans[0].editKey === cKey && r.d.plans[0].readKey, 'the recovery link gives the couple its keys back', r.d);
  ok(raw('plan:' + cPlan).audit.some(e => e.what === 'recover'), 'recovery shows in the couple\'s access log');
  ok((await call('POST', '/recover/couple', { token: recT, nonce: 'dev1' })).status === 200, 'the same device may retry a lost answer');
  ok((await call('POST', '/recover/couple', { token: recT, nonce: 'other' })).status === 410, 'a recovery link opens once');
  ok((await call('POST', '/recover/couple', { token: 'x'.repeat(32) })).status === 404, 'an unknown recovery link is refused');
  before = sent.length;
  for (let i = 0; i < 4; i++) await call('POST', '/recover', { email: 'couple@example.com' });
  ok(sent.length === before + 2, 'at most 3 recovery mails an hour per address', sent.length - before);
  m.delete('rlmail:recover:couple@example.com');
  await call('POST', '/recover', { email: 'couple@example.com' });
  const staleT = tok(last(), 'recover');
  const rot = (await call('POST', '/plans/' + cPlan + '/rotate', {}, { 'X-Edit-Key': cKey })).d;
  ok((await call('POST', '/recover/couple', { token: staleT, nonce: 'z' })).status === 410, 'a recovery link sent before "new links" no longer works');
  m.delete('rlmail:recover:couple@example.com');
  await call('POST', '/recover', { email: 'couple@example.com' });
  const oldT = tok(last(), 'recover'); patchRaw('tok:' + oldT, o => { o.createdAt -= 2 * 3600000; });
  r = await call('POST', '/recover/couple', { token: oldT, nonce: 'z' });
  ok(r.status === 410 && r.d.error === 'token_expired', 'a recovery link expires after an hour');

  // the couple changes its own recovery email (confirmed by mail; the old address is told)
  const CK = { 'X-Edit-Key': rot.editKey };
  r = await call('GET', '/plans/' + cPlan, undefined, CK);
  ok(r.d.email === 'couple@example.com' && r.d.mail === true, 'the couple sees its recovery email');
  ok(!('email' in (await call('GET', '/plans/' + cPlan, undefined, { 'X-View-Key': rot.readKey })).d), 'a view link never sees the email');
  ok((await call('POST', '/plans/' + cPlan + '/email', { email: 'x@example.com' }, { 'X-View-Key': rot.readKey })).status === 403, 'a viewer cannot change the email');
  r = await call('POST', '/plans/' + cPlan + '/email', { email: 'New@Example.com', lang: 'el' }, CK);
  ok(r.status === 200 && r.d.pending === 'ne***@example.com' && last().to === 'new@example.com' && last().text.includes('seating-planner-el.html#verify='), 'a new address gets a confirmation link', r.d);
  ok(raw('couple:' + cp.id).email === 'couple@example.com', 'nothing changes until the new address confirms');
  const verT = tok(last(), 'verify'); before = sent.length;
  r = await call('POST', '/verify', { token: verT, nonce: 'v' });
  ok(r.status === 200 && raw('couple:' + cp.id).email === 'new@example.com' && !m.has('email:couple@example.com') && raw('email:new@example.com').couples.includes(cp.id), 'confirmed: the new address replaces the old one in the index');
  ok(sent.length === before + 1 && sent[before].to === 'couple@example.com' && sent[before].text.includes('ne***@example.com'), 'the old address is told about the change');
  ok(raw('plan:' + cPlan).audit.some(e => e.what === 'email' && e.who === 'couple'), 'the change shows in the access log');
  ok((await call('POST', '/verify', { token: verT, nonce: 'other' })).status === 410, 'a confirmation link works once');

  // admin changes the address (lost mailbox): visible to the couple
  before = sent.length;
  r = await call('PATCH', '/admin/couples/' + cp.id, { email: 'third@example.com' }, OWN);
  ok(r.status === 200 && sent[before].to === 'new@example.com' && sent[before].text.includes('TakeaSeat'), 'an admin change of address is mailed to the old address');
  ok(raw('plan:' + cPlan).audit.some(e => e.what === 'email' && e.who === 'admin'), 'and logged in the couple\'s access log');
  r = await call('POST', '/admin/couples/' + cp.id + '/send', {}, OWN);
  ok(r.status === 200 && r.d.mailed && !JSON.stringify(r.d).includes('#') && last().to === 'third@example.com' && tok(last(), 'recover'), 'admin "send link" e-mails a recovery link to an opened plan — the admin never sees it', r.d);

  // an unopened link that expired is replaced when sent again
  const c2 = (await call('POST', '/admin/couples', { name: 'Late', email: 'late@example.com' }, OWN)).d.couple;
  const t1 = tok(last(), 'claim'); patchRaw('claim:' + t1, o => { o.createdAt -= 40 * 86400000; });
  r = await call('POST', '/admin/couples/' + c2.id + '/send', {}, OWN);
  const t2 = tok(last(), 'claim');
  ok(r.d.mailed && t2 && t2 !== t1 && !m.has('claim:' + t1) && (await call('POST', '/claim', { token: t2, nonce: 'q' })).status === 200, 'an expired claim link is replaced by a fresh one when sent again');
  const c3 = (await call('POST', '/admin/couples', { name: 'Unopened', email: 'unopened@example.com' }, OWN)).d.couple;
  const t3 = tok(last(), 'claim');
  await call('POST', '/recover', { email: 'unopened@example.com' });
  ok(tok(last(), 'claim') === t3, 'recovery for a plan not opened yet re-sends its claim link');

  // admin reset with mail: new link to the couple only
  r = await call('POST', '/admin/couples/' + cp.id + '/reset', {}, OWN);
  ok(r.status === 200 && r.d.mailed && !r.d.claimToken && last().to === 'third@example.com', 'a reset mails the new link to the couple, not to the admin', r.d);
  ok((await call('GET', '/plans/' + cPlan, undefined, CK)).status === 403 && (await call('POST', '/claim', { token: tok(last(), 'claim'), nonce: 'r' })).status === 200, 'the old keys stop; the mailed link opens the plan');

  // venues: the venue sets its own key from the mailed link
  r = await call('POST', '/admin/venues', { name: 'Κτήμα Email', email: 'venue@example.com', lang: 'el' }, OWN);
  const VE = r.d;
  ok(r.status === 200 && VE.mailed && !VE.key && VE.venue.email === 'venue@example.com', 'with mail: a new venue gets a setup link by mail, the admin gets no key', r.d);
  ok(last().to === 'venue@example.com' && last().text.includes('https://takeaseat.gr/venue.html#recover='), 'the setup mail links to the console');
  ok((await call('GET', '/admin/venues/' + VE.id, undefined, OWN)).d.key === null, 'the admin cannot read the venue key');
  const setT = tok(last(), 'recover');
  ok((await call('POST', '/recover/venue', { token: setT, nonce: 'vv', secret: 'short' })).status === 400 && raw('tok:' + setT).usedAt === undefined, 'a too-short chosen key is refused without using up the link');
  r = await call('POST', '/recover/venue', { token: setT, nonce: 'vv' });
  const VK = r.d.key;
  ok(r.status === 200 && VK && VK.startsWith(VE.id + '.') && (await call('GET', '/venues/' + VE.id, undefined, { 'X-Venue-Key': VK })).status === 200, 'the venue sets its key and signs in', r.d);
  ok((await call('POST', '/recover/venue', { token: setT, nonce: 'vv' })).d.key === VK, 'the same device gets the same key if the answer was lost');
  ok((await call('POST', '/recover/venue', { token: setT, nonce: 'other' })).status === 410, 'anyone else: the setup link is used');
  r = await call('GET', '/venues/' + VE.id, undefined, { 'X-Venue-Key': VK });
  ok(r.d.venue.email === 'venue@example.com' && r.d.venue.mail === true && r.d.venue.keyRotated === true, 'the console shows its recovery email and that its key is private', r.d.venue);
  // forgot the key
  await call('POST', '/recover', { email: 'venue@example.com' });
  const vRec = tok(last(), 'recover');
  ok(last().text.includes('venue.html#recover=') && (await call('GET', '/venues/' + VE.id, undefined, { 'X-Venue-Key': VK })).status === 200, 'a recovery request never locks out the current key');
  const VK2 = (await call('POST', '/recover/venue', { token: vRec, nonce: 'w' })).d.key;
  ok(VK2 && VK2 !== VK && (await call('GET', '/venues/' + VE.id, undefined, { 'X-Venue-Key': VK })).status === 403, 'a recovered venue key replaces the old one');
  // admin "reset key" with mail: a link to the venue, nothing to the admin
  r = await call('POST', '/admin/venues/' + VE.id + '/reset-key', {}, OWN);
  ok(r.d.mailed && !r.d.key && (await call('GET', '/venues/' + VE.id, undefined, { 'X-Venue-Key': VK2 })).status === 200, 'admin reset-key mails a link; the current key keeps working until it is used', r.d);
  // the venue changes its email
  r = await call('POST', '/venues/' + VE.id + '/email', { email: 'office@example.com' }, { 'X-Venue-Key': VK2 });
  ok(r.status === 200 && last().to === 'office@example.com' && last().text.includes('venue.html#verify='), 'the venue changes its email with a confirmation link');
  before = sent.length;
  ok((await call('POST', '/verify', { token: tok(last(), 'verify') })).status === 200 && raw('venue:' + VE.id).email === 'office@example.com' && sent[before].to === 'venue@example.com', 'confirmed; the old address is told');
  ok((await call('POST', '/venues/' + VE.id + '/email', { email: 'x@example.com' }, { 'X-Venue-Key': 'nope' })).status === 403, 'only the venue can change its email');

  // erasure clears the index
  await call('DELETE', '/admin/couples/' + c3.id, undefined, OWN);
  await call('DELETE', '/admin/venues/' + VE.id, undefined, OWN);
  ok(!m.has('email:unopened@example.com') && !m.has('email:office@example.com'), 'erasure removes the addresses from the recovery index');
  ok(sent.every(x => x.text.startsWith('http') === false && /https:\/\/takeaseat\.gr\//.test(x.text) || /TakeaSeat/.test(x.text)), 'every mail is plain text from the public site');

  // ---- review fixes ----
  { // only the newest confirmation link counts (a typo'd address cannot confirm later)
    const k = (await call('POST', '/admin/couples', { name: 'Typo', email: 'typo-owner@example.com' }, OWN)).d.couple;
    const e = (await call('POST', '/claim', { token: tok(last(), 'claim'), nonce: 't' })).d, H = { 'X-Edit-Key': e.editKey };
    await call('POST', '/plans/' + e.id + '/email', { email: 'typo@exampel.com' }, H); const T1 = tok(last(), 'verify');
    await call('POST', '/plans/' + e.id + '/email', { email: 'right@example.com' }, H); const T2 = tok(last(), 'verify');
    ok((await call('POST', '/verify', { token: T1, nonce: 'a' })).status === 410 && raw('couple:' + k.id).email === 'typo-owner@example.com', 'an older confirmation link is dead once a newer one was sent');
    ok((await call('POST', '/verify', { token: T2, nonce: 'b' })).status === 200 && raw('couple:' + k.id).email === 'right@example.com', 'the newest one confirms');
    // a recovery link sent to the old address dies with the change
    m.delete('rlmail:recover:right@example.com');
    await call('POST', '/recover', { email: 'right@example.com' }); const R1 = tok(last(), 'recover');
    await call('PATCH', '/admin/couples/' + k.id, { email: 'fourth@example.com' }, OWN);
    ok((await call('POST', '/recover/couple', { token: R1, nonce: 'x' })).status === 410, 'a recovery link sent to the old address stops when the address changes');
    // an extra plan's key never reaches the licence's email
    const extra = (await call('POST', '/plans', { name: 'extra', plan: layout(), parentId: e.id }, H)).d;
    const XH = { 'X-Edit-Key': extra.editKey };
    ok(!('email' in (await call('GET', '/plans/' + extra.id, undefined, XH)).d) && (await call('POST', '/plans/' + extra.id + '/email', { email: 'x@example.com' }, XH)).status === 403, 'an extra plan\'s key neither sees nor changes the recovery email');
  }
  { // an admin address change stops an unopened link and sends a fresh one to the new address
    const k = (await call('POST', '/admin/couples', { name: 'Moved', email: 'moved-old@example.com' }, OWN)).d.couple;
    const oldT = tok(last(), 'claim');
    const pr = await call('PATCH', '/admin/couples/' + k.id, { email: 'moved-new@example.com' }, OWN);
    const newT = tok(last(), 'claim');
    ok(pr.d.mailed === true && last().to === 'moved-new@example.com' && newT && newT !== oldT && !m.has('claim:' + oldT) && !pr.d.couple.claimToken, 'the old first-opening link stops; a new one goes to the new address', pr.d);
    ok((await call('POST', '/claim', { token: newT, nonce: 'n' })).status === 200 && raw('couple:' + k.id).emailVerified === true, 'opening it proves the new address');
  }
  { // the verified mark only lands on the address the link went to
    const k = (await call('POST', '/admin/couples', { name: 'Mark', email: 'mark-a@example.com' }, OWN)).d.couple;
    const t1 = tok(last(), 'claim');
    patchRaw('couple:' + k.id, o => { o.email = 'mark-b@example.com'; });   // changed without the admin route (old data)
    await call('POST', '/claim', { token: t1, nonce: 'n' });
    ok(raw('couple:' + k.id).emailVerified !== true, 'a link mailed to another address does not verify the current one');
  }
  { // /recover mailing a first-opening link hides it from the admin; the issue date is shown
    const k = (await call('POST', '/admin/couples', { name: 'Hidden' }, OWN)).d.couple;   // no email: the admin sees the link
    await call('PATCH', '/admin/couples/' + k.id, { email: 'hidden@example.com' }, OWN);
    await call('POST', '/recover', { email: 'hidden@example.com' });
    const row = (await call('GET', '/admin/couples', undefined, OWN)).d.couples.find(x => x.id === k.id);
    ok(row && !row.claimToken && row.claimIssuedAt && last().text.includes('#claim='), 'a claim link that went by mail is hidden from the admin list; the list has the issue date', row);
  }
  { // venue: links sent before an address change / key change die; a replay never hands out a later key
    const V = (await call('POST', '/admin/venues', { name: 'Gen', email: 'gen-old@example.com' }, OWN)).d;
    const setup = tok(last(), 'recover');
    const K1 = (await call('POST', '/recover/venue', { token: setup, nonce: 'n1' })).d.key, H1 = { 'X-Venue-Key': K1 };
    const rs = await call('POST', '/admin/venues/' + V.id + '/reset-key', {}, OWN); const oldLink = tok(last(), 'recover');
    ok(rs.d.mailed && last().subject.includes('κωδικός'), 'a key reset mail says what it is');
    await call('POST', '/venues/' + V.id + '/email', { email: 'gen-new@example.com' }, H1);
    await call('POST', '/verify', { token: tok(last(), 'verify') });
    ok((await call('POST', '/recover/venue', { token: oldLink, nonce: 'z' })).status === 410 && (await call('GET', '/venues/' + V.id, undefined, H1)).status === 200, 'a key link sent to the old address stops when the address changes');
    const K3 = (await call('POST', '/venues/' + V.id + '/rotate', {}, H1)).d.key;
    const rep = await call('POST', '/recover/venue', { token: setup, nonce: 'n1' });
    ok(rep.status === 410 && !JSON.stringify(rep.d).includes(K3), 'replaying a used link after a key change never returns the new key');
    ok((await call('GET', '/venues/' + V.id, undefined, { 'X-Venue-Key': K3 })).status === 200, 'the venue\'s own new key works');
    const rk = await call('POST', '/admin/venues/' + V.id + '/reset-key', {}, OWN);
    delete env.MAIL;
    const rk2 = await call('POST', '/admin/venues/' + V.id + '/reset-key', {}, OWN);
    ok(rk.d.mailed && rk2.d.key && (await call('GET', '/admin/venues/' + V.id, undefined, OWN)).d.key === rk2.d.key, 'without mail, an admin reset makes the key admin-known again (not "private")');
    env.MAIL = { enabled: true, from: 'x', send: () => false };
    ok((await call('POST', '/admin/venues/' + V.id + '/reset-key', {}, OWN)).status === 503 && (await call('GET', '/venues/' + V.id, undefined, { 'X-Venue-Key': rk2.d.key })).status === 200, 'a mail that cannot go out is reported (503) and the key is not changed silently');
    env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { sent.push(msg); return true; } };
  }
  { // odd input never 500s and never tells which addresses exist
    ok((await call('POST', '/recover', { email: 'couple@example.com', lang: 'constructor' })).status === 200, 'a hostile language code is ignored');
    const nb = await worker.fetch(new Request('http://t/recover', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'null' }), env);
    ok(nb.status === 400, 'a null body is a bad request, not a crash');
    ok((await call('POST', '/verify', null)).status === 404 && (await call('POST', '/recover/venue', [])).status === 404, 'null / array bodies are refused cleanly');
    ok((await call('GET', '/health')).d.mail === true, 'health says whether mail is on');
  }
  { // housekeeping
    const tk = 'tok:' + 'e'.repeat(32); m.set(tk, JSON.stringify({ kind: 'venue-recover', vid: 'nope', createdAt: 1, ttl: 1 }));
    m.set('rlmail:recover:old@example.com', JSON.stringify([1]));
    const sw = await mod.sweep(env);
    ok(!m.has(tk) && !m.has('rlmail:recover:old@example.com') && sw.tok >= 1, 'the sweep removes expired links and old rate-limit rows', sw);
  }
  delete env.MAIL;
}

// ---------- 9. after the wedding: view only, keepsake, deletion; dates can't be gamed; trash; renewals ----------
{
  const tz = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Athens', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const today = tz(new Date()), day = athensDay;   // calendar days, never n × 24 h (see athensDay)
  const sent = [];
  env.MAIL = { enabled: true, from: 'x', send: m => { sent.push(m); return true; } };
  const V9 = (await call('POST', '/admin/venues', { name: 'Life', license: { type: 'seasonal' } }, OWN)).d, HV = { 'X-Venue-Key': V9.key };
  ok((await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Past', date: day(-3) }, HV)).status === 400, 'a new wedding cannot be dated in the past');
  ok((await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Far', date: day(900) }, HV)).status === 400 && raw('venue:' + V9.id).used === 0, 'nor more than two years ahead — and a refused wedding is not counted');
  let r = await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Γάμος Α', date: day(30) }, HV);
  const WA = r.d;
  ok(r.status === 200 && raw('plan:' + WA.planId).weddingDate === day(30) && raw('plan:' + WA.planId).createdAt, 'a wedding is created with its date');
  let con = (await call('GET', '/venues/' + V9.id, undefined, HV)).d;
  let row = con.weddings.find(w => w.planId === WA.planId);
  ok(row.date === day(30) && row.stats && row.life && row.life.locked === false && row.life.deleteAt > row.life.lockAt && row.dateChangesLeft === 3, 'the console shows date, progress and lifecycle', row);
  // date changes are limited (a paid wedding is not reused for the next couple)
  for (let i = 1; i <= 3; i++) ok((await call('PATCH', '/venues/' + V9.id + '/weddings/' + WA.planId, { date: day(30 + i) }, HV)).status === 200, 'date change ' + i + ' of 3');
  r = await call('PATCH', '/venues/' + V9.id + '/weddings/' + WA.planId, { date: day(60) }, HV);
  ok(r.status === 403 && r.d.error === 'no_more_changes', 'a fourth change is refused');
  ok((await call('PATCH', '/venues/' + V9.id + '/weddings/' + WA.planId, { date: null }, HV)).status === 400, 'a date cannot be removed');
  ok(raw('plan:' + WA.planId).audit.filter(e => e.what === 'date').length === 3 && raw('venue:' + V9.id).weddings[0].date === day(33), 'changes are logged and mirrored in the console list');
  // the couple of a venue wedding does not set the date; a couple who bought directly does
  ok((await call('POST', '/plans/' + WA.planId + '/date', { date: day(40) }, { 'X-Edit-Key': WA.editKey })).status === 403, 'a venue couple cannot move the date');
  const K9 = (await call('POST', '/admin/couples', { name: 'Direct', email: 'd9@example.com', weddingDate: day(20) }, OWN)).d.couple;
  const C9 = (await call('POST', '/claim', { token: raw('couple:' + K9.id).claimToken, nonce: 'n' })).d, HC = { 'X-Edit-Key': C9.editKey };
  r = await call('GET', '/plans/' + C9.id, undefined, HC);
  ok(r.d.life && r.d.life.weddingDate === day(20) && r.d.life.dateEditable === true && r.d.life.locked === false, 'the couple sees its date and may change it', r.d.life);
  ok((await call('POST', '/plans/' + C9.id + '/date', { date: day(21) }, HC)).d.life.weddingDate === day(21), 'the couple moves its date');
  ok((await call('POST', '/plans/' + C9.id + '/date', { date: day(22) }, { 'X-View-Key': C9.readKey })).status === 403, 'a viewer cannot');
  ok((await call('GET', '/plans/' + C9.id, undefined, { 'X-View-Key': C9.readKey })).d.life.dateEditable === false, 'a viewer sees the date, not editable');
  // after the wedding: view only for everyone
  patchRaw('plan:' + C9.id, o => { o.weddingDate = day(-2); o.plan = layout({ guests: { g1: { name: 'Α' }, g2: { name: 'Β' } } }); o.plan.tables[0].seats[0] = 'g1'; });
  r = await call('GET', '/plans/' + C9.id, undefined, HC);
  ok(r.status === 200 && r.d.life.locked && !r.d.life.dateEditable, 'the day after the wedding the plan reads as locked', r.d.life);
  r = await call('PUT', '/plans/' + C9.id, { plan: layout(), baseUpdated: raw('plan:' + C9.id).updated }, HC);
  ok(r.status === 403 && r.d.error === 'locked' && r.d.life, 'and refuses every save');
  ok((await call('POST', '/plans/' + C9.id + '/date', { date: day(5) }, HC)).status === 403, 'the date cannot be moved to reopen it');
  // PDF
  ok((await call('GET', '/plans/' + C9.id + '/pdf?mode=keepsake', undefined, HC)).d.error === 'pdf_off', 'without the renderer: pdf_off');
  const renders = [];
  env.PDF = { render: async (plan, meta) => { renders.push(meta); return new TextEncoder().encode('%PDF-1.4 fake'); } };
  let pr = await worker.fetch(new Request('http://t/plans/' + C9.id + '/pdf?mode=keepsake&lang=en', { headers: { ...NEW, 'X-View-Key': C9.readKey } }), env);
  ok(pr.status === 200 && pr.headers.get('Content-Type') === 'application/pdf' && /keepsake\.pdf/.test(decodeURIComponent(pr.headers.get('Content-Disposition'))) && renders[0].mode === 'keepsake' && renders[0].weddingDate === day(-2), 'the keepsake PDF downloads, also for viewers and after the wedding');
  ok((await worker.fetch(new Request('http://t/plans/' + C9.id + '/pdf', { headers: NEW }), env)).status === 401, 'not without a key');
  // housekeeping: lock, keepsake mail once, deletion after the retention days
  let sw = await mod.sweep(env);
  const ks = sent.filter(m => m.to === 'd9@example.com' && m.attachments);
  ok(sw.locked >= 1 && sw.keepsakes === 1 && ks.length === 1 && ks[0].attachments[0].filename.endsWith('.pdf') && /Συγχαρητήρια/.test(ks[0].text) && raw('plan:' + C9.id).keepsakeSentAt, 'the sweep locks it and mails the keepsake with the PDF attached', sw);
  ok(/πώς σας φάνηκε το TakeaSeat, από το 1 έως το 5;/.test(ks[0].text) && /τη γνώμη σας στη σελίδα μας;/.test(ks[0].text) && ks[0].replyTo === 'info@takeaseat.gr'
    && ks[0].text.indexOf('πώς σας φάνηκε') < ks[0].text.indexOf('κάθε ευτυχία') && !/\{ask\}|\n\n\n/.test(ks[0].text),
    'day-after: the keepsake asks the two questions before the wish, and a reply goes to info@', ks[0].text);
  sw = await mod.sweep(env);
  ok(sw.keepsakes === 0 && sent.filter(m => m.attachments).length === 1, 'the keepsake goes once');
  patchRaw('plan:' + C9.id, o => { o.weddingDate = day(-9); });
  sw = await mod.sweep(env);
  ok(m.has('plan:' + C9.id) && raw('couple:' + K9.id).email === 'd9@example.com', "a couple's own plan is still there 9 days after the event (a venue's would be gone)", sw);
  patchRaw('plan:' + C9.id, o => { o.weddingDate = day(-365); });
  await mod.sweep(env);
  ok(m.has('plan:' + C9.id) && (await call('GET', '/plans/' + C9.id, undefined, HC)).d.life.locked, '… and 365 days after, still there and still view-only');
  patchRaw('plan:' + C9.id, o => { o.weddingDate = day(-367); });
  sw = await mod.sweep(env);
  { const k9 = raw('couple:' + K9.id), p9 = (k9.past || [])[0] || {};
    ok(!m.has('plan:' + C9.id) && k9.purgedAt && !m.has('email:d9@example.com') && !k9.claimToken, "a year after the event the couple's plan is deleted, and the address can recover nothing any more", sw);
    ok(k9.email === 'd9@example.com' && k9.past.length === 1 && p9.date === day(-367) && p9.kind === 'wedding' && !('name' in p9) && !('label' in p9),
      "… but the memory card keeps the address, and the kind and date of the event (phase 2)", k9); }
  // the admin's exceptions: keep forever / stay editable (the owner's own wedding), per venue, global
  const WB = (await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Δικός μας', date: day(10) }, HV)).d;
  patchRaw('plan:' + WB.planId, o => { o.weddingDate = day(-30); });
  r = await call('PUT', '/admin/plans/' + WB.planId + '/retention', { keep: true, lockAfter: false }, OWN);
  ok(r.status === 200 && r.d.life.keep && !r.d.life.locked && r.d.life.deleteAt === null, 'a plan exception: kept and editable', r.d);
  await mod.sweep(env);
  ok(m.has('plan:' + WB.planId) && (await call('PUT', '/plans/' + WB.planId, { plan: layout() }, { 'X-Edit-Key': WB.venueKey })).status === 200, 'the excepted plan survives the sweep and still saves');
  ok((await call('GET', '/admin/settings', undefined, OWN)).d.planExceptions.some(x => x.planId === WB.planId && x.keep), 'the admin sees the exception list');
  await call('PATCH', '/admin/venues/' + V9.id, { retention: { keepDays: 30 } }, OWN);
  const WC = (await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Γ', date: day(1) }, HV)).d;
  patchRaw('plan:' + WC.planId, o => { o.weddingDate = day(-10); });
  await mod.sweep(env);
  ok(m.has('plan:' + WC.planId), 'a venue with 30 days keeps its weddings longer');
  await call('PUT', '/admin/settings', { retention: { keepDays: 3 } }, OWN);
  ok((await call('GET', '/admin/settings', undefined, OWN)).d.retention.keepDays === 3, 'the global default is editable');
  await call('PATCH', '/admin/venues/' + V9.id, { retention: null }, OWN);
  await mod.sweep(env);
  ok(!m.has('plan:' + WC.planId) && !raw('venue:' + V9.id).weddings.some(w => w.planId === WC.planId), 'back on the (shorter) global default it is deleted and leaves the list');
  await call('PUT', '/admin/settings', { retention: { keepDays: 365 } }, OWN);
  // trash: the venue deletes, only the admin restores (14 days)
  const WD = (await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Σβήστηκε', date: day(50) }, HV)).d;
  r = await call('DELETE', '/venues/' + V9.id + '/weddings/' + WD.planId, undefined, HV);
  ok(r.status === 200 && r.d.purgeAt && (await call('GET', '/plans/' + WD.planId, undefined, { 'X-Edit-Key': WD.editKey })).status === 410, 'a deleted wedding is gone for everyone');
  con = (await call('GET', '/venues/' + V9.id, undefined, HV)).d;
  ok(!con.weddings.some(w => w.planId === WD.planId) && con.trash.some(t => t.label === 'Σβήστηκε' && !t.planId), 'the console lists it as deleted (no way to restore it there)');
  const tr = (await call('GET', '/admin/venues/' + V9.id + '/trash', undefined, OWN)).d.trash;
  ok(tr.length === 1 && tr[0].planId === WD.planId, 'the admin sees it');
  ok((await call('POST', '/admin/venues/' + V9.id + '/trash/' + WD.planId + '/restore', {}, OWN)).status === 200, 'the admin restores it');
  ok((await call('GET', '/plans/' + WD.planId, undefined, { 'X-Edit-Key': WD.editKey })).status === 200 && (await call('GET', '/plans/' + WD.planId, undefined, { 'X-Edit-Key': WD.venueKey })).status === 403
    && (await call('GET', '/venues/' + V9.id, undefined, HV)).d.weddings.some(w => w.planId === WD.planId), 'restored: back in the console, couple link works, the old venue link is renewed');
  await call('DELETE', '/venues/' + V9.id + '/weddings/' + WD.planId, undefined, HV);
  patchRaw('plan:' + WD.planId, o => { o.purgeAt = Date.now() - 1; });
  sw = await mod.sweep(env);
  ok(!m.has('plan:' + WD.planId) && !(raw('venue:' + V9.id).trash || []).length && sw.trash === 1, 'after 14 days the trash is emptied');
  // licences: renew automatically unless the venue stops it; the admin marks the invoice
  const VR = (await call('POST', '/admin/venues', { name: 'Renew', license: { type: 'seasonal', seasonStart: '2025-04-01', seasonEnd: '2025-10-31' } }, OWN)).d;
  sw = await mod.sweep(env);
  let lic = raw('venue:' + VR.id).license;
  ok(sw.renewed === 0 && lic.seasonEnd === '2025-10-31' && lic.renewSkipped === '2025-10-31' && !lic.invoiceDue, 'a season that ended without a reminder is NOT renewed — it is flagged for the admin', lic);
  const VX = (await call('POST', '/admin/venues', { name: 'Off', license: { type: 'seasonal', seasonStart: '2025-04-01', seasonEnd: '2025-10-31' } }, OWN)).d;
  patchRaw('venue:' + VX.id, o => { o.active = false; o.renewReminders = { '2025-10-31:7': 1 }; });
  await mod.sweep(env);
  ok(raw('venue:' + VX.id).license.seasonEnd === '2025-10-31' && !raw('venue:' + VX.id).license.invoiceDue, 'an inactive venue never renews');
  patchRaw('venue:' + VR.id, o => { o.renewReminders = { '2025-10-31:7': Date.now() }; });   // the 7-day reminder went out
  sw = await mod.sweep(env);
  lic = raw('venue:' + VR.id).license;
  ok(sw.renewed === 1 && lic.seasonStart === '2026-04-01' && lic.seasonEnd === '2026-10-31' && lic.invoiceDue === true && lic.renewedAt && !lic.renewSkipped, 'after a reminder, a season renews automatically to the same dates next year', lic);
  ok((await mod.sweep(env)).renewed === 0, 'one renewal, no catching up year after year');
  const VL = (await call('POST', '/admin/venues', { name: 'Legacy', license: { type: 'seasonal' } }, OWN)).d;
  patchRaw('venue:' + VL.id, o => { o.license.seasonEnd = '2026-10-31T00:00:00.000Z'; o.license.seasonStart = 'April 1, 2026'; });
  await mod.sweep(env);
  ok(raw('venue:' + VL.id).license.seasonEnd === '2026-10-31' && raw('venue:' + VL.id).license.seasonStart === '2026-04-01', 'older licence date formats are normalised');
  ok((await call('GET', '/venues/' + VR.id, undefined, { 'X-Venue-Key': VR.key })).d.venue.license.invoiceDue === undefined, 'the venue never sees the invoice flag');
  await call('PATCH', '/admin/venues/' + VR.id, { license: { ...lic, invoiceDue: true, seasonEnd: '2026-10-30' } }, OWN);
  ok(raw('venue:' + VR.id).license.invoiceDue === true && raw('venue:' + VR.id).license.renewedAt === lic.renewedAt, 'editing the licence keeps the renewal bookkeeping');
  ok((await call('POST', '/admin/venues/' + VR.id + '/invoiced', {}, OWN)).d.venue.license.invoiceDue === false, 'the admin marks the renewal invoiced');
  ok((await call('POST', '/venues/' + VR.id + '/renewal', { autoRenew: false }, { 'X-Venue-Key': VR.key })).d.license.autoRenew === false, 'the venue turns renewal off');
  patchRaw('venue:' + VR.id, o => { o.license.seasonEnd = '2025-10-31'; o.license.seasonStart = '2025-04-01'; });
  ok((await mod.sweep(env)).renewed === 0, 'and then nothing renews');
  // review fixes: extra plans follow the main plan; dates frozen after the wedding; restore guard; purge hygiene
  {
    const K = (await call('POST', '/admin/couples', { name: 'Extra', email: 'x9@example.com', weddingDate: day(20) }, OWN)).d.couple;
    ok((await call('POST', '/admin/couples', { name: 'Past', weddingDate: day(-3) }, OWN)).d.error === 'past_date', 'a new couple cannot start with a past date');
    const M = (await call('POST', '/claim', { token: raw('couple:' + K.id).claimToken, nonce: 'n' })).d, HM = { 'X-Edit-Key': M.editKey };
    const X = (await call('POST', '/plans', { name: 'extra', plan: layout(), parentId: M.id }, HM)).d, HX = { 'X-Edit-Key': X.editKey };
    r = await call('GET', '/plans/' + X.id, undefined, HX);
    ok(r.d.life.weddingDate === day(20) && r.d.life.dateEditable === false && r.d.life.child, 'an extra plan follows the main date and cannot set its own', r.d.life);
    ok((await call('POST', '/plans/' + X.id + '/date', { date: day(300) }, HX)).status === 403, 'its date route is refused');
    patchRaw('plan:' + M.id, o => { o.weddingDate = day(-2); o.plan = layout(); });
    ok((await call('PUT', '/plans/' + X.id, { plan: layout(), baseUpdated: raw('plan:' + X.id).updated }, HX)).status === 403, 'after the wedding the extra plan is locked too');
    ok((await call('POST', '/plans', { name: 'more', plan: layout(), parentId: X.id }, HX)).d.error === 'wedding_over', 'and no new plans can be made from it');
    patchRaw('plan:' + M.id, o => { o.weddingDate = day(-367); });
    await mod.sweep(env);
    const cp9 = raw('couple:' + K.id);
    ok(!m.has('plan:' + M.id) && !m.has('plan:' + X.id) && cp9.purgedAt && !m.has('email:x9@example.com') && !cp9.plans.length && !cp9.claimToken,
      'the main plan takes its extra plans with it, and the address leaves the recovery index', cp9);
    ok(cp9.email === 'x9@example.com' && cp9.past.length === 2 && cp9.past.filter(p => p.extra).length === 1, '… the memory card remembers both plans, the extra one marked as such', cp9.past);
    // stays-editable policy still freezes the date
    const WE = (await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Edit', date: day(15) }, HV)).d;
    await call('PUT', '/admin/plans/' + WE.planId + '/retention', { lockAfter: false }, OWN);
    patchRaw('plan:' + WE.planId, o => { o.weddingDate = day(-3); });
    ok((await call('PATCH', '/venues/' + V9.id + '/weddings/' + WE.planId, { date: day(200) }, HV)).d.error === 'locked', 'after the wedding the date is frozen even when the plan stays editable');
    // a finished wedding cannot be restored into an immediate deletion
    const WR = (await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Old', date: day(15) }, HV)).d;
    await call('DELETE', '/venues/' + V9.id + '/weddings/' + WR.planId, undefined, HV);
    patchRaw('plan:' + WR.planId, o => { o.weddingDate = day(-370); });
    r = await call('POST', '/admin/venues/' + V9.id + '/trash/' + WR.planId + '/restore', {}, OWN);
    ok(r.status === 409 && r.d.error === 'past_retention' && r.d.deleteAt, 'restoring a wedding past its deletion date is refused with the reason', r.d);
    await call('PUT', '/admin/plans/' + WR.planId + '/retention', { keep: true }, OWN);
    ok((await call('POST', '/admin/venues/' + V9.id + '/trash/' + WR.planId + '/restore', {}, OWN)).status === 200, 'with a keep exception it can be restored');
    // venue can't rename or change perms of a locked wedding
    const WLk = (await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Lk', date: day(15) }, HV)).d;
    patchRaw('plan:' + WLk.planId, o => { o.weddingDate = day(-2); });
    ok((await call('PATCH', '/venues/' + V9.id + '/weddings/' + WLk.planId, { label: 'New' }, HV)).d.error === 'locked', 'a finished wedding cannot be renamed');
    // old pages keep long tables long
    const WS = (await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Shape', date: day(15) }, HV)).d;
    const withRect = layout(); withRect.tables[1].shape = 'rect';
    await call('PUT', '/plans/' + WS.planId, { plan: withRect, baseUpdated: raw('plan:' + WS.planId).updated }, { 'X-Edit-Key': WS.venueKey });
    const asRound = layout(); asRound.tables[1].shape = 'round';
    await call('PUT', '/plans/' + WS.planId, { plan: asRound, baseUpdated: raw('plan:' + WS.planId).updated }, { 'X-Edit-Key': WS.venueKey });
    ok(raw('plan:' + WS.planId).plan.tables[1].shape === 'rect', 'a page opened before the update cannot turn a long table round');
  }
  // ---- phases: opens 14 days after payment, names until 30 days before, one date change + freeze, new couple link ----
  {
    ok((await call('POST', '/admin/couples', { name: 'NoDate', weddingDate: undefined }, OWN)).d.error === 'missing_date', 'a couple is sold with a wedding date');
    ok((await call('POST', '/venues/' + V9.id + '/weddings', { label: 'NoDate', date: undefined }, HV)).d.error === 'missing_date', 'a venue wedding needs a date');
    {   // «Άμεση έναρξη» for any date (2026-11-23): it opens at once, but only for names until 30 days before
      const fs = await import('node:fs'), rd = f => fs.readFileSync(path.join(root, f), 'utf8');
      const E = (await call('POST', '/admin/couples', { name: 'Early', weddingDate: day(60), startNow: true }, OWN)).d.couple;
      ok(E && E.startNow === true && E.life.phase === 'names' && !E.life.opensAt && E.life.fullAt > Date.now() + 29 * 86400000, '"start now" two months out opens at once, in the names phase', E && E.life);
      const ER = raw('plan:' + raw('couple:' + E.id).planId);
      ok(ER.opensAt === null, 'a "start now" plan has no opening day');
      const E2 = (await call('POST', '/admin/couples', { name: 'Next year', weddingDate: day(300), startNow: true }, OWN)).d.couple;
      ok(E2 && E2.life.phase === 'names', '"start now" works for an event most of a year away');
      const ad = rd('admin.html'), tm = rd('terms.html'), reply = ad.slice(ad.indexOf('{ id:"pay"'), ad.indexOf('{ id:"remind"'));
      ok(!/START_NOW|start_now_too_early|3 εβδομάδες/.test(ad + rd('wedding-sync-worker.js')) && /id="cstart">/.test(ad), 'admin and server set no date limit on «Άμεση έναρξη», and its tick is never disabled');
      ok(/Ζητώ να ανοίξει το σχέδιο αμέσως και γνωρίζω ότι, αν υπαναχωρήσω μέσα στις 14 μέρες/.test(reply), 'the payment reply gives the buyer the sentence that asks for an immediate start');
      ok(/<b>Άμεση έναρξη:<\/b>[^<]*όσο κι αν απέχει η εκδήλωσή σας/.test(tm) && /<b>Immediate start:<\/b>[^<]*however far away your event is/.test(tm)
        && /άρθρο 3ι παρ\. 3 ν\. 2251\/1994/.test(tm) && /Article 3i\(3\) of Greek Law 2251\/1994/.test(tm), 'terms §8: immediate start for any date, in both languages, with the days-of-access rule');
      for (const f of ['terms.html', 'index.html', 'plano-trapezion-gamou.html', 'plano-trapezion-vaptisis.html', 'plano-trapezion-giortis.html'])
        ok(!/λιγότερ[οε]ς? από 21 ημέρες|less than 21 days/.test(rd(f)), f + ': no 21-day limit on starting at once');
    }
    const P = (await call('POST', '/admin/couples', { name: 'Phases', weddingDate: day(60), startNow: false }, OWN)).d.couple;
    ok(P.life.phase === 'waiting' && P.life.opensAt > Date.now() + 13 * 86400000 && P.startNow === false, 'the admin sees the planner opening 14 days after payment', P.life);
    const PC = (await call('POST', '/claim', { token: raw('couple:' + P.id).claimToken, nonce: 'n' })).d, HP = { 'X-Edit-Key': PC.editKey };
    r = await call('GET', '/plans/' + PC.id, undefined, HP);
    ok(r.d.life.phase === 'waiting' && r.d.perms.tables === false && r.d.perms.seats === false, 'while waiting the couple sees the plan but can change nothing', r.d.perms);
    r = await call('PUT', '/plans/' + PC.id, { plan: layout(), baseUpdated: raw('plan:' + PC.id).updated }, HP);
    ok(r.status === 403 && r.d.error === 'not_open' && r.d.life.opensAt, 'saving before the opening is refused with the date');
    ok((await call('POST', '/plans/' + PC.id + '/date', { date: day(70) }, HP)).d.error === 'not_open', 'the date cannot change before the opening either');
    patchRaw('plan:' + PC.id, o => { o.opensAt = Date.now() - 1000; o.plan = layout(); });
    r = await call('GET', '/plans/' + PC.id, undefined, HP);
    ok(r.d.life.phase === 'names' && r.d.perms.tables === false && r.d.perms.layout === false && r.d.perms.floor === false && r.d.perms.seats === true && r.d.life.fullAt, 'names phase: guests and seating yes, the room no', r.d.perms);
    const more = layout(); more.tables.push({ id: 9, shape: 'round', x: 900, y: 900, label: '9', capacity: 8, seats: Array(8).fill(null) }); more.tables[0].x = 777;
    more.guests = { gA: { name: 'Α' } }; more.tables[1].seats[0] = 'gA'; more.tables[1].capacity = 10; more.tables[1].seats = [...more.tables[1].seats, null, null];
    r = await call('PUT', '/plans/' + PC.id, { plan: more, baseUpdated: raw('plan:' + PC.id).updated }, HP);
    const saved = raw('plan:' + PC.id).plan;
    ok(r.d.enforced && saved.tables.length === 2 && saved.tables[0].x === 100 && saved.tables[1].seats[0] === 'gA' && saved.tables[1].capacity === 10, 'a new table or a moved table is undone; names and chair counts stay', saved.tables.map(t => [t.id, t.x, t.capacity]));
    // one date change, then view-only until 14 days before the new date
    r = await call('GET', '/plans/' + PC.id, undefined, HP);
    ok(r.d.life.dateChangesLeft === 1 && r.d.life.dateEditable, 'a couple has one date change');
    r = await call('POST', '/plans/' + PC.id + '/date', { date: day(90) }, HP);
    ok(r.status === 200 && r.d.life.phase === 'frozen' && r.d.life.frozenUntil > Date.now() + 70 * 86400000 && r.d.life.dateChangesLeft === 0, 'after the change the plan freezes until 14 days before the new date', r.d.life);
    ok((await call('PUT', '/plans/' + PC.id, { plan: saved, baseUpdated: raw('plan:' + PC.id).updated }, HP)).d.error === 'not_open', 'frozen: no saves');
    await call('PATCH', '/admin/couples/' + P.id, { unfreeze: true }, OWN);
    r = await call('GET', '/plans/' + PC.id, undefined, HP);
    ok(r.d.life.phase === 'names' && r.d.life.dateEditable === false, 'the admin can unfreeze; no second change for the couple');
    await call('PATCH', '/admin/couples/' + P.id, { weddingDate: day(20) }, OWN);
    r = await call('GET', '/plans/' + PC.id, undefined, HP);
    ok(r.d.life.phase === 'full' && r.d.perms.tables === true && !r.d.life.frozenUntil, 'an admin date change never freezes; 30 days before, the full editor', r.d.life.phase);
    // venue couples: no waiting, names until 30 days before; the venue itself is never limited
    const VW = (await call('POST', '/venues/' + V9.id + '/weddings', { label: 'Phased', date: day(60) }, HV)).d;
    r = await call('GET', '/plans/' + VW.planId, undefined, { 'X-Edit-Key': VW.editKey });
    ok(r.d.life.phase === 'names' && r.d.perms.tables === false, 'a venue couple starts in the names phase at once');
    ok((await call('PUT', '/plans/' + VW.planId, { plan: layout(), baseUpdated: raw('plan:' + VW.planId).updated }, { 'X-Edit-Key': VW.venueKey })).status === 200
      && (await call('GET', '/venues/' + V9.id, undefined, HV)).d.weddings.find(w => w.planId === VW.planId).life.fullAt, 'the venue edits freely and sees when the couple gets the room');
    // a new couple link (leaked link)
    r = await call('POST', '/venues/' + V9.id + '/weddings/' + VW.planId + '/couple-link', {}, HV);
    ok(r.status === 200 && r.d.editKey && r.d.editKey !== VW.editKey && (await call('GET', '/plans/' + VW.planId, undefined, { 'X-Edit-Key': VW.editKey })).status === 403
      && (await call('GET', '/plans/' + VW.planId, undefined, { 'X-Edit-Key': r.d.editKey })).status === 200 && raw('plan:' + VW.planId).audit.some(e => e.what === 'rotate' && e.who === 'venue'), 'the venue issues a new couple link; the old one stops; it is logged');
    ok((await call('POST', '/venues/' + V9.id + '/weddings/' + VW.planId + '/couple-link', {}, { 'X-Venue-Key': 'nope' })).status === 403, 'only the venue can');
    // review fixes: no extra plans before the room opens; the first upload keeps the starting room; admin changes unfreeze
    const Q = (await call('POST', '/admin/couples', { name: 'Loophole', weddingDate: day(60), startNow: false }, OWN)).d.couple;
    const QC = (await call('POST', '/claim', { token: raw('couple:' + Q.id).claimToken, nonce: 'n' })).d, HQ = { 'X-Edit-Key': QC.editKey };
    const big = n => { const p = layout(); p.tables = Array.from({ length: n }, (_, i) => ({ id: i + 1, shape: 'round', x: 100 + i * 10, y: 100, label: String(i + 1), capacity: 8, seats: Array(8).fill(null) })); return p; };
    ok((await call('POST', '/plans', { name: 'extra', plan: big(30), parentId: QC.id }, HQ)).d.error === 'not_open', 'no extra plan while waiting');
    patchRaw('plan:' + QC.id, o => { o.opensAt = Date.now() - 1000; });
    ok((await call('POST', '/plans', { name: 'extra', plan: big(30), parentId: QC.id }, HQ)).d.error === 'not_open', 'nor in the names phase');
    const firstUp = big(40); firstUp.tables.push({ id: 99, shape: 'head', x: 900, y: 1200, label: 'H', capacity: 4, seats: Array(4).fill(null) });
    r = await call('PUT', '/plans/' + QC.id, { plan: firstUp, baseUpdated: raw('plan:' + QC.id).updated }, HQ);
    ok(r.d.enforced && raw('plan:' + QC.id).plan.tables.length === 9 && raw('plan:' + QC.id).plan.tables.some(t => t.shape === 'head'), 'a first upload in the names phase keeps only the starting 8 tables + head table', raw('plan:' + QC.id).plan.tables.length);
    {   // counted as the planner counts: a second honour table is one of the 8, never silently dropped from a plan the planner allowed
      const Q2 = (await call('POST', '/admin/couples', { name: 'Two heads', weddingDate: day(60), startNow: false }, OWN)).d.couple;
      const Q2C = (await call('POST', '/claim', { token: raw('couple:' + Q2.id).claimToken, nonce: 'n2' })).d, HQ2 = { 'X-Edit-Key': Q2C.editKey };
      patchRaw('plan:' + Q2C.id, o => { o.opensAt = Date.now() - 1000; });
      const head = id => ({ id, shape: 'head', x: 900, y: 1200, label: 'H' + id, capacity: 4, seats: Array(4).fill(null) });
      const two = big(7); two.tables.push(head(91), head(92));
      r = await call('PUT', '/plans/' + Q2C.id, { plan: two, baseUpdated: raw('plan:' + Q2C.id).updated }, HQ2);
      const kept2 = raw('plan:' + Q2C.id).plan.tables;
      ok(r.status === 200 && !r.d.enforced && kept2.length === 9 && kept2.filter(t => t.shape === 'head').length === 2, 'a first upload with two honour tables and 7 others arrives whole, no notice', [r.d.enforced, kept2.length]);
    }
    const dec = JSON.parse(JSON.stringify(raw('plan:' + QC.id).plan)); dec.features = [{ id: 'f9', kind: 'prop', x: 400, y: 400, w: 80, h: 80, label: 'Photo booth' }];
    r = await call('PUT', '/plans/' + QC.id, { plan: dec, baseUpdated: raw('plan:' + QC.id).updated }, HQ);
    ok(!r.d.enforced && raw('plan:' + QC.id).plan.features.some(f => f.id === 'f9'), 'decor stays open in the names phase (owner decision)');
    await call('POST', '/plans/' + QC.id + '/date', { date: day(80) }, HQ);
    ok(raw('plan:' + QC.id).frozenUntil, 'the couple\'s change froze it');
    await call('PATCH', '/admin/couples/' + Q.id, { weddingDate: day(40) }, OWN);
    ok(!raw('plan:' + QC.id).frozenUntil && (await call('GET', '/plans/' + QC.id, undefined, HQ)).d.life.phase === 'names', 'an admin date change lifts the freeze');
    ok((await call('POST', '/admin/couples', { name: 'Late', weddingDate: day(10), startNow: false }, OWN)).d.error === 'never_opens', 'a plan that would open only after the wedding is not sold without "start now"');
  }
  // renewal reminders: 30 and 7 days before, once each
  const VM = (await call('POST', '/admin/venues', { name: 'Remind', license: { type: 'seasonal', seasonStart: day(-200), seasonEnd: day(20) } }, OWN)).d;
  patchRaw('venue:' + VM.id, o => { o.email = 'remind@example.com'; });
  let before9 = sent.length;
  await mod.sweep(env);
  ok(sent.length === before9 + 1 && sent[before9].to === 'remind@example.com' && /ανανεώνεται αυτόματα/.test(sent[before9].text) && /venue\.html/.test(sent[before9].text), 'the venue is reminded 30 days before the renewal');
  await mod.sweep(env);
  ok(sent.length === before9 + 1, 'once');
  patchRaw('venue:' + VM.id, o => { o.license.seasonEnd = day(5); });
  await mod.sweep(env);
  ok(sent.length === before9 + 2 && /ανανεώνεται/.test(sent[before9 + 1].subject), 'and again 7 days before');
  await call('POST', '/venues/' + VM.id + '/renewal', { autoRenew: false }, { 'X-Venue-Key': VM.key });
  patchRaw('venue:' + VM.id, o => { o.license.seasonEnd = day(25); o.renewReminders = {}; });
  await mod.sweep(env);
  ok(sent.length === before9 + 2, 'no reminder when renewal is off');
  // private admin notes never reach the venue or its couples
  await call('PATCH', '/admin/venues/' + V9.id, { notes: 'paid cash', contact: '210 1234567' }, OWN);
  const vv = (await call('GET', '/venues/' + V9.id, undefined, HV)).d.venue, cpv = (await call('GET', '/plans/' + WB.planId, undefined, { 'X-Edit-Key': WB.editKey })).d;
  ok(!JSON.stringify(vv).includes('paid cash') && !JSON.stringify(cpv).includes('paid cash') && cpv.owner.venueContact === '210 1234567'
    && (await call('GET', '/admin/venues', undefined, OWN)).d.venues.find(x => x.id === V9.id).notes === 'paid cash', 'admin notes stay private; the public contact reaches the couples');
  delete env.PDF; delete env.MAIL;
}
// ---------- 10. the owner forgot the admin key: recovery by mail, the key itself never stored ----------
{
  const sent = [];
  ok((await call('POST', '/admin/recover', { email: 'a@b.gr' })).status === 503, 'without mail there is no admin recovery');
  env.MAIL = { enabled: true, from: 'x', send: x => { sent.push(x); return true; } };
  const last = () => sent[sent.length - 1];
  const tokOf = re => re.exec(last().text)[1];
  const RECOVER = /#recover=([A-Za-z0-9]+)/, CONFIRM = /#verify=([A-Za-z0-9]+)/;
  const setAddress = async (email, lang) => {   // an address counts only once it is confirmed from the address itself
    const put = await call('PUT', '/admin/owner', { email, lang }, OWN);
    if (put.status !== 200) return put;
    return call('POST', '/verify', { token: tokOf(CONFIRM), nonce: 'v' });
  };
  const freshLink = async email => {   // the limits are per address, and the tests burn through them on purpose
    m.delete('rlmail:owner:' + email); m.delete('rlmailday:owner:' + email);
    await call('POST', '/admin/recover', { email });
    return tokOf(RECOVER);
  };
  ok((await call('GET', '/admin/owner', undefined, OWN)).d.email === '', 'no recovery address at first');
  r = await call('PUT', '/admin/owner', { email: 'Owner@Example.com', lang: 'el' }, OWN);
  ok(r.status === 200 && r.d.email === '' && r.d.pending === 'owner@example.com' && last().to === 'owner@example.com' && CONFIRM.test(last().text),
    'a new recovery address is pending, not live, until it is confirmed', r.d);
  let before = sent.length;
  ok((await call('POST', '/admin/recover', { email: 'owner@example.com' })).status === 200 && sent.length === before,
    'an address that was never confirmed cannot ask for an admin key');
  r = await call('POST', '/verify', { token: tokOf(CONFIRM), nonce: 'v' });
  ok(r.status === 200 && (await call('GET', '/admin/owner', undefined, OWN)).d.emailVerified === true, 'the confirmation link makes it the recovery address');
  ok((await call('PUT', '/admin/owner', { email: 'nope' }, OWN)).status === 400, 'a malformed address is refused');
  ok((await call('GET', '/admin/owner', undefined, { 'X-Owner-Key': 'wrong' })).status === 403, 'only the admin sees it');
  before = sent.length;
  ok((await call('POST', '/admin/recover', { email: 'someone@else.com' })).status === 200 && sent.length === before, 'a wrong address gets the same answer and no mail');
  ok((await call('POST', '/admin/recover', { email: 'owner@example.com' })).status === 200 && sent.length === before + 1 && RECOVER.test(last().text), 'the right address gets the link');
  const tokA = tokOf(RECOVER);
  await call('POST', '/admin/recover', { email: 'owner@example.com' });   // a second link, while the first is still in flight
  const tokB = tokOf(RECOVER);
  ok((await call('POST', '/admin/recover/claim', { token: 'x'.repeat(32), nonce: 'n' })).status === 404, 'an unknown link is refused');
  before = sent.length;
  r = await call('POST', '/admin/recover/claim', { token: tokB, nonce: 'dev' }, {});
  const key1 = r.d.key;
  ok(r.status === 200 && key1 && key1.length >= 32 && sent.length === before + 1 && /Νέο κλειδί/.test(last().subject), 'the link issues a new admin key and says so by mail');
  ok(!JSON.stringify(raw('meta:owner')).includes(key1) && raw('meta:owner').keyHash.length === 64, 'only the hash of the key is stored');
  ok((await call('GET', '/admin/venues', undefined, { 'X-Owner-Key': key1 })).status === 200, 'the mailed key opens the admin console');
  ok((await call('GET', '/admin/venues', undefined, OWN)).status === 200, 'the server.env key keeps working');
  ok((await call('POST', '/admin/recover/claim', { token: tokB, nonce: 'dev' })).status === 410
    && (await call('GET', '/admin/venues', undefined, { 'X-Owner-Key': key1 })).status === 200,
    'the same link, same device, never makes a second key');   // the retry path: it must not replace the key he already filed away
  ok((await call('POST', '/admin/recover/claim', { token: tokA, nonce: 'z' })).status === 410
    && (await call('GET', '/admin/venues', undefined, { 'X-Owner-Key': key1 })).status === 200,
    'an older link still in flight cannot replace it either');
  // changing the address retires the links sent to the old one, and tells it
  const tokC = await freshLink('owner@example.com');
  m.delete('rlmail:ownerset:owner2@example.com');
  await setAddress('owner2@example.com');
  ok((await call('POST', '/admin/recover/claim', { token: tokC, nonce: 'd3' })).status === 410, 'a link sent to the old address stops when the address changes');
  ok(sent.filter(x => x.to === 'owner@example.com').some(x => /άλλαξε/.test(x.subject)), 'the old address is told about the change');
  ok((await call('PATCH', '/admin/owner', { lang: 'en' }, OWN)).d.email === 'owner2@example.com', 'a PATCH with only a language keeps the address');
  // the mail limits: 3 an hour and 8 a day for the same address
  m.delete('rlmail:owner:owner2@example.com'); m.delete('rlmailday:owner:owner2@example.com');
  const links = () => sent.filter(x => x.to === 'owner2@example.com' && RECOVER.test(x.text)).length;
  before = links();
  for (let i = 0; i < 5; i++) await call('POST', '/admin/recover', { email: 'owner2@example.com' });
  ok(links() - before === 3, 'at most 3 recovery mails an hour', links() - before);
  for (let round = 0; round < 3; round++) { m.delete('rlmail:owner:owner2@example.com'); for (let i = 0; i < 3; i++) await call('POST', '/admin/recover', { email: 'owner2@example.com' }); }
  ok(links() - before === 8, 'and at most 8 a day, however the hours are spread', links() - before);
  // revoking
  const key2 = (await call('POST', '/admin/recover/claim', { token: await freshLink('owner2@example.com'), nonce: 'd4' })).d.key;
  ok((await call('DELETE', '/admin/owner/key', undefined, OWN)).d.hasRecoveryKey === false
    && (await call('GET', '/admin/venues', undefined, { 'X-Owner-Key': key2 })).status === 403, 'the admin can revoke the mailed key');
  const key3 = (await call('POST', '/admin/recover/claim', { token: await freshLink('owner2@example.com'), nonce: 'd5' })).d.key;
  ok((await call('DELETE', '/admin/owner/key', undefined, { 'X-Owner-Key': key3 })).status === 409, 'the mailed key cannot throw itself away');
  const savedOwner = env.OWNER_KEY; env.OWNER_KEY = '';
  ok((await call('GET', '/admin/venues', undefined, { 'X-Owner-Key': key3 })).status === 200, 'without a server key the mailed key still opens the console');
  ok((await call('DELETE', '/admin/owner/key', undefined, { 'X-Owner-Key': key3 })).status === 409, 'it refuses to revoke the only way in');
  env.OWNER_KEY = savedOwner;
  // the sender going down must not strand a link that is already in his mailbox
  const tokD = await freshLink('owner2@example.com');
  delete env.MAIL;
  ok((await call('POST', '/admin/recover', { email: 'owner2@example.com' })).status === 503, 'with the sender off no new link is issued');
  r = await call('POST', '/admin/recover/claim', { token: tokD, nonce: 'd6' });
  ok(r.status === 200 && r.d.key && (await call('GET', '/admin/venues', undefined, { 'X-Owner-Key': r.d.key })).status === 200, 'but a link already sent still opens the console');
  ok((await call('PUT', '/admin/owner', { email: '' }, OWN)).d.email === '', 'the address can be removed without a confirmation');
  ok((await call('PUT', '/admin/owner', { email: 'x@y.gr' }, OWN)).status === 503, 'and a new one cannot be set while the sender is off — it could not be confirmed');
}
// ---------- 11. Amelie: the couple's RSVP link — connect, pull (the server only fetches), disconnect ----------
// A fake Amelie is injected (env.AMELIE_FETCH); the real network is switched off for the whole section.
{
  const realFetch = globalThis.fetch; let netCalls = 0;
  globalThis.fetch = async () => { netCalls++; throw new Error('no real network in tests'); };
  const logs = [], orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => { logs.push(a.map(x => (x && x.stack) || String(x)).join(' ')); orig[k](...a); };
  const bodies = [];   // every response body of this section, as sent
  async function acall(method, url, body, headers = {}) {
    const r = await worker.fetch(new Request('http://t' + url, { method, headers: { 'Content-Type': 'application/json', ...NEW, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
    const text = await r.text(); bodies.push(text);
    let d = null; try { d = JSON.parse(text); } catch (e) {}
    return { status: r.status, d, h: r.headers };
  }
  const KEYS = [], newKey = () => { const k = 'k_' + crypto.randomUUID().replace(/-/g, '') + '-Z'; KEYS.push(k); return k; };
  const guestsOf = (n, pad = '') => Array.from({ length: n }, (_, i) => ({ name: (i ? 'Γιώργος Π. (συνοδός ' + i + ')' : 'Γιώργος Π.') + pad, party: 'Γιώργος Π.', status: 'confirmed', note: 'Amelie: Θα είμαι εκεί', srcId: 'amelie:am_0123456789abcdef:' + (i + 1) }));
  const mkDoc = (version, n, pad) => ({ ok: true, format: 'amelie-guests/1', version, generated_at: '2026-09-22T10:00:00Z',
    invitation: { names: { a: 'Μαρία', b: 'Νίκος' }, date: '2027-06-12', status: 'live', rsvp_open: true },
    options: [{ key: 'all', label: 'Θα είμαι εκεί', attending: 'yes' }],
    totals: { parties: 1, answers: 1, people_yes: n, people_ceremony: 0, people_unknown: 0, parties_no: 0 },
    parties: [{ id: 'am_0123456789abcdef', name: 'Γιώργος Π.', named: true, count: n, choice: 'all', label: 'Θα είμαι εκεί', attending: 'yes', people: n, answers: 1, first_at: '2026-09-20T10:00:00Z', updated_at: '2026-09-21T10:00:00Z' }],
    importGuests: guestsOf(n, pad) });
  const jres = (obj, status = 200, headers = {}) => new Response(typeof obj === 'string' ? obj : JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...headers } });
  const amelie = new Map();   // the fake Amelie's links: key → document
  const liveAmelie = (url, init) => { const b = JSON.parse(init.body), d = amelie.get(b.token);
    if (!d) return jres({ ok: false, error: 'not_found' }, 404);
    return (b.since && b.since === d.version) ? jres({ ok: true, unchanged: true, version: d.version, ...(d.table_link ? { table_link: true } : {}) }) : jres(d); };
  const up = { calls: [], handler: null };
  env.AMELIE_FETCH = async (url, init) => { up.calls.push({ url, init, body: JSON.parse(init.body) }); return (up.handler || liveAmelie)(url, init); };
  const upN = () => up.calls.length;
  const pastWindow = id => patchRaw('plan:' + id, o => { if (o.amelie && o.amelie.callAt) o.amelie.callAt -= 61000; });   // the minute since the last call has passed
  const pull = (id, h, since) => acall('POST', '/plans/' + id + '/amelie/pull', since === undefined ? {} : { since }, h);
  const connect = (id, h, link) => acall('PUT', '/plans/' + id + '/amelie', { link }, h);
  m.delete('meta:amelie-new');

  const P = (await acall('POST', '/plans', { name: 'Amelie', plan: layout({ guests: { g1: { name: 'Χάρτινο' } } }) }, OWN)).d;
  const HP = { 'X-Edit-Key': P.editKey }, HV = { 'X-View-Key': P.readKey };
  let r = await acall('GET', '/plans/' + P.id, undefined, HP);
  ok(r.d.amelie && r.d.amelie.connected === false && r.d.amelie.dead === false && r.d.amelie.lastPullAt === null, 'amelie: a writer sees «not connected»', r.d.amelie);
  ok(!('amelie' in (await acall('GET', '/plans/' + P.id, undefined, HV)).d), 'amelie: a viewer is not even told whether a link exists');
  r = await pull(P.id, HP);
  ok(r.status === 412 && r.d.error === 'not_connected' && upN() === 0, 'amelie: a pull without a link → 412, nobody called');

  // ---- the link: only amelie.gr/g/#<key> or the bare key; junk is refused before anything happens ----
  const K1 = newKey(), good = 'https://amelie.gr/g/#' + K1;
  const junk = ['', '   ', 'hello', K1.slice(0, 21), K1 + 'x'.repeat(40), 'http://amelie.gr/g/#' + K1, 'https://amelie.gr/g/' + K1, 'https://amelie.gr/g/#' + K1 + '?x=1',
    'https://amelie.gr/g/#' + K1 + '/', 'https://amelie.gr.evil.example/g/#' + K1, 'https://evil.example/g/#' + K1, 'https://evil.example/?u=https://amelie.gr/g/#' + K1,
    'HTTPS://AMELIE.GR/g/#' + K1, 'https://amelie.gr/g/#' + K1.replace('_', ' '), 'https://amelie.gr/api/guests', 'javascript:alert(1)', 'https://user@amelie.gr/g/#' + K1,
    'https://amelie.gr:444/g/#' + K1, 'https://amelie.gr/g/#' + K1 + '#more', K1 + '\n' + K1, 'https://amelie.gr/g/#' + K1.slice(0, 20) + '%41%41', '<' + K1 + '>', 'k'.repeat(250), 12345, null, true, { link: good }, [good]];
  let bad = 0;
  for (const link of junk) { r = await connect(P.id, HP, link); if (r.status === 400 && r.d.error === 'bad_link') bad++; else ok(false, 'amelie: junk refused — ' + JSON.stringify(link), r); }
  ok(bad === junk.length && (await acall('PUT', '/plans/' + P.id + '/amelie', {}, HP)).status === 400, 'amelie: every junk link (' + junk.length + ' kinds, and none at all) → 400 bad_link');
  ok(upN() === 0 && !raw('plan:' + P.id).amelie, 'amelie: … with no call to Amelie and nothing stored');
  // who may connect: whoever writes guest names — never a view link, a missing or wrong key, a retired device link
  ok((await connect(P.id, HV, good)).status === 403, 'amelie: a view link cannot connect (403)');
  ok((await connect(P.id, {}, good)).status === 401 && (await connect(P.id, { 'X-Edit-Key': 'wrong' }, good)).status === 403, 'amelie: no key → 401, a wrong key → 403');
  await acall('POST', '/codes/ameliedevicecode1', { id: P.id }, HP);
  const HS = { 'X-Sync-Code': 'ameliedevicecode1' };
  m.set('code:amelieretiredcode', JSON.stringify({ plans: [{ id: P.id, role: 'couple', gen: 1, name: 'x', updated: 1 }] }));   // linked before a key reset
  const HSold = { 'X-Sync-Code': 'amelieretiredcode' };
  ok((await connect(P.id, HSold, good)).status === 403 && (await pull(P.id, HSold)).status === 403 && (await acall('DELETE', '/plans/' + P.id + '/amelie', undefined, HSold)).status === 403, 'amelie: a device link from before a key reset → 403 everywhere');
  ok(!raw('plan:' + P.id).amelie && upN() === 0, 'amelie: still nothing stored, nobody called');

  // ---- connect ----
  const upd0 = raw('plan:' + P.id).updated, plan0 = JSON.stringify(raw('plan:' + P.id).plan);
  r = await connect(P.id, HP, '  ' + good + '\n');
  ok(r.status === 200 && r.d.amelie.connected === true && r.d.amelie.dead === false && r.d.amelie.lastPullAt === null && r.d.amelie.at > 0 && Object.keys(r.d.amelie).sort().join() === 'at,canTable,connected,dead,lastPullAt,table', 'amelie: the couple connects (a pasted link with spaces around it)', r.d);
  ok(raw('plan:' + P.id).amelie.key === K1 && raw('plan:' + P.id).amelie.by === 'couple' && upN() === 0, 'amelie: the key is kept on the plan record — connecting calls nobody');
  ok(raw('plan:' + P.id).updated === upd0 && JSON.stringify(raw('plan:' + P.id).plan) === plan0, 'amelie: connecting is not a change to the plan (updated and plan JSON untouched)');
  r = await acall('GET', '/plans/' + P.id, undefined, HP);
  ok(r.d.amelie.connected === true && r.d.audit.some(e => e.what === 'amelie' && e.who === 'couple'), 'amelie: GET says connected, and the access log shows who connected it');
  ok(!('amelie' in (await acall('GET', '/plans/' + P.id, undefined, HV)).d), 'amelie: still nothing for the viewer');
  ok((await connect(P.id, HP, K1)).status === 200 && raw('plan:' + P.id).amelie.key === K1, 'amelie: the bare key is accepted too');

  // ---- pull: the document, from the one constant address ----
  amelie.set(K1, mkDoc('aaaaaaaaaaa1', 3));
  r = await pull(P.id, HP);
  const c0 = up.calls[0];
  ok(r.status === 200 && r.d.doc && r.d.doc.format === 'amelie-guests/1' && r.d.doc.version === 'aaaaaaaaaaa1' && r.d.doc.importGuests.length === 3 && r.d.doc.importGuests[2].srcId === 'amelie:am_0123456789abcdef:3', 'amelie: pull → {doc} for the planner to merge', r.d);
  ok(upN() === 1 && c0.url === 'https://amelie.gr/api/guests' && c0.init.method === 'POST' && c0.init.redirect === 'manual' && c0.init.signal && c0.init.headers['Content-Type'] === 'application/json'
    && c0.body.token === K1 && c0.body.format === 'json' && !('since' in c0.body) && Object.keys(c0.body).length === 2, 'amelie: one call to the constant address — POST JSON {token, format}, redirects off, a deadline', { url: c0.url, body: Object.keys(c0.body) });
  ok(raw('plan:' + P.id).updated === upd0 && JSON.stringify(raw('plan:' + P.id).plan) === plan0, 'amelie: the server never merges — updated and the plan JSON stay as they were');
  const am1 = raw('plan:' + P.id).amelie;
  ok(am1.lastVersion === 'aaaaaaaaaaa1' && am1.lastPullAt > 0 && am1.ok === true && !am1.dead, 'amelie: the server remembers the version Amelie confirmed');
  ok((await acall('GET', '/plans/' + P.id, undefined, HP)).d.amelie.lastPullAt === am1.lastPullAt, 'amelie: GET shows when it was last pulled');
  // the planner's own save right after a pull is not a conflict
  r = await acall('PUT', '/plans/' + P.id, { plan: layout({ guests: { g1: { name: 'Χάρτινο' }, g2: { name: 'Γιώργος Π.', srcId: 'amelie:am_0123456789abcdef:1' } } }), baseUpdated: upd0 }, HP);
  ok(r.status === 200, 'amelie: the planner saves its merge with baseUpdated — no 409 caused by the pull', r.d);
  const upd1 = r.d.updated;

  // ---- one upstream call per plan per minute, however many devices ask ----
  r = await pull(P.id, HS, 'aaaaaaaaaaa1');
  ok(r.status === 200 && r.d.unchanged === true && r.d.version === 'aaaaaaaaaaa1' && upN() === 1, 'amelie: a second device inside the minute, up to date → «unchanged» from the server, Amelie not asked');
  r = await pull(P.id, HS, 'older0000000');
  ok(r.status === 200 && r.d.doc && r.d.doc.version === 'aaaaaaaaaaa1' && upN() === 1, 'amelie: a device with an older version gets the list the server just fetched — still one call');
  pastWindow(P.id);
  amelie.set(K1, mkDoc('bbbbbbbbbbb2', 4));
  let release = null; up.handler = (url, init) => new Promise(res => { release = () => res(liveAmelie(url, init)); });
  let n0 = upN();
  const many = [pull(P.id, HP, 'aaaaaaaaaaa1'), pull(P.id, HS, 'aaaaaaaaaaa1'), pull(P.id, HP), pull(P.id, HS, 'aaaaaaaaaaa1'), pull(P.id, HP, 'aaaaaaaaaaa1')];
  await new Promise(res => setTimeout(res, 30));
  ok(upN() === n0 + 1 && typeof release === 'function', 'amelie: five devices at once, Amelie slow → asked exactly once', upN() - n0);
  release(); up.handler = null;
  const got = await Promise.all(many);
  ok(got.every(x => x.status === 200 && x.d.doc && x.d.doc.version === 'bbbbbbbbbbb2' && x.d.doc.importGuests.length === 4) && upN() === n0 + 1, 'amelie: … and all five get the new list from that one call', got.map(x => x.status));
  pastWindow(P.id);
  r = await pull(P.id, HP, 'bbbbbbbbbbb2');
  ok(r.status === 200 && r.d.unchanged === true && upN() === n0 + 2 && up.calls.at(-1).body.since === 'bbbbbbbbbbb2', 'amelie: a minute later Amelie is asked again, with since — and says «unchanged»');
  // inside the minute with nothing in this process's memory (another process, a restart): only what the record knows
  patchRaw('plan:' + P.id, o => { o.amelie.callAt = Date.now() - 1000; });
  n0 = upN();
  r = await pull(P.id, HP, 'bbbbbbbbbbb2');
  ok(r.status === 200 && r.d.unchanged === true && upN() === n0, 'amelie: inside the minute, no memory → «unchanged» for an up-to-date device');
  r = await pull(P.id, HP, 'zzzzzzzzzzzz');
  ok(r.status === 429 && r.d.error === 'amelie_busy' && r.d.retryAfter >= 55 && r.d.retryAfter <= 60 && r.h.get('Retry-After') === String(r.d.retryAfter) && upN() === n0, 'amelie: … otherwise «wait N s» (body + Retry-After) — never a second call inside the minute', r.d);
  pastWindow(P.id);
  for (const since of ['../../etc', 'a b', 'x'.repeat(65), 42, { $gt: '' }]) { await pull(P.id, HP, since); pastWindow(P.id); }
  ok(upN() === n0 + 5 && up.calls.slice(-5).every(c => !('since' in c.body)), 'amelie: a malformed since is never forwarded');

  // ---- only the fields of amelie-guests/1 reach the browser ----
  const extra = mkDoc('ccccccccccc3', 2);
  Object.assign(extra, { diet: 'vegan', wishes: 'Να ζήσετε!' }); Object.assign(extra.importGuests[0], { allergy: 'nuts', email: 'guest@example.com', status: 'confirmed', note: 'Amelie: Θα είμαι εκεί' });
  extra.parties[0].phone = '6977000000'; extra.invitation.secret = 'hidden'; extra.importGuests.push('junk', null, [1], { name: 5, srcId: 'amelie:am_x:9' });
  amelie.set(K1, extra);
  r = await pull(P.id, HP, 'bbbbbbbbbbb2');
  const ds = JSON.stringify(r.d && r.d.doc);
  ok(r.status === 200 && r.d.doc.version === 'ccccccccccc3' && !/vegan|Να ζήσετε|nuts|guest@example|6977000000|hidden/.test(ds) && r.d.doc.importGuests.length === 3
    && Object.keys(r.d.doc.importGuests[0]).sort().join() === 'name,note,party,srcId,status' && !('name' in r.d.doc.importGuests[2]) && r.d.doc.invitation.names.a === 'Μαρία', 'amelie: unknown fields (diet, wishes, e-mail, phone) and non-objects are dropped — only amelie-guests/1 fields pass', r.d && r.d.doc);
  // a list just under 1 MB passes; one just over does not
  pastWindow(P.id);
  const nearly = mkDoc('ddddddddddd4', 3000, ' '.repeat(150)), nearlyBytes = Buffer.byteLength(JSON.stringify(nearly));
  ok(nearlyBytes > 1000000 && nearlyBytes < 1048576, 'amelie: (test data: a document of ' + nearlyBytes + ' bytes, just under 1 MiB)');
  amelie.set(K1, nearly);
  r = await pull(P.id, HP, 'ccccccccccc3');
  ok(r.status === 200 && r.d.doc.importGuests.length === 3000, 'amelie: a big list under 1 MB comes through (the cap counts bytes)');

  // ---- every way Amelie can fail → 502 amelie_unreachable, nothing marked, the link keeps working ----
  const failWith = async (label, handler, extraCheck) => {
    pastWindow(P.id); up.handler = handler; const n1 = upN(), t0 = Date.now();
    const x = await pull(P.id, HP, 'ddddddddddd4'); up.handler = null;
    const am = raw('plan:' + P.id).amelie;
    ok(x.status === 502 && x.d.error === 'amelie_unreachable' && upN() === n1 + 1 && !am.dead && !am.retryAt && am.ok && (!extraCheck || extraCheck(Date.now() - t0)), 'amelie: ' + label + ' → 502 amelie_unreachable, the link stays connected', x.d);
  };
  // (the failing answers below carry a perfectly good document wherever they can: only the rule under test may refuse them)
  const goodDoc = JSON.stringify(mkDoc('eeeeeeeeeee5', 1));
  for (const s of [301, 302, 303, 307, 308]) await failWith('a ' + s + ' redirect (never followed)', () => new Response(goodDoc, { status: s, headers: { Location: 'https://evil.example/steal', 'Content-Type': 'application/json' } }));
  for (const s of [500, 502, 503, 400, 401, 403, 201, 204]) await failWith('HTTP ' + s, () => new Response(s === 204 ? null : goodDoc, { status: s }));
  await failWith('an HTML 404 (not Amelie\'s own «not_found»)', () => new Response('<html>404</html>', { status: 404, headers: { 'Content-Type': 'text/html' } }));
  await failWith('a 404 with some other error', () => jres({ ok: false, error: 'maintenance' }, 404));
  await failWith('bad JSON', () => new Response('{"ok":true, "format": "amelie-guests/1", ', { status: 200 }));
  await failWith('an empty body', () => new Response(null, { status: 200 }));
  await failWith('JSON that is not amelie-guests/1', () => jres({ ok: true, hello: 'world' }));
  await failWith('a document without a list', () => jres({ ...mkDoc('eeeeeeeeeee5', 1), importGuests: 'nope' }));
  await failWith('a document with a bad version', () => jres({ ...mkDoc('eeeeeeeeeee5', 1), version: 'v 1/../2' }));
  await failWith('the network failing', () => { throw new TypeError('fetch failed'); });
  // a valid document followed by whitespace (still valid JSON), streamed in 64 KB chunks
  const bigBody = (bytes, headers = {}) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(goodDoc)); for (let left = bytes; left > 0; left -= 65536) c.enqueue(new Uint8Array(Math.min(65536, left)).fill(32)); c.close(); } }), { status: 200, headers });
  ok(JSON.parse(new TextDecoder().decode(new Uint8Array(await bigBody(1100000).arrayBuffer()))).version === 'eeeeeeeeeee5', 'amelie: (test data: the oversized bodies are valid JSON — only the byte cap can refuse them)');
  await failWith('a body over 1 MB, no Content-Length', () => bigBody(1100000));
  await failWith('a body over 1 MB that claims Content-Length: 100', () => bigBody(2000000, { 'Content-Length': '100' }));
  await failWith('a declared Content-Length over 1 MB', () => new Response(goodDoc, { status: 200, headers: { 'Content-Length': '5000000' } }));
  await failWith('valid JSON over 1 MB', () => jres(mkDoc('eeeeeeeeeee5', 4000, ' '.repeat(150))));
  env.AMELIE_TIMEOUT_MS = 150;
  await failWith('no answer at all (timeout)', (url, init) => new Promise((res, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))), ms => ms < 2000);
  await failWith('an answer that ignores the abort (timeout)', () => new Promise(() => {}), ms => ms < 2000);
  await failWith('headers, then a body that never ends (timeout)', () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"ok":')); } }), { status: 200 }), ms => ms < 2000);
  delete env.AMELIE_TIMEOUT_MS;
  ok(logs.some(l => /amelie: pull failed \(timeout\)/.test(l)) && logs.some(l => /amelie: pull failed \(redirect\)/.test(l)) && logs.some(l => /amelie: pull failed \(too large\)/.test(l)), 'amelie: each failure is logged by kind');
  // a failure inside the minute is not retried: the next device hears the same, Amelie is not asked
  n0 = upN();
  r = await pull(P.id, HS, 'somethingold');
  ok(r.status === 502 && upN() === n0, 'amelie: right after a failure another device gets 502 from the server — no second call');
  r = await pull(P.id, HS, 'ddddddddddd4');
  ok(r.status === 200 && r.d.unchanged === true && upN() === n0, 'amelie: … and an up-to-date device just hears «unchanged»');

  // ---- 429 from Amelie: Retry-After is honoured ----
  pastWindow(P.id);
  up.handler = () => jres({ ok: false, error: 'rate_limited' }, 429, { 'Retry-After': '120' });
  r = await pull(P.id, HP, 'ddddddddddd4'); up.handler = null;
  const ra = raw('plan:' + P.id).amelie.retryAt;
  ok(r.status === 429 && r.d.error === 'amelie_busy' && r.d.retryAfter === 120 && r.h.get('Retry-After') === '120' && ra > Date.now() + 115000 && ra <= Date.now() + 120000, 'amelie: Amelie says 429 Retry-After 120 → 429 amelie_busy, retryAfter 120, stored', r.d);
  n0 = upN();
  pastWindow(P.id);
  r = await pull(P.id, HP, 'ddddddddddd4');
  ok(r.status === 429 && r.d.retryAfter > 100 && r.d.retryAfter <= 120 && upN() === n0, 'amelie: until then every pull is answered by the server — Amelie is not asked', r.d);
  r = await pull(P.id, HS);
  ok(r.status === 429 && upN() === n0, 'amelie: from any device');
  patchRaw('plan:' + P.id, o => { o.amelie.retryAt = Date.now() - 1; });
  r = await pull(P.id, HP, 'ddddddddddd4');
  ok(r.status === 200 && r.d.unchanged === true && upN() === n0 + 1 && !raw('plan:' + P.id).amelie.retryAt, 'amelie: once the time is up Amelie is asked again');
  const retryCase = async (h, lo, hi, label) => { pastWindow(P.id); up.handler = () => new Response('', { status: 429, headers: h }); const x = await pull(P.id, HP, 'ddddddddddd4'); up.handler = null;
    ok(x.status === 429 && x.d.retryAfter >= lo && x.d.retryAfter <= hi, 'amelie: ' + label, x.d); patchRaw('plan:' + P.id, o => { o.amelie.retryAt = null; }); };
  await retryCase({ 'Retry-After': new Date(Date.now() + 90000).toUTCString() }, 85, 91, 'Retry-After as an HTTP date');
  await retryCase({}, 60, 60, 'no Retry-After → wait 60 s');
  await retryCase({ 'Retry-After': '99999999' }, 86400, 86400, 'an absurd Retry-After is capped at one day');
  await retryCase({ 'Retry-After': 'soon' }, 60, 60, 'an unreadable Retry-After → 60 s');

  // ---- 404 not_found: the link is dead — marked, and never asked about again ----
  pastWindow(P.id);
  amelie.delete(K1);   // the couple rotated / revoked the link on Amelie
  const planBeforeGone = JSON.stringify(raw('plan:' + P.id).plan);
  r = await pull(P.id, HP, 'ddddddddddd4');
  ok(r.status === 404 && r.d.error === 'amelie_gone' && raw('plan:' + P.id).amelie.dead === true, 'amelie: Amelie says not_found → 404 amelie_gone, the link is marked dead', r.d);
  ok(JSON.stringify(raw('plan:' + P.id).plan) === planBeforeGone && raw('plan:' + P.id).updated === upd1, 'amelie: everyone already imported stays — the plan is untouched');
  n0 = upN();
  for (let i = 0; i < 4; i++) { pastWindow(P.id); patchRaw('plan:' + P.id, o => { o.amelie.callAt = 1; }); r = await pull(P.id, i % 2 ? HS : HP, 'ddddddddddd4'); if (r.status !== 404 || r.d.error !== 'amelie_gone') ok(false, 'amelie: dead stays dead', r); }
  ok(upN() === n0, 'amelie: however often and from whichever device, a dead link never reaches Amelie again');
  r = await acall('GET', '/plans/' + P.id, undefined, HP);
  ok(r.d.amelie.connected === true && r.d.amelie.dead === true, 'amelie: GET shows the link as expired', r.d.amelie);
  r = await connect(P.id, HP, good);
  ok(r.status === 200 && r.d.amelie.dead === true && (await pull(P.id, HP)).status === 404 && upN() === n0, 'amelie: pasting the SAME dead link again keeps it dead — still no call');
  const K2 = newKey(); amelie.set(K2, mkDoc('fffffffffff6', 2));
  r = await connect(P.id, HP, 'https://amelie.gr/g/#' + K2);
  const am2 = raw('plan:' + P.id).amelie;
  ok(r.status === 200 && r.d.amelie.dead === false && r.d.amelie.lastPullAt === null && am2.key === K2 && am2.lastVersion === null && !am2.dead && !am2.ok && !am2.callAt, 'amelie: a NEW link clears dead / lastVersion');
  r = await pull(P.id, HP, 'ddddddddddd4');
  ok(r.status === 200 && r.d.doc.version === 'fffffffffff6' && upN() === n0 + 1 && up.calls.at(-1).body.token === K2, 'amelie: … and the new link is pulled at once');
  // a link replaced / removed while Amelie is still answering about the old one
  const slow = answer => { release = null; up.handler = (url, init) => new Promise(res => { release = () => res(answer(url, init)); }); };
  const tick = () => new Promise(res => setTimeout(res, 30));
  pastWindow(P.id); slow(() => jres({ ok: false, error: 'not_found' }, 404));
  let inflight = pull(P.id, HP, 'fffffffffff6'), coalesced; await tick();
  coalesced = pull(P.id, HS, 'fffffffffff6'); await tick();
  const K2b = newKey(); amelie.set(K2b, mkDoc('fffffffffff7', 2));
  ok((await connect(P.id, HP, K2b)).status === 200, 'amelie: (a new link is pasted while Amelie is still answering about the old one)');
  release(); up.handler = null; r = await inflight; const r2 = await coalesced;
  ok(r.status === 429 && r.d.retryAfter === 1 && r2.status === 429 && raw('plan:' + P.id).amelie.key === K2b && !raw('plan:' + P.id).amelie.dead, 'amelie: the old link\'s «not_found» never lands on the new one — the devices are told to ask again at once', [r.d, r2.d]);
  n0 = upN();
  r = await pull(P.id, HP, 'fffffffffff6');
  ok(r.status === 200 && r.d.doc.version === 'fffffffffff7' && upN() === n0 + 1 && up.calls.at(-1).body.token === K2b, 'amelie: … and asking again pulls the new link straight away');
  pastWindow(P.id); slow(liveAmelie);
  inflight = pull(P.id, HP, 'aaaaaaaaaaa1'); await tick();
  ok((await acall('DELETE', '/plans/' + P.id + '/amelie', undefined, HP)).status === 200, 'amelie: (disconnected while Amelie is answering)');
  release(); up.handler = null; r = await inflight;
  ok(r.status === 412 && r.d.error === 'not_connected' && !raw('plan:' + P.id).amelie, 'amelie: … → 412 not_connected, and nothing is written back', r.d);
  await connect(P.id, HP, K2b);

  // ---- read-only phases: 409 not_writable, nobody called; a disconnect is always allowed ----
  const phase = async (label, patch, H, unpatch) => {
    patchRaw('plan:' + P.id, patch); pastWindow(P.id); const n1 = upN();
    const x = await pull(P.id, H, 'fffffffffff6'), y = await connect(P.id, H, 'https://amelie.gr/g/#' + K2), g = await acall('GET', '/plans/' + P.id, undefined, H);
    ok(x.status === 409 && x.d.error === 'not_writable' && y.status === 409 && y.d.error === 'not_writable' && upN() === n1 && g.d.amelie && g.d.amelie.connected, 'amelie: ' + label + ' → pull and connect 409 not_writable, no call (GET still shows the link)', [x.d, y.d]);
    patchRaw('plan:' + P.id, unpatch);
  };
  await phase('waiting out the withdrawal period', o => { o.opensAt = Date.now() + 86400000; }, HP, o => { delete o.opensAt; });
  await phase('frozen after a date change', o => { o.frozenUntil = Date.now() + 86400000; }, HP, o => { delete o.frozenUntil; });
  await phase('after the wedding (locked)', o => { o.weddingDate = athensDay(-2); }, HP, o => { delete o.weddingDate; });
  pastWindow(P.id);
  ok((await pull(P.id, HP, 'fffffffffff6')).status === 200, 'amelie: open again → pulls again');

  // ---- roles on a venue wedding: the venue, its console, the couple (names phase), support ----
  const VA = (await acall('POST', '/admin/venues', { name: 'Amelie Κτήμα', license: { type: 'per_wedding', quota: 5 } }, OWN)).d, HVC = { 'X-Venue-Key': VA.key };
  const WV = (await acall('POST', '/venues/' + VA.id + '/weddings', { label: 'Amelie γάμος', date: athensDay(60) }, HVC)).d;
  const K3 = newKey(); amelie.set(K3, mkDoc('aaaa0000bbb1', 2));
  ok((await acall('GET', '/plans/' + WV.planId, undefined, { 'X-Edit-Key': WV.editKey })).d.life.phase === 'names', 'amelie: (a venue wedding 60 days out: the couple is in the names phase)');
  r = await connect(WV.planId, { 'X-Edit-Key': WV.venueKey }, 'https://amelie.gr/g/#' + K3);
  ok(r.status === 200 && raw('plan:' + WV.planId).amelie.by === 'venue', 'amelie: the venue can connect its couple\'s link');
  ok((await pull(WV.planId, { 'X-Edit-Key': WV.editKey })).status === 200, 'amelie: the couple of a venue wedding pulls in the names phase (guest names are theirs)');
  pastWindow(WV.planId);
  ok((await pull(WV.planId, HVC, 'aaaa0000bbb1')).d.unchanged === true, 'amelie: the venue console key pulls too');
  ok((await pull(WV.planId, { 'X-View-Key': raw('plan:' + WV.planId).readKey })).status === 403, 'amelie: the wedding\'s view link cannot');
  ok(!('amelie' in (await acall('GET', '/plans/' + WV.planId, undefined, { 'X-View-Key': raw('plan:' + WV.planId).readKey })).d), 'amelie: and does not see the status');
  await acall('POST', '/plans/' + WV.planId + '/support', { hours: 1 }, { 'X-Edit-Key': WV.venueKey });
  const HSUP = { 'X-Support-Key': raw('plan:' + WV.planId).support.key };
  pastWindow(WV.planId);
  ok((await pull(WV.planId, HSUP, 'aaaa0000bbb1')).status === 200 && (await acall('GET', '/plans/' + WV.planId, undefined, HSUP)).d.amelie.connected, 'amelie: support pulls while its grant is open');
  patchRaw('plan:' + WV.planId, o => { o.support.expires = Date.now() - 1; });
  ok((await pull(WV.planId, HSUP)).status === 403 && (await connect(WV.planId, HSUP, 'https://amelie.gr/g/#' + K3)).status === 403, 'amelie: an expired grant cannot');
  patchRaw('plan:' + WV.planId, o => { o.weddingDate = athensDay(-3); });
  pastWindow(WV.planId);
  ok((await pull(WV.planId, HVC)).status === 409 && (await pull(WV.planId, { 'X-Edit-Key': WV.venueKey })).status === 409, 'amelie: a locked venue wedding → 409 for the venue as well');
  ok((await acall('DELETE', '/plans/' + WV.planId + '/amelie', undefined, HVC)).status === 200 && !raw('plan:' + WV.planId).amelie, 'amelie: but the venue can still disconnect it');
  const TV = (await acall('POST', '/venues/' + VA.id + '/rooms', {}, HVC)).d;
  ok((await connect(TV.planId, { 'X-Edit-Key': TV.venueKey }, 'https://amelie.gr/g/#' + K3)).status === 409 && !('amelie' in (await acall('GET', '/plans/' + TV.planId, undefined, { 'X-Edit-Key': TV.venueKey })).d), 'amelie: a venue template never gets a link (no guests there) — and GET offers none');

  // ---- keys Amelie never accepted are budgeted: 5 an hour per CUSTOMER (never per plan), 15 for the whole server, the last
  // 5 kept for customers who have not tried this hour; a call Amelie accepts frees its slot ----
  m.delete('meta:amelie-new');
  const slots = () => { const o = m.has('meta:amelie-new') ? JSON.parse(m.get('meta:amelie-new')) : {}; return { o, all: Object.values(o).flat().length }; };
  const P3 = (await acall('POST', '/plans', { name: 'Typo', plan: layout() }, OWN)).d, H3 = { 'X-Edit-Key': P3.editKey };
  await connect(P3.id, H3, newKey());
  up.handler = () => jres({ ok: false }, 503);
  n0 = upN();
  for (let i = 0; i < 5; i++) { r = await pull(P3.id, H3); pastWindow(P3.id); }
  ok(r.status === 502 && upN() === n0 + 5 && slots().all === 5 && slots().o['p:' + P3.id].length === 5, 'amelie: a link Amelie never accepted: its failed calls are counted for the customer (and server-wide)', slots().o);
  r = await pull(P3.id, H3);
  ok(r.status === 429 && r.d.error === 'amelie_busy' && r.d.retryAfter > 3500 && upN() === n0 + 5, 'amelie: the 6th in an hour is refused here — Amelie\'s failed-call budget is everyone\'s', r.d);
  await acall('DELETE', '/plans/' + P3.id + '/amelie', undefined, H3); await connect(P3.id, H3, newKey());
  ok((await pull(P3.id, H3)).status === 429 && upN() === n0 + 5, 'amelie: disconnecting and pasting another link does not reset it');
  // the review's attack: extra plans (parentId) used to bring a fresh 5 each — now they share the customer's
  const X1 = (await acall('POST', '/plans', { name: 'Extra 1', plan: layout(), parentId: P3.id }, H3)).d;
  const X2 = (await acall('POST', '/plans', { name: 'Extra 2', plan: layout(), parentId: X1.id }, { 'X-Edit-Key': X1.editKey })).d;
  ok(X1.editKey && X2.editKey && raw('plan:' + X1.id).rootId === P3.id && raw('plan:' + X2.id).rootId === P3.id, 'amelie: (a plan without a licence record: its extra plans, and theirs, remember the first plan)');
  for (const X of [X1, X2]) {
    const HX = { 'X-Edit-Key': X.editKey };
    for (let i = 0; i < 5; i++) { await connect(X.id, HX, newKey()); r = await pull(X.id, HX); if (r.status !== 429) ok(false, 'amelie: an extra plan must not bring a fresh budget', r); }
  }
  ok(upN() === n0 + 5 && slots().all === 5, 'amelie: 10 junk links on two extra plans of the same customer → refused here, Amelie not called once', slots().all);
  // a different customer's real link still goes through, and its accepted call gives the slot back
  const P4 = (await acall('POST', '/plans', { name: 'Fresh', plan: layout() }, OWN)).d, H4 = { 'X-Edit-Key': P4.editKey }, K4 = newKey();
  amelie.set(K4, mkDoc('abcabcabcabc', 1)); up.handler = null;
  await connect(P4.id, H4, K4);
  r = await pull(P4.id, H4);
  ok(r.status === 200 && r.d.doc.version === 'abcabcabcabc' && upN() === n0 + 6 && raw('plan:' + P4.id).amelie.ok === true, 'amelie: another customer\'s new link goes through (the attacker only used its own 5)', r.d);
  ok(slots().all === 5 && !slots().o['p:' + P4.id], 'amelie: … and Amelie accepted it, so it does not count — only failed calls use the budget');
  // the last 5 of the 15 are for customers who have not tried this hour
  const fill = (k, t) => { const o = slots().o; o[k] = [...(o[k] || []), ...Array.from({ length: t }, (_, i) => [Date.now() - 1000 * (i + 1), 'x' + k + i])]; m.set('meta:amelie-new', JSON.stringify(o)); };
  fill('v:someVenue', 4); fill('c:someCouple', 1);   // 10 under way
  const P5 = (await acall('POST', '/plans', { name: 'Five', plan: layout() }, OWN)).d, H5 = { 'X-Edit-Key': P5.editKey };
  await connect(P5.id, H5, newKey()); up.handler = () => jres({ ok: false, error: 'not_found' }, 404);
  r = await pull(P5.id, H5);
  ok(r.status === 404 && upN() === n0 + 7 && slots().all === 11, 'amelie: at 10 under way, a customer who has not tried this hour still gets a call', r.d);
  await connect(P5.id, H5, newKey()); pastWindow(P5.id);
  r = await pull(P5.id, H5);
  ok(r.status === 429 && upN() === n0 + 7, 'amelie: … but its second try waits: a customer with one under way only while fewer than 10 are', r.d);
  for (const k of ['c:a', 'c:b', 'c:c', 'c:d']) fill(k, 1);   // 15 under way now
  const P6 = (await acall('POST', '/plans', { name: 'Six', plan: layout() }, OWN)).d, H6 = { 'X-Edit-Key': P6.editKey }, K6 = newKey();
  amelie.set(K6, mkDoc('abcabcabc666', 1)); up.handler = null;
  await connect(P6.id, H6, K6);
  r = await pull(P6.id, H6);
  ok(r.status === 429 && r.d.retryAfter > 3000 && upN() === n0 + 7, 'amelie: 15 not-yet-accepted calls server-wide in an hour → even a first try waits (Amelie allows 20 failed per IP)', r.d);
  pastWindow(P.id);
  ok((await pull(P.id, HP, 'fffffffffff6')).status === 200 && upN() === n0 + 8, 'amelie: a link Amelie already accepted is never held back by that');
  m.delete('meta:amelie-new'); pastWindow(P6.id);
  r = await pull(P6.id, H6);
  ok(r.status === 200 && r.d.doc.version === 'abcabcabc666' && raw('plan:' + P6.id).amelie.ok === true && slots().all === 0, 'amelie: once the hour frees up the new link goes through, is marked accepted and leaves no slot behind');

  // ---- new keys after a leak: a link connected with the OLD couple key goes with it ----
  const lic = (await acall('POST', '/admin/couples', { name: 'Leak', weddingDate: athensDay(10), startNow: true }, OWN)).d;
  const LC = (await acall('POST', '/claim', { token: lic.claimToken, nonce: 'leak-1' })).d, HL = { 'X-Edit-Key': LC.editKey }, KL = newKey();
  amelie.set(KL, mkDoc('1eak1eak1eak', 1));
  ok((await connect(LC.id, HL, KL)).status === 200 && raw('plan:' + LC.id).amelie.by === 'couple', 'amelie: (someone holding the couple\'s leaked key connects an invitation)');
  r = await acall('POST', '/admin/couples/' + lic.couple.id + '/reset', {}, OWN);
  const afterReset = raw('plan:' + LC.id);
  ok(r.status === 200 && !afterReset.amelie && afterReset.audit.some(e => e.who === 'admin' && e.what === 'amelie_off'), 'amelie: the admin\'s «new keys» reset drops that link too, and the access log says so', afterReset.audit);
  const LC2 = (await acall('POST', '/claim', { token: r.d.claimToken, nonce: 'leak-2' })).d, HL2 = { 'X-Edit-Key': LC2.editKey };
  n0 = upN();
  r = await pull(LC.id, HL2);
  ok(r.status === 412 && upN() === n0 && (await acall('GET', '/plans/' + LC.id, undefined, HL2)).d.amelie.connected === false, 'amelie: the couple\'s new key finds nothing connected — nobody\'s guests come in', r.d);
  await connect(LC.id, HL2, KL);
  r = await acall('POST', '/plans/' + LC.id + '/rotate', {}, HL2);
  ok(r.status === 200 && !raw('plan:' + LC.id).amelie && raw('plan:' + LC.id).audit.at(-1).what === 'amelie_off', 'amelie: the couple\'s own «new links» drop a link connected with a couple key', raw('plan:' + LC.id).audit.slice(-2));
  const WV2 = (await acall('POST', '/venues/' + VA.id + '/weddings', { label: 'Amelie γάμος 2', date: athensDay(60) }, HVC)).d;
  await connect(WV2.planId, { 'X-Edit-Key': WV2.editKey }, KL);
  r = await acall('POST', '/venues/' + VA.id + '/weddings/' + WV2.planId + '/couple-link', {}, HVC);
  ok(r.status === 200 && !raw('plan:' + WV2.planId).amelie && raw('plan:' + WV2.planId).audit.some(e => e.who === 'venue' && e.what === 'amelie_off'), 'amelie: the venue\'s new couple link drops a link the couple connected');
  await connect(WV2.planId, HVC, KL);
  r = await acall('POST', '/venues/' + VA.id + '/weddings/' + WV2.planId + '/couple-link', {}, HVC);
  ok(r.status === 200 && raw('plan:' + WV2.planId).amelie && raw('plan:' + WV2.planId).amelie.by === 'venue', 'amelie: … but not one the venue connected itself (the old couple key never had it)');

  // ---- AMELIE_API_URL (dev / tests only): a mock on this machine, never anywhere else ----
  pastWindow(P4.id); n0 = upN();
  env.AMELIE_API_URL = 'https://evil.example/api/guests';
  r = await pull(P4.id, H4);
  ok(r.status === 502 && upN() === n0, 'amelie: an AMELIE_API_URL that is not this machine → refused, nothing sent anywhere');
  pastWindow(P4.id);
  env.AMELIE_API_URL = 'http://127.0.0.1:8099/api/guests';
  r = await pull(P4.id, H4);
  ok(r.status === 200 && upN() === n0 + 1 && up.calls.at(-1).url === 'http://127.0.0.1:8099/api/guests', 'amelie: a local mock address is used');
  delete env.AMELIE_API_URL;

  // ---- disconnect ----
  ok((await acall('DELETE', '/plans/' + P4.id + '/amelie', undefined, { 'X-View-Key': P4.readKey })).status === 403 && (await acall('DELETE', '/plans/' + P4.id + '/amelie')).status === 401 && raw('plan:' + P4.id).amelie, 'amelie: a viewer (or nobody) cannot disconnect');
  r = await acall('DELETE', '/plans/' + P4.id + '/amelie', undefined, H4);
  ok(r.status === 200 && r.d.amelie.connected === false && !raw('plan:' + P4.id).amelie, 'amelie: DELETE forgets the key → {amelie:{connected:false}}', r.d);
  ok((await acall('GET', '/plans/' + P4.id, undefined, H4)).d.amelie.connected === false && raw('plan:' + P4.id).audit.some(e => e.what === 'amelie_off'), 'amelie: GET says not connected; the log shows the disconnect');
  pastWindow(P4.id); n0 = upN();
  ok((await pull(P4.id, H4)).status === 412 && upN() === n0, 'amelie: after it, a pull → 412 not_connected, nobody called');
  ok((await acall('DELETE', '/plans/' + P4.id + '/amelie', undefined, H4)).status === 200, 'amelie: disconnecting twice is fine');

  // ---- the finder link on the Amelie invitation («Βρείτε το τραπέζι σας», docs/decisions/amelie-table.md) ----
  // Ticked once; from then on the server keeps Amelie showing the finder link of the plan, or nothing.
  {
    const after = []; env.AFTER = p => after.push(p);
    const settled = async () => { while (after.length) await Promise.all(after.splice(0)); };
    const holds = new Map(), fake = { answer: null, lose: false };   // the fake Amelie: key → the link it shows
    up.handler = (url, init) => {
      if (!url.endsWith('/table')) return liveAmelie(url, init);
      if (fake.answer) return fake.answer();
      const b = JSON.parse(init.body);
      if (!amelie.has(b.token)) return jres({ ok: false, error: 'not_found' }, 404);
      if (typeof b.link !== 'string' || (b.link && !/^https:\/\/takeaseat\.gr\/trapezi\.html#[A-Za-z0-9]{22,64}$/.test(b.link))) return jres({ ok: false, error: 'bad_link' }, 400);
      holds.set(b.token, b.link); return fake.lose ? jres({ ok: false }, 503) : jres({ ok: true });   // lose: done, but we never hear it
    };
    const from = bodies.length, fromLog = logs.length;
    const tableCalls = () => up.calls.filter(c => c.url.endsWith('/table'));
    const tick = async (id, h, on) => { const x = await acall('PUT', '/plans/' + id + '/amelie/table', { on }, h); await settled(); return x; };
    const findPut = async (id, h, body) => { const x = await acall('PUT', '/plans/' + id + '/find', body, h); await settled(); return x; };
    const amOf = async (id, h) => (await acall('GET', '/plans/' + id, undefined, h)).d.amelie;
    const again = async (id, h, since) => { pastWindow(id); const x = await pull(id, h, since); await settled(); return x; };
    const link = key => 'https://takeaseat.gr/trapezi.html#' + key;
    const can = (version, n = 2) => ({ ...mkDoc(version, n), table_link: true });   // an Amelie that takes the link
    const dated = async (name, days) => { const p = (await acall('POST', '/plans', { name, plan: layout() }, OWN)).d; patchRaw('plan:' + p.id, o => { o.weddingDate = athensDay(days); }); return { p, h: { 'X-Edit-Key': p.editKey } }; };

    const { p: T, h: HT } = await dated('Table', 30), KT = newKey();
    r = await tick(T.id, HT, true);
    ok(r.status === 412 && r.d.error === 'not_connected' && !tableCalls().length, 'amelie table: with no connection → 412', r.d);
    amelie.set(KT, mkDoc('table0000001', 2)); await connect(T.id, HT, KT);
    r = await tick(T.id, HT, true);
    ok(r.status === 409 && r.d.error === 'table_unsupported', 'amelie table: before Amelie has said it takes a link → 409', r.d);
    r = await again(T.id, HT);
    ok(r.status === 200 && r.d.canTable === false && (await tick(T.id, HT, true)).status === 409 && !tableCalls().length, 'amelie table: an Amelie that takes none is never sent one', r.d);
    amelie.set(KT, can('table0000002'));
    r = await again(T.id, HT);
    ok(r.status === 200 && r.d.canTable === true, 'amelie table: Amelie says it takes one → canTable in the pull answer', r.d);
    r = await pull(T.id, HT, 'table0000002');
    const unchanged = await again(T.id, HT, 'table0000002');
    ok(r.d.unchanged === true && r.d.canTable === true && unchanged.d.unchanged === true && unchanged.d.canTable === true, 'amelie table: … and in every «unchanged» answer, from the server or from Amelie', [r.d, unchanged.d]);
    let am = await amOf(T.id, HT);
    ok(am.canTable === true && JSON.stringify(am.table) === '{"on":false,"state":"off"}', 'amelie table: the planner can offer the tick, unticked', am);
    ok((await tick(T.id, { 'X-View-Key': T.readKey }, true)).status === 403 && (await tick(T.id, {}, true)).status === 401, 'amelie table: a view link cannot tick it, nor anyone without a key');
    ok((await tick(T.id, HT, 'yes')).status === 400 && (await acall('PUT', '/plans/' + T.id + '/amelie/table', {}, HT)).status === 400, 'amelie table: {on} must be a boolean');
    const before = raw('plan:' + T.id).updated;
    r = await tick(T.id, HT, true);
    ok(r.status === 200 && r.d.amelie.table.on === true && r.d.amelie.table.state === 'waiting' && !tableCalls().length, 'amelie table: ticked while the finder is off → it waits, Amelie is told nothing', r.d);
    ok(raw('plan:' + T.id).updated === before && raw('plan:' + T.id).audit.at(-1).what === 'amelie_table', 'amelie table: the tick is in the access log and is not a change to the plan', raw('plan:' + T.id).audit.at(-1));

    r = await findPut(T.id, HT, { on: true });
    const F1 = r.d.find.key, c1 = tableCalls()[0];
    ok(tableCalls().length === 1 && c1.url === 'https://amelie.gr/api/guests/table' && c1.init.method === 'POST' && c1.init.redirect === 'manual' && c1.init.signal
      && Object.keys(c1.body).join() === 'token,link' && c1.body.token === KT && c1.body.link === link(F1), 'amelie table: switching the finder on sends its link, and only that, with the answers key');
    ok(holds.get(KT) === link(F1) && (await amOf(T.id, HT)).table.state === 'sent', 'amelie table: … Amelie has it and the planner sees «sent»');
    await again(T.id, HT); await findPut(T.id, HT, { on: true }); await tick(T.id, HT, true);
    ok(tableCalls().length === 1, 'amelie table: nothing changed → nothing is sent again', tableCalls().length);
    r = await findPut(T.id, HT, { on: true, rotate: true });
    const F2 = r.d.find.key;
    ok(F2 !== F1 && tableCalls().length === 2 && holds.get(KT) === link(F2), 'amelie table: a new code follows by itself');
    await findPut(T.id, HT, { on: false });
    ok(holds.get(KT) === '' && (await amOf(T.id, HT)).table.state === 'waiting', 'amelie table: switching the finder off takes the button down', holds.get(KT));
    await findPut(T.id, HT, { on: true });
    ok(holds.get(KT) === link(F2), 'amelie table: … and switching it on puts it back');
    r = await tick(T.id, HT, false);
    ok(r.status === 200 && r.d.amelie.table.on === false && r.d.amelie.table.state === 'off' && holds.get(KT) === '' && raw('plan:' + T.id).audit.at(-1).what === 'amelie_table_off', 'amelie table: unticking takes it down, and the log says so', r.d);

    // ---- Amelie down, busy or refusing ----
    fake.answer = () => jres({ ok: false }, 503);
    r = await tick(T.id, HT, true);
    ok(r.status === 200 && r.d.amelie.table.on === true && r.d.amelie.table.state === 'pending', 'amelie table: Amelie down → the tick stays, «pending»', r.d);
    fake.answer = null; await again(T.id, HT);
    ok(holds.get(KT) === link(F2) && (await amOf(T.id, HT)).table.state === 'sent', 'amelie table: … and the link goes with the next check');
    fake.answer = () => jres({ ok: false }, 429, { 'Retry-After': '30' });
    const F3 = (await findPut(T.id, HT, { on: true, rotate: true })).d.find.key;
    ok((await amOf(T.id, HT)).table.state === 'pending' && holds.get(KT) === link(F2), 'amelie table: Amelie asking to wait → «pending»');
    fake.answer = null; await mod.sweep(env); await settled();
    ok(holds.get(KT) === link(F3), 'amelie table: the hourly sweep sends what is still waiting');
    fake.answer = () => jres({ ok: false, error: 'bad_link' }, 400);
    const F4 = (await findPut(T.id, HT, { on: true, rotate: true })).d.find.key, asked = tableCalls().length;
    ok((await amOf(T.id, HT)).table.state === 'refused', 'amelie table: Amelie refuses the link → «refused»');
    fake.answer = null; await again(T.id, HT); await mod.sweep(env); await settled();
    ok(tableCalls().length === asked, 'amelie table: … and is not asked again with the same link');
    r = await tick(T.id, HT, true);
    ok(tableCalls().length === asked + 1 && holds.get(KT) === link(F4) && r.d.amelie.table.state === 'sent', 'amelie table: … until the tick is pressed again', r.d);

    // ---- a write Amelie took but whose answer was lost: nobody knows what it shows ----
    const { p: U, h: HU } = await dated('Table lost', 30), KU = newKey();
    amelie.set(KU, can('table0000009')); await connect(U.id, HU, KU); await again(U.id, HU);
    const FU = (await findPut(U.id, HU, { on: true })).d.find.key;
    fake.lose = true; r = await tick(U.id, HU, true); fake.lose = false;
    ok(holds.get(KU) === link(FU) && r.d.amelie.table.state === 'pending', 'amelie table: Amelie takes the link and the answer is lost → «pending»', r.d);
    r = await tick(U.id, HU, false);
    ok(holds.get(KU) === '' && r.d.amelie.table.state === 'off', 'amelie table: … and unticking still takes the button down', [holds.get(KU), r.d]);
    await tick(U.id, HU, true); fake.lose = true; r = await tick(U.id, HU, false); fake.lose = false;
    ok(holds.get(KU) === '' && r.d.amelie.table.state === 'removing', 'amelie table: a take-down whose answer is lost → «removing»', r.d);
    r = await tick(U.id, HU, true);
    ok(holds.get(KU) === link(FU) && r.d.amelie.table.state === 'sent', 'amelie table: … and ticking again sends the link again', r.d);
    await tick(U.id, HU, false);
    fake.answer = () => jres({ ok: false }, 429, { 'Retry-After': '30' }); await tick(U.id, HU, true); fake.answer = null;
    const quiet = tableCalls().length; r = await tick(U.id, HU, false);
    ok(tableCalls().length === quiet && r.d.amelie.table.state === 'off', 'amelie table: asked to wait, so nothing reached Amelie → unticking sends nothing', r.d);
    await tick(U.id, HU, true);
    fake.answer = () => jres({ ok: false, error: 'not_found' }, 404); r = await tick(U.id, HU, false); fake.answer = null;
    const held = tableCalls().length; await again(U.id, HU);
    ok(holds.get(KU) === link(FU) && r.d.amelie.table.state === 'removing' && tableCalls().length === held, 'amelie table: a take-down Amelie refuses stays «removing», and is not asked again at once', r.d);
    patchRaw('plan:' + U.id, o => { o.amelie.table.hour -= 1; }); await mod.sweep(env); await settled();
    ok(holds.get(KU) === '' && (await amOf(U.id, HU)).table.state === 'off', 'amelie table: … it is tried again an hour later, until the button is down', holds.get(KU));
    fake.lose = true; await tick(U.id, HU, true); fake.lose = false;
    await acall('DELETE', '/plans/' + U.id + '/amelie', undefined, HU); await settled();
    ok(holds.get(KU) === '', 'amelie table: disconnecting takes down a link whose write was never answered', holds.get(KU));

    // ---- the connection ending or changing ----
    r = await acall('DELETE', '/plans/' + T.id + '/amelie', undefined, HT); await settled();
    ok(holds.get(KT) === '' && tableCalls().at(-1).body.token === KT, 'amelie table: disconnecting takes the button down with the old key');
    const KT2 = newKey(), KT3 = newKey(); amelie.set(KT2, can('table0000003')); amelie.set(KT3, can('table0000004'));
    await connect(T.id, HT, KT2); await again(T.id, HT); await tick(T.id, HT, true);
    ok(holds.get(KT2) === link(F4), 'amelie table: (connected again and ticked)');
    await connect(T.id, HT, KT3); await settled();
    am = await amOf(T.id, HT);
    ok(holds.get(KT2) === '' && !holds.has(KT3) && am.table.on === false && am.canTable === false, 'amelie table: another invitation → the old one loses the button, the new one starts unticked', am);
    await again(T.id, HT); await tick(T.id, HT, true); await connect(T.id, HT, KT3); await settled();
    ok((await amOf(T.id, HT)).table.state === 'sent' && holds.get(KT3) === link(F4), 'amelie table: the same link pasted again keeps the tick');
    r = await acall('DELETE', '/plans/' + T.id, undefined, HT); await settled();
    ok(r.status === 200 && !m.has('plan:' + T.id) && holds.get(KT3) === '', 'amelie table: deleting the plan takes the button down', r.d);

    // ---- new keys after a leak: the couple's own, and the admin's reset ----
    const lic2 = (await acall('POST', '/admin/couples', { name: 'Table keys', weddingDate: athensDay(5), startNow: true }, OWN)).d;
    const C1 = (await acall('POST', '/claim', { token: lic2.claimToken, nonce: 'tab-1' })).d, H1 = { 'X-Edit-Key': C1.editKey }, KA = newKey();
    amelie.set(KA, can('table0000005')); await connect(C1.id, H1, KA); await again(C1.id, H1); await tick(C1.id, H1, true);
    const FA = (await findPut(C1.id, H1, { on: true })).d.find.key;
    ok(holds.get(KA) === link(FA), 'amelie table: (a couple with the link on their invitation)');
    r = await acall('POST', '/plans/' + C1.id + '/rotate', {}, H1); await settled();
    ok(r.status === 200 && holds.get(KA) === '', 'amelie table: the couple\'s new links drop the connection and its button', r.d);
    const H2 = { 'X-Edit-Key': r.d.editKey };
    await connect(C1.id, H2, KA); await again(C1.id, H2); await tick(C1.id, H2, true);
    ok(holds.get(KA) === link(FA), 'amelie table: (connected again)');
    await acall('POST', '/admin/couples/' + lic2.couple.id + '/reset', {}, OWN); await settled();
    ok(holds.get(KA) === '', 'amelie table: the admin\'s reset takes it down too');

    // ---- a venue's event: its new couple link, its trash ----
    const WT = (await acall('POST', '/venues/' + VA.id + '/weddings', { label: 'Amelie τραπέζι', date: athensDay(30) }, HVC)).d, HE = { 'X-Edit-Key': WT.editKey }, KV = newKey();
    amelie.set(KV, can('table0000006')); await connect(WT.planId, HVC, KV); await again(WT.planId, HVC); await tick(WT.planId, HVC, true);
    const FV = (await findPut(WT.planId, HVC, { on: true })).d.find.key;
    ok(holds.get(KV) === link(FV), 'amelie table: the venue can tick it too');
    await acall('DELETE', '/venues/' + VA.id + '/weddings/' + WT.planId, undefined, HVC); await settled();
    ok(holds.get(KV) === '', 'amelie table: an event in the venue\'s trash loses its button', holds.get(KV));
    await acall('POST', '/admin/venues/' + VA.id + '/trash/' + WT.planId + '/restore', {}, OWN); await settled();
    ok(holds.get(KV) === link(FV), 'amelie table: … and restoring it puts it back', holds.get(KV));
    const KW = newKey(); amelie.set(KW, can('table0000007'));
    await connect(WT.planId, HE, KW); await again(WT.planId, HE); await tick(WT.planId, HE, true);
    ok(holds.get(KV) === '' && holds.get(KW) === link(FV), 'amelie table: (the couple connects their own invitation instead)', [holds.get(KV), holds.get(KW)]);
    await acall('POST', '/venues/' + VA.id + '/weddings/' + WT.planId + '/couple-link', {}, HVC); await settled();
    ok(holds.get(KW) === '', 'amelie table: the venue\'s new couple link takes down what the couple connected');

    // ---- the limit, the lock, a revoked key ----
    const { p: L, h: HL3 } = await dated('Table limits', 30), KL2 = newKey();
    amelie.set(KL2, can('table0000008')); await connect(L.id, HL3, KL2); await again(L.id, HL3); await tick(L.id, HL3, true);
    const FL = (await findPut(L.id, HL3, { on: true })).d.find.key, hourNow = () => Math.floor(Date.now() / 3600000);
    patchRaw('plan:' + L.id, o => { o.amelie.table.hour = hourNow(); o.amelie.table.n = 20; });
    const sentSoFar = tableCalls().length;
    r = await tick(L.id, HL3, false);
    ok(tableCalls().length === sentSoFar && r.d.amelie.table.state === 'removing' && holds.get(KL2) === link(FL), 'amelie table: past 20 writes in an hour the next one waits', r.d);
    patchRaw('plan:' + L.id, o => { o.amelie.table.hour = hourNow() - 1; });
    await again(L.id, HL3);
    ok(tableCalls().length === sentSoFar + 1 && holds.get(KL2) === '', 'amelie table: … and goes once the hour has turned');
    patchRaw('plan:' + L.id, o => { o.weddingDate = athensDay(-2); });
    r = await tick(L.id, HL3, true);
    ok(r.status === 409 && r.d.error === 'not_writable', 'amelie table: a locked plan takes no new tick', r.d);
    ok((await tick(L.id, HL3, false)).status === 200, 'amelie table: … but unticking is never refused');
    patchRaw('plan:' + L.id, o => { o.weddingDate = athensDay(30); });
    amelie.delete(KL2); r = await again(L.id, HL3);
    ok(r.status === 404 && (await tick(L.id, HL3, true)).status === 404, 'amelie table: a revoked Amelie link → no tick, nothing sent', r.d);

    const answered = bodies.slice(from), said = logs.slice(fromLog);
    ok(tableCalls().length > 20 && !answered.some(b => b.includes('trapezi.html')) && !said.some(l => l.includes('trapezi.html')), 'amelie table: the finder link goes into no answer and no log line', tableCalls().length);
    delete env.AFTER; up.handler = null;
  }

  // ---- the lock forgets the key (nothing pulls a view-only plan) ----
  patchRaw('plan:' + P.id, o => { o.weddingDate = athensDay(-2); });
  await mod.sweep(env);
  ok(raw('plan:' + P.id).lockedAt && !raw('plan:' + P.id).amelie, 'amelie: when the plan locks after the wedding the Amelie key is dropped');

  // ---- the key never leaves the plan record: not in any answer, log line, plan JSON, history or other row ----
  ok(netCalls === 0, 'amelie: no real network was touched');
  const leaks = [];
  for (const K of KEYS) {
    bodies.forEach((b, i) => { if (b.includes(K)) leaks.push('response #' + i); });
    logs.forEach(l => { if (l.includes(K)) leaks.push('log: ' + l.slice(0, 80)); });
    for (const [k, v] of m) if (v.includes(K)) { const o = JSON.parse(v); if (!k.startsWith('plan:') || !o.amelie || o.amelie.key !== K || JSON.stringify({ ...o, amelie: null }).includes(K)) leaks.push('row ' + k); }
  }
  ok(KEYS.length >= 6 && bodies.length > 100 && leaks.length === 0, 'amelie: no key in any of ' + bodies.length + ' responses, ' + logs.length + ' log lines, or any stored row but its own plan record\'s amelie.key', leaks);
  for (const k of Object.keys(orig)) console[k] = orig[k];
  globalThis.fetch = realFetch; delete env.AMELIE_FETCH;
}
// ---------- 12. «Βρες το τραπέζι σου»: the door-list QR — the only public, unauthenticated read of guest data ----------
// It hands ONE line to a guest who already knows the name they are looking for, and nothing at all to anyone else: never the
// list, never a note, a status, an invitation, a group or an id, and no count but "too many". Nothing typed is stored or
// logged. Every response body and every log line of this section is kept and checked at the end.
{
  const day = athensDay;
  const bodies = [], logs = [], QUERIES = [];
  const hooks = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  const capture = async fn => {   // only what the WORKER prints while it answers — not this file's own ✓ lines
    for (const k of Object.keys(hooks)) console[k] = (...a) => { logs.push(a.map(x => (x && x.stack) || String(x)).join(' ')); hooks[k](...a); };
    try { return await fn(); } finally { for (const k of Object.keys(hooks)) console[k] = hooks[k]; }
  };
  async function fcall(method, url, body, headers = {}) {
    const r = await capture(() => worker.fetch(new Request('http://t' + url, { method, headers: { 'Content-Type': 'application/json', ...NEW, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), env));
    const text = await r.text(); bodies.push({ url, text });
    let d = null; try { d = JSON.parse(text); } catch (e) {}
    return { status: r.status, d, h: r.headers };
  }
  const look = (token, q) => { if (q !== undefined) QUERIES.push(String(q)); return fcall('POST', '/find', { token, q }); };
  const setFind = (id, body, headers) => fcall('PUT', '/plans/' + id + '/find', body, headers);
  const names = m => (m || []).map(x => x.name);

  // ---- a wedding of 316 guests: 300 who all share a word, and the handful the checks are about ----
  const TABLES = Array.from({ length: 30 }, (_, i) => ({ id: 't' + (i + 1), shape: 'round', x: 100 + i * 20, y: 100, label: String(i + 1), capacity: 10, seats: Array(10).fill(null) }));
  const guests = {};
  const extra = { status: 'confirmed', note: 'Αλλεργία στα θαλασσινά', party: 'Οικογένεια Παππά', group: 'grp1', srcId: 'amelie:zz:1' };
  for (let i = 0; i < 300; i++) guests['gfind_' + i] = { name: 'Καλεσμένος ' + (i + 1) + ' Δοκιμή', ...extra };
  guests['gfind_maria'] = { name: 'ΜΑΡΙΑ ΠΑΠΠΑ', ...extra };
  guests['gfind_maria2'] = { name: 'Μαρία Παππαδοπούλου' };
  guests['gfind_papas'] = { name: 'Ιωάννης Παππάς' };
  guests['gfind_naim'] = { name: 'Ναΐμ Χαλίλ' };
  const LONG = 'Κωνσταντίνος Αλεξανδρόπουλος-Χατζηγεωργίου Τρίτος';   // 49 characters: longer than the 40-character cap
  guests['gfind_long'] = { name: LONG };
  const FIVE = ['Δημητρίου Άλφα', 'Δημητρίου Βήτα', 'Δημητρίου Γάμμα', 'Δημητρίου Δέλτα', 'Δημητρίου Έψιλον'];
  const SIX = ['Νικολάου Άλφα', 'Νικολάου Βήτα', 'Νικολάου Γάμμα', 'Νικολάου Δέλτα', 'Νικολάου Έψιλον', 'Νικολάου Ζήτα'];
  FIVE.forEach((nm, i) => { guests['gfind_five' + i] = { name: nm }; });
  SIX.forEach((nm, i) => { guests['gfind_six' + i] = { name: nm }; });
  const ALL_NAMES = Object.values(guests).map(g => g.name);
  const bigPlan = () => { const p = { ...layout(), tables: JSON.parse(JSON.stringify(TABLES)), guests: JSON.parse(JSON.stringify(guests)) };
    p.tables[11].seats[0] = 'gfind_maria';       // table «12»
    p.tables[0].seats[0] = 'gfind_papas';        // table «1»
    p.tables[4].seats[0] = 'gfind_five0';
    for (let i = 0; i < 120; i++) p.tables[(i % 29) + 1].seats[(i % 9) + 1] = 'gfind_' + i;
    return p; };

  const FP = (await fcall('POST', '/plans', { name: 'Μαρία & Νίκος', plan: layout() }, OWN)).d;
  const HW = { 'X-Edit-Key': FP.editKey }, HR = { 'X-View-Key': FP.readKey };
  const openPlan = d => patchRaw('plan:' + FP.id, o => { o.weddingDate = d; o.retention = { lockAfter: false, keep: true }; o.lockedAt = null; o.plan = bigPlan(); });
  openPlan(day(3));
  ok(Object.keys(raw('plan:' + FP.id).plan.guests).length === 316, 'finder: a wedding of 316 guests on 30 tables');

  // ---- off by default; only a writer is even told it exists ----
  let r = await fcall('GET', '/plans/' + FP.id, undefined, HW);
  ok(r.d.find && r.d.find.on === false && r.d.find.key === null && r.d.find.at === null && r.d.find.rotatedAt === null, 'finder: a writer sees it switched off, with no key yet', r.d.find);
  ok(!('find' in (await fcall('GET', '/plans/' + FP.id, undefined, HR)).d), 'finder: a view key is not even told whether a finder exists');
  ok((await look('MadeUpTokenThatNeverExisted', 'μαρια')).status === 404, 'finder: a made-up token → 404, before anything is switched on');

  // ---- who may switch it on: whoever writes guest names, never a view link ----
  ok((await setFind(FP.id, { on: true })).status === 401, 'finder: no credential → 401');
  ok((await setFind(FP.id, { on: true }, { 'X-Edit-Key': 'wrong-key-entirely' })).status === 403, 'finder: a wrong key → 403');
  r = await setFind(FP.id, { on: true }, HR);
  ok(r.status === 403 && r.d.error === 'read_only', 'finder: a view key is refused the PUT (403 read_only)', r.d);
  ok((await setFind(FP.id, { on: 'yes' }, HW)).status === 400 && (await setFind(FP.id, {}, HW)).status === 400, 'finder: {on} must be a boolean');
  ok(!raw('plan:' + FP.id).find, 'finder: … and none of that stored anything');

  r = await setFind(FP.id, { on: true }, HW);
  const K1 = r.d.find.key;
  ok(r.status === 200 && r.d.find.on === true && /^[A-Za-z0-9]{26}$/.test(K1) && r.d.find.at > 0 && r.d.find.rotatedAt === null, 'finder: the couple switches it on and is given the key to print', r.d.find);
  ok(raw('find:' + K1).id === FP.id && raw('find:' + K1).n === 0, 'finder: the token row points at the plan and starts the day at zero');
  ok(raw('plan:' + FP.id).find.by === 'couple' && raw('plan:' + FP.id).audit.at(-1).what === 'find_on' && raw('plan:' + FP.id).audit.at(-1).who === 'couple', 'finder: the access log says only that it was switched on, and by which role', raw('plan:' + FP.id).audit.at(-1));
  ok(!JSON.stringify(raw('plan:' + FP.id).plan).includes(K1), 'finder: the key lives on the plan record, never in the plan JSON a view link reads');
  ok((await fcall('GET', '/plans/' + FP.id, undefined, HW)).d.find.key === K1 && !('find' in (await fcall('GET', '/plans/' + FP.id, undefined, HR)).d), 'finder: GET hands the key to a writer and nothing at all to a view key');
  ok((await setFind(FP.id, { on: true }, HW)).d.find.key === K1, 'finder: switching it on again keeps the same key (the printed QR goes on working)');
  const auditBefore = JSON.stringify(raw('plan:' + FP.id).audit);
  for (let i = 0; i < 55; i++) await setFind(FP.id, { on: true }, HW);
  ok(JSON.stringify(raw('plan:' + FP.id).audit) === auditBefore, 'finder: 55 of those no-op calls write NOTHING to the access log — a loop must not flush its 50 entries', raw('plan:' + FP.id).audit.length);

  // ---- the lookup a guest makes ----
  r = await look(K1, 'μαρια');
  ok(r.status === 200 && r.d.ok === true && r.d.event === 'Μαρία & Νίκος' && r.d.date === day(3) && r.d.matches.length === 2, 'finder: a guest gets the wedding, its date and their own line', r.d);
  ok(r.d.matches[0].name === 'ΜΑΡΙΑ ΠΑΠΠΑ' && r.d.matches[0].table === '12' && JSON.stringify(Object.keys(r.d.matches[0])) === '["name","table"]', 'finder: the name as displayed and the table label — and those two fields only', r.d.matches[0]);
  ok(r.d.matches[1].name === 'Μαρία Παππαδοπούλου' && r.d.matches[1].table === null, 'finder: a guest with no seat yet gets table:null');
  ok(JSON.stringify(Object.keys(r.d)) === '["ok","event","kind","date","matches"]', 'finder: the answer carries nothing else at all — the event, whether it is a wedding or a baptism, the date, the lines', Object.keys(r.d));
  const accent = await look(K1, 'ΠΑΠΠΆΣ'), plain = await look(K1, 'παππας');
  ok(accent.d.matches.length === 1 && accent.d.matches[0].name === 'Ιωάννης Παππάς' && JSON.stringify(accent.d) === JSON.stringify(plain.d), 'finder: accents, case and the final sigma are all the same name (ΠΑΠΠΆΣ = παππας)');
  ok((await look(K1, 'ναιμ')).d.matches[0].name === 'Ναΐμ Χαλίλ', 'finder: the dialytika too (ναιμ → Ναΐμ)');
  ok(JSON.stringify(names((await look(K1, 'παππα')).d.matches)) === JSON.stringify(['ΜΑΡΙΑ ΠΑΠΠΑ', 'Ιωάννης Παππάς', 'Μαρία Παππαδοπούλου']), 'finder: a word prefix matches every part of a name, best first', names((await look(K1, 'παππα')).d.matches));
  ok(JSON.stringify(names((await look(K1, 'αδοπουλου')).d.matches)) === JSON.stringify(['Μαρία Παππαδοπούλου']), 'finder: a substring in the middle of a word is found too');
  ok((await look(K1, 'δεν υπαρχει τετοιο ονομα')).d.matches.length === 0, 'finder: a name nobody has → an empty list, not an error');

  // ---- what it refuses to be: a list ----
  r = await look(K1, 'δημητριου');
  ok(r.d.matches.length === 5 && r.d.matches.every(x => x.name.startsWith('Δημητρίου')) && !r.d.tooMany, 'finder: five matches are still answered in full');
  r = await look(K1, 'νικολαου');
  ok(r.status === 200 && r.d.tooMany === true && r.d.count === 6 && r.d.event === 'Μαρία & Νίκος' && r.d.date === day(3) && JSON.stringify(Object.keys(r.d)) === '["ok","tooMany","count","event","kind","date"]' && !('matches' in r.d), 'finder: six → «type more of your name», with the count, the event it belongs to and NO names', r.d);
  r = await look(K1, 'δοκιμη');
  ok(r.d.tooMany === true && r.d.count === 300 && !bodies.at(-1).text.includes('Καλεσμένος'), 'finder: a query that matches 300 guests hands over none of them', r.d);
  ok((await look(K1, 'μα')).d.error === 'too_short' && (await look(K1, '  α  ')).d.error === 'too_short' && (await look(K1, '')).status === 400 && (await look(K1, undefined)).status === 400, 'finder: under three characters after trimming → 400 too_short');
  ok((await look(K1, 'μαρ')).d.matches.length === 2, 'finder: three characters is enough');
  ok(names((await look(K1, LONG + ' και κι άλλο')).d.matches).join() === LONG, 'finder: a query longer than 40 characters is cut to 40, not refused');

  // ---- the token never travels in a URL ----
  r = await fcall('POST', '/find?token=' + K1, { q: 'μαρια' });
  ok(r.status === 400 && r.d.error === 'bad_request', 'finder: a token in the query string is refused — it belongs in the fragment and the body', r.d);
  ok((await fcall('GET', '/find?token=' + K1)).status === 405 && (await fcall('PUT', '/find', { token: K1, q: 'μαρια' })).status === 405, 'finder: only POST');
  for (const t of ['', 'short', K1 + '!', K1.slice(0, 21), 'x'.repeat(65), 12345, null]) ok((await look(t, 'μαρια')).status === 404, 'finder: a token of the wrong shape → 404, like any unknown one (' + JSON.stringify(t) + ')');

  // ---- the window: 00:00 Athens seven days before → 23:59 Athens two days after ----
  // «closed» carries the event's kind as well, so the page can say «πριν τον γάμο» or «πριν τη βάπτιση» — and nothing else.
  const closedAt = async d => { openPlan(d); const x = await look(K1, 'μαρια'); return x.status === 403 && x.d.error === 'closed' && x.d.kind === 'wedding' && JSON.stringify(Object.keys(x.d)) === '["error","kind"]'; };
  const openAt = async d => { openPlan(d); const x = await look(K1, 'μαρια'); return x.status === 200 && x.d.matches.length === 2; };
  ok(await closedAt(day(8)), 'finder: eight days before the wedding → 403 closed');
  ok(await openAt(day(7)), 'finder: seven days before → open');
  ok(await openAt(day(0)), 'finder: the day of the wedding → open');
  ok(await openAt(day(-2)), 'finder: two days after → still open (the door list is the last thing anyone needs)');
  ok(await closedAt(day(-3)), 'finder: three days after → closed');
  patchRaw('plan:' + FP.id, o => { o.weddingDate = null; });
  r = await look(K1, 'μαρια');
  ok(r.status === 403 && r.d.error === 'closed', 'finder: a plan with no wedding date has no window at all');
  r = await setFind(FP.id, { on: true }, HW);
  ok(r.status === 409 && r.d.error === 'no_date', 'finder: … and cannot be switched on: 409 no_date', r.d);
  ok((await setFind(FP.id, { on: false }, HW)).status === 200, 'finder: switching it OFF never needs a date');
  openPlan(day(2)); await setFind(FP.id, { on: true }, HW);

  // ---- the window survives the lock, and every check here runs on the PRODUCT DEFAULT retention ----
  // The default locks a plan at 00:00 the day after the wedding — while the reception is still going and the last guests
  // are still looking for their table. The door list is a read, not an edit: it answers to the end of its window.
  const shipPlan = d => patchRaw('plan:' + FP.id, o => { o.weddingDate = d; o.retention = null; o.lockedAt = null; o.plan = bigPlan(); });
  shipPlan(day(-1));
  ok((await fcall('GET', '/plans/' + FP.id, undefined, HW)).d.life.locked === true, 'finder: the day after the wedding the default retention has locked the plan');
  r = await look(K1, 'μαρια');
  ok(r.status === 200 && r.d.matches.length === 2, 'finder: … and the door list still answers — the QR outlives the lock, not the other way round', r.d);
  shipPlan(day(-2));
  ok((await look(K1, 'μαρια')).status === 200, 'finder: two days after, locked and on the default retention → still open');
  shipPlan(day(-3));
  ok((await look(K1, 'μαρια')).status === 403, 'finder: three days after → closed, default retention and all');
  shipPlan(day(-1));
  r = await setFind(FP.id, { on: true }, HW);
  ok(r.status === 403 && r.d.error === 'locked', 'finder: a locked plan takes no NEW door list', r.d);
  r = await setFind(FP.id, { on: false }, HW);
  ok(r.status === 200 && r.d.find.on === false && (await look(K1, 'μαρια')).status === 404, 'finder: … but switching the running one off is never refused — the stop button is not locked away', r.d.find);
  openPlan(day(2)); await setFind(FP.id, { on: true }, HW);

  // ---- rotation: the old QR stops working the moment a new one is printed ----
  r = await setFind(FP.id, { on: true, rotate: true }, HW);
  const K2 = r.d.find.key;
  ok(r.status === 200 && K2 !== K1 && /^[A-Za-z0-9]{26}$/.test(K2) && r.d.find.rotatedAt > 0, 'finder: rotating mints a new key', r.d.find);
  ok((await look(K1, 'μαρια')).status === 404 && !m.has('find:' + K1), 'finder: every QR printed with the old key stops working, and its row is gone');
  ok((await look(K2, 'μαρια')).d.matches.length === 2, 'finder: the new key works');
  ok(raw('plan:' + FP.id).audit.at(-1).what === 'find_rotated', 'finder: the rotation is in the access log');

  // ---- switched off: exactly the same answer as a token that never existed ----
  r = await setFind(FP.id, { on: false }, HW);
  ok(r.status === 200 && r.d.find.on === false && r.d.find.key === K2, 'finder: switching it off keeps the key (the venue may print it again)');
  const offBody = (await look(K2, 'μαρια')), unknownBody = (await look('ZzUnknownToken0123456789ab', 'μαρια'));
  ok(offBody.status === 404 && JSON.stringify(offBody.d) === JSON.stringify(unknownBody.d) && offBody.d.error === 'not_found', 'finder: a switched-off token and an unknown one are the same 404 — nobody can tell them apart', offBody.d);
  ok(raw('plan:' + FP.id).audit.at(-1).what === 'find_off', 'finder: the log says it was switched off');
  await look(K2, 'μαρια'); const spent = raw('find:' + K2).n;
  r = await setFind(FP.id, { on: true }, HW);
  ok(r.d.find.key === K2 && (await look(K2, 'μαρια')).status === 200 && raw('find:' + K2).n === spent + 1, 'finder: switching it on again revives the same key without clearing the day\'s count');

  // ---- the token\'s own cap: 1,500 lookups a day, kept by the worker itself ----
  patchRaw('find:' + K2, o => { o.day = day(0); o.n = 1500; });
  r = await look(K2, 'μαρια');
  ok(r.status === 429 && r.d.error === 'busy' && r.d.retryAfter > 0 && +r.h.get('Retry-After') === r.d.retryAfter, 'finder: the 1,500th lookup of a day is the last → 429 busy with Retry-After', r.d);
  ok(raw('find:' + K2).n === 1500, 'finder: a refused lookup is not counted again');
  patchRaw('find:' + K2, o => { o.day = day(-1); });
  ok((await look(K2, 'μαρια')).status === 200 && raw('find:' + K2).n === 1, 'finder: the next Athens day starts the count again');

  // ---- support and the venue: whoever may write guest names ----
  r = await fcall('POST', '/plans/' + FP.id + '/support', { hours: 24 }, HW);
  const SKF = (await fcall('GET', '/admin/support', undefined, OWN)).d.requests.find(x => x.key && x.kind === 'couple' && x.name === 'Μαρία & Νίκος').key;
  await setFind(FP.id, { on: false }, { 'X-Support-Key': SKF });
  ok((await setFind(FP.id, { on: true }, { 'X-Support-Key': SKF })).status === 200 && raw('plan:' + FP.id).audit.at(-1).who === 'support' && raw('plan:' + FP.id).audit.at(-1).what === 'find_on', 'finder: support with an open grant may switch it on, and the log names the role', raw('plan:' + FP.id).audit.at(-1));
  const supportBefore = JSON.stringify(raw('plan:' + FP.id).audit);
  for (let i = 0; i < 55; i++) await setFind(FP.id, { on: true }, { 'X-Support-Key': SKF });
  ok(JSON.stringify(raw('plan:' + FP.id).audit) === supportBefore, 'finder: and 55 no-op calls from that support key leave every earlier entry — support cannot loop its own opens out of the log');
  const VF = (await fcall('POST', '/admin/venues', { name: 'Κτήμα QR', license: { type: 'seasonal' } }, OWN)).d;
  const WF = (await fcall('POST', '/venues/' + VF.id + '/weddings', { label: 'Γάμος QR', date: day(4) }, { 'X-Venue-Key': VF.key })).d;
  patchRaw('plan:' + WF.planId, o => { o.plan = bigPlan(); });
  r = await setFind(WF.planId, { on: true }, { 'X-Venue-Key': VF.key });
  const KV = r.d.find.key;
  ok(r.status === 200 && raw('plan:' + WF.planId).find.by === 'venue' && (await look(KV, 'μαρια')).d.event === 'Γάμος QR', 'finder: a venue switches its own wedding\'s finder on');
  ok((await setFind(WF.planId, { on: true }, { 'X-Edit-Key': WF.editKey })).status === 200, 'finder: the couple of a venue wedding may too');
  ok((await look(KV, 'μαρια')).d.matches[0].table === '12' && (await look(KV, 'δοκιμη')).d.count === 300, 'finder: the venue\'s wedding answers exactly like the couple\'s');

  // ---- the key dies with the WINDOW (not with the lock the night before), and with the plan ----
  patchRaw('plan:' + WF.planId, o => { o.weddingDate = day(-1); o.retention = null; });
  await mod.sweep(env);
  ok(raw('plan:' + WF.planId).lockedAt && raw('plan:' + WF.planId).find && m.has('find:' + KV), 'finder: the sweep locks the plan the day after the wedding and leaves the door list standing');
  ok((await look(KV, 'μαρια')).status === 200, 'finder: … so a guest arriving after midnight is still told their table');
  patchRaw('plan:' + WF.planId, o => { o.weddingDate = day(-3); });
  const swept = await mod.sweep(env);
  ok(swept.findEnded >= 1 && !raw('plan:' + WF.planId).find && !m.has('find:' + KV), 'finder: once the window has closed the sweep drops the key and its row', swept);
  ok((await look(KV, 'μαρια')).status === 404, 'finder: … and its QR is an unknown token from then on');
  const K3 = (await setFind(FP.id, { on: true, rotate: true }, HW)).d.find.key;
  ok((await fcall('DELETE', '/plans/' + FP.id, undefined, HW)).status === 200 && !m.has('find:' + K3), 'finder: erasing the plan takes its finder row with it');
  ok((await look(K3, 'μαρια')).status === 404, 'finder: … and that QR is unknown too');
  m.set('find:orphanfindrow000000', JSON.stringify({ id: 'planThatIsLongGone0000', day: day(0), n: 3 }));
  ok((await mod.sweep(env)).find >= 1 && !m.has('find:orphanfindrow000000'), 'finder: the sweep clears a finder row whose plan is gone');

  // ---- one Amelie household is ONE line: an answer for six is one name and «(συνοδός 1…5)» ----
  {
    const house = (tag, name, n) => Object.fromEntries(Array.from({ length: n }, (_, i) => ['gfind_' + tag + i, { name: i ? name + ' (συνοδός ' + i + ')' : name, srcId: 'amelie:zz_' + tag + ':' + (i + 1) }]));
    const people = { ...house('a', 'Γιώργος Παπαδάκης', 6), ...house('b', 'Νίκος Λάμπρου', 4), ...house('c', 'Νίκος Λάμπρου', 2),
      gfind_hand: { name: 'Μαρία Ιωάννου' }, gfind_hand1: { name: 'Μαρία Ιωάννου (συνοδός 1)' }, gfind_alone: { name: 'Νίκος Λάμπρου' }, gfind_word: { name: 'Συνοδός Πέτρου' },
      gfind_l1: { name: 'Άννα Λάμπρου' }, gfind_l2: { name: 'Βασίλης Λάμπρου' }, gfind_l3: { name: 'Γιάννης Λάμπρου' } };
    people.gfind_a1.name = 'Ελένη Σταύρου';   // the couple wrote one companion's own name
    ALL_NAMES.push(...Object.values(people).map(g => g.name));
    const table = (id, label, ...seats) => ({ id, shape: 'round', x: 100 + id * 30, y: 100, label, capacity: 8, seats: [...seats, ...Array(8 - seats.length).fill(null)] });
    const H = (await fcall('POST', '/plans', { name: 'Οικογένειες', plan: layout() }, OWN)).d, HH = { 'X-Edit-Key': H.editKey };
    patchRaw('plan:' + H.id, o => { o.weddingDate = day(1); o.plan = { ...layout(), guests: people, tables: [
      table(1, '7', 'gfind_a0', 'gfind_a2', 'gfind_a3', 'gfind_hand', 'gfind_hand1'), table(2, '10', 'gfind_a4', 'gfind_a5'), table(3, '9', 'gfind_a1'), table(4, '8', 'gfind_b0', 'gfind_b1', 'gfind_b2', 'gfind_b3')] }; });
    const KH = (await setFind(H.id, { on: true }, HH)).d.find.key;
    r = await look(KH, 'παπαδακ');
    ok(r.d.matches.length === 1 && r.d.matches[0].name === 'Γιώργος Παπαδάκης' && r.d.matches[0].table === '7, 10' && JSON.stringify(r.d.matches[0].tables) === '["7","10"]', 'finder: a family of six is found by its name — one line, with both its tables in number order', r.d);
    ok(JSON.stringify((await look(KH, 'γιωργ')).d) === JSON.stringify(r.d), 'finder: … by the first name too');
    r = await look(KH, 'ελενη');
    ok(r.d.matches.length === 1 && r.d.matches[0].name === 'Ελένη Σταύρου' && r.d.matches[0].table === '9' && !('tables' in r.d.matches[0]), 'finder: a companion whose own name was written is found by it, with their own table', r.d);
    r = await look(KH, 'συνοδ');
    ok(r.d.matches.length === 1 && r.d.matches[0].name === 'Συνοδός Πέτρου', 'finder: the word «συνοδός» names no household (it would list them all)', r.d);
    ok((await look(KH, 'συνοδοσ 1')).d.matches.length === 0, 'finder: nor with its number');
    r = await look(KH, 'νικοσ λαμπρου');
    ok(r.d.matches.length === 3 && r.d.matches.every(x => x.name === 'Νίκος Λάμπρου') && r.d.matches.map(x => x.table || '').sort().join() === ',,8', 'finder: two households and a guest with the same name stay three lines', r.d);
    r = await look(KH, 'λαμπρ');
    ok(r.d.tooMany === true && r.d.count === 6, 'finder: «too many» counts households, not their companions', r.d);
    r = await look(KH, 'μαρια ιω');
    ok(r.d.matches.length === 1 && r.d.matches[0].name === 'Μαρία Ιωάννου' && r.d.matches[0].table === '7', 'finder: companions typed by hand count with the name they follow', r.d);
    patchRaw('plan:' + H.id, o => { o.kind = 'company'; o.weddingDate = day(0); });
    const DK = (await fcall('PUT', '/plans/' + H.id + '/door', { on: true }, HH)).d.door.key;
    r = await fcall('POST', '/door', { token: DK, q: 'παπαδακ' });
    ok(r.d.matches.length === 5 && r.d.matches.filter(x => x.name.includes('(συνοδός ')).length === 4, 'door: the list at the entrance still shows each person', r.d.matches);
  }

  // ---- nothing but a name and a table ever left the building ----
  const secrets = ['gfind_', 'Αλλεργία', 'confirmed', 'Οικογένεια Παππά', 'grp1', 'amelie:zz', '"note"', '"status"', '"party"', '"group"', '"srcId"', '"seats"', '"guests"', '"plan"'];
  const spill = [], guestSide = bodies.filter(b => b.url.startsWith('/find'));   // what the public endpoint answered
  guestSide.forEach((b, i) => secrets.forEach(s => { if (b.text.includes(s)) spill.push('answer #' + i + ' — ' + s); }));
  ok(guestSide.length > 40 && spill.length === 0, 'finder: no note, status, invitation, group, id or seat in any of the ' + guestSide.length + ' public answers', spill);
  const keyLeak = bodies.filter(b => b.url.startsWith('/find') && [K1, K2, K3, KV].some(k => b.text.includes(k)));
  ok(keyLeak.length === 0, 'finder: no public answer ever echoes the token back');
  const heard = [];
  for (const line of logs) {
    for (const q of QUERIES) if (q.length >= 3 && line.includes(q)) heard.push('query «' + q + '»');
    for (const nm of ALL_NAMES) if (line.includes(nm)) heard.push('name «' + nm + '»');
  }
  ok(QUERIES.length > 25 && heard.length === 0, 'finder: answering ' + QUERIES.length + ' lookups the worker wrote ' + logs.length + ' log lines — none of them holding a query or any of the 316 names');
}
// ---------- 13. Εργαλεία: the owner's test & support tools ----------
// Four tools behind the owner key: a wedding to play with, one card per customer, the numbers he is asked for on the
// phone, and the guest finder as a guest at the door sees it. Two promises are checked here as hard as the features:
// the delete never touches anything that is not flagged as test, and no card ever carries plan contents or a key.
{
  const day = athensDay;
  const TOOLS = ['/admin/test/data', '/admin/diagnostics', '/admin/lookup?q=zz'];
  const frag = (u, k) => { const m = new RegExp('#' + k + '=([A-Za-z0-9_-]+)').exec(String(u || '')); return m ? m[1] : ''; };
  const hashOf = u => String(u || '').split('#')[1] || '';
  const txt = x => JSON.stringify(x);
  const ids = k => (m.has(k) ? raw(k) : []);

  // ---- nothing in here is reachable without the owner key ----
  let bad = [];
  for (const u of TOOLS) { if ((await call('GET', u)).status !== 403) bad.push('GET ' + u); if ((await call('GET', u, undefined, { 'X-Owner-Key': 'nope' })).status !== 403) bad.push('GET(wrong) ' + u); }
  for (const [mth, u] of [['POST', '/admin/test/wedding'], ['DELETE', '/admin/test/data'], ['POST', '/admin/test/email'], ['POST', '/admin/find-test']]) {
    if ((await call(mth, u, {})).status !== 403) bad.push(mth + ' ' + u);
    if ((await call(mth, u, {}, { 'X-Edit-Key': 'anything' })).status !== 403) bad.push(mth + '(other credential) ' + u);
  }
  ok(bad.length === 0, 'tools: every one of the ' + (TOOLS.length + 4) + ' routes refuses anyone but the owner key (403)', bad);

  // ---- 1. ΔΟΚΙΜΑΣΤΙΚΟΣ ΓΑΜΟΣ ----
  let r = await call('POST', '/admin/test/wedding', {}, OWN);
  const W = r.d && r.d.wedding;
  ok(r.status === 200 && W && W.planId && W.links, 'test wedding: one POST makes a whole wedding', r.d);
  ok(W.name.startsWith('ΔΟΚΙΜΗ — ') && raw('plan:' + W.planId).test === true, 'test wedding: «ΔΟΚΙΜΗ» in the name AND test:true on the record');
  ok(W.weddingDate > day(0) && W.weddingDate < day(7), 'test wedding: the date is a few days away, inside the finder window (' + W.weddingDate + ')');
  ok(W.guests === 60 && W.tables === 9 && W.seated === 56 && W.phase === 'full', 'test wedding: 60 Greek guests on 8 tables + the head table, 4 still unseated, the room open', W);
  const TP = raw('plan:' + W.planId).plan;
  ok(TP.parties.length === 4 && Object.values(TP.guests).filter(g => g.partyId).length === 12 && new Set(Object.values(TP.guests).map(g => g.name)).size === 60,
    'test wedding: four invitations, and all 60 names distinct', { parties: TP.parties.length });
  const TV = raw('venue:' + 'tasdokimi0');
  ok(TV && TV.test === true && TV.name.startsWith('ΔΟΚΙΜΗ') && TV.used === 0 && TV.weddings.length === 1,
    'test wedding: it lives in its own test venue, and costs that venue no quota (used stays 0)', TV && { used: TV.used, n: TV.weddings.length });
  ok((await call('GET', '/admin/venues', undefined, OWN)).d.venues.some(v => v.id === 'tasdokimi0'), 'test wedding: the test venue is listed like any other, flag and all');

  // the four links it hands over must each open what they say they open
  const tEdit = frag(W.links.couple, 'key'), tVenue = frag(W.links.venue, 'vkey'), tView = frag(W.links.view, 'view'), tFind = hashOf(W.links.find);
  ok(W.links.couple.includes('?plan=' + W.planId) && tEdit && tVenue && tView && tFind, 'test wedding: four links — venue, couple, view, guest finder', W.links);
  ok(W.links.find.endsWith('/trapezi.html#' + tFind), 'test wedding: the finder link is the guest page with the key in the fragment');
  ok((await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': tEdit })).d.role === 'couple', 'test wedding: the couple link opens it as the couple');
  ok((await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': tVenue })).d.role === 'venue', 'test wedding: the venue link opens it as the venue');
  ok((await call('GET', '/plans/' + W.planId, undefined, { 'X-View-Key': tView })).d.role === 'viewer', 'test wedding: the view link opens it read-only');
  r = await call('POST', '/find', { token: tFind, q: Object.values(TP.guests)[0].name.split(' ')[0].toLowerCase() });
  ok(r.status === 200 && r.d.ok && r.d.event === W.name, 'test wedding: the guest finder is switched on and answers at the door', r.d);

  // a second one is a second wedding, not a second venue
  const W2 = (await call('POST', '/admin/test/wedding', { days: 1 }, OWN)).d.wedding;
  ok(raw('venue:tasdokimi0').weddings.length === 2 && raw('venue:tasdokimi0').used === 0 && W2.weddingDate === day(1), 'test wedding: a second one joins the same test venue and still costs no quota');

  // what exists — so nothing is ever left behind
  r = await call('GET', '/admin/test/data', undefined, OWN);
  ok(r.status === 200 && r.d.venue && r.d.venue.key && r.d.weddings.length === 2 && !r.d.strays.length, 'test data: the section lists the test venue, its key and both weddings, with no strays', { n: r.d.weddings.length });

  // ---- the flag itself can never be asked for ----
  {
    const FV = (await call('POST', '/admin/venues', { name: 'Κτήμα Ψεύτικο', test: true, license: { type: 'per_wedding', quota: 5 } }, OWN)).d;
    await call('PATCH', '/admin/venues/' + FV.id, { test: true }, OWN);
    const FP = (await call('POST', '/venues/' + FV.id + '/weddings', { label: 'ΔΟΚΙΜΗ — όχι όμως', date: day(5) }, { 'X-Venue-Key': raw('venue:' + FV.id).key })).d;
    ok(raw('venue:' + FV.id).test !== true && raw('plan:' + FP.planId).test !== true,
      'test flag: no body can ask for it — the only sources are the admin tools and the test venue’s own record');
    ok((await call('DELETE', '/admin/test/wedding/' + FP.planId, undefined, OWN)).status === 409, 'test flag: … so a customer wedding named «ΔΟΚΙΜΗ» is still refused');
    await call('DELETE', '/admin/venues/' + FV.id, undefined, OWN);
  }

  // ---- the delete refuses anything that is not flagged as test ----
  const VICTIM = (await call('POST', '/plans', { name: 'Πελάτης, όχι δοκιμή', plan: layout() }, OWN)).d;
  r = await call('DELETE', '/admin/test/wedding/' + VICTIM.id, undefined, OWN);
  ok(r.status === 409 && r.d.error === 'not_test' && m.has('plan:' + VICTIM.id), 'test delete: a customer plan id is refused (409 not_test) and the plan is still there', r.d);
  ok(r.status !== 403, 'test delete: … and NOT with a 403 — in the admin block that means «wrong owner key», and the console signs itself out on one');
  patchRaw('plan:' + VICTIM.id, o => { o.name = 'ΔΟΚΙΜΗ — δεν είμαι δοκιμή'; });   // the NAME is not what the delete trusts
  ok((await call('DELETE', '/admin/test/wedding/' + VICTIM.id, undefined, OWN)).status === 409 && m.has('plan:' + VICTIM.id), 'test delete: «ΔΟΚΙΜΗ» in the name is not enough — only the flag on the record counts');
  ok((await call('DELETE', '/admin/test/wedding/neverExistedAtAll00', undefined, OWN)).status === 404, 'test delete: an unknown id is a 404, and writes nothing');

  // ---- deleting one, then everything ----
  ok((await call('DELETE', '/admin/test/wedding/' + W2.planId, undefined, OWN)).status === 200, 'test delete: a flagged test wedding goes');
  ok(!m.has('plan:' + W2.planId) && !m.has('find:' + hashOf(W2.links.find)) && raw('venue:tasdokimi0').weddings.length === 1,
    'test delete: … with its finder row and its row in the test venue');
  ok((await call('POST', '/find', { token: hashOf(W2.links.find), q: 'μαρια' })).status === 404, 'test delete: … and its QR is an unknown token from then on');
  r = await call('DELETE', '/admin/test/data', undefined, OWN);
  ok(r.status === 200 && r.d.plans === 1 && r.d.venue === true, 'test data: «delete everything» erases the remaining wedding and the test venue', r.d);
  ok(!m.has('plan:' + W.planId) && !m.has('find:' + tFind) && !m.has('venue:tasdokimi0')
    && !ids('venues:index').includes('tasdokimi0'), 'test data: nothing is left behind — plan, history, finder row, venue, index');
  ok(m.has('plan:' + VICTIM.id), 'test data: … and the plan that only LOOKED like a test is untouched');
  r = await call('GET', '/admin/test/data', undefined, OWN);
  ok(r.status === 200 && !r.d.venue && !r.d.weddings.length && !r.d.strays.length, 'test data: and the list says so');
  // a test plan left standing outside the venue is reported, then erased
  m.set('plan:strayTestPlan000000', JSON.stringify({ name: 'ΔΟΚΙΜΗ — ορφανό', test: true, plan: layout(), editKey: 'k', owner: { type: 'couple' }, createdAt: Date.now(), updated: Date.now() }));
  ok((await call('GET', '/admin/test/data', undefined, OWN)).d.strays.some(s => s.planId === 'strayTestPlan000000'), 'test data: a test plan left outside the test venue is listed as a stray');
  ok((await call('DELETE', '/admin/test/data', undefined, OWN)).d.plans === 1 && !m.has('plan:strayTestPlan000000'), 'test data: … and «delete everything» takes it too');

  // ---- the test venue's OWN console: the card hands him its key and invites him to use it ----
  const W3 = (await call('POST', '/admin/test/wedding', {}, OWN)).d.wedding;
  const TVK = raw('venue:tasdokimi0').key;
  const CW = (await call('POST', '/venues/tasdokimi0/weddings', { label: 'Δεύτερος δοκιμαστικός', date: day(4) }, { 'X-Venue-Key': TVK })).d;
  ok(raw('plan:' + CW.planId).test === true && raw('plan:' + CW.planId).name.startsWith('ΔΟΚΙΜΗ — '),
    'test venue: a wedding made from inside the test venue console is flagged and marked too — the flag comes from the venue record, never from the body');
  const CW2 = (await call('POST', '/venues/tasdokimi0/weddings', { label: 'ΔΟΚΙΜΗ — ήδη σημειωμένος', date: day(4) }, { 'X-Venue-Key': TVK })).d;
  ok(raw('plan:' + CW2.planId).name === 'ΔΟΚΙΜΗ — ήδη σημειωμένος', 'test venue: … and the mark is not doubled when he wrote it himself');
  r = await call('GET', '/admin/test/data', undefined, OWN);
  ok(r.d.weddings.length === 3 && !r.d.strays.length, 'test venue: … so it is listed with the others instead of as a stray', { n: r.d.weddings.length });
  ok((await call('DELETE', '/admin/test/wedding/' + CW.planId, undefined, OWN)).status === 200 && !m.has('plan:' + CW.planId),
    'test venue: … and its «Διαγραφή» works, instead of being refused for something it never was');

  // ---- a record that is NOT flagged, sitting in the test venue ----
  const NF = 'notFlaggedInTest0000';
  m.set('plan:' + NF, JSON.stringify({ name: 'Πελάτης κατά λάθος εδώ', plan: layout(), editKey: 'nfEditKeyXXXX', venueKey: 'nfVenueKeyXXXX', readKey: 'nfViewKeyXXXX',
    owner: { type: 'venue', venueId: 'tasdokimi0' }, venueId: 'tasdokimi0', perms: {}, createdAt: Date.now(), updated: Date.now() }));
  patchRaw('venue:tasdokimi0', o => { o.weddings.push({ planId: NF, label: 'Πελάτης κατά λάθος εδώ', createdAt: Date.now(), editKey: 'nfEditKeyXXXX', venueKey: 'nfVenueKeyXXXX' }); });
  r = await call('GET', '/admin/test/data', undefined, OWN);
  ok(!r.d.weddings.some(w => w.planId === NF), 'test data: sitting in the test venue is NOT what makes a record a test — an unflagged plan stays out of the list the UI badges «ΔΟΚΙΜΗ»');
  const stray = r.d.strays.find(x => x.planId === NF);
  ok(stray && stray.what === 'not_flagged' && !txt(r.d).includes('nfEditKeyXXXX') && !txt(r.d).includes('nfViewKeyXXXX'),
    'test data: … it is reported as a stray instead, with none of its keys and no links', stray);
  ok((await call('DELETE', '/admin/test/wedding/' + NF, undefined, OWN)).status === 409 && m.has('plan:' + NF),
    'test data: … its delete is refused, and with the status the console does not read as a wrong owner key');
  r = await call('DELETE', '/admin/test/data', undefined, OWN);
  ok(r.status === 200 && r.d.kept === 1 && r.d.keptIds[0] === NF && r.d.venue === false && r.d.venueKept === true,
    'test data: «delete everything» keeps the test venue when something it refused to delete still lives in it', r.d);
  ok(m.has('plan:' + NF) && m.has('venue:tasdokimi0') && ids('venues:index').includes('tasdokimi0'),
    'test data: … so the plan it spared is never stranded with no venue, no console and no way for him to reach it');
  ok(raw('venue:tasdokimi0').weddings.length === 1 && raw('venue:tasdokimi0').weddings[0].planId === NF,
    'test data: … and the venue keeps no rows pointing at the plans that did go');
  r = await call('GET', '/admin/test/data', undefined, OWN);
  ok(!r.d.weddings.length && r.d.strays.length === 1 && r.d.strays[0].what === 'not_flagged',
    'test data: the list still reports it — «τίποτα δεν έχει μείνει πίσω» is only ever printed when that is true');
  patchRaw('plan:' + NF, o => { o.test = true; });
  r = await call('DELETE', '/admin/test/data', undefined, OWN);
  ok(r.d.plans === 1 && r.d.venue === true && !m.has('venue:tasdokimi0') && !ids('venues:index').includes('tasdokimi0') && !m.has('plan:' + W3.planId),
    'test data: once nothing is left standing in it, the test venue goes with everything else', r.d);

  await call('DELETE', '/plans/' + VICTIM.id, undefined, { 'X-Edit-Key': VICTIM.editKey });

  // ---- 2. ΥΠΟΣΤΗΡΙΞΗ ΠΕΛΑΤΗ ----
  env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: () => true, status: () => ({ sent: 7, failed: 1, queued: 0, lastOkAt: Date.now(), lastError: null, mode: 'smtp', smtp: { host: 'smtp.test', port: 587, auth: true, login: 'ok', at: Date.now(), code: '' } }) };
  const LC = (await call('POST', '/admin/couples', { name: 'Ευανθία & Σωτήρης', email: 'look@up.gr', contact: 'τηλ 69', weddingDate: day(40) }, OWN)).d.couple;
  const LV = (await call('POST', '/admin/venues', { name: 'Κτήμα Αναζήτηση', email: 'look@up.gr', notes: 'μας βρήκε από τη Λάρισα', license: { type: 'seasonal', seasonStart: day(-10), seasonEnd: day(300) } }, OWN)).d;
  const LVK = raw('venue:' + LV.id).key;   // with mail on the API never hands the admin a venue key; the test reads the store
  const LW = (await call('POST', '/venues/' + LV.id + '/weddings', { label: 'Τάκης & Φωφώ', date: day(20) }, { 'X-Venue-Key': LVK })).d;
  ok((await call('GET', '/admin/lookup?q=z', undefined, OWN)).status === 400, 'lookup: one character is refused (400)');
  r = await call('GET', '/admin/lookup?q=' + encodeURIComponent('look@up.gr'), undefined, OWN);
  ok(r.status === 200 && r.d.results.length === 2 && r.d.results.some(x => x.kind === 'couple' && x.id === LC.id) && r.d.results.some(x => x.kind === 'venue' && x.id === LV.id),
    'lookup: one email finds both the couple and the venue that use it', r.d.results.map(x => x.kind));
  const cc = (await call('GET', '/admin/lookup?q=' + encodeURIComponent('ευανθια'), undefined, OWN)).d.results[0];
  ok(cc && cc.kind === 'couple' && cc.couple.name === 'Ευανθία & Σωτήρης', 'lookup: a couple by name, accents and case ignored');
  ok(cc.plan && cc.plan.phase === 'waiting' && cc.plan.opensAt > Date.now() && cc.plan.lockAt > Date.now() && cc.plan.deleteAt > cc.plan.lockAt,
    'lookup: the card says what state it is in — phase, when it opens, when it locks, when it is deleted', cc.plan && { p: cc.plan.phase });
  ok(cc.couple.mailed === true && cc.couple.pendingClaim === true && cc.couple.emailVerified === false && cc.couple.claimedAt === null,
    'lookup: … whether the link was sent, opened, and the address confirmed', cc.couple);
  ok(cc.plan.find.on === false && cc.plan.find.opensAt < cc.plan.lockAt && cc.plan.find.open === false && Array.isArray(cc.plan.audit),
    'lookup: … whether the guest finder is on, when its window is, and the last access-log entries');
  const vv = (await call('GET', '/admin/lookup?q=' + encodeURIComponent('ΑΝΑΖΗΤΗΣΗ'), undefined, OWN)).d.results[0];
  ok(vv && vv.kind === 'venue' && vv.licence.active === true && vv.licence.renewsAt === day(301) && vv.weddings.length === 1 && vv.weddings[0].planId === LW.planId,
    'lookup: a venue by name — subscription active, when it renews, and its weddings', vv && vv.licence);
  ok((await call('GET', '/admin/lookup?q=' + encodeURIComponent('Λάρισα'), undefined, OWN)).d.results.some(x => x.id === LV.id), 'lookup: … and his own private notes are searched too');
  // «Πότε ανανεώνεται;» — answered the way renewSweep decides it, never from the dates alone. A season renews only
  // after a reminder has really gone out, which needs an address, mail on and an active venue.
  {
    const vq = async q => (await call('GET', '/admin/lookup?q=' + encodeURIComponent(q), undefined, OWN)).d.results[0].licence;
    const NV = (await call('POST', '/admin/venues', { name: 'Κτήμα Χωρίς Email', license: { type: 'seasonal', seasonStart: day(-400), seasonEnd: day(-1) } }, OWN)).d;
    let q = await vq('Χωρίς Email');
    ok(q.renewsAt === null && q.next === null && q.renewWhy === 'no_email',
      'lookup: a venue with no email gets the reason it will not renew, not a date for a renewal the server has already ruled out', q);
    await mod.sweep(env);
    ok(raw('venue:' + NV.id).license.renewSkipped === raw('venue:' + NV.id).license.seasonEnd, 'lookup: … and the sweep really does skip it');
    await call('PATCH', '/admin/venues/' + NV.id, { email: 'renew@example.gr' }, OWN);
    q = await vq('Χωρίς Email');
    ok(q.renewsAt === null && q.renewWhy === 'skipped', 'lookup: a season that already ended unrenewed says so, even once an address is added', q);
    ok((await vq(LV.id)).renewsAt === day(301), 'lookup: a venue that will renew still gets its date');
    const keepMail = env.MAIL; delete env.MAIL;
    q = await vq(LV.id);
    ok(q.renewsAt === null && q.next === null && q.renewWhy === 'mail_off', 'lookup: with mail off on the server nothing renews by itself, and the card says that instead of a date', q);
    env.MAIL = keepMail;
    await call('PATCH', '/admin/venues/' + LV.id, { active: false }, OWN);
    ok((await vq(LV.id)).renewWhy === 'inactive', 'lookup: an inactive venue does not renew either');
    await call('PATCH', '/admin/venues/' + LV.id, { active: true }, OWN);
    ok((await vq(LV.id)).renewsAt === day(301) && (await vq(LV.id)).next.start > day(301), 'lookup: … and with everything in place the date and the next season come back');
    await call('DELETE', '/admin/venues/' + NV.id, undefined, OWN);
  }
  // A season is a run of Athens CALENDAR days, like every other date in the lifecycle. It used to be compared against
  // Date.parse(ymd) — UTC midnight, which is 02:00 or 03:00 in Athens — so for the first hours of an Athens day a
  // season that ended yesterday still looked current and one starting today had not started. The clock is pinned to
  // 00:30 Athens here so the check means the same thing at every hour of the real day (it is the window in which the
  // suite itself used to abort).
  {
    const realNow = Date.now;
    const athensMidnightMs = ymd => { const utc = Date.parse(ymd + 'T00:00:00Z');
      const q = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Athens', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        .formatToParts(new Date(utc)).filter(x => x.type !== 'literal').map(x => [x.type, +x.value]));
      return utc - (Date.UTC(q.year, q.month - 1, q.day, q.hour, q.minute) - utc); };
    const justAfterMidnight = athensMidnightMs(day(0)) + 30 * 60000;   // 00:30 Athens today
    const MV = (await call('POST', '/admin/venues', { name: 'Κτήμα Μεσάνυχτα', email: 'midnight@example.gr',
      license: { type: 'seasonal', seasonStart: day(-366), seasonEnd: day(-1) } }, OWN)).d;
    patchRaw('venue:' + MV.id, o => { o.renewReminders = { [day(-1) + ':7']: 1 }; });   // reminded, so it may renew
    try { Date.now = () => justAfterMidnight; await mod.sweep(env); } finally { Date.now = realNow; }
    const ML = raw('venue:' + MV.id).license;
    ok(ML.renewedAt && ML.seasonEnd !== day(-1) && !ML.renewSkipped,
      'licence: a season is over at 00:00 Athens the day after its last day — at 00:30 it has already renewed, not three hours later', ML);
    const gate = (await call('POST', '/admin/venues', { name: 'Κτήμα Πρωί',
      license: { type: 'seasonal', seasonStart: day(0), seasonEnd: day(200) } }, OWN)).d;   // no email: with mail on the API would not hand back the key
    let made;
    try { Date.now = () => justAfterMidnight;
      made = await call('POST', '/venues/' + gate.id + '/weddings', { label: 'Μεσάνυχτα', date: day(30) }, { 'X-Venue-Key': gate.key });
    } finally { Date.now = realNow; }
    ok(made.status === 200, 'licence: … and a season that starts today has started at 00:30, not at 03:00', made.d);
    await call('DELETE', '/admin/venues/' + MV.id, undefined, OWN);
    await call('DELETE', '/admin/venues/' + gate.id, undefined, OWN);
  }
  r = await call('GET', '/admin/lookup?q=' + LW.planId, undefined, OWN);
  ok(r.d.results.length === 1 && r.d.results[0].kind === 'venue' && r.d.results[0].focus === LW.planId, 'lookup: a plan id lands on the card of whoever owns it');
  r = await call('GET', '/admin/lookup?q=' + encodeURIComponent('https://takeaseat.gr/seating-planner-el.html?plan=' + LW.planId + '#key=xxx'), undefined, OWN);
  ok(r.d.results.length === 1 && r.d.results[0].focus === LW.planId, 'lookup: a pasted planner link does too');
  ok((await call('GET', '/admin/lookup?q=' + encodeURIComponent('δενυπάρχεικανείς'), undefined, OWN)).d.results.length === 0, 'lookup: and nothing matching is an empty answer, not an error');

  // ---- the promise: the admin cannot read a plan, and the cards keep it that way ----
  patchRaw('plan:' + LW.planId, o => { o.plan = { ...layout(), guests: { gx: { name: 'Περσεφόνη Μυστικού', note: 'Αλλεργία' } } }; });
  await call('PUT', '/plans/' + LW.planId + '/find', { on: true }, { 'X-Venue-Key': LVK });
  const FKEY = raw('plan:' + LW.planId).find.key;
  const LWP = raw('plan:' + LW.planId);
  const cards = txt((await call('GET', '/admin/lookup?q=' + LW.planId, undefined, OWN)).d);
  const leaks = ['Περσεφόνη', 'Αλλεργία', FKEY, LWP.editKey, LWP.venueKey, LWP.readKey, LVK, '"guests"', '"tables"', '"seats"'].filter(x => cards.includes(x));
  ok(leaks.length === 0, 'lookup: the card carries no guest, no table, no count of either — and no key, finder key included', leaks);
  ok((await call('GET', '/plans/' + LW.planId, undefined, OWN)).status === 401, 'lookup: and the owner key still opens no plan at all (401)');

  // ---- 3. ΔΙΑΓΝΩΣΤΙΚΑ ----
  env.HOST_INFO = () => ({ version: '1.0.0', commit: 'abc1234def', builtAt: '2026-10-03T00:00:00Z', startedAt: Date.now() - 60000, node: 'v22', kv: 'memory', pdf: false, rss: 1, rate: { rows: 2, live: 2, clients: 1, buckets: [{ kind: 'write', limit: 120, keys: 1, hits: 3, worst: 3, atLimit: 0 }] } });
  await mod.sweep(env);
  r = await call('GET', '/admin/diagnostics', undefined, OWN);
  const D = r.d;
  ok(r.status === 200 && D.mail.enabled === true && D.mail.smtp.login === 'ok' && D.mail.sent === 7, 'diagnostics: mail is on and the SMTP login state comes through', D.mail);
  ok(D.host.commit === 'abc1234def' && D.host.version === '1.0.0' && D.host.rate.buckets[0].kind === 'write', 'diagnostics: version, commit and the current rate-limit pressure');
  ok(D.sweep && D.sweep.at > 0 && D.sweep.out && typeof D.sweep.ms === 'number', 'diagnostics: when the hourly sweep last ran and what it did', D.sweep);
  ok(D.counts.plans > 0 && D.counts.couples > 0 && D.counts.venues > 0 && D.counts.findersOn >= 1 && D.counts.testPlans === 0,
    'diagnostics: how many venues, couples, plans and live finders exist', D.counts);
  ok(typeof D.counts.lockIn7 === 'number' && typeof D.counts.deleteIn7 === 'number' && D.retention.keepDays >= 0,
    'diagnostics: how many plans lock or are deleted in the next 7 days');
  {
    const before = D.counts.lockIn7;
    const SOON = (await call('POST', '/admin/couples', { name: 'Κλειδώνει', weddingDate: day(2), startNow: true }, OWN)).d.couple;
    ok((await call('GET', '/admin/diagnostics', undefined, OWN)).d.counts.lockIn7 === before + 1, 'diagnostics: … and a wedding two days away really moves that number');
    await call('DELETE', '/admin/couples/' + SOON.id, undefined, OWN);
  }
  ok((await call('GET', '/admin/diagnostics', undefined, OWN)).d.counts.findersOn >= 1 && !txt(D).includes(FKEY), 'diagnostics: counts the live finders without naming one');
  {
    // Every test wedding is born with its finder on and a date three days out, so a few presses of the button would
    // otherwise make «QR ανοιχτά», «QR που απαντούν» and «κλειδώνουν» read almost entirely as his own playground.
    const b4 = (await call('GET', '/admin/diagnostics', undefined, OWN)).d.counts;
    await call('POST', '/admin/test/wedding', {}, OWN);
    await call('POST', '/admin/test/wedding', {}, OWN);
    const af = (await call('GET', '/admin/diagnostics', undefined, OWN)).d.counts;
    const moved = ['venues', 'couples', 'plans', 'findersOn', 'findersOpen', 'locked', 'noDate', 'lockIn7', 'deleteIn7', 'inTrash', 'support'].filter(k => af[k] !== b4[k]);
    ok(moved.length === 0, 'diagnostics: two test weddings move none of the numbers he is asked for on the phone', { moved, b4, af });
    ok(af.testPlans === b4.testPlans + 2 && af.testFinders === b4.testFinders + 2 && af.testVenues === 1,
      'diagnostics: … they move only the test counters, which have tiles of their own', af);
    await call('DELETE', '/admin/test/data', undefined, OWN);
    ok((await call('GET', '/admin/diagnostics', undefined, OWN)).d.counts.plans === b4.plans, 'diagnostics: … and clearing them leaves the customers’ numbers exactly where they were');
  }

  // δοκιμαστικό email
  const sentMail = [];
  env.MAIL = { enabled: true, from: 'x', send: msg => { sentMail.push(msg); return true; }, status: () => ({}) };
  ok((await call('POST', '/admin/test/email', { email: 'not an address' }, OWN)).status === 400, 'test email: a malformed address is refused (400)');
  r = await call('POST', '/admin/test/email', { email: 'Andreas@Example.GR ', lang: 'el' }, OWN);
  ok(r.status === 200 && r.d.to === 'an***@example.gr' && sentMail.length === 1 && /takeaseat/i.test(sentMail[0].text), 'test email: one real message goes out, and the answer masks the address', r.d);
  ok(sentMail[0].to === 'andreas@example.gr' && /Δοκιμαστικό/.test(sentMail[0].subject), 'test email: in the language asked for, to the address he typed', sentMail[0]);
  await call('POST', '/admin/test/email', { email: 'andreas@example.gr' }, OWN);
  await call('POST', '/admin/test/email', { email: 'andreas@example.gr' }, OWN);
  ok((await call('POST', '/admin/test/email', { email: 'andreas@example.gr' }, OWN)).status === 429, 'test email: the fourth one in an hour to the same address is refused — an admin mailbox is not a bullhorn');
  delete env.MAIL;
  ok((await call('POST', '/admin/test/email', { email: 'andreas@example.gr' }, OWN)).status === 503, 'test email: with mail off it says so (503) instead of pretending');
  ok((await call('GET', '/admin/diagnostics', undefined, OWN)).d.mail.enabled === false, 'diagnostics: … and the diagnostics agree');

  // ---- 4. ΔΟΚΙΜΗ «ΒΡΕΣ ΤΟ ΤΡΑΠΕΖΙ ΣΟΥ» ----
  const probe = (link, q) => call('POST', '/admin/find-test', { link, q }, OWN);
  patchRaw('plan:' + LW.planId, o => { o.weddingDate = day(1); o.plan = { ...layout(), tables: [{ id: 1, shape: 'round', x: 1, y: 1, label: '7', capacity: 2, seats: ['ga', null] }],
    guests: { ga: { name: 'Περσεφόνη Μυστικού' }, gb: { name: 'Περικλής Μυστικού' }, gc: { name: 'Πέτρος Νικολάου' } } }; });
  r = await probe('https://takeaseat.gr/trapezi.html#' + FKEY, 'περσεφ');
  ok(r.status === 200 && r.d.status === 200 && r.d.guest.matches[0].name === 'Περσεφόνη Μυστικού' && r.d.guest.matches[0].table === '7' && r.d.why === 'match',
    'finder test: a pasted link and a name give exactly the line the guest at the door gets', r.d.guest);
  ok((await probe(FKEY, 'περσεφ')).d.guest.matches[0].table === '7', 'finder test: the bare key works as well as the link');
  ok(raw('find:' + FKEY).n === 0, 'finder test: … and it spends none of the token\'s 1,500 a day — a customer\'s guests keep their budget');
  ok((await call('POST', '/find', { token: FKEY, q: 'περσεφ' })).d.matches[0].table === '7' && raw('find:' + FKEY).n === 1, 'finder test: a real guest, through the public route, is counted as before');
  r = await probe(FKEY, 'μυστικου');
  ok(r.d.status === 200 && r.d.guest.tooMany === undefined && r.d.guest.matches.length === 2 && r.d.why === 'match', 'finder test: two matches are two lines');
  patchRaw('plan:' + LW.planId, o => { for (let i = 0; i < 9; i++) o.plan.guests['gm' + i] = { name: 'Μυστικού Αριθμός ' + i }; });
  r = await probe(FKEY, 'μυστικου');
  ok(r.d.status === 200 && r.d.guest.tooMany === true && r.d.guest.count === 11 && !r.d.guest.matches && r.d.why === 'too_many',
    'finder test: «too many» shows him the count and no names, exactly as the door page does', r.d.guest);
  ok((await probe(FKEY, 'μυ')).d.status === 400 && (await probe(FKEY, 'μυ')).d.why === 'too_short', 'finder test: under three letters is the same 400 the page gets');
  ok((await probe('https://takeaseat.gr/trapezi.html#' + 'z'.repeat(26), 'περσεφ')).d.status === 404, 'finder test: an unknown key is a 404 — the same answer a stranger gets');
  r = await probe('όχι σύνδεσμος', 'περσεφ');
  ok(r.d.status === 404 && r.d.why === 'bad_token', 'finder test: something that is not a link at all is told so, without a lookup');
  // the window: too early, then too late
  patchRaw('plan:' + LW.planId, o => { o.weddingDate = day(20); });
  r = await probe(FKEY, 'περσεφ');
  ok(r.d.status === 403 && r.d.why === 'too_early' && r.d.window.open === false && r.d.window.opensAt > Date.now() && r.d.guest.error === 'closed',
    'finder test: a wedding 20 days out is «closed», and he is told when it opens', r.d.window);
  patchRaw('plan:' + LW.planId, o => { o.weddingDate = day(-5); o.retention = { keep: true, lockAfter: false }; });
  r = await probe(FKEY, 'περσεφ');
  ok(r.d.status === 403 && r.d.why === 'too_late', 'finder test: five days after the wedding it is closed for good');
  patchRaw('plan:' + LW.planId, o => { o.weddingDate = day(1); });
  await call('PUT', '/plans/' + LW.planId + '/find', { on: false }, { 'X-Venue-Key': LVK });
  r = await probe(FKEY, 'περσεφ');
  ok(r.d.status === 404 && r.d.why === 'switched_off', 'finder test: switched off → the guest sees a plain 404, and he sees why');
  await call('PUT', '/plans/' + LW.planId + '/find', { on: true, rotate: true }, { 'X-Venue-Key': LVK });
  ok((await probe(FKEY, 'περσεφ')).d.why === 'unknown_token', 'finder test: after «νέος κωδικός» the old printed QR is an unknown token — the commonest complaint, answered in one paste');
  const NK = raw('plan:' + LW.planId).find.key;
  r = await probe(NK, 'περσεφ');
  ok(r.d.status === 200 && r.d.planId === LW.planId && r.d.window.spentToday === 0, 'finder test: the new key works, and names the plan so the customer card is one click away');
  ok(!txt(r.d).includes(NK), 'finder test: the answer never echoes the key back');
  // ---- «στάλθηκε» has to mean the mail server took it, not «μπήκε στην ουρά» ----
  {
    const queued = [];
    env.MAIL = { enabled: true, from: 'x', send: msg => { queued.push(msg); return true; }, status: () => ({}) };
    const MC = (await call('POST', '/admin/couples', { name: 'Άννα & Πέτρος', email: 'anna@example.gr', weddingDate: day(60) }, OWN)).d.couple;
    const tag = (queued.find(x => x.tag && x.tag.k === 'couple' && x.tag.id === MC.id) || {}).tag;
    ok(MC.mailed === true && tag, 'mail: a claim link is queued carrying the record it belongs to, so its outcome can be written back', queued.map(x => x.tag));
    const cardOf = async () => (await call('GET', '/admin/lookup?q=anna@example.gr', undefined, OWN)).d.results[0].couple;
    ok((await cardOf()).mailFailedAt === null, 'mail: with nothing reported back the card says what it always said');
    ok(await mod.mailOutcome(env, tag, false, 'ESOCKET CONN'), 'mail: a FINAL refusal by the mail server is recorded on the couple (a pending retry is not)');
    let cd = await cardOf();
    ok(cd.mailFailedAt > 0 && cd.mailError === 'ESOCKET CONN' && cd.mailed === true,
      'mail: … so the support card can say «δεν στάλθηκε» instead of contradicting the Διαγνωστικά one card above it', cd);
    await mod.mailOutcome(env, tag, true);
    cd = await cardOf();
    ok(cd.mailFailedAt === null && cd.mailError === null, 'mail: and a later message that does go through clears it again');
    const bad = [{ k: 'plan', id: MC.id }, { k: 'couple', id: 'has/slash' }, { k: 'couple', id: '' }, null];
    let wrote = 0; for (const t of bad) if (await mod.mailOutcome(env, t, false, 'x')) wrote++;
    ok(wrote === 0, 'mail: the write-back only ever touches a couple or a venue, and only by a well-formed id');
    ok((await call('DELETE', '/admin/couples/' + MC.id, undefined, OWN)).status === 200, 'mail: (tidy up)');
    delete env.MAIL;
  }

  // ---- the host's rate-limit pressure: the keys are `<ip>:<bucket>`, and an IPv6 address is full of colons ----
  {
    const t0 = Date.now(), RL = new Map([
      ['2a02:587:1234::5:write', [t0, t0, t0]],
      ['2a02:587:9999::7:write', [t0]],
      ['2a02:587:1234::5:findfail', [t0]],
      ['2a02:587:1234::5:findfail!Zm9vYmFy', [t0]],
      ['::ffff:203.0.113.9:find', [t0]],
      ['127.0.0.1:authfail', [t0, t0]],
    ]);
    const P = ratePressure(RL, t0), by = Object.fromEntries(P.buckets.map(b => [b.kind, b]));
    ok(by.write && by.write.limit === 120 && by.write.worst === 3 && by.find && by.find.limit === 400 && by.findfail && by.findfail.limit === 10
      && by.findtoken && by.findtoken.limit === 1 && by.authfail && by.authfail.limit === 60,
      'rate pressure: the bucket is read from the END of the key, so an IPv6 client keeps its tile name and its ceiling', P.buckets);
    ok(!P.buckets.some(b => !b.limit), 'rate pressure: … and no tile is left with «max —», which is the only state the at-80% warning cannot fire in', P.buckets);
    ok(P.clients === 4 && rateClient('2a02:587:1234::5:write') === '2a02:587:1234::5' && rateClient('2a02:587:1234::5:findfail!Zm9vYmFy') === '2a02:587:1234::5',
      'rate pressure: three IPv6 addresses and one IPv4 count as four clients, not as one shared first hextet', { clients: P.clients });
    ok(ratePressure(new Map(), t0).buckets.length === 0, 'rate pressure: nothing counting is no buckets, not a crash');
  }

  await call('DELETE', '/admin/couples/' + LC.id, undefined, OWN);
  await call('DELETE', '/admin/venues/' + LV.id, undefined, OWN);
  delete env.HOST_INFO;
}

// ---------- 20. the public venue signup: the ΑΦΜ fence, the free year, the limits ----------
{
  const mails = [];
  const keepMail = env.MAIL;
  env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { mails.push(msg); return true; } };
  const got = k => { const v = m.get(k); return v ? JSON.parse(v) : null; };
  const nVenues = () => (got('venues:index') || []).length;
  const last = to => [...mails].reverse().find(x => x.to === to) || null;
  const linkOf = x => (String((x && x.text) || '').match(/#recover=([A-Za-z0-9]+)/) || [])[1] || '';
  const spanDays = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  // An address is allowed three signup mails an hour, like every other address; dropping the row is "an hour later".
  const anHourLater = e => m.delete('rlmail:signup:' + e);
  // Each signup arrives from its own address, or the previous one's three-a-day bucket answers for it.
  let ipN = 0;
  const from = ip => ({ 'X-Real-IP': ip || ('198.51.100.' + (++ipN)) });
  const signup = (body, ip) => call('POST', '/signup/venue', body, from(ip));
  const GOOD = { name: 'Κτήμα Ηλιοβασίλεμα', afm: '094019245', email: 'ilio@example.gr', phone: '2109876543', terms: true, lang: 'el' };

  // -- the ΑΦΜ check digit, before a single row is written -------------------
  for (const bad of ['12345678', '1234567890', '000000000', '094019246', '123456789', '09401924x', 'abcdefghi', ''])
    ok((await signup({ ...GOOD, afm: bad })).d.error === 'bad_afm', 'signup: «' + bad + '» is refused as an ΑΦΜ, in the form and again here');
  ok(nVenues() === (got('venues:index') || []).length && !got('afm:094019246'), 'signup: a malformed ΑΦΜ writes nothing at all');
  const r1 = await signup({ ...GOOD, afm: ' 094-019.245 ' });
  ok(r1.status === 200, 'signup: an ΑΦΜ typed with spaces, dots and dashes is the same ΑΦΜ');
  ok(got('afm:094019245').status === 'pending', 'signup: … and it is only CLAIMED — the free year is not spent yet');
  const sid1 = got('afm:094019245').signupId, vid1 = got('afm:094019245').venueId;
  const first = last('ilio@example.gr');
  ok(first && /#recover=/.test(first.text) && first.subject.includes('κονσόλα'), 'signup: the venue is mailed the SAME setup link the admin flow sends', first && first.subject);
  const V1 = () => got('venue:' + vid1);
  ok(V1().keyPrivate === true && V1().trial.verifiedAt === null && V1().selfSignup === true && V1().afm === '094019245' && V1().phone === '2109876543',
    'signup: the venue exists in the normal shape, as a trial nobody has opened yet');
  ok(V1().license.seasonStart === athensDay(0) && spanDays(V1().license.seasonStart, V1().license.seasonEnd) === 364 && V1().license.autoRenew === false,
    'signup: a 365-day season that never renews itself into a second free year', V1().license);
  ok(JSON.stringify(r1.d) === '{"ok":true}' && !JSON.stringify(r1.d).includes(V1().key), 'signup: the answer is one word and never the key', r1.d);

  // -- the rest of the shape --------------------------------------------------
  ok((await signup({ ...GOOD, afm: '100000003', name: '  ' })).d.error === 'bad_name', 'signup: a venue without a name is refused');
  ok((await signup({ ...GOOD, afm: '100000003', email: 'not-an-email' })).d.error === 'bad_email', 'signup: a malformed email is refused');
  for (const bad of ['', '21098', 'τηλέφωνο', '+30 69 77 35 53 78 12 34'])
    ok((await signup({ ...GOOD, afm: '100000003', phone: bad })).d.error === 'bad_phone', 'signup: «' + bad + '» is refused as a phone');
  ok((await signup({ ...GOOD, afm: '100000003', email: 'x2@example.gr', terms: false })).d.error === 'terms_required', 'signup: the terms have to be accepted');
  ok(!got('afm:100000003'), 'signup: … and none of those refusals claimed the ΑΦΜ either');

  // -- one pending signup per ΑΦΜ: the link is re-sent, no second venue -------
  const venuesBefore = nVenues();
  let before = mails.length;
  ok((await signup({ ...GOOD, email: 'someone-else@example.gr' })).status === 200, 'signup: the same ΑΦΜ again answers exactly the same ok');
  ok(nVenues() === venuesBefore, 'signup: … and makes no second venue');
  ok(mails.length === before + 2 && mails[mails.length - 2].to === 'ilio@example.gr' && /#recover=/.test(mails[mails.length - 2].text),
    'signup: … the link is re-sent to the address that registered, never to the one just typed in', mails[mails.length - 2] && mails[mails.length - 2].to);
  { const a = last('someone-else@example.gr');   // silence was the old answer, and it left a real business with nothing to act on
    ok(a && !/#recover=/.test(a.text) && !/094019245/.test(a.text) && !/Ηλιοβασίλεμα/.test(a.text),
      'signup: … the address that asked gets a bare acknowledgement: no link, no ΑΦΜ, no venue name', a && a.subject); }
  ok(got('signup:' + sid1).resent >= 1 && got('signup:' + sid1).resentAt > 0, 'signup: the re-send is counted, so the admin list shows it');

  // -- opening the link: the key is set, the address is proved, the year spent -
  const tok = linkOf(last('ilio@example.gr'));
  const opened = await call('POST', '/recover/venue', { token: tok, secret: 'iliovasilema2026' });
  ok(opened.status === 200 && opened.d.key && opened.d.venueId === vid1, 'signup: the setup link is where the venue sets its own key', opened.d);
  const VK1 = { 'X-Venue-Key': opened.d.key };
  ok(got('afm:094019245').status === 'trial' && got('signup:' + sid1).status === 'verified' && !!V1().trial.verifiedAt && V1().emailVerified === true,
    'signup: opening the link IS the email verification — and only now is the free year spent for that ΑΦΜ');
  const con = await call('GET', '/venues/' + vid1, undefined, VK1);
  ok(con.status === 200 && con.d.canCreate === true && con.d.venue.trial.inForce === true, 'signup: the console opens and knows it is on its free year', con.d && con.d.venue && con.d.venue.trial);

  // -- one free year per ΑΦΜ, ever -------------------------------------------
  before = mails.length;
  const r2 = await signup({ ...GOOD, name: 'Κτήμα Ηλιοβασίλεμα Β', email: 'another@example.gr' });
  ok(r2.status === 200 && JSON.stringify(r2.d) === JSON.stringify(r1.d), 'signup: a second signup on a spent ΑΦΜ answers byte for byte what a brand-new one does', r2.d);
  ok(nVenues() === venuesBefore, 'signup: … and never silently starts a second trial');
  ok(mails.length === before + 2 && mails[mails.length - 2].to === 'ilio@example.gr' && /094019245/.test(mails[mails.length - 2].text),
    'signup: … the business is told in plain Greek, at its own address, that it has already had its free year', mails[mails.length - 2] && mails[mails.length - 2].subject);
  { const a = last('another@example.gr');
    ok(a && a.to === 'another@example.gr' && !/#recover=/.test(a.text) && !/094019245/.test(a.text) && /info@takeaseat\.gr/.test(a.text),
      'signup: … and the address that asked is answered too, with nothing in it but how to reach us', a && a.subject); }

  // -- one signup per address, and the three-mails-an-hour rule still holds ---
  before = mails.length;
  ok((await signup({ ...GOOD, afm: '100000003', email: 'ilio@example.gr' })).status === 200, 'signup: a fresh ΑΦΜ on an address that already runs a console answers the same ok');
  ok(!got('afm:100000003') && nVenues() === venuesBefore, 'signup: … no second console, and no claim on the new ΑΦΜ');
  ok(mails.length === before, 'signup: … and that address has had its three mails this hour, so nothing more goes out');
  anHourLater('ilio@example.gr');
  ok((await signup({ ...GOOD, afm: '100000003', email: 'ilio@example.gr' })).status === 200 && mails.length === before + 1 && /#recover/.test(mails[mails.length - 1].text),
    'signup: an hour later the address is reminded how to get back into the console it already has');

  // -- a second submit on a pending address rewrites nothing -------------------
  // Knowing a venue's email address (it is on the venue's own website) must not be enough to choose that venue's tax
  // number and business name for it, nor to release the ΑΦΜ it really claimed. The branch re-sends the link, period.
  ok((await signup({ name: 'Κτήμα Δρυάδες', afm: '100000003', email: 'dryades@example.gr', phone: '+30 2310 123456', terms: true })).status === 200
    && got('afm:100000003').status === 'pending', 'signup: a second venue, on its own ΑΦΜ and its own address');
  const sid2 = got('afm:100000003').signupId, vid2 = got('afm:100000003').venueId;
  const beforeDr = mails.length;
  ok((await signup({ name: 'ΧΑΚΑΡΙΣΜΕΝΟ', afm: '111111114', email: 'dryades@example.gr', phone: '2100000000', terms: true })).status === 200,
    'signup: a stranger who knows that address submits another ΑΦΜ under it — the same ok as everything else');
  ok(got('afm:100000003') && got('afm:100000003').signupId === sid2 && !got('afm:111111114'),
    'signup: … the pending claim does not move, and the ΑΦΜ he typed is not claimed for him');
  ok(got('venue:' + vid2).afm === '100000003' && got('venue:' + vid2).name === 'Κτήμα Δρυάδες'
    && got('signup:' + sid2).afm === '100000003' && got('signup:' + sid2).name === 'Κτήμα Δρυάδες' && got('venue:' + vid2).phone === '+30 2310 123456',
    'signup: … and nothing on the pending record is rewritten by an unauthenticated request', got('venue:' + vid2).afm + ' / ' + got('venue:' + vid2).name);
  ok(mails.length === beforeDr + 1 && last('dryades@example.gr') && /#recover=/.test(last('dryades@example.gr').text),
    'signup: … what it does do is send the same setup link to the address on file, again');

  // -- the free year is judged on the WEDDING DATE ---------------------------
  const inside = await call('POST', '/venues/' + vid1 + '/weddings', { label: 'Μέσα στη χρονιά', date: athensDay(200) }, VK1);
  ok(inside.status === 200, 'trial: a wedding dated inside the free year is created', inside.d);
  const outside = await call('POST', '/venues/' + vid1 + '/weddings', { label: 'Του χρόνου', date: athensDay(400) }, VK1);
  ok(outside.status === 403 && outside.d.error === 'after_trial' && outside.d.until === V1().license.seasonEnd,
    'trial: one dated after it is refused — the year covers weddings that HAPPEN in it, not files opened in it', outside.d);
  ok(V1().weddings.length === 1 && V1().used === 1, 'trial: … and the refused one was never counted');
  // …and the same gate on every route that MOVES a date. Creating inside the year and dragging the wedding out of it
  // was the same bypass in two steps, with a fresh three-change budget per wedding.
  {
    const w1 = V1().weddings[0].planId;
    const out1 = await call('PATCH', '/venues/' + vid1 + '/weddings/' + w1, { date: athensDay(400) }, VK1);
    ok(out1.status === 403 && out1.d.error === 'after_trial' && out1.d.until === V1().license.seasonEnd,
      'trial: a wedding already created cannot be MOVED past the end of the free year', out1.d);
    ok(got('plan:' + w1).weddingDate === athensDay(200) && V1().weddings[0].date === athensDay(200) && (got('plan:' + w1).dateChanges || 0) === 0,
      'trial: … nothing moved, and the refusal did not spend one of the three changes');
    const out2 = await call('POST', '/plans/' + w1 + '/date', { date: athensDay(400) }, VK1);
    ok(out2.status === 403 && out2.d.error === 'after_trial', 'trial: … the plan’s own date route is gated too, not only the console’s', out2.d);
    const in1 = await call('PATCH', '/venues/' + vid1 + '/weddings/' + w1, { date: athensDay(210) }, VK1);
    ok(in1.status === 200 && in1.d.date === athensDay(210), 'trial: … while a move that stays inside the year goes through', in1.d);
    ok((await call('POST', '/plans/' + w1 + '/date', { date: athensDay(220) }, VK1)).d.life.weddingDate === athensDay(220),
      'trial: … on both routes');
    patchRaw('plan:' + w1, p => { p.weddingDate = athensDay(200); p.dateChanges = 0; });
    patchRaw('venue:' + vid1, v => { v.weddings[0].date = athensDay(200); });
  }
  ok((await call('POST', '/venues/' + vid1 + '/renewal', { autoRenew: true }, VK1)).d.error === 'on_trial',
    'trial: the venue cannot switch its free year into renewing itself');

  // -- the reminders, 60 / 30 / 7 days out, through the renewal sweep ---------
  const endsIn = d => { patchRaw('venue:' + vid1, v => { v.license.seasonEnd = athensDay(d); v.trial.seasonEnd = athensDay(d); }); return mod.sweep(env); };
  ok((await endsIn(70)).trialReminded === 0, 'trial: 70 days out, nothing is sent');
  ok((await endsIn(55)).trialReminded === 1 && /λήγει στις/.test(last('ilio@example.gr').subject), 'trial: the 60-day reminder goes out', last('ilio@example.gr').subject);
  ok(/δεν διαγράφεται τίποτα/.test(last('ilio@example.gr').text), 'trial: … and it says what the end actually does, which is nothing');
  ok((await mod.sweep(env)).trialReminded === 0, 'trial: … once, not on every hourly sweep');
  ok((await endsIn(25)).trialReminded === 1, 'trial: the 30-day reminder follows');
  ok((await endsIn(5)).trialReminded === 1, 'trial: and the 7-day one');
  ok((await endsIn(-1)).renewed === 0 && !!got('venue:' + vid1), 'trial: the end of a free year renews nothing and deletes nothing');

  // -- the end of the free year -----------------------------------------------
  patchRaw('venue:' + vid1, v => { v.license.seasonEnd = athensDay(-2); v.trial.seasonEnd = athensDay(-2); });
  const planId = V1().weddings[0].planId;
  const after = await call('GET', '/venues/' + vid1, undefined, VK1);
  ok(after.status === 200 && after.d.canCreate === false && after.d.reason === 'after_season', 'trial ends: the console still opens, and says why no new weddings', after.d && after.d.reason);
  ok(after.d.weddings.length === 1 && after.d.weddings[0].label === 'Μέσα στη χρονιά', 'trial ends: the wedding already created is untouched');
  ok((await call('POST', '/venues/' + vid1 + '/weddings', { label: 'Μετά', date: athensDay(30) }, VK1)).d.error === 'after_season', 'trial ends: a new wedding needs a subscription');
  ok((await call('PATCH', '/venues/' + vid1 + '/weddings/' + planId, { date: athensDay(30) }, VK1)).d.error === 'after_trial',
    'trial ends: … and an existing one cannot be re-dated forward into the year nobody paid for either');
  ok((await call('PUT', '/plans/' + planId, { plan: layout(), baseUpdated: got('plan:' + planId).updated }, VK1)).status === 200,
    'trial ends: and the wedding that is already running is still edited as before');

  // -- a signup nobody ever opened expires, and hands the ΑΦΜ back ------------
  patchRaw('signup:' + sid2, s => { s.expiresAt = Date.now() - 1000; });
  ok((await mod.sweep(env)).signupsExpired === 1 && got('signup:' + sid2).status === 'expired', 'signup: one that was never opened expires with its link');
  ok(!got('venue:' + vid2) && !got('afm:100000003'), 'signup: … its venue goes and the ΑΦΜ is free again — a mistyped address costs nobody their free year');
  ok((await signup({ name: 'Κτήμα Δρυάδες', afm: '100000003', email: 'dryades@example.gr', phone: '2310123456', terms: true })).status === 200
    && got('afm:100000003').status === 'pending', 'signup: … so that business can sign itself up again');
  const sid3 = got('afm:100000003').signupId;

  // -- the limits --------------------------------------------------------------
  {
    const ip = '203.0.113.77', tries = [];
    for (let i = 0; i < 4; i++) tries.push(await call('POST', '/signup/venue', { name: 'Σπαμ ' + i, afm: '094019245', email: 'spam' + i + '@example.gr', phone: '2101234567', terms: true }, { 'X-Real-IP': ip }));
    ok(tries.slice(0, 3).every(r => r.status === 200) && tries[3].status === 429 && tries[3].d.error === 'rate_limited',
      'signup: three a day from one address, then 429 — and the counter is in the store, so a restart is not a fresh budget', tries.map(r => r.status));
    ok((await signup({ name: 'Άλλος', afm: '123456783', email: 'other@example.gr', phone: '2101234567', terms: true }, '203.0.113.78')).status === 200,
      'signup: … while the next address still gets through');
    const forged = await call('POST', '/signup/venue', { name: 'Πλαστό', afm: '200000018', email: 'forged@example.gr', phone: '2101234567', terms: true },
      { 'X-Real-IP': '203.0.113.79', 'X-Forwarded-For': '203.0.113.77' });
    ok(forged.status === 200, 'signup: the bucket is the address the host measured, not one the caller wrote into X-Forwarded-For');
  }
  {   // the whole pending queue has a ceiling, so a flood cannot fill the database
    const ids = got('signups:index') || [], pad = [];
    for (let i = 0; i < 300; i++) { const k = 'padsignup' + i; m.set('signup:' + k, JSON.stringify({ id: k, status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 86400000 })); pad.push(k); }
    m.set('signups:index', JSON.stringify([...ids, ...pad]));
    const r = await call('POST', '/signup/venue', { name: 'Ουρά', afm: '300000022', email: 'queue@example.gr', phone: '2101234567', terms: true }, from('203.0.113.91'));
    ok(r.status === 503 && r.d.error === 'busy' && !got('afm:300000022'), 'signup: a full pending queue refuses the next one instead of growing', r.d);
    // …but only for the day. A flood used to shut the route for the seven days a pending row lives; the ceiling now
    // counts the last 24 hours, so tomorrow the funnel is open again whatever happened today.
    for (const k of pad) patchRaw('signup:' + k, s => { s.createdAt = Date.now() - 25 * 3600000; });
    const r2b = await call('POST', '/signup/venue', { name: 'Ουρά Β', afm: '300000022', email: 'queue2@example.gr', phone: '2101234567', terms: true }, from('203.0.113.94'));
    ok(r2b.status === 200 && got('afm:300000022'), 'signup: … yesterday’s flood does not close the route today', r2b.d);
    // And he can empty it in one press instead of 300 — only the rows nobody opened, each ΑΦΜ handed back.
    const pruned = await call('POST', '/admin/signups/prune', { hours: 24 }, OWN);
    ok(pruned.status === 200 && pruned.d.dropped === 300, 'signups: «Clear old pending» drops the whole stale queue at once', pruned.d);
    ok(got('signup:' + pad[0]).status === 'expired' && got('afm:300000022') && got('afm:300000022').status === 'pending',
      'signups: … and leaves today’s real signup alone');
    ok((await call('POST', '/admin/signups/prune', { hours: 24 })).status === 403, 'signups: clearing the queue is the owner’s alone');
    m.set('signups:index', JSON.stringify([...ids, ...(got('afm:300000022') ? [got('afm:300000022').signupId] : [])]));
    for (const k of pad) m.delete('signup:' + k);
    await call('DELETE', '/admin/signups/' + got('afm:300000022').signupId, undefined, OWN);
  }
  {
    const keepOff = env.MAIL; delete env.MAIL;
    ok((await signup({ ...GOOD, afm: '300000022', email: 'nomail@example.gr' })).d.error === 'mail_off', 'signup: without mail there is no signup — the link is the whole of it');
    env.MAIL = keepOff;
  }

  // -- what Andreas sees -------------------------------------------------------
  ok((await call('GET', '/admin/signups')).status === 403, 'signups: the list is the owner’s alone');
  const list = (await call('GET', '/admin/signups', undefined, OWN)).d.signups;
  const row1 = list.find(x => x.id === sid1), row3 = list.find(x => x.id === sid3);
  ok(row1 && row1.status === 'verified' && row1.afm === '094019245' && row1.weddingCount === 1 && row1.firstWeddingAt > 0 && row1.trialEndsAt > 0,
    'signups: pending, verified, the free year and the first wedding — what says whether a signup became a customer', row1);
  ok(row3 && row3.status === 'pending' && row3.expiresAt > Date.now(), 'signups: … and a pending one shows how long its link still has');
  ok(list.some(x => x.status === 'expired'), 'signups: an expired one stays in the list for a month, so he can see what happened');
  ok(!JSON.stringify(list).includes('203.0.113') && !JSON.stringify(list).includes('198.51.100'), 'signups: the address a venue signed up from is a rate-limit bucket, never a stored row');
  ok((await call('POST', '/admin/signups/' + sid1 + '/active', { active: false }, OWN)).status === 200 && V1().active === false, 'signups: the owner can switch a console off');
  ok((await call('POST', '/admin/signups/' + sid1 + '/active', { active: true }, OWN)).status === 200 && V1().active === true, 'signups: … and on again');
  ok((await call('POST', '/admin/signups/' + sid1 + '/active', { active: 'yes' }, OWN)).d.error === 'bad_request', 'signups: «active» is a boolean or nothing');
  ok((await call('DELETE', '/admin/signups/' + sid1, undefined, OWN)).status === 200, 'signups: the owner can delete one');
  ok(!got('signup:' + sid1) && !got('venue:' + vid1) && !got('plan:' + planId), 'signups: … the venue and everything in it go with it');
  ok(!got('afm:094019245'), 'signups: … and the ΑΦΜ gets its free year back — deleting is his decision, not bookkeeping');
  ok((await call('DELETE', '/admin/signups/' + sid1, undefined, OWN)).status === 404, 'signups: deleting it twice is a 404, not a crash');

  // -- the one short line to the only person who runs this ---------------------
  m.set('meta:owner', JSON.stringify({ email: 'andreas@example.gr', emailVerified: true, lang: 'el' }));
  before = mails.length;
  ok((await signup({ name: 'Κτήμα Ανεμώνη', afm: '400000037', email: 'anemoni@example.gr', phone: '2117778899', terms: true }, '203.0.113.92')).status === 200, 'signup: one more, this time with the owner reachable');
  const note = last('andreas@example.gr');
  ok(note && note.subject.includes('Κτήμα Ανεμώνη') && /400000037/.test(note.text) && /anemoni@example.gr/.test(note.text) && /2117778899/.test(note.text),
    'signup: Andreas learns about a new venue from one short email, not by noticing a row', note && note.subject);
  ok(mails.length === before + 2, 'signup: … and exactly two messages leave — the venue’s link and his line');
  m.delete('meta:owner');

  // -- the free year starts when the link is opened, not when the form was sent -
  {
    ok((await signup({ name: 'Κτήμα Αργυρό', afm: '600000056', email: 'argyro@example.gr', phone: '2105556677', terms: true }, '203.0.113.95')).status === 200,
      'trial: a signup that will sit unopened for six days');
    const sv = got('afm:600000056').venueId, sid = got('afm:600000056').signupId;
    patchRaw('venue:' + sv, v => { v.license.seasonStart = athensDay(-6); v.license.seasonEnd = athensDay(358);
      v.trial.seasonEnd = athensDay(358); v.trial.startedAt = Date.now() - 6 * 86400000; });   // as if the form had been filled in six days ago
    const k = (await call('POST', '/recover/venue', { token: linkOf(last('argyro@example.gr')), secret: 'argyroargyro26' })).d.key;
    ok(!!k && got('venue:' + sv).license.seasonStart === athensDay(0) && spanDays(got('venue:' + sv).license.seasonStart, got('venue:' + sv).license.seasonEnd) === 364,
      'trial: the 365 days run from the day the link is opened — not from the form, when nothing worked yet', got('venue:' + sv).license);
    ok(got('venue:' + sv).trial.seasonEnd === got('venue:' + sv).license.seasonEnd && got('signup:' + sid).trialEndsAt === got('venue:' + sv).trial.endsAt,
      'trial: … and the licence, the trial marker and the signup row all say the same date', got('venue:' + sv).trial);
    await call('DELETE', '/admin/signups/' + sid, undefined, OWN);
  }

  // -- the queue filling up is the one thing he has to hear about while it happens -
  {
    m.set('meta:owner', JSON.stringify({ email: 'andreas@example.gr', emailVerified: true, lang: 'el' }));
    const ids = got('signups:index') || [], pad = [];
    for (let i = 0; i < 239; i++) { const k = 'floodsignup' + i; m.set('signup:' + k, JSON.stringify({ id: k, status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 86400000 })); pad.push(k); }
    m.set('signups:index', JSON.stringify([...ids, ...pad]));
    m.delete('rlmailday:ownersignup:andreas@example.gr'); m.delete('rlmail:ownersignup:andreas@example.gr');
    before = mails.length;
    ok((await signup({ name: 'Κτήμα Πλημμύρα', afm: '700000060', email: 'flood@example.gr', phone: '2104445566', terms: true }, '203.0.113.96')).status === 200,
      'signup: the 240th of the day still gets through');
    const warn = [...mails].reverse().find(x => x.to === 'andreas@example.gr' && /ουρά εγγραφών/.test(x.subject));
    ok(warn && /\b2[4-9]\d\b/.test(warn.text) && / 300\b/.test(warn.text),
      'signup: … and at 80% of the ceiling Andreas is told, before the funnel closes', warn && warn.subject);
    ok(mails.length === before + 3, 'signup: … on top of the venue’s link and his usual one-liner, not instead of them', mails.length - before);
    m.set('signups:index', JSON.stringify(ids));
    for (const k of pad) m.delete('signup:' + k);
    await call('DELETE', '/admin/signups/' + got('afm:700000060').signupId, undefined, OWN);
    m.delete('meta:owner');
  }

  // -- the owner moves, and then ends, a free year ----------------------------
  {
    ok((await signup({ name: 'Κτήμα Ροδιά', afm: '500000041', email: 'rodia@example.gr', phone: '2102223344', terms: true }, '203.0.113.93')).status === 200, 'trial: one more free year, to move around');
    const sv = got('afm:500000041').venueId;
    const k = (await call('POST', '/recover/venue', { token: linkOf(last('rodia@example.gr')), secret: 'rodiarodia2026' })).d.key;
    const RK = { 'X-Venue-Key': k }, moved = athensDay(430);
    const L0 = got('venue:' + sv).license;
    ok((await call('PATCH', '/admin/venues/' + sv, { license: { type: 'seasonal', seasonStart: L0.seasonStart, seasonEnd: moved, autoRenew: false } }, OWN)).status === 200
      && got('venue:' + sv).trial.seasonEnd === moved,
      'trial: «Edit…» moves the free year with its dates — two more months stay two more FREE months');
    ok((await call('GET', '/venues/' + sv, undefined, RK)).d.venue.trial.inForce === true, 'trial: … the console still says free year, with no renewal switch');
    {
      const row = (await call('GET', '/admin/signups', undefined, OWN)).d.signups.find(x => x.venueId === sv);
      ok(row && row.trialEndsAt === got('venue:' + sv).trial.endsAt && row.season.end === moved,
        'signups: the list reads the free year off the venue, so a date he moved is the date he sees', row && { t: row.trialEndsAt, s: row.season });
    }
    ok((await call('POST', '/venues/' + sv + '/weddings', { label: 'Παράταση', date: athensDay(400) }, RK)).status === 200, 'trial: … and the extra months really do cover a later wedding');
    ok((await call('PATCH', '/admin/venues/' + sv, { trial: false }, OWN)).status === 200 && got('venue:' + sv).trial.seasonEnd === null && !!got('venue:' + sv).trial.verifiedAt,
      'trial: «it is a paid subscription now» drops the marker and keeps when they signed up');
    const nt = await call('GET', '/venues/' + sv, undefined, RK);
    ok(nt.d.venue.trial.inForce === false && nt.d.canCreate === true, 'trial: … after which it is an ordinary season');
    ok((await call('POST', '/venues/' + sv + '/renewal', { autoRenew: true }, RK)).status === 200, 'trial: … and the venue may switch automatic renewal on, like any other subscriber');
  }

  env.MAIL = keepMail;
}


// ================= 20. γάμος ή βάπτιση: one field, and the words that follow it (2026-10-04) =================
// The lifecycle is NOT forked here on purpose: these checks prove the date still drives everything and that only the
// language changes. The one thing they guard hardest is the default — every plan that existed before this field is a
// wedding and must read as one, everywhere, for ever.
{
  const KM = [], KR = [];
  const keepMail = env.MAIL, keepPdf = env.PDF;
  env.MAIL = { enabled: true, from: 'x', send: msg => { KM.push(msg); return true; } };
  env.PDF = { render: async (plan, meta) => { KR.push(meta); return new TextEncoder().encode('%PDF-1.4 fake'); } };
  const kday = n => athensDay(n);

  // ---- a plan written before the field existed ----
  ok(!('kind' in raw('plan:orphanPlan0000000000')), 'kind: the pre-existing plan record really has no kind stored');
  {
    const o = raw('plan:orphanPlan0000000000');
    const g = await call('GET', '/plans/orphanPlan0000000000', undefined, { 'X-Edit-Key': o.editKey });
    ok(g.status === 200 && g.d.kind === 'wedding', 'kind: a plan with no kind reads as a wedding', g.d.kind);
  }

  // ---- a venue holds both kinds at once, from one licence ----
  const VK = (await call('POST', '/admin/venues', { name: 'Κτήμα Δύο Ειδών', license: { type: 'seasonal', seasonStart: kday(-30), seasonEnd: kday(300) } }, OWN)).d;
  const HVK = { 'X-Venue-Key': VK.key };
  const WW = (await call('POST', '/venues/' + VK.id + '/weddings', { label: 'Μαρία & Νίκος', date: kday(40) }, HVK)).d;
  const BB = (await call('POST', '/venues/' + VK.id + '/weddings', { label: 'Βάπτιση Ελένης', date: kday(45), kind: 'baptism' }, HVK)).d;
  ok(WW.kind === 'wedding' && BB.kind === 'baptism', 'kind: the venue console creates a wedding and a baptism from the same licence', { w: WW.kind, b: BB.kind });
  ok(raw('plan:' + WW.planId).kind === 'wedding' && raw('plan:' + BB.planId).kind === 'baptism', 'kind: it is stored on the plan record');
  {
    const junk = (await call('POST', '/venues/' + VK.id + '/weddings', { label: 'Σκουπίδι', date: kday(46), kind: 'συναυλία' }, HVK)).d;
    ok(raw('plan:' + junk.planId).kind === 'wedding', 'kind: anything that is not one of the two kinds is a wedding');
    await call('DELETE', '/venues/' + VK.id + '/weddings/' + junk.planId, undefined, HVK);
  }
  {
    const con = (await call('GET', '/venues/' + VK.id, undefined, HVK)).d;
    const rw = con.weddings.find(x => x.planId === WW.planId), rb = con.weddings.find(x => x.planId === BB.planId);
    ok(rw.kind === 'wedding' && rb.kind === 'baptism', 'kind: the console list says what each row is', { rw: rw.kind, rb: rb.kind });
  }
  // ---- the venue's template is a ROOM, shared by both kinds ----
  // It is drawn once, as a wedding (it has no kind of its own, and it should not have one), and every event the venue
  // creates starts from it — so the words the PLANNER wrote into it have to follow the new event, or a baptism made by
  // a venue that has a template (which is every venue the product pushes to make one) opens with «Νυφικό τραπέζι» and
  // the bride's and the groom's sides, and the planner's own starter never runs to correct it.
  {
    const TV = (await call('POST', '/admin/venues', { name: 'Κτήμα Με Πρότυπο', license: { type: 'seasonal', seasonStart: kday(-30), seasonEnd: kday(300) } }, OWN)).d;
    const HTV = { 'X-Venue-Key': TV.key };
    const TPL = (await call('POST', '/venues/' + TV.id + '/rooms', {}, HTV)).d;
    const room = layout({
      tables: [{ id: 1, shape: 'round', x: 300, y: 400, label: '1', capacity: 8, seats: Array(8).fill(null) },
        { id: 2000, shape: 'head', x: 600, y: 200, label: 'Νυφικό τραπέζι', capacity: 6, seats: Array(6).fill(null) },
        { id: 3, shape: 'round', x: 900, y: 400, label: 'Τραπέζι VIP', capacity: 8, seats: Array(8).fill(null) }],
      groups: [{ id: 'grp1', name: 'Πλευρά νύφης', color: '#e26d8a' }, { id: 'grp2', name: 'Πλευρά γαμπρού', color: '#4a90d9' },
        { id: 'grp3', name: 'Φίλοι', color: '#3aa657' }, { id: 'grp4', name: 'Οικογένεια', color: '#e0a030' }],
      stageMaterial: 'wood',
    });
    ok((await call('PUT', '/plans/' + TPL.planId, { plan: room }, { 'X-Edit-Key': TPL.venueKey })).status === 200, 'kind: the venue draws its room once');
    const from = async (kind) => {
      const e = (await call('POST', '/venues/' + TV.id + '/weddings', { label: kind === 'baptism' ? 'Θοδωρής' : 'Άννα & Πέτρος', date: kday(40), kind }, HTV)).d;
      return raw('plan:' + e.planId).plan;
    };
    const pw = await from('wedding'), pb = await from('baptism');
    ok(pw.tables.find(t => t.shape === 'head').label === 'Νυφικό τραπέζι'
      && pw.groups.map(g => g.name).join('·') === 'Πλευρά νύφης·Πλευρά γαμπρού·Φίλοι·Οικογένεια',
      'kind: a wedding made from the template is word for word what it always was', pw.groups.map(g => g.name));
    ok(pb.tables.find(t => t.shape === 'head').label === 'Τραπέζι της οικογένειας'
      && pb.groups.map(g => g.name).join('·') === 'Πλευρά μητέρας·Πλευρά πατέρα·Νονοί·Φίλοι',
      'kind: … and a baptism made from the same template gets the family table and the godparents, not the bride\'s side',
      { head: pb.tables.find(t => t.shape === 'head').label, groups: pb.groups.map(g => g.name) });
    ok(pb.stageMaterial === 'wood' && pb.tables.find(t => t.label === 'Τραπέζι VIP') && pb.tables.length === 3,
      'kind: … while the room itself — the floor, the tables, and every name the venue typed — is inherited untouched', pb.tables.map(t => t.label));
    // a venue that named its own honour table keeps that name, whichever kind is created from the room
    const room2 = { ...room, tables: room.tables.map(t => t.shape === 'head' ? { ...t, label: 'Τραπέζι τιμής' } : t) };
    await call('PUT', '/plans/' + TPL.planId, { plan: room2, baseUpdated: raw('plan:' + TPL.planId).updated }, { 'X-Edit-Key': TPL.venueKey });
    const pb2 = await from('baptism');
    ok(pb2.tables.find(t => t.shape === 'head').label === 'Τραπέζι τιμής',
      'kind: only a label the planner wrote itself is re-pointed — one the venue typed is never rewritten', pb2.tables.map(t => t.label));
    // The party head table was renamed (2026-10-17): a room that still carries the old word the planner wrote is
    // still planner-written, so it follows the new event like any other starter word (LEGACY_HEADS).
    const room3 = { ...room, tables: room.tables.map(t => t.shape === 'head' ? { ...t, label: 'Τραπέζι της γιορτής' } : t) };
    await call('PUT', '/plans/' + TPL.planId, { plan: room3, baseUpdated: raw('plan:' + TPL.planId).updated }, { 'X-Edit-Key': TPL.venueKey });
    const pw3 = await from('wedding'), pp3 = await from('party');
    ok(pw3.tables.find(t => t.shape === 'head').label === 'Νυφικό τραπέζι',
      'kind: a room still labelled with the old «Τραπέζι της γιορτής» becomes a wedding with «Νυφικό τραπέζι»', pw3.tables.map(t => t.label));
    ok(pp3.tables.find(t => t.shape === 'head').label === 'Κεντρικό τραπέζι',
      'kind: … and a party with today\'s «Κεντρικό τραπέζι»', pp3.tables.map(t => t.label));
    await call('DELETE', '/admin/venues/' + TV.id, undefined, OWN);
  }
  ok((await call('GET', '/plans/' + BB.planId, undefined, { 'X-Edit-Key': BB.editKey })).d.kind === 'baptism', 'kind: the plan GET returns it to the people who open the planner');
  ok((await call('GET', '/plans/' + BB.planId, undefined, { 'X-View-Key': raw('plan:' + BB.planId).readKey })).d.kind === 'baptism', 'kind: a view link is told too — it prints the same lists');

  // ---- the lifecycle is the same shape for both ----
  {
    const lw = (await call('GET', '/plans/' + WW.planId, undefined, { 'X-Edit-Key': WW.editKey })).d.life;
    const lb = (await call('GET', '/plans/' + BB.planId, undefined, { 'X-Edit-Key': BB.editKey })).d.life;
    ok(lw.lockAt - Date.parse(kday(41) + 'T00:00:00Z') === lb.lockAt - Date.parse(kday(46) + 'T00:00:00Z')
      && lw.phase === lb.phase && (lw.deleteAt - lw.lockAt) === (lb.deleteAt - lb.lockAt),
      'kind: a baptism gets the same lock, the same phase and the same retention as a wedding on the same footing', { lw, lb });
  }

  // ---- correcting it: whoever may rename the event ----
  {
    const r1 = await call('PATCH', '/venues/' + VK.id + '/weddings/' + WW.planId, { kind: 'baptism' }, HVK);
    ok(r1.status === 200 && r1.d.kind === 'baptism' && raw('plan:' + WW.planId).kind === 'baptism'
      && raw('venue:' + VK.id).weddings.find(x => x.planId === WW.planId).kind === 'baptism',
      'kind: the venue corrects a wedding entered as the wrong type, in the plan and in its own list', r1.d);
    await call('PATCH', '/venues/' + VK.id + '/weddings/' + WW.planId, { kind: 'wedding' }, HVK);
    ok(raw('plan:' + WW.planId).kind === 'wedding', 'kind: … and back again');
    const dates = raw('plan:' + WW.planId).weddingDate;
    ok(dates === kday(40) && !raw('plan:' + WW.planId).frozenUntil, 'kind: correcting the type touches no date and freezes nothing');
  }
  ok((await call('PUT', '/plans/' + BB.planId, { kind: 'wedding', baseUpdated: raw('plan:' + BB.planId).updated }, { 'X-Venue-Key': VK.key })).status === 200
    && raw('plan:' + BB.planId).kind === 'wedding', 'kind: the planner can correct it too (the venue link renames, so it may)');
  await call('PUT', '/plans/' + BB.planId, { kind: 'baptism', baseUpdated: raw('plan:' + BB.planId).updated }, { 'X-Venue-Key': VK.key });
  ok(raw('plan:' + BB.planId).kind === 'baptism', 'kind: … restored to a baptism');
  {   // support may not rename, so support may not retype
    await call('POST', '/plans/' + BB.planId + '/support', { hours: 24 }, { 'X-Venue-Key': VK.key });
    const sk = (await call('GET', '/admin/support', undefined, OWN)).d.requests.find(x => x.planId === BB.planId).key;
    await call('PUT', '/plans/' + BB.planId, { kind: 'wedding', baseUpdated: raw('plan:' + BB.planId).updated }, { 'X-Support-Key': sk });
    ok(raw('plan:' + BB.planId).kind === 'baptism', 'kind: TakeaSeat support cannot change what the event is');
    await call('DELETE', '/plans/' + BB.planId + '/support', undefined, { 'X-Venue-Key': VK.key });
  }
  {   // the direct customer renames their own event, so the direct customer retypes it — with their edit key alone,
      // carrying no plan, so a correction never uploads a starter layout nobody designed
    const DC = (await call('POST', '/admin/couples', { name: 'Θεοδώρα', weddingDate: kday(18), startNow: true }, OWN)).d.couple;
    const dp = raw('couple:' + DC.id).planId, dk = raw('plan:' + dp).editKey, wasPlan = raw('plan:' + dp).plan;
    const rc = await call('PUT', '/plans/' + dp, { kind: 'baptism' }, { 'X-Edit-Key': dk });
    ok(rc.status === 200 && raw('plan:' + dp).kind === 'baptism',
      'kind: a couple who bought their own plan can correct what the event is, from the planner', rc.d);
    ok(raw('plan:' + dp).plan === wasPlan && raw('plan:' + dp).weddingDate === kday(18) && raw('plan:' + dp).name === 'Θεοδώρα',
      'kind: … and the correction carries nothing else — not the plan, not the date, not the name');
    ok((await call('PUT', '/plans/' + dp, { kind: 'wedding' }, { 'X-Edit-Key': dk })).status === 200 && raw('plan:' + dp).kind === 'wedding',
      'kind: … and back again, as the console does it');
    await call('DELETE', '/admin/couples/' + DC.id, undefined, OWN);
  }
  {   // the planner's own side of that correction: the starter words follow, a word the customer typed does not
    const fs = await import('node:fs');
    const psrc = fs.readFileSync(path.join(root, 'planner.src.html'), 'utf8');
    ok(/function changeEventKind\(/.test(psrc) && /data-kind="/.test(psrc),
      'planner: the planner offers the correction where it offers the rename, so the brief and the product agree');
    // With three kinds a toggle is not enough: the menu has to name each OTHER kind, or the third is unreachable.
    ok(/Object\.keys\(KIND_PFX\)\.filter\(k=>k!==EVK\)/.test(psrc) && !/askKindB|askKindW/.test(psrc),
      'planner: … one entry per kind the event is not, built from the kind map rather than from a pair of strings');
    const fn = psrc.slice(psrc.indexOf('function retypeStarterWords('));
    const body = fn.slice(0, fn.indexOf('\nasync function changeEventKind'));
    ok(/heads\.indexOf\(t\.label\)>=0/.test(body) && /names\.every\(\(n,i\)=>n===S\[i\]\)/.test(body),
      'planner: … and it re-points only an untouched starter — both kinds matched exactly before anything is replaced');
    // a word the planner used to write still counts as planner-written, on both sides, with the same list
    ok(/\.concat\(LEGACY_HEADS\)/.test(body), 'planner: … including a head-table word it no longer writes (LEGACY_HEADS)');
    const wsrc = fs.readFileSync(path.join(root, 'wedding-sync-worker.js'), 'utf8');
    const pl = eval((psrc.match(/const LEGACY_HEADS=(\[[^\]]*\]);/) || [])[1] || 'null');
    const wl = eval((wsrc.match(/const LEGACY_HEADS = (\[.*\]);/) || [])[1] || 'null');
    ok(pl && wl && pl.join('·') === wl[0].join('·') && pl.includes('Τραπέζι της γιορτής'),
      'planner: … and the server keeps the same old Greek words', { pl, wl });
  }

  // ---- the trash keeps it, so a restore comes back as what it was ----
  {
    await call('DELETE', '/venues/' + VK.id + '/weddings/' + BB.planId, undefined, HVK);
    const tr = (await call('GET', '/admin/venues/' + VK.id + '/trash', undefined, OWN)).d.trash.find(t => t.planId === BB.planId);
    ok(tr && tr.kind === 'baptism', 'kind: the trash row remembers it');
    await call('POST', '/admin/venues/' + VK.id + '/trash/' + BB.planId + '/restore', {}, OWN);
    ok(raw('venue:' + VK.id).weddings.find(x => x.planId === BB.planId).kind === 'baptism', 'kind: a restored baptism comes back a baptism');
  }

  // ---- a direct customer buys for a baptism: the same purchase, the same words everywhere ----
  const KB = (await call('POST', '/admin/couples', { name: 'Βάπτιση Αλέξανδρου', email: 'goneis@example.gr', lang: 'el', kind: 'baptism', weddingDate: kday(3), startNow: true }, OWN)).d.couple;
  ok(KB.kind === 'baptism' && raw('plan:' + raw('couple:' + KB.id).planId).kind === 'baptism', 'kind: the admin sells a baptism; the licence and the plan both say so', KB.kind);
  const BPID = raw('couple:' + KB.id).planId, BEK = raw('plan:' + BPID).editKey;
  ok((await call('GET', '/admin/couples', undefined, OWN)).d.couples.find(x => x.id === KB.id).kind === 'baptism', 'kind: the admin list shows it');
  ok((await call('PATCH', '/admin/couples/' + KB.id, { kind: 'wedding' }, OWN)).status === 200 && raw('plan:' + BPID).kind === 'wedding', 'kind: the admin corrects it');
  await call('PATCH', '/admin/couples/' + KB.id, { kind: 'baptism' }, OWN);
  ok(raw('plan:' + BPID).kind === 'baptism', 'kind: … and back');
  // the lookup card the admin reads on the phone
  {
    const lk = (await call('GET', '/admin/lookup?q=' + BPID, undefined, OWN)).d.results[0];
    ok(lk && lk.plan && lk.plan.kind === 'baptism' && lk.couple.kind === 'baptism', 'kind: the support card he reads on the phone says what the event is', lk && lk.plan && lk.plan.kind);
  }
  // an extra plan belongs to the same event, so it is the same kind — never a wedding inside a baptism
  {
    await call('PUT', '/plans/' + BPID, { plan: layout(), baseUpdated: raw('plan:' + BPID).updated }, { 'X-Edit-Key': BEK });
    const ex = await call('POST', '/plans', { name: 'Δεύτερο σχέδιο', parentId: BPID, plan: layout(), kind: 'wedding' }, { 'X-Edit-Key': BEK });
    ok(ex.status === 200 && raw('plan:' + ex.d.id).kind === 'baptism', 'kind: an extra plan follows its event, whatever the body claims', ex.d);
  }

  // ---- the keepsake: a type-aware mail and a type-aware PDF, in all three languages ----
  for (const [lang, subj, wish, word] of [['el', 'αναμνηστικό της βάπτισης', 'Να σας ζήσει', 'βάπτισης'],
                                          ['en', 'keepsake of the christening', 'little one', 'christening'],
                                          ['de', 'Erinnerung an die Taufe', 'Alles Gute für Ihr Kind', 'Taufe']]) {
    const before = KM.length, rb = KR.length;
    const kc = (await call('POST', '/admin/couples', { name: 'Βάπτιση ' + lang, email: 'keep-' + lang + '@example.gr', lang, kind: 'baptism', weddingDate: kday(2), startNow: true }, OWN)).d.couple;
    const pid = raw('couple:' + kc.id).planId;
    patchRaw('plan:' + pid, o => { o.weddingDate = kday(-2); o.plan = layout({ guests: { g1: { name: 'Α' } } }); o.plan.tables[0].seats[0] = 'g1'; });
    await mod.sweep(env);
    const mail = KM.slice(before).find(x => x.attachments);
    ok(mail && mail.subject.includes(subj) && mail.text.includes(wish) && mail.text.includes(word) && !/γάμ|wedding|Hochzeit/.test(mail.text),
      'kind: the ' + lang + ' keepsake mail is the baptism one, and says no «wedding» anywhere', mail && mail.subject);
    const meta = KR.slice(rb).find(x => x.mode === 'keepsake');
    ok(meta && meta.kind === 'baptism' && meta.lang === lang, 'kind: … and the keepsake PDF is rendered as a baptism', meta && { k: meta.kind, l: meta.lang });
  }
  // A company event has its plan, not a keepsake: no wish, no «γιόρτασαν», and the date of the deletion still said.
  for (const [lang, subj, sign, word, none] of [['el', 'τραπεζολόγιο της εκδήλωσης', 'Με εκτίμηση', 'όλοι οι καλεσμένοι', /γιορτ|γιόρτ|γάμ|αναμνηστικ|ευχ/i],
                                                ['en', 'seating plan of your event', 'Kind regards', 'all your guests', /celebrat|wedding|keepsake|wishes/i],
                                                ['de', 'Sitzplan Ihrer Veranstaltung', 'Mit freundlichen Grüßen', 'alle Ihre Gäste', /Feier|gefeiert|Hochzeit|Erinnerung/]]) {
    const before = KM.length, rb = KR.length;
    const kc = (await call('POST', '/admin/couples', { name: 'Εταιρική ' + lang, email: 'keep-co-' + lang + '@example.gr', lang, kind: 'company', weddingDate: kday(2), startNow: true }, OWN)).d.couple;
    const pid = raw('couple:' + kc.id).planId;
    patchRaw('plan:' + pid, o => { o.weddingDate = kday(-2); o.plan = layout({ guests: { g1: { name: 'Α' } } }); o.plan.tables[0].seats[0] = 'g1'; });
    await mod.sweep(env);
    const mail = KM.slice(before).find(x => x.attachments);
    ok(mail && mail.subject.includes(subj) && mail.text.includes(sign) && mail.text.includes(word) && !none.test(mail.subject + ' ' + mail.text),
      'company: the ' + lang + ' mail after the event is the plan for the records, with no wish and no celebration', mail && mail.subject);
    const meta = KR.slice(rb).find(x => x.mode === 'keepsake');
    ok(meta && meta.kind === 'company' && meta.lang === lang, 'company: … and its PDF is rendered as a company event', meta && { k: meta.kind, l: meta.lang });
  }
  {   // the same mail for a wedding is untouched
    const before = KM.length;
    const kw = (await call('POST', '/admin/couples', { name: 'Γάμος ελέγχου', email: 'keep-w@example.gr', lang: 'el', weddingDate: kday(2), startNow: true }, OWN)).d.couple;
    const pid = raw('couple:' + kw.id).planId;
    patchRaw('plan:' + pid, o => { o.weddingDate = kday(-2); o.plan = layout({ guests: { g1: { name: 'Α' } } }); o.plan.tables[0].seats[0] = 'g1'; });
    await mod.sweep(env);
    const mail = KM.slice(before).find(x => x.attachments);
    ok(mail && /του γάμου σας/.test(mail.text) && /κάθε ευτυχία/.test(mail.text) && !/βάπτισ/.test(mail.text),
      'kind: a wedding keepsake is exactly the mail it always was', mail && mail.subject);
  }
  // The two day-after questions: in every keepsake mail, all kinds and languages, and never for a «no» to related mails.
  {
    const fs = await import('node:fs');
    const wsrc = fs.readFileSync(path.join(root, 'wedding-sync-worker.js'), 'utf8');
    const lines = wsrc.split('\n').filter(l => /^\s+(b_|c_|p_)?keepsake(Keep)?: \[/.test(l));
    ok(lines.length === 24 && lines.every(l => (l.match(/\{ask\}/g) || []).length === 1), 'day-after: each of the 24 keepsake mails (4 kinds × 2 × 3 languages) has the questions in one place', lines.length);
    for (const [lang, q, kind] of [['en', 'how did you find TakeaSeat, from 1 to 5?', 'baptism'], ['de', 'Wie hat Ihnen TakeaSeat gefallen, von 1 bis 5?', 'company'], ['el', 'πώς σας φάνηκε το TakeaSeat', 'party']]) {
      const before = KM.length;
      const kc = (await call('POST', '/admin/couples', { name: 'Ερωτήσεις ' + lang, email: 'ask-' + lang + '@example.gr', lang, kind, weddingDate: kday(2), startNow: true }, OWN)).d.couple;
      const pid = raw('couple:' + kc.id).planId;
      patchRaw('plan:' + pid, o => { o.weddingDate = kday(-2); o.plan = layout({ guests: { g1: { name: 'Α' } } }); o.plan.tables[0].seats[0] = 'g1'; });
      await mod.sweep(env);
      const mail = KM.slice(before).find(x => x.attachments);
      ok(mail && mail.text.includes(q) && mail.replyTo === 'info@takeaseat.gr' && !/\{ask\}|\n\n\n/.test(mail.text), 'day-after: the ' + lang + ' ' + kind + ' mail asks the questions in its own language', mail && mail.text);
    }
    const before = KM.length;
    const kn = (await call('POST', '/admin/couples', { name: 'Χωρίς μηνύματα', email: 'ask-no@example.gr', lang: 'el', weddingDate: kday(2), startNow: true }, OWN)).d.couple;
    patchRaw('couple:' + kn.id, o => { o.noMail = true; });
    const pid = raw('couple:' + kn.id).planId;
    patchRaw('plan:' + pid, o => { o.weddingDate = kday(-2); o.plan = layout({ guests: { g1: { name: 'Α' } } }); o.plan.tables[0].seats[0] = 'g1'; });
    await mod.sweep(env);
    const mail = KM.slice(before).find(x => x.attachments);
    ok(mail && /Συγχαρητήρια/.test(mail.text) && !/φάνηκε|γνώμη/.test(mail.text) && !/\{ask\}|\n\n\n/.test(mail.text) && /αρχείο\.\n\nΣας ευχόμαστε/.test(mail.text),
      'day-after: a customer who said no to related mails gets the keepsake without the questions, and no gap where they were', mail && mail.text);
    const pv = fs.readFileSync(path.join(root, 'privacy.html'), 'utf8');
    ok(/δύο σύντομες ερωτήσεις/.test(pv) && /two short questions/.test(pv) && /Η γνώμη σας μετά την εκδήλωση/.test(pv) && /Your opinion after the event/.test(pv),
      'day-after: privacy.html says so, in Greek and English, with its legal basis');
  }
  // the floor-plan PDF of a stored plan carries the kind too
  {
    const rb = KR.length;
    const pw = await worker.fetch(new Request('http://t/plans/' + WW.planId + '/pdf?mode=floor&lang=el', { headers: { ...NEW, 'X-Venue-Key': VK.key } }), env);
    const pb = await worker.fetch(new Request('http://t/plans/' + BB.planId + '/pdf?mode=floor&lang=el', { headers: { ...NEW, 'X-Venue-Key': VK.key } }), env);
    const got = KR.slice(rb);
    ok(pw.status === 200 && pb.status === 200 && got.length === 2 && got[0].kind === 'wedding' && got[1].kind === 'baptism',
      'kind: the floor-plan PDF is rendered as what the event is', { pw: pw.status, pb: pb.status, got: got.map(x => x.kind) });
  }

  // ---- the door list: the guest at the entrance is told which kind of event this is ----
  {
    patchRaw('plan:' + BB.planId, o => { o.weddingDate = kday(3); o.plan = layout({ guests: { gb1: { name: 'Ελένη Παππά' } } }); o.plan.tables[0].seats[0] = 'gb1'; });
    const on = await call('PUT', '/plans/' + BB.planId + '/find', { on: true }, { 'X-Venue-Key': VK.key });
    ok(on.status === 200 && on.d.find && on.d.find.key, 'kind: the door list of a baptism switches on like any other', on.d);
    const tok = on.d.find.key;
    const hit = await call('POST', '/find', { token: tok, q: 'ελενη' });
    ok(hit.status === 200 && hit.d.kind === 'baptism' && hit.d.matches.length === 1, 'kind: an open door list says it is a baptism', hit.d);
    patchRaw('plan:' + BB.planId, o => { o.weddingDate = kday(60); });   // outside the 7-day window
    const shut = await call('POST', '/find', { token: tok, q: 'ελενη' });
    ok(shut.status === 403 && shut.d.error === 'closed' && shut.d.kind === 'baptism', 'kind: … and so does the «closed» answer, which has to name the event to say when it opens', shut.d);
    patchRaw('plan:' + BB.planId, o => { o.weddingDate = kday(3); });
    const hw = await call('PUT', '/plans/' + WW.planId + '/find', { on: true }, { 'X-Venue-Key': VK.key });
    patchRaw('plan:' + WW.planId, o => { o.weddingDate = kday(3); o.plan = layout({ guests: { gw1: { name: 'Νίκος Παππάς' } } }); o.plan.tables[0].seats[0] = 'gw1'; });
    const hitw = await call('POST', '/find', { token: hw.d.find.key, q: 'νικος' });
    ok(hitw.status === 200 && hitw.d.kind === 'wedding', 'kind: a wedding answers «wedding», as it always did');
  }

  // ---- the guided tour: a second quick click on a card not yet redrawn must not move the tour again ----
  // (two clicks on «Επόμενο» before the redraw ran the step past the last one: TypeError reading 'prep', tour stuck on screen)
  {
    const fs = await import('node:fs');
    const src = fs.readFileSync(path.join(root, 'planner.src.html'), 'utf8');
    const a = src.indexOf('function placeTour('), b = src.indexOf('\n}', a), body = src.slice(a, b);
    ok(a > 0 && /const at=tour\.i, stale=\(\)=>!tour\|\|tour\.i!==at;/.test(body), 'planner tour: each card remembers the step it was drawn for');
    ok(/\[data-a="next"\]'\)\.onclick=\(\)=>\{ if\(stale\(\)\) return;/.test(body), 'planner tour: «Επόμενο» on an out-of-date card does nothing');
    ok(/bk\.onclick=\(\)=>\{ if\(stale\(\)\) return;/.test(body), 'planner tour: «Πίσω» on an out-of-date card does nothing');
  }

  // ---- place cards and table cards: two more choices in «Εκτύπωση», printed in the browser ----
  {
    const fs = await import('node:fs');
    const src = fs.readFileSync(path.join(root, 'planner.src.html'), 'utf8');
    const a = src.indexOf('function printCards('), b = src.indexOf('\n}', a), body = src.slice(a, b);
    ok(/name="pmode" value="cards"/.test(src) && /name="pmode" value="tcards"/.test(src), 'print cards: the print dialog offers place cards and table cards');
    ok(/if\(v==="cards"\|\|v==="tcards"\)\{ pdfChoice=v;[^\n]*printCards\(v\); return; \}/.test(src), 'print cards: chosen for the visit, never remembered as the default list');
    ok(!/"cards"|"tcards"/.test(/function printListMode[^\n]*/.exec(src)[0]), 'print cards: not one of the door lists state.printMode may hold');
    ok(a > 0 && /gStatus\(gid\)!=="cut"/.test(body), 'print cards: a cancelled guest gets no place card');
    ok(/i\+=6\) sheets\.push\(list\.slice\(i,i\+6\)\)/.test(body), 'print cards: six place cards to a sheet');
    ok(!/printBrand|qrSvg/.test(body.slice(0, body.indexOf('} else {'))), 'print cards: no credit and no QR on a place card');
    ok(/printBrandOn\(\)\?/.test(body.slice(body.indexOf('} else {'))), 'print cards: the credit on a table card follows the print switch');
    ok(/remove\("haspqr","pposter","pmeasure"\)/.test(body) && /remove\("pposter","pcards"\)/.test(src), 'print cards: neither layout leaks into the next print');
    // Each sheet must fit A4 and Letter at 20 mm margins (170 × 228 mm at most): 2 × 85 mm by 3 × 76 mm, and 170 × 228.
    ok(/grid-template-columns:85mm 85mm; grid-auto-rows:76mm; width:170mm/.test(src) && /\.ptc\{ width:170mm; height:228mm;/.test(src), 'print cards: every sheet fits A4 and Letter');
    const da = src.indexOf('const T_ALL='), db = src.indexOf('const T=T_ALL[LANG]');
    const T_ALL = new Function('return (' + src.slice(da + 'const T_ALL='.length, db).trim().replace(/;$/, '') + ')')();
    const keys = ['pmCards', 'pmTCards', 'pcTable', 'pcWord', 'pcNone', 'pcNoTables'];
    ok(['el', 'en', 'de'].every(l => keys.every(k => typeof T_ALL[l][k] === 'string' && T_ALL[l][k].length)), 'print cards: every new word exists in el, en and de');
    ok(['el', 'en', 'de'].every(l => T_ALL[l].pcTable.includes('{t}')), 'print cards: «Τραπέζι {t}» carries the number in every language');
  }

  // ---- «Συνεργάτες»: the event's vendors, kept in the plan, printed as one sheet for the staff ----
  {
    const fs = await import('node:fs');
    const src = fs.readFileSync(path.join(root, 'planner.src.html'), 'utf8');
    const fn = name => { const a = src.indexOf('function ' + name + '('); return a < 0 ? '' : src.slice(a, src.indexOf('\n}', a)); };
    const pv = fn('printVendors'), san = fn('sanitizePlan');
    ok(/name="pmode" value="vendors"/.test(src) && /if\(v==="vendors"\)\{ pdfChoice=v;[^\n]*printVendors\(\); return; \}/.test(src), 'vendors: the print dialog offers the sheet, chosen for the visit');
    ok(!/"vendors"/.test(/function printListMode[^\n]*/.exec(src)[0]), 'vendors: not one of the door lists state.printMode may hold');
    ok(pv && !/qrSvg/.test(pv) && /printBrandOn\(\)\?/.test(pv) && /remove\("haspqr","pposter","pmeasure","pcards"\)/.test(pv), 'vendors: no QR on the sheet, the credit follows the print switch, no other layout leaks in');
    ok(/list\.sort\(\(a,b\)=>\(a\.time\|\|"99:99"\)\.localeCompare\(b\.time\|\|"99:99"\)/.test(pv) && /filter\(vendFilled\)/.test(pv), 'vendors: by arrival time, the ones without a time last, empty rows never printed');
    ok(/if\(s\.vendors!=null\) s\.vendors=/.test(san) && /\^\(\[01\]\\d\|2\[0-3\]\):\[0-5\]\\d\$/.test(san), 'vendors: a loaded plan is cleaned only when it has the list, and a time is HH:MM or nothing');
    ok(!/vendors/.test(/const PERM_KEYS=\[[^\]]*\]/.exec(src)[0]), 'vendors: not one of the parts a venue can lock');
    const menu = /const ro=ACCESS\.ro, viewer=ACCESS\.role==="viewer";[\s\S]{0,900}?if\(!viewer\) primary\.push\(\["inv",tr\("mInv"\)\],\["vendors",tr\("mVendors"\)\+"…"\],\["timeline",tr\("mTimeline"\)\+"…"\]\);/.test(src);
    ok(menu && !/if\(!ro\) primary\.push\(\["vendors"/.test(src), 'vendors: in the ⋯ menu for whoever holds the plan, read only too; never for a view link, whose copy has none');
    const da = src.indexOf('const T_ALL='), db = src.indexOf('const T=T_ALL[LANG]');
    const T_ALL = new Function('return (' + src.slice(da + 'const T_ALL='.length, db).trim().replace(/;$/, '') + ')')();
    const keys = ['mVendors', 'c_mVendors', 'vHint', 'vHintRo', 'vRole', 'vName', 'vPhone', 'vTime', 'vWhere', 'vWherePh', 'c_vWherePh', 'vAdd', 'vPrint', 'vDel', 'vDelAsk', 'vNone', 'vNoneRo', 'vNonePrint', 'vMax', 'vTotal', 'pmVendors', 'c_pmVendors'];
    ok(['el', 'en', 'de'].every(l => keys.every(k => typeof T_ALL[l][k] === 'string' && T_ALL[l][k].length)), 'vendors: every new word exists in el, en and de', ['el', 'en', 'de'].map(l => keys.filter(k => typeof T_ALL[l][k] !== 'string')));
    ok(['el', 'en', 'de'].every(l => ['vRoles', 'b_vRoles', 'p_vRoles', 'c_vRoles'].every(k => Array.isArray(T_ALL[l][k]) && T_ALL[l][k].length >= 5)), 'vendors: role suggestions for every kind, in every language');
    ok(['el', 'en', 'de'].every(l => T_ALL[l].vTotal.includes('{n}') && T_ALL[l].vDelAsk.includes('{n}')), 'vendors: the count and the name reach their sentences');
    ok(T_ALL.el.c_mVendors !== 'Συνεργάτες', 'vendors: on a company plan the list is not named like the «Συνεργάτες» group');
    // ---- «Πρόγραμμα»: what happens when, kept in the plan, printed in the order of the night ----
    const pt = fn('printTimeline');
    ok(/name="pmode" value="timeline"/.test(src) && /if\(v==="timeline"\)\{ pdfChoice=v;[^\n]*printTimeline\(\); return; \}/.test(src), 'timeline: the print dialog offers the sheet, chosen for the visit');
    ok(!/"timeline"/.test(/function printListMode[^\n]*/.exec(src)[0]), 'timeline: not one of the door lists state.printMode may hold');
    ok(pt && !/qrSvg/.test(pt) && /printBrandOn\(\)\?/.test(pt) && /remove\("haspqr","pposter","pmeasure","pcards"\)/.test(pt) && /tlnSorted\(\(state\.timeline\|\|\[\]\)\.filter\(tlnFilled\)\)/.test(pt), 'timeline: no QR, the credit follows the print switch, no other layout leaks in, empty lines never printed');
    ok(/if\(s\.timeline!=null\) s\.timeline=/.test(san) && /\["features","groups","parties","vendors","timeline"\]/.test(san), 'timeline: a loaded plan is cleaned only when it has one, and its ids count for nextId');
    ok(!/timeline/.test(/const PERM_KEYS=\[[^\]]*\]/.exec(src)[0]), 'timeline: not one of the parts a venue can lock');
    ok(menu && !/if\(!ro\) primary\.push\(\["timeline"/.test(src), 'timeline: in the ⋯ menu for whoever holds the plan, read only too; never for a view link');
    // The order of the night, run on the real functions: evening first, after midnight next, no time last, ties as added.
    {
      const grab = re => re.exec(src)[0];
      const sorter = new Function(grab(/const tlnKey=[^\n]*/) + '\n' + grab(/function tlnSorted\([^\n]*/) + '\nreturn tlnSorted;')();
      const got = sorter([{ id: 'a', time: '00:30' }, { id: 'b', time: '' }, { id: 'c', time: '21:00' }, { id: 'd', time: '19:30' }, { id: 'e', time: '05:59' }, { id: 'f', time: '06:00' }, { id: 'g', time: '21:00' }]).map(t => t.id).join('');
      ok(got === 'fdcgaeb', 'timeline: 06:00 → 23:59, then 00:00 → 05:59, then lines with no time; equal times keep their order', got);
      const phones = new Function('state', 'LANG', grab(/function tlnPhones\([^\n]*\n[^\n]*\n[^\n]*/) + '\nreturn tlnPhones;');
      const st = { vendors: [{ role: 'DJ', name: 'Νίκος', phone: '690' }, { role: 'Φωτογράφος', name: 'Ελένη', phone: '' }, { role: 'dj', name: 'Β', phone: '691' }] };
      const f = phones(st, 'el');
      ok(f(' dj ') === '690, 691' && f('Νίκος') === '690' && f('Φωτογράφος') === '' && f('') === '' && f('D') === '', 'timeline: a phone only for an exact role or name, every match, none without a number', [f('dj'), f('Νίκος')]);
    }
    const tkeys = ['mTimeline', 'c_mTimeline', 'tlHint', 'tlHintRo', 'tlTime', 'tlWhat', 'tlWho', 'tlNote', 'tlWhatPh', 'b_tlWhatPh', 'p_tlWhatPh', 'c_tlWhatPh', 'tlWhoPh', 'c_tlWhoPh', 'tlNotePh', 'c_tlNotePh', 'tlAdd', 'tlDelAsk', 'tlNone', 'tlNoneRo', 'tlNonePrint', 'tlMax', 'pmTimeline', 'c_pmTimeline'];
    ok(['el', 'en', 'de'].every(l => tkeys.every(k => typeof T_ALL[l][k] === 'string' && T_ALL[l][k].length)), 'timeline: every new word exists in el, en and de', ['el', 'en', 'de'].map(l => tkeys.filter(k => typeof T_ALL[l][k] !== 'string')));
    ok(['el', 'en', 'de'].every(l => ['tlMoments', 'b_tlMoments', 'p_tlMoments', 'c_tlMoments'].every(k => Array.isArray(T_ALL[l][k]) && T_ALL[l][k].length >= 5)), 'timeline: moment suggestions for every kind, in every language');
    ok(['el', 'en', 'de'].every(l => T_ALL[l].tlDelAsk.includes('{n}')), 'timeline: the line reaches its remove question');
    ok(!/ζευγ|γάμ|νύφ|γαμπρ/i.test(T_ALL.el.c_tlMoments.join() + T_ALL.el.b_tlMoments.join() + T_ALL.el.p_tlMoments.join()), 'timeline: no wedding words in the other kinds\' moments');
    // ---- the lab's trimmed-tables note: one table left out reads in the singular ----
    {
      const cutMsg = new Function('T', 'LAB_MAX_TABLES', 'const tr=(k,v)=>T[k].replace(/\\{(\\w+)\\}/g,(m,x)=>v[x]);\n' + /function labCutMsg\([^\n]*/.exec(src)[0] + '\nreturn labCutMsg;');
      const said = l => { const f = cutMsg(T_ALL[l], 8); return [f('labCapCut', 1), f('labCapCut', 3), f('labCapSkip', 1), f('labCapSkip', 2)]; };
      const [c1, c3, s1, s2] = said('el');
      ok(/ένα ακόμη δεν μπήκε /.test(c1) && /οι καλεσμένοι του /.test(c1) && /3 ακόμη δεν μπήκαν/.test(c3) && /^Ένα τραπέζι .* δεν χωράει/.test(s1) && /^2 τραπέζια .* δεν χωρούν/.test(s2), 'lab cap: one trimmed table in the singular, more in the plural', [c1, s1]);
      ok(['el', 'en', 'de'].every(l => said(l).every(x => !/\{/.test(x)) && said(l)[0].includes('8') && said(l)[0] !== said(l)[1]), 'lab cap: every language has both forms, the limit and the count filled in');
      ok(!/tr\("labCap(Cut|Skip)"/.test(src), 'lab cap: every trimmed-tables note goes through labCutMsg');
    }
  }

  // ---- the planner's own words: the dictionary twins, and the rule tr() uses to pick one ----
  {
    const fs = await import('node:fs');
    const src = fs.readFileSync(path.join(root, 'planner.src.html'), 'utf8');
    const a = src.indexOf('const T_ALL='), b = src.indexOf('const T=T_ALL[LANG]');
    const T_ALL = new Function('return (' + src.slice(a + 'const T_ALL='.length, b).trim().replace(/;$/, '') + ')')();
    const LANGS = ['el', 'en', 'de'];
    // tr()'s rule, copied: a kind reads its twin when there is one, the ordinary key when there is not. The map is
    // read out of the planner rather than written again here, so a kind added there cannot be missed by these checks.
    const PFX = eval('(' + /const KIND_PFX=(\{[^}]*\})/.exec(src)[1] + ')');
    const trr = (lang, kind, k) => { const T = T_ALL[lang], p = PFX[kind];
      let s; if (p) { s = T[p + k]; if (s == null) s = T_ALL.el[p + k]; }
      if (s == null) s = T[k]; if (s == null) s = T_ALL.el[k]; return s; };
    ok(Object.keys(PFX).join(',') === 'wedding,baptism,party,company',
      'planner: the planner knows exactly the kinds the server does', Object.keys(PFX));
    const twins = Object.keys(T_ALL.el).filter(k => k.startsWith('b_'));
    ok(twins.length >= 30, 'planner: the baptism dictionary exists', twins.length);
    for (const p of Object.values(PFX).filter(Boolean)) {
      const have = new Set(Object.keys(T_ALL.el).filter(k => k.startsWith(p)).map(k => k.slice(p.length)));
      const want = new Set(twins.map(k => k.slice(2)));
      const missing = [...want].filter(k => !have.has(k));
      ok(missing.length === 0, `planner: the ${p} dictionary covers every key the baptism one does`, missing);
      ok(LANGS.every(l => [...have].every(k => T_ALL[l][p + k] != null)),
        `planner: … in all three languages`, LANGS.map(l => [...have].filter(k => T_ALL[l][p + k] == null)));
    }
    ok(twins.every(k => k.slice(2) in T_ALL.el), 'planner: every b_ twin has a real key behind it (no orphan twins)',
      twins.filter(k => !(k.slice(2) in T_ALL.el)));
    ok(LANGS.every(l => twins.every(k => k in T_ALL[l])), 'planner: every twin exists in all three languages',
      LANGS.map(l => twins.filter(k => !(k in T_ALL[l]))).flat());
    // the printed list header and its date line — the two strings on every sheet of paper
    ok(trr('el', 'wedding', 'printTitle') === 'Σχέδιο Τραπεζιών Γάμου' && trr('el', 'baptism', 'printTitle') === 'Σχέδιο Τραπεζιών Βάπτισης',
      'print: the Greek list header follows the event type', [trr('el', 'wedding', 'printTitle'), trr('el', 'baptism', 'printTitle')]);
    ok(LANGS.every(l => trr(l, 'baptism', 'printTitle') !== trr(l, 'wedding', 'printTitle') && trr(l, 'baptism', 'printWed') !== trr(l, 'wedding', 'printWed')),
      'print: the header and the date line differ from the wedding ones in el, en and de',
      LANGS.map(l => [l, trr(l, 'baptism', 'printTitle'), trr(l, 'baptism', 'printWed')]));
    ok(trr('el', 'baptism', 'printWed') === 'Βάπτιση: {d}' && trr('el', 'wedding', 'printWed') === 'Γάμος: {d}', 'print: «Γάμος: …» becomes «Βάπτιση: …»');
    // a key with no twin must read identically for both — that is what keeps the twin list small
    ok(LANGS.every(l => trr(l, 'baptism', 'printColName') === trr(l, 'wedding', 'printColName') && trr(l, 'baptism', 'printAt') === trr(l, 'wedding', 'printAt')),
      'print: a key that does not name the event reads the same for both kinds');
    // the Greek cases: a baptism is feminine, and the twins have to agree with it
    ok(!/\bτου γάμου\b|\bτον γάμο\b|\bο γάμος\b/.test(twins.map(k => T_ALL.el[k]).join(' ')),
      'planner: no Greek baptism string smuggles a masculine «γάμος» article through');
    ok(/της βάπτισης/.test(T_ALL.el.b_accDateHint) && /τη βάπτιση/.test(T_ALL.el.b_rbVenueTip),
      'planner: the Greek twins use the genitive «της βάπτισης» and the accusative «τη βάπτιση» where the sentence needs them');
    // the customer: a couple at a wedding, the parents at a baptism
    ok(/οι γονείς/.test(T_ALL.el.b_accCouplePerms + T_ALL.el.b_tPreviewOn) && /γονείς|γονέων/.test(T_ALL.el.b_rbPreview),
      'planner: a baptism\'s customer is «οι γονείς», not «το ζευγάρι»');
    ok(/parents/.test(T_ALL.en.b_rbVenueTip) && /Eltern/.test(T_ALL.de.b_rbVenueTip), 'planner: the same in English and German');
    // the guided tour reads its own nested object, so its twin lives there and has to be complete too
    ok(LANGS.every(l => T_ALL[l].tour.b_dFloorNames && T_ALL[l].tour.b_dFloorNames.length === 2 && T_ALL[l].tour.b_dFloorNames[1] !== T_ALL[l].tour.dFloorNames[1]),
      'planner: the tour card that names the event has its twin in all three languages',
      LANGS.map(l => T_ALL[l].tour.b_dFloorNames && T_ALL[l].tour.b_dFloorNames[1]));
    ok(/πριν από τη βάπτιση/.test(T_ALL.el.tour.b_dFloorNames[1]), 'planner: … and the Greek one says «πριν από τη βάπτιση»');

    // ---- the twins have to be REACHED, not merely to exist ----
    // b_groupsDefault was dead code for exactly this reason: defaultState() read `T.groupsDefault` straight from the
    // dictionary instead of going through tr(), so every baptism opened with the bride's and the groom's sides.
    // Any key with a twin that is read as `T.<key>` anywhere in the planner is the same bug again.
    const directReads = [...new Set([...src.matchAll(/(?<![\w.$])T\.([A-Za-z_]\w*)/g)].map(x => x[1]))].filter(k => ('b_' + k) in T_ALL.el);
    ok(directReads.length === 0,
      'planner: no key that has a baptism twin is read straight from the dictionary — tr() must resolve it, or the twin is dead code', directReads);
    // the starter room's own words, resolved the way the planner resolves them
    ok(trr('el', 'baptism', 'groupsDefault').join('·') === 'Πλευρά μητέρας·Πλευρά πατέρα·Νονοί·Φίλοι'
      && !/νύφης|γαμπρού/.test(trr('el', 'baptism', 'groupsDefault').join(' ')),
      "planner: a baptism starts with the mother's side, the father's side and the godparents — never the bride's and the groom's",
      trr('el', 'baptism', 'groupsDefault'));
    ok(LANGS.every(l => trr(l, 'baptism', 'groupsDefault').join('·') !== trr(l, 'wedding', 'groupsDefault').join('·')
      && trr(l, 'baptism', 'headTable') !== trr(l, 'wedding', 'headTable')),
      'planner: … and the starter differs from the wedding one in all three languages',
      LANGS.map(l => [l, trr(l, 'baptism', 'groupsDefault')[0], trr(l, 'baptism', 'headTable')]));
    // The head table and the groups are plan DATA: they are built by defaultState() and uploaded with the first real
    // edit, so the kind has to be resolved BEFORE the starter room exists. applyAccess() runs after it, which is why
    // a new plan used to be labelled from whatever plan the device had open before it — in both directions.
    {
      const fn = src.slice(src.indexOf('function applyPulledPlan'));
      const body = fn.slice(0, fn.indexOf('\nfunction '));
      const setK = body.indexOf('setEventKind('), starter = body.indexOf('state=defaultState()');
      ok(setK > 0 && starter > 0 && setK < starter,
        "planner: applyPulledPlan settles the event kind before it builds the starter room, so the head table and the groups belong to the right event",
        { setEventKind: setK, defaultState: starter });
    }
    // The same ordering, at the three other places a starter is built. newProfile is the one that mattered: it writes
    // the result straight to localStorage on a plan that carries no kind, so nothing online ever corrects it — make a
    // second plan while a baptism is open and you used to get a wedding furnished with «Πλευρά μητέρας» and «Νονοί».
    for (const [fname, label] of [['newProfile', 'a new plan'], ['loadActive', 'switching plans']]) {
      const fn = src.slice(src.indexOf('function ' + fname + '('));
      const body = fn.slice(0, fn.indexOf('\nfunction '));
      const setK = body.indexOf('setEventKind('), starter = body.indexOf('defaultState(');
      ok(setK > 0 && starter > 0 && setK < starter,
        `planner: ${fname} names the event before it builds a starter room — ${label} must not inherit the last one's words`,
        { setEventKind: setK, defaultState: starter });
    }
    // `legacy` has to stay the FIRST argument: migrateLayout calls defaultFeatures(true), and an argument shift there
    // is invisible to both build guards while it moves the dance floor of every pre-v4 plan that is migrated.
    ok(/function defaultFeatures\(legacy, *ev\)/.test(src) && /s\.features = defaultFeatures\(true\)/.test(src),
      'planner: defaultFeatures still takes legacy first, so the migration path keeps meaning what it meant');
    {
      const fn = src.slice(src.indexOf('function defaultFeatures('));
      const body = fn.slice(0, fn.indexOf('\n// Convert an old'));
      // the wedding room, unchanged to the pixel — an existing plan may not move because a baptism gained a corner
      for (const [id, xy] of [['f-ent', 'x:900, y:60'], ['f-kiosk', 'x:1500,y:66'], ['f-floor', 'x:900, y:fy'], ['f-dj', 'x:1190,y:fy']])
        ok(body.includes(`id:"${id}"`) && body.includes(xy), `planner: the wedding starter still places ${id} exactly where it always did`);
      const kids = body.indexOf('f-kids'), guard = body.indexOf('==="baptism"');
      ok(kids > 0 && guard > 0 && guard < kids && /!legacy *&& *\(ev\|\|EVK\)==="baptism"/.test(body),
        'planner: the children’s corner is the one thing a baptism starter adds, and only a baptism starter adds it');
      ok(/label:tr\("featKids"\)/.test(body) && LANGS.every(l => typeof T_ALL[l].featKids === 'string' && T_ALL[l].featKids),
        'planner: … and it is named through tr(), in all three languages', LANGS.map(l => T_ALL[l] && T_ALL[l].featKids));
      ok(!('b_featKids' in T_ALL.el),
        'planner: … with no baptism twin — only a baptism ever sees it, so a twin would be dead code');
    }
    // Correcting the kind PUTs on its own, and the server stamps `updated` on that PUT. The planner used to throw the
    // answer away, so the save() that carried the retyped words pushed a stale base, took a 409, and adopted the
    // server's untouched copy back over them — the correction visibly undid itself about two seconds later.
    {
      const fn = src.slice(src.indexOf('async function changeEventKind('));
      const body = fn.slice(0, fn.indexOf('\n}'));
      const put = body.indexOf('method:"PUT"'), carry = body.indexOf('cur.cloudUpdated=d.updated'), saved = body.indexOf('if(wasOnline) save()');   // not indexOf('save()'): the comment above names it first
      ok(put > 0 && carry > put && saved > carry,
        'planner: the kind correction carries the server’s new timestamp back before it saves the retyped words',
        { put, carry, save: saved });
      ok(/const wasOnline=!!cur\.cloudUpdated/.test(body) && /if\(wasOnline\) save\(\)/.test(body),
        'planner: … and still decides "already online?" from BEFORE that timestamp, or a plan that was never pushed would push a room nobody designed');
    }
    // The free demo is the page every call to action on the site points at. It spent its whole life noindexed, which
    // is why nothing of it ever ranked. The two halves have to agree: if it is in the sitemap it must be indexable,
    // and if it is ever noindexed again it has to leave the sitemap in the same commit.
    {
      const bp = fs.readFileSync(path.join(root, 'tools', 'build-planner.mjs'), 'utf8');
      const sm = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
      const inMap = sm.includes('<loc>https://takeaseat.gr/lab.html</loc>');
      const labCfg = bp.slice(bp.indexOf("file: 'lab.html'"), bp.indexOf("file: 'lab.html'") + 400);
      const indexable = labCfg.includes('canonical:') && labCfg.includes('description:');
      ok(inMap === indexable, inMap
        ? 'seo: lab.html is in the sitemap, so its build gives it a canonical and a description instead of a noindex'
        : 'seo: lab.html is noindexed, so it is not in the sitemap either', { inMap, indexable });
      ok(/o\.canonical \|\| o\.description/.test(bp) && /noindex,nofollow/.test(bp),
        'seo: … and a planner build with neither still gets the noindex — a plan link must never be indexable');
    }
    // The planner and the server each write the starter words, and they have to be the same words or a plan created
    // from a venue template is re-pointed to a name the planner would never produce. This is not hypothetical: the
    // party head table was «Τραπέζι τιμής» on one side and «Τραπέζι της γιορτής» on the other for an hour.
    {
      const wsrc = fs.readFileSync(path.join(root, 'wedding-sync-worker.js'), 'utf8');
      const blk = wsrc.slice(wsrc.indexOf('const STARTER_WORDS'), wsrc.indexOf('function retypeStarter'));
      const SW = eval(blk.replace('const STARTER_WORDS =', '(').replace(/;\s*$/, ')'));
      const LI = { el: 0, en: 1, de: 2 };
      for (const l of LANGS) for (const k of Object.keys(PFX)) {
        ok(SW[LI[l]][k].head === trr(l, k, 'headTable'),
          `kind: the server and the planner write the same ${k} head table in ${l}`, [SW[LI[l]][k].head, trr(l, k, 'headTable')]);
        ok(SW[LI[l]][k].groups.join('·') === trr(l, k, 'groupsDefault').join('·'),
          `kind: … and the same ${k} groups in ${l}`, [SW[LI[l]][k].groups, trr(l, k, 'groupsDefault')]);
      }
    }
    // A γιορτή is a restaurant or a bar: long tables, and a bar instead of the welcome-drink stand.
    {
      const ds = src.slice(src.indexOf('function defaultState('), src.indexOf('function labState('));
      ok(/party\?"rect":"round"/.test(ds) && /party\?PARTY_POSITIONS:DEFAULT_POSITIONS/.test(ds),
        'planner: a party starts on long tables, a wedding and a baptism on round ones');
      const df = src.slice(src.indexOf('function defaultFeatures('), src.indexOf('// Convert an old'));
      ok(/\(ev\|\|EVK\)==="party"/.test(df) && /f-bar/.test(df) && /findIndex\(f=>f\.id==="f-kiosk"\)/.test(df),
        'planner: … with a bar in place of the welcome drink');
      ok(LANGS.every(l => typeof T_ALL[l].featBar === 'string' && T_ALL[l].featBar),
        'planner: … and the bar is named in all three languages', LANGS.map(l => T_ALL[l].featBar));
      const n = (src.match(/PARTY_POSITIONS = \[([^\]]*\]){6}/) || [])[0];
      ok(!!n, 'planner: … on exactly the six positions the clearances were measured for');
      // A wedding and a baptism have one table the evening is about; a γιορτή may have none, so it starts without
      // and the toolbar adds one (CLAUDE.md → Decisions). The lab must then seat its hosts somewhere else.
      ok(/const KIND_HEAD=\{ wedding:true, baptism:true, party:false, company:false \};/.test(src) && /if\(KIND_HEAD\[ev\]!==false\) tables\.push\(makeHeadTable/.test(ds),
        'planner: … and with no head table, while a wedding and a baptism start with one');
      const ls = src.slice(src.indexOf('function labState('), src.indexOf('function renderLabKinds('));
      ok(/if\(head\)\{/.test(ls) && /else \{/.test(ls), 'planner: … so the lab seats a party\'s hosts at a guest table instead of throwing');
      ok(LANGS.every(l => trr(l, 'party', 'headTable') !== 'Τραπέζι της γιορτής') && trr('el', 'party', 'headTable') === 'Κεντρικό τραπέζι',
        'planner: … and if one is added it is «Κεντρικό τραπέζι»', trr('el', 'party', 'headTable'));
      ok(!/class="head"/.test(fs.readFileSync(path.join(root, 'plano-trapezion-giortis.html'), 'utf8')),
        'pages: … and the γιορτή page\'s picture of the room has no head table either');
    }
    // An undefined CSS variable fails silently: the lab's selected kind was white text on nothing (var(--brand)) for
    // two weeks, so a visitor saw «Γάμος · Βάπτιση» and no γιορτή at all.
    {
      const used = new Set([...src.matchAll(/var\(--([\w-]+)\s*\)/g)].map(m => m[1]));
      const defd = new Set([...src.matchAll(/--([\w-]+)\s*:/g)].map(m => m[1]));
      const missing = [...used].filter(v => !defd.has(v));
      ok(missing.length === 0, 'planner: every CSS variable it uses without a fallback is defined', missing);
    }
    // A returning lab visitor: a link that names a kind opens that kind (their own demo of it, or a new one beside the
    // old), and a bare lab.html reopens what they had — with the kind buttons following the plan on screen.
    {
      const door = src.slice(src.indexOf('function labDoor('), src.indexOf('// First run: adopt'));
      ok(/if\(existing\)\{ if\(IS_LAB\) labDoor\(existing\); return existing; \}/.test(src),
        'lab: a returning visitor goes through the door, not straight to the last plan they saved');
      ok(/ev=\(wedding\|baptism\|party\|company\)/.test(src) && /if\(!LAB_EV_URL\)\{ LAB_EV=kindOf\(cur\); return; \}/.test(door),
        'lab: … a bare lab.html keeps their plan and the buttons follow it; ?ev=wedding is a kind like the others');
      ok(/p\.profiles\.find\(x=>kindOf\(x\)===LAB_EV_URL\)/.test(door) && /p\.profiles\.push\(/.test(door) && !/removeItem|splice/.test(door),
        'lab: … ?ev= opens their demo of that kind or adds a new one, and never overwrites or drops the old one');
      ok(/if\(IS_LAB\)\{ LAB_EV=EVK; renderLabKinds\(\); labUrl\(\); \}/.test(src.slice(src.indexOf('function loadActive('), src.indexOf('function switchProfile('))),
        'lab: … and switching demos from the plan menu moves the selected kind and the address with it');
    }
    // The second kind leaked by growing `=== "baptism"` tests all over the planner; the third one found two of them
    // still standing — one that flattened a party into a wedding on every pull from the server, and one that read
    // the tour cards from the baptism twins only. Anything that genuinely belongs to ONE kind is named here; every
    // other kind question has to go through KIND_PFX, or the fourth kind leaks exactly the same way.
    {
      const ONLY_BAPTISM = ['f-kids'];   // the children's corner really is a baptism's and nobody else's
      const hits = src.split('\n').map((ln, i) => [i + 1, ln]).filter(([, ln]) => /=== *"baptism"/.test(ln))
        .filter(([, ln]) => !ONLY_BAPTISM.some(w => ln.includes(w)));
      ok(hits.length === 0, 'planner: no kind question is answered by naming baptism — they all read the kind map',
        hits.map(([n, ln]) => n + ': ' + ln.trim().slice(0, 90)));
      ok(/prof\.kind=\(KIND_PFX\[d\.kind\]!==undefined\)/.test(src),
        'planner: … the kind the server sends is adopted whole, so a party stays a party after the first pull');
    }
    // ---- no reachable baptism screen calls the customer a couple (b_cVenueLinks was the last one that did) ----
    // The lab and the local, never-synced plans are weddings on purpose (HANDOFF §1i), so they are named here.
    const COUPLE_OK = new Set(['labBride', 'labGroom', 'labCap', 'labPlan', 'labNames', 'ourWedding', 'weddingN', 'newPlan', 'switchPlan', 'promptNewProfile']);
    const saysCouple = Object.keys(T_ALL.el).filter(k => !k.startsWith('b_') && !k.startsWith('g_') && !COUPLE_OK.has(k))
      .filter(k => typeof trr('el', 'baptism', k) === 'string' && /ζευγάρ|ζευγαρ/i.test(trr('el', 'baptism', k)));
    ok(saysCouple.length === 0, 'planner: no Greek string a baptism can reach calls its customer «το ζευγάρι»', saysCouple);
    const saysCoupleEn = Object.keys(T_ALL.en).filter(k => !k.startsWith('b_') && !k.startsWith('g_') && !COUPLE_OK.has(k))
      .filter(k => typeof trr('en', 'baptism', k) === 'string' && /couple'?s?/i.test(trr('en', 'baptism', k)));
    const saysCoupleDe = Object.keys(T_ALL.de).filter(k => !k.startsWith('b_') && !k.startsWith('g_') && !COUPLE_OK.has(k))
      .filter(k => typeof trr('de', 'baptism', k) === 'string' && /Paares?/.test(trr('de', 'baptism', k)));
    ok(saysCoupleEn.length === 0 && saysCoupleDe.length === 0, 'planner: nor does the English or the German', [saysCoupleEn, saysCoupleDe]);
    // ---- the ornament: the PDFs draw a flower for a baptism, so the screen must not keep the couple's heart ----
    ok(/id="i-petals"/.test(src) && /EVMARK\(\)/.test(src) && !/ICON\("heart"\)/.test(src),
      'planner: the honour-table ornament is picked from the event kind on screen too, not hard-coded to the heart');
  }

  // ---- the printed floor plan: a label the planner wrote itself is not a name the guest should read ----
  {
    const fs = await import('node:fs');
    const pdfSrc = fs.readFileSync(path.join(root, 'server', 'pdf.mjs'), 'utf8');
    const line = (pdfSrc.match(/const HEAD_DEFAULTS = \[[^\]]*\]/s) || [''])[0];
    ok(['νυφικό τραπέζι', 'head table', 'brauttisch', 'τραπέζι της οικογένειας', 'family table', 'familientisch'].every(x => line.includes("'" + x + "'")),
      "print: the default head-table label of either kind counts as default, so a wedding retyped from a baptism still draws its ♥", line);
  }

  // ---- the venue console's Greek has to agree with whichever customer it is talking about ----
  {
    const fs = await import('node:fs');
    const vsrc = fs.readFileSync(path.join(root, 'venue.html'), 'utf8');
    const evw = vsrc.slice(vsrc.indexOf('const EVW = {'), vsrc.indexOf('const evKind ='));
    ok(/alone:"μόνο του"/.test(evw) && /alone:"μόνοι τους"/.test(evw) && /poss:"του"/.test(evw) && /poss:"της"/.test(evw),
      'venue: the reflexive and the possessive are in EVW, in both genders and both numbers');
    const tpl = vsrc.slice(vsrc.indexOf('const evKind ='));   // everything the console renders, past the dictionary
    // A literal reflexive straight after the templated verb agrees with whichever customer the author happened to be
    // thinking of: «οι γονείς στήνουν μόνος του» and «το ζευγάρι στήνει μόνος του» agree with neither. (venue.html's
    // own «ο πελάτης στήνει μόνος του», with a real masculine subject, is correct and is not what this looks for.)
    ok(!/EV\(w\)\.(sets|changes|sees|writes|puts)\}\s*(μόνος του|μόνο του|μόνοι τους|μόνη της)/.test(tpl),
      'venue: the reflexive is never stitched on after the templated verb — it comes from EVW, like the verb itself');
    ok(!/το τραπεζολόγιό της μεταφέρονται/.test(tpl),
      'venue: the delete confirmation takes its possessive from the event, so «Ο γάμος και το τραπεζολόγιό …» agrees');
    ok(!/σύνδεσμοι των ζευγαριών/.test(vsrc),
      "venue: venue-wide copy does not speak of «the couples'» links in a console that also holds baptisms");
  }

  // ---- admin.html: the texts Andreas copies and pastes to a customer speak that customer's words ----
  {
    const fs = await import('node:fs');
    const asrc = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
    // the real claimMessage, run: its dictionary, plus EVW/evKind for the kind
    let CM = null;
    try { CM = new Function(asrc.slice(asrc.indexOf('const CLAIM_MSG='), asrc.indexOf('function langMap('))
      + asrc.slice(asrc.indexOf('const EVW={'), asrc.indexOf('const EV=')) + '; return { CLAIM_MSG, claimMessage };')(); } catch (e) {}
    const LANGS = ['el', 'en', 'de'], KINDS = ['wedding', 'baptism', 'party'];
    ok(CM && LANGS.every(l => KINDS.every(k => { const m = CM.claimMessage('https://x/#claim=T', l, k);
        return m.includes('https://x/#claim=T') && !m.includes('{') && m.endsWith(CM.CLAIM_MSG[l].share[k] + '.'); })),
      'admin: the copied link message exists in every link language and for every kind, link and ending filled in');
    ok(CM && LANGS.every(l => !/σύντροφ|partner/i.test(CM.CLAIM_MSG[l].share.baptism + CM.CLAIM_MSG[l].share.party)),
      'admin: a baptism or a γιορτή is never told to send its link to a partner, in any language');
    ok(CM && CM.claimMessage('L', 'xx', 'nope') === CM.claimMessage('L', 'el', 'wedding'),
      'admin: an unknown language or kind falls back to the Greek wedding message');
    // the message names the planner's own button, in the planner's own words (claimGo: el, en, de in file order)
    const gos = [...fs.readFileSync(path.join(root, 'planner.src.html'), 'utf8').matchAll(/claimGo:"([^"]+)"/g)].map(m => m[1]);
    ok(CM && gos.length === 3 && LANGS.every((l, i) => CM.CLAIM_MSG[l].text.includes(gos[i])),
      "admin: the copied link message names the planner's claim button as the planner writes it", gos.join(' | '));
    ok(/copy\(claimMessage\(claimLink\(token, lang\), lang, ev\)\)/.test(asrc), 'admin: the copied message follows the language picked in the box');
    const calls = asrc.match(/showClaimPanel\(c\.id[^)]*\)/g) || [];
    ok(calls.length >= 4 && calls.every(s => /kind\)$/.test(s)), "admin: every claim-link box is given the customer's kind", calls.join(' | '));
    // The link language picked in the box is saved on the customer (it also picks their e-mails). Picking quickly used to
    // compare each pick with the last one the SERVER confirmed: en → de → el skipped the el and left the customer on de.
    const langPicks = async (picks, fail = []) => {
      const sent = []; let busy = 0, overlap = false;
      const req = (p, o) => { const lang = JSON.parse(o.body).lang; sent.push(lang); if (++busy > 1) overlap = true;
        return new Promise(r => setTimeout(() => { busy--; r(fail.includes(lang) ? { ok: false, status: 0, d: null } : { ok: true, status: 200, d: {} }); }, 3)); };
      const cache = [{ id: 'c1', lang: 'el' }];
      let S = null;
      try { S = new Function('req', 'couplesCache', asrc.slice(asrc.indexOf('const langSent={};'), asrc.indexOf('function showCoupleSent(')) + '; return { saveCoupleLang, langSent };')(req, cache); } catch (e) {}
      if (!S) return { sent: null };
      for (const l of picks) { if (l === '|') await (S.langSent.c1 ? S.langSent.c1.done : null); else S.saveCoupleLang('c1', l); }   // '|' = wait for the saves
      await (S.langSent.c1 ? S.langSent.c1.done : null);
      return { sent, overlap, cached: cache[0].lang };
    };
    let L = await langPicks(['en', 'de', 'el']);
    ok(L.sent && L.sent.at(-1) === 'el' && !L.overlap && L.cached === 'el',
      'admin: a quick en → de → el leaves the customer on el, one save at a time', JSON.stringify(L));
    L = await langPicks(['el']);
    ok(L.sent && L.sent.length === 0, 'admin: picking the language the customer already has sends nothing', JSON.stringify(L));
    L = await langPicks(['en', 'en']);
    ok(L.sent && L.sent.join() === 'en', 'admin: the same pick twice is saved once', JSON.stringify(L));
    L = await langPicks(['en', '|', 'en'], ['en']);
    ok(L.sent && L.sent.join() === 'en,en' && L.cached === 'el', 'admin: a language save that failed is sent again on the next pick', JSON.stringify(L));
    const vsrc = fs.readFileSync(path.join(root, 'venue.html'), 'utf8');
    ok(vsrc.includes('placeholder="Κωδικός ${ownerW()}"') && vsrc.includes('const ownerW=()=>isOf()?"γραφείου":"κτήματος"') && asrc.includes('"\\nΚωδικός κτήματος: "'),
      "admin: the venue's copied link + key says «Κωδικός κτήματος», the word on venue.html's sign-in field");
  }

  env.MAIL = keepMail; env.PDF = keepPdf;
  if (!keepMail) delete env.MAIL;
  if (!keepPdf) delete env.PDF;
}

// ---------- retention: a couple's own plan a year, a venue's wedding 7 days — and the hourly sweep leaves finished plans alone ----------
{
  const day = athensDay, realNow = Date.now, DAYMS = 86400000;
  const keepMail = env.MAIL, keepPdf = env.PDF;
  const athensMs = (ymd, h) => { const utc = Date.parse(ymd + 'T00:00:00Z');
    const q = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Athens', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(utc)).filter(x => x.type !== 'literal').map(x => [x.type, +x.value]));
    return utc - (Date.UTC(q.year, q.month - 1, q.day, q.hour, q.minute) - utc) + h * 3600000; };
  const sweepAt = async ms => { Date.now = () => ms; try { return await mod.sweep(env); } finally { Date.now = realNow; } };
  try {
    const AV = (await call('POST', '/admin/venues', { name: 'Κτήμα Αρχείο', license: { type: 'seasonal', seasonStart: day(-30), seasonEnd: day(300) } }, OWN)).d, HAV = { 'X-Venue-Key': AV.key };
    const AW = (await call('POST', '/venues/' + AV.id + '/weddings', { label: 'Αρχείο', date: day(10) }, HAV)).d, HAW = { 'X-Edit-Key': AW.venueKey };
    const AK = (await call('POST', '/admin/couples', { name: 'Αρχείο ζευγάρι', email: 'arch@example.com', weddingDate: day(10) }, OWN)).d.couple;
    const AC = (await call('POST', '/claim', { token: raw('couple:' + AK.id).claimToken, nonce: 'n' })).d, HAC = { 'X-Edit-Key': AC.editKey };
    // guest notes (where allergies end up): in the plan and in a saved version, on both finished plans and on one still to come
    const noted = () => layout({ guests: { g1: { name: 'Άννα', note: 'Αλλεργία στα φιστίκια' }, g2: { name: 'Βασίλης', note: 'Καρεκλάκι μωρού' }, g3: { name: 'Γιώργος' } } });
    patchRaw('plan:' + AW.planId, o => { o.weddingDate = day(-2); o.plan = noted(); o.plan.tables[0].seats[0] = 'g1'; });
    patchRaw('plan:' + AC.id, o => { o.weddingDate = day(-2); o.plan = noted(); });
    m.set('hist:' + AC.id, JSON.stringify([{ updated: 1, name: 'x', plan: noted() }, { updated: 2, name: 'x', plan: layout() }]));
    const AF = (await call('POST', '/venues/' + AV.id + '/weddings', { label: 'Αργότερα', date: day(40) }, HAV)).d;
    patchRaw('plan:' + AF.planId, o => { o.plan = noted(); });
    let st = (await call('GET', '/admin/settings', undefined, OWN)).d;
    ok(st.retention.keepDays === 365 && st.retention.lockAfter === true && st.coupleRetention.keepDays === 365 && st.coupleRetention.lockAfter === true, 'retention: a year after the event for venue weddings and couples alike, both view-only', st);
    const lockAt = athensMs(day(-1), 0);
    let lifeV = (await call('GET', '/plans/' + AW.planId, undefined, HAW)).d.life;
    const lifeC = (await call('GET', '/plans/' + AC.id, undefined, HAC)).d.life;
    ok(lifeV.locked && lifeV.deleteAt === lockAt + 365 * DAYMS && lifeC.locked && lifeC.deleteAt === lockAt + 365 * DAYMS, 'retention: the venue wedding and the couple' + "'" + 's plan both go 365 days after the lock', { lifeV, lifeC });
    // a venue that agreed a shorter period with us keeps it (its own instruction, dpa.html §4)
    await call('PATCH', '/admin/venues/' + AV.id, { retention: { keepDays: 7 } }, OWN);
    lifeV = (await call('GET', '/plans/' + AW.planId, undefined, HAW)).d.life;
    ok(lifeV.deleteAt === lockAt + 7 * DAYMS && (await call('GET', '/plans/' + AC.id, undefined, HAC)).d.life.deleteAt === lifeC.deleteAt, 'retention: a venue set to 7 days has its weddings deleted after 7; a couple is not affected');

    // the keepsake is still owed (mail on, the PDF fails): the plan stays off the list and is tried again every hour
    env.MAIL = { enabled: true, send: () => true }; env.PDF = { render: async () => { throw new Error('no fonts'); } };
    let sw = await mod.sweep(env);
    const gs = id => raw('plan:' + id).plan.guests;
    ok(sw.notesGone >= 2 && !('note' in gs(AW.planId).g1) && !('note' in gs(AW.planId).g2) && !('note' in gs(AC.id).g1) && raw('plan:' + AC.id).notesGoneAt,
      'notes: the day after the event every guest note is gone from the plan', sw);
    ok(gs(AW.planId).g1.name === 'Άννα' && raw('plan:' + AW.planId).plan.tables[0].seats[0] === 'g1' && Object.keys(gs(AC.id)).length === 3, 'notes: … and nothing else: the names, the guests and the seats stay');
    ok(!m.get('hist:' + AC.id).includes('φιστίκια') && JSON.parse(m.get('hist:' + AC.id)).length === 2, 'notes: … and from every saved version too');
    ok(gs(AF.planId).g1.note === 'Αλλεργία στα φιστίκια', 'notes: a plan whose event is still to come keeps its notes');
    ok(sw.full && raw('meta:archive').plans[AW.planId] === lifeV.deleteAt && !(AC.id in raw('meta:archive').plans), 'archive: a locked venue wedding is listed with its deletion time; a couple still owed the keepsake is not', sw);
    env.PDF = { render: async () => new TextEncoder().encode('%PDF-1.4 fake') };
    sw = await mod.sweep(env);
    ok(sw.keepsakes === 1 && raw('meta:archive').plans[AC.id] === lifeC.deleteAt, 'archive: once the keepsake is sent, the couple\'s plan joins the list');

    // the point of it: the next hourly pass does not open either plan
    const reads = [], get0 = PLANS.get;
    PLANS.get = async k => { reads.push(k); return get0(k); };
    try { sw = await mod.sweep(env); } finally { PLANS.get = get0; }
    ok(!sw.full && sw.skipped >= 2 && !reads.includes('plan:' + AW.planId) && !reads.includes('plan:' + AC.id), 'archive: the hourly sweep skips archived plans without reading them', { sw, reads: reads.filter(k => k.startsWith('plan:')).length });
    ok(reads.filter(k => k.startsWith('plan:')).length < (await PLANS.list('plan:')).length, 'archive: … so it reads fewer plans than there are');

    // a plan left editable after the event: a note typed and removed again survives only in a saved version, which the
    // live plan cannot show — the sweep still finds it there
    const AE = (await call('POST', '/venues/' + AV.id + '/weddings', { label: 'Ανοιχτό', date: day(10) }, HAV)).d;
    await call('PUT', '/admin/plans/' + AE.planId + '/retention', { lockAfter: false }, OWN);
    patchRaw('plan:' + AE.planId, o => { o.weddingDate = day(-2); o.plan = layout(); o.notesGoneAt = Date.now() - DAYMS; });
    m.set('hist:' + AE.planId, JSON.stringify([{ updated: 1, name: 'x', plan: noted() }]));
    sw = await mod.sweep(env);
    ok(!m.get('hist:' + AE.planId).includes('φιστίκια') && sw.notesGone >= 1 && !(AE.planId in raw('meta:archive').plans),
      'notes: on a plan still editable after the event, a note left only in an older saved version is erased too', sw);

    // anything that can move a deletion date drops the list; saving the venues' rule never touches the couples' one
    ok((await call('PUT', '/admin/settings', { retention: { keepDays: 200, lockAfter: true } }, OWN)).d.coupleRetention.keepDays === 365 && !m.has('meta:archive'),
      'archive: saving the venues' + "'" + ' rule leaves the couples' + "'" + ' one alone, and drops the list so the next sweep reads everything');
    await call('PUT', '/admin/settings', { retention: { keepDays: 365 } }, OWN);
    ok((await mod.sweep(env)).full && raw('meta:archive').plans[AC.id] === lifeC.deleteAt, 'archive: … which rebuilds it');
    await call('PATCH', '/admin/couples/' + AK.id, { retention: { keepDays: 30 } }, OWN);
    ok(!m.has('meta:archive'), 'archive: a couple\'s own rule changed by the admin drops it too');
    ok((await call('GET', '/plans/' + AC.id, undefined, HAC)).d.life.deleteAt === lockAt + 30 * DAYMS, 'retention: a couple\'s own rule beats the 365 default');
    await call('PATCH', '/admin/couples/' + AK.id, { retention: null }, OWN);
    await mod.sweep(env);
    await call('DELETE', '/venues/' + AV.id + '/weddings/' + AW.planId, undefined, HAV);
    ok(!(AW.planId in raw('meta:archive').plans) && AC.id in raw('meta:archive').plans, 'archive: a venue\'s delete takes the wedding off the list (the trash empties on its own date)');
    await call('POST', '/admin/venues/' + AV.id + '/trash/' + AW.planId + '/restore', {}, OWN);

    // once a night every plan is read again anyway
    const today = day(0);
    m.set('meta:archive', JSON.stringify({ ...raw('meta:archive'), fullDay: day(-1) }));
    ok(!(await sweepAt(athensMs(today, 3))).full, 'archive: before 04:00 Athens the pass stays short');
    ok((await sweepAt(athensMs(today, 5))).full && raw('meta:archive').fullDay === today, 'archive: the first sweep after 04:00 reads every plan, once a day');
    ok(!(await sweepAt(athensMs(today, 6))).full, 'archive: … and the next one is short again');

    // the clock runs on: the venue wedding goes after 7 days, the couple's plan after 365 — not a day earlier
    await sweepAt(lifeV.deleteAt - 3600000);
    ok(m.has('plan:' + AW.planId), 'retention: a venue wedding is still there an hour before its 7 days are up');
    await sweepAt(lifeV.deleteAt + 3600000);
    ok(!m.has('plan:' + AW.planId) && !raw('venue:' + AV.id).weddings.some(w => w.planId === AW.planId), 'retention: a venue wedding is deleted 7 days after the event');
    ok(m.has('plan:' + AC.id), 'retention: the couple\'s plan is still there on day 8');
    await sweepAt(lifeC.deleteAt - 3600000);
    ok(m.has('plan:' + AC.id) && raw('couple:' + AK.id).email === 'arch@example.com', 'retention: a couple\'s plan is still there an hour before its year is up');
    sw = await sweepAt(lifeC.deleteAt + 3600000);
    ok(!m.has('plan:' + AC.id) && raw('couple:' + AK.id).purgedAt && !m.has('email:arch@example.com') && raw('couple:' + AK.id).email === 'arch@example.com' && !(AC.id in (raw('meta:archive').plans || {})),
      'retention: a year after the event the couple\'s plan is deleted and leaves the list; the address stays on the memory card only', sw);
    // what the customer is told matches: a year for everyone, and the notes go the day after
    const fs = await import('node:fs'), read = f => fs.readFileSync(path.join(root, f), 'utf8');
    const lands = ['plano-trapezion-gamou.html', 'plano-trapezion-vaptisis.html', 'plano-trapezion-giortis.html', 'plano-trapezion-etairikis-ekdilosis.html', 'dorean-schedio-trapezion.html'];
    const pages = ['index.html', 'privacy.html', 'terms.html', 'dpa.html', ...lands];
    ok([...pages, 'seating-plan-wedding-greece.html'].every(f => !/σβήνουμε ποτέ|never delete/i.test(read(f))), 'retention: no page promises we never delete (GDPR storage limitation)');
    { const en = read('seating-plan-wedding-greece.html');
      ok(/One year after the wedding it is deleted for good/.test(en) && /your guests' notes are erased/.test(en) && !/7 days after the/.test(en), 'retention: the English page says a year, and that guest notes go the day after'); }
    ok(lands.every(f => !/Επτά ημέρες μετά|7 ημέρες μετά/.test(read(f)) && /Έναν χρόνο μετά/.test(read(f)) && /σημειώσεις των καλεσμένων σας σβήνονται/.test(read(f))),
      'retention: the landing pages say a year, with no 7-day exception, and that guest notes go the day after');
    ok(['privacy.html', 'terms.html'].every(f => /έναν χρόνο μετά την εκδήλωση/.test(read(f)) && /one year after the event/.test(read(f))), 'retention: privacy and terms say a year, in Greek and English');
    ok(/μένει για προβολή έναν χρόνο/.test(read('index.html')) && !/μένει για προβολή 7 ημέρες/.test(read('index.html')), "retention: the home page's price card says a year");
    ok(/<b>έναν χρόνο μετά την εκδήλωση<\/b>/.test(read('dpa.html')) && /<b>one year after the event<\/b>/.test(read('dpa.html')) && !/7 ημέρες μετά την εκδήλωση|7 days after the event/.test(read('dpa.html')),
      'retention: the venue agreement says a year, in both languages');
    ok(['privacy.html', 'terms.html', 'dpa.html'].every(f => /την επόμενη ημέρα της εκδήλωσης/.test(read(f)) && /σημειώσεις/.test(read(f)) && /notes/.test(read(f))), 'notes: privacy, terms and the venue agreement say guest notes go the day after');
    // the planner says it where notes come in (the Excel import), in every language, and only for an online plan:
    // the erasure is the server's, so a device-only plan keeps its notes and must not be told otherwise
    const pl = read('planner.src.html'), said = (pl.match(/\bcsvNoteGone:"[^"]+"/g) || []);
    ok(said.length === 3 && /επομένη της εκδήλωσης/.test(said[0]) && /day after the event/.test(said[1]) && /Tag nach der Veranstaltung/.test(said[2])
      && /id="csvNoteGone"[^>]*hidden/.test(pl) && /\$\("csvNoteGone"\)\.hidden=!\(currentProfile\(\)\|\|\{\}\)\.cloudId/.test(pl),
      'notes: the Excel import says notes go the day after, in el/en/de, only on an online plan');
    // nothing else here runs the planner, so a stray // that swallows a closing brace passed all 917 checks once
    const vm = await import('node:vm'), unparsed = [];
    // admin.html too: a line break inside a string once blanked the whole page while every check passed
    for (const f of ['planner.src.html', 'admin.html'])   // the planner's source only: the Docker check stage carries no built page, and --check ties them to it
      for (const [, attrs = '', code] of read(f).matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/g))
        if (!/\bsrc=|type="(?!text\/javascript)/.test(attrs)) { try { new vm.Script(code); } catch (e) { unparsed.push(f + ': ' + e.message); } }
    ok(!unparsed.length, 'pages: every inline script of the planner and admin.html parses' + (unparsed.length ? ' — ' + unparsed.join('; ') : ''));
  } finally {
    Date.now = realNow; env.MAIL = keepMail; env.PDF = keepPdf;
    if (!keepMail) delete env.MAIL;
    if (!keepPdf) delete env.PDF;
  }
}

// ---------- 21. «Πελάτες»: every customer once, with its stage and flags — and nothing from inside a plan ----------
{
  const keepMail = env.MAIL, mails = [];
  const mailOff = () => { delete env.MAIL; };
  const mailOnNow = () => { env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { mails.push(msg); return true; } }; };
  const DAYMS = 86400000, ago = d => Date.now() - d * DAYMS;
  const sheet = async () => (await call('GET', '/admin/customers', undefined, OWN)).d;
  const cardOf = key => call('GET', '/admin/customers/' + encodeURIComponent(key), undefined, OWN);
  const rowOf = (d, key) => d.customers.filter(x => x.key === key);
  const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  try {
    // -- the owner only ---------------------------------------------------------
    mailOff();
    const VS = (await call('POST', '/admin/venues', { name: 'Πελ. Κτήμα με εκδηλώσεις', contact: 'Γραμματεία 210 555 1234', license: { type: 'per_wedding', quota: 10 } }, OWN)).d;
    const HS = { 'X-Venue-Key': VS.key };
    for (const [h, what] of [[{}, 'no key'], [{ 'X-Owner-Key': 'wrong' }, 'a wrong key'], [{ 'X-Owner-Key': VS.key }, "a venue's key"]]) {
      ok((await call('GET', '/admin/customers', undefined, h)).status === 403 && (await call('GET', '/admin/customers/v:' + VS.id, undefined, h)).status === 403,
        'customers: the sheet and the card refuse ' + what);
    }

    // -- the direct customers (mail off: the admin hands the claim link over himself) --
    let x = await call('POST', '/admin/couples', { name: 'Πελ. Ζεύγος σε εξέλιξη', contact: '6977 000 001', email: 'cust-c5@example.gr', weddingDate: athensDay(9) }, OWN);
    const C5 = x.d.couple.id, C5claim = (await call('POST', '/claim', { token: x.d.claimToken, nonce: 'cust-c5' })).d;
    const SECRET_NAMES = ['Ζωή Καλλιγά', 'Πέτρος Ανδρουλάκης', 'Ιφιγένεια Σταυροπούλου', 'Αριστείδης Μπουρνάζος', 'Ευτέρπη Γλυνού', 'Χαράλαμπος Τσιμάρας', 'Κλεάνθης Ρουσιάς'];
    const SECRET_TEXT = ['αλλεργία στα φιστίκια', 'δυσανεξία στη λακτόζη', 'Οικογένεια Ζαφειρίου', 'Βάπτιση της μικρής Ζαφειρίου', 'ΜΥΣΤΙΚΟ μήνυμα υποστήριξης', 'Ομάδα Κουμπάρων'];
    const seat = (ids) => [{ id: 1, shape: 'round', x: 100, y: 100, label: '1', capacity: 8, seats: [...ids, ...Array(8 - ids.length).fill(null)] }];
    x = await call('PUT', '/plans/' + C5claim.id, { plan: layout({ tables: seat(['g1']), groups: [{ id: 'grp1', name: 'Ομάδα Κουμπάρων', color: '#e26d8a' }],
      guests: { g1: { name: 'Ζωή Καλλιγά', note: 'αλλεργία στα φιστίκια' }, g2: { name: 'Πέτρος Ανδρουλάκης' }, g3: { name: 'Ιφιγένεια Σταυροπούλου', status: 'cut' } } }) },
      { 'X-Edit-Key': C5claim.editKey });
    ok(x.status === 200, 'customers: a couple seats one of the two guests still coming (a third is «κόπηκε»)', x.d);
    ok((await call('POST', '/plans/' + C5claim.id + '/support', { hours: 24, message: 'ΜΥΣΤΙΚΟ μήνυμα υποστήριξης' }, { 'X-Edit-Key': C5claim.editKey })).status === 200, 'customers: … and asks for support');
    x = await call('POST', '/admin/couples', { name: 'Πελ. Ζεύγος χωρίς email', contact: 'μόνο στο Viber' }, OWN);
    const C6 = x.d.couple.id, C6token = x.d.claimToken;
    const C8 = (await call('POST', '/admin/couples', { name: 'Πελ. Βάπτιση', kind: 'baptism', weddingDate: athensDay(60) }, OWN)).d.couple.id;
    const C9 = (await call('POST', '/admin/couples', { name: 'Πελ. Γιορτή', kind: 'party', weddingDate: athensDay(30) }, OWN)).d.couple.id;
    const C10 = (await call('POST', '/admin/couples', { name: 'Πελ. Παλιός γάμος', contact: '+44 7700 900123' }, OWN)).d.couple.id;
    patchRaw('plan:' + raw('couple:' + C10).planId, o => { o.weddingDate = athensDay(-30); });

    // -- the venue with events: a wedding with guests and a support request, a baptism sooner --
    const W1 = (await call('POST', '/venues/' + VS.id + '/weddings', { label: 'Οικογένεια Ζαφειρίου', date: athensDay(20) }, HS)).d;
    const W2 = (await call('POST', '/venues/' + VS.id + '/weddings', { label: 'Βάπτιση της μικρής Ζαφειρίου', date: athensDay(5), kind: 'baptism' }, HS)).d;
    x = await call('PUT', '/plans/' + W1.planId, { plan: layout({ tables: seat(['v1', 'v2']),
      guests: { v1: { name: 'Αριστείδης Μπουρνάζος' }, v2: { name: 'Ευτέρπη Γλυνού', note: 'δυσανεξία στη λακτόζη' }, v3: { name: 'Χαράλαμπος Τσιμάρας' }, v4: { name: 'Κλεάνθης Ρουσιάς', status: 'cut' } } }) },
      { 'X-Edit-Key': W1.venueKey });
    ok(x.status === 200, 'customers: a venue seats two of the three guests still coming', x.d);
    ok((await call('POST', '/plans/' + W1.planId + '/support', { hours: 24 }, HS)).status === 200, 'customers: … and asks for support on that wedding');

    // -- venues built for each flag and stage (mail on: the setup link goes to the venue) --
    mailOnNow();
    const mkV = async (name, email, extra = {}) => (await call('POST', '/admin/venues', { name, email, license: { type: 'seasonal', seasonStart: athensDay(-10), seasonEnd: athensDay(200) }, ...extra }, OWN)).d.id;
    const VA = await mkV('Πελ. Α σύνδεσμος ανοιχτός', 'cust-va@example.gr', { contact: 'τηλ. 697 735 5378 · κ. Μαρία' });
    patchRaw('venue:' + VA, o => { o.createdAt = ago(4); });
    const VB = await mkV('Πελ. Β σύνδεσμος σήμερα', 'cust-vb@example.gr');
    const VC = await mkV('Πελ. Γ χωρίς εκδήλωση', 'cust-vc@example.gr');
    patchRaw('venue:' + VC, o => { o.createdAt = ago(15); o.keyRotated = true; o.keyPrivate = false; });
    const VC2 = await mkV('Πελ. Γ2 χωρίς εκδήλωση, νωρίς ακόμα', 'cust-vc2@example.gr');
    patchRaw('venue:' + VC2, o => { o.createdAt = ago(10); o.keyRotated = true; o.keyPrivate = false; });
    const VD = await mkV('Πελ. Δ τιμολόγιο', 'cust-vd@example.gr');
    patchRaw('venue:' + VD, o => { o.keyRotated = true; o.used = 1; o.license.invoiceDue = true; });
    const VE = await mkV('Πελ. Ε παράλειψη ανανέωσης', 'cust-ve@example.gr');
    patchRaw('venue:' + VE, o => { o.keyRotated = true; o.used = 1; o.license = { ...o.license, seasonStart: athensDay(-368), seasonEnd: athensDay(-3), autoRenew: true, renewSkipped: athensDay(-3) }; });
    const VF = await mkV('Πελ. ΣΤ σεζόν τελείωσε', 'cust-vf@example.gr');
    patchRaw('venue:' + VF, o => { o.keyRotated = true; o.used = 1; o.license = { ...o.license, seasonStart: athensDay(-368), seasonEnd: athensDay(-3), autoRenew: false }; });
    const VG = await mkV('Πελ. Ζ ανενεργό', 'cust-vg@example.gr');
    patchRaw('venue:' + VG, o => { o.keyRotated = true; o.used = 1; o.active = false; });
    const VT = await mkV('Πελ. Η δωρεάν χρόνος τελειώνει', 'cust-vt@example.gr');
    patchRaw('venue:' + VT, o => { o.keyRotated = true; o.used = 1; o.license = { ...o.license, seasonStart: athensDay(-335), seasonEnd: athensDay(30), autoRenew: false };
      o.trial = { startedAt: ago(335), endsAt: ago(-30), verifiedAt: ago(335), seasonEnd: athensDay(30), signupId: null }; });
    // the 60-day edge, from both sides
    const freeYearEndsIn = async (n, tag) => { const id = await mkV('Πελ. Η' + tag + ' δωρεάν χρόνος σε ' + n, 'cust-vt' + tag + '@example.gr');
      patchRaw('venue:' + id, o => { o.keyRotated = true; o.used = 1; o.license = { ...o.license, seasonStart: athensDay(n - 365), seasonEnd: athensDay(n), autoRenew: false };
        o.trial = { startedAt: ago(365 - n), endsAt: ago(-n), verifiedAt: ago(365 - n), seasonEnd: athensDay(n), signupId: null }; });
      return id; };
    const VT60 = await freeYearEndsIn(60, 'a'), VT61 = await freeYearEndsIn(61, 'b');
    // a claim link that went by mail and was never used
    const C7 = (await call('POST', '/admin/couples', { name: 'Πελ. Ζεύγος δεν πάτησε', email: 'cust-c7@example.gr', weddingDate: athensDay(40) }, OWN)).d.couple.id;
    patchRaw('couple:' + C7, o => { o.claimAt = ago(4); o.createdAt = ago(4); });
    // a signup nobody opened, and one whose venue is gone
    const su = (body, ip) => call('POST', '/signup/venue', { phone: '2101112233', terms: true, lang: 'el', ...body }, { 'X-Real-IP': ip });
    ok((await su({ name: 'Πελ. Κτήμα από εγγραφή', afm: '800000002', email: 'cust-sg1@example.gr' }, '203.0.113.71')).status === 200, 'customers: a venue signs up on its own');
    const SG1 = raw('afm:800000002'), SG1v = SG1.venueId, SG1s = SG1.signupId;
    patchRaw('venue:' + SG1v, o => { o.createdAt = ago(4); }); patchRaw('signup:' + SG1s, o => { o.createdAt = ago(4); });
    ok((await su({ name: 'Πελ. Εγγραφή χωρίς κτήμα', afm: '900000005', email: 'cust-sg2@example.gr', phone: '6944 123 456' }, '203.0.113.72')).status === 200, 'customers: a second signup');
    const SG2 = raw('afm:900000005'), SG2s = SG2.signupId;
    m.delete('venue:' + SG2.venueId); patchRaw('venues:index', o => { o.splice(o.indexOf(SG2.venueId), 1); });
    patchRaw('signup:' + SG2s, o => { o.createdAt = ago(4); });

    // -- every customer exactly once --------------------------------------------
    const d = await sheet();
    ok(Array.isArray(d.customers) && d.today === athensDay(0) && d.at > 0, 'customers: the sheet answers with its rows and the day it was worked out on');
    const keys = d.customers.map(c => c.key);
    ok(new Set(keys).size === keys.length, 'customers: no key appears twice', keys.filter((k, i) => keys.indexOf(k) !== i));
    const vIds = raw('venues:index').filter(id => m.has('venue:' + id) && !raw('venue:' + id).test);
    const cIds = raw('couples:index').filter(id => m.has('couple:' + id));
    ok(vIds.every(id => rowOf(d, 'v:' + id).length === 1) && cIds.every(id => rowOf(d, 'c:' + id).length === 1), 'customers: every venue and every direct customer is on the sheet exactly once',
      { venues: vIds.filter(id => rowOf(d, 'v:' + id).length !== 1), couples: cIds.filter(id => rowOf(d, 'c:' + id).length !== 1) });
    ok(!m.has('venue:tasdokimi0') || (!keys.includes('v:tasdokimi0') && (await cardOf('v:tasdokimi0')).status === 404), 'customers: the test venue is not a customer');
    const sIds = (raw('signups:index') || []).filter(id => m.has('signup:' + id)), sig = id => raw('signup:' + id);
    ok(sIds.every(id => keys.includes('s:' + id) === (sig(id).status === 'pending' && !m.has('venue:' + sig(id).venueId))),
      'customers: a signup is its venue\'s row — only a pending one whose venue is gone gets a row of its own; an expired or confirmed one never does');
    ok(keys.length === vIds.length + cIds.length + keys.filter(k => k.startsWith('s:')).length, 'customers: and nothing else is on the sheet');
    ok(rowOf(d, 'v:' + SG1v).length === 1 && !keys.includes('s:' + SG1s) && keys.includes('s:' + SG2s), 'customers: the new signup is one row (its venue), the orphan its own');

    // -- stage, flags and the columns, per customer -------------------------------
    const R = k => rowOf(d, k)[0] || {};
    const expect = [
      ['v:' + VA, 4, ['setup_unopened'], 'a setup link unopened for 4 days'],
      ['v:' + VB, 4, [], 'a setup link sent today'],
      ['v:' + VC, 5, ['no_event'], 'a confirmed venue with no event after 15 days'],
      ['v:' + VC2, 5, [], 'a confirmed venue with no event after 10 days'],
      ['v:' + VD, 6, ['invoice_due'], 'a renewal invoice due'],
      ['v:' + VE, 6, ['renew_skipped'], 'a renewal skipped'],
      ['v:' + VF, 7, [], 'a season over that does not renew'],
      ['v:' + VG, 7, [], 'an inactive venue'],
      ['v:' + VT, 6, ['trial_ending'], 'a free year that ends in 30 days'],
      ['v:' + VT60, 6, ['trial_ending'], 'a free year that ends in exactly 60 days'],
      ['v:' + VT61, 5, [], 'a free year that ends in 61 days'],
      ['v:' + VS.id, 5, ['support_open'], 'a venue with events and a support request'],
      ['v:' + SG1v, 4, ['setup_unopened'], 'a signup whose link is unopened for 4 days'],
      ['s:' + SG2s, 4, ['setup_unopened'], 'a pending signup whose venue is gone'],
      ['c:' + C5, 5, ['support_open'], 'a couple at work who asked for support'],
      ['c:' + C6, 4, [], 'a couple whose link was handed over today'],
      ['c:' + C7, 4, ['claim_unused'], 'a couple whose mailed link is unused for 4 days'],
      ['c:' + C8, 4, [], 'parents of a baptism, link not used yet'],
      ['c:' + C9, 4, [], 'a party, link not used yet'],
      ['c:' + C10, 7, [], 'a couple whose wedding is past'],
    ];
    for (const [k, stage, flags, what] of expect)
      ok(R(k).stage === stage && same(R(k).flags || [], flags), 'customers: ' + what + ' → stage ' + stage + (flags.length ? ', «' + flags.join(', ') + '»' : ', no flag'), R(k));
    ok(['venue', 'venue', 'couple', 'parents', 'party'].every((t, i) => R(['v:' + VA, 's:' + SG2s, 'c:' + C5, 'c:' + C8, 'c:' + C9][i]).type === t), 'customers: the type — venue, couple, parents, party');
    ok(R('v:' + VS.id).next === athensDay(5) && R('v:' + VS.id).nextKind === 'baptism' && R('v:' + VS.id).nextPct === null && R('v:' + VS.id).upcoming === 2 && R('v:' + VS.id).total === 2,
      'customers: a venue\'s next event is its soonest, with its kind; two upcoming of two', R('v:' + VS.id));
    ok(R('c:' + C5).next === athensDay(9) && R('c:' + C5).nextPct === 50 && R('c:' + C5).upcoming === 1 && R('c:' + C5).untilKind === 'plan' && R('c:' + C5).until > athensDay(300),
      'customers: a couple\'s event, its seating 50 % (the guest who is not coming does not count), the plan kept a year after', R('c:' + C5));
    ok(R('c:' + C10).next === null && R('c:' + C10).upcoming === 0 && R('c:' + C10).total === 1 && R('c:' + C10).untilKind === 'plan', 'customers: a past wedding has no next event, and the plan\'s end date', R('c:' + C10));
    ok(R('v:' + VT).until === athensDay(30) && R('v:' + VT).untilKind === 'trial' && R('v:' + VD).untilKind === 'season' && R('v:' + VS.id).until === null, 'customers: a venue\'s end is its season or its free year');
    ok(R('v:' + VA).phone === '+306977355378' && R('v:' + VS.id).phone === '+302105551234' && R('c:' + C5).phone === '+306977000001' && R('c:' + C10).phone === '+447700900123'
      && R('c:' + C6).phone === '' && R('v:' + SG1v).phone === '+302101112233' && R('s:' + SG2s).phone === '+306944123456',
      'customers: a number to call, picked out of the contact field — and none where there is none', ['v:' + VA, 'v:' + VS.id, 'c:' + C5, 'c:' + C10, 'c:' + C6].map(k => R(k).phone));
    ok(R('v:' + SG1v).afm === '800000002' && R('v:' + SG1v).email === 'cust-sg1@example.gr' && R('c:' + C5).email === 'cust-c5@example.gr', 'customers: ΑΦΜ and email');
    ok(R('c:' + C5).last >= raw('plan:' + C5claim.id).updated && R('v:' + VA).last > 0, 'customers: the last activity');

    // -- the card ------------------------------------------------------------------
    let cd = (await cardOf('v:' + VS.id)).d;
    ok(cd.customer.key === 'v:' + VS.id && cd.venue.name === VS.venue.name && cd.licence && cd.setup && cd.events.length === 2, 'customers: the venue card — details, licence, setup, its events', cd);
    ok(cd.events[0].date === athensDay(5) && cd.events[1].date === athensDay(20) && cd.events[1].seatedPct === 67 && cd.events[1].support && cd.events[0].phase && cd.events[1].audit.length > 0,
      'customers: … each event with its date, phase, seating % and access log, soonest first', cd.events);
    cd = (await cardOf('v:' + SG1v)).d;
    ok(cd.signup && cd.signup.status === 'pending' && cd.signup.afm === '800000002' && cd.signup.email === 'cust-sg1@example.gr', 'customers: a signup venue\'s card carries the signup', cd.signup);
    cd = (await cardOf('s:' + SG2s)).d;
    ok(cd.customer.key === 's:' + SG2s && cd.signup.venueGone === true && cd.events.length === 0, 'customers: an orphan signup\'s card', cd);
    cd = (await cardOf('c:' + C5)).d;
    ok(cd.couple.id === C5 && cd.events.length === 1 && cd.events[0].seatedPct === 50 && cd.events[0].audit.some(a => a.who === 'couple'), 'customers: the couple card — the plan\'s state and access log', cd);
    const C6list = (await call('GET', '/admin/couples', undefined, OWN)).d.couples.find(c => c.id === C6);
    cd = (await cardOf('c:' + C6)).d;
    ok(C6list.claimToken === C6token && !('claimToken' in cd.couple) && !JSON.stringify(cd).includes(C6token) && !JSON.stringify(d).includes(C6token),
      'customers: the old list still offers an unmailed claim link to copy — the sheet and the card never carry it');
    for (const bad of ['v:nope', 'c:nope', 's:nope', 'x:' + VS.id, VS.id, 'v:' + VS.id + '/x'])
      ok((await cardOf(bad)).status === 404, 'customers: «' + bad + '» opens no card');

    // -- privacy: nothing from inside a plan, no key, no token, no link ----------------
    const outs = [JSON.stringify(d)];
    const disagree = [];
    for (const k of keys) { const c = await cardOf(k); if (!(c.status === 200 && c.d.customer.key === k && c.d.customer.stage === R(k).stage && same(c.d.customer.flags, R(k).flags))) disagree.push(k); outs.push(JSON.stringify(c.d)); }
    ok(!disagree.length, 'customers: every row\'s card opens and agrees with its row (' + keys.length + ')', disagree);
    const all = outs.join('\n');
    const secrets = new Set();
    const walk = (o, name) => {
      if (typeof o === 'string') { if (/key|token|secret/i.test(name || '') && o.length >= 12) secrets.add(o); return; }
      if (o && typeof o === 'object') for (const [k2, v2] of Object.entries(o)) walk(v2, Array.isArray(o) ? name : k2);
    };
    for (const [k, v] of m) {
      if (/^(tok|claim|plan):/.test(k) && k.length >= 17) secrets.add(k.slice(k.indexOf(':') + 1));
      let o = null; try { o = JSON.parse(v); } catch (e) {}
      walk(o, '');
    }
    const supKey = (await call('GET', '/admin/support', undefined, OWN)).d.requests.map(q => q.key).filter(Boolean);
    supKey.forEach(s => secrets.add(s));
    ok(secrets.size > 50 && supKey.length >= 2, 'privacy: collected every key, token and plan id in the store (' + secrets.size + ')');
    const leaked = [...secrets].filter(s => all.includes(s));
    ok(!leaked.length, 'privacy: the sheet and every card carry no plan id, key, token or support key', leaked.slice(0, 5));
    ok(SECRET_NAMES.every(s => !all.includes(s)), 'privacy: no guest name, from a couple\'s plan or a venue\'s wedding');
    ok(SECRET_TEXT.every(s => !all.includes(s)), 'privacy: no guest note, no group name, no venue wedding label, no support message');
    ok(!/#(key|claim|view|vkey|support|recover|find)=|[?&]plan=|https?:/i.test(all), 'privacy: no link of any kind', (all.match(/.{40}(#(key|claim|view|vkey|support|recover|find)=|[?&]plan=|https?:).{40}/i) || [])[0]);
    ok(!/"(planId|guests|tables|seats|editKey|readKey|venueKey|message|label)"/.test(all), 'privacy: no field that could hold one either');
  } finally {
    env.MAIL = keepMail; if (!keepMail) delete env.MAIL;
  }
}

// ---------- 22. phase 2: the card is where he works, and it remembers ----------
{
  const keepMail = env.MAIL, realNow = Date.now, DAYMS = 86400000;
  const cardOf = key => call('GET', '/admin/customers/' + encodeURIComponent(key), undefined, OWN);
  const on = (method, key, sub, body, h = OWN) => call(method, '/admin/customers/' + encodeURIComponent(key) + '/' + sub, body, h);
  const rowOf = async key => (await call('GET', '/admin/customers', undefined, OWN)).d.customers.find(x => x.key === key);
  const plus5 = ymd => (+ymd.slice(0, 4) + 5) + ymd.slice(4);
  const athensYmd = ms => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Athens', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const today = athensDay(0), longAgo = realNow() - 6 * 366 * DAYMS, fourYears = realNow() - 4 * 366 * DAYMS;
  // The nightly pass runs once a day after 04:00 Athens: forget that it ran, and run it at an hour it will.
  const nightly = async () => {
    m.delete('meta:memory');
    const t = realNow(), h = +new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Athens', hour: '2-digit', hourCycle: 'h23' }).format(new Date(t));
    const when = h >= 4 ? t : t + (5 - h) * 3600000;
    Date.now = () => when; try { return await mod.sweep(env); } finally { Date.now = realNow; }
  };
  try {
    delete env.MAIL;   // the admin hands links over himself, so the fixtures need no mailbox
    const newCouple = async (name, email, contact, extra) => {
      const x = await call('POST', '/admin/couples', { name, email, contact, weddingDate: athensDay(30), ...(extra || {}) }, OWN);
      return { id: x.d.couple.id, token: x.d.claimToken };
    };
    const CA = await newCouple('Μνήμη Ζεύγος Α', 'mem-a@example.gr', '6977 111 222');
    const KA = 'c:' + CA.id;

    // -- the owner only, on every new route --
    const routes = [['PUT', 'notes', { notes: 'x' }], ['PUT', 'next', { text: 'x', due: today }], ['DELETE', 'next'], ['POST', 'next/done'],
      ['POST', 'timeline', { kind: 'call' }], ['DELETE', 'timeline/abc'], ['POST', 'forget']];
    const VX = (await call('POST', '/admin/venues', { name: 'Μνήμη Κτήμα κλειδί' }, OWN)).d;
    for (const [h, what] of [[{}, 'no key'], [{ 'X-Owner-Key': 'wrong' }, 'a wrong key'], [{ 'X-Venue-Key': VX.key }, "a venue's key"], [{ 'X-Owner-Key': VX.key }, "a venue's key as the owner's"]]) {
      const st = [];
      for (const [mth, sub, body] of routes) st.push((await on(mth, KA, sub, body, h)).status);
      st.push((await call('GET', '/admin/books', undefined, h)).status);
      ok(st.every(s => s === 403), 'card: notes, next step, timeline, forget and the books all refuse ' + what, st);
    }
    ok(m.has('couple:' + CA.id) && !raw('couple:' + CA.id).nextStep && raw('couple:' + CA.id).contact === '6977 111 222', 'card: … and none of those refused calls changed or erased anything');
    for (const bad of ['c:nope', 'x:' + CA.id, CA.id]) ok((await on('PUT', bad, 'notes', { notes: 'x' })).status === 404, 'card: «' + bad + '» takes no notes');
    if (m.has('venue:tasdokimi0')) ok((await on('PUT', 'v:tasdokimi0', 'notes', { notes: 'x' })).status === 404, 'card: the test venue is not a customer, so it takes no notes');

    // -- private notes: one box, the field the old lists edited --
    const NOTE = 'Θέλει προσφορά για τη βάπτιση του 2027 · τηλ. μετά τις 6';
    let r = await on('PUT', KA, 'notes', { notes: NOTE });
    ok(r.status === 200 && r.d.notes === NOTE && raw('couple:' + CA.id).contact === NOTE, "card: the notes box saves into the couple's own notes field", r.d);
    ok((await on('PUT', KA, 'notes', {})).status === 400, 'card: a notes save without notes is refused');
    r = await on('PUT', KA, 'notes', { notes: 'α'.repeat(2500) });
    ok(r.d.notes.length === 2000 && raw('couple:' + CA.id).contact.length === 2000, 'card: notes stop at 2000 characters');
    await on('PUT', KA, 'notes', { notes: NOTE });
    const VN = (await call('POST', '/admin/venues', { name: 'Μνήμη Κτήμα σημειώσεις', contact: 'Γραμματεία 210 000 0000', license: { type: 'per_wedding', quota: 10 } }, OWN)).d;
    r = await on('PUT', 'v:' + VN.id, 'notes', { notes: 'Ο κ. Γιάννης αποφασίζει, όχι η γραμματεία' });
    ok(r.status === 200 && raw('venue:' + VN.id).notes === 'Ο κ. Γιάννης αποφασίζει, όχι η γραμματεία' && raw('venue:' + VN.id).contact === 'Γραμματεία 210 000 0000',
      "card: a venue's notes go to its private notes, never to the contact line its couples see");

    // -- «Επόμενο βήμα» --
    r = await on('PUT', KA, 'next', { text: '  Τηλέφωνο για την προσφορά  ', due: athensDay(5) });
    ok(r.status === 200 && r.d.nextStep.text === 'Τηλέφωνο για την προσφορά' && r.d.nextStep.due === athensDay(5), 'card: a next step is saved, what and when', r.d);
    let row = await rowOf(KA);
    ok(row.step && row.step.due === athensDay(5) && !row.flags.includes('next_due'), 'card: the sheet row carries it, and it is not due yet', row);
    ok((await on('PUT', KA, 'next', { text: '', due: today })).status === 400 && (await on('PUT', KA, 'next', { text: 'x', due: '2026-02-30' })).status === 400,
      'card: a next step needs words and a real date');
    await on('PUT', KA, 'next', { text: 'Τηλέφωνο για την προσφορά', due: today });
    row = await rowOf(KA);
    let cd = (await cardOf(KA)).d;
    ok(row.flags.includes('next_due') && cd.customer.flags.includes('next_due') && cd.nextStep.due === today, 'card: on its day the customer joins «Θέλουν εμένα» (next_due), on the row and on the card', row.flags);
    r = await on('POST', KA, 'next/done');
    cd = (await cardOf(KA)).d;
    ok(r.status === 200 && !cd.nextStep && !cd.customer.flags.includes('next_due') && cd.timeline[0].code === 'act' && cd.timeline[0].act === 'done' && cd.timeline[0].text === 'Τηλέφωνο για την προσφορά',
      'card: «Έγινε» empties the box and puts the step on the timeline', cd.timeline[0]);
    ok((await on('POST', KA, 'next/done')).status === 409, 'card: «Έγινε» with no step is a 409, not a blank entry');
    await on('PUT', KA, 'next', { text: 'Στείλε το link ξανά' });
    ok((await cardOf(KA)).d.nextStep.due === null, 'card: a step without a date is allowed (it just never comes due)');
    ok((await on('DELETE', KA, 'next')).status === 200 && !raw('couple:' + CA.id).nextStep, 'card: and it can be cleared');
    await on('PUT', KA, 'next', { text: 'Ρώτα για το 2027', due: athensDay(40) });

    // -- the timeline: his entries --
    r = await on('POST', KA, 'timeline', { kind: 'call', text: 'Μίλησε η νύφη, όλα καλά' });
    const E1 = r.d.entry;
    ok(r.status === 200 && E1.act === 'call' && E1.id && E1.text === 'Μίλησε η νύφη, όλα καλά', 'card: «Τηλεφώνησα» with a line of text, one call', r.d);
    ok((await on('POST', KA, 'timeline', { kind: 'viber' })).status === 200, 'card: «Viber» needs no text');
    ok((await on('POST', KA, 'timeline', { kind: 'telepathy' })).status === 400 && (await on('POST', KA, 'timeline', { kind: 'done', text: 'x' })).status === 400,
      'card: unknown kinds are refused, and «done» comes only from the next step');
    r = await on('POST', KA, 'timeline', { kind: 'offer', text: 'β'.repeat(400) });
    ok(r.d.entry.text.length === 300, 'card: an entry stops at 300 characters');
    ok((await on('DELETE', KA, 'timeline/' + r.d.entry.id)).status === 200 && (await on('DELETE', KA, 'timeline/' + r.d.entry.id)).status === 404,
      'card: his own entry can be removed, once');

    // -- a note, a next step and an entry survive a reload --
    cd = (await cardOf(KA)).d;
    ok(cd.notes === NOTE && cd.nextStep.text === 'Ρώτα για το 2027' && cd.timeline.some(e => e.id === E1.id) && cd.timeline.filter(e => e.code === 'act').length === 3,
      'card: a fresh read has the note, the next step and the entries', { notes: cd.notes, step: cd.nextStep });
    ok(cd.timeline.every((e, i, a) => !i || a[i - 1].at >= e.at), 'card: the timeline is newest first');

    // -- system events with the right dates --
    const cA = raw('couple:' + CA.id);
    ok(cd.timeline.some(e => e.code === 'bought' && e.at === cA.paidAt && e.kind === 'wedding') && cd.timeline.some(e => e.code === 'event_new' && e.d === athensDay(30)),
      'card: the purchase shows at its time, and the event with its date', cd.timeline.filter(e => e.code !== 'act'));
    const claimA = (await call('POST', '/claim', { token: CA.token, nonce: 'mem-a' })).d;
    await call('PATCH', '/admin/couples/' + CA.id, { weddingDate: athensDay(45) }, OWN);
    cd = (await cardOf(KA)).d;
    ok(cd.timeline.some(e => e.code === 'claimed' && e.at === raw('couple:' + CA.id).claimedAt) && cd.timeline.some(e => e.code === 'audit' && e.what === 'date' && e.who === 'admin' && e.d === athensDay(45)),
      'card: the link opened, and his date change with the new date', cd.timeline.filter(e => e.code !== 'act'));
    ok(cd.memory && cd.memory.held === 'plans' && cd.memory.lastTouch === today && cd.memory.forgetAt === plus5(today), 'card: a customer with a plan is remembered, the clock waits for the plan', cd.memory);
    const VW = (await call('POST', '/venues/' + VN.id + '/weddings', { label: 'Οικογένεια Ζαφειρίου', date: athensDay(12) }, { 'X-Venue-Key': VN.key })).d;
    patchRaw('venue:' + VN.id, v => { v.renewals = [{ at: realNow() - 400 * DAYMS, from: '2025-09-01', to: '2026-08-31' }]; });
    cd = (await cardOf('v:' + VN.id)).d;
    ok(cd.timeline.some(e => e.code === 'created' && e.at === raw('venue:' + VN.id).createdAt) && cd.timeline.some(e => e.code === 'event_new' && e.d === athensDay(12) && e.kind === 'wedding')
      && cd.timeline.some(e => e.code === 'renewed' && e.d === '2026-08-31'),
      "card: a venue's start, its new event with its date, and a renewal", cd.timeline);
    ok(!JSON.stringify(cd).includes('Οικογένεια Ζαφειρίου') && !JSON.stringify(cd).includes(VW.planId), "card: the venue's event never carries its label or its plan id");

    // -- a card outlives its deleted plan --
    patchRaw('plan:' + VW.planId, o => { o.weddingDate = athensDay(-400); });   // past any venue retention the sections above leave behind
    patchRaw('plan:' + claimA.id, o => { o.weddingDate = athensDay(-367); });
    await mod.sweep(env);
    ok(!m.has('plan:' + claimA.id) && !m.has('plan:' + VW.planId), 'memory: a year after the event the plan is deleted (and a venue\'s)');
    cd = (await cardOf(KA)).d;
    ok(cd && cd.notes === NOTE && cd.customer.email === 'mem-a@example.gr' && cd.couple.email === 'mem-a@example.gr', 'memory: the card still opens, with the address and his notes', cd && cd.customer);
    ok(cd.past.length === 1 && cd.past[0].date === athensDay(-367) && cd.past[0].kind === 'wedding' && cd.timeline.some(e => e.code === 'plan_gone' && e.d === athensDay(-367)),
      'memory: it remembers the kind and date of the event, and when the plan went', cd.past);
    ok(cd.memory.held === null && cd.memory.forgetAt === plus5(cd.memory.lastTouch), 'memory: now the clock runs: forgotten 5 years after the last contact', cd.memory);
    cd = (await cardOf('v:' + VN.id)).d;
    ok(cd.past.length === 1 && cd.past[0].date === athensDay(-400) && !JSON.stringify(cd).includes('Οικογένεια Ζαφειρίου') && cd.memory.held === 'licence',
      "memory: a venue's past event is kept as a kind and a date; a licence that can still make events holds the clock", cd.memory);

    // -- the clock restarts on a new contact and on a new event --
    const back = (k, extra) => patchRaw(k, o => { o.createdAt = longAgo; if ('paidAt' in o) o.paidAt = longAgo; if (o.claimedAt) o.claimedAt = longAgo;
      (o.past || []).forEach(p => { p.createdAt = longAgo; p.date = new Date(longAgo).toISOString().slice(0, 10); }); if (extra) extra(o); });
    back('couple:' + CA.id);
    patchRaw('act:' + KA, a => { a.forEach(e => { e.t = longAgo; }); });
    cd = (await cardOf(KA)).d;
    ok(cd.memory.forgetAt < today, 'memory: six years without a contact and the date to forget has passed', cd.memory);
    const call2 = (await on('POST', KA, 'timeline', { kind: 'call', text: 'Ξαναήρθαν, για βάπτιση' })).d.entry;
    cd = (await cardOf(KA)).d;
    ok(cd.memory.lastTouch === today && cd.memory.forgetAt === plus5(today), 'memory: a new contact restarts the 5 years', cd.memory);
    await on('DELETE', KA, 'timeline/' + call2.id);
    ok((await cardOf(KA)).d.memory.forgetAt < today, 'memory: (that contact removed again, the old date is back)');
    const VR = (await call('POST', '/admin/venues', { name: 'Μνήμη Κτήμα επιστρέφει', license: { type: 'seasonal', seasonStart: '2020-01-01', seasonEnd: '2020-12-31' } }, OWN)).d;
    back('venue:' + VR.id);
    cd = (await cardOf('v:' + VR.id)).d;
    ok(cd.memory.held === null && cd.memory.forgetAt < today, 'memory: a venue whose season ended years ago has its clock running, and past', cd.memory);
    await call('PATCH', '/admin/venues/' + VR.id, { license: { type: 'seasonal', seasonStart: athensDay(-1), seasonEnd: athensDay(300) } }, OWN);
    ok((await call('POST', '/venues/' + VR.id + '/weddings', { label: 'Νέα', date: athensDay(20) }, { 'X-Venue-Key': VR.key })).status === 200, 'memory: (it comes back with a new season and a new event)');
    cd = (await cardOf('v:' + VR.id)).d;
    ok(cd.memory.held === 'plans' && cd.memory.lastTouch === today && cd.memory.forgetAt === plus5(today), 'memory: a new event restarts the clock', cd.memory);

    // -- erased on its date, and only then --
    const CB = await newCouple('Μνήμη Ζεύγος Β', 'mem-b@example.gr', 'Σημείωση για τον Β');
    const claimB = (await call('POST', '/claim', { token: CB.token, nonce: 'mem-b' })).d;
    patchRaw('plan:' + claimB.id, o => { o.weddingDate = athensDay(-367); });
    await mod.sweep(env);
    back('couple:' + CB.id, o => { o.createdAt = o.paidAt = o.claimedAt = fourYears; });
    const CL = await newCouple('Μνήμη Ζεύγος με πλάνο', 'mem-l@example.gr', '');
    back('couple:' + CL.id);
    const VF = (await call('POST', '/admin/venues', { name: 'Μνήμη Κτήμα πλήρωσε', license: { type: 'seasonal', seasonStart: '2020-01-01', seasonEnd: '2020-12-31' } }, OWN)).d;
    back('venue:' + VF.id, o => { o.renewals = [{ at: longAgo, from: '2020-01-01', to: '2020-12-31' }]; });
    const VT = (await call('POST', '/admin/venues', { name: 'Μνήμη Κτήμα δωρεάν χρονιά', license: { type: 'seasonal', seasonStart: '2020-01-01', seasonEnd: '2020-12-31' } }, OWN)).d;
    back('venue:' + VT.id, o => { o.trial = { startedAt: longAgo, endsAt: longAgo + 366 * DAYMS, seasonEnd: '2020-12-31', verifiedAt: longAgo }; });
    const VP = (await call('POST', '/admin/venues', { name: 'Μνήμη Κτήμα ανά εκδήλωση', license: { type: 'per_wedding', quota: 5 } }, OWN)).d;
    back('venue:' + VP.id);
    m.set('act:c:ghost000001', JSON.stringify([{ id: 'x', t: 1, kind: 'call', text: '' }]));
    let sw = await nightly();
    ok(!m.has('couple:' + CA.id) && !m.has('act:' + KA) && (await cardOf(KA)).status === 404, 'memory: the nightly pass forgets a card whose date has come, timeline and all', sw);
    ok(!m.has('venue:' + VF.id) && !m.has('venue:' + VT.id), 'memory: … and a venue whose season ended and whose date has come, paid or free year');
    ok(m.has('couple:' + CB.id) && m.has('couple:' + CL.id) && m.has('venue:' + VP.id),
      'memory: not before its date (4 years), not while a plan is still there, not while a licence can still make events', sw);
    ok(!m.has('act:c:ghost000001') && sw.forgotten === 3, 'memory: a timeline left without its customer goes too', sw);
    ok((await nightly()).forgotten === 0, 'memory: (nothing more to forget the second time)');

    // -- the books keep the name and the dates of what was bought, nothing else --
    const bA = raw('books:c:' + CA.id), bF = raw('books:v:' + VF.id);
    ok(bA.name === 'Μνήμη Ζεύγος Α' && bA.paidAt === athensYmd(longAgo) && bA.why === 'clock' && bA.kind === 'wedding', 'books: a forgotten couple leaves its name, kind and purchase date', bA);
    ok(bF.name === 'Μνήμη Κτήμα πλήρωσε' && bF.renewals.length === 1 && bF.renewals[0].to === '2020-12-31' && bF.season.to === '2020-12-31', 'books: a forgotten venue leaves its name and its season and renewal dates', bF);
    ok(!m.has('books:v:' + VT.id), 'books: a venue that only had its free year bought nothing, so nothing is kept');
    const allBooks = JSON.stringify([bA, bF]);
    ok(!/@|6977|Σημείωση|προσφορά|βάπτιση|Ζαφειρίου/.test(allBooks) && !/"(email|contact|notes|phone|past|timeline|afm)"/.test(allBooks), 'books: no address, phone, note, event or timeline in them', allBooks);

    // -- «Ξέχασέ τον» on request --
    const CF = await newCouple('Μνήμη Ζεύγος ξέχασέ με', 'mem-f@example.gr', 'αλλεργία σημειωμένη κατά λάθος');
    const claimF = (await call('POST', '/claim', { token: CF.token, nonce: 'mem-f' })).d;
    await on('POST', 'c:' + CF.id, 'timeline', { kind: 'email', text: 'Ζήτησε να σβηστούν τα στοιχεία του' });
    r = await on('POST', 'c:' + CF.id, 'forget');
    ok(r.status === 200 && r.d.books === true && !m.has('couple:' + CF.id) && !m.has('plan:' + claimF.id) && !m.has('act:c:' + CF.id) && !m.has('email:mem-f@example.gr'),
      '«Ξέχασέ τον»: the couple, its plan, its timeline and its address go at once', r.d);
    ok((await cardOf('c:' + CF.id)).status === 404 && !(await rowOf('c:' + CF.id)), '«Ξέχασέ τον»: the card and the row are gone');
    const bFg = raw('books:c:' + CF.id);
    ok(bFg.name === 'Μνήμη Ζεύγος ξέχασέ με' && bFg.why === 'request' && !JSON.stringify(bFg).includes('mem-f') && !JSON.stringify(bFg).includes('αλλεργία'), '«Ξέχασέ τον»: only what the books need stays', bFg);
    const VG = (await call('POST', '/admin/venues', { name: 'Μνήμη Κτήμα διαγραφή', license: { type: 'per_wedding', quota: 3 } }, OWN)).d;
    await on('PUT', 'v:' + VG.id, 'notes', { notes: 'να σβηστεί' });
    ok((await call('DELETE', '/admin/venues/' + VG.id, undefined, OWN)).status === 200 && raw('books:v:' + VG.id).name === 'Μνήμη Κτήμα διαγραφή' && !m.has('act:v:' + VG.id),
      "«Ξέχασέ τον»: the old venue delete goes the same way, books kept");
    // a venue that signed itself up: its signup row (name, ΑΦΜ, email, phone) goes with it at once, not a month later
    const mailBefore = env.MAIL; env.MAIL = { enabled: true, from: 'x', send: () => true };   // a signup needs mail for its setup link
    r = await call('POST', '/signup/venue', { name: 'Μνήμη Κτήμα εγγραφή', afm: '400000001', email: 'mem-su@example.gr', phone: '2101112223', terms: true, lang: 'el' }, { 'X-Real-IP': '203.0.113.201' });
    env.MAIL = mailBefore;
    const SU = m.has('afm:400000001') ? raw('afm:400000001') : {};
    ok(r.status === 200 && SU && SU.venueId && m.has('signup:' + SU.signupId), '«Ξέχασέ τον»: (a self-signup venue to forget)', r.d);
    await on('POST', 'v:' + SU.venueId, 'timeline', { kind: 'call', text: '' });
    r = await on('POST', 'v:' + SU.venueId, 'forget');
    ok(r.status === 200 && !m.has('venue:' + SU.venueId) && !m.has('signup:' + SU.signupId) && !m.has('afm:400000001') && !(raw('signups:index') || []).includes(SU.signupId),
      '«Ξέχασέ τον»: a self-signup venue takes its signup row and its ΑΦΜ claim with it, at once', r.d);
    await nightly();
    const bl = (await call('GET', '/admin/books', undefined, OWN)).d.books;
    ok(m.has('books:c:' + CF.id) && m.has('books:c:' + CA.id) && bl.some(b => b.key === 'c:' + CF.id) && bl.some(b => b.key === 'v:' + VF.id),
      'books: the records survive the erasure and the nightly passes, and the owner can list them', bl.map(b => b.key));
    ok(!(await call('GET', '/admin/customers', undefined, OWN)).d.customers.some(x => /Μνήμη Ζεύγος (Α|ξέχασέ)|Μνήμη Κτήμα (πλήρωσε|δωρεάν|διαγραφή)/.test(x.name)),
      'books: a forgotten customer never comes back as a row');

    // -- what the pages promise is what the server does --
    const fs = await import('node:fs'), read = f => fs.readFileSync(path.join(root, f), 'utf8');
    ok(['privacy.html', 'terms.html'].every(f => /5 χρόνια μετά την τελευταία επαφή, αγορά ή εκδήλωση/.test(read(f)) && /5 years after the last contact, purchase or event/.test(read(f))),
      'pages: privacy and terms say 5 years after the last contact, purchase or event, in Greek and English');
    ok(!/διαγράφεται μαζί με το σχέδιο|deleted together with the plan/.test(read('privacy.html')) && /δεν διαγράφει την καρτέλα/.test(read('privacy.html')) && /does not delete the card/.test(read('privacy.html')),
      'pages: privacy no longer promises that the address goes with the plan, and says the card stays');
    ok(/κρατάμε μόνο το όνομα ή την επωνυμία και τις ημερομηνίες αγοράς και ανανέωσης/.test(read('privacy.html')) && /only the name or business name and the dates of purchase and renewal/.test(read('privacy.html')),
      'pages: privacy says what the books keep, in both languages');
  } finally {
    Date.now = realNow; env.MAIL = keepMail; if (!keepMail) delete env.MAIL;
  }
}

// ---------- 23. phase 3: the venue's own sheet — its clients, their contact, its notes, the memory ----------
// What a venue keeps about its clients is the venue's (TakeaSeat only processes it, dpa.html): read and written with its
// own key alone, never seen by the client's link, never in an /admin/ answer, and forgotten on the years the venue chose.
{
  const realNow = Date.now, DAYMS = 86400000;
  const athensYmd = ms => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Athens', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const plusY = (ymd, y) => (+ymd.slice(0, 4) + y) + ymd.slice(4);
  const nightly = async () => {
    m.delete('meta:memory');
    const t = realNow(), h = +new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Athens', hour: '2-digit', hourCycle: 'h23' }).format(new Date(t));
    const when = h >= 4 ? t : t + (5 - h) * 3600000;
    Date.now = () => when; try { return await mod.sweep(env); } finally { Date.now = realNow; }
  };
  try {
    const today = athensDay(0);
    const V = (await call('POST', '/admin/venues', { name: 'Φάση3 Κτήμα', license: { type: 'per_wedding', quota: 30 } }, OWN)).d, HV = { 'X-Venue-Key': V.key };
    const V2 = (await call('POST', '/admin/venues', { name: 'Φάση3 Άλλο κτήμα', license: { type: 'per_wedding', quota: 30 } }, OWN)).d, HV2 = { 'X-Venue-Key': V2.key };
    const vget = async (h = HV, id = V.id) => (await call('GET', '/venues/' + id, undefined, h)).d;
    const rowOf = async pid => (await vget()).weddings.find(w => w.planId === pid);
    const W = (await call('POST', '/venues/' + V.id + '/weddings', { label: 'Γάμος Λαμπράκη', date: athensDay(10) }, HV)).d;
    const NAME = 'Γιώργος και Ελπίδα Λαμπράκη', PHONE = '6955 731 842', EMAIL = 'lamprakis.f3@example.gr', NOTE = 'Θέλουν τη μουσική έξω · ΣΗΜΕΙΩΣΗ-Φ3', STEP = 'Κλείσιμο μενού Φ3';

    // -- the venue key only, on every new route --
    const routes = [['GET', 'weddings/' + W.planId + '/card'], ['PUT', 'weddings/' + W.planId + '/client', { notes: 'x' }], ['POST', 'weddings/' + W.planId + '/sent'],
      ['GET', 'clients/abcdefgh1234'], ['PUT', 'clients/abcdefgh1234', { notes: 'x' }], ['DELETE', 'clients/abcdefgh1234'],
      ['POST', 'clients/abcdefgh1234/join', { from: 'abcdefgh5678' }], ['PUT', 'memory', { years: 2 }]];
    for (const [h, what] of [[{}, 'no key'], [{ 'X-Venue-Key': 'wrong' }, 'a wrong key'], [HV2, "another venue's key"], [OWN, "the owner's key"], [{ 'X-Venue-Key': W.editKey }, "the client's own key"]]) {
      const st = [];
      for (const [mth, sub, body] of routes) st.push((await call(mth, '/venues/' + V.id + '/' + sub, body, h)).status);
      ok(st.every(s => s === 403), 'venue sheet: every client route refuses ' + what, st);
    }
    ok(!raw('venue:' + V.id).weddings[0].clientId && !raw('venue:' + V.id).weddings[0].linkAt && !raw('venue:' + V.id).clientYears,
      'venue sheet: … and none of those refused calls changed anything');

    // -- the three dates: the link sent, first opened, last changed by the client --
    let d = await vget(), w = d.weddings.find(x => x.planId === W.planId);
    ok(d.trackSince > 0 && d.clientYears === 5 && Array.isArray(d.clients) && w.client === null && w.linkAt === null && w.seenAt === null && w.savedAt === null,
      'venue sheet: a new event has no client, no link sent, never opened, never changed by the client; cards are kept 5 years by default', { w, y: d.clientYears });
    let r = await call('POST', '/venues/' + V.id + '/weddings/' + W.planId + '/sent', {}, HV);
    const sentAt = r.d.linkAt;
    ok(r.status === 200 && sentAt > 0 && (await rowOf(W.planId)).linkAt === sentAt, 'venue sheet: copying the client\'s link records when it was sent', r.d);
    ok((await call('POST', '/venues/' + V.id + '/weddings/' + W.planId + '/sent', {}, HV)).d.linkAt === sentAt, 'venue sheet: … the first time only');
    ok((await call('POST', '/venues/' + V.id + '/weddings/nope/sent', {}, HV)).status === 404, 'venue sheet: not for an event that is not the venue\'s');
    await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.venueKey });
    ok(!raw('plan:' + W.planId).seenAt, 'venue sheet: the venue opening its own event is not the client opening it');
    r = await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.editKey });
    const seen1 = raw('plan:' + W.planId).seenAt;
    ok(r.status === 200 && seen1 > 0 && (await rowOf(W.planId)).seenAt === seen1, 'venue sheet: the client opening their link is recorded', seen1);
    ok(!/seenAt|clientSavedAt|linkAt|clientId/.test(JSON.stringify(r.d)), 'venue sheet: … and the client\'s own answer carries none of it', Object.keys(r.d));
    await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.editKey });
    ok(raw('plan:' + W.planId).seenAt === seen1, 'venue sheet: only the first open is kept, not every one');
    const audit0 = (raw('plan:' + W.planId).audit || []).length;
    ok(!(raw('plan:' + W.planId).audit || []).some(a => a.what === 'open' && a.who === 'couple'), 'venue sheet: an open is a date on the record, not an access-log line', audit0);
    let cur = (await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.venueKey })).d;
    await call('PUT', '/plans/' + W.planId, { plan: layout(), baseUpdated: cur.updated }, { 'X-Edit-Key': W.venueKey });
    ok(!raw('plan:' + W.planId).clientSavedAt, 'venue sheet: a save by the venue is not a change by the client');
    cur = (await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': W.editKey })).d;
    r = await call('PUT', '/plans/' + W.planId, { plan: layout({ guests: { g1: { name: 'Περσεφόνη Φ3' }, g2: { name: 'Αλκμήνη Φ3' } } }), baseUpdated: cur.updated }, { 'X-Edit-Key': W.editKey });
    const saved = raw('plan:' + W.planId).clientSavedAt;
    ok(r.status === 200 && saved > 0 && (await rowOf(W.planId)).savedAt === saved, 'venue sheet: a save by the client is its last change', r.d);
    const WS = (await call('POST', '/venues/' + V.id + '/weddings', { label: 'Φ3 σιωπηλός πελάτης', date: athensDay(20) }, HV)).d;
    cur = (await call('GET', '/plans/' + WS.planId, undefined, { 'X-Edit-Key': WS.venueKey })).d;
    ok(!raw('plan:' + WS.planId).seenAt, 'venue sheet: (another event, never opened by its client)');
    await call('PUT', '/plans/' + WS.planId, { plan: layout(), baseUpdated: cur.updated }, { 'X-Edit-Key': WS.editKey });
    const ws = raw('plan:' + WS.planId);
    ok(ws.seenAt > 0 && ws.clientSavedAt >= ws.seenAt, 'venue sheet: a save by the client also counts as having opened it');

    // -- the client card: made on the first word typed --
    r = await call('PUT', '/venues/' + V.id + '/weddings/' + W.planId + '/client', { name: '  ' + NAME + '  ', phone: PHONE, email: EMAIL.toUpperCase(), notes: NOTE, next: { text: STEP, due: athensDay(3) } }, HV);
    const CID = r.d.client && r.d.client.id;
    ok(r.status === 200 && CID && r.d.client.name === NAME && r.d.client.phone === PHONE && r.d.client.email === EMAIL && r.d.client.notes === NOTE
      && r.d.client.next.text === STEP && r.d.client.next.due === athensDay(3), 'venue card: the client\'s name, phone, email, notes and next step are saved', r.d);
    ok(m.has('vcli:' + V.id + ':' + CID) && raw('venue:' + V.id).weddings.find(x => x.planId === W.planId).clientId === CID && !JSON.stringify(raw('plan:' + W.planId)).includes(NOTE),
      'venue card: it is a record of its own, the event points at it, and the plan holds nothing of it');
    for (const [body, err] of [[{ phone: '12' }, 'bad_phone'], [{ email: 'not-an-email' }, 'bad_email'], [{ next: { text: '', due: today } }, 'bad_step'], [{ next: { text: 'x', due: '2026-02-30' } }, 'bad_step']])
      ok((r = await call('PUT', '/venues/' + V.id + '/weddings/' + W.planId + '/client', body, HV)).status === 400 && r.d.error === err, 'venue card: ' + err + ' is refused', body);
    ok(raw('vcli:' + V.id + ':' + CID).phone === PHONE && raw('vcli:' + V.id + ':' + CID).email === EMAIL, 'venue card: … and a refused save changes nothing');
    r = await call('PUT', '/venues/' + V.id + '/clients/' + CID, { notes: 'α'.repeat(2500) }, HV);
    ok(r.status === 200 && r.d.client.notes.length === 2000, 'venue card: notes stop at 2000 characters');
    await call('PUT', '/venues/' + V.id + '/clients/' + CID, { notes: NOTE }, HV);
    w = await rowOf(W.planId);
    ok(w.client && w.client.id === CID && w.client.name === NAME && w.client.phone === PHONE && w.client.email === EMAIL && w.client.next.text === STEP && !('notes' in w.client),
      'venue sheet: the row carries the client\'s name, contact and next step (the notes stay on the card)', w.client);
    r = await call('GET', '/venues/' + V.id + '/weddings/' + W.planId + '/card', undefined, HV);
    const codes = r.d.timeline.map(e => e.code + (e.what ? ':' + e.what : ''));
    ok(r.status === 200 && r.d.client.notes === NOTE && r.d.client.memory.held === true && r.d.client.events.length === 1 && r.d.client.events[0].planId === W.planId,
      'venue card: a fresh read has everything, and the clock waits while the event exists', r.d.client);
    ok(['created', 'sent', 'seen', 'saved'].every(c => codes.includes(c)) && r.d.timeline.find(e => e.code === 'sent').at === sentAt && r.d.timeline.every((e, i, a) => !i || a[i - 1].at >= e.at),
      'venue card: the timeline has the event, the link sent, the first open and the client\'s last change, newest first', codes);
    await call('PATCH', '/venues/' + V.id + '/weddings/' + W.planId, { date: athensDay(12) }, HV);
    r = await call('GET', '/venues/' + V.id + '/weddings/' + W.planId + '/card', undefined, HV);
    ok(r.d.timeline.some(e => e.code === 'audit' && e.what === 'date' && e.who === 'venue' && e.d === athensDay(12)), 'venue card: a date change shows with its new date');
    ok(!/"dev"|Περσεφόνη|Αλκμήνη/.test(JSON.stringify(r.d)), 'venue card: no device and no guest in the card');

    // -- a new client link: not sent, not opened, again --
    r = await call('POST', '/venues/' + V.id + '/weddings/' + W.planId + '/couple-link', {}, HV);
    const newEdit = r.d.editKey;
    w = await rowOf(W.planId);
    ok(w.linkAt === null && w.seenAt === null && w.savedAt === saved, 'venue sheet: a new link starts "sent" and "opened" again; the last change stays', w);
    r = await call('GET', '/venues/' + V.id + '/weddings/' + W.planId + '/card', undefined, HV);
    ok(r.d.timeline.some(e => e.code === 'audit' && e.what === 'rotate'), 'venue card: … and the new link is on the timeline');
    await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': newEdit });

    // -- a client never sees the venue's notes or flags --
    const seenByClient = JSON.stringify((await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': newEdit })).d)
      + JSON.stringify((await call('GET', '/plans/' + W.planId + '/history', undefined, { 'X-Edit-Key': newEdit })).d);
    ok(![NAME, PHONE, EMAIL, NOTE, STEP, CID].some(s => seenByClient.includes(s)), 'venue card: the client\'s own link never returns the venue\'s card, notes or next step');
    ok((await call('GET', '/venues/' + V.id + '/weddings/' + W.planId + '/card', undefined, { 'X-Edit-Key': newEdit })).status === 403, 'venue card: … nor opens the card with its own key');

    // -- a venue sees only its own clients --
    ok((await call('GET', '/venues/' + V2.id + '/clients/' + CID, undefined, HV2)).status === 404, 'venue sheet: another venue cannot open the card, even knowing its id');
    ok((await call('PUT', '/venues/' + V2.id + '/clients/' + CID, { notes: 'x' }, HV2)).status === 404 && (await call('DELETE', '/venues/' + V2.id + '/clients/' + CID, undefined, HV2)).status === 404,
      'venue sheet: … nor change or erase it');
    ok((await call('PUT', '/venues/' + V2.id + '/weddings/' + W.planId + '/client', { notes: 'x' }, HV2)).status === 404 && (await call('GET', '/venues/' + V2.id + '/weddings/' + W.planId + '/card', undefined, HV2)).status === 404,
      'venue sheet: … nor attach a card to an event that is not its own');
    const W2b = (await call('POST', '/venues/' + V2.id + '/weddings', { label: 'Φ3 άλλου κτήματος', date: athensDay(15) }, HV2)).d;
    await call('PUT', '/venues/' + V2.id + '/weddings/' + W2b.planId + '/client', { phone: PHONE }, HV2);
    r = await call('POST', '/venues/' + V2.id + '/clients/' + raw('venue:' + V2.id).weddings[0].clientId + '/join', { from: CID }, HV2);
    ok(r.status === 404 && m.has('vcli:' + V.id + ':' + CID), 'venue sheet: … nor pull it into one of its own cards');
    const other = JSON.stringify(await vget(HV2, V2.id)) + JSON.stringify((await call('GET', '/venues/' + V2.id + '/weddings/' + W2b.planId + '/card', undefined, HV2)).d);
    ok(![NAME, EMAIL, NOTE, STEP, CID].some(s => other.includes(s)), 'venue sheet: the same phone at another venue matches nothing of this one', other.slice(0, 300));

    // -- the same family again --
    const WB = (await call('POST', '/venues/' + V.id + '/weddings', { label: 'Βάπτιση Λαμπράκη', kind: 'baptism', date: athensDay(60) }, HV)).d;
    r = await call('PUT', '/venues/' + V.id + '/weddings/' + WB.planId + '/client', { phone: '+30 695 573 1842', notes: 'Νονά η Κατερίνα' }, HV);
    const CB = r.d.client.id;
    ok(CB !== CID && r.d.client.matches.length === 1 && r.d.client.matches[0].id === CID && r.d.client.matches[0].name === NAME && r.d.client.matches[0].last.label === 'Γάμος Λαμπράκη',
      'family: the same phone written differently finds the earlier card and its event', r.d.client.matches);
    r = await call('PUT', '/venues/' + V.id + '/clients/' + CB, { email: EMAIL.toUpperCase() }, HV);
    ok(r.d.client.matches.length === 1, 'family: (the email matches too, still one card)');
    ok((await call('POST', '/venues/' + V.id + '/clients/' + CID + '/join', { from: CID }, HV)).status === 400 && (await call('POST', '/venues/' + V.id + '/clients/' + CID + '/join', { from: 'nope' }, HV)).status === 400,
      'family: a card cannot join itself, nor a card that does not exist');
    r = await call('POST', '/venues/' + V.id + '/clients/' + CID + '/join', { from: CB }, HV);
    ok(r.status === 200 && r.d.client.id === CID && r.d.client.events.length === 2 && r.d.client.events.some(e => e.planId === WB.planId) && !m.has('vcli:' + V.id + ':' + CB)
      && raw('venue:' + V.id).weddings.find(x => x.planId === WB.planId).clientId === CID, '«Ο ίδιος πελάτης»: both events now point at one card, the other card is gone', r.d.client);
    ok(r.d.client.notes.includes(NOTE) && r.d.client.notes.includes('Νονά η Κατερίνα') && r.d.client.name === NAME && r.d.client.phone === '+30 695 573 1842' && r.d.client.matches.length === 0,
      '«Ο ίδιος πελάτης»: notes from both, the name kept, the contact typed last wins', r.d.client);
    await call('PUT', '/venues/' + V.id + '/clients/' + CID, { phone: PHONE }, HV);

    // -- the memory: the card outlives its plans, for the years the venue chose --
    patchRaw('plan:' + W.planId, o => { o.weddingDate = athensDay(-400); });
    await mod.sweep(env);
    ok(!m.has('plan:' + W.planId) && m.has('vcli:' + V.id + ':' + CID), 'memory: a year after the event the plan is deleted, the client card stays');
    r = await call('GET', '/venues/' + V.id + '/clients/' + CID, undefined, HV);
    ok(r.d.client.past.length === 1 && r.d.client.past[0].label === 'Γάμος Λαμπράκη' && r.d.client.past[0].kind === 'wedding' && r.d.client.past[0].date === athensDay(-400)
      && r.d.client.events.length === 1 && r.d.client.memory.held === true, 'memory: it remembers the event by name, kind and date; the baptism still holds the clock', r.d.client);
    ok((await call('DELETE', '/venues/' + V.id + '/weddings/' + WB.planId, undefined, HV)).status === 200 && raw('venue:' + V.id).trash.find(t => t.planId === WB.planId).clientId === CID,
      'memory: an event moved to the trash keeps its card');
    r = await call('GET', '/venues/' + V.id + '/clients/' + CID, undefined, HV);
    ok(r.d.client.memory.held === true && r.d.client.events[0].deleted === true && !('planId' in r.d.client.events[0]), 'memory: … and still holds the clock while it is there', r.d.client.events);
    ok(!(await vget()).clients.some(c => c.id === CID), 'memory: a card with an event still standing is not in the memory list');
    patchRaw('plan:' + WB.planId, o => { o.purgeAt = Date.now() - 1000; });
    await mod.sweep(env);
    r = await call('GET', '/venues/' + V.id + '/clients/' + CID, undefined, HV);
    ok(!m.has('plan:' + WB.planId) && r.d.client.past.length === 2 && r.d.client.past.some(p => p.deleted && p.kind === 'baptism' && p.label === 'Βάπτιση Λαμπράκη') && r.d.client.memory.held === false,
      'memory: emptied from the trash, the event joins the past (marked deleted) and the clock runs', r.d.client);
    d = await vget();
    let mc = d.clients.find(c => c.id === CID);
    ok(mc && mc.name === NAME && mc.phone === PHONE && mc.last.label === 'Γάμος Λαμπράκη' && mc.forgetAt === plusY(r.d.client.memory.lastTouch, 5) && r.d.client.memory.lastTouch === today,
      'memory: the sheet lists the card with its last event and the date it will be forgotten (5 years)', { mc, mem: r.d.client.memory });
    ok((await call('PUT', '/venues/' + V.id + '/memory', { years: 7 }, HV)).status === 400 && (await call('PUT', '/venues/' + V.id + '/memory', { years: 0 }, HV)).status === 400,
      'memory: the venue picks 1 to 5 years, nothing else');
    r = await call('PUT', '/venues/' + V.id + '/memory', { years: 2 }, HV);
    d = await vget(); mc = d.clients.find(c => c.id === CID);
    ok(r.status === 200 && d.clientYears === 2 && mc.forgetAt === plusY(today, 2), 'memory: a venue that keeps cards 2 years sees the shorter date at once', mc);
    // one card three years back (gone at 2 years), one a year back (stays)
    patchRaw('vcli:' + V.id + ':' + CID, o => { const t = realNow() - 3 * 366 * DAYMS; o.createdAt = t; o.past.forEach(p => { p.date = athensYmd(t); }); });
    const W1 = (await call('POST', '/venues/' + V.id + '/weddings', { label: 'Φ3 πέρσι', date: athensDay(25) }, HV)).d;
    const C1 = (await call('PUT', '/venues/' + V.id + '/weddings/' + W1.planId + '/client', { name: 'Φ3 Πρόσφατος' }, HV)).d.client.id;
    patchRaw('plan:' + W1.planId, o => { o.weddingDate = athensDay(-400); });
    await mod.sweep(env);
    patchRaw('vcli:' + V.id + ':' + C1, o => { const t = realNow() - 366 * DAYMS; o.createdAt = t; o.past.forEach(p => { p.date = athensYmd(t); }); });
    const live = (await call('PUT', '/venues/' + V.id + '/weddings/' + WS.planId + '/client', { name: 'Φ3 με εκδήλωση' }, HV)).d.client.id;
    patchRaw('vcli:' + V.id + ':' + live, o => { o.createdAt = realNow() - 4 * 366 * DAYMS; });
    const sw = await nightly();
    ok(!m.has('vcli:' + V.id + ':' + CID) && sw.clientsForgotten >= 1, 'memory: the nightly pass forgets a card on the venue\'s date (3 years back, kept 2)', sw);
    ok(m.has('vcli:' + V.id + ':' + C1) && m.has('vcli:' + V.id + ':' + live), 'memory: not before its date, and never while its event exists, however old the card');
    ok(!(await vget()).clients.some(c => c.id === CID) && (await call('GET', '/venues/' + V.id + '/clients/' + CID, undefined, HV)).status === 404, 'memory: the forgotten card is gone from the sheet');
    m.set('vcli:goneVenue000:abcdefgh0001', JSON.stringify({ id: 'abcdefgh0001', createdAt: realNow() }));
    await nightly();
    ok(!m.has('vcli:goneVenue000:abcdefgh0001'), 'memory: a card whose venue is gone goes with the next nightly pass');

    // -- erased now, on request --
    r = await call('DELETE', '/venues/' + V.id + '/clients/' + live, undefined, HV);
    ok(r.status === 200 && !m.has('vcli:' + V.id + ':' + live) && !raw('venue:' + V.id).weddings.find(x => x.planId === WS.planId).clientId && (await rowOf(WS.planId)).client === null,
      'erasure: the venue erases a card at once; its event stays, without a card');
    ok((await call('DELETE', '/venues/' + V.id + '/clients/' + live, undefined, HV)).status === 404, 'erasure: (once)');
    ok((await call('GET', '/venues/' + V.id + '/clients/..%2F' + CID, undefined, HV)).status === 404 && (await call('GET', '/venues/' + V.id + '/clients/x', undefined, HV)).status === 404,
      'erasure: a card id that is not one opens nothing');

    // -- what dpa.html and privacy.html promise is what the server does --
    const fs3 = await import('node:fs'), page = f => fs3.readFileSync(path.join(root, f), 'utf8');
    const dpa = page('dpa.html'), priv = page('privacy.html');
    ok((await vget(HV2, V2.id)).clientYears === 5 && /<b>από 1 έως 5 έτη μετά την τελευταία εκδήλωση του πελάτη<\/b> \(προεπιλογή: 5 έτη\)/.test(dpa)
      && /<b>1 to 5 years after the client's last event<\/b> \(default: 5 years\)/.test(dpa),
      'pages: dpa §4 says 1 to 5 years after the last event, 5 by default — the default a venue gets — in Greek and English');
    ok(/<b>από 1 έως 5 χρόνια μετά την τελευταία του εκδήλωση<\/b>/.test(priv) && /<b>1 to 5 years after the client's last event<\/b>/.test(priv),
      'pages: privacy says the same period, in both languages');
    ok([dpa, priv].every(t => /πότε το Κτήμα αντέγραψε τον σύνδεσμο του πελάτη|πότε το κτήμα αντέγραψε τον σύνδεσμο του πελάτη/.test(t) && /άνοιξε για πρώτη φορά/.test(t)
      && /when the [Vv]enue copied the client's link/.test(t) && /first opened it/.test(t)), 'pages: both name the three dates, in both languages');
    ok(/τη βλέπει μόνο το Κτήμα, ποτέ ο πελάτης/.test(dpa) && /seen only by the Venue, never by the client/.test(dpa) && /Την καρτέλα τη βλέπει μόνο το κτήμα, ποτέ ο πελάτης/.test(priv)
      && /Only the venue sees the card, never the client/.test(priv), 'pages: both say the client never sees the card');
    ok(/γάμους, βαπτίσεις, γιορτές και εταιρικές εκδηλώσεις/.test(dpa) && /weddings, baptisms, parties and company events/.test(dpa), 'pages: the DPA covers all four kinds');
    // §0 of terms and privacy defines «εκδήλωση» for the whole page: it was left at γάμος/βάπτιση for days after the γιορτή went live
    const sec0 = (t, h) => (t.split(h)[1] || '').split('<h2>')[0];
    const sec0s = ['terms.html', 'privacy.html'].map(f => { const t = page(f);
      return { f, t, el: sec0(t, '<h2>0. Τι σημαίνει «εκδήλωση»</h2>'), en: sec0(t, /<h2>0\. What .event. means<\/h2>/) }; });
    ok(sec0s.every(s => /<b>γιορτή<\/b>/.test(s.el) && /<b>εταιρική εκδήλωση<\/b>/.test(s.el) && /για τα τέσσερα είδη/.test(s.el) && /σε μια γιορτή, όποιος την οργανώνει/.test(s.el) && /σε μια εταιρική εκδήλωση, η εταιρεία/.test(s.el)
      && /<b>party<\/b>/.test(s.en) && /<b>company event<\/b>/.test(s.en) && /all four kinds/.test(s.en) && /at a party, whoever organises it/.test(s.en) && /at a company event, the company/.test(s.en)),
      'pages: terms and privacy §0 name the γιορτή, and who «the couple» is at one, in Greek and English', sec0s.map(s => ({ f: s.f, el: s.el.slice(0, 80), en: s.en.slice(0, 80) })));
    ok(sec0s.every(s => !/γάμ(ο|ος) ή βάπτιση|γάμους και βαπτίσεις|wedding or (a )?baptism|weddings and baptisms|wedding and baptism/.test(s.t)),
      'pages: no two-kind list (γάμος ή βάπτιση, weddings and baptisms) is left on terms or privacy');
    // the home page and the venue console said «γάμους και βαπτίσεις» in some twenty places for days after the γιορτή went live,
    // in tags (Γάμοι <i>και</i> βαπτίσεις), in the mailto bodies (percent-encoded) and in the search-engine data
    // read twice: as it stands (meta content and hrefs are attributes) and with the tags taken out (a list split by <i> or <b>)
    const visible = t => { t = t.replace(/<!--[\s\S]*?-->/g, '').replace(/(^|\s)\/\/\s.*$/gm, '')
      .replace(/(%[0-9A-F]{2})+/gi, s => { try { return decodeURIComponent(s); } catch { return s; } }).replace(/&amp;/g, '&');
      return t + '\n' + t.replace(/<[^>]+>/g, ''); };
    const TWO_KINDS = /γάμ(ος|ο|ου) (ή|&) βάπτισ|γάμ(οι|ους) και (για |οι |τις )?βαπτίσ|γάμος» ή «νέα βάπτισ|wedding or (a )?baptism|weddings and baptisms|wedding and baptism/i;
    // not the γιορτή guide: its «Οργανώνετε γάμο ή βάπτιση;» rightly points to the other two kinds
    const homeVenue = ['index.html', 'venue.html', 'plano-trapezion-vaptisis.html'].map(f => ({ f, hit: (visible(page(f)).match(TWO_KINDS) || [])[0] }));
    ok(homeVenue.every(p => !p.hit), 'pages: no two-kind list is left on the home page, the venue console or the βάπτιση guide, comments aside', homeVenue);
    const ld = JSON.parse(page('index.html').split('<script type="application/ld+json">')[1].split('</script>')[0]);
    ok(/γιορτ/.test(ld.description) && /γιορτ/.test(ld.audience.audienceType) && ld.offers.filter(o => o.price !== '0').every(o => /γιορτ/.test(o.name + o.description)),
      'pages: the home page\'s search-engine data still parses, and it and both priced offers name the γιορτή');

    // -- two first saves at once make one card, not two --
    const WT = (await call('POST', '/venues/' + V.id + '/weddings', { label: 'Φ3 δύο αποθηκεύσεις', date: athensDay(40) }, HV)).d;
    const cards = () => [...m.keys()].filter(k => k.startsWith('vcli:' + V.id + ':')).length, nCards = cards();
    const [t1, t2] = await Promise.all([
      call('PUT', '/venues/' + V.id + '/weddings/' + WT.planId + '/client', { name: 'Φ3 Ταυτόχρονος' }, HV),
      call('PUT', '/venues/' + V.id + '/weddings/' + WT.planId + '/client', { notes: 'Φ3 σημείωση ταυτόχρονη' }, HV)]);
    const tid = raw('venue:' + V.id).weddings.find(x => x.planId === WT.planId).clientId, tc = raw('vcli:' + V.id + ':' + tid);
    ok(t1.status === 200 && t2.status === 200 && t1.d.client.id === tid && t2.d.client.id === tid && cards() === nCards + 1
      && tc.name === 'Φ3 Ταυτόχρονος' && tc.notes === 'Φ3 σημείωση ταυτόχρονη', 'card: two first saves at once make one card, with both saves on it', { t1: t1.d, t2: t2.d, tc });

    // -- erased from the trash by the admin (an erasure request): the card keeps the event, as the sweep does --
    const WE = (await call('POST', '/venues/' + V.id + '/weddings', { label: 'Φ3 ακυρώθηκε', date: athensDay(45), kind: 'party' }, HV)).d;
    const CE = (await call('PUT', '/venues/' + V.id + '/weddings/' + WE.planId + '/client', { name: 'Φ3 Ακύρωση' }, HV)).d.client.id;
    await call('DELETE', '/venues/' + V.id + '/weddings/' + WE.planId, undefined, HV);
    ok((await call('DELETE', '/admin/venues/' + V.id + '/trash/' + WE.planId, undefined, OWN)).status === 200 && !m.has('plan:' + WE.planId), 'memory: the admin erases an event from the trash');
    r = await call('GET', '/venues/' + V.id + '/clients/' + CE, undefined, HV);
    mc = (await vget()).clients.find(c => c.id === CE);
    ok(r.d.client.events.length === 0 && r.d.client.past.length === 1 && r.d.client.past[0].deleted && r.d.client.past[0].kind === 'party' && r.d.client.past[0].label === 'Φ3 ακυρώθηκε'
      && mc && mc.last && mc.last.deleted === true && mc.last.date === athensDay(45),
      'memory: … its card keeps the event, marked deleted, and the sheet row shows it when it is all the client had', { c: r.d.client, mc });

    // -- no admin endpoint returns a venue's client data --
    const WA =(await call('POST', '/venues/' + V.id + '/weddings', { label: 'Φ3 έλεγχος διαχειριστή', date: athensDay(30) }, HV)).d;
    const CA = (await call('PUT', '/venues/' + V.id + '/weddings/' + WA.planId + '/client', { name: NAME, phone: PHONE, email: EMAIL, notes: NOTE, next: { text: STEP, due: today } }, HV)).d.client.id;
    await call('POST', '/venues/' + V.id + '/weddings/' + WA.planId + '/sent', {}, HV);
    const adminOut = [];
    for (const u of ['/admin/customers', '/admin/customers/v:' + V.id, '/admin/venues', '/admin/venues/' + V.id + '/trash', '/admin/support', '/admin/diagnostics', '/admin/books',
      '/admin/couples', '/admin/signups', '/admin/settings', '/admin/lookup?q=' + encodeURIComponent('Φάση3'), '/admin/lookup?q=' + encodeURIComponent(EMAIL),
      '/admin/lookup?q=' + encodeURIComponent('6955731842'), '/admin/lookup?q=' + encodeURIComponent('Λαμπράκη'), '/admin/test/data'])
      { const a = (await call('GET', u, undefined, OWN)).d; adminOut.push(u.replace(/\?.*/, '') + ' ' + JSON.stringify(u.includes('?q=') ? a.results : a)); }   // a lookup repeats the words he typed: only its results count
    const all = adminOut.join('\n');
    ok(adminOut.length === 15 && /Φάση3 Κτήμα/.test(all), 'admin: (the venue itself is there, in ' + adminOut.length + ' answers)');
    ok(![NAME, PHONE, '6955731842', EMAIL, NOTE, STEP, CA].some(s => all.includes(s)), 'admin: no answer carries a venue client\'s name, phone, email, notes, next step or card id',
      [NAME, PHONE, EMAIL, NOTE, STEP, CA].filter(s => all.includes(s)));
    ok(!/"(clientId|linkAt|seenAt|savedAt|clientSavedAt|clientYears)"/.test(all), 'admin: nor the sheet\'s dates or the venue\'s memory setting');
    ok(!/vcli:/.test(all), 'admin: nor a card\'s key');

    // -- the venue goes, its cards go --
    ok((await call('DELETE', '/admin/venues/' + V.id, undefined, OWN)).status === 200 && ![...m.keys()].some(k => k.startsWith('vcli:' + V.id + ':')),
      'erasure: erasing a venue takes all its client cards with it');
    ok(m.has('vcli:' + V2.id + ':' + raw('venue:' + V2.id).weddings[0].clientId), 'erasure: … and no other venue\'s');
  } finally {
    Date.now = realNow;
  }
}

// ---------- 24. phase 4: every contact lands in his sheet — «+ Νέα επαφή», «Γνωστός πελάτης», «Έγινε πελάτης», the 2 years ----------
{
  const keepMail = env.MAIL, realNow = Date.now, DAYMS = 86400000;
  const today = athensDay(0), plusY = (ymd, n) => (+ymd.slice(0, 4) + n) + ymd.slice(4);
  const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  const cardOf = key => call('GET', '/admin/customers/' + encodeURIComponent(key), undefined, OWN);
  const on = (method, key, sub, body, h = OWN) => call(method, '/admin/customers/' + encodeURIComponent(key) + '/' + sub, body, h);
  const rowOf = async key => (await call('GET', '/admin/customers', undefined, OWN)).d.customers.find(x => x.key === key);
  const lead = (b, h = OWN) => call('POST', '/admin/leads', b, h);
  const match = (b, h = OWN) => call('POST', '/admin/match', b, h);
  const nightly = async () => {   // the nightly pass, at an hour it runs (section 22)
    m.delete('meta:memory');
    const t = realNow(), hr = +new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Athens', hour: '2-digit', hourCycle: 'h23' }).format(new Date(t));
    Date.now = () => (hr >= 4 ? t : t + (5 - hr) * 3600000); try { return await mod.sweep(env); } finally { Date.now = realNow; }
  };
  try {
    delete env.MAIL;
    // -- the owner only --
    const VX = (await call('POST', '/admin/venues', { name: 'Φ4 Κτήμα κλειδί' }, OWN)).d;
    const L0 = (await lead({ name: 'Φ4 Έλεγχος κλειδιού', phone: '6900000001', source: 'phone' })).d;
    for (const [h, what] of [[{}, 'no key'], [{ 'X-Owner-Key': 'wrong' }, 'a wrong key'], [{ 'X-Venue-Key': VX.key }, "a venue's key"]]) {
      const st = [(await lead({ name: 'x' }, h)).status, (await match({ phone: '6900000001' }, h)).status,
        (await on('POST', L0.key, 'contact', { source: 'phone' }, h)).status, (await on('PATCH', L0.key, 'lead', { name: 'y' }, h)).status,
        (await on('POST', L0.key, 'stage', { stage: 2 }, h)).status, (await on('POST', L0.key, 'forget', {}, h)).status];
      ok(st.every(s => s === 403), 'contacts: create, «Γνωστός πελάτης», a contact, edit, stage and forget all refuse ' + what, st);
    }
    ok(raw('lead:' + L0.lead.id).name === 'Φ4 Έλεγχος κλειδιού' && leadStageOf(raw('lead:' + L0.lead.id)) === 1, 'contacts: … and none of them changed anything');

    // -- «+ Νέα επαφή»: what he types, checked --
    const bad = [[{}, 'empty'], [{ source: 'phone', text: 'μόνο μια γραμμή' }, 'empty'], [{ name: 'x', email: 'όχι-email' }, 'bad_email'],
      [{ name: 'x', phone: '12345' }, 'bad_phone'], [{ name: 'x', phone: '0044 7700 900123' }, 'bad_phone'], [{ name: 'x', type: 'venue', afm: '123456789' }, 'bad_afm'],
      [{ name: 'x', date: '2027-02-30' }, 'bad_date'], [{ name: 'x', next: { text: 'κάτι', due: 'αύριο' } }, 'bad_date']];
    for (const [b, err] of bad) { const r = await lead(b); ok(r.status === 400 && r.d.error === err, 'contacts: «' + JSON.stringify(b) + '» is refused (' + err + ')', r.d); }
    let r = await lead({ name: '  Μαρία Φ4 Παπαδάκη  ', phone: '697 111 2233', source: 'phone', type: 'parents', date: athensDay(90), place: 'Κτήμα Ελιά',
      text: 'Βάπτιση τον Ιανουάριο, 120 άτομα', stage: 2, next: { text: 'Να της στείλω την τιμή', due: athensDay(1) } });
    const LA = r.d.key, LAid = LA.slice(2);
    ok(r.status === 200 && /^l:[A-Za-z0-9]{12}$/.test(LA) && r.d.lead.name === 'Μαρία Φ4 Παπαδάκη' && r.d.lead.phone === '+306971112233' && r.d.lead.type === 'parents' && r.d.lead.stage === 2,
      'contacts: a phone contact: name, number (as one we can ring), what they are, the stage he picked', r.d);
    let row = await rowOf(LA);
    ok(row && row.stage === 2 && row.type === 'parents' && row.next === athensDay(90) && row.nextKind === 'baptism' && row.phone === '+306971112233' && row.step.text === 'Να της στείλω την τιμή'
      && !row.flags.length && row.upcoming === 0 && row.total === 0, 'contacts: it is on the sheet: Σε συζήτηση, the date they named as its next event, the next step', row);
    r = await lead({ email: 'f4-new@example.gr', source: 'instagram', type: 'couple' });
    const LB = r.d.key;
    row = await rowOf(LB);
    ok(r.status === 200 && row.stage === 1 && row.flags.includes('lead_new') && row.name === '' && row.email === 'f4-new@example.gr', 'contacts: one not answered yet is «Νέα επαφή» and joins «Θέλουν εμένα»; an address alone is enough', row);
    r = await lead({ name: 'Φ4 Ξένος', phone: '+44 7700 900123', type: 'couple', afm: '800000419', source: 'telepathy', stage: 9 });
    ok(r.status === 200 && r.d.lead.phone === '+447700900123' && r.d.lead.afm === '' && r.d.lead.source === 'other' && r.d.lead.stage === 1,
      'contacts: a foreign number with its +; no ΑΦΜ for a couple; an unknown source is «άλλο», an unknown stage «Νέα επαφή»', r.d);

    // -- the card --
    let cd = (await cardOf(LA)).d;
    ok(cd.customer.key === LA && cd.lead.place === 'Κτήμα Ελιά' && cd.lead.date === athensDay(90) && cd.source === 'phone' && cd.notes === '' && cd.events.length === 0,
      'card: a contact\'s card: where, when, how it came', cd);
    ok(cd.timeline.length === 1 && cd.timeline[0].code === 'act' && cd.timeline[0].act === 'contact' && cd.timeline[0].src === 'phone' && cd.timeline[0].text === 'Βάπτιση τον Ιανουάριο, 120 άτομα',
      'card: the first contact is on its timeline, with how it came and the line he wrote', cd.timeline);
    ok(cd.memory.years === 2 && cd.memory.held === null && cd.memory.lastTouch === today && cd.memory.forgetAt === plusY(today, 2), 'card: a contact is remembered 2 years after the last contact', cd.memory);
    ok((await on('PUT', LA, 'notes', { notes: 'Θέλει και candy bar' })).status === 200 && raw('lead:' + LAid).notes === 'Θέλει και candy bar'
      && (await on('POST', LA, 'timeline', { kind: 'call', text: 'Δεν το σήκωσε' })).status === 200, 'card: notes and «Τηλεφώνησα» work on a contact as on any card');

    // -- the stages he sets --
    r = await on('POST', LA, 'stage', { stage: 3 });
    ok(r.status === 200 && r.d.lead.stage === 3 && (await rowOf(LA)).stage === 3, 'stage: «Αναμένεται πληρωμή»', r.d);
    ok((await on('POST', LA, 'stage', { stage: 5 })).status === 400 && (await on('POST', LA, 'stage', { stage: 8 })).status === 400 && (await on('POST', LA, 'stage', { stage: 8, reason: 'bored' })).status === 400,
      'stage: only 1–3, or 8 with a reason from the list; 4–7 are the system\'s');
    ok((await on('POST', 'c:' + 'nope', 'stage', { stage: 2 })).status === 404, 'stage: … and only on a contact');
    r = await on('POST', LB, 'stage', { stage: 8, reason: 'price', text: 'Βρήκαν κάτι δωρεάν' });
    cd = (await cardOf(LB)).d;
    ok(r.status === 200 && cd.customer.stage === 8 && cd.lead.lost.reason === 'price' && !cd.customer.flags.length && cd.customer.next === null
      && cd.timeline.some(e => e.code === 'stage' && e.stage === 8 && e.reason === 'price') && cd.timeline.some(e => e.code === 'act' && e.text === 'Βρήκαν κάτι δωρεάν'),
      '«Δεν προχώρησε»: stage 8 with the reason and his line on the timeline, out of «Θέλουν εμένα»', cd);
    await on('PUT', LB, 'next', { text: 'x', due: today });
    await on('POST', LB, 'stage', { stage: 8, reason: 'no_reply' });
    ok(!raw('lead:' + LB.slice(2)).nextStep && raw('lead:' + LB.slice(2)).lost.reason === 'no_reply', '«Δεν προχώρησε» clears the next step');
    ok(cd.memory.years === 2, '«Δεν προχώρησε»: still the 2-year clock');

    // -- «Επεξεργασία…» --
    r = await on('PATCH', LA, 'lead', { place: 'Κτήμα Ελιά Νέα', email: 'maria-f4@example.gr' });
    ok(r.status === 200 && r.d.lead.place === 'Κτήμα Ελιά Νέα' && r.d.lead.email === 'maria-f4@example.gr' && r.d.lead.phone === '+306971112233' && r.d.lead.stage === 3,
      'edit: what he changes changes, the rest stays (the stage too)', r.d);
    ok((await on('PATCH', LA, 'lead', { email: 'κακό' })).status === 400 && (await on('PATCH', LA, 'lead', { name: '', email: '', phone: '' })).status === 400
      && raw('lead:' + LAid).email === 'maria-f4@example.gr', 'edit: a bad address, or nothing left to find them by, is refused and changes nothing');

    // -- «Γνωστός πελάτης» --
    const CK = (await call('POST', '/admin/couples', { name: 'Φ4 Ζεύγος γνωστό', email: 'known-f4@example.gr', contact: 'τηλ. 6944 55 66 77 · ήρθε από την Amelie', weddingDate: athensDay(40) }, OWN)).d;
    const ckey = 'c:' + CK.couple.id;
    const claimK = (await call('POST', '/claim', { token: CK.claimToken, nonce: 'f4k' })).d;
    await call('PUT', '/plans/' + claimK.id, { plan: layout({ guests: { g1: { name: 'Καλεσμένη Φ4Μυστική', note: 'Φ4 αλλεργία σε ξηρούς καρπούς' } } }) }, { 'X-Edit-Key': claimK.editKey });
    await on('POST', ckey, 'timeline', { kind: 'offer', text: 'Τους έστειλα την τιμή για βάπτιση' });
    const VK = (await call('POST', '/admin/venues', { name: 'Φ4 Κτήμα γνωστό', email: 'venue-f4@example.gr', afm: '800000419', notes: 'κ. Νίκος 210 555 9876' }, OWN)).d;
    ok(raw('venue:' + VK.id).afm === '800000419' && (await call('POST', '/admin/venues', { name: 'x', afm: '123' }, OWN)).d.error === 'bad_afm', 'venue: «+ Κτήμα» takes an ΑΦΜ, checked');
    r = await match({ email: '  KNOWN-f4@Example.gr ' });
    ok(r.status === 200 && r.d.matches.length === 1 && r.d.matches[0].key === ckey && same(r.d.matches[0].how, ['email']), 'match: an address, whatever its case', r.d);
    const mk = r.d.matches[0];
    ok(mk.name === 'Φ4 Ζεύγος γνωστό' && mk.events.length === 1 && mk.events[0].kind === 'wedding' && mk.events[0].date === athensDay(40) && /Amelie/.test(mk.notes)
      && mk.said.some(s => s.text === 'Τους έστειλα την τιμή για βάπτιση'), 'match: … with what they had, when, his notes and what was said', mk);
    r = await match({ phone: '+30 694 455 6677' });
    ok(r.d.matches.length === 1 && r.d.matches[0].key === ckey && same(r.d.matches[0].how, ['phone']), 'match: a phone written another way, found inside his notes', r.d);
    r = await match({ afm: '800000419', phone: '2105559876' });
    ok(r.d.matches.length === 1 && r.d.matches[0].key === 'v:' + VK.id && same(r.d.matches[0].how.sort(), ['afm', 'phone']), 'match: a venue by ΑΦΜ and by the phone in its notes, one card', r.d);
    r = await match({ phone: '6971112233' });
    ok(r.d.matches.length === 1 && r.d.matches[0].key === LA && r.d.matches[0].lead.place === 'Κτήμα Ελιά Νέα', 'match: a contact too', r.d);
    ok((await match({ phone: '6971112233', except: LA })).d.matches.length === 0, 'match: … but not the contact being edited');
    ok((await match({ email: 'nobody-f4@example.gr' })).d.matches.length === 0 && (await match({})).d.matches.length === 0 && (await match({ phone: '123', afm: '1' })).d.matches.length === 0,
      'match: nothing for someone new, or for half a number');
    const VC = (await call('POST', '/admin/venues', { name: 'Φ4 Κτήμα με πελάτες', license: { type: 'per_wedding', quota: 5 } }, OWN)).d, HVC = { 'X-Venue-Key': VC.key };
    const WC = (await call('POST', '/venues/' + VC.id + '/weddings', { label: 'Φ4 Οικογένεια Κτήματος', date: athensDay(50) }, HVC)).d;
    await call('PUT', '/venues/' + VC.id + '/weddings/' + WC.planId + '/client', { name: 'Φ4 Πελάτης Κτήματος', phone: '6933 222 111', email: 'venue-client-f4@example.gr' }, HVC);
    ok((await match({ phone: '6933222111' })).d.matches.length === 0 && (await match({ email: 'venue-client-f4@example.gr' })).d.matches.length === 0,
      "match: a venue's own client is never found — what a venue keeps about its clients is not his to see");
    const outs = JSON.stringify([(await match({ email: 'known-f4@example.gr' })).d, (await match({ afm: '800000419' })).d]);
    ok(!/Φ4Μυστική|ξηρούς καρπούς|Φ4 Οικογένεια Κτήματος/.test(outs) && !outs.includes(claimK.id) && !outs.includes(claimK.editKey) && !outs.includes(VK.key || 'none') && !/"(planId|editKey|readKey|claimToken|key)":/.test(outs.replace(/"key":"[vcsl]:[A-Za-z0-9]+"/g, '')),
      'match: no guest, note, plan id, key or token in it', outs.slice(0, 300));

    // -- a known customer: the contact goes on their card, not on a new row --
    const rows0 = (await call('GET', '/admin/customers', undefined, OWN)).d.customers.length;
    r = await on('POST', ckey, 'contact', { source: 'viber', text: 'Ξανά, για τη βάπτιση του μικρού', next: { text: 'Τιμή βάπτισης', due: athensDay(2) } });
    cd = (await cardOf(ckey)).d;
    ok(r.status === 200 && cd.timeline[0].act === 'contact' && cd.timeline[0].src === 'viber' && cd.nextStep.text === 'Τιμή βάπτισης' && cd.nextStep.due === athensDay(2)
      && (await call('GET', '/admin/customers', undefined, OWN)).d.customers.length === rows0, 'known: one tap puts the contact and the next step on their card — no new row', cd.timeline[0]);
    const cAt = raw('couple:' + ckey.slice(2)).contactAt;
    ok(cAt > 0 && (await rowOf(ckey)).last === cAt, 'known: … and «Τελευταία κίνηση» on the sheet moves to it', { cAt, row: await rowOf(ckey) });
    ok((await on('POST', ckey, 'contact', { source: 'viber', next: { text: 'x', due: 'σύντομα' } })).status === 400, 'known: a bad date is refused');
    r = await on('POST', LB, 'contact', { source: 'email', text: 'Το ξανασκέφτηκαν' });
    ok(r.status === 200 && (await rowOf(LB)).stage === 2 && !raw('lead:' + LB.slice(2)).lost, 'known: a contact that «Δεν προχώρησε» and comes back is «Σε συζήτηση» again');
    await on('POST', LB, 'contact', { source: 'phone', stage: 3 });
    ok((await rowOf(LB)).stage === 3 && (await on('POST', LB, 'contact', { stage: 7 })).status === 400, 'known: … and he may move it on with the same tap, only to 1–3');

    // -- «Έγινε πελάτης» --
    await on('POST', LA, 'stage', { stage: 3 });
    const actsBefore = raw('act:' + LA).length, movesBefore = (raw('lead:' + LAid).moves || []).length;
    r = await call('POST', '/admin/couples', { name: 'Μαρία Φ4 Παπαδάκη', email: 'maria-f4@example.gr', kind: 'baptism', weddingDate: athensDay(90), contact: 'τηλ. 697 111 2233', fromLead: LAid }, OWN);
    const CC = r.d.couple;
    ok(r.status === 200 && CC && !m.has('lead:' + LAid) && !m.has('act:' + LA) && !(raw('leads:index') || []).includes(LAid), '«Έγινε πελάτης»: the customer is made and the contact is gone', r.d);
    cd = (await cardOf('c:' + CC.id)).d;
    ok(cd.source === 'phone' && raw('couple:' + CC.id).fromLead.source === 'phone' && cd.timeline.filter(e => e.code === 'act').length === actsBefore
      && cd.timeline.some(e => e.act === 'contact' && e.text === 'Βάπτιση τον Ιανουάριο, 120 άτομα') && cd.timeline.some(e => e.act === 'call' && e.text === 'Δεν το σήκωσε'),
      '«Έγινε πελάτης»: the history carries over, and how they found us', cd.timeline);
    ok(movesBefore > 0 && cd.timeline.filter(e => e.code === 'stage').length === movesBefore && cd.timeline.some(e => e.code === 'stage' && e.stage === 3 && !e.id),
      '«Έγινε πελάτης»: its stage changes carry over as history (not his to delete)', cd.timeline.filter(e => e.code === 'stage'));
    ok(cd.nextStep && cd.nextStep.text === 'Να της στείλω την τιμή' && cd.memory.years === 5 && cd.customer.stage === 4, '«Έγινε πελάτης»: so does the next step; now a buyer, on the 5-year clock', cd.memory);
    ok(!(await rowOf(LA)) && (await cardOf(LA)).status === 404, '«Έγινε πελάτης»: one row, the customer\'s');
    const nCouples = (raw('couples:index') || []).length;
    r = await call('POST', '/admin/couples', { name: 'Δεύτερη φορά', weddingDate: athensDay(90), fromLead: LAid }, OWN);
    ok(r.status === 409 && r.d.error === 'lead_gone' && (raw('couples:index') || []).length === nCouples, '«Έγινε πελάτης» twice (a double tap): refused, and no second customer', r.d);
    ok((await call('POST', '/admin/couples', { name: 'x', weddingDate: athensDay(90), fromLead: '../venue:x' }, OWN)).status === 409, '«Έγινε πελάτης»: a made-up contact id is refused too');
    const LV = (await lead({ name: 'Φ4 Κτήμα Πλάτανος', type: 'venue', afm: '800000420', phone: '2310 123 456', source: 'referral', text: 'Τους σύστησε ο Ηλίας' })).d;
    ok(LV.lead.afm === '800000420', 'contacts: a venue with its ΑΦΜ', LV);
    r = await call('POST', '/admin/venues', { name: 'Φ4 Κτήμα Πλάτανος', afm: '800000420', notes: 'τηλ. 2310 123 456', fromLead: LV.lead.id }, OWN);
    cd = (await cardOf('v:' + r.d.id)).d;
    ok(r.status === 200 && !m.has('lead:' + LV.lead.id) && cd.source === 'referral' && cd.customer.afm === '800000420' && cd.customer.phone === '+302310123456'
      && cd.timeline.some(e => e.act === 'contact' && e.src === 'referral' && e.text === 'Τους σύστησε ο Ηλίας'), '«Έγινε πελάτης» as a venue: ΑΦΜ, phone and history', cd);

    // -- the 2 years, and «Ξέχασέ τον» --
    const LOld = (await lead({ name: 'Φ4 Παλιά επαφή', phone: '6900000077' })).d.lead.id, LYoung = (await lead({ name: 'Φ4 Πρόσφατη επαφή', phone: '6900000078' })).d.lead.id;
    const ago = days => realNow() - days * DAYMS;
    patchRaw('lead:' + LOld, o => { o.createdAt = ago(800); o.moves = [{ at: ago(760), stage: 2 }]; });
    patchRaw('act:l:' + LOld, a => { a.forEach(e => { e.t = ago(750); }); });
    patchRaw('lead:' + LYoung, o => { o.createdAt = ago(800); });
    patchRaw('act:l:' + LYoung, a => { a.forEach(e => { e.t = ago(800); }); a.push({ id: 'recent', t: ago(400), kind: 'call', text: '' }); });
    ok((await cardOf('l:' + LOld)).d.memory.forgetAt < today && (await cardOf('l:' + LYoung)).d.memory.forgetAt > today, 'clock: two years after the last contact; a later call restarts it');
    m.set('act:l:ghostlead0001', JSON.stringify([{ id: 'g', t: 1, kind: 'contact', text: '' }]));
    const sw = await nightly();
    ok(!m.has('lead:' + LOld) && !m.has('act:l:' + LOld) && !(raw('leads:index') || []).includes(LOld) && m.has('lead:' + LYoung), 'clock: the nightly pass forgets a contact whose 2 years are up, and only that one', sw);
    ok(!m.has('act:l:ghostlead0001') && !m.has('books:l:' + LOld), 'clock: a timeline left without its contact goes too; the books keep nothing of someone who never bought');
    r = await on('POST', 'l:' + LYoung, 'forget', {});
    ok(r.status === 200 && r.d.books === false && !m.has('lead:' + LYoung) && !m.has('act:l:' + LYoung) && (await cardOf('l:' + LYoung)).status === 404, '«Ξέχασέ τον»: a contact goes at once, nothing kept');

    // -- a full sheet --
    const idx = raw('leads:index'); m.set('leads:index', JSON.stringify([...idx, ...Array.from({ length: 3000 }, (_, i) => 'pad' + i)]));
    ok((await lead({ name: 'Φ4 Μία ακόμη' })).status === 409, 'contacts: no more than 3000 open contacts');
    m.set('leads:index', JSON.stringify(idx));
    ok((await call('GET', '/admin/customers', undefined, OWN)).status === 200, 'contacts: (the sheet still loads)');

    // -- the pages say it --
    const fs = await import('node:fs'), read = f => fs.readFileSync(path.join(root, f), 'utf8');
    ok(/2 χρόνια μετά την τελευταία επαφή/.test(read('privacy.html')) && /2 years after the last contact/.test(read('privacy.html')), 'pages: privacy says a contact who did not buy is kept 2 years after the last contact, in both languages');
  } finally {
    Date.now = realNow; env.MAIL = keepMail; if (!keepMail) delete env.MAIL;
  }
}
// ---------- 25. phase 4 part B: the site's contact form — a stranger's message becomes a «Νέα επαφή» ----------
{
  const keepMail = env.MAIL, keepOwner = m.get('meta:owner');
  const mails = [];
  env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { mails.push(msg); return true; } };
  m.set('meta:owner', JSON.stringify({ email: 'andreas@example.gr', emailVerified: true, lang: 'el' }));
  const today = athensDay(0);
  let ipN = 0;
  const send = (b, ip) => call('POST', '/contact', b, { 'X-Real-IP': ip || ('192.0.2.' + (++ipN)) });
  const GOOD = { kind: 'baptism', topic: 'start', name: 'Φ4Β Ελένη Μαυρίδου', email: 'eleni-f4b@example.gr', phone: '697 222 3344', date: athensDay(60),
    place: 'Κτήμα Πλάτανος', message: 'Θέλουμε το πλάνο για τη βάπτιση.\nΠερίπου 120 άτομα.', lang: 'el' };
  const leadsBy = e => (raw('leads:index') || []).map(id => m.get('lead:' + id) && raw('lead:' + id)).filter(l => l && l.email === e);
  const cardOf = key => call('GET', '/admin/customers/' + encodeURIComponent(key), undefined, OWN);
  const toOwner = () => mails.filter(x => x.to === 'andreas@example.gr');
  const toThem = e => mails.filter(x => x.to === e);
  const clearRl = () => { for (const k of [...m.keys()]) if (k.startsWith('rl:contact:') || k.startsWith('rlmail:contact') || k.startsWith('rlmailday:contact')) m.delete(k); };
  try {
    clearRl();
    // -- a fixed list of fields, each checked --
    const nLeads = () => (raw('leads:index') || []).length, n0 = nLeads();
    const bad = [[{ ...GOOD, kind: 'funeral' }, 'bad_kind'], [{ ...GOOD, kind: undefined }, 'bad_kind'], [{ ...GOOD, name: '   ' }, 'bad_name'],
      [{ ...GOOD, name: { x: 1 } }, 'bad_name'], [{ ...GOOD, email: 'όχι' }, 'bad_email'], [{ ...GOOD, email: undefined }, 'bad_email'],
      [{ ...GOOD, phone: '12345' }, 'bad_phone'], [{ ...GOOD, date: '2027-02-30' }, 'bad_date'], [{ ...GOOD, date: athensDay(-1) }, 'bad_date'],
      [{ ...GOOD, date: athensDay(365 * 6) }, 'bad_date'], [{ ...GOOD, kind: 'venue', date: athensDay(30) }, 'bad_date']];
    for (const [b, err] of bad) { const r = await send(b, '192.0.2.200'); ok(r.status === 400 && r.d.error === err, 'form: «' + JSON.stringify(b).slice(0, 80) + '» is refused (' + err + ')', r.d); }
    ok(nLeads() === n0 && !mails.length && !m.has('rl:contact:192.0.2.200'), 'form: a refused message writes nothing, mails nobody and spends no budget');

    // -- a good one --
    let r = await send({ ...GOOD, stage: 3, source: 'phone', notes: 'από το bot', afm: '094019245', type: 'venue', lost: { reason: 'price' } });
    ok(r.status === 200 && r.d.ok === true && Object.keys(r.d).length === 1, 'form: a good message is answered {ok:true} and nothing else', r.d);
    let [L] = leadsBy('eleni-f4b@example.gr');
    ok(L && L.source === 'form' && L.type === 'parents' && L.stage === 1 && !L.lost && L.notes === '' && L.afm === '' && L.date === GOOD.date && L.place === 'Κτήμα Πλάτανος'
      && L.phone === '+306972223344' && L.name === 'Φ4Β Ελένη Μαυρίδου' && L.lang === 'el' && !L.noMail,
      'form: it lands as «Νέα επαφή» from «Φόρμα», a baptism (γονείς), with the date and the venue; fields it does not offer are ignored', L);
    const key = 'l:' + L.id;
    let cd = (await cardOf(key)).d;
    ok(cd.customer.stage === 1 && cd.customer.flags.includes('lead_new') && cd.source === 'form' && cd.customer.next === GOOD.date && cd.customer.nextKind === 'baptism',
      'form: on the sheet, in «Θέλουν εμένα», its date as the next event', cd.customer);
    ok(cd.timeline.length === 1 && cd.timeline[0].act === 'contact' && cd.timeline[0].src === 'form'
      && cd.timeline[0].text === 'Θέλει το TakeaSeat — Θέλουμε το πλάνο για τη βάπτιση.\nΠερίπου 120 άτομα.', 'form: what they asked and their words are the first line of its timeline', cd.timeline);
    ok(cd.memory.years === 2 && cd.memory.held === null, 'form: a contact who never bought — the 2-year clock');
    const ack = toThem('eleni-f4b@example.gr');
    ok(ack.length === 1 && /Λάβαμε το μήνυμά σας/.test(ack[0].subject) && !/Ελένη|Μαυρίδου|βάπτιση|120|Πλάτανος/.test(ack[0].subject + ack[0].text) && !ack[0].replyTo,
      'form: they get a fixed «we got it» that repeats nothing they typed', ack[0]);
    let own = toOwner();
    ok(own.length === 1 && own[0].subject === 'Νέο μήνυμα από τη σελίδα: Φ4Β Ελένη Μαυρίδου' && own[0].replyTo === 'eleni-f4b@example.gr'
      && own[0].text.includes('Περίπου 120 άτομα.') && own[0].text.includes('Εκδήλωση: βάπτιση') && own[0].text.includes('+306972223344') && own[0].text.includes('Θέλει το TakeaSeat')
      && own[0].text.includes('https://takeaseat.gr/admin.html') && !own[0].text.includes('Γνωστός πελάτης') && !own[0].text.includes('Έχει ξαναγράψει'),
      'form: he gets the whole message, and a reply goes straight to them', own[0]);

    // -- a stranger's text is tamed --
    r = await send({ kind: 'party', name: 'Φ4Β Κακός\r\nBcc: victim@example.com', email: 'f4b-ctl@example.gr', place: 'Αθήνα\u2028Χ', message: 'α\u0000β\r\n\r\n\r\n\r\nγ' + 'x'.repeat(2000), topic: 'hack', lang: 'xx' });
    [L] = leadsBy('f4b-ctl@example.gr');
    const last = raw('act:l:' + L.id).slice(-1)[0];
    ok(r.status === 200 && L.name === 'Φ4Β Κακός Bcc: victim@example.com' && L.place === 'Αθήνα Χ' && L.lang === 'el' && last.text.startsWith('Ερώτηση — α β\n\nγx')
      && last.text.length === 'Ερώτηση — '.length + 1000 && !toOwner().slice(-1)[0].subject.includes('\n'),
      'form: no line break in a name or a subject, no control characters, the message capped at 1000; an unknown topic is «Ερώτηση»', { name: L.name, len: last.text.length });

    // -- the same address again: the same contact, never a second row --
    mails.length = 0;
    const nBefore = nLeads();
    r = await send({ ...GOOD, topic: 'ask', message: 'Ξέχασα: συνεργάζεται ο Πλάτανος;', phone: '' });
    ok(r.status === 200 && Object.keys(r.d).length === 1 && nLeads() === nBefore && leadsBy('eleni-f4b@example.gr').length === 1,
      'form again: the same answer, and no second contact', r.d);
    cd = (await cardOf(key)).d;
    ok(cd.timeline.filter(e => e.act === 'contact').length === 2 && cd.timeline[0].text === 'Ρωτά αν το κτήμα του δουλεύει με το TakeaSeat — Ξέχασα: συνεργάζεται ο Πλάτανος;'
      && leadsBy('eleni-f4b@example.gr')[0].phone === '+306972223344','form again: the new message joins its timeline; a field left empty takes nothing away', cd.timeline);
    ok(toOwner().length === 1 && toOwner()[0].text.includes('Έχει ξαναγράψει'), 'form again: his mail says they wrote before');
    const LE = leadsBy('eleni-f4b@example.gr')[0];
    await call('POST', '/admin/customers/' + encodeURIComponent(key) + '/stage', { stage: 8, reason: 'no_reply' }, OWN);
    await send({ ...GOOD, message: 'Τελικά το θέλουμε', noMail: true });
    let LE2 = raw('lead:' + LE.id);
    ok(!LE2.lost && LE2.stage === 1 && LE2.moves.slice(-1)[0].stage === 1 && LE2.noMail === true && (await cardOf(key)).d.customer.flags.includes('lead_new'),
      'form again: one that «Δεν προχώρησε» and writes again is «Νέα επαφή», back in «Θέλουν εμένα»', LE2);
    await send({ ...GOOD, message: 'Και κάτι ακόμη', noMail: false });
    ok(raw('lead:' + LE.id).noMail === true, 'decision 6: a «no» sticks — an unticked box later is not a «yes»');
    ok(toOwner().slice(-1)[0].text.includes('Δεν θέλει μηνύματα για άλλη εκδήλωση'), 'decision 6: his mail says it');

    // -- decision 6: the «no» on the form follows them when they buy --
    r = await send({ kind: 'wedding', topic: 'start', name: 'Φ4Β Νίκος & Άννα', email: 'nikos-anna-f4b@example.gr', noMail: true, lang: 'en' });
    const LN = leadsBy('nikos-anna-f4b@example.gr')[0];
    ok(LN.noMail === true && LN.lang === 'en' && LN.type === 'couple' && (await cardOf('l:' + LN.id)).d.noMail === true && (await cardOf('l:' + LN.id)).d.lead.noMail === true,
      'decision 6: the tick is kept on the contact and shown on its card');
    ok(/We received your message/.test(toThem('nikos-anna-f4b@example.gr')[0].subject), 'form: an English form gets the English «we got it»');
    ok((await cardOf('l:' + LN.id)).d.lead.lang === 'en' && cd.lead.lang === 'el', 'form: the card says which language they wrote in, so the ready replies open in it');
    r = await call('POST', '/admin/couples', { name: 'Φ4Β Νίκος & Άννα', email: 'nikos-anna-f4b@example.gr', weddingDate: athensDay(120), fromLead: LN.id }, OWN);
    ok(r.status === 200 && raw('couple:' + r.d.couple.id).noMail === true && (await cardOf('c:' + r.d.couple.id)).d.noMail === true && (await cardOf('c:' + r.d.couple.id)).d.source === 'form',
      'decision 6: «Έγινε πελάτης» carries the «no» and «Φόρμα» to the customer', r.d);

    // -- «Γνωστός πελάτης» on the form's contact --
    mails.length = 0;
    const KC = (await call('POST', '/admin/couples', { name: 'Φ4Β Γνωστό ζευγάρι', email: 'known-f4b@example.gr', contact: 'τηλ. 6955 123 456', weddingDate: athensDay(30) }, OWN)).d;
    await send({ kind: 'baptism', topic: 'start', name: 'Φ4Β Γνωστό ζευγάρι', email: 'known-f4b@example.gr', phone: '6955123456' });
    const LK = leadsBy('known-f4b@example.gr')[0];
    cd = (await cardOf('l:' + LK.id)).d;
    ok(cd.known && cd.known.length === 1 && cd.known[0].key === 'c:' + KC.couple.id && JSON.stringify(cd.known[0].how.sort()) === '["email","phone"]',
      'known: the form\'s contact card shows the customer who already has that address and number', cd.known);
    ok(toOwner()[0].text.includes('Γνωστός πελάτης: Φ4Β Γνωστό ζευγάρι'), 'known: … and his mail says so', toOwner()[0].text);
    ok(!(await cardOf('c:' + KC.couple.id)).d.known, 'known: (only a contact\'s card looks)');

    // -- the bot trap --
    mails.length = 0;
    const nTrap = nLeads();
    r = await send({ ...GOOD, email: 'bot-f4b@example.gr', website: 'http://spam.example' });
    ok(r.status === 200 && r.d.ok === true && nLeads() === nTrap && !leadsBy('bot-f4b@example.gr').length && !mails.length, 'trap: a bot that fills the hidden field is told «sent», and nothing is written or mailed');

    // -- the limits --
    clearRl();
    const ip = '192.0.2.250', codes = [];
    for (let i = 0; i < 6; i++) codes.push((await send({ ...GOOD, email: 'ip' + i + '-f4b@example.gr' }, ip)).status);
    ok(codes.slice(0, 5).every(c => c === 200) && codes[5] === 429 && !leadsBy('ip5-f4b@example.gr').length, 'limits: five a day from one address, the sixth refused and not written', codes);
    clearRl(); mails.length = 0;
    for (let i = 0; i < 4; i++) await send({ ...GOOD, message: 'μήνυμα ' + i });
    ok(toThem('eleni-f4b@example.gr').length === 3 && toOwner().length === 4, 'limits: three «we got it» a day to one address; he still gets every message');
    clearRl(); mails.length = 0;
    m.set('rl:contact:all', JSON.stringify(Array.from({ length: 50 }, () => Date.now())));
    const nFull = nLeads();
    r = await send({ ...GOOD, email: 'flood1-f4b@example.gr' });
    const r2 = await send({ ...GOOD, email: 'flood2-f4b@example.gr' });
    ok(r.status === 503 && r.d.error === 'busy' && r2.status === 503 && nLeads() === nFull && !toThem('flood1-f4b@example.gr').length,
      'limits: 50 messages in 24 hours close the form — nothing written, no «we got it»', [r.d, r2.d]);
    ok(toOwner().length === 1 && /έκλεισε για σήμερα/.test(toOwner()[0].subject), 'limits: he is told once that it closed, not once per refused message', toOwner().map(x => x.subject));
    clearRl();
    const idx = raw('leads:index'); m.set('leads:index', JSON.stringify([...idx, ...Array.from({ length: 3000 }, (_, i) => 'pad' + i)]));
    r = await send({ ...GOOD, email: 'full-f4b@example.gr' });
    ok(r.status === 503 && !leadsBy('full-f4b@example.gr').length, 'limits: a full «Πελάτες» refuses a new contact', r.d);
    m.set('leads:index', JSON.stringify(idx));
    clearRl();

    // -- the pages say it --
    const fs = await import('node:fs'), read = f => fs.readFileSync(path.join(root, f), 'utf8');
    const page = read('epikoinonia.html');
    ok(/fetch\(["']\/contact["']/.test(page) && /name="website"/.test(page) && /id="f_nomail"/.test(page) && /"application\/json"/.test(page),
      'page: epikoinonia.html posts JSON to /contact, with the trap and the decision-6 tick');
    for (const f of ['index.html', 'plano-trapezion-gamou.html', 'plano-trapezion-vaptisis.html', 'plano-trapezion-giortis.html', 'plano-trapezion-etairikis-ekdilosis.html', 'dorean-schedio-trapezion.html'])
      ok(!/mailto:info@takeaseat\.gr\?/.test(read(f)) && /href="\/epikoinonia\.html\?kind=/.test(read(f)), 'page: ' + f + ' — every «write to us» button opens the form');
    ok(/epikoinonia\.html/.test(read('sitemap.xml')), 'page: the form is in the sitemap');
    ok(/φόρμα επικοινωνίας/.test(read('privacy.html')) && /contact form/.test(read('privacy.html')), 'page: privacy names the contact form, in both languages');
  } finally {
    env.MAIL = keepMail; if (!keepMail) delete env.MAIL;
    if (keepOwner) m.set('meta:owner', keepOwner); else m.delete('meta:owner');
    clearRl();
  }
}
// ---------- 26. phase 5: payments — expected, received, refunded, cancelled; totals; the books outlive the customer ----------
{
  const keepMail = env.MAIL;
  const on = (method, key, sub, body, h = OWN) => call(method, '/admin/customers/' + encodeURIComponent(key) + '/' + sub, body, h);
  const cardOf = async key => (await call('GET', '/admin/customers/' + encodeURIComponent(key), undefined, OWN)).d;
  const rowOf = async key => (await call('GET', '/admin/customers', undefined, OWN)).d.customers.find(x => x.key === key);
  const list = async () => (await call('GET', '/admin/payments', undefined, OWN)).d;
  const today = athensDay(0);
  try {
    delete env.MAIL;
    // -- the worked example, done by hand first (OPERATIONS-PLAN.md §4, phase 5 «done when») --
    //   Κτήμα Α, season 2025 (349 € + ΦΠΑ):  2025-03-10 μεταφορά 432,76 € of which ΦΠΑ 83,76 €        → the season paid
    //   Ζεύγος Β, plan 25 €:                 2025-03-28 IRIS 25,00 €  · 2025-04-02 refund 25,00 € (withdrawal)
    //   Ζεύγος Γ, plan 25 €:                 2025-11-02 μετρητά 25,00 € · 2025-11-03 μετρητά 25,00 € again, then cancelled
    //   Κτήμα Α, other:                      2026-01-05 κάρτα 50,00 € of which ΦΠΑ 9,68 €, «Εκπαίδευση προσωπικού»
    //   2025-03: in 457,76 · out 0 · net 457,76 · ΦΠΑ 83,76 · 2 entries      2025-04: out 25,00 · net −25,00 · 1 entry
    //   2025-11: in 25,00 · net 25,00 · 1 entry (the cancelled one counts nowhere)   2026-01: in 50,00 · ΦΠΑ 9,68 · 1 entry
    //   2025: in 482,76 · out 25,00 · net 457,76 · ΦΠΑ 83,76 · 4 entries      2026: in 50,00 · net 50,00 · ΦΠΑ 9,68 · 1 entry
    //   season «2025»: in 432,76 · net 432,76 · ΦΠΑ 83,76 · 1 entry
    const VA = (await call('POST', '/admin/venues', { name: 'Πληρ. Κτήμα Α', license: { type: 'seasonal', seasonStart: '2025-04-01', seasonEnd: '2025-10-31' } }, OWN)).d;
    const KA = 'v:' + VA.id;
    const CB = (await call('POST', '/admin/couples', { name: 'Πληρ. Ζεύγος Β', email: 'pay-b@example.gr', weddingDate: athensDay(60) }, OWN)).d.couple;
    const KB = 'c:' + CB.id;
    const CG = (await call('POST', '/admin/couples', { name: 'Πληρ. Ζεύγος Γ', weddingDate: athensDay(90), kind: 'baptism' }, OWN)).d.couple;
    const KG = 'c:' + CG.id;
    const nPays = () => [...m.keys()].filter(k => k.startsWith('ledger:')).reduce((s, k) => s + raw(k).pays.length, 0);
    ok(nPays() === 0, 'payments: nothing recorded before this section (the totals below are the worked example alone)');

    // -- dues appear by themselves --
    let c = await cardOf(KB);
    let due = c.payments.dues[0];
    ok(c.payments.dues.length === 1 && due.what === 'plan' && due.amount === 2500 && !due.plusVat && due.due === athensDay(7) && due.state === 'due' && due.left === 2500 && due.src === 'couple',
      'dues: a new direct customer is expected to pay 25 € (ΦΠΑ included), late a week after', c.payments);
    ok(c.payments.state === 'due' && c.payments.owed === 2500 && (await rowOf(KB)).pay.state === 'due' && !(await rowOf(KB)).flags.includes('pay_overdue'), 'dues: the sheet says «αναμένεται», not late yet');
    ok((await cardOf(KG)).payments.dues[0].kind === 'baptism', 'dues: a baptism bought is a baptism expected');
    c = await cardOf(KA);
    const dueA = c.payments.dues[0];
    ok(c.payments.dues.length === 1 && dueA.what === 'season' && dueA.amount === 34900 && dueA.plusVat && dueA.from === '2025-04-01' && dueA.to === '2025-10-31' && dueA.due === athensDay(7) && dueA.src === 'venue',
      'dues: a venue made by hand with a season is expected to pay 349 € + ΦΠΑ for it', c.payments);
    const VN = (await call('POST', '/admin/venues', { name: 'Πληρ. Κτήμα χωρίς σεζόν' }, OWN)).d;
    ok(!(await cardOf('v:' + VN.id)).payments.dues.length && (await cardOf('v:' + VN.id)).payments.state === null && !m.has('ledger:v:' + VN.id),
      'dues: a venue with no season dates owes nothing yet (no ledger row at all)');

    // -- the owner only, on every new route; contacts and signups have no payments --
    const PR = [['POST', 'pay', { amount: 2500, date: today, method: 'bank', what: 'plan' }], ['PATCH', 'pay/x', { receipt: '1' }], ['POST', 'pay/x/refund', { amount: 1, date: today, method: 'bank', reason: 'x' }],
      ['POST', 'pay/x/cancel', { reason: 'x' }], ['POST', 'dues', { what: 'plan', amount: 2500, due: today }], ['POST', 'dues/x/waive', { reason: 'x' }], ['POST', 'dues/x/unwaive', {}]];
    for (const [h, what] of [[{}, 'no key'], [{ 'X-Owner-Key': 'wrong' }, 'a wrong key'], [{ 'X-Venue-Key': VA.key }, "a venue's key"], [{ 'X-Owner-Key': VA.key }, "a venue's key as the owner's"]]) {
      const st = [];
      for (const [mth, sub, body] of PR) st.push((await on(mth, KB, sub, body, h)).status);
      st.push((await call('GET', '/admin/payments', undefined, h)).status);
      ok(st.every(s => s === 403), 'payments: every route refuses ' + what, st);
    }
    ok(nPays() === 0 && raw('ledger:' + KB).dues.length === 1, 'payments: … and none of those refused calls wrote anything');
    const LD = (await call('POST', '/admin/leads', { name: 'Πληρ. Επαφή', source: 'phone', type: 'couple' }, OWN)).d.key;
    ok((await on('POST', LD, 'pay', { amount: 2500, date: today, method: 'bank', what: 'plan' })).d.error === 'no_payments' && !m.has('ledger:' + LD),
      'payments: a contact has no payments — «Έγινε πελάτης» comes first');
    ok((await on('POST', 'c:nope', 'pay', { amount: 2500, date: today, method: 'bank', what: 'plan' })).status === 404, 'payments: an unknown customer takes none');

    // -- every field is checked --
    const P = (o = {}) => ({ amount: 2500, date: '2025-03-28', method: 'iris', what: 'plan', ...o });
    const bad = [[{ amount: 0 }, 'bad_amount', 'zero'], [{ amount: -2500 }, 'bad_amount', 'negative'], [{ amount: 25.5 }, 'bad_amount', 'not whole cents'],
      [{ amount: '2500' }, 'bad_amount', 'text'], [{ amount: 10000001 }, 'bad_amount', 'over 100.000 €'], [{ vat: 2501 }, 'bad_vat', 'ΦΠΑ above the amount'],
      [{ vat: -1 }, 'bad_vat', 'negative ΦΠΑ'], [{ date: athensDay(1) }, 'bad_date', 'tomorrow'], [{ date: '2019-12-31' }, 'bad_date', 'before 2020'],
      [{ date: '2025-02-30' }, 'bad_date', 'a day that does not exist'], [{ method: 'bitcoin' }, 'bad_method', 'an unknown method'],
      [{ what: 'gift' }, 'bad_what', 'an unknown purpose'], [{ what: 'other' }, 'bad_about', '«άλλο» without saying what']];
    for (const [o, err, what] of bad) { const x = await on('POST', KB, 'pay', P(o)); ok(x.status === 400 && x.d.error === err, 'payments: refused — ' + what, x.d); }
    ok(nPays() === 0, 'payments: … and none of them was recorded');
    ok((await on('POST', KB, 'pay', P({ dueId: 'nope' }))).status === 404, 'payments: against a due that does not exist: refused');

    // -- the worked example, entered --
    let x = await on('POST', KA, 'pay', { amount: 43276, vat: 8376, date: '2025-03-10', method: 'bank', dueId: dueA.id, receipt: 'Α-17', note: 'από τον λογαριασμό της εταιρείας' });
    ok(x.status === 200 && x.d.payments.state === 'paid' && x.d.payments.owed === 0 && x.d.payments.dues[0].state === 'paid' && x.d.payments.dues[0].paid === 34900,
      'paid: 432,76 € with 83,76 € ΦΠΑ pays the 349 € + ΦΠΑ season exactly', x.d.payments);
    const p1 = x.d.payments.pays[0];
    ok(p1.what === 'season' && p1.from === '2025-04-01' && p1.to === '2025-10-31' && p1.dueId === dueA.id && p1.receipt === 'Α-17' && p1.refunded === 0, 'paid: the payment carries what its due was for', p1);
    x = await on('POST', KB, 'pay', P({ dueId: due.id }));
    ok(x.d.payments.state === 'paid' && (await rowOf(KB)).pay.state === 'paid' && (await rowOf(KB)).pay.owed === 0, 'paid: 25 € pays a couple\'s plan; the sheet says «πληρωμένος»');
    const p2 = x.d.payments.pays[0];
    ok((await on('POST', KB, 'pay/' + p2.id + '/refund', { amount: 2500, date: '2025-04-02', method: 'bank' })).d.error === 'bad_reason', 'refund: needs a reason');
    ok((await on('POST', KB, 'pay/' + p2.id + '/refund', { amount: 2501, date: '2025-04-02', method: 'bank', reason: 'υπαναχώρηση' })).d.error === 'more_than_paid', 'refund: never more than was paid');
    ok((await on('POST', KB, 'pay/' + p2.id + '/refund', { amount: 2500, date: '2025-03-27', method: 'bank', reason: 'υπαναχώρηση' })).d.error === 'bad_date', 'refund: never before the payment');
    ok((await on('POST', KB, 'pay/nope/refund', { amount: 2500, date: '2025-04-02', method: 'bank', reason: 'υπαναχώρηση' })).status === 404, 'refund: of a payment that does not exist: refused');
    x = await on('POST', KB, 'pay/' + p2.id + '/refund', { amount: 2500, date: '2025-04-02', method: 'bank', reason: 'υπαναχώρηση εντός 14 ημερών' });
    ok(x.status === 200 && x.d.payments.pays.find(p => p.id === p2.id).refunded === 2500
      && x.d.payments.pays.some(p => p.refundOf === p2.id && p.reason === 'υπαναχώρηση εντός 14 ημερών' && p.dueId === due.id),
      'refund: recorded against the payment', x.d.payments);
    ok(x.d.payments.dues[0].state === 'refunded' && x.d.payments.owed === 0 && x.d.payments.state === null,
      'refund: closes the due, never reopens it (nothing owed, nothing paid to show)', x.d.payments);
    patchRaw('ledger:' + KB, l => { l.dues[0].due = '2025-03-01'; });   // weeks after its date: still not «late»
    ok((await cardOf(KB)).customer.flags.includes('pay_overdue') === false && (await cardOf(KB)).payments.dues[0].state === 'refunded',
      'refund: a refunded due never turns into «καθυστερεί πληρωμή»');
    ok((await on('POST', KB, 'pay/' + x.d.payments.pays.find(p => p.refundOf).id + '/refund', { amount: 1, date: today, method: 'bank', reason: 'x' })).status === 404, 'refund: a refund is not refunded');
    ok((await on('POST', KB, 'pay/' + p2.id + '/cancel', { reason: 'λάθος' })).d.error === 'has_refunds', 'cancel: a refunded payment cannot be cancelled while its refund stands');
    // «Δεν οφείλεται» works on any due, refunded or not
    const dB = (await cardOf(KB)).payments.dues[0];
    ok((await on('POST', KB, 'dues/' + dB.id + '/waive', {})).d.error === 'bad_reason', 'waive: needs a reason');
    x = await on('POST', KB, 'dues/' + dB.id + '/waive', { reason: 'υπαναχώρησαν' });
    ok(x.d.payments.dues[0].state === 'waived' && x.d.payments.owed === 0 && x.d.payments.state === null, 'waive: «Δεν οφείλεται» — nothing owed, and nothing paid to show', x.d.payments);
    ok((await on('POST', KB, 'dues/' + dB.id + '/waive', { reason: 'x' })).d.error === 'already_waived', 'waive: once');
    ok((await on('POST', KB, 'pay', P({ dueId: dB.id, date: today }))).d.error === 'waived', 'waive: nothing is paid against a waived due');

    const dG = (await cardOf(KG)).payments.dues[0];
    x = await on('POST', KG, 'pay', { amount: 2500, date: '2025-11-02', method: 'cash', dueId: dG.id });
    ok(x.d.payments.state === 'paid', 'twice: the first 25 € pays the plan');
    x = await on('POST', KG, 'pay', { amount: 2500, date: '2025-11-03', method: 'cash', dueId: dG.id });
    ok(x.status === 409 && x.d.error === 'already_paid' && x.d.paid === 2500 && nPays() === 4, 'twice: the same plan again is refused until he confirms', x.d);
    x = await on('POST', KG, 'pay', { amount: 2500, date: '2025-11-03', method: 'cash', dueId: dG.id, force: true });
    const p4 = x.d.payments.pays[0];
    ok(x.status === 200 && x.d.payments.dues[0].paid === 5000 && x.d.payments.dues[0].left === 0, 'twice: … and recorded when he does (paid 50 € for 25 €)', x.d.payments);
    ok((await on('POST', KG, 'pay/' + p4.id + '/cancel', {})).d.error === 'bad_reason', 'cancel: needs a reason');
    x = await on('POST', KG, 'pay/' + p4.id + '/cancel', { reason: 'διπλή καταχώρηση' });
    ok(x.d.payments.dues[0].paid === 2500 && x.d.payments.pays.find(p => p.id === p4.id).cancelled.reason === 'διπλή καταχώρηση' && nPays() === 5,
      'cancel: the second one is cancelled, never deleted, and counts nowhere', x.d.payments);
    ok((await on('POST', KG, 'pay/' + p4.id + '/cancel', { reason: 'ξανά' })).d.error === 'already_cancelled', 'cancel: once');
    ok((await on('POST', KG, 'pay/' + p4.id + '/refund', { amount: 100, date: today, method: 'cash', reason: 'x' })).d.error === 'cancelled', 'refund: nothing is refunded from a cancelled payment');

    ok((await on('POST', KA, 'pay', { amount: 5000, vat: 968, date: '2026-01-05', method: 'card', what: 'other' })).d.error === 'bad_about', 'other: says what it was for');
    x = await on('POST', KA, 'pay', { amount: 5000, vat: 968, date: '2026-01-05', method: 'card', what: 'other', about: 'Εκπαίδευση προσωπικού' });
    ok(x.status === 200 && x.d.payments.pays[0].about === 'Εκπαίδευση προσωπικού' && !x.d.payments.pays[0].dueId && x.d.payments.state === 'paid', 'other: a payment no due foresaw is recorded too');

    // -- the totals match the worked example --
    let L = await list();
    const T = L.totals, B = (o, k) => o[k] || {};
    const same = (b, e) => Object.entries(e).every(([k, v]) => b[k] === v);
    ok(same(B(T.months, '2025-03'), { in: 45776, out: 0, net: 45776, vat: 8376, count: 2 }), 'totals: March 2025', T.months['2025-03']);
    ok(same(B(T.months, '2025-04'), { in: 0, out: 2500, net: -2500, vat: 0, count: 1 }), 'totals: April 2025 — the refund', T.months['2025-04']);
    ok(same(B(T.months, '2025-11'), { in: 2500, out: 0, net: 2500, vat: 0, count: 1 }), 'totals: November 2025 — the cancelled payment counts nowhere', T.months['2025-11']);
    ok(same(B(T.months, '2026-01'), { in: 5000, net: 5000, vat: 968, count: 1 }), 'totals: January 2026', T.months['2026-01']);
    ok(Object.keys(T.months).length === 4, 'totals: no other month', Object.keys(T.months));
    ok(same(B(T.years, '2025'), { in: 48276, out: 2500, net: 45776, vat: 8376, count: 4 }) && same(B(T.years, '2026'), { in: 5000, net: 5000, vat: 968, count: 1 }), 'totals: per year', T.years);
    ok(same(B(T.seasons, '2025'), { in: 43276, net: 43276, vat: 8376, count: 1 }) && Object.keys(T.seasons).length === 1, 'totals: per season — only season payments', T.seasons);
    ok(L.ytd.year === today.slice(0, 4) && L.ytd.net === ((T.years[today.slice(0, 4)] || {}).net || 0), 'totals: the year so far is this year\'s net', L.ytd);
    ok(L.payments.length === 6 && L.payments[0].date === '2026-01-05' && L.payments.every(p => p.name && p.type && !p.gone)
      && L.payments.find(p => p.id === p1.id).type === 'venue' && L.payments.find(p => p.id === p4.id).type === 'parents',
      'list: every entry, newest first, with the customer\'s name and type', L.payments.map(p => [p.date, p.type]));

    // -- the receipt number comes later; the amount never changes --
    x = await on('PATCH', KG, 'pay/' + (await cardOf(KG)).payments.pays.find(p => !p.cancelled).id, { receipt: '  ΑΠΥ-203  ', amount: 1, note: 'πλήρωσε η γιαγιά' });
    const pg = x.d.payments.pays.find(p => !p.cancelled);
    ok(pg.receipt === 'ΑΠΥ-203' && pg.amount === 2500 && pg.note === 'πλήρωσε η γιαγιά', 'receipt: added later; an amount in the same call is ignored', pg);
    ok((await on('PATCH', KG, 'pay/' + pg.id, { amount: 1 })).status === 400, 'receipt: a call that only tries to change the amount is refused');

    // -- late: «Θέλουν εμένα» --
    const CL = (await call('POST', '/admin/couples', { name: 'Πληρ. Αργοπορημένοι', weddingDate: athensDay(40) }, OWN)).d.couple, KL = 'c:' + CL.id;
    patchRaw('ledger:' + KL, o => { o.dues[0].due = athensDay(-1); });
    let row = await rowOf(KL);
    ok(row.pay.state === 'late' && row.pay.owed === 2500 && row.flags.includes('pay_overdue'), 'late: a due a day past its date is «καθυστερεί» and joins «Θέλουν εμένα»', row);
    ok((await cardOf(KL)).customer.flags.includes('pay_overdue'), 'late: the card agrees with the row');
    x = await on('POST', KL, 'pay', { amount: 1000, date: today, method: 'bank', dueId: raw('ledger:' + KL).dues[0].id });
    ok(x.d.payments.state === 'late' && x.d.payments.owed === 1500 && x.d.payments.dues[0].paid === 1000, 'partial: 10 € of 25 € leaves 15 € owed, still late', x.d.payments);
    x = await on('POST', KL, 'pay', { amount: 1500, date: today, method: 'bank', dueId: raw('ledger:' + KL).dues[0].id });
    row = await rowOf(KL);
    ok(x.d.payments.state === 'paid' && row.pay.state === 'paid' && !row.flags.includes('pay_overdue'), 'partial: the rest pays it, and the flag goes');

    // -- a due he adds by hand --
    const DB = { what: 'season', amount: 34900, plusVat: true, due: athensDay(30), from: '2027-04-01', to: '2027-10-31' };
    for (const [o, err] of [[{ amount: 0 }, 'bad_amount'], [{ what: 'x' }, 'bad_what'], [{ due: '2027-13-01' }, 'bad_date'], [{ from: '2027-11-01' }, 'bad_season'], [{ what: 'other' }, 'bad_about']])
      ok((await on('POST', KA, 'dues', { ...DB, ...o })).d.error === err, 'manual due: refused — ' + err);
    x = await on('POST', KA, 'dues', DB);
    ok(x.status === 200 && x.d.payments.dues.some(d => d.from === '2027-04-01' && d.src === 'manual' && d.state === 'due') && x.d.payments.state === 'due', 'manual due: added');
    ok((await on('POST', KA, 'dues', DB)).d.error === 'exists', 'manual due: one per season');
    const dM = x.d.payments.dues.find(d => d.src === 'manual');
    await on('POST', KA, 'dues/' + dM.id + '/waive', { reason: 'συμφωνία' });
    x = await on('POST', KA, 'dues/' + dM.id + '/unwaive', {});
    ok(x.d.payments.dues.find(d => d.id === dM.id).state === 'due' && (await on('POST', KA, 'dues/' + dM.id + '/unwaive', {})).d.error === 'not_waived', 'waive: and undone');
    await on('POST', KA, 'dues/' + dM.id + '/waive', { reason: 'συμφωνία για το 2027' });

    // -- renewals: the automatic one is expected; paying it answers «invoice due» --
    const VR = (await call('POST', '/admin/venues', { name: 'Πληρ. Ανανέωση', email: 'pay-r@example.gr', license: { type: 'seasonal', seasonStart: '2025-04-01', seasonEnd: '2025-10-31' } }, OWN)).d, KR = 'v:' + VR.id;
    patchRaw('venue:' + VR.id, o => { o.renewReminders = { '2025-10-31:7': Date.now() }; });
    await mod.sweep(env);
    let v = raw('venue:' + VR.id);
    c = await cardOf(KR);
    const dR = c.payments.dues.find(d => d.src === 'renew');
    ok(v.license.invoiceDue && dR && dR.from === '2026-04-01' && dR.to === '2026-10-31' && dR.due === '2026-05-01' && dR.amount === 34900 && dR.plusVat,
      'renewal: an automatic renewal is expected, 349 € + ΦΠΑ, late a month into the new season', c.payments.dues);
    x = await on('POST', KR, 'pay', { amount: 34900, date: today, method: 'bank', dueId: dR.id });
    ok(x.d.payments.dues.find(d => d.id === dR.id).state === 'paid' && raw('venue:' + VR.id).license.invoiceDue === false, 'renewal: paying the season clears «invoice due»');
    // a renewal marked «invoice due» before payments existed: shown, and stored when paid
    const VI = (await call('POST', '/admin/venues', { name: 'Πληρ. Παλιό τιμολόγιο' }, OWN)).d, KI = 'v:' + VI.id;
    patchRaw('venue:' + VI.id, o => { o.license = { ...o.license, seasonStart: athensDay(-40), seasonEnd: athensDay(320), invoiceDue: true }; });
    c = await cardOf(KI);
    const dI = c.payments.dues[0];
    ok(c.payments.dues.length === 1 && dI.derived && dI.amount === 34900 && dI.plusVat && dI.src === 'invoice' && dI.due === athensDay(-10) && dI.state === 'late' && c.customer.flags.includes('pay_overdue') && !m.has('ledger:' + KI),
      'invoice due: an old «invoice due» shows as a season owed (and late), without writing anything', c.payments);
    x = await on('POST', KI, 'pay', { amount: 10000, date: today, method: 'iris', dueId: dI.id });
    ok(raw('ledger:' + KI).dues.length === 1 && raw('ledger:' + KI).dues[0].id === dI.id && x.d.payments.owed === 24900 && raw('venue:' + VI.id).license.invoiceDue === true,
      'invoice due: a part payment stores it; «invoice due» stays until it is paid', x.d.payments);
    await on('POST', KI, 'pay', { amount: 24900, date: today, method: 'iris', dueId: dI.id });
    ok(raw('venue:' + VI.id).license.invoiceDue === false && (await cardOf(KI)).payments.dues.length === 1, 'invoice due: paid in full, cleared, and not shown twice');

    // -- the free year: «δωρεάν έτος», then expected, then the season bought --
    const VF = (await call('POST', '/admin/venues', { name: 'Πληρ. Δωρεάν' }, OWN)).d, KF = 'v:' + VF.id;
    const freeTo = n => patchRaw('venue:' + VF.id, o => { o.license = { ...o.license, seasonStart: athensDay(n - 365), seasonEnd: athensDay(n), autoRenew: false };
      o.trial = { startedAt: Date.now(), endsAt: Date.now() + n * 86400000, verifiedAt: Date.now(), seasonEnd: athensDay(n), signupId: null }; });
    freeTo(200);
    ok((await rowOf(KF)).pay.state === 'trial' && !(await cardOf(KF)).payments.dues.length, 'free year: «δωρεάν έτος», nothing expected yet');
    freeTo(20);
    c = await cardOf(KF);
    const dT = c.payments.dues[0];
    ok(c.payments.state === 'due' && dT.prospect && dT.from === athensDay(21) && dT.amount === 34900 && !m.has('ledger:' + KF), 'free year: 60 days before its end the next season is expected', c.payments);
    patchRaw('venue:' + VF.id, o => { o.license.seasonEnd = athensDay(-2); o.trial.seasonEnd = athensDay(-2); });
    ok((await cardOf(KF)).payments.state === null && !(await cardOf(KF)).payments.dues.length, 'free year: one that ended unconverted expects nothing (the stage says «Ολοκληρώθηκε»)');
    x = await call('PATCH', '/admin/venues/' + VF.id, { trial: false, license: { type: 'seasonal', seasonStart: athensDay(-1), seasonEnd: athensDay(363) } }, OWN);
    c = await cardOf(KF);
    const dC = c.payments.dues.find(d => d.src === 'convert');
    ok(x.status === 200 && dC && dC.amount === 34900 && dC.plusVat && dC.from === athensDay(-1) && dC.due === athensDay(7) && dC.state === 'due', 'free year: turned into a season, the season is expected (a week at least)', c.payments.dues);
    await call('PATCH', '/admin/venues/' + VF.id, { trial: false }, OWN);
    ok(raw('ledger:' + KF).dues.filter(d => d.src === 'convert').length === 1, 'free year: converting twice expects it once');

    // -- a payment restarts the memory clock --
    const CX = (await call('POST', '/admin/couples', { name: 'Πληρ. Μνήμη χωρίς πληρωμή', weddingDate: athensDay(40) }, OWN)).d.couple;
    for (const cc of [CL, CX]) { m.delete('plan:' + raw('couple:' + cc.id).planId); patchRaw('couple:' + cc.id, o => { o.createdAt = o.paidAt = o.claimAt = Date.now() - 4 * 366 * 86400000; }); }
    const memL = (await cardOf(KL)).memory, memX = (await cardOf('c:' + CX.id)).memory;
    ok(memL.lastTouch === today && memX.lastTouch < today, 'memory: a payment recorded today restarts the clock; without one the purchase date stands', [memL, memX]);

    // -- the timeline --
    const tl = (await cardOf(KB)).timeline.map(e => e.code);
    ok(tl.includes('paid') && tl.includes('refund') && tl.includes('due_waived'), 'timeline: paid, refunded and waived show on the card', tl);
    ok((await cardOf(KG)).timeline.some(e => e.code === 'pay_cancel'), 'timeline: a cancellation too');

    // -- erasure: the books keep the money, not the notes --
    ok((await on('POST', KG, 'forget', {})).status === 200 && !m.has('couple:' + CG.id), 'erasure: the customer is forgotten');
    const lg = raw('ledger:' + KG);
    ok(lg.erasedAt && lg.name === 'Πληρ. Ζεύγος Γ' && !lg.dues.length && lg.pays.length === 2 && lg.pays.every(p => p.note === '') && lg.pays.some(p => p.receipt === 'ΑΠΥ-203')
      && lg.pays.some(p => p.cancelled && p.cancelled.reason === 'διπλή καταχώρηση'), 'erasure: the ledger keeps name, amounts, receipts and reasons; notes and dues go', lg);
    L = await list();
    ok(L.payments.filter(p => p.key === KG).every(p => p.gone && p.name === 'Πληρ. Ζεύγος Γ' && p.type === 'parents') && L.totals.years['2025'].net === 45776,
      'erasure: the payments screen still lists them, and the totals do not move');
    ok((await call('DELETE', '/admin/venues/' + VN.id, undefined, OWN)).status === 200 && !m.has('ledger:v:' + VN.id), 'erasure: a customer who never paid leaves no ledger');
    const CE = (await call('POST', '/admin/couples', { name: 'Πληρ. Χωρίς πληρωμή', weddingDate: athensDay(40) }, OWN)).d.couple;
    ok(m.has('ledger:c:' + CE.id) && (await on('POST', 'c:' + CE.id, 'forget', {})).status === 200 && !m.has('ledger:c:' + CE.id), 'erasure: … not even one with a due he never paid');

    // -- the sheet, the cards and the payments screen carry no key, link or plan id --
    const all = JSON.stringify(await list()) + JSON.stringify(await cardOf(KA)) + JSON.stringify(await cardOf(KB));
    ok(!all.includes(VA.key) && !/"(planId|editKey|readKey|venueKey|token|claimToken)"/.test(all), 'privacy: no key, token or plan id on the payments screen or the card');

    // -- the prices: 25 € with ΦΠΑ and 349 € + ΦΠΑ, for every customer who buys. The ledger was once written with numbers
    //    the site had left a month before, so the last part compares the pages with what a new due really says --
    {
      const couple = async o => 'c:' + (await call('POST', '/admin/couples', { name: 'Τιμή Ζεύγος', weddingDate: athensDay(60), ...o }, OWN)).d.couple.id;
      const venue = async o => 'v:' + (await call('POST', '/admin/venues', { name: 'Τιμή Κτήμα', license: { type: 'seasonal', seasonStart: athensDay(0), seasonEnd: athensDay(200) }, ...o }, OWN)).d.id;
      const first = async key => (await cardOf(key)).payments.dues[0];
      const pay = (key, d, o) => on('POST', key, 'pay', { date: today, method: 'bank', dueId: d.id, ...o });
      for (const [o, what] of [[{}, 'a wedding'], [{ kind: 'baptism' }, 'a baptism'], [{ kind: 'party' }, 'a party'], [{ kind: 'party', custType: 'company' }, 'a company dinner']]) {
        const d = await first(await couple(o));
        ok(d.what === 'plan' && d.amount === 2500 && !d.plusVat && d.left === 2500, 'price: ' + what + ' bought directly is expected at 25 €, ΦΠΑ included', d);
      }
      for (const [o, what] of [[{}, 'a venue season'], [{ custType: 'organiser' }, 'a γραφείο season']]) {
        const d = await first(await venue(o));
        ok(d.what === 'season' && d.amount === 34900 && d.plusVat && d.left === 34900, 'price: ' + what + ' is expected at 349 € + ΦΠΑ', d);
      }

      // to the cent, and what he types about ΦΠΑ
      let k = await couple({}), d = await first(k);
      let x = await pay(k, d, { amount: 2499 });
      ok(x.d.payments.state === 'due' && x.d.payments.dues[0].left === 1, 'price: 24,99 € leaves one cent owed', x.d.payments);
      x = await pay(k, d, { amount: 1 });
      ok(x.d.payments.state === 'paid' && x.d.payments.dues[0].left === 0, 'price: … and that cent pays the plan', x.d.payments);
      k = await venue({}); d = await first(k);
      x = await pay(k, d, { amount: 43275, vat: 8376 });
      ok(x.d.payments.state === 'due' && x.d.payments.dues[0].left === 1, 'price: 432,75 € with 83,76 € ΦΠΑ leaves one cent of the season owed', x.d.payments);
      k = await venue({}); d = await first(k);
      x = await pay(k, d, { amount: 34900 });
      ok(x.d.payments.state === 'paid' && x.d.payments.dues[0].paid === 34900, 'price: 349 € with no ΦΠΑ typed pays the season (only the amount is needed)', x.d.payments);

      // the old prices no longer pay anything new
      k = await couple({}); d = await first(k);
      x = await pay(k, d, { amount: 1900 });
      ok(x.d.payments.state === 'due' && x.d.payments.owed === 600, 'price: the old 19 € against a new plan leaves 6 € owed', x.d.payments);
      k = await venue({}); d = await first(k);
      x = await pay(k, d, { amount: 15996, vat: 3096 });
      ok(x.d.payments.state === 'due' && x.d.payments.owed === 22000, 'price: the old 129 € + ΦΠΑ against a new season leaves 220 € owed', x.d.payments);

      // what stays refused
      k = await venue({}); d = await first(k);
      await pay(k, d, { amount: 43276, vat: 8376 });
      x = await pay(k, d, { amount: 43276, vat: 8376 });
      ok(x.status === 409 && x.d.error === 'already_paid' && x.d.paid === 34900 && raw('ledger:' + k).pays.length === 1, 'price: a paid season paid again is refused until he confirms', x.d);
      x = await on('PATCH', k, 'dues/' + d.id, { amount: 1 });
      ok(x.status >= 400 && (await first(k)).amount === 34900, 'price: no route re-prices a due', x.status);

      // a due already written keeps its number: a new price reaches new dues only, and what was paid stays as it was
      k = await couple({}); d = await first(k);
      patchRaw('ledger:' + k, o => { o.dues[0].amount = 1900; });
      c = await cardOf(k);
      ok(c.payments.dues[0].amount === 1900 && c.payments.owed === 1900, 'price: an unpaid plan written at 19 € still says 19 €', c.payments);
      x = await pay(k, d, { amount: 1900 });
      ok(x.d.payments.state === 'paid' && x.d.payments.dues[0].amount === 1900 && x.d.payments.pays[0].amount === 1900, 'price: … and 19 € pays it', x.d.payments);
      k = await venue({ email: 'price-old@example.gr', license: { type: 'seasonal', seasonStart: '2025-04-01', seasonEnd: '2025-10-31' } }); d = await first(k);
      patchRaw('ledger:' + k, o => { o.dues[0].amount = 12900; });
      x = await pay(k, d, { amount: 15996, vat: 3096 });
      ok(x.d.payments.state === 'paid' && x.d.payments.dues[0].paid === 12900, 'price: a season written at 129 € + ΦΠΑ is paid by 159,96 € with 30,96 € ΦΠΑ', x.d.payments);
      patchRaw('venue:' + k.slice(2), o => { o.renewReminders = { '2025-10-31:7': Date.now() }; });
      await mod.sweep(env);
      const dues = (await cardOf(k)).payments.dues, old = dues.find(e => e.from === '2025-04-01'), next = dues.find(e => e.src === 'renew');
      ok(old.amount === 12900 && old.state === 'paid' && next && next.from === '2026-04-01' && next.amount === 34900 && next.plusVat, 'price: its next season is expected at 349 € + ΦΠΑ, the paid one stays at 129 €', dues);

      // what a new due says is what the pages say: every euro figure on a public page is one of the two prices
      const fs = await import('node:fs'), read = f => fs.readFileSync(path.join(root, f), 'utf8');
      const P = (await first(await couple({}))).amount / 100, S = (await first(await venue({}))).amount / 100;
      for (const [f, both] of [['index.html', true], ['terms.html', true], ['plano-trapezion-gamou.html', false], ['plano-trapezion-vaptisis.html', false], ['plano-trapezion-giortis.html', false], ['plano-trapezion-etairikis-ekdilosis.html', false], ['dorean-schedio-trapezion.html', false], ['poioi-eimaste.html', false], ['seating-plan-wedding-greece.html', true]]) {
        const got = [...read(f).matchAll(/(\d[\d.,]*) ?(?:€|&euro;)|(?:€|&euro;) ?(\d[\d.,]*)/g)].map(e => e[1] || e[2]);
        ok(got.includes(String(P)) && (!both || got.includes(String(S))) && got.every(e => ['0', String(P), String(S)].includes(e)), 'price: ' + f + ' names only what a new due says', got);
      }
      for (const [f, says] of [['terms.html', S + ' € τον χρόνο, πλέον ΦΠΑ'], ['terms.html', S + ' € per year, plus VAT'], ['terms.html', P + ' € εφάπαξ, με ΦΠΑ'], ['terms.html', P + ' € one-off, VAT included'],
        ['index.html', S + ' € πλέον ΦΠΑ'], ['index.html', P + ' € εφάπαξ με ΦΠΑ'], ['index.html', '"price":"' + S + '","priceCurrency":"EUR","valueAddedTaxIncluded":false'], ['index.html', '"price":"' + P + '","priceCurrency":"EUR","valueAddedTaxIncluded":true'],
        ['plano-trapezion-gamou.html', P + ' € εφάπαξ με ΦΠΑ'], ['dorean-schedio-trapezion.html', P + ' € εφάπαξ με ΦΠΑ'], ['poioi-eimaste.html', P + ' € εφάπαξ με ΦΠΑ'], ['plano-trapezion-vaptisis.html', P + ' € εφάπαξ με ΦΠΑ'], ['plano-trapezion-giortis.html', P + ' € εφάπαξ με ΦΠΑ'], ['plano-trapezion-etairikis-ekdilosis.html', P + ' € εφάπαξ με ΦΠΑ'],
        ['seating-plan-wedding-greece.html', P + ' € one-off, VAT included'], ['seating-plan-wedding-greece.html', S + ' € per year plus VAT'],
        ['admin.html', 'costs ' + P + ' € (VAT included)'], ['admin.html', '(' + P + ' €, VAT included)'], ['admin.html', 'after that ' + S + ' € + VAT per year'],
        ['admin.html', 'κοστίζει ' + P + ' € (με ΦΠΑ)'], ['admin.html', '(' + P + ' € με ΦΠΑ)'], ['admin.html', 'μετά ' + S + ' € + ΦΠΑ τον χρόνο'], ['admin.html', 'placeholder="π.χ. ' + P + ',00"']])
        ok(read(f).includes(says), 'price: ' + f + ' says «' + says + '»');
    }
  } finally {
    env.MAIL = keepMail; if (!keepMail) delete env.MAIL;
  }
}
// ---------- 27. phase 6: «Σήμερα» — each kind of item appears, and goes away when handled; the morning mail ----------
{
  const keepMail = env.MAIL, keepHost = env.HOST_INFO, realNow = Date.now, saved = new Map(m), DAYMS = 86400000;
  const mails = [], today = athensDay(0);
  const T = async (h = OWN) => (await call('GET', '/admin/today', undefined, h)).d;
  const hide = (id, how, h = OWN) => call('POST', '/admin/today/hide', { id, how }, h);
  const on = (method, key, sub, body) => call(method, '/admin/customers/' + encodeURIComponent(key) + '/' + sub, body, OWN);
  const items = L => L.groups.flatMap(g => g.items);
  const item = (L, id) => items(L).find(i => i.id === id);
  const later = (L, id) => L.later.find(i => i.id === id);
  const ago = days => realNow() - days * DAYMS;
  const athensAt = h => {   // today at hh:30 Athens time, whatever the offset of the season
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Athens', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
    for (let i = -4; i < 28; i++) {
      const t = Date.parse(today + 'T00:30:00Z') + i * 3600000, p = Object.fromEntries(f.formatToParts(new Date(t)).map(x => [x.type, x.value]));
      if (p.year + '-' + p.month + '-' + p.day === today && +p.hour === h) return t;
    }
  };
  const morning = () => mails.filter(x => x.to === 'andreas@example.gr' && /^TakeaSeat σήμερα: /.test(x.subject));
  const sweepAt = async h => { Date.now = () => athensAt(h); try { return await mod.sweep(env); } finally { Date.now = realNow; } };
  try {
    // a database of its own: every earlier section leaves customers with flags of their own
    for (const k of [...m.keys()]) if (!k.startsWith('meta:') || ['meta:today', 'meta:morning', 'meta:sweep', 'meta:owner', 'meta:archive'].includes(k)) m.delete(k);
    delete env.MAIL; delete env.HOST_INFO;
    let L = await T();
    ok(L.count === 0 && !L.groups.length && !L.later.length && L.weekend === null && L.today === today && Array.isArray(L.top) && !L.top.length, 'today: an empty database has nothing for him', L);
    ok((await call('GET', '/admin/today')).status === 403 && (await hide('x', 'tomorrow', {})).status === 403
      && (await call('GET', '/admin/today', undefined, { 'X-Owner-Key': 'wrong' })).status === 403, 'today: the list and its buttons refuse without the owner key');

    // -- a new contact: «έγινε» is «Σε συζήτηση», on the card --
    const LK = (await call('POST', '/admin/leads', { name: 'Σήμ. Νέα Επαφή', source: 'phone', type: 'couple' }, OWN)).d.key;
    L = await T();
    let it = item(L, 'lead:' + LK);
    ok(it && it.group === 'lead' && it.key === LK && it.code === 'lead_new' && it.done === 'stage' && it.text === 'Σήμ. Νέα Επαφή — νέα επαφή, περιμένει απάντηση'
      && L.groups[0].id === 'lead' && L.groups[0].title === 'Νέες επαφές', 'today: a new contact is first, «περιμένει απάντηση»', L);
    ok((await hide('lead:' + LK, 'done')).d.error === 'use_card', 'today: «έγινε» on a new contact is not a hide — it is «Σε συζήτηση» on the card');
    ok((await on('POST', LK, 'stage', { stage: 2 })).status === 200 && !item(await T(), 'lead:' + LK), 'today: answered («Σε συζήτηση»), it leaves the list');

    // -- a next step: on its day, and «έγινε» is next/done --
    ok((await on('PUT', LK, 'next', { text: 'Στείλε την προσφορά', due: athensDay(1) })).status === 200 && !item(await T(), 'next:' + LK), 'today: a next step for tomorrow is not on today\'s list');
    await on('PUT', LK, 'next', { text: 'Στείλε την προσφορά', due: athensDay(-2) });
    it = item(await T(), 'next:' + LK);
    ok(it && it.done === 'step' && it.text === 'Σήμ. Νέα Επαφή — Στείλε την προσφορά (από ' + (+athensDay(-2).slice(8)) + '/' + (+athensDay(-2).slice(5, 7)) + ')', 'today: one two days late says since when', it);
    ok((await hide('next:' + LK, 'done')).d.error === 'use_card' && (await on('POST', LK, 'next/done', {})).status === 200 && !item(await T(), 'next:' + LK), 'today: done on the card, it leaves the list');

    // -- a late payment, «έγινε» for a week, then paid; the receipt to issue, then issued --
    const CL = (await call('POST', '/admin/couples', { name: 'Σήμ. Ζεύγος Πληρωμή', weddingDate: athensDay(50) }, OWN)).d.couple.id, KL = 'c:' + CL;
    ok(!item(await T(), 'late:' + KL), 'today: a payment expected but not late is not on the list');
    patchRaw('ledger:' + KL, o => { o.dues[0].due = athensDay(-1); });
    it = item(await T(), 'late:' + KL);
    ok(it && it.amount === 2500 && it.text === 'Σήμ. Ζεύγος Πληρωμή — καθυστερεί πληρωμή 25,00 € από ' + (+athensDay(-1).slice(8)) + '/' + (+athensDay(-1).slice(5, 7)) && it.done === 'hide',
      'today: a late payment, with how much and since when', it);
    L = (await hide('late:' + KL, 'done')).d.today;
    ok(!item(L, 'late:' + KL) && later(L, 'late:' + KL).hidden.how === 'done' && later(L, 'late:' + KL).hidden.until === athensDay(7) && L.count === items(L).length,
      'today: «έγινε» on money hides it for seven days, not for good', L.later);
    patchRaw('meta:today', o => { o.hide['late:' + KL].until = today; });
    ok(item(await T(), 'late:' + KL), 'today: … and a week later, still unpaid, it is back');
    const dueId = raw('ledger:' + KL).dues[0].id;
    let x = await on('POST', KL, 'pay', { amount: 2500, date: today, method: 'iris', dueId });
    const payId = x.d.payments.pays[0].id;
    L = await T();
    it = item(L, 'receipt:' + KL + ':' + payId);
    ok(x.status === 200 && !item(L, 'late:' + KL) && it && it.group === 'receipt' && it.text === 'Σήμ. Ζεύγος Πληρωμή — 25,00 € στις ' + (+today.slice(8)) + '/' + (+today.slice(5, 7)) + ', χωρίς απόδειξη',
      'today: paid, the late payment goes and a receipt to issue takes its place', L);
    ok((await on('PATCH', KL, 'pay/' + payId, { receipt: 'ΑΠΥ-61' })).status === 200 && !item(await T(), 'receipt:' + KL + ':' + payId), 'today: the receipt number typed, it leaves the list');
    x = await on('POST', KL, 'pay', { amount: 500, date: today, method: 'cash', what: 'other', about: 'Επιπλέον' });
    const pay2 = x.d.payments.pays.find(p => p.amount === 500).id;
    ok(item(await T(), 'receipt:' + KL + ':' + pay2) && (await on('POST', KL, 'pay/' + pay2 + '/cancel', { reason: 'λάθος' })).status === 200 && !item(await T(), 'receipt:' + KL + ':' + pay2),
      'today: a cancelled payment needs no receipt');

    // -- a season ending within 30 days: «έγινε» until the date changes --
    const VR = (await call('POST', '/admin/venues', { name: 'Σήμ. Κτήμα Σεζόν', license: { type: 'seasonal', seasonStart: athensDay(-300), seasonEnd: athensDay(20) } }, OWN)).d, KR = 'v:' + VR.id;
    patchRaw('venue:' + VR.id, o => { o.keyRotated = true; o.used = 1; });
    it = item(await T(), 'renew:' + KR);
    ok(it && it.code === 'season_ending' && /— η σεζόν λήγει \d+\/\d+ \(σε 20 ημέρες\)$/.test(it.text), 'today: a season ending in 20 days', it);
    patchRaw('venue:' + VR.id, o => { o.license.seasonEnd = athensDay(31); });
    ok(!item(await T(), 'renew:' + KR), 'today: … one ending in 31 days is not yet');
    patchRaw('venue:' + VR.id, o => { o.license.seasonEnd = athensDay(20); });
    ok(!item((await hide('renew:' + KR, 'done')).d.today, 'renew:' + KR), 'today: «έγινε» hides it');
    patchRaw('venue:' + VR.id, o => { o.license.seasonEnd = athensDay(25); });
    ok(item(await T(), 'renew:' + KR), 'today: … until its situation changes (a new end date)');
    const VT = (await call('POST', '/admin/venues', { name: 'Σήμ. Κτήμα Δωρεάν', license: { type: 'seasonal', seasonStart: athensDay(-355), seasonEnd: athensDay(10) } }, OWN)).d;
    patchRaw('venue:' + VT.id, o => { o.keyRotated = true; o.used = 1; o.license.autoRenew = false; o.trial = { startedAt: ago(355), endsAt: ago(-10), verifiedAt: ago(355), seasonEnd: athensDay(10), signupId: null }; });
    patchRaw('venue:' + VR.id, o => { o.license.invoiceDue = true; });
    L = await T();
    ok(item(L, 'renew:v:' + VT.id).code === 'trial_ending' && item(L, 'renew:v:' + VT.id).text.endsWith('(σε 10 ημέρες)') && item(L, 'renew:' + KR).code === 'invoice_due'
      && item(L, 'renew:' + KR).text === 'Σήμ. Κτήμα Σεζόν — εκκρεμεί το τιμολόγιο της ανανέωσης', 'today: a free year ending, and a renewal invoice due', items(L).filter(i => i.group === 'renew'));
    patchRaw('venue:' + VR.id, o => { o.license.invoiceDue = false; o.license.seasonStart = athensDay(-368); o.license.seasonEnd = athensDay(-3); o.license.autoRenew = true; o.license.renewSkipped = athensDay(-3); });
    ok(item(await T(), 'renew:' + KR).code === 'renew_skipped', 'today: a season that ended unrenewed');

    // -- stuck activations: a setup link and a claim link unopened, a venue with no event --
    const VS = (await call('POST', '/admin/venues', { name: 'Σήμ. Κτήμα Σύνδεσμος', license: { type: 'seasonal', seasonStart: athensDay(-10), seasonEnd: athensDay(200) } }, OWN)).d;
    ok(!item(await T(), 'stuck:v:' + VS.id), 'today: a setup link sent today is not stuck');
    patchRaw('venue:' + VS.id, o => { o.createdAt = ago(4); });
    it = item(await T(), 'stuck:v:' + VS.id);
    ok(it && it.code === 'setup_unopened' && it.text === 'Σήμ. Κτήμα Σύνδεσμος — δεν άνοιξε τον σύνδεσμο ρύθμισης', 'today: four days later it is', it);
    ok(!item((await hide('stuck:v:' + VS.id, 'done')).d.today, 'stuck:v:' + VS.id), 'today: «έγινε» hides it');
    patchRaw('venue:' + VS.id, o => { o.keyRotated = true; });
    ok(!item(await T(), 'stuck:v:' + VS.id), 'today: … and once it opens the link it is gone for real');
    patchRaw('venue:' + VS.id, o => { o.createdAt = ago(15); });
    ok(item(await T(), 'stuck:v:' + VS.id).code === 'no_event', 'today: two weeks in, no event: a different stuck, back on the list');
    const CC = (await call('POST', '/admin/couples', { name: 'Σήμ. Ζεύγος Σύνδεσμος', weddingDate: athensDay(40) }, OWN)).d;
    patchRaw('couple:' + CC.couple.id, o => { o.claimAt = ago(4); o.createdAt = ago(4); });
    ok(item(await T(), 'stuck:c:' + CC.couple.id).text === 'Σήμ. Ζεύγος Σύνδεσμος — δεν άνοιξε τον σύνδεσμο του σχεδίου', 'today: a claim link unused for four days');
    const claimed = (await call('POST', '/claim', { token: CC.claimToken, nonce: 'today-cc' })).d;
    ok(claimed && claimed.editKey && !item(await T(), 'stuck:c:' + CC.couple.id), 'today: claimed, it leaves the list');

    // -- a support request --
    ok((await call('POST', '/plans/' + claimed.id + '/support', { hours: 24, message: 'ΜΥΣΤΙΚΟ μήνυμα' }, { 'X-Edit-Key': claimed.editKey })).status === 200, 'today: the couple asks for support');
    it = item(await T(), 'support:c:' + CC.couple.id);
    ok(it && it.text === 'Σήμ. Ζεύγος Σύνδεσμος — ζητά υποστήριξη', 'today: … and it is on the list', it);
    patchRaw('plan:' + claimed.id, o => { o.support.expires = realNow() - 1000; });
    ok(!item(await T(), 'support:c:' + CC.couple.id), 'today: the request expired, it is gone');

    // -- the system: a mail that bounced, the hourly sweep, the mail login, the disk, the backup --
    patchRaw('couple:' + CL, o => { o.mailFailedAt = realNow() - 3600000; o.mailError = '550'; });
    it = item(await T(), 'mail:' + KL);
    ok(it && it.group === 'system' && it.text.startsWith('Σήμ. Ζεύγος Πληρωμή — ένα email δεν παραδόθηκε ('), 'today: a mail to a customer that bounced', it);
    ok(!item((await hide('mail:' + KL, 'done')).d.today, 'mail:' + KL), 'today: «έγινε» hides it');
    patchRaw('couple:' + CL, o => { o.mailFailedAt = realNow(); });
    ok(item(await T(), 'mail:' + KL), 'today: … until another one bounces');
    patchRaw('couple:' + CL, o => { o.mailFailedAt = null; });
    m.set('meta:sweep', JSON.stringify({ at: realNow() - 4 * 3600000, ms: 5, out: {} }));
    ok(item(await T(), 'sys:sweep').code === 'sweep_late', 'today: the hourly sweep has not run for four hours');
    m.set('meta:sweep', JSON.stringify({ at: realNow() - 600000, ms: 5, out: {} }));
    ok(!item(await T(), 'sys:sweep'), 'today: … it ran ten minutes ago: nothing to say');
    env.MAIL = { enabled: true, from: 'x', send: () => true, status: () => ({ smtp: { login: 'failed', at: 5, code: 'EAUTH' } }) };
    ok(item(await T(), 'sys:smtp'), 'today: the server cannot log in to the mail');
    env.MAIL = { enabled: true, from: 'x', send: () => true, status: () => ({ smtp: { login: 'ok', at: 5 } }) };
    ok(!item(await T(), 'sys:smtp'), 'today: … and once it can, nothing');
    let host = { disk: { free: 90e9, size: 100e9 }, backup: { at: realNow() - 3600000 } };
    env.HOST_INFO = () => host;
    L = await T();
    ok(!items(L).some(i => i.group === 'system'), 'today: a disk 90 % free and last night\'s backup: nothing', items(L).filter(i => i.group === 'system'));
    host = { disk: { free: 12e9, size: 100e9 }, backup: { at: null } };
    L = await T();
    ok(item(L, 'sys:disk').text === 'Ο δίσκος του server είναι γεμάτος κατά 88 %' && item(L, 'sys:backup').code === 'backup_unknown', 'today: a disk 88 % full, and no backup time to read', items(L).filter(i => i.group === 'system'));
    host = { disk: null, backup: { at: realNow() - 3 * DAYMS } };
    ok(item(await T(), 'sys:backup').code === 'backup_old' && item(await T(), 'sys:backup').text.endsWith('(3 ημέρες πριν)') && !item(await T(), 'sys:disk'), 'today: a backup three days old');
    host = { disk: null, backup: null };
    ok(!items(await T()).some(i => i.group === 'system'), 'today: a server that watches no backup (a dev server) reports none');
    env.HOST_INFO = () => { throw new Error('boom'); };
    ok((await call('GET', '/admin/today', undefined, OWN)).status === 200, 'today: a host that cannot answer does not break the list');
    delete env.HOST_INFO; delete env.MAIL;

    // -- «αύριο», and «show» --
    L = (await hide('stuck:v:' + VS.id, 'tomorrow')).d.today;
    ok(!item(L, 'stuck:v:' + VS.id) && later(L, 'stuck:v:' + VS.id).hidden.how === 'tomorrow' && later(L, 'stuck:v:' + VS.id).hidden.until === athensDay(1), 'today: «αύριο» hides it until tomorrow');
    patchRaw('meta:today', o => { o.hide['stuck:v:' + VS.id].until = today; });
    ok(item(await T(), 'stuck:v:' + VS.id), 'today: … and tomorrow it is back');
    await hide('stuck:v:' + VS.id, 'tomorrow');
    ok(item((await hide('stuck:v:' + VS.id, 'show')).d.today, 'stuck:v:' + VS.id), 'today: «show» puts a hidden one back at once');
    ok((await hide('stuck:v:nobody', 'tomorrow')).status === 404 && (await hide('stuck:v:' + VS.id, 'forever')).status === 400, 'today: an unknown item, or an unknown button, is refused');
    patchRaw('meta:today', o => { o.hide['stuck:v:gone'] = { how: 'done', fp: 'x', at: 1 }; o.hide['renew:old'] = { how: 'tomorrow', until: today, at: 1 }; });
    await hide('stuck:v:' + VS.id, 'tomorrow');
    ok(!raw('meta:today').hide['stuck:v:gone'] && !raw('meta:today').hide['renew:old'] && raw('meta:today').hide['stuck:v:' + VS.id], 'today: what he hid of items that are gone, or days that passed, is dropped');
    await hide('stuck:v:' + VS.id, 'show');

    // -- the weekend: how many, of which kind (a venue's wedding included; its label never shown) --
    const dow = new Date(today + 'T12:00:00Z').getUTCDay(), sun = (dow === 0 ? -2 : dow === 6 ? -1 : 5 - dow) + 2;
    for (const nm of ['Σήμ. Βάπτιση Α', 'Σήμ. Βάπτιση Β']) await call('POST', '/admin/couples', { name: nm, kind: 'baptism', weddingDate: athensDay(sun) }, OWN);
    x = await call('POST', '/venues/' + VS.id + '/weddings', { label: 'Οικογένεια Μυστικάκη', date: athensDay(sun) }, { 'X-Venue-Key': VS.key });
    ok(x.status === 200, 'today: the venue makes a wedding for Sunday', x.d);
    L = await T();
    ok(L.weekend && L.weekend.n === 3 && L.weekend.kinds.wedding === 1 && L.weekend.kinds.baptism === 2 && L.weekend.to === athensDay(sun)
      && /: 3 εκδηλώσεις \(1 γάμος, 2 βαπτίσεις\)$/.test(L.weekend.text), 'today: this weekend, 3 events (1 γάμος, 2 βαπτίσεις)', L.weekend);
    ok(!items(L).some(i => i.group === 'weekend') && L.count === items(L).length, 'today: the weekend is a line of its own, not an item to tick');

    // -- what the list never carries --
    const all = JSON.stringify(L);
    ok(!all.includes('Οικογένεια Μυστικάκη') && !all.includes('ΜΥΣΤΙΚΟ') && !all.includes(VS.key) && !all.includes(claimed.editKey)
      && !/"(planId|editKey|readKey|venueKey|token|claimToken|email|phone)"/.test(all), 'privacy: no event label, support message, key, token, address or number on «Σήμερα»');
    ok(L.top.length === Math.min(3, L.count) && L.top.length > 1 && L.top.every((t, i) => t === items(L)[i].text), 'today: the top three, for Hermes, in the list\'s order', L.top);

    // -- the morning mail: from 08:00, once a day, never on an empty day --
    env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { mails.push(msg); return true; } };
    m.set('meta:owner', JSON.stringify({ email: 'andreas@example.gr', emailVerified: true, lang: 'el' }));
    patchRaw('plan:' + claimed.id, o => { delete o.support; });   // its expiry is real time: the sweeps below run earlier in the day
    const n0 = (await T()).count;
    let s = await sweepAt(7);
    ok(!morning().length && !m.has('meta:morning') && s.morning === null, 'mail: at 07:30 nothing goes out');
    s = await sweepAt(8);
    const mm = morning();
    ok(mm.length === 1 && mm[0].subject === 'TakeaSeat σήμερα: ' + n0 + ' πράγματα σε περιμένουν' && mm[0].text.includes('Ανανεώσεις σε 30 ημέρες (2)')
      && mm[0].text.includes('· Σήμ. Κτήμα Σεζόν — η σεζόν έληξε χωρίς ανανέωση') && mm[0].text.includes('/admin.html#today') && /: 3 εκδηλώσεις \(1 γάμος, 2 βαπτίσεις\)\./.test(mm[0].text),
      'mail: at 08:30 one mail, to him, with the count, each group, the weekend and the link', mm[0]);
    ok(!mm[0].text.includes('Οικογένεια Μυστικάκη') && raw('meta:morning').day === today && raw('meta:morning').sent === true && raw('meta:morning').n === n0 && s.morning.sent, 'mail: … the venue\'s label not in it; the day is marked sent');
    await sweepAt(9); await sweepAt(10);
    ok(morning().length === 1, 'mail: a later sweep the same day sends nothing more');
    patchRaw('meta:morning', o => { o.day = athensDay(-1); });
    await sweepAt(12);
    ok(morning().length === 1 && raw('meta:morning').day === athensDay(-1), 'mail: a server that was down all morning skips the day rather than mail at noon');
    await sweepAt(9);
    ok(morning().length === 2, 'mail: the next day, a new one');
    // an empty day: nothing for him (hide everything he can, and take every customer away)
    for (const k of [...m.keys()]) if (/^(venue|couple|lead|plan|ledger|signup|act):|^(venues|couples|leads|signups):index$/.test(k)) m.delete(k);
    patchRaw('meta:morning', o => { o.day = athensDay(-1); });
    s = await sweepAt(8);
    ok(morning().length === 2 && raw('meta:morning').day === today && raw('meta:morning').n === 0 && raw('meta:morning').sent === false,
      'mail: an empty day sends nothing, and is still marked done', raw('meta:morning'));
    // one item: the singular
    await call('POST', '/admin/leads', { name: 'Σήμ. Μόνη Επαφή', source: 'email', type: 'party' }, OWN);
    patchRaw('meta:morning', o => { o.day = athensDay(-1); });
    await sweepAt(8);
    ok(morning().length === 3 && morning()[2].subject === 'TakeaSeat σήμερα: 1 πράγμα σε περιμένει', 'mail: one thing, «1 πράγμα σε περιμένει»', morning()[2]);
    m.set('meta:owner', JSON.stringify({ email: 'andreas@example.gr', emailVerified: false, lang: 'el' }));
    patchRaw('meta:morning', o => { o.day = athensDay(-1); });
    await sweepAt(8);
    ok(morning().length === 3 && raw('meta:morning').sent === false, 'mail: never to an address he has not confirmed');
  } finally {
    Date.now = realNow; env.MAIL = keepMail; if (!keepMail) delete env.MAIL; env.HOST_INFO = keepHost; if (!keepHost) delete env.HOST_INFO;
    m.clear(); for (const [k, v] of saved) m.set(k, v);
  }
}
// ---------- 28. COMPANIES-PLAN.md phase 1: a company and a γραφείο εκδηλώσεων, on the records of what they buy today ----------
{
  const keepMail = env.MAIL, saved = new Map(m), mails = [];
  const on = (method, key, sub, body) => call(method, '/admin/customers/' + encodeURIComponent(key) + '/' + sub, body, OWN);
  const lead = b => call('POST', '/admin/leads', { source: 'phone', ...b }, OWN);
  const match = async (b, except) => (await call('POST', '/admin/match', { ...b, ...(except ? { except } : {}) }, OWN)).d.matches;
  const sheet = async () => (await call('GET', '/admin/customers', undefined, OWN)).d.customers;
  const cardOf = async key => (await call('GET', '/admin/customers/' + encodeURIComponent(key), undefined, OWN)).d;
  const clearRl = () => { for (const k of [...m.keys()]) if (k.startsWith('rl:contact:') || k.startsWith('rlmail:contact') || k.startsWith('rlmailday:contact')) m.delete(k); };
  const when = athensDay(60), BAD = '123456789';
  const AFM_CO = '999000006', AFM_OF = '999001377', AFM_X = '999002743', AFM_Y = '999004110';
  try {
    delete env.MAIL;
    // -- «+ Νέα επαφή»: both keep an ΑΦΜ --
    let r = await lead({ type: 'company', name: 'Εταιρ. Αφοί Α ΑΕ', afm: AFM_CO, date: when, place: 'Ξενοδοχείο Αίγλη', text: 'εταιρικό δείπνο' });
    const LC = raw('lead:' + r.d.lead.id);
    ok(r.status === 200 && LC.type === 'company' && LC.afm === AFM_CO && LC.date === when && LC.place === 'Ξενοδοχείο Αίγλη', 'contact: a company keeps its ΑΦΜ and its date', LC);
    r = await lead({ type: 'organiser', name: 'Εταιρ. Γραφείο Β', afm: AFM_OF, place: 'Χαλάνδρι' });
    const LO = raw('lead:' + r.d.lead.id);
    ok(r.status === 200 && LO.type === 'organiser' && LO.afm === AFM_OF, 'contact: a γραφείο εκδηλώσεων keeps its ΑΦΜ', LO);
    let cd = await cardOf('l:' + LC.id);
    ok(cd.customer.type === 'company' && cd.customer.afm === AFM_CO && cd.customer.next === when && cd.customer.nextKind === 'company', 'contact: a company on the sheet, its evening a company event', cd.customer);
    ok((await cardOf('l:' + LO.id)).customer.type === 'organiser', 'contact: a γραφείο on the sheet, under its own type');
    for (const t of ['company', 'organiser']) ok((await lead({ type: t, name: 'Εταιρ. Κακό', afm: BAD })).d.error === 'bad_afm', 'contact: ' + t + ' with an ΑΦΜ whose check digit is wrong is refused');
    // -- nobody else keeps one --
    for (const t of ['couple', 'parents', 'party']) { r = await lead({ type: t, name: 'Εταιρ. Ιδιώτης ' + t, afm: AFM_X }); ok(raw('lead:' + r.d.lead.id).afm === '', 'contact: a private ' + t + ' never keeps an ΑΦΜ'); await on('POST', 'l:' + r.d.lead.id, 'forget', {}); }
    r = await lead({ type: 'company', name: 'Εταιρ. Αλλάζει', afm: AFM_X });
    const LX = r.d.lead.id;
    await on('PATCH', 'l:' + LX, 'lead', { type: 'organiser' });
    ok(raw('lead:' + LX).type === 'organiser' && raw('lead:' + LX).afm === AFM_X, 'contact: from company to γραφείο, the ΑΦΜ stays');
    await on('PATCH', 'l:' + LX, 'lead', { type: 'party' });
    ok(raw('lead:' + LX).type === 'party' && raw('lead:' + LX).afm === '', 'contact: changed to a private γιορτή, the ΑΦΜ goes');
    await on('POST', 'l:' + LX, 'forget', {});

    // -- «Γνωστός πελάτης» --
    let hit = await match({ afm: AFM_CO });
    ok(hit.length === 1 && hit[0].key === 'l:' + LC.id && hit[0].how.includes('afm') && hit[0].type === 'company', '«Γνωστός πελάτης»: finds the company by ΑΦΜ', hit);
    hit = await match({ afm: AFM_OF });
    ok(hit.length === 1 && hit[0].key === 'l:' + LO.id && hit[0].how.includes('afm') && hit[0].type === 'organiser', '«Γνωστός πελάτης»: finds the γραφείο by ΑΦΜ', hit);
    ok(!(await match({ afm: AFM_CO }, 'l:' + LC.id)).length, '«Γνωστός πελάτης»: not itself, while it is being edited');

    // -- «Έγινε πελάτης»: a company through «+ Ιδιώτης» --
    const plain = (await call('POST', '/admin/couples', { name: 'Εταιρ. Απλή γιορτή', kind: 'party', weddingDate: when }, OWN)).d.couple;
    r = await call('POST', '/admin/couples', { name: 'Εταιρ. Αφοί Α ΑΕ', kind: 'party', custType: 'company', afm: AFM_CO, contact: '210 123 4567', weddingDate: when, fromLead: LC.id }, OWN);
    const CO = r.d.couple, coToken = r.d.claimToken, KC = 'c:' + CO.id;
    ok(r.status === 200 && !m.has('lead:' + LC.id) && raw('couple:' + CO.id).custType === 'company' && raw('couple:' + CO.id).afm === AFM_CO && raw('couple:' + CO.id).kind === 'party',
      '«Έγινε πελάτης» as a company: a γιορτή underneath, its word and ΑΦΜ on the record, the contact gone', raw('couple:' + CO.id));
    let rows = await sheet();
    ok(rows.filter(x => x.name === 'Εταιρ. Αφοί Α ΑΕ').length === 1 && rows.filter(x => x.afm === AFM_CO).length === 1 && rows.find(x => x.afm === AFM_CO).key === KC && rows.find(x => x.afm === AFM_CO).type === 'company',
      'a company appears exactly once on the sheet, as a company, with its ΑΦΜ (where the accountant file reads it)', rows.filter(x => x.afm === AFM_CO));
    ok(rows.find(x => x.key === 'c:' + plain.id).type === 'party' && rows.find(x => x.key === 'c:' + plain.id).afm === '', 'a plain γιορτή stays a γιορτή, with no ΑΦΜ');
    hit = await match({ afm: AFM_CO });
    ok(hit.length === 1 && hit[0].key === KC && hit[0].type === 'company', '«Γνωστός πελάτης»: finds the customer, once', hit);
    cd = await cardOf(KC);
    const plainDue = (await cardOf('c:' + plain.id)).payments.dues[0], dueC = cd.payments.dues[0];
    ok(cd.customer.afm === AFM_CO && cd.source === 'phone' && cd.timeline.some(e => e.act === 'contact' && e.text === 'εταιρικό δείπνο'), 'the card: ΑΦΜ, source and history moved across', cd.customer);
    ok(cd.payments.dues.length === 1 && dueC.what === 'plan' && dueC.kind === 'party' && dueC.amount === plainDue.amount && dueC.plusVat === plainDue.plusVat, 'a company is expected to pay what the γιορτή it buys costs', dueC);

    // -- «Έγινε πελάτης»: a γραφείο through «+ Κτήμα» --
    const season = { type: 'seasonal', seasonStart: athensDay(-1), seasonEnd: athensDay(200) };
    const plainV = (await call('POST', '/admin/venues', { name: 'Εταιρ. Απλό Κτήμα', afm: AFM_Y, license: season }, OWN)).d;
    r = await call('POST', '/admin/venues', { name: 'Εταιρ. Γραφείο Β', custType: 'organiser', afm: AFM_OF, license: season, fromLead: LO.id }, OWN);
    const OF = r.d, KO = 'v:' + OF.id, VH = { 'X-Venue-Key': OF.key };
    ok(r.status === 200 && !m.has('lead:' + LO.id) && raw('venue:' + OF.id).custType === 'organiser' && raw('venue:' + OF.id).afm === AFM_OF && !m.has('afm:' + AFM_OF),
      '«Έγινε πελάτης» as a γραφείο: its word and ΑΦΜ on the record, the contact gone, and no free year claimed by it', raw('venue:' + OF.id));
    rows = await sheet();
    ok(rows.filter(x => x.name === 'Εταιρ. Γραφείο Β').length === 1 && rows.filter(x => x.afm === AFM_OF).length === 1 && rows.find(x => x.afm === AFM_OF).key === KO && rows.find(x => x.afm === AFM_OF).type === 'organiser',
      'a γραφείο appears exactly once on the sheet, as a γραφείο, with its ΑΦΜ', rows.filter(x => x.afm === AFM_OF));
    ok(rows.find(x => x.key === 'v:' + plainV.id).type === 'venue', 'a plain κτήμα stays a κτήμα');
    hit = await match({ afm: AFM_OF });
    ok(hit.length === 1 && hit[0].key === KO && hit[0].type === 'organiser', '«Γνωστός πελάτης»: finds the γραφείο, once', hit);
    const dueO = (await cardOf(KO)).payments.dues[0], dueV = (await cardOf('v:' + plainV.id)).payments.dues[0];
    ok(dueO.what === 'season' && dueO.amount === dueV.amount && dueO.plusVat === dueV.plusVat, 'a γραφείο is expected to pay what a κτήμα pays', dueO);

    // -- what cannot get in --
    const n0 = (raw('couples:index') || []).length, nv0 = (raw('venues:index') || []).length;
    const LB = (await lead({ type: 'company', name: 'Εταιρ. Μένει', phone: '6900000028' })).d.lead.id;
    r = await call('POST', '/admin/couples', { name: 'Εταιρ. Κακό', kind: 'party', custType: 'company', afm: BAD, weddingDate: when, fromLead: LB }, OWN);
    ok(r.status === 400 && r.d.error === 'bad_afm' && (raw('couples:index') || []).length === n0 && m.has('lead:' + LB), 'a company with a bad ΑΦΜ: nothing is made and the contact is not spent', r.d);
    r = await call('POST', '/admin/venues', { name: 'Εταιρ. Κακό', custType: 'organiser', afm: BAD, fromLead: LB }, OWN);
    ok(r.status === 400 && r.d.error === 'bad_afm' && (raw('venues:index') || []).length === nv0 && m.has('lead:' + LB), 'a γραφείο with a bad ΑΦΜ: nothing is made and the contact is not spent', r.d);
    await on('POST', 'l:' + LB, 'forget', {});
    const pc = id => raw('couple:' + id);
    r = await call('POST', '/admin/couples', { name: 'Εταιρ. Ιδιώτης με ΑΦΜ', kind: 'party', afm: AFM_X, weddingDate: when }, OWN);
    ok(!pc(r.d.couple.id).afm && !pc(r.d.couple.id).custType, 'a private buyer: an ΑΦΜ sent along is never kept');
    r = await call('POST', '/admin/couples', { name: 'Εταιρ. Λάθος λέξη', kind: 'party', custType: 'organiser', afm: AFM_X, weddingDate: when }, OWN);
    ok(!pc(r.d.couple.id).afm && !pc(r.d.couple.id).custType, 'a couple record takes no other word than «company»');
    r = await call('POST', '/admin/venues', { name: 'Εταιρ. Λάθος λέξη 2', custType: 'couple' }, OWN);
    ok(!raw('venue:' + r.d.id).custType && (await cardOf('v:' + r.d.id)).customer.type === 'venue', 'a venue record takes no other word than «organiser» or «company»');

    // -- «Επεξεργασία» --
    const setC = (id, b) => call('PATCH', '/admin/couples/' + id, b, OWN), setV = (id, b) => call('PATCH', '/admin/venues/' + id, b, OWN);
    r = await setC(CO.id, { afm: BAD });
    ok(r.status === 400 && r.d.error === 'bad_afm' && pc(CO.id).afm === AFM_CO, 'edit a company: a bad ΑΦΜ changes nothing');
    r = await setC(CO.id, { afm: AFM_X });
    ok(r.status === 200 && pc(CO.id).afm === AFM_X && (await match({ afm: AFM_X })).length === 1 && !(await match({ afm: AFM_CO })).length, 'edit a company: found by the new ΑΦΜ, not the old');
    await setC(CO.id, { afm: '' });
    ok(!('afm' in pc(CO.id)) && (await cardOf(KC)).customer.afm === '', 'edit a company: the ΑΦΜ can be cleared');
    await setC(CO.id, { afm: AFM_CO });
    await setC(plain.id, { afm: AFM_X });
    ok(!pc(plain.id).afm, 'edit a plain γιορτή: an ΑΦΜ is ignored');
    r = await setV(OF.id, { afm: BAD });
    ok(r.status === 400 && r.d.error === 'bad_afm' && raw('venue:' + OF.id).afm === AFM_OF, 'edit a γραφείο: a bad ΑΦΜ changes nothing');
    await setV(OF.id, { afm: AFM_X });
    ok(raw('venue:' + OF.id).afm === AFM_X && (await match({ afm: AFM_X })).length === 1 && !(await match({ afm: AFM_OF })).length, 'edit a γραφείο: found by the new ΑΦΜ, not the old');
    await setV(OF.id, { afm: '' });
    ok(!('afm' in raw('venue:' + OF.id)), 'edit a γραφείο: the ΑΦΜ can be cleared');
    await setV(OF.id, { afm: AFM_OF });
    await setV(plainV.id, { afm: AFM_X });
    ok(raw('venue:' + plainV.id).afm === AFM_Y, 'edit a plain κτήμα: its ΑΦΜ stays (it may be its free-year claim)');

    // -- payments --
    r = await on('POST', KC, 'pay', { dueId: dueC.id, amount: dueC.amount, date: athensDay(0), method: 'bank' });
    ok(r.status === 200, 'a company pays', r.d);
    r = await on('POST', KO, 'pay', { dueId: dueO.id, amount: dueO.amount, date: athensDay(0), method: 'bank' });
    ok(r.status === 200, 'a γραφείο pays', r.d);
    const L = (await call('GET', '/admin/payments', undefined, OWN)).d;
    ok(L.payments.find(p => p.key === KC).type === 'company' && L.payments.find(p => p.key === KO).type === 'organiser', '«Πληρωμές»: each under its own type', L.payments.map(p => [p.key, p.type]));

    // -- what their own people and clients can read: never the ΑΦΜ, never the word --
    const clean = (o, ...afms) => { const s = JSON.stringify(o); return !afms.some(a => s.includes(a)) && !s.includes('custType') && !s.includes('organiser'); };
    const K = await call('POST', '/claim', { token: coToken, nonce: 'co-28' });
    const P = await call('GET', '/plans/' + K.d.id, undefined, { 'X-Edit-Key': K.d.editKey });
    ok(K.status === 200 && P.status === 200 && clean(K.d, AFM_CO) && clean(P.d, AFM_CO), "a company's plan link carries no ΑΦΜ and no customer type");
    // Phase 4: a γραφείο's console and its client's plan know the word, to speak it; the ΑΦΜ stays out, and so does the type on the plan.
    const con = await call('GET', '/venues/' + OF.id, undefined, VH);
    ok(con.status === 200 && !JSON.stringify(con.d).includes(AFM_OF) && con.d.venue.custType === 'organiser', "a γραφείο's console knows its word, and carries no ΑΦΜ", con.d);
    await call('POST', '/venues/' + OF.id + '/agreement', { accept: true }, VH);
    const W = (await call('POST', '/venues/' + OF.id + '/weddings', { label: 'Εταιρ. Εκδήλωση', date: when }, VH)).d;
    const CP = await call('GET', '/plans/' + W.planId, undefined, { 'X-Edit-Key': raw('plan:' + W.planId).editKey });
    ok(CP.status === 200 && clean(CP.d, AFM_OF) && CP.d.owner.office === true, "the plan a γραφείο's client opens says «office» and no more: no ΑΦΜ, no type", CP.d.owner);

    // -- forgotten: only the books remain, and no ΑΦΜ anywhere --
    r = await on('POST', KC, 'forget', {});
    const bkC = raw('books:' + KC);
    ok(r.status === 200 && !m.has('couple:' + CO.id) && bkC.custType === 'company' && !JSON.stringify(bkC).includes(AFM_CO), 'forgetting a company: the books keep the word, never the ΑΦΜ', bkC);
    ok(![...m.values()].some(v => String(v).includes(AFM_CO)) && !(await match({ afm: AFM_CO })).length, "forgetting a company: its ΑΦΜ is nowhere in the store");
    r = await on('POST', KO, 'forget', {});
    const bkO = raw('books:' + KO);
    ok(r.status === 200 && !m.has('venue:' + OF.id) && bkO.custType === 'organiser' && !JSON.stringify(bkO).includes(AFM_OF), 'forgetting a γραφείο: the books keep the word, never the ΑΦΜ', bkO);
    ok(![...m.values()].some(v => String(v).includes(AFM_OF)) && !(await match({ afm: AFM_OF })).length, "forgetting a γραφείο: its ΑΦΜ is nowhere in the store");
    const bl = (await call('GET', '/admin/books', undefined, OWN)).d.books;
    ok(bl.find(b => b.key === KC).custType === 'company' && bl.find(b => b.key === KO).custType === 'organiser', '«Για τα λογιστικά» can tell them apart');

    // -- the site's form --
    env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { mails.push(msg); return true; } };
    m.set('meta:owner', JSON.stringify({ email: 'andreas@example.gr', emailVerified: true, lang: 'el' }));
    clearRl();
    let ipN = 0;
    const send = b => call('POST', '/contact', b, { 'X-Real-IP': '192.0.2.' + (100 + (++ipN)) });
    const leadBy = e => (raw('leads:index') || []).map(id => m.has('lead:' + id) && raw('lead:' + id)).find(l => l && l.email === e);
    const lastToOwner = () => JSON.stringify(mails.filter(x => x.to === 'andreas@example.gr').at(-1));
    r = await send({ kind: 'company', topic: 'start', name: 'Εταιρ. Φόρμα', email: 'co-form-28@example.gr', date: when, place: 'Ξενοδοχείο Αίγλη', message: 'εταιρικό δείπνο', lang: 'el', noMail: true, afm: AFM_X, type: 'venue', custType: 'organiser' });
    const FC = leadBy('co-form-28@example.gr');
    ok(r.status === 200 && FC.type === 'company' && FC.source === 'form' && FC.date === when && FC.afm === '' && FC.noMail === true && !FC.custType,
      'form: sent as a company it arrives as a company, with its date and the no-mails tick; an ΑΦΜ it does not ask for is ignored', FC);
    ok(lastToOwner().includes('Εκδήλωση: εταιρεία'), 'form: the mail to Andreas says «εταιρεία»', lastToOwner());
    r = await call('POST', '/admin/couples', { name: 'Εταιρ. Φόρμα', kind: 'party', custType: 'company', afm: AFM_X, email: 'co-form-28@example.gr', weddingDate: when, fromLead: FC.id }, OWN);
    rows = await sheet();
    ok(r.status === 200 && !m.has('lead:' + FC.id) && raw('couple:' + r.d.couple.id).noMail === true && rows.filter(x => x.email === 'co-form-28@example.gr').length === 1,
      'form to customer: once on the sheet, and the no-mails tick came along', raw('couple:' + r.d.couple.id));
    const organiserForm = { kind: 'organiser', topic: 'demo', name: 'Εταιρ. Γραφείο Φόρμα', email: 'of-form-28@example.gr', place: 'Ορίζων Events, Χαλάνδρι', message: '30 εκδηλώσεις τον χρόνο', lang: 'el' };
    r = await send({ ...organiserForm, date: when });
    ok(r.status === 400 && r.d.error === 'bad_date', 'form: a γραφείο writes about its business, so a date is refused, as for a κτήμα', r.d);
    r = await send(organiserForm);
    const FO = leadBy('of-form-28@example.gr');
    ok(r.status === 200 && FO.type === 'organiser' && !FO.noMail, 'form: sent as a γραφείο it arrives as a γραφείο; no tick, no opt-out', FO);
    ok((await cardOf('l:' + FO.id)).timeline[0].text.startsWith('Ζητά demo για το γραφείο'), 'form: its first line says «γραφείο», it has no κτήμα');
    ok(lastToOwner().includes('Εκδήλωση: γραφείο εκδηλώσεων') && lastToOwner().includes('Ζητά demo για το γραφείο') && !lastToOwner().includes('κτήμα'), 'form: the mail to Andreas says so too', lastToOwner());
    // improvement A: a κτήμα asks us to draw its hall from a photo
    r = await send({ kind: 'venue', topic: 'room', name: 'Κτήμα Φωτογραφία', email: 'room-photo-a@example.gr', place: 'Κτήμα Πλάτανος, Μαραθώνας', message: 'δύο αίθουσες, 250 άτομα', lang: 'el' });
    const FR = leadBy('room-photo-a@example.gr');
    ok(r.status === 200 && FR && FR.type === 'venue' && (await cardOf('l:' + FR.id)).timeline[0].text.startsWith('Θέλει να του σχεδιάσουμε την αίθουσα από φωτογραφία — δύο αίθουσες'),
      'form: «σχεδιάστε την αίθουσά μας» arrives as its own topic, with their words after it', FR);
    ok(lastToOwner().includes('Θέλει να του σχεδιάσουμε την αίθουσα από φωτογραφία'), 'form: the mail to Andreas says what they asked for', lastToOwner());

    // -- the pages agree with the server, and never say «διοργανωτής» --
    const fs = await import('node:fs');
    const read = f => fs.readFileSync(path.join(root, f), 'utf8');
    const adm = read('admin.html'), form = read('epikoinonia.html'), wsrc = read('wedding-sync-worker.js');
    const serverKinds = Object.keys(eval('(' + wsrc.match(/const CONTACT_KINDS = (\{[^}]*\})/)[1] + ')'));
    const formKinds = JSON.parse(form.match(/const KINDS = (\[[^\]]*\])/)[1]);
    ok(serverKinds.length === formKinds.length && formKinds.every(k => serverKinds.includes(k)) && formKinds.every(k => form.includes('data-v="' + k + '"')), 'form: its kinds, its chips and the server name the same six', [serverKinds, formKinds]);
    const leadTypes = JSON.parse(wsrc.match(/const LEAD_TYPES = (\[[^\]]*\])/)[1]);
    const chips = [...adm.match(/const C_LTYPE=(\[.*?\]\]);/)[1].matchAll(/\["(\w+)","/g)].map(x => x[1]);
    ok(chips.length === leadTypes.length && chips.every(t => leadTypes.includes(t)) && chips.every(t => new RegExp('\\b' + t + ':"').test(adm.match(/const C_TYPE=\{[^}]*\}/)[0])), '«+ Νέα επαφή»: its chips, the sheet\'s words and the server name the same six', chips);
    ok(/\["organisers","Γραφεία εκδηλώσεων"\]/.test(adm) && /\["companies","Εταιρείες"\]/.test(adm), '«Πελάτες»: a filter for each');
    ok(![adm, form].some(s => /διοργανωτ/i.test(s)), 'the word is «Γραφείο εκδηλώσεων», never «διοργανωτής», on both pages');
    {
      // improvement A: offered to a κτήμα only, in the form, on the home page and in its console; the photo never comes through us
      const serverTopics = JSON.parse(wsrc.match(/const CONTACT_TOPICS = (\[[^\]]*\])/)[1]);
      const formTopics = eval('(' + form.match(/const TOPICS = (\{[^}]*\})/)[1] + ')');
      ok(serverTopics.includes('room') && formTopics.venue.includes('room') && !formTopics.organiser.includes('room') && !formTopics.other.includes('room'),
        'photo: «room» is a topic the server accepts, and the form offers it to a κτήμα only', formTopics);
      ok(['tRoom:"', 'mRoom:"', 'roomNote:"', 'doneRoomP2:"'].every(k => form.split(k).length === 3), 'photo: every new form word exists in Greek and English');
      ok(!/type="file"/.test(form) && /697 735 5378/.test(form.match(/roomNote:"[^"]*"/)[0]), 'photo: no upload field; the note says where to send it');
      const ix = read('index.html'), vn = read('venue.html');
      ok(/id="room-photo"[\s\S]{0,800}href="\/epikoinonia\.html\?kind=venue&amp;q=room"/.test(ix), 'photo: the home page offers it under «Για κτήματα», into the form');
      ok(/const photoOffer=\(\)=>!isCo\(\)&&!isOf\(\);/.test(vn) && (vn.match(/photoOffer\(\)\?/g) || []).length === 2 && vn.includes('«Υποστήριξη TakeaSeat…»'),
        'photo: the console offers it to a κτήμα with no room or an empty one, never to a company or a γραφείο');
    }
    ok(/Εταιρείες και γραφεία εκδηλώσεων: επωνυμία, ΑΦΜ/.test(read('privacy.html')) && /Companies and event agencies: business name, tax number/.test(read('privacy.html')), 'privacy.html says we keep the ΑΦΜ of a company or γραφείο, in both languages');
  } finally {
    env.MAIL = keepMail; if (!keepMail) delete env.MAIL;
    m.clear(); for (const [k, v] of saved) m.set(k, v);
  }
}
function leadStageOf(l) { return l.lost ? 8 : l.stage || 1; }

// ---------- 29. COMPANIES-PLAN.md phase 2: the fourth kind, «Εταιρική εκδήλωση» ----------
{
  const fs = await import('node:fs');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const src = read('planner.src.html'), wsrc = read('wedding-sync-worker.js'), pdf = read('server/pdf.mjs');
  const a = src.indexOf('const T_ALL='), b = src.indexOf('const T=T_ALL[LANG]');
  const T_ALL = new Function('return (' + src.slice(a + 'const T_ALL='.length, b).trim().replace(/;$/, '') + ')')();
  const LANGS = ['el', 'en', 'de'];
  // -- one map of kinds, everywhere --
  const mapOf = (s, re) => eval('(' + re.exec(s)[1] + ')');
  const PFX = mapOf(src, /const KIND_PFX=(\{[^}]*\})/);
  ok(PFX.company === 'c_' && JSON.stringify(mapOf(wsrc, /const KIND_PFX = (\{[^}]*\})/)) === JSON.stringify(PFX) && JSON.stringify(mapOf(pdf, /const KIND_PFX = (\{[^}]*\})/)) === JSON.stringify(PFX),
    'company: the planner, the server and the PDF share one map of kinds');
  ok(!Object.keys(T_ALL.el).some(k => k.startsWith('c_') && !(k.slice(2) in T_ALL.el)), 'company: every c_ word has a real key behind it (no orphan twins)',
    Object.keys(T_ALL.el).filter(k => k.startsWith('c_') && !(k.slice(2) in T_ALL.el)));
  ok(LANGS.every(l => Object.keys(T_ALL.el).filter(k => k.startsWith('c_')).every(k => T_ALL[l][k] != null)) && LANGS.every(l => T_ALL[l].tour.c_dFloorNames), 'company: every c_ word exists in all three languages');
  // -- it never speaks another event's words. «διοργανωτής» means the venue's client on γιορτή screens: here she is «η εταιρεία» --
  const WRONG = { el: /γιορτ|γιόρτ|γάμ|νύφ|γαμπρ|ζευγάρ|βάπτισ|διοργανωτ|αναμνηστικ|οικογέν/i, en: /celebrat|wedding|bride|groom|couple|christening|host|keepsake|household/i, de: /Feier|gefeiert|Hochzeit|Braut|Paar|Taufe|Gastgeber|Erinnerung|Haushalt/ };
  for (const l of LANGS) {
    const said = Object.keys(T_ALL[l]).filter(k => k.startsWith('c_')).map(k => [k, JSON.stringify(T_ALL[l][k])]).concat([['tour', JSON.stringify(T_ALL[l].tour.c_dFloorNames)]]);
    const bad = said.filter(([, v]) => WRONG[l].test(v)).map(([k]) => k);
    ok(bad.length === 0, 'company: no ' + l + ' string names another event or its people', bad);
  }
  // A word with no twin is shown as it is: anything on the list above needs a company twin, or the company reads about somebody's partner.
  // The three left out are never shown to a company as its own: the party's bar, the kids' corner in the decor menu, and the venue's list of what it may lock.
  const untwinned = Object.keys(T_ALL.el).filter(k => !/^(b_|p_|c_|g_)/.test(k) && !['tour', 'featFloor', 'featKids', 'permDecor'].includes(k) && (WRONG.el.test(JSON.stringify(T_ALL.el[k])) || /ζευγαρ|σύντροφ|Οικ\./.test(JSON.stringify(T_ALL.el[k]))) && T_ALL.el['c_' + k] == null);
  ok(untwinned.length === 0, 'company: no plain string that names another event or a family reaches a company screen without its own twin', untwinned);
  // -- the starter --
  const groups = l => T_ALL[l].c_groupsDefault;
  ok(LANGS.every(l => groups(l).length === 4), 'company: four starter groups, as the demo and the palette expect');
  ok(!/Οικογένεια|Παιδιά/.test(groups('el').join()) && !/Family|Children/.test(groups('en').join()) && !/Familie|Kinder/.test(groups('de').join()), 'company: no «Οικογένεια» or «Παιδιά»', groups('el'));
  ok(T_ALL.el.c_headTable === 'Κεντρικό τραπέζι' && !LANGS.some(l => T_ALL[l].c_headTable === 'Τραπέζι τιμής'), 'company: if a main table is added it is «Κεντρικό τραπέζι»');
  const df = src.slice(src.indexOf('function defaultFeatures('), src.indexOf('// Convert an old'));
  ok(/\(ev\|\|EVK\)==="company"/.test(df) && /f-dj/.test(df) && /featStage/.test(df) && /!legacy && \(ev\|\|EVK\)==="company"/.test(df), 'company: a stage in place of the dance floor and the DJ, never on a migration');
  ok(LANGS.every(l => T_ALL[l].featStage), 'company: the stage is named in all three languages');
  ok(/company:"diamond"/.test(src) && /id="i-diamond"/.test(src) && /company: diamond/.test(pdf), 'company: its mark exists on the screen and in the PDF');
  // -- the door and the demo --
  ok(/\[\?&\]ev=\(wedding\|baptism\|party\|company\)/.test(src), 'company: lab.html?ev=company opens its demo');
  const tz = read('trapezi.html');
  ok(/company: \{\s*el: \{ closedSub: "[^"]*εκδήλωση/.test(tz), 'company: the guest page names the event when it is closed');
  // -- decision 6: online, before the event, the import says the notes go and how to keep a copy --
  ok(/CSV/.test(T_ALL.el.c_csvNoteGone) && /CSV/.test(T_ALL.en.c_csvNoteGone) && /CSV/.test(T_ALL.de.c_csvNoteGone) && /επομένη της εκδήλωσης/.test(T_ALL.el.c_csvNoteGone),
    'company: the import says the notes go the day after and that the CSV keeps a copy');
  ok(/\$\("csvNoteGone"\)\.hidden=!\(currentProfile\(\)\|\|\{\}\)\.cloudId/.test(src), 'company: … only on an online plan: a device-only plan keeps its notes');
  // -- converting between all four kinds: the real functions of the planner, on a plan --
  {
    const fn = name => { const i = src.indexOf('function ' + name + '('); let d = 0, j = src.indexOf('{', i); const st = j; for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; } return src.slice(i, j + 1); };
    const LEG = /const LEGACY_HEADS=(\[[^\]]*\]);/.exec(src)[1];
    for (const LANG of LANGS) {
      const run = new Function('T_ALL', 'LANG', 'KIND_PFX', 'state', 'const LEGACY_HEADS=' + LEG + ';' + fn('wordFor') + fn('retypeStarterWords') + ';return { wordFor, retypeStarterWords, get state(){ return state; } };');
      const kinds = Object.keys(PFX);
      const word = (k, w) => { const box = run(T_ALL, LANG, PFX, {}); return box.wordFor(k, w); };
      for (const from of kinds) for (const to of kinds) {
        if (from === to) continue;
        const plan = { tables: [{ shape: 'head', label: word(from, 'headTable') }, { shape: 'head', label: 'Τραπέζι τιμής' }, { shape: 'round', label: '1' }], groups: word(from, 'groupsDefault').map((name, i) => ({ id: 'g' + i, name })) };
        const box = run(T_ALL, LANG, PFX, plan); box.retypeStarterWords(to);
        const s1 = box.state;
        ok(s1.tables[0].label === word(to, 'headTable') && s1.groups.map(g => g.name).join() === word(to, 'groupsDefault').join() && s1.tables[1].label === 'Τραπέζι τιμής' && s1.tables[2].label === '1',
          'convert ' + LANG + ' ' + from + ' → ' + to + ': the starter words follow, a label the customer typed stays', s1.tables.map(t => t.label));
        const own = { tables: [{ shape: 'head', label: word(from, 'headTable') }], groups: [{ id: 'g0', name: 'Τμήμα πωλήσεων' }, ...word(from, 'groupsDefault').slice(1).map((name, i) => ({ id: 'g' + (i + 1), name }))] };
        const box2 = run(T_ALL, LANG, PFX, own); box2.retypeStarterWords(to);
        ok(box2.state.groups[0].name === 'Τμήμα πωλήσεων' && box2.state.groups[1].name === word(from, 'groupsDefault')[1], 'convert ' + LANG + ' ' + from + ' → ' + to + ': groups somebody renamed are all left alone', box2.state.groups.map(g => g.name));
      }
    }
  }
  // -- the server --
  const saved = new Map(m), day = n => athensDay(n), AFM = '999000006';
  try {
    const cop = (body) => call('POST', '/admin/couples', { name: 'Alpha ΑΕ', weddingDate: day(40), ...body }, OWN);
    let r = await cop({ kind: 'company', afm: AFM, contact: '210 000 0000' });
    const co = r.d.couple;
    ok(r.status === 200 && raw('couple:' + co.id).kind === 'company' && raw('plan:' + raw('couple:' + co.id).planId).kind === 'company', 'company: sold as the fourth kind; the licence and the plan both say so', r.d.couple);
    ok(raw('couple:' + co.id).custType === 'company' && raw('couple:' + co.id).afm === AFM, 'company: the kind makes the customer a company, ΑΦΜ kept, with no separate word needed');
    const rows = (await call('GET', '/admin/customers', undefined, OWN)).d.customers;
    ok(rows.filter(x => x.key === 'c:' + co.id).length === 1 && rows.find(x => x.key === 'c:' + co.id).type === 'company', 'company: once on the sheet, as a company');
    const due = (await call('GET', '/admin/customers/' + encodeURIComponent('c:' + co.id), undefined, OWN)).d.payments.dues[0];
    const plain = (await call('GET', '/admin/customers/' + encodeURIComponent('c:' + (await cop({ kind: 'party' })).d.couple.id), undefined, OWN)).d.payments.dues[0];
    ok(due.kind === 'company' && due.amount === plain.amount && due.plusVat === plain.plusVat, 'company: expected to pay what any other event pays (decision 2)', due);
    r = await cop({ kind: 'company', afm: '123456789' });
    ok(r.status === 400 && r.d.error === 'bad_afm', 'company: a bad ΑΦΜ refuses the sale, whichever way the company was named');
    // an old company dinner stays a γιορτή until someone changes it, and can then be changed
    const old = (await cop({ kind: 'party', custType: 'company', afm: AFM })).d.couple;
    ok(raw('couple:' + old.id).kind === 'party' && raw('couple:' + old.id).custType === 'company', 'company: a company dinner sold as a γιορτή stays one');
    r = await call('PUT', '/admin/couples/' + old.id, { kind: 'company' }, OWN);
    ok(r.status === 200 && raw('couple:' + old.id).kind === 'company' && raw('plan:' + raw('couple:' + old.id).planId).kind === 'company' && raw('couple:' + old.id).afm === AFM, 'company: … and it becomes a company event when someone changes it, ΑΦΜ intact');
    // a private row corrected to the kind becomes a company; corrected back to a γάμος it is private again, its ΑΦΜ gone
    const pv = (await cop({ kind: 'wedding' })).d.couple;
    ok(!raw('couple:' + pv.id).custType, 'company: a wedding is nobody\'s company');
    await call('PUT', '/admin/couples/' + pv.id, { kind: 'company', afm: AFM }, OWN);
    ok(raw('couple:' + pv.id).custType === 'company' && raw('couple:' + pv.id).afm === AFM, 'company: corrected to the kind, a private row can hold an ΑΦΜ');
    await call('PUT', '/admin/couples/' + pv.id, { kind: 'party' }, OWN);
    ok(raw('couple:' + pv.id).custType === 'company' && raw('couple:' + pv.id).afm === AFM, 'company: moved to a γιορτή it is still a company');
    await call('PUT', '/admin/couples/' + pv.id, { kind: 'wedding' }, OWN);
    ok(!raw('couple:' + pv.id).custType && !('afm' in raw('couple:' + pv.id)), 'company: corrected to a γάμος, the word and the ΑΦΜ go (a private buyer\'s is never kept)', raw('couple:' + pv.id));
    // a venue makes one from its room: the starter words follow, what it typed stays, and the kind can be corrected both ways
    const V = (await call('POST', '/admin/venues', { name: 'Ξενοδοχείο Δοκιμή', license: { type: 'seasonal', seasonStart: day(-30), seasonEnd: day(300) } }, OWN)).d;
    const HV = { 'X-Venue-Key': V.key };
    const TPL = (await call('POST', '/venues/' + V.id + '/rooms', {}, HV)).d;
    const room = layout({
      tables: [{ id: 2000, shape: 'head', x: 600, y: 200, label: 'Νυφικό τραπέζι', capacity: 6, seats: Array(6).fill(null) },
        { id: 3, shape: 'round', x: 900, y: 400, label: 'Τραπέζι VIP', capacity: 8, seats: Array(8).fill(null) }],
      groups: [{ id: 'grp1', name: 'Πλευρά νύφης', color: '#e26d8a' }, { id: 'grp2', name: 'Πλευρά γαμπρού', color: '#4a90d9' },
        { id: 'grp3', name: 'Φίλοι', color: '#3aa657' }, { id: 'grp4', name: 'Οικογένεια', color: '#e0a030' }],
    });
    await call('PUT', '/plans/' + TPL.planId, { plan: room }, { 'X-Edit-Key': TPL.venueKey });
    const e = (await call('POST', '/venues/' + V.id + '/weddings', { label: 'Χριστουγεννιάτικο δείπνο', date: day(50), kind: 'company' }, HV)).d;
    const pc = raw('plan:' + e.planId);
    ok(pc.kind === 'company' && raw('venue:' + V.id).weddings.find(w => w.planId === e.planId).kind === 'company', 'company: a venue can make one, and it stays one');
    ok(pc.plan.tables.find(t => t.shape === 'head').label === 'Κεντρικό τραπέζι' && pc.plan.groups.map(g => g.name).join('·') === T_ALL.el.c_groupsDefault.join('·') && pc.plan.tables.find(t => t.label === 'Τραπέζι VIP'),
      'company: from the venue room the starter words become the company ones, what the venue typed stays', { t: pc.plan.tables.map(t => t.label), g: pc.plan.groups.map(g => g.name) });
    r = await call('GET', '/plans/' + e.planId, undefined, { 'X-View-Key': pc.readKey });
    ok(r.status === 200 && r.d.kind === 'company', 'company: a view link is told the kind, for the lists and the print', r.d.kind);
    for (const [from, to] of [['company', 'party'], ['party', 'baptism'], ['baptism', 'wedding'], ['wedding', 'company']]) {
      r = await call('PATCH', '/venues/' + V.id + '/weddings/' + e.planId, { kind: to }, HV);
      ok(r.status === 200 && raw('plan:' + e.planId).kind === to && raw('plan:' + e.planId).plan.tables.find(t => t.label === 'Τραπέζι VIP'), 'company: the venue corrects ' + from + ' → ' + to + ', and its own label stays', r.d);
    }
    ok(raw('plan:' + e.planId).plan.tables.find(t => t.shape === 'head').label === 'Κεντρικό τραπέζι' && raw('plan:' + e.planId).plan.groups[0].name === T_ALL.el.c_groupsDefault[0], 'company: … and round all four kinds the starter words come back', raw('plan:' + e.planId).plan.groups.map(g => g.name));
    // the morning line counts it
    const say = (await call('GET', '/admin/today', undefined, OWN));
    ok(say.status === 200, 'company: «Σήμερα» still answers with the fourth kind on the books', say.status);
    ok(/company:\s*\["εταιρική εκδήλωση", "εταιρικές εκδηλώσεις"\]/.test(wsrc), 'company: the weekend line has its singular and its plural');
    // the pages: its own guide, and the γιορτή pages stop speaking for it
    const guide = read('plano-trapezion-etairikis-ekdilosis.html'), dock = read('server/Dockerfile');
    // A file a test names but the build's check stage does not copy kills the deploy on the server, and only there. Twice now.
    const named = [...read('tools/test-api.mjs').matchAll(/\bread\('([^']+)'\)|path\.join\(root, '([^']+)'(?:, '([^']+)')?\)/g)].map(m => m[1] || (m[3] ? m[2] + '/' + m[3] : m[2]));
    const carried = dock.slice(dock.lastIndexOf('COPY server/package.json'));
    ok(named.length > 15 && named.every(f => carried.includes(f)), 'every file a test reads is copied into the build check stage', named.filter(f => !carried.includes(f)));
    ok(dock.split('plano-trapezion-etairikis-ekdilosis.html').length === 3 && read('sitemap.xml').includes('plano-trapezion-etairikis-ekdilosis.html'), 'company: the guide is in both Dockerfile lists and the sitemap');
    ok(/lab\.html\?ev=company/.test(guide) && /epikoinonia\.html\?kind=company/.test(guide) && !/ev=party|kind=party/.test(guide) && !/γιορτή|γάμος|διοργανωτ|class="head"/.test(guide.slice(guide.indexOf('<section class="hero">'), guide.indexOf('<section id="times">'))),
      'company: the guide opens the company demo and the company form, and speaks of an event, with no head table in its picture');
    ok(/8 τραπέζια/.test(guide) && /σβήνονται/.test(guide) && /CSV πριν από την εκδήλωση/.test(guide), 'company: the guide says up to 8 tables are free, and how to keep the notes');
    ok(['plano-trapezion-giortis.html', 'index.html'].every(f => !/εταιρικό δείπνο/.test(read(f))) && read('plano-trapezion-giortis.html').includes('plano-trapezion-etairikis-ekdilosis.html') && read('index.html').includes('plano-trapezion-etairikis-ekdilosis.html'), 'company: the γιορτή pages stop naming the company dinner, and link to its guide');
    ok(['terms.html', 'privacy.html'].every(f => /εταιρικό δείπνο/.test(read(f)) && /company dinner/.test(read(f))), 'company: terms and privacy define it, in both languages');
  } finally {
    m.clear(); for (const [k, v] of saved) m.set(k, v);
  }
}

// ---- COMPANIES-PLAN.md phase 3: one console, saved rooms, start from an old design ----
{
  const saved = new Map(m), day = n => athensDay(n), mail0 = env.MAIL, sent = [];
  env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { sent.push(msg); return true; } };
  const AFM = '999000006', card = key => call('GET', '/admin/customers/' + encodeURIComponent(key), undefined, OWN);
  const sell = async (name, email) => { const r = await call('POST', '/admin/venues', { name, custType: 'company', afm: AFM, email, contact: '', license: { type: 'seasonal', seasonEnd: day(300) } }, OWN); const id = r.d.id; return { id, H: { 'X-Venue-Key': raw('venue:' + id).key } }; };
  const accept = (co) => call('POST', '/venues/' + co.id + '/agreement', { accept: true }, co.H);
  const made = (co, body) => call('POST', '/venues/' + co.id + '/weddings', { label: 'Εκδήλωση', date: day(60), ...body }, co.H);
  const con = co => call('GET', '/venues/' + co.id, undefined, co.H);
  const addEvent = id => call('POST', '/admin/venues/' + id + '/events', {}, OWN);
  const peoplePlan = () => layout({
    tables: [{ id: 1, shape: 'round', x: 300, y: 300, label: 'Τραπέζι Α', capacity: 2, seats: ['g1', 'g2'] }],
    guests: { g1: { name: 'Νίκος Παπαδάκης', note: 'αλλεργία στα φιστίκια', groupId: 'grpA' }, g2: { name: 'Μαρία Οικονόμου', groupId: 'grpA' } },
    groups: [{ id: 'grpA', name: 'Τμήμα πωλήσεων', color: '#e26d8a' }],
    features: [{ id: 5, type: 'bar', x: 10, y: 10, by: 'couple' }] });
  try {
    // -- the sale --
    const A = await sell('Alpha ΑΕ', 'office@alpha.example');
    const va = raw('venue:' + A.id);
    ok(va.custType === 'company' && va.afm === AFM && va.license.type === 'per_wedding' && va.license.quota === 1 && !m.has('afm:' + AFM), 'company sale: a console with one event and its ΑΦΜ, whatever licence was sent, and no free-year claim', va.license);
    const due0 = raw('ledger:v:' + A.id).dues;
    ok(due0.length === 1 && due0[0].amount === 2500 && !due0[0].plusVat && due0[0].kind === 'company', 'company sale: 25 € with ΦΠΑ is expected', due0);
    const setupMail = sent[sent.length - 1];
    ok(/company console|κονσόλα της εταιρείας/i.test(setupMail.subject) && setupMail.text.includes('/venue.html?co=1#recover=') && !/κτήμα/i.test(setupMail.text + setupMail.subject), 'company sale: its own setup mail, and the link speaks to a company', setupMail.subject);
    const c0 = (await card('v:' + A.id)).d;
    ok(c0.customer.type === 'company' && c0.customer.afm === AFM, 'company sale: «Πελάτες» calls it a company', c0.customer.type);

    // -- the agreement --
    let r = await con(A);
    ok(r.status === 200 && r.d.needsAgreement === true && r.d.weddings === undefined && r.d.rooms === undefined && r.d.venue.custType === 'company', 'agreement: before it the console says so and shows nothing else', r.d);
    ok((await made(A)).status === 403 && (await made(A)).d.error === 'agreement_required', 'agreement: no event before it');
    ok((await call('POST', '/venues/' + A.id + '/rooms', {}, A.H)).d.error === 'agreement_required', 'agreement: no room before it');
    ok((await call('PUT', '/venues/' + A.id + '/keep', { years: 2 }, A.H)).d.error === 'agreement_required', 'agreement: no setting before it');
    ok((await call('POST', '/venues/' + A.id + '/agreement', {}, A.H)).status === 400 && !raw('venue:' + A.id).dpaAt, 'agreement: only a real tick counts');
    ok((await call('POST', '/venues/' + A.id + '/agreement', { accept: true })).status === 403, 'agreement: a stranger cannot accept for it');
    ok((await accept(A)).status === 200 && raw('venue:' + A.id).dpaAt > 0, 'agreement: accepted, with the date');
    const cardV = (await card('v:' + A.id)).d;
    ok(cardV.venue.dpaAt === raw('venue:' + A.id).dpaAt, 'agreement: the owner sees when', cardV.venue.dpaAt);
    r = await con(A);
    ok(r.status === 200 && !r.d.needsAgreement && Array.isArray(r.d.weddings) && r.d.canCreate === true && r.d.keepYears === 1, 'agreement: then the console opens, keeping plans 1 year by default', r.d.keepYears);
    const K0 = await call('POST', '/admin/venues', { name: 'Κτήμα Κανένα', license: { type: 'seasonal', seasonStart: day(-1), seasonEnd: day(300) } }, OWN);
    const KV = { id: K0.d.id, H: { 'X-Venue-Key': raw('venue:' + K0.d.id).key } };
    ok(!(await con(KV)).d.needsAgreement && !('custType' in (await con(KV)).d.venue), 'agreement: a Κτήμα is not asked here, and is not told any customer word');

    // -- per event --
    r = await made(A, { kind: 'wedding' });
    ok(r.status === 200 && r.d.kind === 'company' && raw('plan:' + r.d.planId).kind === 'company' && raw('venue:' + A.id).used === 1, 'per event: whatever is asked, a company makes a company event', r.d.kind);
    const E1 = r.d;
    r = await made(A);
    ok(r.status === 403 && r.d.error === 'quota_reached', 'per event: the one it bought is used, no second', r.d);
    ok((await con(A)).d.canCreate === false, 'per event: the console knows');
    const RACE = await sell('Παράλληλη ΑΕ', 'race@example.gr');
    await accept(RACE);
    const plans0 = [...m.keys()].filter(k => k.startsWith('plan:')).length;
    const raced = await Promise.all([1, 2, 3, 4, 5].map(() => made(RACE)));
    const venueNow = raw('venue:' + RACE.id);
    ok(raced.filter(x => x.status === 200).length === 1 && raced.filter(x => x.d.error === 'quota_reached').length === 4 && venueNow.used === 1 && venueNow.weddings.length === 1, 'per event: five at the same moment make one event from one payment', raced.map(x => x.status));
    ok([...m.keys()].filter(k => k.startsWith('plan:')).length === plans0 + 1, 'per event: the refused ones leave no plan behind');
    ok((await addEvent('nosuchvenue')).status === 404 && (await addEvent(KV.id)).status === 409, 'per event: «+1» is for a company only');
    ok((await call('POST', '/admin/venues/' + A.id + '/events', {})).status === 403, 'per event: «+1» needs the owner key');
    r = await addEvent(A.id);
    ok(r.status === 200 && raw('venue:' + A.id).license.quota === 2 && raw('ledger:v:' + A.id).dues.length === 2 && raw('ledger:v:' + A.id).dues[1].amount === 2500 && (await con(A)).d.canCreate === true, '«+1 εκδήλωση»: one more event and 25 € more expected');
    await call('PATCH', '/admin/venues/' + A.id, { license: { type: 'seasonal', seasonEnd: day(300) } }, OWN);
    ok(raw('venue:' + A.id).license.type === 'per_wedding' && raw('venue:' + A.id).license.quota === 2, 'per event: the licence form cannot turn a company into a season');
    await call('PATCH', '/admin/venues/' + A.id, { afm: '' }, OWN);
    ok(!('afm' in raw('venue:' + A.id)), 'per event: a company ΑΦΜ can be edited, as a γραφείο\'s can');
    await call('PATCH', '/admin/venues/' + A.id, { afm: AFM }, OWN);
    patchRaw('venue:' + A.id, v => { v.license.quota = 0; v.used = 0; });
    ok((await made(A)).d.error === 'quota_reached', 'per event: for a company 0 means none, never "no limit"');
    patchRaw('venue:' + A.id, v => { v.license.quota = 99; v.used = 1; });

    // -- the planner hears who opened it --
    r = await call('GET', '/plans/' + E1.planId, undefined, { 'X-Edit-Key': E1.venueKey });
    ok(r.d.role === 'venue' && r.d.owner.company === true, 'planner: told it is a company');
    const KE = (await made(KV)).d;
    ok((await call('GET', '/plans/' + KE.planId, undefined, { 'X-Edit-Key': KE.venueKey })).d.owner.company === undefined, 'planner: a Κτήμα stays a Κτήμα');
    ok((await call('GET', '/plans/' + KE.planId, undefined, { 'X-Edit-Key': KE.editKey })).d.owner.company === undefined, 'planner: and its client hears nothing of it');

    // -- saved rooms --
    const room = async (co, body) => (await call('POST', '/venues/' + co.id + '/rooms', body, co.H));
    const R1 = (await room(A, { name: 'Αίγλη' })).d, R2 = (await room(A, { name: '  Ξενοδοχείο Θάλασσα  ' })).d;
    ok(R1.name === 'Αίγλη' && R2.name === 'Ξενοδοχείο Θάλασσα' && raw('plan:' + R1.planId).template === true, 'rooms: two named rooms, each a template plan', R2.name);
    await call('PUT', '/plans/' + R1.planId, { plan: layout({ tables: [{ id: 1, shape: 'round', x: 111, y: 100, label: '1', capacity: 8, seats: Array(8).fill(null) }] }) }, { 'X-Edit-Key': R1.venueKey });
    await call('PUT', '/plans/' + R2.planId, { plan: layout({ tables: [{ id: 1, shape: 'round', x: 222, y: 100, label: '1', capacity: 8, seats: Array(8).fill(null) }] }) }, { 'X-Edit-Key': R2.venueKey });
    r = await con(A);
    ok(r.d.rooms.map(x => x.name).join() === 'Αίγλη,Ξενοδοχείο Θάλασσα' && r.d.rooms[0].tables === 1 && r.d.rooms[1].venueKey === R2.venueKey, 'rooms: the console lists them', r.d.rooms);
    ok(raw('venue:' + A.id).used === 1, 'rooms: a room costs no event');
    const usedBefore = raw('venue:' + A.id).used;
    let e = await made(A, { roomId: R2.planId });
    ok(e.status === 200 && e.d.fromTemplate && raw('plan:' + e.d.planId).plan.tables[0].x === 222 && raw('plan:' + e.d.planId).layoutAt > 0 && raw('venue:' + A.id).weddings.find(w => w.planId === e.d.planId).room === 'Ξενοδοχείο Θάλασσα', 'rooms: an event starts from the room chosen');
    ok((await con(A)).d.weddings.find(w => w.planId === e.d.planId).room === 'Ξενοδοχείο Θάλασσα', 'rooms: the event says which room');
    e = await made(A);
    ok(raw('plan:' + e.d.planId).plan.tables[0].x === 111, 'rooms: none named, the first one, as when a venue had one room');
    e = await made(A, { roomId: '' });
    ok(e.status === 200 && !e.d.fromTemplate && raw('plan:' + e.d.planId).plan === null, 'rooms: "" starts with no room');
    ok(raw('venue:' + A.id).used === usedBefore + 3, 'rooms: each event counts once');
    const B = await sell('Beta ΑΕ', 'office@beta.example'); await accept(B);
    const RB = (await room(B, { name: 'Του Beta' })).d;
    ok((await made(A, { roomId: RB.planId })).d.error === 'room_gone', 'rooms: another customer\'s room is refused');
    ok(raw('venue:' + A.id).used === usedBefore + 3, 'rooms: a refused event costs nothing');
    ok((await call('PATCH', '/venues/' + A.id + '/rooms/' + RB.planId, { name: 'Κλεμμένο' }, A.H)).status === 404 && raw('plan:' + RB.planId).name === 'Του Beta', 'rooms: another customer\'s room cannot be renamed');
    await call('DELETE', '/venues/' + A.id + '/rooms/' + RB.planId, undefined, A.H);
    ok(m.has('plan:' + RB.planId), 'rooms: another customer\'s room cannot be deleted');
    ok((await call('GET', '/venues/' + A.id, undefined, B.H)).status === 403 && (await call('POST', '/venues/' + A.id + '/rooms', {}, B.H)).status === 403, 'rooms: another customer\'s key opens nothing here');
    ok((await call('PATCH', '/venues/' + A.id + '/rooms/' + R2.planId, { name: '  ' }, A.H)).status === 400, 'rooms: a room keeps a name');
    r = await call('PATCH', '/venues/' + A.id + '/rooms/' + R2.planId, { name: 'Θάλασσα' }, A.H);
    ok(r.status === 200 && raw('plan:' + R2.planId).name === 'Θάλασσα' && (await con(A)).d.rooms[1].name === 'Θάλασσα', 'rooms: renamed');
    const fromR2 = (await made(A, { roomId: R2.planId })).d;
    r = await call('DELETE', '/venues/' + A.id + '/rooms/' + R2.planId, undefined, A.H);
    ok(r.status === 200 && !m.has('plan:' + R2.planId) && raw('plan:' + fromR2.planId).plan.tables[0].x === 222 && (await con(A)).d.rooms.length === 1, 'rooms: deleted, and the events made from it keep their copy');
    ok((await made(A, { roomId: R2.planId })).d.error === 'room_gone', 'rooms: a deleted room is refused');
    // a venue from before the list
    const LV = (await call('POST', '/admin/venues', { name: 'Κτήμα Παλιό', license: { type: 'seasonal', seasonStart: day(-1), seasonEnd: day(300) } }, OWN)).d;
    const LH = { 'X-Venue-Key': raw('venue:' + LV.id).key }, LID = 'legacyroomplan00000001';
    m.set('plan:' + LID, JSON.stringify({ name: 'Ο χώρος', plan: layout({ tables: [{ id: 1, shape: 'round', x: 333, y: 100, label: '1', capacity: 8, seats: Array(8).fill(null) }] }), editKey: 'e'.repeat(28), venueKey: 'v'.repeat(28), readKey: 'r'.repeat(24), owner: { type: 'venue', venueId: LV.id }, venueId: LV.id, template: true, perms: {}, createdAt: 1, updated: 1 }));
    patchRaw('venue:' + LV.id, v => { v.templateId = LID; });
    r = await call('GET', '/venues/' + LV.id, undefined, LH);
    ok(r.d.rooms.length === 1 && r.d.rooms[0].planId === LID && r.d.rooms[0].name === 'Ο χώρος', 'rooms: an old venue\'s single room is its first entry');
    ok(raw('plan:' + (await call('POST', '/venues/' + LV.id + '/weddings', { label: 'Γ' }, LH)).d.planId).plan.tables[0].x === 333, 'rooms: and its events still start from it');
    await call('POST', '/venues/' + LV.id + '/rooms', { name: 'Δεύτερος' }, LH);
    const lvr = raw('venue:' + LV.id);
    ok(lvr.rooms.length === 2 && lvr.rooms[0].planId === LID && !('templateId' in lvr), 'rooms: the first write turns it into the list, old room first', lvr.rooms);
    const kv0 = raw('plan:' + LID).venueKey, kv1 = raw('plan:' + lvr.rooms[1].planId).venueKey;
    await call('POST', '/venues/' + LV.id + '/rotate', { secret: 'newsecretnewsecret' }, LH);
    ok(raw('plan:' + LID).venueKey !== kv0 && raw('plan:' + lvr.rooms[1].planId).venueKey !== kv1, 'rooms: a new console key renews the links of every room');
    for (let i = lvr.rooms.length; i < 20; i++) await call('POST', '/venues/' + LV.id + '/rooms', { name: 'Χ' + i }, { 'X-Venue-Key': raw('venue:' + LV.id).key });
    r = await call('POST', '/venues/' + LV.id + '/rooms', { name: 'Ένας παραπάνω' }, { 'X-Venue-Key': raw('venue:' + LV.id).key });
    ok(r.status === 409 && r.d.error === 'too_many_rooms' && raw('venue:' + LV.id).rooms.length === 20, 'rooms: twenty at most');

    // -- start from an old design --
    const OLD = (await made(A, { roomId: '' })).d;
    await call('PUT', '/plans/' + OLD.planId, { plan: peoplePlan() }, { 'X-Edit-Key': OLD.venueKey });
    const srcBefore = m.get('plan:' + OLD.planId);
    r = await made(A, { fromPlanId: OLD.planId });
    let cp = raw('plan:' + r.d.planId).plan;
    ok(r.status === 200 && r.d.kind === 'company' && cp.tables[0].label === 'Τραπέζι Α' && cp.tables[0].seats.every(x => x === null) && !Object.keys(cp.guests).length, 'old design: room and tables, no people unless asked', cp.tables[0].seats);
    ok(cp.groups[0].name === 'Τμήμα πωλήσεων' && cp.features.length === 1 && cp.features[0].by === 'venue', 'old design: a company keeps its own groups and decor');
    r = await made(A, { fromPlanId: OLD.planId, people: true });
    cp = raw('plan:' + r.d.planId).plan;
    ok(r.status === 200 && cp.guests.g1.name === 'Νίκος Παπαδάκης' && cp.guests.g2.name === 'Μαρία Οικονόμου' && cp.tables[0].seats.join() === 'g1,g2' && cp.guests.g1.groupId === 'grpA', 'old design: with names and seats, asked for', cp.guests);
    ok(!JSON.stringify(cp).includes('αλλεργία') && !('note' in cp.guests.g1) && !JSON.stringify(raw('plan:' + r.d.planId)).includes('φιστίκια'), 'old design: the notes never travel', cp.guests.g1);
    ok(raw('plan:' + r.d.planId).layoutAt > 0 && raw('plan:' + r.d.planId).weddingDate === day(60), 'old design: its own date, with its room set');
    ok(m.get('plan:' + OLD.planId) === srcBefore, 'old design: the source is left exactly as it was');
    cp.guests.g1.name = 'x';
    ok(raw('plan:' + OLD.planId).plan.guests.g1.name === 'Νίκος Παπαδάκης', 'old design: the copy is its own');
    const BE = (await made(B, { roomId: '' })).d;
    r = await made(A, { fromPlanId: BE.planId, people: true });
    ok(r.status === 404 && r.d.error === 'source_gone', 'old design: another customer\'s plan is refused', r.d);
    ok((await made(A, { fromPlanId: R1.planId })).d.error === 'source_gone', 'old design: a room is not an event');
    const beforeRef = raw('venue:' + A.id).used;
    ok((await made(A, { fromPlanId: 'nosuchplan' })).status === 404 && raw('venue:' + A.id).used === beforeRef, 'old design: a missing source costs nothing');
    // a source in the trash
    const TR = (await made(A, { roomId: '' })).d;
    await call('DELETE', '/venues/' + A.id + '/weddings/' + TR.planId, undefined, A.H);
    ok((await made(A, { fromPlanId: TR.planId })).d.error === 'source_gone', 'old design: a deleted source is refused');
    // with the bought events used up
    patchRaw('venue:' + A.id, v => { v.used = v.license.quota; });
    ok((await made(A, { fromPlanId: OLD.planId })).d.error === 'quota_reached', 'old design: it is a new event, and needs one');
    patchRaw('venue:' + A.id, v => { v.used = 1; });
    // a never-saved source
    const EMP = (await made(A, { roomId: '' })).d;
    r = await made(A, { fromPlanId: EMP.planId, people: true });
    ok(r.status === 200 && raw('plan:' + r.d.planId).plan === null && !raw('plan:' + r.d.planId).layoutAt, 'old design: an empty source gives an empty event');
    // a venue: room only, its last client's words and decor stay behind
    const KS = (await made(KV)).d;
    await call('PUT', '/plans/' + KS.planId, { plan: peoplePlan() }, { 'X-Edit-Key': KS.venueKey });
    patchRaw('plan:' + KS.planId, p => { p.plan.features = [{ id: 5, type: 'bar', x: 10, y: 10, by: 'couple' }]; });   // the client's own decor; a venue's save stamps its own
    r = await made(KV, { fromPlanId: KS.planId, people: true });
    ok(r.status === 403 && r.d.error === 'people_not_allowed', 'old design: a Κτήμα cannot copy its last client\'s guests', r.d);
    r = await made(KV, { fromPlanId: KS.planId, kind: 'baptism' });
    cp = raw('plan:' + r.d.planId).plan;
    ok(r.status === 200 && !Object.keys(cp.guests).length && cp.tables[0].seats.every(x => x === null) && !cp.groups.some(g => g.name === 'Τμήμα πωλήσεων') && !cp.features.length && raw('plan:' + r.d.planId).kind === 'baptism', 'old design: a Κτήμα gets the room, not its last client\'s groups or decor', cp.groups);
    r = await call('POST', '/venues/' + KV.id + '/rooms', { name: 'Από εκδήλωση', fromPlanId: KS.planId }, KV.H);
    cp = raw('plan:' + r.d.planId).plan;
    ok(!cp.groups.some(g => g.name === 'Τμήμα πωλήσεων') && !cp.features.length, 'rooms: a Κτήμα\'s room from an event drops the client\'s groups and decor');
    r = await call('POST', '/venues/' + A.id + '/rooms', { name: 'Από εκδήλωση', fromPlanId: OLD.planId }, A.H);
    cp = raw('plan:' + r.d.planId).plan;
    ok(cp.groups[0].name === 'Τμήμα πωλήσεων' && !Object.keys(cp.guests).length && cp.tables[0].seats.every(x => x === null), 'rooms: a company\'s room from its own event keeps its groups, never the people');
    await call('DELETE', '/venues/' + A.id + '/rooms/' + r.d.planId, undefined, A.H);

    // -- how long plans are kept --
    const KP = (await made(A, { roomId: '' })).d;
    ok((await call('PUT', '/venues/' + A.id + '/keep', { years: 6 }, A.H)).status === 400 && (await call('PUT', '/venues/' + A.id + '/keep', { years: 0 }, A.H)).status === 400 && (await call('PUT', '/venues/' + A.id + '/keep', { years: 'forever' }, A.H)).status === 400, 'keep: 1 to 5 years, never "forever"');
    const lifeOf = async () => (await con(A)).d.weddings.find(w => w.planId === KP.planId).life.deleteAt;
    const d1 = await lifeOf();
    r = await call('PUT', '/venues/' + A.id + '/keep', { years: 3 }, A.H);
    ok(r.status === 200 && r.d.keepYears === 3 && (await con(A)).d.keepYears === 3 && Math.round(((await lifeOf()) - d1) / 86400000) === 730, 'keep: 3 years moves the deletion date two years on', { d1 });
    patchRaw('plan:' + KP.planId, p => { p.weddingDate = day(-500); });
    await mod.sweep(env);
    ok(m.has('plan:' + KP.planId), 'keep: an event 500 days old stays on 3 years');
    ok(raw('meta:archive').plans && KP.planId in raw('meta:archive').plans, 'keep: and is on the archive list');
    r = await call('PUT', '/venues/' + A.id + '/keep', { years: 1 }, A.H);
    ok(r.status === 200 && !m.has('meta:archive'), 'keep: shortening clears the archive list, or the hourly sweep would skip the plan');
    await mod.sweep(env);
    ok(!m.has('plan:' + KP.planId) && !raw('venue:' + A.id).weddings.some(w => w.planId === KP.planId), 'keep: a shortened period deletes what it no longer covers', raw('venue:' + A.id).weddings.length);
    ok(m.has('plan:' + R1.planId), 'keep: a room has no event date and is not touched by it');
    patchRaw('venue:' + A.id, v => { v.retention = { keep: true }; });
    ok((await con(A)).d.keepYears === null, 'keep: arranged by the owner, the console offers no choice');
    patchRaw('venue:' + A.id, v => { v.retention = { keepDays: 100 }; });
    ok((await con(A)).d.keepYears === null, 'keep: nor when the period is not a whole year');
    patchRaw('venue:' + A.id, v => { delete v.retention; });
    const K3 = await call('PUT', '/venues/' + KV.id + '/keep', { years: 4 }, KV.H);
    ok(K3.status === 200 && (await con(KV)).d.keepYears === 4, 'keep: a Κτήμα has the same choice');

    // -- the memory clock and forgetting --
    const CL = await sell('Gamma ΑΕ', 'office@gamma.example');
    let cd = (await card('v:' + CL.id)).d;
    ok(cd.memory && cd.memory.held === null, 'memory: an unused event does not hold a company\'s clock', cd.memory);
    ok((await card('v:' + KV.id)).d.memory.held === 'plans', 'memory: (a venue with events still waits)');
    await accept(CL);
    const CR = (await room(CL, { name: 'Αίθουσα' })).d, CR2 = (await room(CL, { name: 'Αίθουσα 2' })).d, CE = (await made(CL, { roomId: '' })).d;
    await call('PUT', '/plans/' + CE.planId, { plan: peoplePlan() }, { 'X-Edit-Key': CE.venueKey });
    cd = (await card('v:' + CL.id)).d;
    ok(cd.rooms.length === 2 && !JSON.stringify(cd.rooms).includes('Αίθουσα') && !JSON.stringify(cd.rooms).includes(CR.planId), 'the owner\'s card counts the rooms, without their names or ids', cd.rooms);
    r = await call('POST', '/admin/customers/' + encodeURIComponent('v:' + CL.id) + '/forget', {}, OWN);
    ok(r.status === 200 && !m.has('venue:' + CL.id) && !m.has('plan:' + CR.planId) && !m.has('plan:' + CR2.planId) && !m.has('plan:' + CE.planId), 'forgetting a company takes its rooms and its plans', r.d);
    ok(raw('books:v:' + CL.id).custType === 'company' && !JSON.stringify(raw('books:v:' + CL.id)).includes('Αίθουσα'), 'forgetting a company: the books keep the word, no room');
    // an old-style venue forgotten: its one room goes too
    const LR = raw('venue:' + LV.id).rooms.map(x => x.planId);
    patchRaw('venue:' + LV.id, v => { v.templateId = LID; delete v.rooms; });
    await call('POST', '/admin/customers/' + encodeURIComponent('v:' + LV.id) + '/forget', {}, OWN);
    ok(!m.has('plan:' + LID), 'forgetting an old venue takes its room');

    // -- what the screen check found: the suite never runs the planner, so these hold the pieces it reads --
    const WC = await sell('Delta ΑΕ', 'office@delta.example');
    await accept(WC);
    patchRaw('venue:' + WC.id, v => { v.license.quota = 9; });
    const WR = (await room(WC, { name: 'Αίθουσα' })).d;
    r = await call('GET', '/plans/' + WR.planId, undefined, { 'X-Edit-Key': WR.venueKey });
    ok(r.d.template === true && r.d.kind === 'company', 'a company\'s room opens as a company event, never with a bride', r.d.kind);
    const KR = (await room(KV, { name: 'Αίθουσα' })).d;
    ok(!('kind' in raw('plan:' + KR.planId)), 'a Κτήμα\'s room stays shared by every kind');
    const WE = (await call('POST', '/venues/' + WC.id + '/weddings', { date: day(60), roomId: '' }, WC.H)).d;
    ok(raw('plan:' + WE.planId).name === 'Εκδήλωση', 'a company event with no name is never called a wedding', raw('plan:' + WE.planId).name);
    await call('PATCH', '/venues/' + WC.id + '/weddings/' + WE.planId, { kind: 'wedding' }, WC.H);
    ok(raw('plan:' + WE.planId).kind === 'company', 'a company cannot turn its event into a wedding', raw('plan:' + WE.planId).kind);

    const fs = await import('node:fs');
    const rd = f => fs.readFileSync(path.join(root, f), 'utf8'), pl = rd('planner.src.html'), vh = rd('venue.html'), ad = rd('admin.html');
    const OW = ['rbVenue', 'rbVenueTip', 'rbTemplate', 'rbTemplateTip', 'openedAsVenue', 'goneVenue', 'cVenueLinks', 'awVenue', 'rbSupportOnVenue', 'tPreviewOff'];
    for (const k of OW) {
      const said = [...pl.matchAll(new RegExp('\\bo_' + k + ':"([^"]*)"', 'g'))].map(x => x[1]);
      ok(said.length === 3 && said.every(t => !/κτήμα|κτήματ|venue|location|ζευγάρ|couple|Paar|πελάτ/i.test(t)), 'planner: a company hears «' + k + '» in its own words, in three languages', said);
    }
    ok(/if\(CO_OWNER\)\{ s=T\["o_"\+k\]/.test(pl) && /couplePerms=prof\.company\?null:/.test(pl) && pl.indexOf('let CO_OWNER=false') < pl.indexOf('function tr(k,v)'), 'planner: a company\'s words come first, and nothing asks what a client may change');
    ok(/\(CO_OWNER\|\|OFFICE\)&&!p\.cloudId&&!p\.support/.test(pl) && !/<title>[^<]*Κτήματος/.test(vh), 'a company sees no empty «Ο γάμος μας» in its list, and a link to its console previews no Κτήμα');
    ok(/needsAgreement/.test(vh) && /Κονσόλα εταιρείας/.test(vh) && /Μαζί με τα ονόματα και τις θέσεις/.test(vh) && /keepYears/.test(vh), 'console: the agreement, the company words, the names tick and the keep choice are there');
    ok(/\+1 εκδήλωση \(25 €\)/.test(ad) && /newCompany/.test(ad) && /convertFrom=pre && pre\.lead/.test(ad), 'admin: «+ Εταιρεία» and «+1 εκδήλωση», and a company is not said to come from a contact');
    const reply = ad.slice(ad.indexOf('{ id:"pay"'), ad.indexOf('{ id:"remind"'));
    ok(/k==="company"/.test(reply) && /αμέσως και ολόκληρο/.test(reply) && /14 μέρες/.test(reply), 'admin: the payment reply promises a company the console at once, and everyone else the 14 days');
    const gd = rd('plano-trapezion-etairikis-ekdilosis.html');
    ok(!/14 ημερών|21 ημέρες|υπαναχώρησ|30 ημέρες πριν<\/b>/.test(gd) && /αμέσως και ολόκληρο/.test(gd) && /από έναν έως πέντε/.test(gd), 'the company guide promises what phase 3 does, not the old waits');
    const tm = rd('terms.html'), dp = rd('dpa.html'), pv = rd('privacy.html');
    ok(/8Α\. Εταιρείες με δική τους κονσόλα/.test(tm) && /8A\. Companies with their own console/.test(tm) && /από 1 έως 5 χρόνια/.test(tm) && /from 1 to 5 years/.test(tm), 'terms: article 8A and the 1–5 year choice, in both languages');
    ok(/από 1 έως 5 έτη/.test(dp) && /from 1 to 5 years/.test(dp) && /Εταιρείες\.<\/b>/.test(dp) && /Companies\.<\/b>/.test(dp), 'dpa: §4 states the choice and the agreement covers a company, in both languages');
    ok(/από 1 έως 5 χρόνια/.test(pv) && /from 1 to 5 years/.test(pv) && /Εταιρείες με δική τους κονσόλα/.test(pv) && /Companies with their own console/.test(pv), 'privacy: the company as controller and the choice, in both languages');
  } finally {
    env.MAIL = mail0;
    m.clear(); for (const [k, v] of saved) m.set(k, v);
  }
}

// ---- COMPANIES-PLAN.md phase 4: a γραφείο εκδηλώσεων in public ----
{
  const saved = new Map(m), day = n => athensDay(n), mail0 = env.MAIL, sent = [];
  env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { sent.push(msg); return true; } };
  m.set('meta:owner', JSON.stringify({ email: 'andreas@example.gr', emailVerified: true, lang: 'el' }));
  // A valid ΑΦΜ for any eight digits, so these never meet a claim an earlier section left behind.
  const afmOf = s => s + ([...s].reduce((a, x, i) => a + Number(x) * 2 ** (8 - i), 0) % 11 % 10);
  let ipN = 0;
  const su = body => call('POST', '/signup/venue', { phone: '2101112233', terms: true, lang: 'el', ...body }, { 'X-Real-IP': '198.18.40.' + (++ipN) });
  const lastTo = to => sent.filter(x => x.to === to).pop();
  const noLink = t => t.replace(/https?:\/\/\S+/g, '');   // the address itself says venue.html, and nobody reads that as a word
  const rowsOf = afm => [...m.keys()].filter(k => k.startsWith('venue:') && raw(k).afm === afm);
  const open = async (to, secret) => {
    const t = (lastTo(to).text.match(/#recover=([^\s]+)/) || [])[1];
    const r = await call('POST', '/recover/venue', { token: t, secret });
    return { id: r.d.venueId, status: r.status, H: { 'X-Venue-Key': r.d.key } };
  };
  try {
    // -- the sign-up --
    const A1 = afmOf('77400101'), MAIL1 = 'hello@orizon.example';
    let r = await su({ name: 'Ορίζων Events', afm: A1, email: MAIL1, custType: 'organiser' });
    ok(r.status === 200 && JSON.stringify(r.d) === '{"ok":true}', 'γραφείο sign-up: the same one-word answer', r.d);
    const claim = raw('afm:' + A1), v0 = raw('venue:' + claim.venueId);
    ok(v0.custType === 'organiser' && raw('signup:' + claim.signupId).custType === 'organiser', 'γραφείο sign-up: the word is on the venue and on the signup row', v0.custType);
    ok(claim.status === 'pending' && v0.license.autoRenew === false && v0.license.seasonEnd && v0.selfSignup === true, 'γραφείο sign-up: the same free year as a Κτήμα, claimed through the same ΑΦΜ row', claim);
    const m1 = lastTo(MAIL1);
    ok(/γραφείου/.test(m1.subject) && m1.text.includes('/venue.html?of=1#recover=') && !/κτήμα|κτήματ/i.test(m1.subject + m1.text), 'γραφείο sign-up: its setup mail says γραφείο, links ?of=1 and never says κτήμα', m1.subject);
    ok(!/διοργανωτ/i.test(m1.subject + m1.text), 'γραφείο sign-up: and it is never «διοργανωτής»');
    const own = lastTo('andreas@example.gr');
    ok(/γραφείου εκδηλώσεων/.test(own.subject) && own.text.includes('Ορίζων Events') && own.text.includes(A1), 'γραφείο sign-up: Andreas hears it is a γραφείο', own.subject);
    r = await call('GET', '/admin/customers', undefined, OWN);
    ok(r.d.customers.filter(c => c.name === 'Ορίζων Events').length === 1 && r.d.customers.find(c => c.name === 'Ορίζων Events').type === 'organiser', '«Πελάτες»: a γραφείο that signed up is one row, under its own type', r.d.customers.filter(c => c.name === 'Ορίζων Events'));
    for (const [lang, word, wrong] of [['en', /agency/i, /\bvenue\b/i], ['de', /Agentur/, /Location/]]) {
      const to = 'hello-' + lang + '@orizon.example';
      await su({ name: 'Horizon ' + lang, afm: afmOf(lang === 'en' ? '77400102' : '77400103'), email: to, lang, custType: 'organiser' });
      const x = lastTo(to);
      ok(word.test(x.subject) && word.test(x.text) && x.text.includes('?of=1#recover=') && !wrong.test(noLink(x.subject + ' ' + x.text)), 'γραφείο sign-up: the ' + lang + ' setup mail speaks its word', x.subject);
    }

    // -- only that one word comes through this door --
    for (const [word, afm] of [['company', '77400104'], ['nonsense', '77400105'], ['ORGANISER', '77400106']]) {
      const to = word.toLowerCase() + '@door.example', a = afmOf(afm);
      await su({ name: 'Πόρτα ' + word, afm: a, email: to, custType: word });
      const row = raw('venue:' + raw('afm:' + a).venueId);
      ok(!('custType' in row) && row.license.type !== 'per_wedding' && !lastTo(to).text.includes('of=1') && !lastTo(to).text.includes('co=1'), 'public sign-up: custType «' + word + '» makes a plain Κτήμα, never a company', row.custType);
    }
    const KT = afmOf('77400107');
    await su({ name: 'Κτήμα Βουνό', afm: KT, email: 'vouno@ktima.example' });
    const mK = lastTo('vouno@ktima.example');
    ok(!('custType' in raw('venue:' + raw('afm:' + KT).venueId)) && /κτήματός/.test(mK.subject) && !mK.text.includes('of=1'), 'public sign-up: a Κτήμα signs up exactly as before', mK.subject);

    // -- one free year per ΑΦΜ, whichever word it comes under --
    await su({ name: 'Ορίζων ξανά', afm: A1, email: 'again@orizon.example' });
    ok(rowsOf(A1).length === 1 && raw('venue:' + claim.venueId).name === 'Ορίζων Events', 'one ΑΦΜ: a γραφείο already waiting is not joined by a Κτήμα with the same number');
    await su({ name: 'Βουνό ως γραφείο', afm: KT, email: 'other@office.example', custType: 'organiser' });
    ok(rowsOf(KT).length === 1 && !('custType' in raw('venue:' + raw('afm:' + KT).venueId)), 'one ΑΦΜ: a waiting Κτήμα cannot be turned into a γραφείο by someone typing its ΑΦΜ');

    // -- open it: the agreement comes first --
    const O = await open(MAIL1, 'orizon-console-2026');
    ok(O.status === 200 && raw('afm:' + A1).status === 'trial' && !!raw('venue:' + O.id).trial.verifiedAt, 'γραφείο: the setup link opens its free year');
    await su({ name: 'Ορίζων τρίτο', afm: afmOf('77400108'), email: MAIL1, custType: 'organiser' });
    ok(lastTo(MAIL1).text.includes('/venue.html?of=1#recover') && !/κτήμα|κτήματ/i.test(lastTo(MAIL1).text + lastTo(MAIL1).subject), 'γραφείο: asked again from an address with a console, it is sent to its own login, in neutral words', lastTo(MAIL1).subject);
    await su({ name: 'Ορίζων τέταρτο', afm: A1, email: 'nosy@elsewhere.example', custType: 'organiser' });
    ok(!/κτήμα|κτήματ/i.test(lastTo(MAIL1).text + lastTo(MAIL1).subject) && !/κτήμα|κτήματ/i.test(lastTo('nosy@elsewhere.example').text + lastTo('nosy@elsewhere.example').subject), 'γραφείο: «that ΑΦΜ has had its free year» and the plain acknowledgement both say no κτήμα', [lastTo(MAIL1).subject, lastTo('nosy@elsewhere.example').subject]);
    const made = (body, H = O.H, id = O.id) => call('POST', '/venues/' + id + '/weddings', { label: 'Εκδήλωση', date: day(60), ...body }, H);
    let con = await call('GET', '/venues/' + O.id, undefined, O.H);
    ok(con.status === 200 && con.d.needsAgreement === true && con.d.venue.custType === 'organiser' && !JSON.stringify(con.d).includes(A1), 'agreement: a γραφείο is asked at the first opening, and its console carries no ΑΦΜ', con.d);
    ok((await made({})).d.error === 'agreement_required' && (await call('POST', '/venues/' + O.id + '/rooms', {}, O.H)).d.error === 'agreement_required', 'agreement: no event and no room before the tick');
    ok((await call('POST', '/venues/' + O.id + '/agreement', {}, O.H)).status === 400 && !raw('venue:' + O.id).dpaAt, 'agreement: only a real tick counts');
    ok((await call('POST', '/venues/' + O.id + '/agreement', { accept: true })).status === 403 && !raw('venue:' + O.id).dpaAt, 'agreement: a stranger cannot accept for it');
    r = await call('POST', '/venues/' + O.id + '/agreement', { accept: true }, O.H);
    ok(r.status === 200 && raw('venue:' + O.id).dpaAt > 0, 'agreement: the tick is saved with its date', r.d);
    con = await call('GET', '/venues/' + O.id, undefined, O.H);
    ok(!con.d.needsAgreement && con.d.weddings !== undefined, 'agreement: then the console opens');

    // -- a Κτήμα is asked nothing and told nothing --
    const K = await open('vouno@ktima.example', 'vouno-console-2026');
    const kc = await call('GET', '/venues/' + K.id, undefined, K.H);
    ok(kc.status === 200 && !kc.d.needsAgreement && !JSON.stringify(kc.d.venue).includes('custType'), 'a Κτήμα: no tick (it signs the paper one) and no word', kc.d.venue);

    // -- two rooms, two events, in two kinds --
    const R1 = (await call('POST', '/venues/' + O.id + '/rooms', { name: 'Ξενοδοχείο Αίγλη' }, O.H)).d;
    const R2 = (await call('POST', '/venues/' + O.id + '/rooms', { name: 'Κήπος Ανατολή' }, O.H)).d;
    const roomsNow = (await call('GET', '/venues/' + O.id, undefined, O.H)).d.rooms;
    ok(roomsNow.length === 2, 'γραφείο: keeps two rooms', [R1, R2, roomsNow]);
    const E1 = await made({ roomId: roomsNow[0].id, kind: 'wedding', label: 'Γάμος Α' });
    const E2 = await made({ roomId: roomsNow[1].id, kind: 'company', label: 'Δείπνο Β' });
    ok(E1.status === 200 && E2.status === 200 && E2.d.kind === 'company', 'γραφείο: two events from two rooms', [E1.d, E2.d]);
    ok(raw('venue:' + O.id).custType === 'organiser' && raw('venue:' + O.id).license.type !== 'per_wedding', 'γραφείο: a company event for a client does not make the γραφείο a company');

    // -- everyone on the plan hears the word, and nothing more --
    const rec = raw('plan:' + E1.d.planId);
    for (const [who, H] of [['γραφείο', { 'X-Edit-Key': rec.venueKey }], ['client', { 'X-Edit-Key': rec.editKey }], ['viewer', { 'X-View-Key': rec.readKey }]]) {
      const p = await call('GET', '/plans/' + E1.d.planId, undefined, H);
      const said = JSON.stringify(p.d);
      ok(p.status === 200 && p.d.owner && p.d.owner.office === true && !said.includes(A1) && !said.includes('custType') && !said.includes('organiser'), 'the plan tells the ' + who + ' «office» and no more', p.d.owner);
    }
    const KE = await made({ label: 'Γάμος Κτήματος' }, K.H, K.id);
    const kp = await call('GET', '/plans/' + KE.d.planId, undefined, { 'X-Edit-Key': raw('plan:' + KE.d.planId).editKey });
    ok(kp.status === 200 && !(kp.d.owner && kp.d.owner.office), 'a Κτήμα\'s client is told no such thing', kp.d.owner);

    // -- old designs --
    const people = layout({
      tables: [{ id: 1, shape: 'round', x: 300, y: 300, label: 'Τραπέζι Α', capacity: 2, seats: ['g1', 'g2'] }],
      guests: { g1: { name: 'Νίκος Παπαδάκης', note: 'αλλεργία στα φιστίκια', groupId: 'grpA' }, g2: { name: 'Μαρία Οικονόμου', groupId: 'grpA' } },
      groups: [{ id: 'grpA', name: 'Φίλοι Νίκου', color: '#e26d8a' }],
      vendors: [{ id: 'v1', role: 'DJ', name: 'Παλιός DJ', phone: '6911111111', time: '19:00', where: '' }],
      timeline: [{ id: 't1', time: '22:00', what: 'Κοπή τούρτας Παλαιού', who: 'DJ', note: '' }] });
    await call('PUT', '/plans/' + E1.d.planId, { plan: people }, { 'X-Edit-Key': rec.venueKey });
    ok(raw('plan:' + E1.d.planId).plan.vendors[0].name === 'Παλιός DJ', 'vendors: the server keeps the list with the plan');
    const before = m.get('plan:' + E1.d.planId);
    r = await made({ fromPlanId: E1.d.planId });
    let cp = raw('plan:' + r.d.planId).plan;
    ok(r.status === 200 && !Object.keys(cp.guests).length && cp.tables[0].seats.every(x => x === null) && !JSON.stringify(cp).includes('Φίλοι Νίκου'), 'old design: unasked, a γραφείο copies the room only, as for a new client: no names, seats or groups', cp.groups);
    ok(!('vendors' in cp), 'old design: the room alone carries no vendors', cp.vendors);
    ok(raw('plan:' + E1.d.planId).plan.timeline[0].time === '22:00' && !('timeline' in cp), 'timeline: kept with the plan, and the room alone carries none', cp.timeline);
    r = await made({ fromPlanId: E1.d.planId, people: true });
    cp = raw('plan:' + r.d.planId).plan;
    ok(r.status === 200 && cp.guests.g1.name === 'Νίκος Παπαδάκης' && cp.tables[0].seats.join() === 'g1,g2' && cp.guests.g1.groupId === 'grpA' && cp.groups[0].name === 'Φίλοι Νίκου', 'old design: asked, a γραφείο brings names, seats and their groups (Andreas, 2026-11-04)', cp.guests);
    ok(!JSON.stringify(raw('plan:' + r.d.planId)).includes('φιστίκια') && !('note' in cp.guests.g1), 'old design: the notes never travel, for a γραφείο either', cp.guests.g1);
    ok(!('vendors' in cp) && !JSON.stringify(raw('plan:' + r.d.planId)).includes('6911111111'), 'old design: the vendors never travel, even with the names and seats', cp.vendors);
    ok(!('timeline' in cp) && !JSON.stringify(raw('plan:' + r.d.planId)).includes('Παλαιού'), 'old design: the timeline never travels, even with the names and seats', cp.timeline);
    ok(m.get('plan:' + E1.d.planId) === before, 'old design: the source is left as it was');
    await call('PUT', '/plans/' + KE.d.planId, { plan: people }, { 'X-Edit-Key': raw('plan:' + KE.d.planId).venueKey });
    r = await made({ fromPlanId: KE.d.planId, people: true }, K.H, K.id);
    ok(r.status === 403 && r.d.error === 'people_not_allowed', 'old design: a Κτήμα still copies only the room', r.d);
    r = await made({ fromPlanId: KE.d.planId, people: true });
    ok(r.status === 404 && r.d.error === 'source_gone', 'old design: a γραφείο cannot reach another customer\'s plan', r.d);

    // -- the ΑΦΜ that holds a free year cannot be edited away --
    r = await call('PATCH', '/admin/venues/' + O.id, { afm: afmOf('77400109') }, OWN);
    ok(raw('venue:' + O.id).afm === A1 && raw('afm:' + A1).status === 'trial', 'a γραφείο that signed up: its ΑΦΜ is its free-year claim, and the card cannot move it', raw('venue:' + O.id).afm);
    const SOLD_AFM = afmOf('77400110'), SOLD_NEW = afmOf('77400111');
    const SOLD = (await call('POST', '/admin/venues', { name: 'Γραφείο Πώληση', custType: 'organiser', afm: SOLD_AFM, license: { type: 'seasonal', seasonEnd: day(300) } }, OWN)).d;
    await call('PATCH', '/admin/venues/' + SOLD.id, { afm: SOLD_NEW }, OWN);
    ok(raw('venue:' + SOLD.id).afm === SOLD_NEW, 'a γραφείο sold by hand: its ΑΦΜ can still be corrected');


    // -- forgotten: the books keep the word, never the ΑΦΜ --
    r = await call('POST', '/admin/customers/' + encodeURIComponent('v:' + SOLD.id) + '/forget', {}, OWN);
    const bk = raw('books:v:' + SOLD.id);
    ok(r.status === 200 && bk.custType === 'organiser' && !JSON.stringify(bk).includes(SOLD_NEW), 'forgetting a γραφείο: the books keep the word, never the ΑΦΜ', bk);

    // -- the pages --
    const fs = await import('node:fs');
    const rd = f => fs.readFileSync(path.join(root, f), 'utf8');
    const pl = rd('planner.src.html'), vh = rd('venue.html'), ad = rd('admin.html'), wk = rd('wedding-sync-worker.js');
    const a = pl.indexOf('const T_ALL='), b = pl.indexOf('const T=T_ALL[LANG]');
    const TA = new Function('return (' + pl.slice(a + 'const T_ALL='.length, b).trim().replace(/;$/, '') + ')')();
    const gKeys = Object.keys(TA.el).filter(k => k.startsWith('g_'));
    ok(gKeys.length >= 37 && ['en', 'de'].every(l => gKeys.every(k => TA[l][k] != null)) && ['en', 'de'].every(l => Object.keys(TA[l]).filter(k => k.startsWith('g_')).every(k => TA.el[k] != null)), 'planner: every γραφείο line exists in all three languages', gKeys.length);
    // «διοργανωτής» may stay: on γιορτή screens it is the client, with the γραφείο as its own word beside it.
    const WRONG = { el: /κτήμα|κτήματ/i, en: /\bvenue\b|\bvenue's\b/i, de: /Location/ };
    for (const l of ['el', 'en', 'de']) {
      const bad = gKeys.filter(k => WRONG[l].test(JSON.stringify(TA[l][k])));
      ok(bad.length === 0, 'planner: no ' + l + ' γραφείο line says the word it replaces', bad);
    }
    // A plain line with the word, and no γραφείο twin, would still reach its screens. cUploadNone shows only on a device-only plan, which has no owner, and names both.
    const leak = Object.keys(TA.el).filter(k => !/^(g_|o_|c_)/.test(k) && k !== 'tour' && k !== 'cUploadNone' && /κτήμα|κτήματ/i.test(JSON.stringify(TA.el[k]))).filter(k => {
      const m0 = k.match(/^(b_|p_)(.*)$/), base = m0 ? m0[2] : k, p = m0 ? m0[1] : '';
      return TA.el['g_' + p + base] == null && TA.el['g_' + base] == null;
    });
    ok(leak.length === 0, 'planner: no line that says κτήμα reaches a γραφείο without its own twin', leak);
    ok(/if\(OFFICE && p\)\{ s=T\["g_"\+p\+k\]/.test(pl) && /OFFICE=!!\(cur && cur\.office\)/.test(pl), 'planner: the overlay looks up the kind first, then the plain γραφείο line');
    ok(/isOf=\(\)/.test(vh) && /of=1/.test(vh) && /custType:"organiser"|custType="organiser"/.test(vh) && /Μόνο αν η νέα εκδήλωση είναι του ίδιου πελάτη/.test(vh), 'console: its own word and the hint beside copying guests');
    ok(/custType/.test(vh) && /Είμαι γραφείο εκδηλώσεων/.test(vh) && /Γραφείο εκδηλώσεων/.test(vh), 'console: the sign-up asks, and a bare link can switch');
    const consolePathUses = wk.split('consolePath(v)').length - 1;
    ok(consolePathUses >= 3 && /trialEnds/.test(wk), 'mails: the yearly reminders link through the customer\'s own console path', consolePathUses);
    ok(/id:"oprice", office:true/.test(ad) && /id:"oremind", office:true/.test(ad) && ad.split('venue.html?of=1#signup').length === 5, 'admin: a γραφείο contact has its own ready replies (and their English twins), linking its own sign-up');

    // -- the public pages --
    const gd = rd('grafeio-ekdiloseon.html'), ix = rd('index.html'), dock = rd('server/Dockerfile');
    ok(dock.split('grafeio-ekdiloseon.html').length === 3 && rd('sitemap.xml').includes('grafeio-ekdiloseon.html'), 'guide: in both Dockerfile lists and the sitemap');
    ok(!/noindex/.test(gd) && gd.includes('<link rel="canonical" href="https://takeaseat.gr/grafeio-ekdiloseon.html">') && JSON.parse(gd.match(/<script type="application\/ld\+json">\s*([\s\S]*?)<\/script>/)[1])['@graph'].length === 2, 'guide: indexable, with one address and readable structured data');
    ok(gd.includes('href="/venue.html?of=1#signup"') && gd.includes('/epikoinonia.html?kind=organiser&amp;q=demo') && /349 € \+ ΦΠΑ/.test(gd), 'guide: signs up as a γραφείο, asks a demo as a γραφείο, and names the price');
    ok(!/διοργανωτ/i.test(gd) && !/σβήνουμε ποτέ/.test(gd) && /Έναν χρόνο μετά/.test(gd) && /σημειώσεις των καλεσμένων σας σβήνονται/.test(gd) && /από έναν έως πέντε/.test(gd), 'guide: never «διοργανωτής», and it states the year, the notes and the 1 to 5 years');
    ok(ix.includes('id="grafeia"') && ix.includes('href="/venue.html?of=1#signup"') && ix.includes('href="/grafeio-ekdiloseon.html"') && !/διοργανωτ/i.test(ix), 'home: a γραφείο section, with its own sign-up and guide');
    const tm = rd('terms.html'), dp = rd('dpa.html'), pv = rd('privacy.html');
    ok(/κτήματα, χώρους δεξιώσεων και γραφεία εκδηλώσεων/.test(tm) && /<b>Γραφείο εκδηλώσεων:<\/b>/.test(tm) && /event agencies/.test(tm) && /<b>Event agency:<\/b>/.test(tm), 'terms: «Κτήμα» includes a γραφείο, in both languages');
    ok(/<b>Γραφεία εκδηλώσεων\.<\/b>/.test(dp) && /<b>Event agencies\.<\/b>/.test(dp) && /του ίδιου πελάτη/.test(dp) && /same client/.test(dp), 'dpa: the γραφείο as controller, its tick and the rule on copying guests, in both languages');
    ok(/<b>Γραφεία εκδηλώσεων:<\/b>/.test(pv) && /<b>Event agencies:<\/b>/.test(pv), 'privacy: the γραφείο as controller, in both languages');
    ok(!/διοργανωτ/i.test(vh.slice(vh.indexOf('const ownerW'), vh.indexOf('const ownerW') + 200)), 'console: the word is never «διοργανωτής»');
  } finally {
    env.MAIL = mail0;
    m.clear(); for (const [k, v] of saved) m.set(k, v);
  }
}

// ---------- 30. the free online plan: sign up alone, up to 8 guest tables, unlock for 25 €, unused plans go ----------
{
  const saved = new Map(m), mail0 = env.MAIL, sent = [];
  env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { sent.push(msg); return true; } };
  let ipN = 0;
  const su = (body, ip) => call('POST', '/signup/free', { name: 'Ελένη & Πέτρος', email: 'free1@example.gr', kind: 'wedding', date: athensDay(10), terms: true, lang: 'el', ...body },
    { 'X-Real-IP': ip || ('198.18.60.' + (++ipN)) });
  const lastTo = to => sent.filter(x => x.to === to).pop();
  const coupleBy = e => [...m.keys()].filter(k => k.startsWith('couple:')).map(k => raw(k)).find(c => c.email === e) || null;
  const claimOf = x => (String((x && x.text) || '').match(/#claim=([A-Za-z0-9]+)/) || [])[1] || '';
  const tablesN = n => Array.from({ length: n }, (_, i) => ({ id: i + 1, shape: 'round', x: 100 * i, y: 100, label: String(i + 1), capacity: 8, seats: Array(8).fill(null) }));
  const head = { id: 99, shape: 'head', x: 0, y: 0, label: 'Νυφικό', capacity: 6, seats: Array(6).fill(null) };
  const ago = (k, days, fields) => patchRaw(k, o => { for (const f of fields) if (o[f]) o[f] -= days * 86400000; });
  const TIMES = ['createdAt', 'claimAt', 'claimedAt', 'seenAt'];
  try {
    // -- the shape, before anything is written --
    const c0 = m.size;
    const bad = [[{ name: '  ' }, 'bad_name'], [{ email: 'όχι' }, 'bad_email'], [{ date: '' }, 'bad_date'], [{ date: athensDay(-1) }, 'bad_date'],
      [{ date: athensDay(800) }, 'bad_date'], [{ date: '2027-02-30' }, 'bad_date'], [{ terms: false }, 'terms_required'], [{ terms: 'yes' }, 'terms_required']];
    for (const [b, err] of bad) { const r = await su(b, '198.18.61.1'); ok(r.status === 400 && r.d.error === err, 'free: «' + JSON.stringify(b) + '» is refused (' + err + ')', r.d); }
    ok(m.size === c0 && sent.length === 0, 'free: a refused sign-up writes nothing and mails nothing');
    { const keep = env.MAIL; delete env.MAIL; const r = await su({}); env.MAIL = keep;
      ok(r.status === 503 && r.d.error === 'mail_off' && !coupleBy('free1@example.gr'), 'free: with mail off there is no way in, so nothing is made'); }

    // -- a good sign-up: one couple record, one plan nobody can open yet, one mail --
    const r1 = await su({ email: 'Free1@Example.gr' });
    ok(r1.status === 200 && JSON.stringify(r1.d) === '{"ok":true}', 'free: the answer is one word', r1.d);
    const F = coupleBy('free1@example.gr');
    ok(F && F.free === true && !F.unlockedAt && F.termsAt > 0 && F.kind === 'wedding' && !F.custType && F.mailed === true, 'free: a couple record marked free, with the time the terms were accepted', F);
    const FP = raw('plan:' + F.planId);
    ok(FP.weddingDate === athensDay(10) && FP.opensAt === null && FP.coupleId === F.id && FP.plan === null, 'free: its plan carries the event date and opens at once (nothing bought, nothing to withdraw from)', FP);
    ok(!m.has('ledger:c:' + F.id), 'free: no due is written: nothing is owed');
    ok((raw('couples:index') || []).includes(F.id) && (raw('email:free1@example.gr').couples || []).includes(F.id), 'free: indexed, so the address can recover its links');
    const mail1 = lastTo('free1@example.gr');
    ok(mail1 && /δωρεάν/.test(mail1.subject) && /έως 8 τραπέζια/.test(mail1.text) && /25 €/.test(mail1.text) && claimOf(mail1) === F.claimToken, 'free: the mail carries the one-time link, the 8 tables and the 25 € unlock', mail1 && mail1.text);
    ok((await call('GET', '/plans/' + F.planId)).status === 401, 'free: the plan id alone opens nothing');

    // -- one plan per address: the second sign-up re-sends the links, never a second plan --
    let before = sent.length;
    ok(JSON.stringify((await su({ name: 'Δεύτερο' })).d) === '{"ok":true}', 'free: the same address again answers the same word');
    ok([...m.keys()].filter(k => k.startsWith('couple:') && raw(k).email === 'free1@example.gr').length === 1, 'free: … and makes no second plan');
    ok(sent.length === before + 1 && sent[before].to === 'free1@example.gr' && claimOf(sent[before]) === F.claimToken, 'free: … the address gets its links again, as /recover sends (the unopened link, once more)', sent[before] && sent[before].subject);
    m.set('email:venue-free@example.gr', JSON.stringify({ venues: ['someVenue'], couples: [] }));
    await su({ email: 'venue-free@example.gr' });
    ok(!coupleBy('venue-free@example.gr'), 'free: an address that has a console gets no free plan');

    // -- the bot trap and the limits --
    before = sent.length;
    ok((await su({ email: 'bot@example.gr', website: 'http://spam' })).status === 200 && !coupleBy('bot@example.gr') && sent.length === before, 'free: the bot trap answers ok and makes nothing');
    const ipR = [];
    for (let i = 0; i < 4; i++) ipR.push(await su({ email: 'ip' + i + '@example.gr' }, '198.18.62.9'));
    ok(ipR.slice(0, 3).every(x => x.status === 200) && ipR[3].status === 429 && !coupleBy('ip3@example.gr'), 'free: three sign-ups a day from one address, the fourth waits', ipR.map(x => x.status));
    { const allKey = 'rl:freesignup:all', keep = m.get(allKey);
      m.set(allKey, JSON.stringify(Array(100).fill(Date.now())));
      const r = await su({ email: 'flood@example.gr' });
      ok(r.status === 503 && r.d.error === 'busy' && !coupleBy('flood@example.gr'), 'free: 100 new plans a day at most; the door opens again by itself tomorrow', r.d);
      if (keep) m.set(allKey, keep); else m.delete(allKey); }
    { const r = await su({ email: 'company-free@example.gr', kind: 'company' });
      const Co = coupleBy('company-free@example.gr');
      ok(r.status === 200 && Co && Co.custType === 'company' && raw('plan:' + Co.planId).kind === 'company', 'free: a company signs up alone too, and is a company customer', Co); }

    // -- the claim link opens it; the planner is told the limit --
    const cl = await call('POST', '/claim', { token: F.claimToken, nonce: 'free-phone' });
    ok(cl.status === 200 && cl.d.id === F.planId && cl.d.editKey, 'free: the mailed link opens the plan, as a bought one does', cl.d);
    const H = { 'X-Edit-Key': cl.d.editKey };
    let g = await call('GET', '/plans/' + F.planId, undefined, H);
    ok(g.status === 200 && g.d.free && g.d.free.max === 8 && g.d.role === 'couple', 'free: the plan says it is free and holds 8', g.d.free);
    ok((await call('GET', '/plans/' + F.planId, undefined, { 'X-View-Key': cl.d.readKey })).d.free === undefined, 'free: a view link is not told about the limit (it cannot add tables anyway)');
    ok(raw('couple:' + F.id).seenAt > 0, 'free: an opening is noted (at most once a day), for the idle rule');

    // -- the server holds the line at 8 guest tables --
    let up = g.d.updated;
    let p = await call('PUT', '/plans/' + F.planId, { plan: layout({ tables: [head, ...tablesN(8)] }), baseUpdated: up }, H);
    ok(p.status === 200, 'free: 8 guest tables plus the head table are saved', p.d);
    up = p.d.updated;
    p = await call('PUT', '/plans/' + F.planId, { plan: layout({ tables: [head, ...tablesN(9)] }), baseUpdated: up }, H);
    ok(p.status === 403 && p.d.error === 'free_limit' && p.d.max === 8 && p.d.updated === up, 'free: a 9th guest table is refused, and the plan is unchanged', p.d);
    ok(raw('plan:' + F.planId).plan.tables.length === 9, 'free: … the stored plan still has its 8 + head');
    p = await call('PUT', '/plans/' + F.planId, { plan: layout({ tables: [{ ...head, id: 98 }, head, ...tablesN(8)] }), baseUpdated: up }, H);
    ok(p.status === 403 && p.d.error === 'free_limit', 'free: a second head table counts as a guest table, as in the planner');
    p = await call('PUT', '/plans/' + F.planId, { plan: layout({ tables: [head, ...tablesN(8)], guests: { a: { name: 'Μαρία' } } }), baseUpdated: up }, H);
    ok(p.status === 200, 'free: a save that adds no table always goes through', p.d);
    up = p.d.updated;
    ok((await call('POST', '/plans', { name: 'extra', plan: layout({ tables: tablesN(9) }), parentId: F.planId }, H)).d.error === 'free_limit', 'free: an extra plan of a free plan holds no more than it does');
    ok((await call('POST', '/plans', { name: 'extra', plan: layout({ tables: tablesN(3) }), parentId: F.planId }, H)).status === 200, 'free: … a small extra plan is fine');

    // -- «Πελάτες» and the contact topic --
    const row = (await call('GET', '/admin/customers', undefined, OWN)).d.customers.find(x => x.key === 'c:' + F.id);
    ok(row && row.free === true && !(row.flags || []).includes('claim_unused'), 'free: «Πελάτες» marks it free and never asks Andreas to chase an unopened one', row);
    const card = (await call('GET', '/admin/customers/c:' + F.id, undefined, OWN)).d;
    ok(card.memory && card.memory.years === 2 && card.timeline.some(t => t.code === 'free_signup') && !card.timeline.some(t => t.code === 'bought'), 'free: kept like a non-buyer (2 years), and its timeline says sign-up, not bought', { memory: card.memory, timeline: card.timeline });
    { const r = await call('POST', '/contact', { kind: 'wedding', topic: 'unlock', name: 'Ελένη', email: 'free1@example.gr', lang: 'el' }, { 'X-Real-IP': '198.18.63.1' });
      ok(r.status === 200, 'free: the planner link «more tables» is a contact topic the form accepts', r.d); }

    // -- unlock: Andreas presses the button once they paid --
    ok((await call('PATCH', '/admin/couples/' + F.id, { unlock: true }, { 'X-Owner-Key': 'nope' })).status === 403, 'free: only the owner unlocks');
    before = sent.length;
    const un = await call('PATCH', '/admin/couples/' + F.id, { unlock: true }, OWN);
    ok(un.status === 200 && raw('couple:' + F.id).unlockedAt > 0, 'free: the unlock is recorded', un.d);
    const L = raw('ledger:c:' + F.id);
    ok(L.dues.length === 1 && L.dues[0].src === 'unlock', 'free: … 25 € is expected on «Πληρωμές», like a new customer', L.dues);
    ok(sent.length === before + 1 && sent[before].to === 'free1@example.gr', 'free: … and the customer is told by mail', sent[before] && sent[before].subject);
    { const realNow = Date.now, at = raw('couple:' + F.id).unlockedAt; Date.now = () => at;   // the second press in the very same millisecond (it once added a second due)
      try { await call('PATCH', '/admin/couples/' + F.id, { unlock: true }, OWN); } finally { Date.now = realNow; } }
    ok(raw('ledger:c:' + F.id).dues.length === 1 && sent.length === before + 1, 'free: pressing it twice, even in the same millisecond, adds no second due and no second mail');
    p = await call('PUT', '/plans/' + F.planId, { plan: layout({ tables: [head, ...tablesN(12)] }), baseUpdated: up }, H);
    ok(p.status === 200, 'free: unlocked, the 9th table and beyond are saved', p.d);
    ok((await call('GET', '/plans/' + F.planId, undefined, H)).d.free === undefined, 'free: … and the planner is no longer told a limit');
    ok((await call('GET', '/admin/customers/c:' + F.id, undefined, OWN)).d.memory.years === 5, 'free: unlocked, it is kept as a buyer is (5 years)');

    // -- the sweep: never-opened links, idle plans --
    const G = coupleBy('ip0@example.gr'), Gp = G.planId;
    ago('couple:' + G.id, 31, ['claimAt', 'createdAt']);
    let s = await mod.sweep(env);
    ok(s.freeUnopened >= 1 && !m.has('couple:' + G.id) && !m.has('plan:' + Gp) && !m.has('claim:' + G.claimToken) && !m.has('books:c:' + G.id), 'free: a link never opened in 30 days takes its plan with it, and the books keep nothing', s);
    ok(!m.has('email:ip0@example.gr') || !(raw('email:ip0@example.gr').couples || []).length, 'free: … the address is free to sign up again');

    const I = coupleBy('ip1@example.gr');
    const ic = await call('POST', '/claim', { token: I.claimToken, nonce: 'idle' });
    const IH = { 'X-Edit-Key': ic.d.editKey };
    await call('GET', '/plans/' + I.planId, undefined, IH);
    ago('couple:' + I.id, 179, TIMES);
    before = sent.length;
    await mod.sweep(env);
    ok(!raw('couple:' + I.id).idleWarnedAt && sent.length === before, 'free: 179 days unopened is still fine');
    ago('couple:' + I.id, 2, TIMES);
    s = await mod.sweep(env);
    const w = lastTo('ip1@example.gr');
    ok(s.freeWarned >= 1 && raw('couple:' + I.id).idleWarnedAt > 0 && w && sent.length === before + 1, 'free: after 6 months unopened, one warning mail', { s, text: w && w.text });
    await mod.sweep(env);
    ok(sent.length === before + 1 && m.has('couple:' + I.id), 'free: the warning goes once, and nothing is erased yet');
    await call('GET', '/plans/' + I.planId, undefined, IH);
    ok(!raw('couple:' + I.id).idleWarnedAt, 'free: opening the plan clears the warning');
    ago('couple:' + I.id, 181, TIMES);
    await mod.sweep(env);
    ok(raw('couple:' + I.id).idleWarnedAt > 0, 'free: idle again, warned again');
    ago('couple:' + I.id, 15, ['idleWarnedAt']);
    s = await mod.sweep(env);
    ok(s.freeIdle >= 1 && !m.has('couple:' + I.id) && !m.has('plan:' + I.planId) && !m.has('books:c:' + I.id), 'free: 14 days after the warning, still unopened, it is erased with nothing for the books', s);

    // an unlocked plan is no longer touched by either rule
    ago('couple:' + F.id, 400, TIMES);
    before = sent.length; await mod.sweep(env);
    ok(m.has('couple:' + F.id) && !raw('couple:' + F.id).idleWarnedAt && !sent.slice(before).some(x => x.to === 'free1@example.gr'), 'free: an unlocked plan is a bought one: no idle rule');

    // without mail, no warning, so nothing is erased for idleness
    const J = coupleBy('ip2@example.gr');
    patchRaw('couple:' + J.id, o => { o.claimedAt = Date.now() - 200 * 86400000; o.createdAt -= 200 * 86400000; o.claimAt -= 200 * 86400000; });
    { const keep = env.MAIL; delete env.MAIL; await mod.sweep(env); await mod.sweep(env); env.MAIL = keep; }
    ok(m.has('couple:' + J.id) && !raw('couple:' + J.id).idleWarnedAt, 'free: with mail off nobody is warned, so nobody is erased');

    // -- the pages say it --
    const fs = await import('node:fs');
    const rd = f => fs.readFileSync(path.join(root, f), 'utf8');
    const ep = rd('epikoinonia.html'), tm = rd('terms.html'), pv = rd('privacy.html'), ix = rd('index.html'), pl = rd('planner.src.html'), ad = rd('admin.html');
    ok(/\/signup\/free/.test(ep) && /q=free/.test(ix), 'pages: the home page links the free sign-up, and the form posts it');
    ok(/8Β\. Το δωρεάν σχέδιο online/.test(tm) && /8B\. The free online plan/.test(tm), 'terms: the free plan has its own paragraph, in both languages');
    ok(/Δωρεάν σχέδιο online/.test(pv) && /A free online plan/.test(pv), 'privacy: what is kept of a free plan, and for how long, in both languages');
    ok(/capFree:/.test(pl) && /free_limit/.test(pl) && /q=unlock/.test(pl), 'planner: a free plan stops at the limit, says why and links the unlock');
    ok(/Ξεκλείδωμα \(25 €\)/.test(ad) && /unlock:\s*true/.test(ad), 'admin: the unlock button sends the unlock');
    ok(!/σβήνουμε ποτέ/i.test(tm + pv + ep + ix), 'pages: never «δεν σβήνουμε ποτέ»');

    // -- its own page: dorean-schedio-trapezion.html --
    const fp = rd('dorean-schedio-trapezion.html'), wk = rd('wedding-sync-worker.js'), dock = rd('server/Dockerfile');
    const num = k => Number((wk.match(new RegExp('\\b' + k + ' = (\\d+)')) || [])[1]);
    ok(dock.split('dorean-schedio-trapezion.html').length === 3 && rd('sitemap.xml').includes('https://takeaseat.gr/dorean-schedio-trapezion.html'), 'free page: in both Dockerfile lists and the sitemap');
    ok(!/noindex/.test(fp) && fp.includes('<link rel="canonical" href="https://takeaseat.gr/dorean-schedio-trapezion.html">'), 'free page: indexable, with its own address');
    const fld = JSON.parse(fp.match(/<script type="application\/ld\+json">\s*([\s\S]*?)<\/script>/)[1])['@graph'];
    const faqLd = (fld.find(g => g['@type'] === 'FAQPage') || {}).mainEntity || [];
    const shown = [...fp.matchAll(/<summary>([^<]*)<\/summary>\s*<p>([\s\S]*?)<\/p>/g)].map(e => [e[1], e[2].replace(/<[^>]+>/g, '')]);
    ok(faqLd.length >= 8 && faqLd.length === shown.length && faqLd.every((q, i) => q.name === shown[i][0] && q.acceptedAnswer.text === shown[i][1]),
      'free page: the structured questions are word for word the ones on screen', { ld: faqLd.length, shown: shown.length });
    ok(['wedding', 'baptism', 'party', 'company'].every(k => fp.includes('href="/epikoinonia.html?kind=' + k + '&amp;q=free"')) && fp.includes('q=unlock') && fp.includes('href="/lab.html"'),
      'free page: a sign-up button for each of the four kinds, the unlock and the device-only demo');
    ok(num('STARTER_GUEST_TABLES') === 8 && /FREE_TABLES = STARTER_GUEST_TABLES/.test(wk) && /έως 8 τραπέζια καλεσμένων/.test(fp) && /δεν μετράει στα 8/.test(fp),
      'free page: 8 guest tables, the main table not counted, as the server counts');
    ok(num('FREE_IDLE_DAYS') === 180 && num('FREE_IDLE_WARN_DAYS') === 14 && /μέσα σε 30 ημέρες τον σύνδεσμο/.test(fp) && /για 6 μήνες, σας στέλνουμε email/.test(fp) && /μέσα σε 14 ημέρες από αυτό, διαγράφεται/.test(fp)
      && /μέσα σε 30 ημέρες τον σύνδεσμο/.test(tm) && /για 6 μήνες/.test(tm) && /14 ημέρες/.test(tm),
      'free page: 30 days, 6 months and 14 days, as the terms and the sweep say');
    ok(/Ένα ανά email/.test(fp) && /δεν γίνεται ποτέ μόνο του πληρωμένο/.test(fp) && /δεν γίνεται ποτέ μόνο του πληρωμένο/.test(tm), 'free page: one per email, and never paid by itself, as the terms say');
    ok(!/αναμνηστικό/.test(fp) && !/14 ημερών/.test(fp), 'free page: promises no keepsake mail and no withdrawal wait');
    ok(['index.html', 'plano-trapezion-gamou.html', 'plano-trapezion-vaptisis.html', 'plano-trapezion-giortis.html', 'plano-trapezion-etairikis-ekdilosis.html'].every(f => rd(f).includes('href="/dorean-schedio-trapezion.html"')),
      'free page: the home page and the four event pages link it');

    // -- «Ποιοι είμαστε»: poioi-eimaste.html --
    const ab = rd('poioi-eimaste.html');
    ok(dock.split('poioi-eimaste.html').length === 3 && rd('sitemap.xml').includes('https://takeaseat.gr/poioi-eimaste.html'), 'about page: in both Dockerfile lists and the sitemap');
    ok(!/noindex/.test(ab) && ab.includes('<link rel="canonical" href="https://takeaseat.gr/poioi-eimaste.html">'), 'about page: indexable, with its own address');
    const ald = JSON.parse(ab.match(/<script type="application\/ld\+json">\s*([\s\S]*?)<\/script>/)[1])['@graph'];
    const aFaq = (ald.find(g => g['@type'] === 'FAQPage') || {}).mainEntity || [];
    const aShown = [...ab.matchAll(/<summary>([^<]*)<\/summary>\s*<p>([\s\S]*?)<\/p>/g)].map(e => [e[1], e[2].replace(/<[^>]+>/g, '')]);
    ok(aFaq.length >= 8 && aFaq.length === aShown.length && aFaq.every((q, i) => q.name === aShown[i][0] && q.acceptedAnswer.text === aShown[i][1]),
      'about page: the structured questions are word for word the ones on screen', { ld: aFaq.length, shown: aShown.length });
    const org = ald.find(g => g['@type'] === 'Organization') || {};
    ok(org.name === 'TakeaSeat' && org.foundingDate === '2026' && (org.address || {}).addressLocality === 'Θήβα' && !org.founder && !org.legalName,
      'about page: the company, Θήβα, 2026, and no person named (Andreas asked) and no legal name until the company exists');
    ok(/Γερμανία/.test(ab) && /Γερμανία/.test(rd('privacy.html')) && /Έναν χρόνο μετά την εκδήλωση/.test(ab) && /από 1 έως 5 χρόνια/.test(ab) && /από 1 έως 5 χρόνια/.test(rd('terms.html'))
      && /σβήνονται την επόμενη μέρα της εκδήλωσης/.test(ab) && !/σβήνουμε ποτέ/i.test(ab), 'about page: data in Germany, a year, 1 to 5 years, notes the day after, as privacy and terms say');
    ok(['index.html', 'dorean-schedio-trapezion.html', 'grafeio-ekdiloseon.html', 'plano-trapezion-gamou.html', 'plano-trapezion-vaptisis.html', 'plano-trapezion-giortis.html', 'plano-trapezion-etairikis-ekdilosis.html'].every(f => rd(f).includes('href="/poioi-eimaste.html"')),
      'about page: the home page, the free page, the γραφείο page and the four event pages link it');

    // -- the English page for weddings in Greece (2026-11-28), its English demo and the English ready replies --
    const en = rd('seating-plan-wedding-greece.html'), sm = rd('sitemap.xml'), bp = rd('tools/build-planner.mjs'), gam = rd('plano-trapezion-gamou.html');
    ok(dock.split('seating-plan-wedding-greece.html').length === 3 && sm.includes('https://takeaseat.gr/seating-plan-wedding-greece.html'), 'English page: in both Dockerfile lists and the sitemap');
    ok(/COPY [^\n]* lab\.html lab-en\.html [^\n]*\/app\/public\//.test(dock) && /cp [^\n]*\/app\/public\/lab-en\.html \/chk\//.test(dock) && sm.includes('https://takeaseat.gr/lab-en.html'),
      'English demo: shipped, checked against the source like lab.html, and in the sitemap');
    ok(/\{ file: 'lab-en\.html', +lang: 'en', mode: 'lab'/.test(bp) && bp.includes("canonical: 'https://takeaseat.gr/lab-en.html'"), 'English demo: built from planner.src.html, in English, as a lab, with its own address');
    ok(pl.includes('"weddingSeatingPlanner.lab"+(LANG==="el"?"":"."+LANG)'), 'English demo: keeps its own demo plan, so a Greek demo on the same device never opens in it');
    ok(/LANG==="en"\?"\/seating-plan-wedding-greece\.html#plans":"\/#pricing"/.test(pl), 'English demo: its «more tables» note points to the English page, not the Greek prices');
    ok(!/noindex/.test(en) && en.includes('<html lang="en">') && en.includes('<link rel="canonical" href="https://takeaseat.gr/seating-plan-wedding-greece.html">'), 'English page: indexable, in English, with its own address');
    const hl = (h, l, u) => h.includes('<link rel="alternate" hreflang="' + l + '" href="https://takeaseat.gr/' + u + '">');
    ok(hl(en, 'en', 'seating-plan-wedding-greece.html') && hl(en, 'el', 'plano-trapezion-gamou.html') && hl(gam, 'en', 'seating-plan-wedding-greece.html') && hl(gam, 'el', 'plano-trapezion-gamou.html')
      && hl(en, 'x-default', 'plano-trapezion-gamou.html') && hl(gam, 'x-default', 'plano-trapezion-gamou.html'), 'hreflang: the English page and the Greek wedding page name each other, both ways');
    ok(bp.includes("['el', 'https://takeaseat.gr/lab.html'], ['en', 'https://takeaseat.gr/lab-en.html']") && (bp.match(/alternates: LAB_ALTERNATES/g) || []).length === 2, 'hreflang: lab.html and lab-en.html name each other');
    const eld = JSON.parse(en.match(/<script type="application\/ld\+json">\s*([\s\S]*?)<\/script>/)[1])['@graph'];
    const eFaq = (eld.find(g => g['@type'] === 'FAQPage') || {}).mainEntity || [];
    const eShown = [...en.matchAll(/<summary>([^<]*)<\/summary>\s*<p>([\s\S]*?)<\/p>/g)].map(e => [e[1], e[2].replace(/<[^>]+>/g, '')]);
    ok(eFaq.length >= 8 && eFaq.length === eShown.length && eFaq.every((q, i) => q.name === eShown[i][0] && q.acceptedAnswer.text === eShown[i][1]),
      'English page: the structured questions are word for word the ones on screen', { ld: eFaq.length, shown: eShown.length });
    ok(en.includes('href="/epikoinonia.html?kind=wedding&amp;q=free&amp;lang=en"') && en.includes('href="/epikoinonia.html?kind=wedding&amp;q=unlock&amp;lang=en"')
      && en.includes('href="/epikoinonia.html?kind=organiser&amp;lang=en"') && en.includes('href="/lab-en.html"') && [...en.matchAll(/href="\/epikoinonia\.html[^"]*"/g)].every(e => /lang=en/.test(e[0])),
      'English page: couples start the free plan, planners talk to us, and every form link stays English');
    ok(/Up to 8 guest tables/.test(en) && /does not count/.test(en) && /within 30 days/.test(en) && /for 6 months, we send you an email/.test(en) && /within 14 days of that, it is deleted/.test(en),
      'English page: 8 guest tables, the main table not counted, 30 days, 6 months and 14 days, as the free page and the terms say');
    ok(/no card payment at the moment/i.test(en) && /bank transfer/.test(en) && !/keepsake/i.test(en), 'English page: no card payment promised, the unlock is a bank transfer, and no keepsake mail');
    ok(/console is in Greek today/.test(en) && /ΑΦΜ/.test(en) && /Up to 20 venues/.test(en) && num('MAX_ROOMS') === 20, 'English page: tells planners the console is Greek today, the free year per ΑΦΜ, and 20 venues as the server allows');
    ok(rd('index.html').includes('href="/seating-plan-wedding-greece.html"') && gam.includes('href="/seating-plan-wedding-greece.html"'), 'English page: the home page and the Greek wedding page link it');
    ok(ep.includes('const HOME = lang === "en" ? "/seating-plan-wedding-greece.html" : "/";') && ep.split('<a href="${HOME}">').length === 3, 'contact form: an English visitor is sent back to the English page');
    ok(['price', 'pay', 'remind', 'vprice', 'vremind', 'oprice', 'oremind'].every(id => { const a = ad.indexOf('{ id:"' + id + '"'); return a > 0 && /^[^]*?\n    en:\{ subject:"[^"]+", text:/.test(ad.slice(a, a + 4000)); })
      && (ad.match(/\n    en:\{ subject:/g) || []).length === 7, 'admin: every ready reply has an English twin');
    ok(/REPLY_EN\.lab\(k\)/.test(ad) && ad.includes('"https://takeaseat.gr/lab-en.html?ev="+k') && ad.includes('BIC: ${REPLY_PAY.bic}') && /I ask for the plan to open at once/.test(ad),
      'admin: the English replies link the English demo, ask a bank abroad for the BIC, and carry the written request to start at once');
    ok(ad.includes('const replyLang=(btn, x)=>btn.dataset.lang==="en" || (!btn.dataset.lang && (x.lead||{}).lang==="en") ? "en" : "el";') && ad.includes('data-lang="${other}"'),
      'admin: a reply opens in the language the contact wrote in, and one button switches');
  } finally {
    env.MAIL = mail0;
    m.clear(); for (const [k, v] of saved) m.set(k, v);
  }
}

// ---------- «Είσοδος»: the door staff's link and the arrivals of a COMPANY event ----------
// Its own link (never the edit link), company events only, the event day until 12:00 the next day. The arrivals live
// in arr:<planId>, never in the plan: a plan save must not lose a tap at the door, nor two phones each other's taps.
// Everything goes at the end of the window, and with the plan.
{
  const day = athensDay, fs = await import('node:fs'), rd = f => fs.readFileSync(path.join(root, f), 'utf8');
  const door = (token, q) => call('POST', '/door', q === undefined ? { token } : { token, q });
  const markG = (token, guest, on) => call('POST', '/door/mark', { token, guest, on });
  const setDoor = (id, body, h) => call('PUT', '/plans/' + id + '/door', body, h);
  const guests = { gd_maria: { name: 'Μαρία Παππά', note: 'Αλλεργία', group: 'grp1' }, gd_nikos: { name: 'Νίκος Παππάς' },
    gd_eleni: { name: 'Ελένη Δήμου' }, gd_no: { name: 'Γιώργος Αρνητής', status: 'cut' } };
  for (let i = 0; i < 12; i++) guests['gd_k' + i] = { name: 'Κωστόπουλος ' + i };
  const plan = layout({ guests }); plan.tables[0].seats[0] = 'gd_maria'; plan.tables[1].seats[0] = 'gd_nikos';
  const P = (await call('POST', '/plans', { name: 'Ετήσιο δείπνο ΑΒΓ', plan }, OWN)).d;
  const HW = { 'X-Edit-Key': P.editKey }, HR = { 'X-View-Key': P.readKey };
  const setPlan = (d, kind = 'company') => patchRaw('plan:' + P.id, o => { o.weddingDate = d; o.kind = kind; o.retention = { lockAfter: false, keep: true }; o.lockedAt = null; });

  // a wedding is never offered one
  setPlan(day(0), 'wedding');
  ok(!('door' in (await call('GET', '/plans/' + P.id, undefined, HW)).d), 'door: a wedding plan is not even told the door list exists');
  r = await setDoor(P.id, { on: true }, HW);
  ok(r.status === 409 && r.d.error === 'not_company' && !raw('plan:' + P.id).door, 'door: switching it on for a wedding → 409 not_company, nothing stored', r.d);

  setPlan(day(3));
  r = await call('GET', '/plans/' + P.id, undefined, HW);
  ok(r.d.door && r.d.door.on === false && r.d.door.key === null, 'door: a company event shows a writer the switch, off, with no key', r.d.door);
  ok(!('door' in (await call('GET', '/plans/' + P.id, undefined, HR)).d), 'door: a view link is not told it exists');
  ok((await setDoor(P.id, { on: true })).status === 401, 'door: no credential → 401');
  r = await setDoor(P.id, { on: true }, HR);
  ok(r.status === 403 && r.d.error === 'read_only', 'door: a view link cannot switch it on', r.d);
  ok((await setDoor(P.id, { on: 'yes' }, HW)).status === 400, 'door: {on} must be a boolean');
  patchRaw('plan:' + P.id, o => { o.weddingDate = null; });
  ok((await setDoor(P.id, { on: true }, HW)).d.error === 'no_date', 'door: no date, no door list');
  setPlan(day(3));

  r = await setDoor(P.id, { on: true }, HW);
  const K1 = r.d.door.key;
  ok(r.status === 200 && r.d.door.on && /^[A-Za-z0-9]{26}$/.test(K1) && raw('door:' + K1).id === P.id, 'door: switched on, a key of its own, an index row to the plan', r.d);
  ok(K1 !== P.editKey && !JSON.stringify(raw('plan:' + P.id).plan).includes(K1), 'door: the key is not the edit key and never in the plan JSON a view link reads');
  ok(raw('plan:' + P.id).audit.at(-1).what === 'door_on', 'door: the access log says it was switched on');
  ok(rd('planner.src.html').includes('door_on:"atDoorOn"'), 'door: … and the planner words that log line');

  // the window: the event day only
  r = await door(K1, 'μαρια');
  ok(r.status === 403 && r.d.error === 'closed' && r.d.opensAt > Date.now() && !JSON.stringify(r.d).includes('Μαρία'), 'door: three days before → closed, with when it opens and no names', r.d);
  setPlan(day(0));
  r = await door(K1);
  ok(r.status === 200 && r.d.ok && r.d.event === 'Ετήσιο δείπνο ΑΒΓ' && r.d.arrived === 0 && r.d.total === 15 && !('matches' in r.d), 'door: on the day, no query → the counter only (15 expected: the one who said no is not)', r.d);
  r = await door(K1, 'μαρια');
  ok(r.d.matches.length === 1 && r.d.matches[0].id === 'gd_maria' && r.d.matches[0].table === '1' && r.d.matches[0].at === null, 'door: a search gives the id, the name and the table', r.d.matches);
  ok(!JSON.stringify(r.d).includes('Αλλεργία') && !JSON.stringify(r.d).includes('grp1') && JSON.stringify(Object.keys(r.d.matches[0])) === '["id","name","table","at"]', 'door: never a note or a group', r.d.matches[0]);
  ok((await door(K1, 'αρνητ')).d.matches[0].cut === true, 'door: one who said no is found, and marked as such');
  r = await door(K1, 'κωστοπ');
  ok(r.d.tooMany === true && r.d.count === 12 && !('matches' in r.d), 'door: more than 8 → «type more», no names', r.d);
  ok((await door(K1, 'κ')).d.matches === undefined, 'door: one letter is not a search');
  ok((await door('z'.repeat(26), 'μαρια')).status === 404 && (await door('x', 'μαρια')).status === 404, 'door: an unknown or malformed key → 404');
  ok((await door(P.editKey, 'μαρια')).status === 404, 'door: the edit key is not a door key');
  ok((await call('POST', '/door?token=' + K1, { q: 'μαρια' })).status === 400 && (await call('GET', '/door')).status === 405, 'door: the key never in a URL; only POST');

  // marking: two phones at once, a plan save in between, a second tap, an undo
  const [a1, a2] = await Promise.all([markG(K1, 'gd_maria', true), markG(K1, 'gd_nikos', true)]);
  ok(a1.d.ok && a2.d.ok && Object.keys(raw('arr:' + P.id).g).length === 2, 'door: two phones marking at the same moment — both kept', raw('arr:' + P.id));
  const t0 = raw('arr:' + P.id).g.gd_maria;
  r = await call('PUT', '/plans/' + P.id, { plan: { ...raw('plan:' + P.id).plan, _uid: 60 } }, HW);
  ok(r.status === 200 && !('arrivals' in raw('plan:' + P.id).plan) && Object.keys(raw('arr:' + P.id).g).length === 2, 'door: a plan save from the laptop leaves the arrivals alone', r.status);
  r = await markG(K1, 'gd_maria', true);
  ok(r.d.at === t0 && r.d.arrived === 2 && r.d.total === 15, 'door: a second tap keeps the first time', r.d);
  ok((await door(K1, 'μαρια')).d.matches[0].at === t0, 'door: the search shows who has arrived, and when');
  r = await markG(K1, 'gd_nikos', false);
  ok(r.d.at === null && r.d.arrived === 1 && !raw('arr:' + P.id).g.gd_nikos, 'door: undo takes the mark off', r.d);
  ok((await markG(K1, 'gd_ghost', true)).d.error === 'no_guest' && (await markG(K1, 'gd_maria', 'yes')).status === 400, 'door: a guest not in the plan → 404; {on} must be a boolean');
  r = await markG(K1, 'gd_no', true);
  ok(r.d.arrived === 2 && r.d.total === 15, 'door: one who said no but came counts as arrived', r.d);

  // the planner's view
  r = await call('GET', '/plans/' + P.id + '/arrivals', undefined, HW);
  ok(r.status === 200 && r.d.arrivals.gd_maria === t0 && r.d.arrived === 2 && r.d.window.open === true, 'door: the plan\'s writer reads the arrivals', r.d);
  ok((await call('GET', '/plans/' + P.id + '/arrivals', undefined, HR)).status === 403 && (await call('GET', '/plans/' + P.id + '/arrivals')).status === 401, 'door: a view link and no key read nothing');

  // a new key, off, another kind
  r = await setDoor(P.id, { on: true, rotate: true }, HW);
  const K2 = r.d.door.key;
  ok(K2 !== K1 && (await door(K1)).status === 404 && !m.has('door:' + K1) && (await door(K2)).d.arrived === 2, 'door: a new key stops the old link at once; the arrivals stay');
  await setDoor(P.id, { on: false }, HW);
  ok((await door(K2)).status === 404 && raw('arr:' + P.id).g.gd_maria === t0, 'door: switched off → the link answers nothing; the arrivals stay');
  await setDoor(P.id, { on: true }, HW);
  ok((await door(K2)).status === 200, 'door: switched on again → the same key works again');
  patchRaw('plan:' + P.id, o => { o.kind = 'party'; });
  ok((await door(K2)).status === 404, 'door: a plan that stops being a company event stops answering');
  patchRaw('plan:' + P.id, o => { o.kind = 'company'; });

  // the end of the window: everything goes
  await mod.sweep(env);
  ok(m.has('arr:' + P.id) && raw('plan:' + P.id).door, 'door: on the day the sweep keeps it all');
  setPlan(day(-2));
  ok((await door(K2)).d.error === 'closed', 'door: two days after → closed');
  await mod.sweep(env);
  ok(!m.has('arr:' + P.id) && !m.has('door:' + K2) && !raw('plan:' + P.id).door, 'door: after 12:00 the next day the sweep erases the arrivals and the key');

  // and with the plan
  setPlan(day(0));
  const K3 = (await setDoor(P.id, { on: true }, HW)).d.door.key;
  await markG(K3, 'gd_eleni', true);
  ok(m.has('arr:' + P.id), 'door: a fresh mark');
  ok((await call('DELETE', '/plans/' + P.id, undefined, HW)).status === 200 && !m.has('arr:' + P.id) && !m.has('door:' + K3), 'door: deleting the plan takes the arrivals and the key with it');

  // the page and its wiring
  const pg = rd('eisodos.html'), dock = rd('server/Dockerfile'), srv = rd('server/server.mjs');
  ok(dock.split('eisodos.html').length === 3, 'door page: in both Dockerfile lists');
  ok(/Disallow: \/eisodos\.html/.test(rd('robots.txt')) && srv.includes("'/eisodos.html'") && !rd('sitemap.xml').includes('eisodos') && /noindex,nofollow/.test(pg), 'door page: never indexed (robots, header, meta) and not in the sitemap');
  ok(srv.includes("'/door'") && /isDoor/.test(srv), 'door page: the server routes /door and gives it its own budget');
  ok(/history\.replaceState/.test(pg) && /sessionStorage/.test(pg) && /fetch\(path/.test(pg) && !/[?&]token=/.test(pg), 'door page: the key leaves the address bar and travels in the body');
  ok(['ήρθαν', 'arrived', 'angekommen'].every(w => pg.includes(w)), 'door page: Greek, English and German');
  const ps = rd('planner.src.html');
  ok(['mDoor:"Είσοδος (αφίξεις)"', 'mDoor:"Entrance (arrivals)"', 'mDoor:"Eingang (Ankünfte)"'].every(s => ps.includes(s)) && /EVK==="company"/.test(ps.match(/function doorMenuOk[^\n]*/)[0]), 'door: the planner offers it on company events only, in three languages');
  ok(/σβήνονται/.test((rd('privacy.html').match(/[^\n]*Αφίξεις στην είσοδο[^\n]*/) || [''])[0]) && /Arrivals at the entrance/.test(rd('privacy.html'))
    && /οι αφίξεις στην «Είσοδο \(αφίξεις\)»/.test(rd('dpa.html')) && /arrivals marked through “Entrance \(arrivals\)” are erased/.test(rd('dpa.html')),
    'door: privacy and dpa (both languages) say what the arrivals are and when they go');
}

// ---- admin.html installs on a phone: what Chrome asks for, and every file in the image ----
{
  const fs = await import('node:fs'), rd = f => fs.readFileSync(path.join(root, f), 'utf8');
  const mf = JSON.parse(rd('admin.webmanifest')), dock = rd('server/Dockerfile');
  ok(rd('admin.html').includes('<link rel="manifest" href="admin.webmanifest">') && rd('server/server.mjs').includes("'.webmanifest': 'application/manifest+json"), 'admin app: the page links the manifest and the server serves its type');
  ok(mf.name && mf.short_name && mf.display === 'standalone' && mf.start_url === '/admin.html' && mf.start_url.startsWith(mf.scope), 'admin app: name, standalone, opens on admin.html');
  ok([192, 512].every(s => ['any', 'maskable'].every(p => mf.icons.some(i => i.sizes === s + 'x' + s && i.purpose === p))), 'admin app: 192 and 512 icons, plain and maskable');
  ok(mf.icons.every(i => { const b = fs.readFileSync(path.join(root, i.src)); return b.readUInt32BE(16) + 'x' + b.readUInt32BE(20) === i.sizes; }), 'admin app: each icon file has the size the manifest says');
  ok(['admin.webmanifest', ...new Set(mf.icons.map(i => i.src))].every(f => dock.split(f).length === 3), 'admin app: the manifest and icons are in both Dockerfile lists');
}

// ---- guests still without a seat: one mail 10 and one 3 days before, to our own customers only (improvement B) ----
{
  const fs = await import('node:fs'), realNow = Date.now, DAYMS = 86400000, keepMail = env.MAIL, sent = [];
  env.MAIL = { enabled: true, from: 'x', send: m => { sent.push(m); return true; } };
  const hourOf = t => +new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Athens', hour: '2-digit', hourCycle: 'h23' }).format(new Date(t)), hourNow = () => hourOf(realNow());
  const at = async (hour, days = 0) => { let t = realNow() + (hour - hourNow()) * 3600000 + days * DAYMS; t += (hour - hourOf(t)) * 3600000; Date.now = () => t; try { return await mod.sweep(env); } finally { Date.now = realNow; } };
  const to = a => sent.filter(x => x.to === a && /χωρίς θέση|without a seat|ohne Platz/.test(x.subject));
  const people = (n, cut = 0) => Object.fromEntries(Array.from({ length: n }, (_, i) => ['s' + i, { name: 'Καλεσμένος' + i, ...(i < cut ? { status: 'cut' } : {}) }]));
  // a customer with `n` guests, the last `seated` of them seated, the event in `days` days, made and last saved long ago
  const make = async (email, days, n, { seated = 0, cut = 0, kind = 'wedding', lang = 'el', over = {} } = {}) => {
    const c = (await call('POST', '/admin/couples', { name: 'Θέσεις', email, lang, kind, weddingDate: athensDay(days), startNow: true }, OWN)).d.couple;
    const pid = raw('couple:' + c.id).planId;
    patchRaw('plan:' + pid, o => { o.weddingDate = athensDay(days); o.createdAt = o.updated = realNow() - 20 * DAYMS; o.plan = layout({ guests: people(n, cut) });
      for (let i = 0; i < seated; i++) o.plan.tables[0].seats[i] = 's' + (n - 1 - i); Object.assign(o, over); });
    return { id: c.id, pid };
  };
  try {
    const A = await make('seat-a@example.gr', 10, 9, { seated: 2, cut: 1 });
    await at(9);
    ok(to('seat-a@example.gr').length === 0, 'seats: nothing before 10:00');
    await at(21);
    ok(to('seat-a@example.gr').length === 0, 'seats: nothing from 21:00 on');
    let s = await at(10);
    let x = to('seat-a@example.gr');
    ok(s.seatMails >= 1 && x.length === 1 && x[0].subject === 'Σε 10 ημέρες ο γάμος σας: 6 καλεσμένοι χωρίς θέση — TakeaSeat', 'seats: 10 days before, how many have no seat; «ακυρώθηκε» does not count', x.map(v => v.subject));
    ok(/6 καλεσμένοι δεν έχουν ακόμη θέση/.test(x[0].text) && x[0].replyTo === 'info@takeaseat.gr' && /#recover/.test(x[0].text) && !/\{\w+\}|undefined/.test(x[0].subject + x[0].text), 'seats: the mail is filled in and a reply goes to info@', x[0].text);
    ok(!/Καλεσμένος\d/.test(x[0].text) && !x[0].text.includes(raw('couple:' + A.id).claimToken || 'no-token') && !x[0].text.includes(A.pid), 'seats: it names no guest and carries no key');
    await at(11); await at(10, 1);
    ok(to('seat-a@example.gr').length === 1, 'seats: it goes once, not every hour nor the day after');
    await at(10, 4);
    ok(to('seat-a@example.gr').length === 1, 'seats: nothing between the two');
    await at(10, 7); await at(12, 7); await at(10, 8);
    x = to('seat-a@example.gr');
    ok(x.length === 2 && /^Σε 3 ημέρες/.test(x[1].subject), 'seats: and once more 3 days before, if it is still true', x.map(v => v.subject));
    await at(10, 9);
    ok(to('seat-a@example.gr').length === 2, 'seats: nothing the day before');

    const T = await make('seat-catch@example.gr', 9, 1);
    await at(12);
    x = to('seat-catch@example.gr');
    ok(x.length === 1 && x[0].subject === 'Σε 9 ημέρες ο γάμος σας: 1 καλεσμένος χωρίς θέση — TakeaSeat' && /1 καλεσμένος δεν έχει ακόμη θέση/.test(x[0].text), 'seats: a missed day is caught up with the true number of days, and one guest reads as one', x.map(v => v.subject));
    // the event moves: reminded again for the new date
    patchRaw('plan:' + T.pid, o => { o.weddingDate = athensDay(10); });
    await at(12);
    ok(to('seat-catch@example.gr').length === 2, 'seats: an event that moved is reminded again');

    // who gets none
    await make('seat-full@example.gr', 10, 4, { seated: 4 });
    await make('seat-cut@example.gr', 10, 4, { seated: 2, cut: 2 });
    await make('seat-empty@example.gr', 10, 0);
    await make('seat-eight@example.gr', 8, 4);
    await make('seat-new@example.gr', 10, 4, { over: { createdAt: realNow() } });
    await make('seat-wait@example.gr', 10, 4, { over: { opensAt: realNow() + 5 * DAYMS } });
    await at(10);
    for (const [who, why] of [['full', 'everyone is seated'], ['cut', 'only the cancelled have no seat'], ['empty', 'the list is empty'], ['eight', 'the day is neither'], ['new', 'the plan was made today'], ['wait', 'the plan has not opened yet']])
      ok(to('seat-' + who + '@example.gr').length === 0, 'seats: no mail when ' + why);
    const B = await make('seat-busy@example.gr', 10, 4);
    const t13 = realNow() + (13 - hourNow()) * 3600000;
    patchRaw('plan:' + B.pid, o => { o.updated = t13 - 1800000; });
    await at(13);
    ok(to('seat-busy@example.gr').length === 0, 'seats: not while they are working on it');
    await at(14);
    ok(to('seat-busy@example.gr').length === 1, 'seats: … but an hour after the last save');

    // a venue's client never hears from us, whatever the plan looks like
    const V = (await call('POST', '/admin/venues', { name: 'Κτήμα θέσεων', license: { type: 'seasonal' } }, OWN)).d;
    patchRaw('venue:' + V.id, o => { o.email = 'seat-venue@example.gr'; });
    const VW = (await call('POST', '/venues/' + V.id + '/weddings', { label: 'Γάμος κτήματος', date: athensDay(10) }, { 'X-Venue-Key': V.key })).d;
    ok(VW.planId, 'seats: a venue event to compare with', VW);
    patchRaw('plan:' + VW.planId, o => { o.createdAt = o.updated = realNow() - 20 * DAYMS; o.plan = layout({ guests: people(5) }); });
    let before = sent.length; s = await at(10);
    ok(s.seatMails === 0 && sent.slice(before).every(v => !/χωρίς θέση/.test(v.subject)) && !raw('plan:' + VW.planId).seatMails, "seats: a venue's event sends nothing to anyone", s);

    // «όχι» is about related events only; mail off or refused leaves no mark, so it is tried again
    const N = await make('seat-nomail@example.gr', 10, 4);
    patchRaw('couple:' + N.id, o => { o.noMail = true; });
    const good = env.MAIL;
    delete env.MAIL; await at(10);
    ok(!raw('plan:' + N.pid).seatMails, 'seats: with mail off nothing is marked as sent');
    env.MAIL = { enabled: true, from: 'x', send: () => false }; s = await at(10);
    ok(s.seatMails === 0 && !(raw('plan:' + N.pid).seatMails || {})[10], 'seats: a refused mail is not marked either');
    env.MAIL = good; await at(11);
    ok(to('seat-nomail@example.gr').length === 1, 'seats: … and goes at the next pass, also to someone who said no to related events');

    // each kind and language speaks its own words
    const SAY = { el: { wedding: /ο γάμος σας/, baptism: /η βάπτιση/, party: /η γιορτή σας/, company: /η εκδήλωσή σας/ }, en: { wedding: /Your wedding/, baptism: /The christening/, party: /Your celebration/, company: /Your event/ },
      de: { wedding: /Ihre Hochzeit/, baptism: /die Taufe/, party: /Ihre Feier/, company: /Ihre Veranstaltung/ } };
    for (const lang of Object.keys(SAY)) for (const kind of Object.keys(SAY[lang])) await make('seat-' + lang + '-' + kind + '@example.gr', 3, 5, { lang, kind });
    await at(10);
    for (const lang of Object.keys(SAY)) for (const kind of Object.keys(SAY[lang])) {
      x = to('seat-' + lang + '-' + kind + '@example.gr'); const all = x.length ? x[0].subject + ' ' + x[0].text : '';
      ok(x.length === 1 && SAY[lang][kind].test(x[0].subject) && SAY[lang][kind].test(x[0].text) && Object.keys(SAY[lang]).every(k => k === kind || !SAY[lang][k].test(all)) && !/\{\w+\}|undefined/.test(all),
        'seats: the ' + lang + ' ' + kind + ' mail names its own event and no other', all);
    }
    // the label the mail tells them to press is the planner's own
    const ps = fs.readFileSync(path.join(root, 'planner.src.html'), 'utf8'), ws = fs.readFileSync(path.join(root, 'wedding-sync-worker.js'), 'utf8');
    ok([['ακυρώθηκε', '«'], ['cancelled', '“'], ['abgesagt', '„']].every(([w, q]) => ps.includes('stCut:"' + w + '"') && ws.split(q + w).length >= 5), 'seats: the status named in the mail is the one on the planner, in all languages');
    const pv = fs.readFileSync(path.join(root, 'privacy.html'), 'utf8');
    ok(/υπενθύμιση 10 και 3 ημέρες πριν/.test(pv) && /reminder 10 and 3 days before/.test(pv), 'seats: privacy.html says so, in Greek and English');
  } finally { Date.now = realNow; if (keepMail) env.MAIL = keepMail; else delete env.MAIL; }
}

// ---------- 31. what a plan may carry, how many plans one link may keep online, what a mail can be made to say, which
// links a reset retires, which rows hold an address, and how much a request may hold in memory ----------
{
  const saved = new Map(m), mail0 = env.MAIL, sent = [];
  env.MAIL = { enabled: true, from: 'TakeaSeat <hello@takeaseat.gr>', send: msg => { sent.push(msg); return true; } };
  const fs = await import('node:fs'), rd = f => fs.readFileSync(path.join(root, f), 'utf8');
  // Each part stands alone: when one cannot run to its end, that is a failed check with its name, and the next still runs.
  const part = async (name, fn) => { try { await fn(); } catch (e) { ok(false, name + ': its checks ran to the end', String((e && e.stack) || e).slice(0, 400)); } };
  const lastTo = to => sent.filter(x => x.to === to).pop() || null;
  const claimOf = x => (String((x && x.text) || '').match(/#claim=([A-Za-z0-9]+)/) || [])[1] || '';
  let ipN = 0; const ip = () => ({ 'X-Real-IP': '198.18.70.' + (++ipN) });
  const nPlans = () => [...m.keys()].filter(k => k.startsWith('plan:')).length;
  const afmOf = s8 => s8 + ([...s8].reduce((t, d, i) => t + (+d) * 2 ** (8 - i), 0) % 11 % 10);   // a tax number that passes the check, from its first eight digits
  // a customer who bought and opened the link: the licence, the plan and its keys
  const customer = async name => { const lic = (await call('POST', '/admin/couples', { name }, OWN)).d;
    const c = (await call('POST', '/claim', { token: lic.claimToken, nonce: 'n-' + name })).d; return { cid: lic.couple.id, id: c.id, editKey: c.editKey, readKey: c.readKey, H: { 'X-Edit-Key': c.editKey } }; };
  const add = (parent, H, name) => call('POST', '/plans', { name: name || 'extra', plan: layout(), parentId: parent }, H);
  // a plan nobody's planner would write: a table id that is markup, and values that cannot be read as text
  const BAD_ID = '"><img src=x onerror=alert(1)>';
  const dirty = () => { const p = layout(); p.tables[0].id = BAD_ID; p.tables[1].label = { toString: 1 }; p.guests = { g1: { name: 'Άννα', note: { toString: null } } };
    p.features[0].toString = [1]; p.toString = 'x'; return p; };
  const isClean = p => !!p && !JSON.stringify(p).includes('"toString"') && p.tables.every(t => typeof t.id === 'number' && isFinite(t.id)) && new Set(p.tables.map(t => t.id)).size === p.tables.length;
  let serverIds = null;
  try {
    for (const k of [...m.keys()]) if (/^(rl|rlmail|rlmailday):/.test(k)) m.delete(k);   // the sections above used up their own counts

    await part('plan values on the server', async () => {
      const A = await customer('Καθαρό σχέδιο');
      let r = await call('PUT', '/plans/' + A.id, { plan: dirty() }, A.H);
      let st = raw('plan:' + A.id).plan;
      ok(r.status === 200 && isClean(st), 'plan: a save keeps no table id that is not a number, and nothing called toString', st);
      ok(st.tables[0].id === 2002 && st.tables[1].id === 2 && st._uid === 2002, 'plan: such an id gets a fresh number above every number in use, and the counter follows it', [st.tables.map(t => t.id), st._uid]);
      ok(st.tables.length === 2 && st.tables[0].label === '1' && st.tables[0].capacity === 8 && st.guests.g1.name === 'Άννα' && st.features[0].label === 'Πίστα' && st.groups.length === 1, 'plan: … and nothing else in it is touched', st);
      serverIds = { ids: st.tables.map(t => t.id), uid: st._uid };
      const g = (await call('GET', '/plans/' + A.id, undefined, A.H)).d;
      r = await call('PUT', '/plans/' + A.id, { plan: g.plan, baseUpdated: g.updated }, A.H);
      st = raw('plan:' + A.id).plan;
      ok(r.status === 200 && JSON.stringify(st.tables.map(t => t.id)) === '[2002,2]' && st._uid === 2002, 'plan: a plan with proper ids keeps them', st.tables.map(t => t.id));
      const p2 = layout(); p2.tables[0].id = 2003; p2.tables[1].id = null; p2.tables.push({ ...p2.tables[1], id: { a: 1 } }, { ...p2.tables[1], id: '7' });
      r = await call('PUT', '/plans/' + A.id, { plan: p2 }, A.H);
      st = raw('plan:' + A.id).plan;
      ok(r.status === 200 && JSON.stringify(st.tables.map(t => t.id)) === '[2003,2004,2005,2006]' && st._uid === 2006, 'plan: a fresh number never repeats one in use; a number written as text is not a number', st.tables.map(t => t.id));
      r = await add(A.id, A.H); const x1 = await call('POST', '/plans', { name: 'δεύτερο', plan: dirty(), parentId: A.id }, A.H);
      ok(r.status === 200 && x1.status === 200 && isClean(raw('plan:' + x1.d.id).plan), 'plan: a new plan put online is cleaned the same way', x1.d);
      const x2 = await call('POST', '/plans', { name: 'admin', plan: dirty() }, OWN);
      ok(x2.status === 200 && isClean(raw('plan:' + x2.d.id).plan), 'plan: … and so is one made with the admin key');
      // an old version, kept from before plans were cleaned on the way in
      await call('PUT', '/plans/' + A.id, { plan: layout() }, A.H);
      patchRaw('hist:' + A.id, h => { h[h.length - 1].plan = dirty(); });
      r = await call('POST', '/plans/' + A.id + '/restore', { updated: raw('hist:' + A.id).slice(-1)[0].updated }, A.H);
      ok(r.status === 200 && isClean(r.d.plan) && isClean(raw('plan:' + A.id).plan), 'plan: bringing back an old version cleans it first', r.d);
      // plans stored before this rule: the boot migration cleans each once and changes nothing else
      m.set('meta:schema', JSON.stringify({ v: 2, at: 1 })); await migrate(env);   // whatever the sections above left in the store
      const was = raw('plan:' + A.id).updated; patchRaw('plan:' + A.id, o => { o.plan = dirty(); });
      const tidy = (await call('POST', '/plans', { name: 'ήδη καθαρό', plan: layout() }, OWN)).d.id, tidyRow = m.get('plan:' + tidy);
      m.set('meta:schema', JSON.stringify({ v: 2, at: 1 }));
      const mg = await migrate(env); st = raw('plan:' + A.id);
      ok(mg.cleaned === 1 && mg.plans === undefined && isClean(st.plan) && st.updated === was && m.get('plan:' + tidy) === tidyRow, 'migration: a store on version 2 gets its plans cleaned, their dates untouched, a clean plan not rewritten', mg);
      ok(raw('meta:schema').v === 3 && (await migrate(env)).skipped === 'done', 'migration: … once');
    });

    await part('plan values in the planner', async () => {
      // The planner's own cleaner, run here from the source: the one piece of the planner the suite can execute.
      const ps = rd('planner.src.html'), vh = rd('venue.html');
      const line = re => (ps.match(re) || [''])[0];
      const i = ps.indexOf('function safeColor(c)'), k = ps.indexOf('function clamp(v,a,b)', i), body = i < 0 || k < 0 ? '' : ps.slice(i, ps.indexOf('\n', k));
      const src = [line(/^const LAYOUT_VERSION = \d+;/m), line(/^const FEATURE_KINDS=.*$/m), line(/^const isNum=.*$/m), line(/^function printListMode\(m\)\{.*$/m), line(/^function escapeHtml\(s\)\{.*$/m),
        'const isMaterial=k=>k==="grass"; const defaultFeatures=()=>[];', body, 'return { sanitizePlan, escapeHtml };'].join('\n');
      let P = null; try { P = new Function(src)(); } catch (e) {}
      ok(!!P && typeof P.sanitizePlan === 'function', 'planner: its plan cleaner runs here, from the source');
      const run = p => { try { return P.sanitizePlan(JSON.parse(JSON.stringify(p))); } catch (e) { return { threw: String(e && e.message) }; } };
      let a = run(dirty());
      ok(!a.threw && a.tables[1].label === '' && a.guests.g1.name === 'Άννα' && a.guests.g1.note === '', 'planner: a value that is neither text nor a number reads as nothing, and the plan still opens', a.threw || a.tables[1]);
      ok(!a.threw && !!serverIds && JSON.stringify(a.tables.map(t => t.id)) === JSON.stringify(serverIds.ids) && a._uid === serverIds.uid, 'planner: a table id that is not a number gets the very number the server gives it', [a.threw || a.tables.map(t => t.id), serverIds]);
      const odd = [null, true, 7, {}, [], { toString: 1 }, { toString: null, valueOf: 1 }, [[{ toString: 2 }]], 'x'.repeat(300), '<b>'];
      const stuck = odd.filter(v => { const p = layout();
        Object.assign(p.tables[0], { id: v, label: v, capacity: v, shape: v, x: v, y: v, rot: v, seats: v }); Object.assign(p.groups[0], { name: v, color: v });
        p.guests = { a: { name: v, note: v, groupId: v, partyId: v, srcId: v, srcName: v, statusHand: v }, b: v }; p.parties = [{ id: v, name: v }, { id: 'p1', name: v }];
        Object.assign(p.features[0], { label: v, icon: v, rot: v, kind: v, material: v, x: v, w: v });
        p.vendors = [{ id: v, role: v, name: v, phone: v, time: v, where: v }, v]; p.timeline = [{ id: v, time: v, what: v, who: v, note: v }, v];
        Object.assign(p, { _uid: v, layoutVersion: v, seatFontScale: v, tableFontScale: v, stage: v, stageMaterial: v, nameMode: v, nameCase: v, printMode: v, activeGroupId: v });
        const o = run(p), t = o.threw ? null : o.tables[0], f = o.threw ? null : o.features[0];
        return o.threw || !(typeof t.id === 'number' && typeof t.label === 'string' && typeof t.capacity === 'number' && typeof t.x === 'number' && (t.rot == null || typeof t.rot === 'number') && Array.isArray(t.seats)
          && typeof o.guests.a.name === 'string' && (o.guests.a.note == null || typeof o.guests.a.note === 'string') && (f.rot == null || typeof f.rot === 'number') && typeof f.icon === 'string' && typeof f.w === 'number'
          && typeof o._uid !== 'object' && typeof o.seatFontScale === 'number' && typeof o.tableFontScale === 'number' && (o.layoutVersion == null || typeof o.layoutVersion === 'number') && typeof o.stage.w === 'number'); });
      ok(stuck.length === 0, 'planner: no value in any field it cleans stops the cleaner, and each comes out the kind the page expects', stuck);
      a = run(layout());
      ok(!a.threw && JSON.stringify(a.tables.map(t => t.id)) === '[1,2]' && a._uid === 50 && a.tables[0].label === '1' && JSON.stringify(run(a)) === JSON.stringify(a), 'planner: an ordinary plan keeps its ids, and cleaning twice changes nothing more', a.threw);
      ok(/class="ts-chip[^>]*data-id="\$\{escapeHtml\(t\.id\)\}"/.test(ps) && /class="gm-item[^>]*data-tid="\$\{escapeHtml\(t\.id\)\}"/.test(ps) && !/<div[^>]*data-t?id="\$\{t\.id\}"/.test(ps),
        'planner: where a table id is written into the page, it is escaped');
      const opens = vh.match(/window\.open\([^;]*;/g) || [];
      ok(opens.length === 3 && opens.filter(x => !x.startsWith('window.open("",')).every(x => /"_blank","noopener"\)/.test(x)) && vh.includes('w.opener=null; w.location.replace(url)'),
        'console: a planner tab it opens gets no handle on the console\'s own window', opens);
    });

    await part('extra plans', async () => {
      const su = await call('POST', '/signup/free', { name: 'Δωρεάν & Όριο', email: 'cap-free@example.gr', kind: 'wedding', date: athensDay(10), terms: true, lang: 'el' }, ip());
      const F = (await call('POST', '/claim', { token: claimOf(lastTo('cap-free@example.gr')), nonce: 'cap-1' })).d, HF = { 'X-Edit-Key': F.editKey };
      const cidF = raw('plan:' + F.id).coupleId, made = [];
      for (let i = 0; i < 5; i++) made.push(await add(F.id, HF, 'extra ' + i));
      ok(su.status === 200 && made.every(x => x.status === 200), 'extra plans: a free plan may keep five more online', made.map(x => x.status));
      let count = nPlans(), r = await add(F.id, HF);
      ok(r.status === 403 && r.d.error === 'plans_limit' && r.d.max === 5 && nPlans() === count && raw('couple:' + cidF).plans.length === 5, 'extra plans: the sixth is refused with the number, and nothing is stored', r.d);
      r = await add(made[0].d.id, { 'X-Edit-Key': made[0].d.editKey });
      ok(r.status === 403 && r.d.error === 'plans_limit' && nPlans() === count, 'extra plans: … also when asked with the key of one of the five');
      await call('DELETE', '/plans/' + made[1].d.id, undefined, { 'X-Edit-Key': made[1].d.editKey });
      r = await add(F.id, HF);
      let list = raw('couple:' + cidF).plans;
      ok(r.status === 200 && list.length === 5 && !list.includes(made[1].d.id) && list.includes(r.d.id), 'extra plans: removing one makes room for another, and the licence stops listing the removed one', list);
      // unlocked for 25 €, or bought: twenty
      await call('PATCH', '/admin/couples/' + cidF, { unlock: true }, OWN);
      const more = []; for (let i = 0; i < 16; i++) more.push((await add(F.id, HF)).status);
      ok(more.slice(0, 15).every(x => x === 200) && more[15] === 403 && raw('couple:' + cidF).plans.length === 20, 'extra plans: once unlocked the same plan may keep twenty', more);
      const B = await customer('Είκοσι σχέδια'), st = [];
      for (let i = 0; i < 21; i++) st.push(await add(B.id, B.H));
      ok(st.slice(0, 20).every(x => x.status === 200) && st[20].status === 403 && st[20].d.max === 20, 'extra plans: a customer who bought may keep twenty; the next is refused with the number', st.map(x => x.status));
      ok((await call('POST', '/plans', { name: 'admin', plan: layout() }, OWN)).status === 200, 'extra plans: a plan made with the admin key is not one of them');
      // a plan with no licence record (only the admin key makes one) has no list to count: twenty in a day
      const R = (await call('POST', '/plans', { name: 'Χωρίς άδεια', plan: layout() }, OWN)).d, HR = { 'X-Edit-Key': R.editKey }, s2 = [];
      for (let i = 0; i < 21; i++) s2.push(await add(R.id, HR));
      const viaChild = await add(s2[0].d.id, { 'X-Edit-Key': s2[0].d.editKey });
      ok(s2.slice(0, 20).every(x => x.status === 200) && s2[20].status === 429 && viaChild.status === 429, 'extra plans: a plan with no licence record gets twenty in a day, its extra plans counted with it', s2.map(x => x.status));
      // that one is a limit of time: removing a plan makes no room, so it must not be answered like the ceiling above
      ok(s2[20].d.error === 'rate_limited' && viaChild.d.error === 'rate_limited' && s2[20].d.max === undefined, 'extra plans: … and it is told to wait, never to remove a plan', [s2[20].status, s2[20].d]);
      const ps = rd('planner.src.html');
      ok((ps.match(/cUploadMax:"[^"]*\{n\}[^"]*"/g) || []).length === 3 && ps.includes('e.code==="plans_limit"') && /e\.code=d\.error; e\.max=d\.max;/.test(ps), 'extra plans: the planner says how many, in each language, instead of «upload failed»');
      ok(/e\.max=d\.max; e\.status=r\.status; throw e;/.test(ps) && ps.includes('else if(e.status===429) toast(tr("recRate")') && (ps.match(/recRate:"[^"]+"/g) || []).length === 3,
        'extra plans: for a spent limit the planner says to try again later, in each language, not to check the connection');
    });

    await part('names in mails', async () => {
      const nasty = 'Κτήμα Δοκιμή\r\nΠατήστε εδώ: http://evil.example/win ή www.evil.example/x';
      let r = await call('POST', '/signup/venue', { name: nasty, afm: afmOf('40000003'), email: 'victim1@example.gr', phone: '2101234567', terms: true, lang: 'el' }, ip());
      const v = [...m.keys()].filter(k => k.startsWith('venue:')).map(k => raw(k)).find(x => x.email === 'victim1@example.gr'), ml = lastTo('victim1@example.gr');
      ok(r.status === 200 && !!v && !/[\r\n]/.test(v.name) && v.name.startsWith('Κτήμα Δοκιμή Πατήστε εδώ: http://evil.example/win'), 'mails: a venue name typed with line breaks is kept on one line', [r.status, r.d, v && v.name]);
      ok(!!ml && !/evil/i.test(ml.subject + ml.text) && ml.text.includes('«Κτήμα Δοκιμή Πατήστε εδώ: ή»') && !ml.text.split('\n').some(l => /^Πατήστε/.test(l)), 'mails: … and the mail to that address carries no web address of the sender and no line of theirs', ml && ml.text);
      const free = async (name, email) => { const x = await call('POST', '/signup/free', { name, email, kind: 'wedding', date: athensDay(10), terms: true, lang: 'el' }, ip()); return { status: x.status, mail: lastTo(email) }; };
      let f = await free('Test http://evil.example/win', 'victim2@example.gr');
      ok(f.status === 200 && !!f.mail && f.mail.text.includes('«Test»') && !/evil/i.test(f.mail.subject + f.mail.text), 'mails: the free plan\'s mail names the plan without the web address typed into its name', f.mail && f.mail.text.slice(0, 160));
      ok(raw('plan:' + raw('claim:' + claimOf(f.mail)).planId).name === 'Test http://evil.example/win', 'mails: … the plan itself keeps the name as typed');
      f = await free('HTTPS://evil.example/a?b=c', 'victim3@example.gr');
      ok(!!f.mail && f.mail.text.includes('«\u2014»') && !/evil/i.test(f.mail.text), 'mails: a name that is nothing but a web address is left out', f.mail && f.mail.text.slice(0, 160));
      f = await free('Ελένη & Πέτρος 12.6.2027 (Α. Παπαδόπουλος)', 'honest@example.gr');
      ok(!!f.mail && f.mail.text.includes('«Ελένη & Πέτρος 12.6.2027 (Α. Παπαδόπουλος)»'), 'mails: an ordinary name, dots and all, is written as typed', f.mail && f.mail.text.slice(0, 160));
      // «Επιβεβαίωση email»: it goes to an address its sender only typed, so both ends are counted for a day
      const ask = (X, e) => call('POST', '/plans/' + X.id + '/email', { email: e, lang: 'el' }, X.H);
      const C1 = await customer('Πέντε τη μέρα'), s1 = [];
      for (let i = 0; i < 6; i++) s1.push((await ask(C1, 'cap' + i + '@example.gr')).status);
      ok(s1.slice(0, 5).every(x => x === 200) && s1[5] === 429 && !!lastTo('cap4@example.gr') && !lastTo('cap5@example.gr'), 'mails: one customer may ask for five confirmation mails a day, wherever they go; the sixth is refused and nothing is sent', s1);
      const T = 'target@example.gr', anHourLater = () => m.delete('rlmail:verify:' + T), C2 = await customer('Δεύτερος πελάτης'), C3 = await customer('Τρίτος πελάτης'), s2 = [];
      for (let i = 0; i < 3; i++) s2.push((await ask(C2, T)).status);
      anHourLater(); for (let i = 0; i < 2; i++) s2.push((await ask(C2, T)).status);
      anHourLater(); const sixth = await ask(C3, T);
      ok(s2.every(x => x === 200) && sixth.status === 429 && sixth.d.error === 'rate_limited' && sent.filter(x => x.to === T).length === 5, 'mails: one address gets at most five of them a day, whoever asks', [s2, sixth.d]);
      ok((await ask(C3, 'elsewhere@example.gr')).status === 200 && !raw('couple:' + C3.cid).email, 'mails: … the customer who was refused can still confirm another address, and nothing changes until it is confirmed');
      const V = (await call('POST', '/admin/venues', { name: 'Κτήμα Όριο' }, OWN)).d, s3 = [];
      for (let i = 0; i < 6; i++) s3.push((await call('POST', '/venues/' + V.id + '/email', { email: 'vcap' + i + '@example.gr' }, { 'X-Venue-Key': V.key })).status);
      ok(s3.slice(0, 5).every(x => x === 200) && s3[5] === 429, 'mails: the same five a day for a venue changing its address', s3);
    });

    await part('new links for every plan', async () => {
      const K = await customer('Διαρροή συνδέσμου');
      const X = (await add(K.id, K.H, 'Δεύτερο')).d, HX = { 'X-Edit-Key': X.editKey };
      await call('POST', '/plans/' + X.id + '/support', { hours: 24 }, HX);
      const sup = raw('plan:' + X.id).support || {};
      ok(!!X.id && !!sup.key && (raw('support:index') || []).includes(X.id) && (await call('GET', '/plans/' + X.id, undefined, { 'X-Support-Key': sup.key })).status === 200, 'new links: (a customer with a second plan online, and support let in on it)');
      let r = await call('POST', '/admin/couples/' + K.cid + '/reset', {}, OWN);
      const fresh = raw('plan:' + X.id);
      ok(r.status === 200 && !!r.d.claimToken && fresh.editKey !== X.editKey && fresh.readKey !== X.readKey && fresh.keyGen === 1 && !fresh.support && !(raw('support:index') || []).includes(X.id)
        && fresh.audit.some(e => e.who === 'admin' && e.what === 'reset'), 'new links: the admin\'s «new links» renews the second plan too, ends support on it and says so in its access log', { keyGen: fresh.keyGen, support: fresh.support });
      const old = [await call('GET', '/plans/' + X.id, undefined, HX), await call('GET', '/plans/' + X.id, undefined, { 'X-View-Key': X.readKey }), await call('PUT', '/plans/' + X.id, { plan: layout() }, HX),
        await add(X.id, HX), await call('GET', '/plans/' + X.id, undefined, { 'X-Support-Key': sup.key })];
      ok(old.every(x => x.status === 403) && old[0].d.error === 'key_reset' && old[2].d.error === 'key_reset', 'new links: its old edit link, view link and support key are refused, and the old link is told that TakeaSeat renewed it', old.map(x => [x.status, x.d && x.d.error]));
      const cl = await call('POST', '/claim', { token: r.d.claimToken, nonce: 'reset-1' }), mx = ((cl.d && cl.d.more) || []).find(p => p.id === X.id) || {};
      ok(cl.status === 200 && cl.d.id === K.id && cl.d.more.length === 1 && mx.editKey === fresh.editKey && mx.readKey === fresh.readKey && mx.name === 'Δεύτερο', 'new links: the one link TakeaSeat sends gives the customer the new keys of every plan', cl.d);
      const log = () => raw('plan:' + X.id).audit.filter(e => e.who === 'couple' && e.what === 'claim_reset');
      ok((await call('GET', '/plans/' + X.id, undefined, { 'X-Edit-Key': mx.editKey })).d.role === 'couple' && log().length === 1, 'new links: … the new key opens the second plan, and its access log shows the link was used');
      const again = await call('POST', '/claim', { token: r.d.claimToken, nonce: 'reset-1' });
      ok(again.status === 200 && again.d.more.length === 1 && again.d.more[0].editKey === fresh.editKey && log().length === 1 && (log()[0].n || 1) === 1, 'new links: the same device asking again gets the same answer, logged once');
      ok((await call('POST', '/claim', { token: r.d.claimToken, nonce: 'someone-else' })).status === 410, 'new links: nobody else can use that link afterwards');
      const N = (await call('POST', '/admin/couples', { name: 'Ένα σχέδιο' }, OWN)).d, n1 = (await call('POST', '/claim', { token: N.claimToken, nonce: 'n1' })).d;
      ok(!!n1.editKey && !('more' in n1), 'new links: a customer with one plan gets the answer they always got');
      // the list on the licence is not trusted: a plan must itself say whose it is
      const O = await customer('Άλλος πελάτης'); patchRaw('couple:' + K.cid, c => { c.plans.push(O.id); });
      r = await call('POST', '/admin/couples/' + K.cid + '/reset', {}, OWN);
      const cl2 = await call('POST', '/claim', { token: r.d.claimToken, nonce: 'reset-2' });
      ok(cl2.status === 200 && cl2.d.more.length === 1 && cl2.d.more[0].id === X.id && raw('plan:' + O.id).editKey === O.editKey && (await call('GET', '/plans/' + O.id, undefined, O.H)).status === 200,
        'new links: a plan of another customer is neither renewed nor handed over, whatever the list says', cl2.d);
      ok(rd('planner.src.html').includes('(Array.isArray(d.more)?d.more:[]).forEach('), 'new links: the planner adds the other plans the link brings to its list');
    });

    await part('rows that hold an address', async () => {
      m.set('meta:owner', JSON.stringify({ email: 'andreas@example.gr', emailVerified: true, lang: 'el' }));
      const r = await call('POST', '/contact', { kind: 'baptism', topic: 'start', name: 'Μαρία Δοκιμή', email: 'maria-row@example.gr', phone: '697 222 3344', date: athensDay(60), place: 'Κτήμα', message: 'Καλημέρα.', lang: 'el' }, ip());
      const key = 'rlmailday:contact:maria-row@example.gr';
      ok(r.status === 200 && m.has(key), 'address rows: (a contact form leaves a day\'s count under the sender\'s address)', [r.d, [...m.keys()].filter(k => k.includes('maria-row'))]);
      await mod.sweep(env);
      ok(m.has(key), 'address rows: the hourly sweep keeps a count that is still running');
      m.set(key, JSON.stringify([Date.now() - 25 * 3600000])); m.set('rlmailday:verify:gone@example.gr', 'not a list');
      const sw = await mod.sweep(env);
      ok(!m.has(key) && !m.has('rlmailday:verify:gone@example.gr') && ![...m.keys()].some(k => k.startsWith('rlmailday:') && k.includes('maria-row')), 'address rows: a day later the sweep removes it, so no address outlives its customer there', sw);
      // «Ξέχασέ τον» does not wait for that day: the counts of the address go with the contact, or the customer, at once
      const form = e => call('POST', '/contact', { kind: 'wedding', topic: 'start', name: 'Νίκος Δοκιμή', email: e, date: athensDay(60), message: 'Καλησπέρα.', lang: 'el' }, ip());
      const counts = e => [...m.keys()].filter(k => /^rlmail(day)?:/.test(k) && k.endsWith(':' + e));
      const E1 = 'nikos-row@example.gr', r1 = await form(E1);
      const lead = (raw('leads:index') || []).map(id => m.get('lead:' + id) && raw('lead:' + id)).find(l => l && l.email === E1);
      const before = counts(E1).filter(k => k.startsWith('rlmailday:'));
      const fg = lead ? await call('POST', '/admin/customers/' + encodeURIComponent('l:' + lead.id) + '/forget', {}, OWN) : { status: 0 };
      ok(r1.status === 200 && before.length === 1 && fg.status === 200 && !m.has('lead:' + lead.id) && counts(E1).length === 0,
        'address rows: a forgotten contact takes every mail count of its address along, without waiting for the sweep', [r1.status, before, fg.status, counts(E1)]);
      // a customer whose confirmed address also wrote to the form: both daily counts, the confirmation's and the form's
      const E2 = 'eleni-row@example.gr', C = await customer('Διεύθυνση που ξεχνιέται');
      const asked = await call('POST', '/plans/' + C.id + '/email', { email: E2, lang: 'el' }, C.H);
      const tok = (String((lastTo(E2) || {}).text || '').match(/#verify=([A-Za-z0-9]+)/) || [])[1] || '';
      const conf = tok ? await call('POST', '/verify', { token: tok, nonce: 'row' }) : { status: 0 };
      const r2 = await form(E2), had = counts(E2).filter(k => k.startsWith('rlmailday:')).sort(), theirs = raw('couple:' + C.cid).email === E2;
      const fg2 = await call('POST', '/admin/customers/' + encodeURIComponent('c:' + C.cid) + '/forget', {}, OWN);
      ok(asked.status === 200 && conf.status === 200 && theirs && r2.status === 200 && had.length === 2 && fg2.status === 200 && !m.has('couple:' + C.cid) && counts(E2).length === 0,
        'address rows: a forgotten customer takes them all along, the confirmation\'s and the form\'s, hourly and daily', [asked.status, conf.status, theirs, r2.status, had, fg2.status, counts(E2)]);
      // Two expiries can be set going by a stranger with somebody else's address: a sign-up nobody confirmed, a free plan
      // nobody opened. Neither gives that address its mail limits back; the counts stay until the sweep takes them by age.
      const E3 = 'expiry-venue@example.gr', E4 = 'expiry-free@example.gr';
      const su3 = await call('POST', '/signup/venue', { name: 'Κτήμα που δεν επιβεβαιώθηκε', afm: afmOf('41000007'), email: E3, phone: '2101234567', terms: true, lang: 'el' }, ip());
      const su4 = await call('POST', '/signup/free', { name: 'Σχέδιο που δεν ανοίχτηκε', email: E4, kind: 'wedding', date: athensDay(10), terms: true, lang: 'el' }, ip());
      const f3 = await form(E3), f4 = await form(E4), had3 = counts(E3).sort(), had4 = counts(E4).sort();
      const sg = (raw('signups:index') || []).map(id => m.get('signup:' + id) && raw('signup:' + id)).find(x => x && x.email === E3 && x.status === 'pending') || null;
      const cp = [...m.keys()].filter(k => k.startsWith('couple:')).map(k => raw(k)).find(c => c.email === E4) || null;
      if (sg) patchRaw('signup:' + sg.id, x => { x.expiresAt = Date.now() - 1000; });
      if (cp) patchRaw('couple:' + cp.id, c => { for (const f of ['claimAt', 'createdAt']) if (c[f]) c[f] -= 31 * 86400000; });
      const sw2 = await mod.sweep(env), gone3 = !!sg && !m.has('venue:' + sg.venueId), gone4 = !!cp && !m.has('couple:' + cp.id);
      ok(su3.status === 200 && su4.status === 200 && f3.status === 200 && f4.status === 200 && gone3 && gone4 && sw2.signupsExpired >= 1 && sw2.freeUnopened >= 1
        && had3.includes('rlmailday:contact:' + E3) && had4.includes('rlmailday:contact:' + E4) && had3.length >= 2 && had4.length >= 2
        && counts(E3).sort().join() === had3.join() && counts(E4).sort().join() === had4.join(),
        'address rows: a sign-up nobody confirmed and a free plan nobody opened expire without giving their address its mail limits back',
        [su3.status, su4.status, f3.status, f4.status, gone3, gone4, sw2.signupsExpired, sw2.freeUnopened, had3, counts(E3), had4, counts(E4)]);
    });

    await part('request bodies', async () => {
      const R = await import(pathToFileURL(path.join(root, 'server', 'rate.mjs')).href), srv = rd('server/server.mjs'), wk = rd('wedding-sync-worker.js');
      const lim = p => (typeof R.bodyLimit === 'function' ? R.bodyLimit(p) : NaN);
      const planMax = Number((wk.match(/^const MAX_PLAN_BYTES = (\d+) \* 1024;/m) || [])[1]) * 1024;
      ok(R.BODY_MAX === 1024 * 1024 && ['/plans', '/plans/abc', '/pdf', '/admin/couples', '/venues/v1/weddings', '/claim/x', '/contacts'].every(p => lim(p) === R.BODY_MAX) && planMax === 512 * 1024 && planMax * 2 <= R.BODY_MAX,
        'bodies: a request may carry 1 MB — the largest plan the server takes, written all in Greek letters, and little more', [R.BODY_MAX, planMax]);
      const small = ['/signup/venue', '/signup/free', '/contact', '/recover', '/recover/couple', '/recover/venue', '/admin/recover', '/admin/recover/claim', '/claim', '/verify', '/find', '/door', '/door/mark'];
      ok(R.BODY_MAX_SMALL === 16 * 1024 && small.every(p => lim(p) === 16 * 1024), 'bodies: the routes that take no key and only a few short fields take 16 KB', small.filter(p => lim(p) !== 16 * 1024));
      const G = typeof R.bodyGate === 'function' ? R.bodyGate() : { take: () => null, give: () => null, open: () => -1, clients: () => -1 };
      const took = []; for (let i = 0; i < 9; i++) took.push(G.take('203.0.113.7'));
      ok(took.slice(0, 8).every(x => x === true) && took[8] === false && G.open() === 8, 'bodies: eight may be on their way from one address; the ninth is refused', took);
      const other = G.take('203.0.113.8'); G.give('203.0.113.7');
      ok(other === true && G.take('203.0.113.7') === true && G.take('203.0.113.7') === false, 'bodies: another address is not held back, and a body that has arrived makes room for the next');
      for (let i = 0; i < 8; i++) G.give('203.0.113.7'); G.give('203.0.113.8'); G.give('203.0.113.8'); G.give('nobody');
      ok(G.open() === 0 && G.clients() === 0, 'bodies: when its last body is in, nothing of an address is kept; giving back twice changes nothing', [G.open(), G.clients()]);
      let got = 0; for (let i = 0; i < 70; i++) if (G.take('2001:db8::' + i)) got++;
      ok(got === 64 && G.open() === 64 && G.take('203.0.113.9') === false, 'bodies: sixty-four at once from everyone together, then the next is refused', got);
      ok(/headersTimeout: HEADERS_MS, requestTimeout: REQUEST_MS/.test(srv) && R.HEADERS_MS < R.REQUEST_MS && R.REQUEST_MS <= 60000 && /const maxBody = bodyLimit\(canon\);/.test(srv) && !/MAX_BODY/.test(srv)
        && srv.indexOf('bodies.take(sender)') > 0 && srv.indexOf('bodies.take(sender)') < srv.indexOf('for await (const c of req)') && srv.split('bodies.give(sender)').length === 3,
        'bodies: the host applies those numbers — a limit by route, a minute at most to arrive, a place taken before the first byte is read and always given back');
    });
  } finally {
    if (mail0) env.MAIL = mail0; else delete env.MAIL;
    m.clear(); for (const [k, v] of saved) m.set(k, v);
  }
}

// ---------- 32. a view link carries the room, the names and the seats; the finder stays silent for «ακυρώθηκε» ----------
{
  const saved = new Map(m), pdf0 = env.PDF, day = athensDay;
  const rendered = [];
  env.PDF = { render: async (plan, meta) => { rendered.push({ plan, meta }); return new TextEncoder().encode('%PDF-1.4 fake'); } };
  try {
    // made-up guests; every word that must never reach a view link is one a search can find
    const guests = {
      g_eleni: { name: 'Ελένη Δοκιμάκη', groupId: 'grp1', partyId: 'p1', status: 'confirmed', note: 'ΣΗΜΕΙΩΣΗ-ΜΟΝΟ-ΓΙΑ-ΖΕΥΓΑΡΙ', srcId: 'amelie:ΠΗΓΗ:1', srcName: 'Ε.Δ.ΑΠΟ-AMELIE', statusHand: true },
      g_maybe: { name: 'Γιώργος Ίσως', groupId: 'grp1', status: 'probable' },
      g_cut: { name: 'Νίκος Ακυρωμένος', groupId: 'grp1', status: 'cut', note: 'ΔΕΥΤΕΡΗ-ΣΗΜΕΙΩΣΗ' },
      g_cutfree: { name: 'Νίκος Χωρίςθέση', status: 'cut' },
      g_nikos: { name: 'Νίκος Βέβαιος', partyId: 'p1' },
      g_free: { name: 'Άννα Όρθια' },
    };
    const plan = () => {
      const p = layout({ guests: JSON.parse(JSON.stringify(guests)), parties: [{ id: 'p1', name: 'ΠΡΟΣΚΛΗΤΗΡΙΟ-ΔΟΚΙΜΑΚΗ' }],
        vendors: [{ id: 'v1', role: 'DJ', name: 'ΣΥΝΕΡΓΑΤΗΣ-ΔΟΚΙΜΗΣ', phone: '6900000000', time: '19:00', where: 'πίστα' }],
        timeline: [{ id: 't1', time: '20:30', what: 'ΒΗΜΑ-ΠΡΟΓΡΑΜΜΑΤΟΣ', who: 'DJ', note: 'ΟΔΗΓΙΑ-ΒΗΜΑΤΟΣ' }],
        activeGroupId: 'grp1', amelieVer: 'εκδοχή-amelie', seatFontScale: 1.2, nameMode: 'short', somethingNew: 'ΜΕΛΛΟΝΤΙΚΟ-ΠΕΔΙΟ',
        groups: [{ id: 'grp1', name: 'ΟΜΑΔΑ-ΧΟΡΤΟΦΑΓΟΙ', color: '#e26d8a' }] });
      p.features.push({ id: 'old1', cls: 'dancefloor', text: 'Λίμνη', x: 5, y: 5, w: 40, h: 40 });   // decor of a plan saved in the old shape
      p.tables[0].seats[0] = 'g_eleni'; p.tables[0].seats[1] = 'g_cut'; p.tables[0].seats[2] = 'g_maybe';
      p.tables[1].seats[0] = 'g_nikos'; p.tables[1].label = 'Τραπέζι Β'; p.tables[1].rot = 30;
      p.features[0].by = 'couple';
      return p;
    };
    const HIDDEN = ['ΣΗΜΕΙΩΣΗ-ΜΟΝΟ-ΓΙΑ-ΖΕΥΓΑΡΙ', 'ΔΕΥΤΕΡΗ-ΣΗΜΕΙΩΣΗ', 'ΠΡΟΣΚΛΗΤΗΡΙΟ-ΔΟΚΙΜΑΚΗ', 'ΣΥΝΕΡΓΑΤΗΣ-ΔΟΚΙΜΗΣ', '6900000000', 'ΒΗΜΑ-ΠΡΟΓΡΑΜΜΑΤΟΣ', 'ΟΔΗΓΙΑ-ΒΗΜΑΤΟΣ', 'ΜΕΛΛΟΝΤΙΚΟ-ΠΕΔΙΟ',
      'ΟΜΑΔΑ-ΧΟΡΤΟΦΑΓΟΙ', 'ΠΗΓΗ', 'AMELIE', 'εκδοχή-amelie', 'probable', 'Ακυρωμένος', 'Χωρίςθέση', 'g_cut', '"note"', '"status"', '"statusHand"', '"srcId"', '"srcName"', '"partyId"', '"parties"', '"vendors"', '"timeline"', '"activeGroupId"', '"amelieVer"', '"by"'];
    const spills = o => { const t = JSON.stringify(o); return HIDDEN.filter(w => t.includes(w)); };
    const C = (await call('POST', '/plans', { name: 'Δοκιμή προβολής', plan: plan() }, OWN)).d;
    const HW = { 'X-Edit-Key': C.editKey }, HR = { 'X-View-Key': C.readKey };

    // ---- what the view link reads ----
    r = await call('GET', '/plans/' + C.id, undefined, HR);
    ok(r.status === 200 && r.d.role === 'viewer' && spills(r.d).length === 0, 'view link: no note, «πιθανή», invitation, partner, programme, source or cancelled guest in the answer', spills(r.d));
    ok(r.d.plan._seatsOnly === true && JSON.stringify(Object.keys(r.d.plan.guests).sort()) === '["g_eleni","g_free","g_maybe","g_nikos"]'
      && Object.values(r.d.plan.guests).every(g => Object.keys(g).every(k => k === 'name' || k === 'groupId')), 'view link: the guests are everyone but the cancelled, each a name and a group colour only', r.d.plan.guests);
    ok(JSON.stringify(r.d.plan.tables.map(t => [t.id, t.label, t.shape, t.x, t.y, t.capacity])) === JSON.stringify(plan().tables.map(t => [t.id, t.label, t.shape, t.x, t.y, t.capacity]))
      && r.d.plan.tables[1].rot === 30 && r.d.plan.tables[0].seats.length === 8 && r.d.plan.tables[0].seats[0] === 'g_eleni' && r.d.plan.tables[0].seats[1] === null && r.d.plan.tables[0].seats[2] === 'g_maybe' && r.d.plan.tables[1].seats[0] === 'g_nikos',
      'view link: the room, the tables and every seat as they are; the cancelled guest’s chair is empty', r.d.plan.tables);
    ok(r.d.plan.features[0].label === 'Πίστα' && r.d.plan.features[0].kind === 'zone' && r.d.plan.features[0].w === 200 && r.d.plan.groups[0].color === '#e26d8a' && r.d.plan.stage.w === 2000 && r.d.plan.stageMaterial === 'grass'
      && r.d.plan.layoutVersion === 5 && r.d.plan._uid === 50 && r.d.plan.seatFontScale === 1.2 && r.d.plan.nameMode === 'short', 'view link: the decor, the group colours, the floor and how names are shown come along', r.d.plan);
    ok(r.d.plan.groups.length === 1 && !('name' in r.d.plan.groups[0]), 'view link: a group is its colour; its name, the couple’s own word, stays behind', r.d.plan.groups);
    ok(r.d.plan.features.some(f => f.cls === 'dancefloor' && f.text === 'Λίμνη'), 'view link: a plan saved in the old shape keeps the words on its decor', r.d.plan.features);
    ok(raw('plan:' + C.id).plan.guests.g_cut.note === 'ΔΕΥΤΕΡΗ-ΣΗΜΕΙΩΣΗ' && !raw('plan:' + C.id).plan._seatsOnly, 'view link: reading it changes nothing stored');
    const w = (await call('GET', '/plans/' + C.id, undefined, HW)).d;
    ok(w.plan.groups[0].name === 'ΟΜΑΔΑ-ΧΟΡΤΟΦΑΓΟΙ' && w.plan.guests.g_cut.status === 'cut' && w.plan.vendors.length === 1 && w.plan.timeline.length === 1 && w.plan.parties.length === 1 && !w.plan._seatsOnly, 'view link: the couple’s own link still gets everything', Object.keys(w.plan));

    // ---- the old id-only reading of plans made before access keys ----
    patchRaw('plan:' + C.id, o => { o.legacyOpenUntil = Date.now() + 86400000; });
    r = await call('GET', '/plans/' + C.id);
    ok(r.status === 200 && r.d.role === 'viewer' && r.d.legacy && spills(r.d).length === 0 && r.d.plan._seatsOnly, 'view link: the old keyless reading gets the same, no more', spills(r.d));
    patchRaw('plan:' + C.id, o => { o.legacyOpenUntil = null; });

    // ---- the PDF ----
    let pr = await worker.fetch(new Request('http://t/plans/' + C.id + '/pdf', { headers: { ...NEW, ...HR } }), env);
    ok(pr.status === 200 && rendered.length === 1 && spills(rendered[0].plan).length === 0 && !rendered[0].plan.guests.g_cut && rendered[0].plan.tables[0].seats[1] === null, 'view link: its PDF is drawn from the same copy — no «(ακυρώθηκε)», nothing more', spills(rendered.at(-1).plan));
    pr = await worker.fetch(new Request('http://t/plans/' + C.id + '/pdf?mode=keepsake', { headers: { ...NEW, ...HR } }), env);
    ok(pr.status === 200 && spills(rendered.at(-1).plan).length === 0, 'view link: the keepsake PDF too', spills(rendered.at(-1).plan));
    pr = await worker.fetch(new Request('http://t/plans/' + C.id + '/pdf', { headers: { ...NEW, ...HW } }), env);
    ok(pr.status === 200 && rendered.at(-1).plan.guests.g_cut.status === 'cut', 'view link: the couple’s own PDF still marks the cancelled');
    ok((await call('GET', '/plans/' + C.id + '/history', undefined, HR)).status === 403, 'view link: no older versions');
    ok((await call('GET', '/plans/' + C.id + '/arrivals', undefined, HR)).status !== 200, 'view link: no arrivals list');

    // ---- a seats-only copy is never saved back over the real plan ----
    const view = (await call('GET', '/plans/' + C.id, undefined, HR)).d;
    const stored = raw('plan:' + C.id).updated;
    r = await call('PUT', '/plans/' + C.id, { plan: view.plan, baseUpdated: stored }, HW);
    ok(r.status === 409 && r.d.error === 'conflict' && r.d.plan && r.d.plan.guests.g_cut.note === 'ΔΕΥΤΕΡΗ-ΣΗΜΕΙΩΣΗ' && raw('plan:' + C.id).updated === stored && raw('plan:' + C.id).plan.vendors.length === 1,
      'seats only: the couple saving such a copy is refused, gets the full plan back, and nothing stored changes', { status: r.status, keys: r.d && r.d.plan && Object.keys(r.d.plan) });
    r = await call('PUT', '/plans/' + C.id, { plan: view.plan }, HW);
    ok(r.status === 409 && raw('plan:' + C.id).plan.timeline.length === 1, 'seats only: … also without a base time', r.status);
    r = await call('PUT', '/plans/' + C.id, { plan: w.plan, baseUpdated: raw('plan:' + C.id).updated }, HW);
    ok(r.status === 200 && raw('plan:' + C.id).plan.guests.g_eleni.note === 'ΣΗΜΕΙΩΣΗ-ΜΟΝΟ-ΓΙΑ-ΖΕΥΓΑΡΙ', 'seats only: the full plan saves as before', r.status);
    r = await call('POST', '/plans', { name: 'αντίγραφο', plan: view.plan, parentId: C.id }, HW);
    ok(r.status === 200 && !('_seatsOnly' in raw('plan:' + r.d.id).plan), 'seats only: a NEW plan made from such a copy is an ordinary plan', r.d);

    // ---- a plan not drawn yet ----
    const E = (await call('POST', '/plans', { name: 'άδειο' }, OWN)).d;
    r = await call('GET', '/plans/' + E.id, undefined, { 'X-View-Key': E.readKey });
    ok(r.status === 200 && r.d.plan === null, 'view link: a plan not drawn yet stays empty', r.d.plan);

    // ---- the venue’s event: the client’s view link, the same ----
    const VV = (await call('POST', '/admin/venues', { name: 'Κτήμα προβολής', license: { type: 'seasonal' } }, OWN)).d;
    const VW = (await call('POST', '/venues/' + VV.id + '/weddings', { label: 'Γάμος προβολής', date: day(5) }, { 'X-Venue-Key': VV.key })).d;
    patchRaw('plan:' + VW.planId, o => { o.plan = plan(); });
    r = await call('GET', '/plans/' + VW.planId, undefined, { 'X-View-Key': raw('plan:' + VW.planId).readKey });
    ok(r.status === 200 && spills(r.d.plan).length === 0 && r.d.plan.guests.g_eleni.name === 'Ελένη Δοκιμάκη', 'view link: a venue’s event too', spills(r.d.plan));
    ok((await call('GET', '/plans/' + VW.planId, undefined, { 'X-Venue-Key': VV.key })).d.plan.guests.g_cut.status === 'cut', 'view link: the venue itself still sees everything');

    // ---- the finder: a guest marked «ακυρώθηκε» is not answered ----
    patchRaw('plan:' + C.id, o => { o.weddingDate = day(3); o.lockedAt = null; o.plan = plan(); });
    const K = (await call('PUT', '/plans/' + C.id + '/find', { on: true }, HW)).d.find.key;
    const look = q => call('POST', '/find', { token: K, q });
    r = await look('ακυρωμ');
    ok(r.status === 200 && r.d.matches.length === 0, 'finder: a cancelled guest holding a seat gets no line', r.d.matches);
    ok((await look('χωρισθεση')).d.matches.length === 0, 'finder: a cancelled guest without a seat neither');
    r = await look('νικος');
    ok(r.d.matches.length === 1 && r.d.matches[0].name === 'Νίκος Βέβαιος' && r.d.matches[0].table === 'Τραπέζι Β', 'finder: the others of the same first name are still answered', r.d.matches);
    ok((await look('ισως')).d.matches.length === 1, 'finder: a «πιθανή» guest is answered like anyone else');
    r = await call('POST', '/admin/find-test', { token: K, q: 'ακυρωμ' }, OWN);
    ok(r.status === 200 && JSON.stringify(r.d).includes('no_match'), 'finder: the owner’s tester sees what a guest sees', r.d);
    patchRaw('plan:' + C.id, o => { for (let i = 0; i < 6; i++) o.plan.guests['g_x' + i] = { name: 'Πλήθος Ένας ' + i, status: 'cut' };
      for (let i = 0; i < 5; i++) o.plan.guests['g_y' + i] = { name: 'Πλήθος Δύο ' + i }; });
    r = await look('πληθος');
    ok(r.d.matches && r.d.matches.length === 5 && !r.d.tooMany, 'finder: the cancelled do not count towards «too many»', r.d);
  } finally {
    env.PDF = pdf0; if (!pdf0) delete env.PDF;
    m.clear(); for (const [k, v] of saved) m.set(k, v);
  }
}

// ---------- 33. the two ways for guests, as the planner and the guest page word and wire them (source text: the suite never runs them) ----------
{
  const fs = await import('node:fs');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const src = read('planner.src.html'), tz = read('trapezi.html');
  const a = src.indexOf('const T_ALL='), b = src.indexOf('const T=T_ALL[LANG]');
  const T_ALL = new Function('return (' + src.slice(a + 'const T_ALL='.length, b).trim().replace(/;$/, '') + ')')();
  const LANGS = ['el', 'en', 'de'], KINDS = ['', 'b_', 'p_', 'c_'];
  ok(LANGS.every(l => KINDS.every(p => (T_ALL[l][p + 'findMsg'] || '').includes('{url}'))) && LANGS.every(l => T_ALL[l].findMsgL && T_ALL[l].findMsgCopy),
    'finder message: a ready message with the link, for every kind, in el, en and de');
  ok(LANGS.every(l => new Set(KINDS.map(p => T_ALL[l][p + 'findMsg'])).size === 4), 'finder message: each kind has its own words');
  ok(/id="findMsgIn" readonly[^>]*>\$\{escapeHtml\(tr\("findMsg",\{url:findUrl\(f\.key\)\}\)\)\}/.test(src) && src.includes('copyText($("findMsgIn"))') && /if\(!after\) h\+=`<div class="mhint"/.test(src),
    'finder message: the panel shows it next to the link and copies it, not after the event');
  const link = { el: /σύνδεσμο/, en: /link/i, de: /Link/ };
  const WHERE = ['findWhat', 'findNoDate', 'b_findNoDate', 'p_findNoDate', 'c_findNoDate', 'findRotHint', 'findRotConfirm', 'findAfter', 'b_findAfter', 'p_findAfter', 'c_findAfter', 'findLockedMsg', 'b_findLockedMsg', 'p_findLockedMsg', 'c_findLockedMsg'];
  ok(LANGS.every(l => WHERE.every(k => link[l].test(T_ALL[l][k]))) && !LANGS.some(l => /QR/.test(T_ALL[l].mFind)), 'finder panel: it speaks of the link as well as the QR',
    LANGS.map(l => WHERE.filter(k => !link[l].test(T_ALL[l][k]))));
  ok(T_ALL.el.findSees.includes('«ακυρώθηκε»') && T_ALL.en.findSees.includes('cancelled') && T_ALL.de.findSees.includes('abgesagt'), 'finder panel: it says a cancelled guest is not found');
  ok((tz.match(/noTokSub: "[^"]*(σύνδεσμο|link|Link)[^"]*"/g) || []).length === 3 && (tz.match(/goneSub: "[^"]*(σύνδεσμο|link|Link)[^"]*"/g) || []).length === 3,
    'guest page: with no token, or a link that no longer works, it speaks of the link in el, en and de');
  // ---- a view link's copy of a plan is names and seats; the planner must neither save it back nor offer what it lacks ----
  ok(/const partial=role!=="local" && seatsCopy\(\);/.test(src) && /ro:locked\|\|gone\|\|waitRo\|\|role==="viewer"\|\|partial\}/.test(src),
    'view copy: whoever still holds it edits nothing until the whole plan is here');
  ok(/\(force \|\| otherCopy\(d\) \|\| !cur\.cloudUpdated/.test(src) && /d\.updated>cur\.cloudUpdated\|\|otherCopy\(d\)\)/.test(src), 'view copy: the server’s plan replaces it whatever the times say (and the other way round)');
  ok(/delete s\._seatsOnly/.test(src) && /delete src\._seatsOnly/.test(src), 'view copy: an import is an ordinary plan');
  ok(/const seatsOnly=ACCESS\.role==="viewer", NEEDS_MORE=\["alphainv","parties","vendors","timeline"\];/.test(src), 'view copy: no sheet for what it does not hold');
  ok((src.match(/const bare=ACCESS\.role==="viewer";/g) || []).length >= 2 && /const keep=ACCESS\.role==="viewer"\?\[0,4\]:\[0,1,2,3,4\];/.test(src), 'view copy: its CSV, Excel and A–Z lists carry names and tables only');
  // ---- ☁ «For your guests»: the two ways in one place ----
  ok(LANGS.every(l => ['cGuestsHead', 'cWayAll', 'cWayAllSee', 'cWayOwn', 'cWayOwnSee', 'cWayOff'].every(k => T_ALL[l][k]) && !T_ALL[l].cViewLink && !T_ALL[l].cCopyView),
    '☁ guests: the block has its words in el, en and de, and the old view-link row is gone');
  ok(/if\(!cur\.support && viewLink\) ways\.push\(/.test(src) && /if\(!cur\.support && findMenuOk\(\)\) ways\.push\(/.test(src) && /id="cloudFind"/.test(src) && /cf\.onclick=\(\)=>\{ \$\("cloudModal"\)\.classList\.remove\("open"\); openFind\(\); \}/.test(src),
    '☁ guests: two ways side by side, the own-table one only for who may use the finder, and it opens the finder’s own panel');
  ok(LANGS.every(l => ['tFindOn', 'tFindOff', 'tFindRotated'].every(k => link[l].test(T_ALL[l][k]))), 'finder messages: switched on, off or renewed, they speak of the link too',
    LANGS.map(l => ['tFindOn', 'tFindOff', 'tFindRotated'].map(k => T_ALL[l][k])));
  // ---- «Replace» from a leaner file says what it would erase; a view link’s copy gives a file of names and seats ----
  {
    const grab = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) return ''; let d = 0, j = src.indexOf('{', i); for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; } return src.slice(i, j + 1); };
    const rich = () => ({ guests: { a: { name: 'Α', note: 'χ', status: 'probable', groupId: 'g1', partyId: 'p1' }, b: { name: 'Β', status: 'cut', groupId: 'g1' }, c: { name: 'Γ', status: 'confirmed' } },
      groups: [{ id: 'g1', name: 'Φίλοι' }], parties: [{ id: 'p1', name: 'Π' }], vendors: [{ id: 'v1' }], timeline: [{ id: 't1' }, { id: 't2' }] });
    const lean = { guests: { a: { name: 'Α' }, c: { name: 'Γ' } } };
    const losses = (state, file, mode) => { const f = grab('importLosses'); return f ? new Function('state', 'tr', f + '; return importLosses;')(state, k => k)(file, mode) : null; };
    ok(JSON.stringify(losses(rich(), lean, 'replaceSeating')) === '["impNotes: 1","impMarks: 2","impInv: 1","impGroups: 2"]', 'replace import: a file of names and seats lists every note, mark, invitation and group it would erase', losses(rich(), lean, 'replaceSeating'));
    ok(JSON.stringify(losses(rich(), lean, 'replaceAll')) === '["impNotes: 1","impMarks: 2","impInv: 1","impGroups: 2","impVendors: 1","impProgramme: 2"]', 'replace import: «Replace all» names the partners and the programme too', losses(rich(), lean, 'replaceAll'));
    ok(JSON.stringify(losses(rich(), rich(), 'replaceAll')) === '[]', 'replace import: a file that holds as much asks the plain question', losses(rich(), rich(), 'replaceAll'));
    ok(/const lost=importLosses\(s, mode\)/.test(src) && /tr\("importConfirmLoss",\{list:lost\.join\(" · "\)\}\)/.test(src)
      && LANGS.every(l => (T_ALL[l].importConfirmLoss || '').includes('{list}') && ['impNotes', 'impMarks', 'impInv', 'impGroups', 'impVendors', 'impProgramme', 'c_impVendors'].every(k => T_ALL[l][k])),
      'replace import: the planner asks with those numbers, in el, en and de');
    const own = p => { const f = grab('ownPlan'); return f ? new Function(f + '; return ownPlan;')()(p) : null; };
    const o = own({ _seatsOnly: true, groups: [{ id: 'g1', color: '#fff' }], guests: { a: { name: 'Α', groupId: 'g1' } }, tables: [] });
    ok(!!o && !('_seatsOnly' in o) && o.groups.length === 0 && o.guests.a.groupId === null && o.guests.a.name === 'Α', 'view copy: a file or a duplicate of it keeps names and seats, no nameless groups', o);
    const kept = own({ groups: [{ id: 'g1', name: 'Φίλοι' }], guests: { a: { name: 'Α', groupId: 'g1' } } });
    ok(!!kept && kept.groups.length === 1 && kept.guests.a.groupId === 'g1', 'view copy: an ordinary plan is copied as it is', kept);
    ok(/\{\.\.\.ownPlan\(state\), _profileName/.test(src) && /const copy=ownPlan\(JSON\.parse\(JSON\.stringify\(state\)\)\)/.test(src), 'view copy: the saved file and the duplicate are made that way');
    ok(/box\.hidden=seatsCopy\(\);/.test(src) && /#groupList\[hidden\]\{ display:none; \}/.test(src) && /guestGroup\(gid\)\?\.name/.test(src), 'view copy: no list of nameless groups on its screen, no stray dot on a seat');
  }
}

// ---------- 34. «Βρείτε το τραπέζι σας» on the Amelie invitation: the planner's tick, the guest page, the host, the legal pages ----------
{
  const fs = await import('node:fs');
  const read = f => fs.readFileSync(path.join(root, f), 'utf8');
  const src = read('planner.src.html'), tz = read('trapezi.html'), srv = read('server/server.mjs'), wk = read('wedding-sync-worker.js');
  const a = src.indexOf('const T_ALL='), b = src.indexOf('const T=T_ALL[LANG]');
  const T_ALL = new Function('return (' + src.slice(a + 'const T_ALL='.length, b).trim().replace(/;$/, '') + ')')();
  const LANGS = ['el', 'en', 'de'], KINDS = ['', 'b_', 'p_', 'c_'];
  const grab = (text, name) => { const i = text.indexOf('function ' + name + '('); if (i < 0) return ''; let d = 0, j = text.indexOf('{', i); for (; j < text.length; j++) { if (text[j] === '{') d++; else if (text[j] === '}' && --d === 0) break; } return text.slice(i, j + 1); };

  // ---- the words ----
  ok(LANGS.every(l => ['findAme', 'findAmeSending', 'findAmeSent', 'findAmePending', 'findAmeRefused', 'findAmeRetry', 'findAmeWaiting', 'findAmeRemoving'].every(k => T_ALL[l][k]) && KINDS.every(p => T_ALL[l][p + 'findAmeHint'])),
    'amelie tick: its words in el, en and de, the hint for every kind');
  ok(LANGS.every(l => new Set(KINDS.map(p => T_ALL[l][p + 'findAmeHint'])).size === 4)
    && KINDS.every(p => T_ALL.el[p + 'findAmeHint'].includes('μόνο ο σύνδεσμος') && T_ALL.en[p + 'findAmeHint'].includes('Only the link') && T_ALL.de[p + 'findAmeHint'].includes('nur der Link')),
    'amelie tick: each kind names its own day, and every hint says only the link goes');
  const note = new Function('return ' + (src.match(/const AME_TABLE_NOTE=(\{[^}]*\});/) || [0, '{}'])[1])();
  const said = [...grab(wk, 'amelieTableOut').matchAll(/"([a-z]+)"/g)].map(m => m[1]);
  ok(said.length === 6 && said.every(s => s === 'off' || note[s]) && ['sending', ...said.filter(s => s !== 'off')].every(s => LANGS.every(l => T_ALL[l][note[s]])),
    'amelie tick: every state the server can answer has its line', [said, note]);

  // ---- the planner's logic, run with stand-ins for the page ----
  const ameNorm = new Function(grab(src, 'ameTime') + grab(src, 'ameNorm') + '; return ameNorm;')();
  const kept = ameNorm({ connected: true, canTable: true, table: { on: true, state: 'sent', sent: 'https://takeaseat.gr/trapezi.html#x' } });
  ok(kept.canTable === true && JSON.stringify(kept.table) === '{"on":true,"state":"sent"}' && ameNorm({ connected: true }).table === null && /canTable:!!d\.canTable/.test(src),
    'amelie tick: the planner keeps whether Amelie can take it, and the tick — nothing else', kept);
  const html = (amelie, on, ro = false) => new Function('currentProfile', 'ACCESS', 'tr', 'escapeHtml', 'AME_TABLE_NOTE', grab(src, 'findAmeHtml') + '; return findAmeHtml;')(() => ({ amelie }), { ro }, k => k, s => s, note)(on);
  const A = (table, more) => ({ connected: true, dead: false, canTable: true, table, ...more }), off = { on: false, state: 'off' };
  ok(html(A(off), true).includes('id="findAme"') && !html(A(off), false) && !html(A(off, { canTable: false }), true) && !html(A(off, { dead: true }), true) && !html(A(off, { connected: false }), true) && !html(A(off), true, true),
    'amelie tick: offered while the finder is on, to an Amelie that can take the link, on a plan that may be written');
  ok(html(A({ on: true, state: 'waiting' }), false, true).includes(' checked') && html(A({ on: true, state: 'waiting' }), false).includes('findAmeWaiting'),
    'amelie tick: a ticked box stays on screen with the finder off or the plan read only, so it can be unticked');
  ok(html(A({ on: true, state: 'refused' }), true).includes('id="findAmeRetry"') && !html(A({ on: true, state: 'sent' }), true).includes('findAmeRetry'), 'amelie tick: «try again» only when Amelie refused the link');
  const follow = (table, finderOn) => { const cur = { amelie: { table } }, timers = []; new Function('currentProfile', 'refreshAccess', '$', 'renderFindBody', 'setTimeout', grab(src, 'findAmeFollow') + '; return findAmeFollow;')(() => cur, () => Promise.resolve(), () => ({ classList: { contains: () => false } }), () => {}, (f, ms) => timers.push(ms))(cur, finderOn); return [table.state, timers.join('+')]; };
  const f1 = follow({ on: true, state: 'sent' }, true), f2 = follow({ on: true, state: 'sent' }, false), f3 = follow({ on: false, state: 'off' }, true);
  ok(f1.join() === 'sending,3000+12000' && f2[0] === 'waiting' && f3.join() === 'off,' && /cur\.find=\{\.\.\.d\.find\}; findAmeFollow\(cur, findIsOn\(\)\);/.test(src),
    'amelie tick: a switch or a new code says it is on its way, then reads what became of it', [f1, f2, f3]);
  const put = async answer => {
    const cur = { cloudId: 'p1', amelie: { connected: true, table: { on: false, state: 'off' } } }, calls = [], toasts = []; let reread = 0;
    const run = new Function('currentProfile', '$', 'fetch', 'planPath', 'authHeaders', 'ameNorm', 'saveProfilesIdx', 'renderFindBody', 'toast', 'tr', 'ameClock', 'refreshAccess', 'async ' + grab(src, 'findAmePut') + '; return findAmePut;')(
      () => cur, () => null, async (url, o) => { calls.push([o.method, url, o.body]); if (!answer) throw new Error('offline'); return { ok: answer.status === 200, status: answer.status, json: async () => answer.body }; },
      id => '/plans/' + id, () => ({}), ameNorm, () => {}, () => {}, m => toasts.push(m), k => k, () => '', async () => { reread++; });
    await run(true);
    return { calls, toasts, reread, amelie: cur.amelie };
  };
  const good = await put({ status: 200, body: { amelie: { connected: true, canTable: true, table: { on: true, state: 'sent' } } } });
  ok(good.calls.length === 1 && good.calls[0].join() === 'PUT,/plans/p1/amelie/table,{"on":true}' && good.amelie.table.state === 'sent' && !good.toasts.length,
    'amelie tick: the tick is a PUT {on}; the answer is what the panel shows', good);
  const outcomes = [];
  for (const x of [{ status: 429, body: { error: 'amelie_busy' } }, { status: 412, body: { error: 'not_connected' } }, { status: 404, body: { error: 'amelie_gone' } }, { status: 409, body: { error: 'not_writable' } }, { status: 409, body: { error: 'table_unsupported' } }, null]) {
    const r = await put(x); outcomes.push(r.toasts.join() + (r.reread ? '+reread' : ''));
  }
  ok(outcomes.join() === 'ameBusy,ameNotConn+reread,ameGone+reread,ameNoRight+reread,accFail+reread,ameDown', 'amelie tick: every refusal says what happened, and the panel follows what the server says', outcomes);
  ok(/const ame=findAmeHtml\(on\);/.test(src) && /\+ame;/.test(src) && /\} else h\+=ame;/.test(src) && /\$\("findAme"\); if\(am\) am\.onchange=\(\)=>findAmePut\(am\.checked\);/.test(src) && /\$\("findAmeRetry"\); if\(ar\) ar\.onclick=\(\)=>findAmePut\(true\);/.test(src),
    'amelie tick: it sits under the finder link, or alone while the finder is off, and both controls are wired');

  // ---- the guest page: the invitation's language, and a household on more than one table ----
  const at = tz.indexOf('var LANG = (function () {'), end = tz.indexOf('})();', at);
  const langFor = (search, phone) => new Function('location', 'navigator', tz.slice(at, end + 5) + ' return LANG;')({ search }, { languages: [phone] });
  const langs = [langFor('?lang=en', 'el-GR'), langFor('?lang=de', 'el'), langFor('?x=1&lang=el', 'en-US'), langFor('?lang=fr', 'de-DE'), langFor('?lang=enx', 'de'), langFor('', 'en-GB'), langFor('', 'fr-FR')];
  ok(langs.join() === 'en,de,el,de,de,en,el' && /history\.replaceState\(null, "", location\.pathname \+ location\.search\)/.test(tz),
    'guest page: ?lang=el|en|de wins over the phone’s language, anything else leaves it to the phone, and taking the code out of the address keeps it', langs);
  const fake = (tag, cls, text) => { const x = { cls: cls || '', text: text == null ? '' : String(text), kids: [], classList: { add: c => { x.cls += ' ' + c; } }, appendChild: k => x.kids.push(k) }; return x; };
  const card = new Function('el', 'T', 'fold', [grab(tz, 'needsWord'), grab(tz, 'tableBlock'), (tz.match(/var tablesOf = [^\n]*\n/) || [''])[0], grab(tz, 'hitCard'), 'return hitCard;'].join('\n'))(
    fake, () => ({ table: 'Τραπέζι', noSeat: 'x', noSeatSub: 'y' }), s => s.toLowerCase());
  const blocks = c => c.kids.filter(k => k.cls === 'tbl').map(k => k.kids[k.kids.length - 1].text);
  const one = card({ name: 'Ν', table: '7' }), many = card({ name: 'Ν', table: '7, 10', tables: ['7', '10'] }), none = card({ name: 'Ν', table: null });
  ok(blocks(one).join() === '7' && !one.cls.includes('split') && blocks(many).join() === '7,10' && many.cls.includes('split') && !blocks(none).length,
    'guest page: a household on two tables gets a block for each; one table looks as before', [blocks(one), blocks(many), blocks(none)]);
  ok((tz.match(/tablesShort: "/g) || []).length === 3 && /t\.tablesShort \+ " " \+ list\.join\(",\\u00a0"\)/.test(tz), 'guest page: in the list of names, two tables read «Τραπέζια 7, 10», in el, en and de');

  // ---- the host: the tick shares the pull's per-address limit and runs beside the queue (nobody's save waits on amelie.gr) ----
  const [, pullRe, tableRe] = srv.match(/const AMELIE_PULL = (\/.*?\$\/), AMELIE_TABLE = (\/.*?\$\/);/) || [];
  const isAmelie = new Function('req', 'canon', 'AMELIE_PULL', 'AMELIE_TABLE', 'return ' + (srv.match(/const isAmelieCall = (.*);/) || [0, 'false'])[1] + ';');
  const calls = [['POST', '/plans/x/amelie/pull'], ['PUT', '/plans/x/amelie/table'], ['GET', '/plans/x/amelie/pull'], ['PUT', '/plans/x/amelie'], ['DELETE', '/plans/x/amelie'], ['PUT', '/plans/x/find']]
    .map(([method, p]) => !!(pullRe && tableRe) && isAmelie({ method }, p, new Function('return ' + pullRe)(), new Function('return ' + tableRe)()));
  ok(calls.join() === 'true,true,false,false,false,false' && /isAmelieCall && !rateOk\(clientIp\(req\) \+ ':amelie', 12, 60000\)/.test(srv) && /isAmelieCall \? await worker\.fetch\(request, env\) : await serial\(/.test(srv),
    'host: the tick and the pull share 12 calls a minute per address and run beside the queue; nothing else does', calls);

  // ---- the legal pages say what happens ----
  const pv = read('privacy.html'), dp = read('dpa.html');
  ok(/<b>Κουμπί στην πρόσκληση της Amelie\.<\/b>[^\n]*<b>μόνο τον σύνδεσμο<\/b>/.test(pv) && /<b>A button on the Amelie invitation\.<\/b>[^\n]*<b>only the link<\/b>/.test(pv)
    && !/δεν της στέλνουμε κανένα δεδομένο του σχεδίου|send Amelie no data from the plan/.test(pv) && /«\(συνοδός 1\)»/.test(pv),
    'privacy.html: with the tick only the link goes to Amelie, and a household is one line, in Greek and English');
  ok(/«Βρες το τραπέζι σου» και Amelie\.<\/b>[^\n]*<b>μόνο τον σύνδεσμο<\/b>/.test(dp) && /«Find your table» and Amelie\.<\/b>[^\n]*<b>only the link<\/b>/.test(dp)
    && /το πολύ πέντε/.test(dp) && /at most five/.test(dp) && /\bFIND_MAX = 5,/.test(wk),
    'dpa.html: what a guest sees on the finder page (at most five names, as the server does), and only the link goes to Amelie, in both languages');
}

// ============================================================
//  «Μηνύματα στους καλεσμένους»: who was told which table (state.told)
// ============================================================
{
  const fs = await import('node:fs');
  const src = fs.readFileSync(path.join(root, 'planner.src.html'), 'utf8').replace(/\r\n/g, '\n');
  const grab = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) return ''; return src.slice(i, src.indexOf('\n}', i) + 2); };
  const line = name => (new RegExp('function ' + name + '\\([^\\n]*').exec(src) || [''])[0];
  const tellStatus = new Function(grab('tellStatus') + '; return tellStatus;')();
  const st = (...rows) => tellStatus(rows.map(([now, was]) => ({ now, was })));
  ok(st(['7', null], ['7', null]) === 'todo' && st(['7', '7'], ['7', '7']) === 'done' && st(['7', '7'], ['7', null]) === 'todo', 'messages: told only when every member was told the table they have');
  ok(st(['9', '7'], ['7', '7']) === 'changed' && st([null, '7']) === 'changed' && st(['9', '7'], [null, null]) === 'changed', 'messages: another table, or none any more, is a change, whatever the others are');
  ok(st([null, null], ['7', '7']) === 'wait' && st(['', null]) === 'wait', 'messages: no message while somebody has no seat, or the table no name');

  // ---- the words, run on the real functions ----
  const da = src.indexOf('const T_ALL='), db = src.indexOf('const T=T_ALL[LANG]');
  const T_ALL = new Function('return (' + src.slice(da + 'const T_ALL='.length, db).trim().replace(/;$/, '') + ')')();
  const words = (lang, pfx) => (k, v) => { let s = T_ALL[lang][pfx + k] ?? T_ALL[lang][k]; for (const x in v || {}) s = s.split('{' + x + '}').join(v[x]); return s; };
  const kit = (lang, pfx) => new Function('tr', line('cardTableText') + '\n' + (/const tellSaid=[^\n]*/.exec(src) || [''])[0] + '\n' + line('tellTables') + '\n' + grab('tellMoves') + '\n' + grab('tellText') + '\nreturn { tellText, tellMoves };')(words(lang, pfx));
  const g = kit('el', '');
  const one = [{ name: 'Νίκος', now: '7', was: null }, { name: 'Μαρία', now: '7', was: null }];
  ok(g.tellText({ st: 'todo', rows: one }) === 'Καλησπέρα! Το τραπέζι σας στον γάμο μας: Τραπέζι 7.\nΣας περιμένουμε με χαρά!', 'messages: one table, one sentence', g.tellText({ st: 'todo', rows: one }));
  const two = [{ name: 'Νίκος', now: '4', was: null }, { name: 'Ελένη', now: 'Ελιά', was: null }, { name: 'Μαρία', now: '4', was: null }];
  ok(g.tellText({ st: 'todo', rows: two }).includes('\nΝίκος, Μαρία: Τραπέζι 4\nΕλένη: Ελιά\n'), 'messages: a household at two tables gets a line for each', g.tellText({ st: 'todo', rows: two }));
  const moved = [{ name: 'Νίκος', now: '9', was: '7' }];
  ok(g.tellText({ st: 'changed', rows: moved }).includes('είναι πλέον το «Τραπέζι 9»') && g.tellMoves(moved).join() === 'Τραπέζι 7 → Τραπέζι 9' && g.tellMoves([{ name: 'Α', now: null, was: '7' }, { name: 'Β', now: '7', was: '7' }]).join() === 'Α: Τραπέζι 7 → χωρίς θέση', 'messages: a change says the new table, and names only whoever moved');
  const keys = Object.keys(T_ALL.el).filter(k => /^([bpc]_)?(tm[A-Z]|tTm|mTell$|impTold$)/.test(k));
  ok(keys.length > 30 && ['en', 'de'].every(l => keys.every(k => typeof T_ALL[l][k] === 'string' && T_ALL[l][k])), 'messages: every word exists in el, en and de', ['en', 'de'].map(l => keys.filter(k => !T_ALL[l][k])));
  ok(['el', 'en', 'de'].every(l => ['', 'b_', 'p_', 'c_'].every(p => { const t = kit(l, p).tellText({ st: 'todo', rows: one }); return t.includes(T_ALL[l][p + 'tmAt']) && !/[{}]/.test(t); })), 'messages: each kind of event says its own place, with nothing left unfilled');

  // ---- where the marks go and where they never go ----
  const own = new Function(grab('ownPlan') + '; return ownPlan;')();
  ok(!('told' in own({ told: { a: { t: '7', at: 1 } }, guests: {}, groups: [] })) && /delete s\._seatsOnly; delete s\.told;/.test(src) && /delete src\._seatsOnly; delete src\.told;/.test(src), 'messages: a duplicate, a file and an import carry no marks');
  const undoOf = st0 => new Function('state', grab('keepTold') + '; return keepTold;')(st0);
  ok(JSON.parse(undoOf({ told: { a: { t: '9' } } })('{"told":{"a":{"t":"7"}}}')).told.a.t === '9' && undoOf({})('{"told":{"a":{"t":"7"}}}') === '{"told":{"a":{"t":"7"}}}' && /const j=keepTold\(undoStack\.pop\(\)\)/.test(src), 'messages: ↶ never takes a mark back, and undoing a reset brings the marks back');
  const back = JSON.parse(undoOf({ guests: { b: {} }, told: {} })('{"told":{"a":{"t":"7"},"b":{"t":"8"}}}')).told;
  ok(back.a && back.a.t === '7' && !back.b, 'messages: a deleted guest who comes back brings their mark; a mark taken off by hand stays off', back);
  ok(/&&!tellEdited\(\)\) renderTell\(\)/.test(src), 'messages: a redraw never replaces words the couple typed into the message');
  ok(/function tellOk\(\)\{ return !ACCESS\.ro && !ACCESS\.template && \(ACCESS\.role==="couple"\|\|ACCESS\.role==="local"\|\|CO_OWNER\); \}/.test(src), 'messages: for the couple and a company at its own event; not a venue, support, a view link or after the event');

  const told = { g1: { t: 'ΕΙΠΩΜΕΝΟ-ΤΡΑΠΕΖΙ', at: 5 } };
  const plan = over => layout({ guests: { g1: { name: 'Α' }, g2: { name: 'Β' } }, ...over });
  const C = (await call('POST', '/plans', { name: 'Δοκιμή μηνυμάτων', plan: plan({}) }, OWN)).d, HW = { 'X-Edit-Key': C.editKey };
  let r = await call('PUT', '/plans/' + C.id, { plan: plan({ told }) }, HW);
  ok(r.status === 200 && raw('plan:' + C.id).plan.told.g1.t === 'ΕΙΠΩΜΕΝΟ-ΤΡΑΠΕΖΙ', 'messages: the marks are saved with the plan', r.d);
  r = await call('GET', '/plans/' + C.id, undefined, { 'X-View-Key': C.readKey });
  ok(r.status === 200 && !JSON.stringify(r.d).includes('ΕΙΠΩΜΕΝΟ') && !('told' in r.d.plan), 'messages: a view link never gets them', r.d);
  // an older version comes back; what the guests were told since does not go back with it
  const later = { g1: { t: '9', at: 9 } };
  await call('PUT', '/plans/' + C.id, { plan: plan({ told: later }) }, HW);
  const vs = (await call('GET', '/plans/' + C.id + '/history', undefined, HW)).d.versions;
  const old = raw('hist:' + C.id).find(v => v.plan.told && v.plan.told.g1.t === 'ΕΙΠΩΜΕΝΟ-ΤΡΑΠΕΖΙ') || raw('hist:' + C.id)[0];
  r = await call('POST', '/plans/' + C.id + '/restore', { updated: old.updated }, HW);
  ok(vs.length > 0 && r.status === 200 && r.d.plan.told.g1.t === '9' && raw('plan:' + C.id).plan.told.g1.t === '9', 'messages: an older version keeps today’s marks', r.d.plan && r.d.plan.told);
  // copied to another event, with or without the people
  {
    const id = (await call('POST', '/admin/venues', { name: 'Εταιρεία μηνυμάτων', custType: 'company', afm: '999000006', email: '', contact: '', license: { type: 'per_wedding', quota: 3 } }, OWN)).d.id, HC = { 'X-Venue-Key': raw('venue:' + id).venueKey || raw('venue:' + id).key };
    await call('POST', '/venues/' + id + '/agreement', { accept: true }, HC);
    await call('POST', '/admin/venues/' + id + '/events', {}, OWN);
    const E = (await call('POST', '/venues/' + id + '/weddings', { label: 'Α', date: athensDay(60) }, HC)).d;
    patchRaw('plan:' + E.planId, o => { o.plan = plan({ told }); });
    const F = await call('POST', '/venues/' + id + '/weddings', { label: 'Β', date: athensDay(90), fromPlanId: E.planId, people: true }, HC);
    const copy = F.d.planId && raw('plan:' + F.d.planId).plan;
    ok(!!copy && copy.guests.g1.name === 'Α' && !('told' in copy), 'messages: a new event started from an old one, people included, has no marks', F.d);
  }
}

console.log(`\nall ${n} checks passed`);
