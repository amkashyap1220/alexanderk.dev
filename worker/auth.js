/* ==========================================================================
   The PIN that unlocks the private section (/private/...).

   One PIN, no usernames and no sign-up. Two Worker secrets (Settings >
   Variables and Secrets), never in the repo; without both, nothing opens:
     UNLOCK_CODE   the PIN
     SESSION_KEY   a long random value that signs the cookies

   - GET  /unlock   the unlock page (unlock.html); the lock icon in the
                    footer opens the same box in place
   - POST /unlock   checks the PIN; on success sets a signed "session" cookie
                    that goes when the browser closes, and after 12 hours at most
   - POST /lock     clears the cookie
   - /login         old address: sends you to /unlock
   - /private/...   only served with a valid session; otherwise redirects
                    to /unlock, which sends you back once it's unlocked

   The session cookie is "<expiry>.<signature>": an HMAC of the expiry, keyed
   by both secrets. The PIN alone is not enough to forge one, so a PIN can't be
   guessed by sending made-up cookies. Changing either secret locks every
   browser out. HttpOnly, so page scripts can't read it.

   Two more cookies unlock nothing by themselves:
     signed_in=1   readable by the pages, so they can show the Private tab
                   (a line of script in BaseLayout's <head>)
     known         marks a browser that has unlocked before, which gets its
                   own count of wrong tries (worker/guesses.js)

   Wrong tries are limited three ways:
     UNLOCK_LIMITER   5 tries a minute per connection
     UNLOCK_GLOBAL    10 tries a minute for everyone together (counted per
                      Cloudflare location)
     GUESSES          a few wrong tries a day, counted in one place for the
                      whole world (worker/guesses.js)
   ========================================================================== */

const HOURS = 12;           // the longest a session lasts, even if the browser stays open
const KNOWN_DAYS = 365;
const enc = new TextEncoder();

// Only on the real site (and locally). Previews of a branch have public addresses and may count wrong tries separately.
const HOSTS = ["alexanderk.dev", "localhost", "127.0.0.1"];
const configured = (env, request) => HOSTS.includes(new URL(request.url).hostname) && Boolean(env.UNLOCK_CODE && env.SESSION_KEY && env.SESSION_KEY.length >= 32 && env.GUESSES);

// Equal without leaking how much matched through timing: compare hashes, byte by byte, all the way through
async function safeEqual(a, b) {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(String(s)))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < u.length; i++) diff |= u[i] ^ v[i];
  return diff === 0;
}

// The first word of the message says what it's for, so one kind of cookie can't pass for another
async function signature(env, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(env.SESSION_KEY + "|" + env.UNLOCK_CODE),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// A signed cookie's value, if its signature is right: "<value>.<signature>"
async function signedCookie(request, env, name) {
  const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([\\w-]+)\\.([\\w-]+)`));
  return m && (await safeEqual(m[2], await signature(env, `${name}|${m[1]}`))) ? m[1] : null;
}

export async function unlocked(request, env) {
  if (!configured(env, request)) return false;
  return Number(await signedCookie(request, env, "session")) > Date.now();
}

// Counts this try, or says there are none left. Call again with right: true to take it back.
async function guess(env, who, right = false) {
  const res = await env.GUESSES.get(env.GUESSES.idFromName("all")).fetch("https://guesses/", {
    method: "POST", body: JSON.stringify({ ...who, epoch: await signature(env, "epoch"), right }),
  });
  return (await res.json()).allowed === true;
}

// Only ever send people on into the private section (never to another site)
function nextPath(value) {
  return typeof value === "string" && /^\/private(\/[\w\-./]*)?$/.test(value) && !value.includes("..") ? value : "/private/";
}

// A redirect, optionally setting cookies (each Set-Cookie must be its own header)
function redirect(to, cookies = []) {
  const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
  cookies.forEach((c) => headers.append("Set-Cookie", c));
  return new Response(null, { status: 303, headers });
}

// No Max-Age on the first two: they go when the browser closes
const hint = (on) => `signed_in=${on ? "1; " : "; Max-Age=0; "}Path=/; Secure; SameSite=Lax`;
const session = (value) => `session=${value}; ${value ? "" : "Max-Age=0; "}Path=/; HttpOnly; Secure; SameSite=Lax`;

async function newCookies(env, knownId) {
  const expires = Date.now() + HOURS * 3600000, id = knownId || crypto.randomUUID();
  return [
    session(`${expires}.${await signature(env, `session|${expires}`)}`), hint(true),
    `known=${id}.${await signature(env, `known|${id}`)}; Max-Age=${KNOWN_DAYS * 86400}; Path=/unlock; HttpOnly; Secure; SameSite=Lax`,
  ];
}

const unlockUrl = (next, error) => "/unlock?" + new URLSearchParams({ next, ...(error ? { error } : {}) });

// Private pages are never cached by browsers or shared caches, and never indexed
export function privateResponse(res) {
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "private, no-store");
  out.headers.set("X-Robots-Tag", "noindex, nofollow");
  return out;
}

const JOBS = /^\/private\/jobs(\/|$)/;
function withoutCookies(request) {
  const headers = new Headers(request.headers);
  headers.delete("Cookie");
  return new Request(request, { headers });
}

// Handles /unlock, /lock, /login and /private/...; returns null for anything else
export async function handleAuth(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/private" || path.startsWith("/private/")) {
    if (!(await unlocked(request, env))) return redirect(unlockUrl(nextPath(path)), [hint(false)]);   // expired: hide the tab too
    // The job agent is a Worker of its own (repo job-agent). It trusts this check, and has no public address.
    if (JOBS.test(path)) return privateResponse(await env.JOB_AGENT.fetch(withoutCookies(request)));
    return privateResponse(await env.ASSETS.fetch(request));
  }

  // The old login page's address, for bookmarks
  if (path === "/login" || path === "/login.html") {
    return redirect(unlockUrl(nextPath(url.searchParams.get("next"))));
  }

  if (path === "/unlock" || path === "/unlock.html") {
    const next = nextPath(url.searchParams.get("next"));
    if (request.method === "GET" || request.method === "HEAD") {
      if (await unlocked(request, env)) return redirect(next, [hint(true)]);   // also restores a missing tab hint
      return privateResponse(await env.ASSETS.fetch(new Request(new URL("/unlock", url), request)));
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });

    const form = await request.formData().catch(() => null);
    const sentNext = nextPath(form && form.get("next"));
    if (!configured(env, request)) return redirect(unlockUrl(sentNext, "setup"));

    // Per connection first, then everyone together; both before the PIN is checked
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    for (const [limiter, key] of [[env.UNLOCK_LIMITER, "unlock:" + ip], [env.UNLOCK_GLOBAL, "unlock"]]) {
      if (limiter && !(await limiter.limit({ key })).success) return redirect(unlockUrl(sentNext, "slow"));
    }

    const knownId = await signedCookie(request, env, "known");
    const who = { from: knownId ? "browser " + knownId : await signature(env, "address|" + ip), known: Boolean(knownId) };
    if (!(await guess(env, who))) return redirect(unlockUrl(sentNext, "locked"));

    const code = String((form && form.get("code")) || "").trim();
    if (!(await safeEqual(code, env.UNLOCK_CODE))) return redirect(unlockUrl(sentNext, "wrong"));

    await guess(env, who, true);
    return redirect(sentNext, await newCookies(env, knownId));
  }

  if (path === "/lock" || path === "/logout") {
    if (request.method !== "POST") return redirect("/");
    return redirect("/", [session(""), hint(false)]);
  }

  return null;
}
