// Joyland HTML fetcher — Cloudflare Worker with Browser Rendering.
// Joyland builds its pages in the browser, so a plain fetch returns an empty shell.
// This Worker opens the page in a real headless browser and returns the finished HTML.
//
//   GET /?url=<joyland url>                 -> { ok, status, finalUrl, html }
//   GET /?url=<a>&url=<b>&url=<c> (max 20)  -> { ok, results: [{ url, ok, html | error }] }
//
// Needs: package.json (@cloudflare/puppeteer), wrangler.toml with the BROWSER binding.

import puppeteer from "@cloudflare/puppeteer";

const ALLOWED_HOSTS = ["joyland.ai", "www.joyland.ai"];
const MAX_URLS = 20;
const TABS = 3; // pages rendered in parallel inside ONE browser (one wave per request)
const BUDGET_MS = 40000;   // stop starting new pages after this, return what we have
const PAGE_HARD_CAP_MS = 40000; // no single page may take longer (whole request must finish well under 100 s)
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (e) {
      return new Response(JSON.stringify({ ok: false, error: "Worker error: " + String((e && e.message) || e) }), {
        status: 500,
        headers: { "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*", "Content-Type": "application/json; charset=utf-8" },
      });
    }
  },
};

async function handle(request, env) {
  {
    const origin = request.headers.get("Origin") || "";
    const allowed = env.ALLOWED_ORIGIN || "*";
    const cors = {
      "Access-Control-Allow-Origin": allowed,
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
      });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") return json({ ok: false, error: "Method not allowed" }, 405);
    if (allowed !== "*" && origin && origin !== allowed) return json({ ok: false, error: "Origin not allowed" }, 403);

    const targets = [...new Set(new URL(request.url).searchParams.getAll("url"))];
    if (!targets.length) return json({ ok: false, error: "Missing ?url=" }, 400);
    if (targets.length > MAX_URLS) return json({ ok: false, error: "Too many urls" }, 400);
    for (const t of targets) {
      let u;
      try { u = new URL(t); } catch { return json({ ok: false, error: "Invalid URL" }, 400); }
      if (u.protocol !== "https:" || !ALLOWED_HOSTS.includes(u.hostname))
        return json({ ok: false, error: "Only https://joyland.ai links are allowed" }, 400);
    }

    let results;
    try {
      results = env.BROWSER ? await renderAll(env, targets) : await plainAll(targets);
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/429|limit|too many/i.test(msg))
        return json({ ok: false, error: "Cloudflare browser limit reached (free plan: 1 new browser per 20 seconds, 10 minutes per day). Wait a bit and retry." }, 429);
      return json({ ok: false, error: "Render failed: " + msg }, 502);
    }

    if (targets.length === 1) {
      const r = results[0];
      return r.html ? json({ ok: true, status: 200, finalUrl: r.finalUrl || r.url, html: r.html }) : json({ ok: false, error: r.error || "Failed" }, 502);
    }
    return json({ ok: true, results });
  }
}

async function renderAll(env, urls) {
  const browser = await puppeteer.launch(env.BROWSER);
  try {
    const out = new Array(urls.length);
    const started = Date.now();
    let next = 0;
    const lane = async () => {
      while (next < urls.length) {
        const i = next++;
        out[i] = Date.now() - started > BUDGET_MS
          ? { url: urls[i], ok: false, error: "Skipped: out of time, try again" }
          : await renderOne(browser, urls[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(TABS, urls.length) }, lane));
    return out;
  } finally {
    await browser.close();
  }
}

async function renderOne(browser, url) {
  const page = await browser.newPage();
  let timer;
  const cap = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("Page took too long")), PAGE_HARD_CAP_MS); });
  const work = (async () => {
    await page.setUserAgent(UA);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
    // wait until the app has drawn something
    await page
      .waitForFunction(() => { const a = document.querySelector("#app"); return a && a.innerText.trim().length > 40; }, { timeout: 12000 })
      .catch(() => {});
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {}); // trigger lazy-loaded comments
    await new Promise(r => setTimeout(r, 2000)); // let lists/comments finish loading
    // Build a slim copy of the page INSIDE the browser (no scripts/styles/svg) so the Worker handles far less data
    const html = await page.evaluate(() => {
      const d = document.documentElement.cloneNode(true);
      d.querySelectorAll("script,style,noscript,svg,link,iframe").forEach(e => e.remove());
      return "<!DOCTYPE html>" + d.outerHTML;
    });
    return { url, ok: true, finalUrl: page.url(), html };
  })();
  try {
    return await Promise.race([work, cap]);
  } catch (e) {
    work.catch(() => {});
    return { url, ok: false, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
    await page.close().catch(() => {});
  }
}

// Fallback if the BROWSER binding is missing (returns Joyland's raw, unrendered HTML)
async function plainAll(urls) {
  return Promise.all(urls.map(async url => {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) });
      return { url, ok: res.ok, finalUrl: res.url, html: await res.text() };
    } catch (e) {
      return { url, ok: false, error: String((e && e.message) || e) };
    }
  }));
}
