// Social Visual Card Generator — Cloudflare Worker.
// Static frontend: Workers Assets (public/index.html).
// API: GET/POST /api/fetch?url=<x.com status url>
//   Proxies the public fxtwitter API, normalizes a tweet / X Article into
//   content blocks, and inlines avatar + media images as data URLs so the
//   browser canvas can draw them without CORS taint.
// No secrets, no storage. Abuse controls: strict URL allowlist, per-IP
// rate limit (10/min), upstream + image size caps, image host allowlist.

const FX_BASE = 'https://api.fxtwitter.com';
const MAX_UPSTREAM_BYTES = 3 * 1024 * 1024; // fxtwitter JSON cap
const MAX_IMAGE_BYTES = 1200 * 1024; // per media image
const MAX_AVATAR_BYTES = 300 * 1024;
const MAX_MEDIA = 4;
const UPSTREAM_TIMEOUT_MS = 12000;
const IMAGE_TIMEOUT_MS = 10000;

const X_HOSTS = new Set([
  'x.com', 'www.x.com', 'mobile.x.com',
  'twitter.com', 'www.twitter.com', 'mobile.twitter.com',
]);
const IMAGE_HOSTS = new Set(['pbs.twimg.com', 'abs.twimg.com', 'video.twimg.com']);

// ---------- helpers ----------
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });

function clientIp(req) {
  return (
    req.headers.get('cf-connecting-ip') ||
    (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown'
  );
}

// Best-effort per-IP rate limit (per isolate), same pattern as other projects here.
const rl = new Map();
function rateLimited(bucket, ip, limit, windowMs) {
  const key = bucket + ':' + ip;
  const now = Date.now();
  const arr = (rl.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  rl.set(key, arr);
  if (rl.size > 4096) rl.clear();
  return arr.length > limit;
}

async function fetchWithTimeout(url, ms, init = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal, redirect: 'follow' });
  } finally {
    clearTimeout(timer);
  }
}

function bufToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

// Fetch an image from an allowlisted host and return a data URL, or null.
async function imageToDataUrl(url, maxBytes) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || !IMAGE_HOSTS.has(u.hostname)) return null;
  let res;
  try {
    res = await fetchWithTimeout(u.toString(), IMAGE_TIMEOUT_MS, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SocialCardGenerator/1.0)' },
    });
  } catch { return null; }
  if (!res.ok) return null;
  const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!ct.startsWith('image/')) return null;
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > maxBytes) return null;
  let buf;
  try { buf = await res.arrayBuffer(); } catch { return null; }
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) return null;
  return `data:${ct};base64,${bufToBase64(buf)}`;
}

