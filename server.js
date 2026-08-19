/**
 * Resolve + Direct HLS Playback (Render-optimized)
 * Reduces bandwidth usage on Render by sending video segment requests (.ts / .m4s)
 * directly to the remote video CDN without proxying through Render.
 */

import express from 'express';
import { Buffer } from 'buffer';

const app = express();
app.set('trust proxy', true);
const PORT = process.env.PORT || 3000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

const VOE_MIRRORS = ['https://rebeccapracticeloss.com', 'https://voe.sx'];
const DEFAULT_LUTS = ['@$', '^^', '~@', '%?', '*~', '!!', '#&'];

const HG_MIRRORS = [
  'https://hanerix.com',
  'https://huntrexus.com',
  'https://streamhg.com',
  'https://hlswish.com',
  'https://hgcloud.to',
];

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

function extractId(url) {
  const m = String(url).match(/\/e\/([a-z0-9]+)/i);
  return m ? m[1] : null;
}

async function resolveVoe(embedUrl) {
  const id = extractId(embedUrl);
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
      Accept: 'text/html',
      Referer: 'https://luluvdo.com/',
    },
    redirect: 'follow',
  });
  if (!r.ok) return { success: false, error: 'HTTP ' + r.status };
  const html = await r.text();
  const start = html.indexOf('eval(function(p,a,c,k,e,d)');
  if (start < 0) return { success: false, error: 'No packed JW' };
  const end = html.indexOf(".split('|')))", start);
  if (end < 0) return { success: false, error: 'Packer incompleto' };
  const unpacked = unpackPacker(html.slice(start, end + ".split('|')))".length));
  let m = unpacked.match(/file:"(https?:\/\/[^"]+\.m3u8[^"]*)"/);
  if (!m) m = unpacked.match(/(https?:\/\/[^\s"']+\.m3u8[^\s"']*)/);
  if (!m) return { success: false, error: 'm3u8 no encontrado' };
  const titleM = html.match(/<title>([^<]+)/i);
  const thumbM = html.match(/og:image"\s+content="([^"]+)"/i);
  const codeM = extractId(embedUrl);
  return {
    success: true,
    url: m[1],
    type: 'hls',
    title: titleM ? titleM[1].replace(/\s+/g, ' ').trim() : null,
    thumbnail: thumbM ? thumbM[1] : null,
    file_code: codeM,
    source: 'lulu-packer',
    page: r.url || embedUrl,
    prefer: 'hls',
  };
}

async function resolveHgcloud(embedUrl) {
  const id = extractId(embedUrl);
  const tryUrls = [];
  if (embedUrl && !String(embedUrl).includes('hgcloud.to')) tryUrls.push(embedUrl);
  if (id) {
    for (const base of HG_MIRRORS) {
      if (base.includes('hgcloud')) continue;
      const u = `${base}/e/${id}`;
      if (!tryUrls.includes(u)) tryUrls.push(u);
    }
  }
  if (embedUrl) tryUrls.push(embedUrl);

  let html = null;
  let finalPageUrl = embedUrl;
  let usedReferer = 'https://hanerix.com/';

  for (const tryUrl of tryUrls) {
    try {
      const host = new URL(tryUrl).origin;
      const r = await fetch(tryUrl, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml',
          Referer: host + '/',
        },
        redirect: 'follow',
      });
      if (!r.ok) continue;
      const text = await r.text();
      if (text.length < 2000) continue;
      if (!text.includes('eval(function')) continue;
      html = text;
      finalPageUrl = r.url || tryUrl;
      usedReferer = host + '/';
      break;
    } catch (_) {}
  }

  if (!html) {
    return {
      success: false,
      error: 'No se pudo cargar embed StreamHG/HGCloud (espejos fallaron)',
    };
  }

  const start = html.indexOf('eval(function(p,a,c,k,e,d)');
  if (start < 0) return { success: false, error: 'No packed JW' };
  const end = html.indexOf(".split('|')))", start);
  if (end < 0) return { success: false, error: 'Packer incompleto' };

  let unpacked;
  try {
    unpacked = unpackPacker(html.slice(start, end + ".split('|')))".length));
  } catch (e) {
    return { success: false, error: 'Unpack: ' + e.message };
  }

  let streamUrl = null;
  const hls2 = unpacked.match(/"hls2"\s*:\s*"(https?:\/\/[^"]+)"/);
  const hls3 = unpacked.match(/"hls3"\s*:\s*"(https?:\/\/[^"]+)"/);
  const hls4 = unpacked.match(/"hls4"\s*:\s*"(https?:\/\/[^"]+)"/);
  const fileM = unpacked.match(/file:"(https?:\/\/[^"]+\.m3u8[^"]*)"/);
  
  streamUrl =
    (hls4 && hls4[1]) ||
    (hls3 && hls3[1]) ||
    (hls2 && hls2[1]) ||
    (fileM && fileM[1]) ||
    null;

  if (streamUrl && streamUrl.includes('.txt') && hls2) {
    streamUrl = hls2[1];
  }
  if (!streamUrl) {
    const any = unpacked.match(/(https?:\/\/[^\s"']+\.m3u8[^\s"']*)/);
    streamUrl = any ? any[1] : null;
  }
  if (!streamUrl) {
    return { success: false, error: 'm3u8 no encontrado en setup' };
  }

  const titleM = html.match(/<title>([^<]+)/i);
  const thumbM =
    unpacked.match(/image:"(https?:\/\/[^"]+)"/) ||
    html.match(/og:image"\s+content="([^"]+)"/i);

  return {
    success: true,
    url: streamUrl,
    type: 'hls',
    title: titleM ? titleM[1].replace(/\s+/g, ' ').trim() : null,
    thumbnail: thumbM ? thumbM[1] : null,
    file_code: id,
    source: 'streamhg-packer',
    page: finalPageUrl,
    prefer: 'hls',
    referer: usedReferer,
  };
}

function pickReferer(targetUrl) {
  try {
    const u = new URL(targetUrl);
    const h = u.hostname.toLowerCase();
    const full = targetUrl.toLowerCase();
    if (h.includes('cloudwindow') || h.includes('voe') || h.includes('rebeccapracticeloss')) {
      return { referer: 'https://rebeccapracticeloss.com/', origin: 'https://rebeccapracticeloss.com' };
    }
    if (h.includes('tnmr') || h.includes('lulu') || (full.includes('/hls2/') && h.includes('lulu'))) {
      return { referer: 'https://luluvdo.com/', origin: 'https://luluvdo.com' };
    }
    if (
      h.includes('premilkyway') ||
      h.includes('tnmr') ||
      h.includes('streamhg') ||
      h.includes('hlswish') ||
      h.includes('hanerix') ||
      h.includes('huntrexus') ||
      h.includes('dohaxe') ||
      h.includes('internetsecurity') ||
      full.includes('/hls2/') ||
      full.includes('/hls3/')
    ) {
      return { referer: 'https://hanerix.com/', origin: 'https://hanerix.com' };
    }
    return { referer: u.origin + '/', origin: u.origin };
  } catch {
    return { referer: 'https://hanerix.com/', origin: 'https://hanerix.com' };
  }
}

/**
 * Direct Rewrite:
 * Keeps segment URLs (.ts, .m4s, .mp4, sub-manifests) pointing DIRECTLY to CDN.
 * Does NOT wrap segment URLs with Render /proxy.
 */
function rewriteM3u8Direct(body, baseUrl) {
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
          return `URI="${abs(uri)}"`;
        });
      }
      if (/^https?:\/\//i.test(t)) return t;
      return abs(t);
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
/**
 * Reescribe el archivo .m3u8 para que TODAS las URLs (sub-playlists, llaves o segmentos .ts/.m4s)
 * pasen por el proxy de Render con sus cabeceras correspondientes.
 */
function rewriteM3u8Proxied(body, baseUrl, originBase) {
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
      
      // Manejo de líneas de metadatos/comentarios e inyección de proxy en URIs de tags (e.g. #EXT-X-KEY)
      if (!t || t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_, uri) => {
          const fullUri = abs(uri);
          return `URI="${originBase}/proxy?url=${encodeURIComponent(fullUri)}"`;
        });
      }

      // Si es una línea de URL (absoluta o relativa), se convierte en URL absoluta y se enruta al /proxy
      const fullSegmentUrl = /^https?:\/\//i.test(t) ? t : abs(t);
      return `${originBase}/proxy?url=${encodeURIComponent(fullSegmentUrl)}`;
    })
    .join('\n');
}

