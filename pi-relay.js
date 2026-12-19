const http = require('http');
const https = require('https');
const { RTCPeerConnection, useH264 } = require('werift');
const { WebSocketServer } = require('ws');
const { H264Depacketizer, RtpReorder, annexB, nalType } = require('./h264-depacketizer');

const H264_PROFILES = ['42e01f', '42001f', '4d001f', '4d0029', '64001f', '640028', '640029', '640032'];

function whepUrl(pageUrl) {
  const url = new URL(pageUrl);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return new URL('whep', url).href;
}

function h264PayloadTypes(sdp) {
  const types = new Set();
  let video = false;
  for (const line of String(sdp || '').split(/\r?\n/)) {
    if (line.startsWith('m=')) video = line.startsWith('m=video');
    if (!video) continue;
    const match = line.match(/^a=rtpmap:(\d+)\s+H264\/90000/i);
    if (match) types.add(Number(match[1]));
  }
  return types;
}

function h264Codecs() {
  return H264_PROFILES.map((profile) => useH264({
    parameters: `profile-level-id=${profile};packetization-mode=1;level-asymmetry-allowed=1`,
  }));
}

class PiCameraRelay {
  constructor(pageUrls, label = 'Pi camera') {
    this.label = label;
    this.pageUrls = (Array.isArray(pageUrls) ? pageUrls : [pageUrls]).filter((url) => {
      try {
        whepUrl(url);
        return true;
      } catch {
        console.error(`${this.label} ignoring invalid upstream ${url}`);
        return false;
      }
    });
    this.pageUrl = this.pageUrls[0] || null;
    this.whep = this.pageUrl ? whepUrl(this.pageUrl) : null;
    this.clients = new Set();
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('connection', (ws) => this.addClient(ws));
    this.pc = null;
    this.ready = false;
    this.sessionUrl = null;
    this.starting = null;
    this.stopTimer = null;
    this.mediaArrived = null;
    this.sps = null;
    this.pps = null;
    this.lastKeyframe = null;
    this.depacketizer = new H264Depacketizer();
    this.reorder = new RtpReorder();
    this.currentTs = null;
    this.currentNals = [];
    this.payloadTypes = new Set();
    this.pliTimer = null;
    this.rtpUnsub = null;
    this.stateUnsub = null;
    this.connectAbort = null;
    this.epoch = 0;
  }

