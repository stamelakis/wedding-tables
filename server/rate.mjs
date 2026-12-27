// Rate-limit bookkeeping, as pure functions so the API tests can check them without starting a server.
// Keys are `<client>:<bucket>` and the client is an IP address — which, for IPv6, contains colons of its own. Every
// split in here therefore works from the END of the key: the bucket suffix never contains a colon, an address may.
// Getting this wrong does not weaken the limiting itself (the keys stay distinct) but it does make «Πίεση στα όρια»
// report a fragment of someone's address as a bucket name, with no ceiling and so no at-80% warning — exactly in the
// case the panel exists for: 300 guests on a venue's wifi, most of them on IPv6 mobile, hitting POST /find.

// How long each bucket counts for. The housekeeping must never drop a row that is still counting
// (`:findfail` also carries the per-token rows, whose keys end in `!<hash>`).
export const RL_WINDOW = k => k.endsWith(':mail') || k.endsWith(':signup') || k.includes(':findfail') ? 3600000 : k.endsWith(':find') ? 600000 : 60000;
// What each bucket's ceiling is — kept next to the limits themselves so «Διαγνωστικά» can never show a stale number.
export const RL_LIMIT = { find: 400, findfail: 10, findtoken: 1, mail: 20, signup: 5, pdf: 10, amelie: 12, create: 20, write: 120, authfail: 60 };

// The per-token rows are `<ip>:findfail!<sha>`; everything else is `<ip>:<bucket>`.
export const rateKind = k => k.includes('!') ? 'findtoken' : (k.slice(k.lastIndexOf(':') + 1) || 'other');
export const rateClient = k => { const i = k.lastIndexOf(':'); return i > 0 ? k.slice(0, i) : k; };

// How full each bucket is right now. Counts only — never a key, never an address: the admin console has no business
// learning who is hitting a limit, only that something is.
export function ratePressure(RL, now = Date.now()) {
  const buckets = new Map(), clients = new Set();
  for (const [k, arr] of RL) {
    const live = arr.filter(t => now - t < RL_WINDOW(k)).length;
    if (!live) continue;
    const kind = rateKind(k);
    const b = buckets.get(kind) || { kind, limit: RL_LIMIT[kind] || 0, keys: 0, hits: 0, worst: 0, atLimit: 0 };
    b.keys++; b.hits += live; if (live > b.worst) b.worst = live;
    if (b.limit && live >= b.limit) b.atLimit++;
    buckets.set(kind, b);
    clients.add(rateClient(k));
  }
  const out = [...buckets.values()].sort((a, b) => (b.worst / (b.limit || 1)) - (a.worst / (a.limit || 1)));
  return { rows: RL.size, live: out.reduce((n, b) => n + b.keys, 0), clients: clients.size, buckets: out };
}

// ---- request bodies ----
// A body is held in memory until it has arrived whole, and that happens before anything checks who is asking. These
// numbers are what bounds the cost; server.mjs only applies them.
//  · BODY_MAX: the largest thing anyone sends is a plan, and the worker takes one of up to 512 KB of characters
//    (MAX_PLAN_BYTES, counted in characters; the stateless PDF route takes 600 KB). A Greek letter is two bytes on
//    the wire, so 1 MB lets through every plan that would be accepted and nothing much larger.
//  · BODY_MAX_SMALL: the routes anyone can call without a key and that only ever carry a few short fields.
//  · HEADERS_MS, REQUEST_MS: how long the headers, then the whole request, may take to arrive. A minute, not less:
//    a κτήμα is often where a phone has one bar, and an ordinary plan (under 100 KB) must still get through.
//    What keeps memory safe is the count below, so the minute only decides how long a place can be held.
//  · BODY_PER_CLIENT, BODY_OPEN_MAX: how many bodies may be on their way at once, from one address and from
//    everyone together. A body normally arrives in a moment, so people using the app never meet either number; what
//    they stop is one sender (or many) holding hundreds of half-sent megabytes open.
export const BODY_MAX = 1024 * 1024, BODY_MAX_SMALL = 16 * 1024;
export const HEADERS_MS = 15000, REQUEST_MS = 60000;
export const BODY_PER_CLIENT = 8, BODY_OPEN_MAX = 64;
const SMALL_BODY = /^\/(?:signup\/(?:venue|free)|contact|recover(?:\/(?:couple|venue))?|admin\/recover(?:\/claim)?|claim|verify|find|door(?:\/mark)?)$/;
export const bodyLimit = path => SMALL_BODY.test(path) ? BODY_MAX_SMALL : BODY_MAX;
// The count of bodies on their way. take() before the first byte is read, give() when the body is whole or the sender
// is gone. An address is a key only while it has a body open: nothing of it is kept afterwards.
export function bodyGate(perClient = BODY_PER_CLIENT, total = BODY_OPEN_MAX) {
  const open = new Map(); let all = 0;
  return {
    take(client) { const n = open.get(client) || 0; if (n >= perClient || all >= total) return false; open.set(client, n + 1); all++; return true; },
    give(client) { const n = open.get(client) || 0; if (!n) return; if (n > 1) open.set(client, n - 1); else open.delete(client); all--; },
    open: () => all, clients: () => open.size,
  };
}
