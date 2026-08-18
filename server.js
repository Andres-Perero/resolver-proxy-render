/**
 * Resolve + proxy (Render)
 * GET /api/voe?url=
 * GET /api/lulu?url=          → JSON (+ intenta prefetch m3u8)
 * GET /play/lulu?url=         → m3u8 reescrito (resolve+fetch en 1 request)
 * GET /proxy?url=
 * GET /health
 */

import express from 'express';
import { Buffer } from 'buffer';
import { Readable } from 'stream';

const app = express();
app.set('trust proxy', true);
const PORT = process.env.PORT || 3000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

const VOE_MIRRORS = ['https://rebeccapracticeloss.com', 'https://voe.sx'];
const DEFAULT_LUTS = ['@$', '^^', '~@', '%?', '*~', '!!', '#&'];

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, Content-Type'
  );
}

app.use((req, res, next) => {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

function originOf(req) {
  const host = req.get('x-forwarded-host') || req.get('host');
  // Siempre https en onrender.com
  if (String(host).includes('onrender.com')) return `https://${host}`;
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'https')
    .split(',')[0]
    .trim();
  return `${proto}://${host}`;
}

function voeDecode(ct, luts) {
  let txt = '';
  for (const ch of ct) {
    let x = ch.charCodeAt(0);
    if (x > 64 && x < 91) x = ((x - 52) % 26) + 65;
    else if (x > 96 && x < 123) x = ((x - 84) % 26) + 97;
    txt += String.fromCharCode(x);
  }
  for (const lut of luts) txt = txt.split(lut).join('');
  const pad = '='.repeat((4 - (txt.length % 4)) % 4);
  let ct2 = Buffer.from(txt + pad, 'base64').toString('utf8');
  let txt2 = '';
  for (const ch of ct2) txt2 += String.fromCharCode(ch.charCodeAt(0) - 3);
  const reversed = txt2.split('').reverse().join('');
  const pad2 = '='.repeat((4 - (reversed.length % 4)) % 4);
  return JSON.parse(Buffer.from(reversed + pad2, 'base64').toString('utf8'));
}

function packerToString(n, base) {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  if (n === 0) return '0';
  let out = '';
  while (n > 0) {
    out = alphabet[n % base] + out;
    n = Math.floor(n / base);
  }
  return out;
}

function unpackPacker(source) {
  const mm = source.match(
    /\}\('(.*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'(.*)'\.split\('\|'\)\)\)/s
  );
  if (!mm) throw new Error('No packer payload');
  let p = mm[1];
  const a = parseInt(mm[2], 10);
  const c = parseInt(mm[3], 10);
  const k = mm[4].split('|');
  for (let i = c - 1; i >= 0; i--) {
    if (k[i]) p = p.replace(new RegExp('\\b' + packerToString(i, a) + '\\b', 'g'), k[i]);
  }
  return p;
}

async function resolveVoe(embedUrl) {
  const id = (String(embedUrl).match(/\/e\/([a-z0-9]+)/i) || [])[1];
  const tryUrls = [embedUrl];
  if (id) {
    for (const base of VOE_MIRRORS) {
      const u = `${base}/e/${id}`;
      if (!tryUrls.includes(u)) tryUrls.push(u);
    }
  }
  let html = null;
  let finalPageUrl = embedUrl;
  for (const tryUrl of tryUrls) {
    try {
      const r = await fetch(tryUrl, {
        headers: { 'User-Agent': UA, Accept: 'text/html', Referer: 'https://voe.sx/' },
        redirect: 'follow',
      });
      if (!r.ok) continue;
      const text = await r.text();
      if (text.length > 5000 && !text.includes('Just a moment')) {
        html = text;
        finalPageUrl = r.url || tryUrl;
        break;
      }
    } catch (_) {}
  }
  if (!html || html.length < 1000) return { success: false, error: 'No se pudo cargar VOE' };
  let ctMatch = html.match(
    /<script[^>]*type=["']application\/json["'][^>]*>\s*\[\s*"([^"]+)"\s*\]\s*<\/script>/is
  );
  if (!ctMatch) ctMatch = html.match(/json">\["([^"]+)"]<\/script>/i);
  if (!ctMatch) return { success: false, error: 'Payload VOE no encontrado' };
  let data;
  try {
    data = voeDecode(ctMatch[1], DEFAULT_LUTS);
  } catch (e) {
    return { success: false, error: 'Decode VOE: ' + e.message };
  }
  const hls = data.source || null;
  const mp4 = data.direct_access_url || null;
  if (!hls && !mp4) return { success: false, error: 'Sin URL' };
  return {
    success: true,
    url: hls || mp4,
    mp4,
    type: (hls || '').includes('.m3u8') ? 'hls' : 'mp4',
    title: data.title || null,
    thumbnail: data.thumbnail || null,
    file_code: data.file_code || null,
    source: 'voe',
    page: finalPageUrl,
    prefer: mp4 ? 'mp4' : 'hls',
  };
}

async function resolveLulu(embedUrl) {
  const r = await fetch(embedUrl, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml',
      Referer: 'https://luluvdo.com/',
    },
    redirect: 'follow',
  });
  if (!r.ok) return { success: false, error: 'HTTP ' + r.status + ' al cargar embed' };
  const html = await r.text();
  const start = html.indexOf('eval(function(p,a,c,k,e,d)');
  if (start < 0) return { success: false, error: 'No packed JW' };
  const end = html.indexOf(".split('|')))", start);
  if (end < 0) return { success: false, error: 'Packer incompleto' };
  const unpacked = unpackPacker(html.slice(start, end + ".split('|')))".length));
  let m = unpacked.match(/file:"(https?:\/\/[^"]+\.m3u8[^"]*)"/);
  if (!m) m = unpacked.match(/(https?:\/\/[^\s"']+\.m3u8[^\s"']*)/);
  if (!m) return { success: false, error: 'm3u8 no encontrado' };

  const streamUrl = m[1];
  const titleM = html.match(/<title>([^<]+)/i);
  const thumbM = html.match(/og:image"\s+content="([^"]+)"/i);
  const codeM = String(embedUrl).match(/\/e\/([a-z0-9]+)/i);

  // Prefetch en la MISMA request (mismo egress) para validar token
  let playlist_ok = false;
  let playlist_status = null;
  try {
    const pr = await fetch(streamUrl, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://luluvdo.com/',
        Origin: 'https://luluvdo.com',
        Accept: '*/*',
      },
    });
    playlist_status = pr.status;
    playlist_ok = pr.ok;
    if (pr.ok) {
      // consume lightly
      await pr.text();
    }
  } catch (e) {
    playlist_status = 0;
  }

  return {
    success: true,
    url: streamUrl,
    mp4: null,
    type: 'hls',
    title: titleM ? titleM[1].replace(/\s+/g, ' ').trim() : null,
    thumbnail: thumbM ? thumbM[1] : null,
    file_code: codeM ? codeM[1] : null,
    source: 'lulu-packer',
    page: r.url || embedUrl,
    prefer: 'hls',
    playlist_ok,
    playlist_status,
  };
}

function pickReferer(targetUrl) {
  try {
    const u = new URL(targetUrl);
    const h = u.hostname.toLowerCase();
    if (h.includes('cloudwindow') || h.includes('voe') || h.includes('rebeccapracticeloss')) {
      return { referer: 'https://rebeccapracticeloss.com/', origin: 'https://rebeccapracticeloss.com' };
    }
    if (h.includes('tnmr') || h.includes('lulu') || targetUrl.includes('/hls2/')) {
      return { referer: 'https://luluvdo.com/', origin: 'https://luluvdo.com' };
    }
    return { referer: u.origin + '/', origin: u.origin };
  } catch {
    return { referer: 'https://luluvdo.com/', origin: 'https://luluvdo.com' };
  }
}

function rewriteM3u8(body, baseUrl, proxyOrigin) {
  const proxyBase = `${proxyOrigin}/proxy?url=`;
  const abs = (ref) => {
    try {
      return new URL(ref, baseUrl).href;
    } catch {
      return ref;
    }
  };
  return body
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (!t || t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_, uri) => {
          return `URI="${proxyBase}${encodeURIComponent(abs(uri))}"`;
        });
      }
      if (/^https?:\/\//i.test(t)) return proxyBase + encodeURIComponent(t);
      return proxyBase + encodeURIComponent(abs(t));
    })
    .join('\n');
}

async function fetchUpstream(target, req) {
  const { referer, origin } = pickReferer(target);
  const headers = {
    'User-Agent': UA,
    Referer: referer,
    Origin: origin,
    Accept: '*/*',
    'Accept-Encoding': 'identity',
  };
  if (req && req.headers.range) headers.Range = req.headers.range;
  return fetch(target, { method: 'GET', headers, redirect: 'follow' });
}

app.get('/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    service: 'resolver-proxy-render',
    ts: Date.now(),
    uptime: Math.round(process.uptime()),
  });
});