  handleUpgrade(req, socket, head) {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  addClient(ws) {
    clearTimeout(this.stopTimer);
    this.clients.add(ws);
    ws.gotKey = false;
    ws.on('close', () => this.removeClient(ws));
    ws.on('error', () => this.removeClient(ws));
    if (this.lastKeyframe) {
      this.send(ws, this.lastKeyframe);
      ws.gotKey = true;
      this.sendText(ws, { type: 'live' });
    }
    const follow = () => {
      this.ensureStarted().then(() => {
        if (!this.clients.has(ws) || this.ready) return;
        follow();
      }).catch((err) => {
        if (!this.clients.has(ws)) return;
        if (err && err.code === 'stopped') {
          if (this.clients.has(ws)) follow();
          return;
        }
        console.error(`${this.label} relay failed: ${err.message}`);
        this.sendText(ws, { type: 'error', message: publicError(err, this.label) });
      });
    };
    follow();
  }

  removeClient(ws) {
    this.clients.delete(ws);
    if (this.clients.size === 0) {
      clearTimeout(this.stopTimer);
      this.stopTimer = setTimeout(() => {
        if (this.clients.size === 0) this.stop();
      }, 1500);
    }
  }

  ensureStarted() {
    if (this.ready && this.peerAlive()) return Promise.resolve();
    if (this.pc && !this.peerAlive()) this.resetPeer();
    if (!this.starting) {
      const run = this.start();
      let tracked;
      tracked = run.finally(() => {
        if (this.starting === tracked) this.starting = null;
      });
      this.starting = tracked;
    }
    return this.starting;
  }

  peerAlive() {
    const state = this.pc && this.pc.connectionState;
    return state === 'connected' || state === 'connecting' || state === 'new';
  }

  async start() {
    const epoch = this.epoch;
    let lastErr;
    for (let i = 0; i < this.pageUrls.length; i++) {
      if (!this.stillCurrent(epoch)) throw new RelayStopped();
      const pageUrl = this.pageUrls[i];
      const whep = whepUrl(pageUrl);
      const last = i === this.pageUrls.length - 1;
      this.pageUrl = pageUrl;
      this.whep = whep;
      const probe = new AbortController();
      this.connectAbort = probe;
      const answers = await readerAnswers(pageUrl, probe.signal);
      if (this.connectAbort === probe) this.connectAbort = null;
      if (epoch !== this.epoch) throw new RelayStopped();
      if (!answers) {
        console.error(`${this.label} ${pageUrl} did not answer`);
      }
      console.log(`${this.label} relay connecting to ${whep}`);
      try {
        await this.openPeer(whep, last ? 12000 : 5000, epoch);
        if (epoch !== this.epoch) throw new RelayStopped();
        if (this.clients.size === 0) {
          this.resetPeer();
          throw new RelayStopped();
        }
        this.ready = true;
        this.watchPeer(this.pc, epoch);
        console.log(`${this.label} relay using ${pageUrl}`);
        return;
      } catch (err) {
        if (epoch !== this.epoch) throw new RelayStopped();
        if (!(err && err.code === 'stopped')) {
          lastErr = err;
          console.error(`${this.label} ${pageUrl} failed: ${err.message}`);
        }
        if (this.epoch === epoch) this.resetPeer();
        if (err && err.code === 'stopped') throw err;
      }
    }
    if (!this.stillCurrent(epoch)) throw new RelayStopped();
    throw lastErr || new Error(`${this.label} unreachable`);
  }

  stillCurrent(epoch) {
    return epoch === this.epoch && this.clients.size > 0;
  }

  async openPeer(whep, mediaTimeoutMs, epoch) {
    if (epoch !== this.epoch) throw new RelayStopped();
    const pc = new RTCPeerConnection({
      iceServers: [],
      iceUseDefaultStunServer: false,
      codecs: { video: h264Codecs() },
    });
    const abort = new AbortController();
    try {
      if (epoch !== this.epoch) throw new RelayStopped();
      this.pc = pc;
      this.connectAbort = abort;
      this.mediaArrived = deferred();
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.ontrack = (event) => {
        if (epoch !== this.epoch || this.pc !== pc) return;
        this.onTrack(event);
      };
      await this.negotiate(pc, whep, mediaTimeoutMs, abort.signal, epoch);
      if (epoch !== this.epoch || this.pc !== pc) throw new RelayStopped();
    } catch (err) {
      this.abandon(pc, abort);
      if (epoch !== this.epoch) throw new RelayStopped();
      throw err;
    }
  }

  abandon(pc, abort) {
    if (this.connectAbort === abort) this.connectAbort = null;
    try { abort.abort(); } catch { /* already aborted */ }
    if (this.pc === pc) this.pc = null;
    try { pc.close(); } catch { /* already closed */ }
  }

  async negotiate(pc, whep, mediaTimeoutMs, stopSignal, epoch) {

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const local = pc.localDescription && pc.localDescription.sdp;
    if (!local || !local.includes('a=candidate')) {
      throw new Error(`${this.label} WebRTC gathered no local candidates`);
    }

    const response = await cameraRequest(whep, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: local,
      signal: abortAfter(stopSignal, 4000),
      timeoutMs: 4000,
    });
    const answer = response.text;
    const location = response.headers.location;
    const sessionUrl = location ? new URL(location, whep).href : null;
    if (epoch !== this.epoch || this.pc !== pc) {
      if (sessionUrl) cameraRequest(sessionUrl, { method: 'DELETE', timeoutMs: 2000 }).catch(() => {});
      throw new RelayStopped();
    }
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(`${this.label} WebRTC failed (${response.status})`);
    }
    if (sessionUrl) this.sessionUrl = sessionUrl;