// Endpoint para retransmitir manifiestos y segmentos (.ts / .m4s)
app.get('/proxy', async (req, res) => {
  const target = req.query.url;
  if (!target) return res.status(400).type('text').send('Falta ?url=');

  try {
    const upstream = await fetchUpstream(String(target), req);
    if (!upstream.ok) {
      const t = await upstream.text().catch(() => '');
      return res.status(upstream.status).type('text').send(`Upstream ${upstream.status}: ${t.slice(0, 200)}`);
    }

    cors(res);
    
    // Pasar Content-Type y cabeceras de rango devueltas por el CDN de origen
    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');

    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);

    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    // Si la respuesta es una sub-playlist (.m3u8), también la reescribimos
    if (contentType.includes('mpegurl') || contentType.includes('x-mpegurl') || String(target).includes('.m3u8')) {
      const text = await upstream.text();
      const rewritten = rewriteM3u8Proxied(text, String(target), originOf(req));
      return res.send(rewritten);
    }

    // Para segmentos binarios (.ts, .m4s), pipeamos el stream de Node.js al cliente
    if (upstream.body) {
      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      return res.end();
    } else {
      const buffer = await upstream.arrayBuffer();
      return res.send(Buffer.from(buffer));
    }
  } catch (e) {
    return res.status(500).type('text').send('proxy: ' + e.message);
  }
});

