const http = require('http');
const https = require('https');

const DEFAULT_PI_CAM_UPSTREAMS = [
  'http://192.168.254.50:8889/picam/',
  'http://100.109.182.59:8889/picam/',
];
const DEFAULT_C920_UPSTREAM = 'http://100.109.182.59:8765/';

function piCamUpstreams(envValue = process.env.PI_CAM_UPSTREAM) {
  if (envValue && envValue.trim()) {
    return envValue.split(',').map((part) => part.trim()).filter(Boolean);
  }
  return DEFAULT_PI_CAM_UPSTREAMS.slice();
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

function normalizePrefix(prefix) {
  if (!prefix.startsWith('/')) prefix = `/${prefix}`;
  if (prefix.length > 1 && prefix.endsWith('/')) prefix = prefix.slice(0, -1);
  return prefix;
}

function upstreamBaseUrl(upstreamBase) {
  const base = new URL(upstreamBase);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base;
}

function resolveUpstream(originalUrl, publicPrefix, upstreamBase) {
  const q = originalUrl.indexOf('?');
  const pathname = q === -1 ? originalUrl : originalUrl.slice(0, q);
  const search = q === -1 ? '' : originalUrl.slice(q + 1);
  const prefix = normalizePrefix(publicPrefix);
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return null;

  let rest = pathname.slice(prefix.length);
  if (rest.startsWith('/')) rest = rest.slice(1);
  if (rest.includes('\\') || rest.includes('\0')) return null;
  let decoded = rest;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return null;
  }
  if (decoded.split('/').includes('..')) return null;

  const base = upstreamBaseUrl(upstreamBase);
  let target;
  try {
    target = new URL(rest, base);
  } catch {
    return null;
  }
  if (target.origin !== base.origin) return null;
  const basePath = base.pathname;
  const bare = basePath.replace(/\/$/, '');
  if (target.pathname !== bare && !target.pathname.startsWith(basePath)) return null;
  target.search = search;
  return target;
}

function mjpegTarget(method, originalUrl, upstreamBase) {
  const verb = String(method || '').toUpperCase();
  if (verb !== 'GET' && verb !== 'HEAD') return { status: 405 };
  let url;
  try {
    url = new URL(originalUrl, 'http://dashboard.local');
  } catch {
    return { status: 400 };
  }
  if (url.search || url.hash) return { status: 404 };
  if (url.pathname !== '/cam/c920' && url.pathname !== '/cam/c920/') return { status: 404 };
  let target;
  try {
    target = new URL(upstreamBase);
  } catch {
    return { status: 400 };
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return { status: 400 };
  target.search = '';
  target.hash = '';
  return { target };
}

function sendPlain(res, status, message) {
  if (!res || res.headersSent || res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(message);
}

function proxyMjpeg(req, res, upstreamBase) {
  const decision = mjpegTarget(req.method, req.originalUrl || req.url || '/', upstreamBase);
  if (!decision.target) {
    if (decision.status === 405) res.set('Allow', 'GET, HEAD');
    const message = decision.status === 405 ? 'Method not allowed' : 'Not found';
    res.status(decision.status).type('text/plain').send(message);
    return;
  }

  const target = decision.target;
  const lib = target.protocol === 'https:' ? https : http;
  const headers = {
    host: target.host,
    accept: 'multipart/x-mixed-replace, image/jpeg, */*',
    'accept-encoding': 'identity',
  };
  const preq = lib.request(target, { method: req.method, headers });
  const connectTimer = setTimeout(() => {
    preq.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }));
  }, 10000);
  if (typeof connectTimer.unref === 'function') connectTimer.unref();

  let upstream = null;
  const stopUpstream = () => {
    clearTimeout(connectTimer);
    if (upstream) upstream.destroy();
    preq.destroy();
  };
  const onClientGone = () => {
    if (!res.writableEnded) stopUpstream();
  };
  req.on('aborted', onClientGone);
  req.on('error', onClientGone);
  res.on('error', onClientGone);
  res.on('close', onClientGone);

  preq.on('response', (pres) => {
    clearTimeout(connectTimer);
    upstream = pres;
    pres.on('error', (err) => {
      console.error(`Camera stream ${target.href} failed: ${err.message}`);
      if (!res.headersSent) sendPlain(res, 502, 'Camera stream failed');
      else if (!res.writableEnded) res.destroy();
      pres.destroy();
    });
    if (res.destroyed || res.writableEnded) {
      stopUpstream();
      return;
    }
    const status = pres.statusCode || 502;
    if (status >= 300 && status < 400) {
      pres.resume();
      if (!res.headersSent) sendPlain(res, 502, 'Camera redirect refused');
      return;
    }
    const out = {};
    if (pres.headers['content-type']) out['content-type'] = pres.headers['content-type'];
    if (pres.headers['cache-control']) out['cache-control'] = pres.headers['cache-control'];
    res.writeHead(status, out);
    if (req.method === 'HEAD') {
      pres.resume();
      res.end();
      return;
    }
    pres.pipe(res);
  });

  preq.on('error', (err) => {
    clearTimeout(connectTimer);
    if (res.destroyed || res.writableEnded) return;
    console.error(`Camera proxy ${target.href} failed: ${err.code || ''} ${err.message}`);
    const code = err.code ? ` (${err.code})` : '';
    sendPlain(res, 502, `Camera upstream unreachable${code}`);
  });
  preq.end();
}