app.get('/api/voe', async (req, res) => {
  const embed = req.query.url;
  if (!embed) return res.status(400).json({ success: false, error: 'Falta ?url=' });
  try {
    const result = await resolveVoe(String(embed));
    if (!result.success) return res.status(502).json(result);
    const o = originOf(req);
    if (result.mp4) result.proxied_mp4 = o + '/proxy?url=' + encodeURIComponent(result.mp4);
    result.proxied = o + '/proxy?url=' + encodeURIComponent(result.url);
    // play endpoint for voe hls if needed later
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/lulu', async (req, res) => {
  const embed = req.query.url;
  if (!embed) return res.status(400).json({ success: false, error: 'Falta ?url=' });
  try {
    const result = await resolveLulu(String(embed));
    if (!result.success) return res.status(502).json(result);
    const o = originOf(req);
    result.proxied = o + '/proxy?url=' + encodeURIComponent(result.url);
    // Manifest en 1 hop (recomendado)
    result.play = o + '/play/lulu?url=' + encodeURIComponent(String(embed));
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

/**
 * Resolve embed + descarga master.m3u8 en LA MISMA request,
 * reescribe segmentos al /proxy y devuelve el playlist.
 * Evita 403 por IP distinta entre /api/lulu y /proxy.
 */
app.get('/play/lulu', async (req, res) => {
  const embed = req.query.url;
  if (!embed) return res.status(400).type('text').send('Falta ?url=');

  try {
    const resolved = await resolveLulu(String(embed));
    if (!resolved.success) {
      return res.status(502).type('text').send(resolved.error || 'resolve fail');
    }

    const upstream = await fetchUpstream(resolved.url, req);
    if (!upstream.ok) {
      const t = await upstream.text().catch(() => '');
      return res
        .status(upstream.status)
        .type('text')
        .send(`Upstream playlist ${upstream.status}: ${t.slice(0, 200)}`);
    }

    const text = await upstream.text();
    const rewritten = rewriteM3u8(text, resolved.url, originOf(req));
    cors(res);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
    return res.send(rewritten);
  } catch (e) {
    return res.status(500).type('text').send('play/lulu error: ' + e.message);
  }
});

app.get('/proxy', async (req, res) => {
  const target = req.query.url;
  if (!target) return res.status(400).send('Falta ?url=');
  let targetUrl;
  try {
    targetUrl = new URL(String(target));
  } catch {
    return res.status(400).send('URL inválida');
  }

  try {
    const upstream = await fetchUpstream(targetUrl.href, req);
    if (!upstream.ok && upstream.status !== 206) {
      const errText = await upstream.text().catch(() => '');
      return res
        .status(upstream.status)
        .type('text')
        .send(`Upstream ${upstream.status}: ${errText.slice(0, 200)}`);
    }

    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    const isM3u8 =
      ct.includes('mpegurl') ||
      ct.includes('m3u8') ||
      targetUrl.pathname.includes('.m3u8') ||
      targetUrl.href.includes('urlset/');

    cors(res);
    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!res.getHeader('Accept-Ranges')) res.setHeader('Accept-Ranges', 'bytes');

    if (isM3u8) {
      const text = await upstream.text();
      const rewritten = rewriteM3u8(text, targetUrl.href, originOf(req));
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.removeHeader('Content-Length');
      return res.send(rewritten);
    }

    if (targetUrl.pathname.includes('.mp4') || targetUrl.href.includes('/engine/download')) {
      if (!ct.includes('video')) res.setHeader('Content-Type', 'video/mp4');
    }

    Readable.fromWeb(upstream.body).pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(500).type('text').send('Proxy error: ' + e.message);
    else res.end();
  }
});

app.get('/', (_req, res) => {
  res.type('text').send(
    'resolver-proxy-render\n\n/api/voe?url=\n/api/lulu?url=\n/play/lulu?url=  (m3u8 directo)\n/proxy?url=\n/health\n'
  );
});

app.listen(PORT, () => console.log('listening on', PORT));
