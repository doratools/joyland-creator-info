// Joyland HTML fetcher — Vercel Function (Node.js) using headless Chromium.
//   GET /api/fetch?url=<joyland url>                 -> { ok, status, finalUrl, html }
//   GET /api/fetch?url=<a>&url=<b>&url=<c> (max 20)  -> { ok, results: [{ url, ok, html | error }] }
// Stores nothing. Only https://joyland.ai links are allowed.

import chromium from "@sparticuz/chromium";
import puppeteer from "puppeteer-core";

const ALLOWED_HOSTS = ["joyland.ai", "www.joyland.ai"];
const MAX_URLS = 20;
const TABS = 2;                   // parallel pages inside ONE browser (kept conservative for memory)
const BUDGET_MS = 38000;          // stop starting new pages after this to stay safely under 60s
const PAGE_HARD_CAP_MS = 45000;   // per-page hard ceiling
const RENDER_MAX_WAIT_MS = 28000; // max time to wait for profile/bot DOM & stability per page
const SETTLE_MS = 1200;           // how long DOM content must stay unchanged before considering it settled
const POLL_INTERVAL_MS = 400;     // how often to check if DOM finished updating
const BLOCK_IMAGES = true;        // saves CPU/memory; image URLs remain in HTML attributes
const BLOCK_HOSTS = /doubleclick|googletagmanager|google-analytics|googlesyndication|facebook\.(net|com)|clarity\.ms|criteo|bing\.com|ads-twitter|volccdn|volcengine|sentry/i;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const cors = () => ({
  "Access-Control-Allow-Origin": process.env.ALLOWED_ORIGIN || "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Vary": "Origin",
});

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors(), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const sleep = ms => new Promise(r => setTimeout(r, ms));

export function OPTIONS() {
  return new Response(null, { status: 204, headers: cors() });
}

export async function GET(request) {
  try {
    const allowed = process.env.ALLOWED_ORIGIN || "*";
    const origin = request.headers.get("origin") || "";
    if (allowed !== "*" && origin && origin !== allowed) {
      return json({ ok: false, error: "Origin not allowed" }, 403);
    }

    const targets = [...new Set(new URL(request.url).searchParams.getAll("url"))];
    if (!targets.length) return json({ ok: false, error: "Missing ?url=" }, 400);
    if (targets.length > MAX_URLS) return json({ ok: false, error: "Too many urls" }, 400);

    for (const t of targets) {
      let u;
      try {
        u = new URL(t);
      } catch {
        return json({ ok: false, error: "Invalid URL" }, 400);
      }
      if (u.protocol !== "https:" || !ALLOWED_HOSTS.includes(u.hostname)) {
        return json({ ok: false, error: "Only https://joyland.ai links are allowed" }, 400);
      }
    }

    const results = await renderAll(targets);
    if (targets.length === 1) {
      const r = results[0];
      return r.html
        ? json({ ok: true, status: 200, finalUrl: r.finalUrl || r.url, html: r.html })
        : json({ ok: false, error: r.error || "Failed" }, 502);
    }
    return json({ ok: true, results });
  } catch (e) {
    return json({ ok: false, error: "Render failed: " + String((e && e.message) || e) }, 502);
  }
}

async function renderAll(urls) {
  const started = Date.now();
  const browser = await puppeteer.launch({
    args: await puppeteer.defaultArgs({ args: chromium.args, headless: "shell" }),
    executablePath: await chromium.executablePath(),
    headless: "shell",
  });

  try {
    const out = new Array(urls.length);
    let next = 0;
    const lane = async () => {
      while (next < urls.length) {
        const i = next++;
        out[i] =
          Date.now() - started > BUDGET_MS
            ? { url: urls[i], ok: false, error: "Skipped: out of time, try again" }
            : await renderOne(browser, urls[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(TABS, urls.length) }, lane));
    return out;
  } finally {
    await Promise.race([browser.close().catch(() => {}), sleep(5000)]);
  }
}

async function waitUntilDomSettles(page, maxWaitMs = RENDER_MAX_WAIT_MS, settleMs = SETTLE_MS) {
  const start = Date.now();
  let lastSignature = "";
  let stableSince = null;
  let sawProfileContent = false;

  while (Date.now() - start < maxWaitMs) {
    const snap = await page
      .evaluate(() => {
        const app = document.querySelector("#app");
        const text = (app ? app.innerText : document.body?.innerText || "").trim();
        const botLinks = document.querySelectorAll('.profile-bot-grid a[href^="/chat/"], a[href^="/chat/"]').length;
        const hasProfileStats = /followers/i.test(text) && (/public bots/i.test(text) || /likes/i.test(text));
        const hasContent = botLinks > 0 || hasProfileStats || text.length > 120;
        return {
          hasContent,
          sig: `${text.length}:${botLinks}:${text.slice(0, 120)}:${text.slice(-120)}`,
        };
      })
      .catch(() => ({ hasContent: false, sig: "" }));

    if (snap.hasContent) {
      sawProfileContent = true;
      if (snap.sig === lastSignature) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince >= settleMs) {
          return { settled: true, sawProfileContent };
        }
      } else {
        lastSignature = snap.sig;
        stableSince = Date.now();
      }
    }

    await sleep(POLL_INTERVAL_MS);
  }

  return { settled: false, sawProfileContent };
}

async function renderOne(browser, url) {
  const page = await browser.newPage();
  let timer;
  const cap = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error("Page took too long")), PAGE_HARD_CAP_MS);
  });

  const work = (async () => {
    await page.setUserAgent(UA);
    await page.setViewport({ width: 1280, height: 900 });
    await page.setRequestInterception(true);

    page.on("request", r => {
      const type = r.resourceType();
      if (["font", "media"].includes(type) || (BLOCK_IMAGES && type === "image") || BLOCK_HOSTS.test(r.url())) {
        r.abort().catch(() => {});
      } else {
        r.continue().catch(() => {});
      }
    });

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });

    // Wait for initial #app mount if present
    await page
      .waitForFunction(
        () => {
          const a = document.querySelector("#app");
          return a && a.innerText.trim().length > 0;
        },
        { timeout: 10000 }
      )
      .catch(() => {});

    // Wait for profile/bot content and let dynamic DOM updates settle
    await waitUntilDomSettles(page);

    // Scroll to trigger lazy-loaded items, then let any newly loaded elements settle briefly
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await waitUntilDomSettles(page, 6000, 800);

    // Slim copy of the rendered DOM (strips heavy scripts/styles/svgs while keeping text, links, and counts)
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
