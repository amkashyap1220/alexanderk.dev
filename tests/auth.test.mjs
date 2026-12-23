// Tests for the PIN and private section in worker/auth.js and worker/guesses.js (run with: node --test tests/)
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";
import { handleAuth } from "../worker/auth.js";
import { Guesses } from "../worker/guesses.js";

const SITE = "https://alexanderk.dev";

// A fake Cloudflare environment: secrets, a rate limiter, and static files that echo their path
const KEY = "k".repeat(44);
function env({ code = "1234", key = KEY, allow = true, allowAll = true, stored = new Map() } = {}) {
  const served = [];
  const keys = [];
  const passed = [];
  const guesses = new Guesses({ storage: { get: async (k) => structuredClone(stored.get(k)), put: async (k, v) => void stored.set(k, structuredClone(v)) } });
  return {
    UNLOCK_CODE: code,
    SESSION_KEY: key,
    GUESSES: { idFromName: (name) => name, get: () => ({ fetch: (url, init) => guesses.fetch(new Request(url, init)) }) },
    JOB_AGENT: { fetch: async (req) => (passed.push(req), new Response("jobs " + new URL(req.url).pathname)) },
    passed,
    stored,
    UNLOCK_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: allow }) },
    UNLOCK_GLOBAL: { limit: async ({ key }) => (keys.push(key), { success: allowAll }) },
    keys,
    ASSETS: { fetch: async (req) => { const p = new URL(req.url).pathname; served.push(p); return new Response("file " + p); } },
    served,
  };
}

const get = (path, cookie) => new Request(SITE + path, { headers: cookie ? { Cookie: cookie } : {} });
const post = (path, fields, cookie) => new Request(SITE + path, {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookie } : {}) },
  body: new URLSearchParams(fields),
});
const cookies = (res) => res.headers.getSetCookie();
const cookieFrom = (res) => (cookies(res).find((c) => c.startsWith("session=")) || "").split(";")[0];

async function logIn(e, next = "/private/") {
  const res = await handleAuth(post("/unlock", { code: "1234", next }), e);
  return cookieFrom(res);
}

test("private pages redirect to the unlock page without sending the file", async () => {
  const e = env();
  const res = await handleAuth(get("/private/notes.html"), e);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("Location"), "/unlock?next=%2Fprivate%2Fnotes.html");
  assert.deepEqual(e.served, []);
});

test("the right code sets a secure session cookie and goes on to the page", async () => {
  const e = env();
  const res = await handleAuth(post("/unlock", { code: "1234", next: "/private/notes.html" }), e);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("Location"), "/private/notes.html");
  const [sessionCookie, hintCookie] = cookies(res);
  assert.match(sessionCookie, /^session=\d+\.[\w-]+; Path=\/; HttpOnly; Secure; SameSite=Lax$/);   // no Max-Age: it goes when the browser closes
  // the display hint for the Private tab: readable by scripts, so NOT HttpOnly
  assert.equal(hintCookie, "signed_in=1; Path=/; Secure; SameSite=Lax");
});

test("unlocked, private pages are served and never cached", async () => {
  const e = env();
  const cookie = await logIn(e);
  const res = await handleAuth(get("/private/", cookie), e);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "file /private/");
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
});

test("a wrong code doesn't unlock", async () => {
  for (const fields of [{ code: "1243" }, { code: "12345" }, { code: "" }, {}]) {
    const res = await handleAuth(post("/unlock", { next: "/private/", ...fields }), env());
    assert.equal(res.headers.get("Location"), "/unlock?next=%2Fprivate%2F&error=wrong");
    assert.deepEqual(cookies(res), []);
  }
});

test("forged, edited and expired cookies are rejected", async () => {
  const e = env();
  const [, sig] = (await logIn(e)).split(".");
  const later = Date.now() + 5 * 365 * 86400000;   // a different expiry than the real one
  for (const cookie of ["session=" + later + "." + sig, "session=" + later + ".AAAA", "session=1000." + sig, "session=junk"]) {
    const res = await handleAuth(get("/private/", cookie), e);
    assert.equal(res.status, 303, cookie);
  }
});

test("changing the PIN or the key locks existing sessions out", async () => {
  const cookie = await logIn(env());
  for (const changed of [{ code: "9876" }, { key: "x".repeat(44) }]) {
    assert.equal((await handleAuth(get("/private/", cookie), env(changed))).status, 303);
  }
});

test("once unlocked, it only ever sends you into the private section", async () => {
  for (const next of ["https://evil.example", "//evil.example", "/private/../index.html", "/repositories/", "javascript:alert(1)"]) {
    const res = await handleAuth(post("/unlock", { code: "1234", next }), env());
    assert.equal(res.headers.get("Location"), "/private/", next);
  }
});