    this.payloadTypes = h264PayloadTypes(answer);
    if (this.payloadTypes.size === 0) {
      throw new Error(`${this.label} is not sending H264`);
    }
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    await waitForMedia(pc, this.mediaArrived.promise, mediaTimeoutMs, this.label);
  }

  onTrack(event) {
    if (!event.track || event.track.kind !== 'video') return;
    const ask = () => {
      const ssrc = event.track.ssrc;
      if (ssrc == null || !event.receiver) return;
      event.receiver.sendRtcpPLI(ssrc).catch(() => {});
    };
    ask();
    clearInterval(this.pliTimer);
    this.pliTimer = setInterval(ask, 2000);
    if (this.rtpUnsub) this.rtpUnsub();
    const sub = event.track.onReceiveRtp.subscribe((rtp) => {
      try {
        this.onRtp(rtp);
      } catch (err) {
        console.error(`${this.label} RTP error`, err.message);
      }
    });
    this.rtpUnsub = () => sub.unSubscribe();
  }

  watchPeer(pc, epoch) {
    if (!pc || !pc.connectionStateChange) return;
    let sub;
    const unsub = () => {
      try { if (sub) sub.unSubscribe(); } catch { /* already gone */ }
    };
    sub = pc.connectionStateChange.subscribe((state) => {
      if (state !== 'failed' && state !== 'disconnected' && state !== 'closed') return;
      unsub();
      if (this.stateUnsub === unsub) this.stateUnsub = null;
      this.onPeerLost(epoch);
    });
    this.stateUnsub = unsub;
  }

  onPeerLost(epoch) {
    if (epoch !== this.epoch) return;
    if (this.clients.size === 0) {
      this.stop();
      return;
    }
    console.error(`${this.label} WebRTC dropped, reconnecting`);
    this.resetPeer();
    this.ensureStarted().catch((err) => {
      if (!err || err.code === 'stopped') return;
      console.error(`${this.label} relay failed: ${err.message}`);
      for (const ws of this.clients) {
        this.sendText(ws, { type: 'error', message: publicError(err, this.label) });
      }
    });
  }

  onRtp(rtp) {
    if (!rtp || !rtp.header || !this.payloadTypes.has(rtp.header.payloadType)) return;
    if (this.mediaArrived) this.mediaArrived.resolve();
    const packets = this.reorder.push(rtp.header.sequenceNumber, rtp);
    for (const packet of packets) this.consume(packet);
  }

  consume(packet) {
    const ts = packet.header.timestamp;
    if (this.currentTs !== null && ts !== this.currentTs && this.currentNals.length) {
      this.emitAccessUnit(this.currentNals);
      this.currentNals = [];
    }
    this.currentTs = ts;
    const nals = this.depacketizer.push(packet.payload);
    for (const nal of nals) this.currentNals.push(nal);
    if (packet.header.marker && this.currentNals.length) {
      this.emitAccessUnit(this.currentNals);
      this.currentNals = [];
      this.currentTs = null;
    }
  }

  emitAccessUnit(nals) {
    let idr = false;
    for (const nal of nals) {
      const kind = nalType(nal);
      if (kind === 7) this.sps = nal;
      else if (kind === 8) this.pps = nal;
      else if (kind === 5) idr = true;
    }
    let unit = nals;
    if (idr) {
      const prefix = [];
      if (this.sps && !nals.some((nal) => nalType(nal) === 7)) prefix.push(this.sps);
      if (this.pps && !nals.some((nal) => nalType(nal) === 8)) prefix.push(this.pps);
      unit = prefix.concat(nals);
    }
    const buf = annexB(unit);
    if (idr) this.lastKeyframe = buf;
    for (const ws of this.clients) {
      if (idr) ws.gotKey = true;
      if (!ws.gotKey) continue;
      this.send(ws, buf);
      if (idr) this.sendText(ws, { type: 'live' });
    }
  }

  send(ws, buf) {
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > 2000000) return;
    ws.send(buf);
  }

  sendText(ws, message) {
    if (ws.readyState !== 1) return;
    ws.send(JSON.stringify(message));
  }

  resetPeer() {
    clearInterval(this.pliTimer);
    this.pliTimer = null;
    if (this.stateUnsub) {
      this.stateUnsub();
      this.stateUnsub = null;
    }
    if (this.rtpUnsub) {
      this.rtpUnsub();
      this.rtpUnsub = null;
    }
    if (this.connectAbort) {
      try { this.connectAbort.abort(); } catch { /* already aborted */ }
      this.connectAbort = null;
    }
    const pc = this.pc;
    this.pc = null;
    this.ready = false;
    this.mediaArrived = null;
    const sessionUrl = this.sessionUrl;
    this.sessionUrl = null;
    this.depacketizer = new H264Depacketizer();
    this.reorder = new RtpReorder();
    this.currentNals = [];
    this.currentTs = null;
    this.forgetPicture();
    if (pc) {
      try { pc.close(); } catch { /* already closed */ }
    }
    if (sessionUrl) {
      cameraRequest(sessionUrl, { method: 'DELETE', timeoutMs: 2000 }).catch(() => {});
    }
  }

  forgetPicture() {
    const hadPicture = this.lastKeyframe != null;
    this.sps = null;
    this.pps = null;
    this.lastKeyframe = null;
    for (const ws of this.clients) {
      ws.gotKey = false;
      if (hadPicture) this.sendText(ws, { type: 'reset' });
    }
  }

  stop() {
    this.epoch += 1;
    this.starting = null;
    clearTimeout(this.stopTimer);
    this.stopTimer = null;
    this.resetPeer();
    console.log(`${this.label} relay stopped`);
  }
}