// Strictly parse an X/Twitter status URL -> { user, id } or { error }.
function parseStatusUrl(input) {
  if (typeof input !== 'string') return { error: 'bad_url' };
  let s = input.trim();
  if (!s || s.length > 500) return { error: 'bad_url' };
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { return { error: 'bad_url' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'bad_url' };
  if (!X_HOSTS.has(u.hostname.toLowerCase())) return { error: 'host_not_allowed' };
  const path = u.pathname;
  if (/^\/i\/article\/\d+\/?$/.test(path)) return { error: 'article_link_needs_status' };
  let m = path.match(/^\/(?:i\/web\/)?([A-Za-z0-9_]{1,15})\/status\/(\d{5,25})(?:\/.*)?$/);
  if (m) return { user: m[1], id: m[2] };
  m = path.match(/^\/i\/status\/(\d{5,25})(?:\/.*)?$/);
  if (m) return { user: 'i', id: m[1] };
  return { error: 'bad_url' };
}

// ---------- fxtwitter normalization ----------
function spansFromRanges(block, styleName) {
  const out = [];
  for (const r of block.inlineStyleRanges || []) {
    if (String(r.style || '').toLowerCase() === styleName && r.length > 0) {
      out.push({ o: r.offset, l: r.length });
    }
  }
  return out;
}

function cleanTweetText(text) {
  return String(text || '')
    .replace(/https:\/\/t\.co\/[A-Za-z0-9]+/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Build media candidate list (URLs) + id map from a tweet/article.
function collectMedia(tweet) {
  const list = []; // {url,width,height,cover,video}
  const byId = new Map(); // media_id -> index into list
  const seen = new Set();
  const push = (item, mediaId) => {
    if (!item.url || seen.has(item.url)) {
      if (mediaId && item.url) {
        const idx = list.findIndex((x) => x.url === item.url);
        if (idx >= 0) byId.set(String(mediaId), idx);
      }
      return;
    }
    seen.add(item.url);
    list.push(item);
    if (mediaId) byId.set(String(mediaId), list.length - 1);
  };

  const article = tweet.article;
  if (article) {
    const cm = article.cover_media?.media_info;
    if (cm?.original_img_url) {
      push(
        { url: cm.original_img_url, width: cm.original_img_width || 0, height: cm.original_img_height || 0, cover: true },
        article.cover_media.media_id
      );
    }
    for (const me of article.media_entities || []) {
      const mi = me.media_info || {};
      if (mi.original_img_url) {
        push({ url: mi.original_img_url, width: mi.original_img_width || 0, height: mi.original_img_height || 0 }, me.media_id);
      }
    }
  }
  const media = tweet.media || {};
  for (const p of media.photos || []) {
    push({ url: p.url, width: p.width || 0, height: p.height || 0 });
  }
  for (const v of media.videos || []) {
    if (v.thumbnail_url) push({ url: v.thumbnail_url, width: v.width || 0, height: v.height || 0, video: true });
  }
  return { list, byId };
}

const BLOCK_KIND = {
  'header-one': 'h1',
  'header-two': 'h2',
  'header-three': 'h3',
  blockquote: 'quote',
  'unordered-list-item': 'li',
  'ordered-list-item': 'oli',
  'code-block': 'code',
  unstyled: 'p',
};

function articleToBlocks(article, byId) {
  const blocks = [];
  const content = article.content || {};
  const entityMap = content.entityMap || {};
  for (const b of content.blocks || []) {
    if (b.type === 'atomic') {
      // Resolve media entity -> media index.
      let idx = -1;
      for (const er of b.entityRanges || []) {
        const ent = entityMap[String(er.key)] || entityMap[er.key];
        const items = ent?.data?.mediaItems || ent?.data?.media_items || [];
        for (const it of items) {
          const mid = it.mediaId ?? it.media_id ?? it.id;
          if (mid != null && byId.has(String(mid))) { idx = byId.get(String(mid)); break; }
        }
        if (idx >= 0) break;
      }
      if (idx >= 0) blocks.push({ kind: 'img', mediaIndex: idx });
      continue;
    }
    const kind = BLOCK_KIND[b.type] || 'p';
    const text = String(b.text || '');
    if (!text.trim()) continue;
    const blk = { kind, text };
    const bolds = spansFromRanges(b, 'bold');
    const italics = spansFromRanges(b, 'italic');
    if (bolds.length) blk.bolds = bolds;
    if (italics.length) blk.italics = italics;
    blocks.push(blk);
  }
  return blocks;
}

function textToBlocks(text, mediaCount) {
  const blocks = [];
  for (const para of cleanTweetText(text).split(/\n{2,}/)) {
    const t = para.trim();
    if (t) blocks.push({ kind: 'p', text: t });
  }
  for (let i = 0; i < mediaCount; i++) blocks.push({ kind: 'img', mediaIndex: i });
  return blocks;
}

// ---------- /api/fetch ----------
async function handleFetch(req, url) {
  let input = url.searchParams.get('url') || '';
  if (req.method === 'POST') {
    let b;
    try { b = await req.json(); } catch { return json({ error: 'bad_json' }, 400); }
    input = typeof b?.url === 'string' ? b.url : '';
  } else if (req.method !== 'GET') {
    return json({ error: 'method_not_allowed' }, 405);
  }

  const parsed = parseStatusUrl(input);
  if (parsed.error) return json({ error: parsed.error }, 400);

  const ip = clientIp(req);
  if (rateLimited('fetch', ip, 10, 60_000)) {
    return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });
  }

  const fxUrl = `${FX_BASE}/${parsed.user}/status/${parsed.id}`;
  let res;
  try {
    res = await fetchWithTimeout(fxUrl, UPSTREAM_TIMEOUT_MS, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; SocialCardGenerator/1.0)',
        Accept: 'application/json',
      },
    });
  } catch {
    return json({ error: 'upstream_error' }, 502);
  }
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_UPSTREAM_BYTES) return json({ error: 'too_large' }, 413);
  let raw;
  try { raw = await res.text(); } catch { return json({ error: 'upstream_error' }, 502); }
  if (raw.length > MAX_UPSTREAM_BYTES) return json({ error: 'too_large' }, 413);
  let data;
  try { data = JSON.parse(raw); } catch { return json({ error: 'upstream_error' }, 502); }
  if (data.code === 404 || !data.tweet) return json({ error: 'not_found' }, 404);
  if (data.code !== 200) return json({ error: 'upstream_error' }, 502);

  const tweet = data.tweet;
  const author = tweet.author || {};
  const verified = !!(author.verification?.verified ?? author.verified);

  const { list: mediaCandidates, byId } = collectMedia(tweet);
  const capped = mediaCandidates.slice(0, MAX_MEDIA);

  let title = '';
  let blocks;
  if (tweet.article) {
    title = String(tweet.article.title || '').trim();
    blocks = articleToBlocks(tweet.article, byId);
    // Put the cover image first when present and not already leading.
    const coverIdx = capped.findIndex((m) => m.cover);
    if (coverIdx >= 0 && !(blocks[0]?.kind === 'img' && blocks[0].mediaIndex === coverIdx)) {
      blocks.unshift({ kind: 'img', mediaIndex: coverIdx });
    }
    if (!blocks.length && tweet.article.preview_text) {
      blocks = textToBlocks(tweet.article.preview_text, 0);
    }
  } else {
    blocks = textToBlocks(tweet.text || '', capped.length);
  }
  if (!blocks.length) return json({ error: 'empty_content' }, 422);

  // Inline images as data URLs (parallel). Failed ones are dropped and
  // img block indices are remapped.
  const [avatarDataUrl, ...mediaDataUrls] = await Promise.all([
    author.avatar_url ? imageToDataUrl(author.avatar_url, MAX_AVATAR_BYTES) : Promise.resolve(null),
    ...capped.map((m) => imageToDataUrl(m.url, MAX_IMAGE_BYTES)),
  ]);
  const media = [];
  const remap = new Map();
  capped.forEach((m, i) => {
    if (mediaDataUrls[i]) {
      remap.set(i, media.length);
      media.push({
        dataUrl: mediaDataUrls[i],
        width: m.width || 0,
        height: m.height || 0,
        cover: !!m.cover,
        video: !!m.video,
      });
    }
  });
  blocks = blocks.filter((b) => {
    if (b.kind !== 'img') return true;
    if (!remap.has(b.mediaIndex)) return false;
    b.mediaIndex = remap.get(b.mediaIndex);
    return true;
  });

  return json({
    ok: true,
    source: {
      url: tweet.url || `https://x.com/${author.screen_name || parsed.user}/status/${parsed.id}`,
      id: String(tweet.id || parsed.id),
      createdAt: tweet.created_at || '',
      isArticle: !!tweet.article,
    },
    author: {
      name: String(author.name || ''),
      screenName: String(author.screen_name || ''),
      avatarDataUrl: avatarDataUrl || null,
      verified,
    },
    title,
    blocks,
    media,
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/healthz') {
      return new Response('ok', { headers: { 'Content-Type': 'text/plain' } });
    }
    if (url.pathname === '/api/fetch') {
      try { return await handleFetch(req, url); }
      catch { return json({ error: 'server_error' }, 500); }
    }
    if (url.pathname.startsWith('/api/')) return json({ error: 'not_found' }, 404);
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response('not found', { status: 404 });
  },
};