test("too many tries, from one connection or from everyone, are turned away before the code is checked", async () => {
  for (const limits of [{ allow: false }, { allowAll: false }]) {
    const res = await handleAuth(post("/unlock", { code: "1234", next: "/private/" }), env(limits));
    assert.equal(res.headers.get("Location"), "/unlock?next=%2Fprivate%2F&error=slow");
    assert.deepEqual(cookies(res), []);
  }
});

test("every try counts against the connection's limit and the shared one", async () => {
  const e = env();
  await handleAuth(new Request(SITE + "/unlock", { method: "POST", headers: { "CF-Connecting-IP": "203.0.113.9" }, body: new URLSearchParams({ code: "0000" }) }), e);
  assert.deepEqual(e.keys, ["unlock:203.0.113.9", "unlock"]);
});

test("spaces around the code are ignored", async () => {
  const res = await handleAuth(post("/unlock", { code: " 1234 ", next: "/private/" }), env());
  assert.equal(res.headers.get("Location"), "/private/");
});

test("without both secrets set, nothing private opens", async () => {
  for (const missing of [{ code: "" }, { code: undefined }, { key: "" }, { key: "short" }]) {
    const e = env(missing);
    if ("code" in missing) e.UNLOCK_CODE = missing.code;
    assert.equal((await handleAuth(get("/private/", "session=1.x"), e)).status, 303);
    const res = await handleAuth(post("/unlock", { code: missing.code ?? "1234", next: "/private/" }), e);
    assert.equal(res.headers.get("Location"), "/unlock?next=%2Fprivate%2F&error=setup");
  }
});

test("a preview address never opens the private section, even with the right PIN or a real session", async () => {
  const e = env();
  const preview = "https://abc-alexanderk-dev.example.workers.dev";
  const res = await handleAuth(new Request(preview + "/unlock", { method: "POST", body: new URLSearchParams({ code: "1234" }) }), e);
  assert.equal(res.headers.get("Location"), "/unlock?next=%2Fprivate%2F&error=setup");
  const cookie = await logIn(e);
  assert.equal((await handleAuth(new Request(preview + "/private/jobs/", { headers: { Cookie: cookie } }), e)).status, 303);
  assert.equal((await worker.fetch(new Request(preview + "/private/jobs/api/overview", { headers: { Cookie: cookie } }), e, { waitUntil() {} })).status, 401);
  assert.equal(e.passed.length, 0);
});

test("the unlock page is served, or skipped when already unlocked", async () => {
  const e = env();
  const page = await handleAuth(get("/unlock?next=/private/notes.html"), e);
  assert.equal(await page.text(), "file /unlock");
  const cookie = await logIn(e);
  const skip = await handleAuth(get("/unlock?next=/private/notes.html", cookie), e);
  assert.equal(skip.status, 303);
  assert.equal(skip.headers.get("Location"), "/private/notes.html");
});

test("locking clears the session and hides the Private tab (the old /logout too)", async () => {
  for (const path of ["/lock", "/logout"]) {
    const res = await handleAuth(post(path, {}), env());
    assert.equal(res.headers.get("Location"), "/");
    const [s, h] = cookies(res);
    assert.match(s, /^session=; Max-Age=0; Path=\//);
    assert.match(h, /^signed_in=; Max-Age=0; Path=\//);
  }
});

test("the old login address sends you to the unlock page", async () => {
  const res = await handleAuth(get("/login?next=/private/notes.html"), env());
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("Location"), "/unlock?next=%2Fprivate%2Fnotes.html");
});

test("the Private tab hint alone opens nothing, and an expired session clears it", async () => {
  const res = await handleAuth(get("/private/fitness-tracking.html", "signed_in=1"), env());
  assert.equal(res.status, 303);
  assert.match(cookies(res)[0], /^signed_in=; Max-Age=0; Path=\//);
});

test("the rest of the site isn't affected", async () => {
  const e = env();
  assert.equal(await handleAuth(get("/repositories/"), e), null);
  const res = await worker.fetch(get("/lab/"), e, { waitUntil() {} });
  assert.equal(await res.text(), "file /lab/");
});

test("a session ends after 12 hours, however much it's used", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const e = env();
  const cookie = await logIn(e);
  t.mock.timers.tick(11 * 3600000);
  const res = await handleAuth(get("/private/fitness-tracking.html", cookie), e);
  assert.equal(res.status, 200);
  assert.deepEqual(cookies(res), []);   // not renewed
  t.mock.timers.tick(3600001);
  assert.equal((await handleAuth(get("/private/", cookie), e)).status, 303);
});

/* ---------- guessing ---------- */
const attempt = async (e, code, { ip = "203.0.113.1", cookie = "" } = {}) => {
  const res = await handleAuth(new Request(SITE + "/unlock", { method: "POST", headers: { "CF-Connecting-IP": ip, Cookie: cookie }, body: new URLSearchParams({ code }) }), e);
  return { error: new URL(res.headers.get("Location"), SITE).searchParams.get("error"), known: (cookies(res).find((c) => c.startsWith("known=")) || "").split(";")[0] };
};
const wrongFrom = async (e, ips) => { for (const ip of ips) await attempt(e, "0000", { ip }); };
const addresses = (n, from = 1) => Array.from({ length: n }, (_, i) => `198.51.100.${from + i}`);

test("one address gets 5 wrong tries a day, and then even the right PIN is refused", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const e = env();
  for (let i = 0; i < 5; i++) assert.equal((await attempt(e, "0000")).error, "wrong");
  assert.equal((await attempt(e, "1234")).error, "locked");
  assert.equal((await attempt(e, "1234", { ip: "203.0.113.2" })).error, null);
  t.mock.timers.tick(86400001);
  assert.equal((await attempt(e, "1234")).error, null);
});

