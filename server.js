/**
 * VOE resolve + media proxy — pensado para Render / VPS (IP de salida estable)
 *
 * GET /api/voe?url=https://voe.sx/e/ID
 * GET /proxy?url=<signed-mp4-or-m3u8>
 * GET /health
 */

import express from 'express';
import { Buffer } from 'buffer';

const app = express();
const PORT = process.env.PORT || 3000;

const VOE_MIRRORS = ['https://rebeccapracticeloss.com', 'https://voe.sx'];
const DEFAULT_LUTS = ['@$', '^^', '~@', '%?', '*~', '!!', '#&'];

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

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

function extractId(url) {
  const m = String(url).match(/\/e\/([a-z0-9]+)/i);
  return m ? m[1] : null;
}

async function resolveVoe(embedUrl) {
  const id = extractId(embedUrl);
  const tryUrls = [];
  if (embedUrl) tryUrls.push(embedUrl);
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
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: 'https://voe.sx/',
        },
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

  if (!html || html.length < 1000) {
    return { success: false, error: 'No se pudo cargar VOE (DDoS-Guard o dominio caído)' };
  }

  let ctMatch = html.match(
    /<script[^>]*type=["']application\/json["'][^>]*>\s*\[\s*"([^"]+)"\s*\]\s*<\/script>/is
  );
  if (!ctMatch) ctMatch = html.match(/json">\["([^"]+)"]<\/script>/i);
  if (!ctMatch) {
    return { success: false, error: 'No se encontró payload ofuscado' };
  }

  let data;
  try {
    data = voeDecode(ctMatch[1], DEFAULT_LUTS);
  } catch (e) {
    return { success: false, error: 'Decode error: ' + e.message };
  }

  const hls = data.source || null;
  const mp4 = data.direct_access_url || null;
  if (!hls && !mp4) {
    return { success: false, error: 'Sin URL de video', keys: Object.keys(data) };
  }

  return {
    success: true,
    url: hls || mp4,
    mp4,
    type: (hls || '').includes('.m3u8') ? 'hls' : 'mp4',
    title: data.title || null,
    thumbnail: data.thumbnail || null,
    file_code: data.file_code || null,
    source: 'voe-render',
    page: finalPageUrl,
    prefer: mp4 ? 'mp4' : 'hls',
  };
}

function pickReferer(targetUrl) {
  try {
    const u = new URL(targetUrl);
    const h = u.hostname.toLowerCase();
    if (h.includes('cloudwindow') || h.includes('voe') || h.includes('rebeccapracticeloss')) {
      return {
        referer: 'https://rebeccapracticeloss.com/',
        origin: 'https://rebeccapracticeloss.com',
      };
    }
    return { referer: u.origin + '/', origin: u.origin };
  } catch {
    return { referer: 'https://rebeccapracticeloss.com/', origin: 'https://rebeccapracticeloss.com' };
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
          const a = abs(uri);
          return `URI="${proxyBase}${encodeURIComponent(a)}"`;
        });
      }
      if (/^https?:\/\//i.test(t)) {
        return proxyBase + encodeURIComponent(t);
      }
      return proxyBase + encodeURIComponent(abs(t));
    })
    .join('\n');
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'voe-proxy-render' });
});

app.get('/api/voe', async (req, res) => {
  const embed = req.query.url;
  if (!embed) {
    return res.status(400).json({ success: false, error: 'Falta ?url=' });
  }

  try {
    const result = await resolveVoe(String(embed));
    if (!result.success) {
      return res.status(502).json(result);
    }

    const origin = `${req.protocol}://${req.get('host')}`;
    if (result.mp4) {
      result.proxied_mp4 = origin + '/proxy?url=' + encodeURIComponent(result.mp4);
    }
    result.proxied = origin + '/proxy?url=' + encodeURIComponent(result.url);
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message || 'Error interno' });
  }
});

app.get('/proxy', async (req, res) => {
  const target = req.query.url;
  if (!target) {
    return res.status(400).send('Falta ?url=');
  }

  let targetUrl;
  try {
    targetUrl = new URL(String(target));
  } catch {
    return res.status(400).send('URL inválida');
  }

  const { referer, origin } = pickReferer(targetUrl.href);
  const headers = {
    'User-Agent': UA,
    Referer: referer,
    Origin: origin,
    Accept: '*/*',
    'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
    'Accept-Encoding': 'identity',
  };

  const range = req.headers.range;
  if (range) headers.Range = range;

  try {
    const upstream = await fetch(targetUrl.href, {
      method: 'GET',
      headers,
      redirect: 'follow',
    });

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

    // Copiar headers útiles
    const pass = [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'cache-control',
    ];
    for (const h of pass) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!res.getHeader('Accept-Ranges')) res.setHeader('Accept-Ranges', 'bytes');

    if (isM3u8) {
      const text = await upstream.text();
      const originHost = `${req.protocol}://${req.get('host')}`;
      const rewritten = rewriteM3u8(text, targetUrl.href, originHost);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.removeHeader('Content-Length');
      return res.send(rewritten);
    }

    if (ct.includes('octet') || targetUrl.pathname.includes('.mp4') || targetUrl.href.includes('/engine/download')) {
      if (!ct.includes('video')) res.setHeader('Content-Type', 'video/mp4');
    }

    // Stream body
    const { Readable } = await import('stream');
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.pipe(res);
  } catch (e) {
    if (!res.headersSent) {
      res.status(500).type('text').send('Proxy error: ' + e.message);
    } else {
      res.end();
    }
  }
});

app.get('/', (_req, res) => {
  res.type('text').send(
    'VOE proxy (Render)\n\nGET /api/voe?url=https://voe.sx/e/ID\nGET /proxy?url=<stream>\nGET /health\n'
  );
});

app.listen(PORT, () => {
  console.log(`VOE proxy listening on :${PORT}`);
});
