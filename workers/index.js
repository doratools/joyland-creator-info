// Joyland HTML fetcher — Cloudflare Worker (no storage, no secrets).
// GET https://<your-worker>/?url=<joyland url>  ->  { ok, status, finalUrl, html }
//
// Deploy: Cloudflare dashboard -> Workers & Pages -> Create -> Hello World -> Edit code -> paste this -> Deploy.
// Optional: add a variable ALLOWED_ORIGIN = https://<your-github-username>.github.io to lock CORS to your site.

const ALLOWED_HOSTS = ["joyland.ai", "www.joyland.ai"];
const MAX_BYTES = 6 * 1024 * 1024;

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = env.ALLOWED_ORIGIN || "*";
    const cors = {
      "Access-Control-Allow-Origin": allowed === "*" ? "*" : allowed,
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

    const target = new URL(request.url).searchParams.get("url");
    if (!target) return json({ ok: false, error: "Missing ?url=" }, 400);

    let u;
    try { u = new URL(target); } catch { return json({ ok: false, error: "Invalid URL" }, 400); }
    if (u.protocol !== "https:" || !ALLOWED_HOSTS.includes(u.hostname)) {
      return json({ ok: false, error: "Only https://joyland.ai links are allowed" }, 400);
    }

    try {
      const res = await fetch(u.toString(), {
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
        },
        cf: { cacheTtl: 0, cacheEverything: false },
      });

      // Make sure a redirect didn't leave joyland.ai
      const finalHost = new URL(res.url).hostname;
      if (!ALLOWED_HOSTS.includes(finalHost)) return json({ ok: false, error: "Redirected off-site" }, 400);

      const buf = await res.arrayBuffer();
      if (buf.byteLength > MAX_BYTES) return json({ ok: false, error: "Page too large" }, 502);
      const html = new TextDecoder("utf-8").decode(buf);
      return json({ ok: res.ok, status: res.status, finalUrl: res.url, html });
    } catch (e) {
      return json({ ok: false, error: "Fetch failed: " + (e && e.message ? e.message : e) }, 502);
    }
  },
};