test("changing address doesn't help: 10 wrong tries a day and 50 in 30 days for everyone together", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const e = env();
  for (let day = 0; day < 5; day++) {
    await wrongFrom(e, addresses(10));
    assert.equal((await attempt(e, "1234")).error, "locked", "day " + day);
    t.mock.timers.tick(86400001);
  }
  assert.equal((await attempt(e, "1234")).error, "locked", "50 in 30 days");
  t.mock.timers.tick(26 * 86400000);
  assert.equal((await attempt(e, "1234")).error, null);
});

test("many tries at once can't slip past the count", async () => {
  // Like the real storage, the object takes one request at a time between a read and its write
  const e = env();
  const one = e.GUESSES.get();
  let queue = Promise.resolve();
  e.GUESSES.get = () => ({ fetch: (...a) => (queue = queue.then(() => one.fetch(...a))) });
  const results = await Promise.all(addresses(40).map((ip) => attempt(e, "0000", { ip })));
  assert.equal(results.filter((r) => r.error === "wrong").length, 10);
});

test("a browser that has unlocked before still works when strangers have used up the tries", async () => {
  const e = env();
  const { known } = await attempt(e, "1234");
  assert.match(known, /^known=[\w-]+\.[\w-]+$/);
  await wrongFrom(e, addresses(12));
  assert.equal((await attempt(e, "1234")).error, "locked");
  assert.equal((await attempt(e, "1234", { cookie: "known=made-up.AAAA" })).error, "locked");
  assert.equal((await attempt(e, "1234", { cookie: known })).error, null);
  // It has a limit of its own, and opens nothing by itself
  for (let i = 0; i < 10; i++) assert.equal((await attempt(e, "0000", { cookie: known })).error, "wrong");
  assert.equal((await attempt(e, "1234", { cookie: known })).error, "locked");
  assert.equal((await handleAuth(get("/private/", known.replace("known", "session")), e)).status, 303);
});

test("changing the session key clears a lock", async () => {
  const e = env();
  await wrongFrom(e, addresses(12));
  assert.equal((await attempt(env({ key: "z".repeat(44), stored: e.stored }), "1234")).error, null);
});

test("no address is stored as it is", async () => {
  const e = env();
  await attempt(e, "0000");
  assert.ok(!JSON.stringify([...e.stored]).includes("203.0.113.1"));
});

/* ---------- the job dashboard ---------- */
test("the job dashboard's Worker is only asked once unlocked, and never sees the cookies", async () => {
  const e = env();
  const ctx = { waitUntil() {} };
  assert.equal((await worker.fetch(get("/private/jobs/"), e, ctx)).headers.get("Location"), "/unlock?next=%2Fprivate%2Fjobs%2F");
  for (const path of ["/private/jobs/api/overview", "/private/api/fitness/data"]) assert.equal((await worker.fetch(get(path), e, ctx)).status, 401);
  assert.equal(e.passed.length, 0);
  const cookie = await logIn(e);
  for (const path of ["/private/jobs", "/private/jobs/", "/private/jobs/api/overview"]) {
    const res = await worker.fetch(get(path, cookie), e, ctx);
    assert.equal(await res.text(), "jobs " + path);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  }
  assert.ok(e.passed.every((r) => !r.headers.has("Cookie")));
  assert.equal(await (await worker.fetch(get("/private/jobs-other", cookie), e, ctx)).text(), "file /private/jobs-other");
});

test("unlocked without the tab hint (e.g. from before it existed), the unlock page restores it", async () => {
  const e = env();
  const cookie = await logIn(e);   // session only, no signed_in cookie sent back
  const res = await handleAuth(get("/unlock", cookie), e);
  assert.equal(res.status, 303);
  assert.deepEqual(cookies(res), ["signed_in=1; Path=/; Secure; SameSite=Lax"]);   // and doesn't make the session longer
});