function rewriteBody(body, upstreamBase, publicPrefix) {
  const base = upstreamBaseUrl(upstreamBase);
  const pub = `${normalizePrefix(publicPrefix)}/`;
  const pubBare = pub.slice(0, -1);

  if (base.pathname === '/') {
    body = body.replace(/(["'(])\/(?!\/)/g, `$1${pub}`);
    body = body.split(`${base.origin}/`).join(pub);
    body = body.split(base.origin).join(pubBare);
    return body;
  }

  const path = base.pathname;
  const pathBare = path.replace(/\/$/, '');
  body = body.split(`"${path}`).join(`"${pub}`);
  body = body.split(`'${path}`).join(`'${pub}`);
  body = body.split(`(${path}`).join(`(${pub}`);
  body = body.split(`${base.origin}${path}`).join(pub);
  body = body.split(`${base.origin}${pathBare}`).join(pubBare);
  return body;
}

function rewriteLocation(location, upstreamBase, publicPrefix) {
  if (!location) return location;
  let target;
  try {
    target = new URL(location, upstreamBaseUrl(upstreamBase));
  } catch {
    return location;
  }
  const base = upstreamBaseUrl(upstreamBase);
  if (target.origin !== base.origin) return location;
  const pub = `${normalizePrefix(publicPrefix)}/`;
  const basePath = base.pathname;
  if (target.pathname === basePath || target.pathname.startsWith(basePath)) {
    const rest = target.pathname.slice(basePath.length);
    return `${pub}${rest}${target.search}${target.hash}`;
  }
  if (basePath === '/' ) {
    return `${normalizePrefix(publicPrefix)}${target.pathname}${target.search}${target.hash}`;
  }
  return location;
}

function shouldRewrite(contentType, pathname) {
  const type = String(contentType || '').toLowerCase();
  if (pathname.endsWith('/hls.min.js') || pathname.endsWith('.min.js')) return false;
  if (type.includes('text/html') || type.includes('text/css')) return true;
  if (type.includes('javascript')) return true;
  if (type.includes('mpegurl') || type.includes('m3u8')) return true;
  return false;
}

function filterHeaders(src, dropLength) {
  const out = {};
  for (const [key, value] of Object.entries(src)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower === 'x-frame-options' || lower === 'content-security-policy' || lower === 'content-security-policy-report-only') {
      continue;
    }
    if (dropLength && lower === 'content-length') continue;
    if (lower === 'content-encoding') continue;
    out[key] = value;
  }
  return out;
}

function rewriteSetCookie(cookie, publicPrefix) {
  const pub = `${normalizePrefix(publicPrefix)}/`;
  let next = String(cookie).replace(/;\s*Domain=[^;]*/i, '');
  next = next.replace(/;\s*Secure\b/i, '');
  if (/;\s*Path=/i.test(next)) {
    next = next.replace(/;\s*Path=[^;]*/i, `; Path=${pub}`);
  } else {
    next += `; Path=${pub}`;
  }
  return next;
}

function applyResponseHeaders(out, src, upstreamBase, publicPrefix) {
  if (src.location) {
    const locations = Array.isArray(src.location) ? src.location : [src.location];
    out.location = locations.map((loc) => rewriteLocation(loc, upstreamBase, publicPrefix));
    if (out.location.length === 1) out.location = out.location[0];
  }
  if (src['set-cookie']) {
    const cookies = Array.isArray(src['set-cookie']) ? src['set-cookie'] : [src['set-cookie']];
    out['set-cookie'] = cookies.map((cookie) => rewriteSetCookie(cookie, publicPrefix));
  }
}

function proxyHttp(req, res, { publicPrefix, upstreamBase }) {
  const target = resolveUpstream(req.originalUrl || req.url, publicPrefix, upstreamBase);
  if (!target) {
    res.status(400).type('text/plain').send('Bad camera path');
    return;
  }

  const lib = target.protocol === 'https:' ? https : http;
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'content-length' || lower === 'accept-encoding' || lower === 'transfer-encoding') {
      continue;
    }
    headers[key] = value;
  }
  headers.host = target.host;
  headers['accept-encoding'] = 'identity';

  const preq = lib.request(target, { method: req.method, headers }, (pres) => {
    clearTimeout(connectTimer);
    const ctype = pres.headers['content-type'] || '';
    const rewrite = shouldRewrite(ctype, target.pathname) && (pres.statusCode || 0) < 300;
    if (!rewrite) {
      const out = filterHeaders(pres.headers, false);
      applyResponseHeaders(out, pres.headers, upstreamBase, publicPrefix);
      res.writeHead(pres.statusCode || 502, out);
      pres.pipe(res);
      res.on('close', () => {
        if (!res.writableEnded) {
          pres.destroy();
          preq.destroy();
        }
      });
      return;
    }

    const chunks = [];
    let size = 0;
    let tooBig = false;
    pres.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1500000) tooBig = true;
      else chunks.push(chunk);
    });
    pres.on('end', () => {
      if (res.headersSent) return;
      if (tooBig) {
        res.status(502).type('text/plain').send('Camera page too large');
        return;
      }
      const text = rewriteBody(Buffer.concat(chunks).toString('utf8'), upstreamBase, publicPrefix);
      const buf = Buffer.from(text);
      const out = filterHeaders(pres.headers, true);
      applyResponseHeaders(out, pres.headers, upstreamBase, publicPrefix);
      out['content-length'] = Buffer.byteLength(buf);
      out['content-type'] = ctype || 'text/html; charset=utf-8';
      res.writeHead(pres.statusCode || 200, out);
      res.end(buf);
    });
  });

  const connectTimer = setTimeout(() => {
    preq.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }));
  }, 10000);

  preq.on('error', (err) => {
    clearTimeout(connectTimer);
    console.error(`Camera proxy ${target.href} failed: ${err.code || ''} ${err.message}`);
    if (!res.headersSent) {
      const code = err.code ? ` (${err.code})` : '';
      res.status(502).type('text/plain').send(`Camera upstream unreachable${code}`);
    }
  });

  req.pipe(preq);
}

