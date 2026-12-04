/**
 * Reads a seller page through Firecrawl (https://docs.firecrawl.dev, /v2/scrape)
 * when the seller's firewall refuses our server's address.
 *
 * Used only for sources marked `relay: true` in sources.js, and only after a
 * direct request was refused (403/429): a direct read is free and comes first.
 * WOL3D's Cloudflare blocks AWS addresses (every run failed with 403 from
 * 2026-12-03); WOL3D let us read their prices whichever way works (owner,
 * 2026-12-04).
 *
 * Off when FIRECRAWL_API_KEY is empty. The key is a stack parameter (NoEcho),
 * never in code or logs.
 */

const ENDPOINT = 'https://api.firecrawl.dev/v2/scrape';
// The admin "add link" route reads a listing inside the web API's 20 s limit:
// the direct attempt (8 s at most) + this + the DB write must fit.
const RELAY_TIMEOUT_MS = 9000;

export class RelayError extends Error {}

export const relayConfigured = () => Boolean(process.env.FIRECRAWL_API_KEY);

/**
 * GETs `url` through the relay and returns the document the seller sent
 * (unwrapped if a browser rendered it).
 * Callers keep their own size limit and parsing.
 * @returns {Promise<string>}
 */
export async function relayGetText(fetchImpl, url) {
    const res = await fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: { authorization: `Bearer ${process.env.FIRECRAWL_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
            url,
            formats: ['rawHtml'],
            // Firecrawl serves cached copies up to 2 days old by default. A price
            // we follow must be read now, and must not sit in their cache.
            maxAge: 0,
            storeInCache: false,
            onlyMainContent: false,
            // 'auto' starts on the basic proxy (1 credit) and escalates, at a
            // higher price, only when that is refused.
            proxy: 'auto',
            timeout: RELAY_TIMEOUT_MS - 1500,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
    let payload;
    try { payload = await res.json(); } catch { payload = null; }
    if (!res.ok || payload?.success !== true) {
        // Their error text names the problem (credits, rate limit); it never holds our key.
        const why = typeof payload?.error === 'string' ? payload.error.slice(0, 120) : `HTTP ${res.status}`;
        throw new RelayError(`Relay failed: ${why}`);
    }
    const meta = payload.data?.metadata ?? {};
    // The seller's own answer, behind the relay.
    if (meta.statusCode === 404) throw new RelayError('The page no longer exists');
    if (meta.statusCode !== 200) throw new RelayError(`Relay: the site answered HTTP ${meta.statusCode ?? 'unknown'}`);
    // The relay follows redirects; we do not. A moved page must be re-linked, and
    // a redirect must never take us off the allowlist.
    // A reply that does not say which page it read is refused, not trusted.
    if (!sameUrl(meta.url ?? meta.sourceURL, url)) throw new RelayError('The page has moved; update its link');
    const body = payload.data?.rawHtml;
    if (typeof body !== 'string') throw new RelayError('Relay returned no page body');
    return unwrapPre(body);
}

const sameUrl = (a, b) => {
    try { return typeof a === 'string' && new URL(a).href === new URL(b).href; } catch { return false; }
};

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", '#39': "'", '#34': '"' };

/**
 * When the relay escalates to a real browser, a JSON document comes back as the
 * browser shows it: <html>…<pre>JSON, HTML-escaped</pre>…. Returns the document
 * itself; any other body is returned unchanged (and fails JSON parsing upstream).
 */
export function unwrapPre(body) {
    if (!body.trimStart().startsWith('<')) return body;
    const m = body.match(/<pre[^>]*>([\s\S]*)<\/pre>/i);
    if (!m) return body;
    return m[1].replace(/&(lt|gt|amp|quot|apos|#39|#34);/g, (_, e) => ENTITIES[e]);
}