// --- Actualiza los handlers /play/* existentes para usar rewriteM3u8Proxied ---

app.get('/play/lulu', async (req, res) => {
  const embed = req.query.url;
  if (!embed) return res.status(400).type('text').send('Falta ?url=');
  try {
    const resolved = await resolveLulu(String(embed));
    if (!resolved.success) return res.status(502).type('text').send(resolved.error || 'resolve fail');

    const upstream = await fetchUpstream(resolved.url, req);
    if (!upstream.ok) {
      const t = await upstream.text().catch(() => '');
      return res.status(upstream.status).type('text').send(`Upstream ${upstream.status}: ${t.slice(0, 200)}`);
    }

    const text = await upstream.text();
    const rewritten = rewriteM3u8Proxied(text, resolved.url, originOf(req));
    cors(res);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(rewritten);
  } catch (e) {
    return res.status(500).type('text').send('play/lulu: ' + e.message);
  }
});

app.get('/play/hgcloud', async (req, res) => {
  const embed = req.query.url;
  if (!embed) return res.status(400).type('text').send('Falta ?url=');
  try {
    const resolved = await resolveHgcloud(String(embed));
    if (!resolved.success) return res.status(502).type('text').send(resolved.error || 'resolve fail');

    const upstream = await fetchUpstream(resolved.url, req);
    if (!upstream.ok) {
      const t = await upstream.text().catch(() => '');
      return res.status(upstream.status).type('text').send(`Upstream ${upstream.status}: ${t.slice(0, 200)}`);
    }

    const text = await upstream.text();
    const rewritten = rewriteM3u8Proxied(text, resolved.url, originOf(req));
    cors(res);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(rewritten);
  } catch (e) {
    return res.status(500).type('text').send('play/hgcloud: ' + e.message);
  }
});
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
    result.direct_stream = result.url;
    result.proxied = o + '/play/direct?url=' + encodeURIComponent(result.url);
    if (result.mp4) result.proxied_mp4 = result.mp4;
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
    result.direct_stream = result.url;
    result.proxied = o + '/play/lulu?url=' + encodeURIComponent(String(embed));
    result.play = o + '/play/lulu?url=' + encodeURIComponent(String(embed));
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/hgcloud', async (req, res) => {
  const embed = req.query.url;
  if (!embed) return res.status(400).json({ success: false, error: 'Falta ?url=' });
  try {
    const result = await resolveHgcloud(String(embed));
    if (!result.success) return res.status(502).json(result);
    const o = originOf(req);
    result.direct_stream = result.url;
    result.proxied = o + '/play/hgcloud?url=' + encodeURIComponent(String(embed));
    result.play = o + '/play/hgcloud?url=' + encodeURIComponent(String(embed));
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
});




app.get('/play/direct', async (req, res) => {
  const target = req.query.url;
  if (!target) return res.status(400).send('Falta ?url=');
  try {
    const upstream = await fetchUpstream(String(target), req);
    if (!upstream.ok) {
      const t = await upstream.text().catch(() => '');
      return res.status(upstream.status).type('text').send(`Upstream ${upstream.status}: ${t.slice(0, 200)}`);
    }
    const text = await upstream.text();
    const rewritten = rewriteM3u8Direct(text, String(target));
    cors(res);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(rewritten);
  } catch (e) {
    return res.status(500).type('text').send('play/direct: ' + e.message);
  }
});

app.get('/', (_req, res) => {
  res
    .type('text')
    .send(
      'resolver-proxy-render (Optimized for Render Free Tier)\n\n/api/voe\n/api/lulu\n/api/hgcloud\n/play/lulu\n/play/hgcloud\n/play/direct\n/health\n'
    );
});

app.listen(PORT, () => console.log('listening on', PORT));