function proxyUpgrade(req, socket, head, publicPrefix, upstreamBase) {
  const target = resolveUpstream(req.url || '/', publicPrefix, upstreamBase);
  if (!target) {
    socket.destroy();
    return;
  }
  const lib = target.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: target.host };
  const preq = lib.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port,
    path: `${target.pathname}${target.search}`,
    method: 'GET',
    headers,
  });
  preq.on('upgrade', (pres, upstreamSocket, upstreamHead) => {
    const lines = [`HTTP/1.1 ${pres.statusCode} ${pres.statusMessage || 'Switching Protocols'}`];
    for (const [key, value] of Object.entries(pres.headers)) {
      const items = Array.isArray(value) ? value : [value];
      for (const item of items) lines.push(`${key}: ${item}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (upstreamHead && upstreamHead.length) socket.write(upstreamHead);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
    upstreamSocket.on('error', () => socket.destroy());
    socket.on('error', () => upstreamSocket.destroy());
  });
  preq.on('error', () => socket.destroy());
  preq.on('response', (pres) => {
    const body = `HTTP/1.1 ${pres.statusCode} ${pres.statusMessage || ''}\r\nConnection: close\r\n\r\n`;
    socket.end(body);
    pres.resume();
  });
  if (head && head.length) preq.write(head);
  preq.end();
}

module.exports = {
  DEFAULT_PI_CAM_UPSTREAMS,
  DEFAULT_C920_UPSTREAM,
  piCamUpstreams,
  mjpegTarget,
  proxyMjpeg,
  resolveUpstream,
  rewriteBody,
  rewriteLocation,
  proxyHttp,
  proxyUpgrade,
};