class RelayStopped extends Error {
  constructor() {
    super('Pi camera relay stopped');
    this.code = 'stopped';
  }
}

function publicError(err, label = 'Pi camera') {
  const message = err && err.message ? err.message : `${label} unreachable`;
  if (message.startsWith(label)) return message;
  const code = err && err.code ? ` (${err.code})` : '';
  return `${label} unreachable${code}`;
}

function cameraRequest(urlString, options = {}) {
  const method = options.method || 'GET';
  const timeoutMs = options.timeoutMs || 4000;
  const redirects = options.redirects || 0;
  const signal = options.signal;
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlString);
    } catch (err) {
      reject(err);
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new Error('camera URL must be http or https'));
      return;
    }
    const lib = url.protocol === 'https:' ? https : http;
    const headers = Object.assign({}, options.headers || {});
    if (options.body && headers['Content-Length'] == null && headers['content-length'] == null) {
      headers['Content-Length'] = Buffer.byteLength(options.body);
    }
    let settled = false;
    const settle = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    const req = lib.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (method === 'GET' && location && status >= 300 && status < 400 && redirects < 3) {
          let next;
          try {
            next = new URL(location, url);
          } catch (err) {
            settle(err);
            return;
          }
          if (next.host !== url.host) {
            settle(null, { status, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') });
            return;
          }
          settle(null, cameraRequest(next.href, {
            method,
            headers: options.headers,
            signal,
            timeoutMs,
            redirects: redirects + 1,
          }));
          return;
        }
        settle(null, { status, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', (err) => settle(err));
      res.on('close', () => {
        if (!res.complete) settle(new Error('camera response closed'));
      });
    });
    const timer = setTimeout(() => {
      req.destroy(new Error('camera request timed out'));
    }, timeoutMs);
    const onAbort = () => req.destroy(new Error('camera request aborted'));
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    req.on('error', (err) => settle(err));
    req.on('close', () => {
      if (!settled) settle(new Error('camera request closed'));
    });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    if (options.body) req.write(options.body);
    req.end();
  });
}

function abortAfter(signal, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  if (typeof timer.unref === 'function') timer.unref();
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  ctrl.signal.addEventListener('abort', () => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }, { once: true });
  return ctrl.signal;
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function readerAnswers(pageUrl, signal) {
  return cameraRequest(pageUrl, {
    method: 'GET',
    signal: abortAfter(signal, 4000),
    timeoutMs: 4000,
  }).then((response) => response.status >= 200 && response.status < 400)
    .catch((err) => {
      console.error(`camera reader ${pageUrl} failed: ${err.code || err.message}`);
      return false;
    });
}

function waitForMedia(pc, firstPacket, mediaTimeoutMs = 12000, label = 'Pi camera') {
  return new Promise((resolve, reject) => {
    let sub;
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sub) sub.unSubscribe();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error(`${label} WebRTC timed out`)), mediaTimeoutMs);
    if (firstPacket) firstPacket.then(() => finish());
    sub = pc.connectionStateChange.subscribe((state) => {
      if (state === 'failed' || state === 'closed') finish(new Error(`${label} WebRTC failed`));
    });
  });
}

module.exports = {
  PiCameraRelay,
  readerAnswers,
  cameraRequest,
  whepUrl,
  h264PayloadTypes,
};
