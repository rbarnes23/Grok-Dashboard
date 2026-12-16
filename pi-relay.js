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
  constructor(pageUrls) {
    this.pageUrls = Array.isArray(pageUrls) ? pageUrls : [pageUrls];
    this.pageUrl = this.pageUrls[0];
    this.whep = whepUrl(this.pageUrl);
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
    this.ensureStarted().catch((err) => {
      console.error(`Pi camera relay failed: ${err.message}`);
      this.sendText(ws, { type: 'error', message: publicError(err) });
    });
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
    if (this.ready) return Promise.resolve();
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  async start() {
    let lastErr;
    for (let i = 0; i < this.pageUrls.length; i++) {
      const pageUrl = this.pageUrls[i];
      const whep = whepUrl(pageUrl);
      const last = i === this.pageUrls.length - 1;
      this.pageUrl = pageUrl;
      this.whep = whep;
      console.log(`Pi camera relay connecting to ${whep}`);
      try {
        await this.openPeer(whep, last ? 12000 : 5000);
        this.ready = true;
        console.log(`Pi camera relay using ${pageUrl}`);
        return;
      } catch (err) {
        lastErr = err;
        console.error(`Pi camera ${pageUrl} failed: ${err.message}`);
        this.resetPeer();
      }
    }
    throw lastErr || new Error('Pi camera unreachable');
  }

  async openPeer(whep, mediaTimeoutMs) {
    const pc = new RTCPeerConnection({
      iceServers: [],
      iceUseDefaultStunServer: false,
      codecs: { video: h264Codecs() },
    });
    this.pc = pc;
    this.mediaArrived = deferred();
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.ontrack = (event) => this.onTrack(event);
    await this.negotiate(pc, whep, mediaTimeoutMs);
  }

  async negotiate(pc, whep, mediaTimeoutMs) {

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const local = pc.localDescription && pc.localDescription.sdp;
    if (!local || !local.includes('a=candidate')) {
      throw new Error('Pi camera WebRTC gathered no local candidates');
    }

    const response = await fetch(whep, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: local,
      signal: AbortSignal.timeout(4000),
    });
    const answer = await response.text();
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(`Pi camera WebRTC failed (${response.status})`);
    }
    const location = response.headers.get('location');
    if (location) this.sessionUrl = new URL(location, whep).href;

    this.payloadTypes = h264PayloadTypes(answer);
    if (this.payloadTypes.size === 0) {
      throw new Error('Pi camera is not sending H264');
    }
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    await waitForMedia(pc, this.mediaArrived.promise, mediaTimeoutMs);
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
        console.error('Pi camera RTP error', err.message);
      }
    });
    this.rtpUnsub = () => sub.unSubscribe();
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
    if (this.rtpUnsub) {
      this.rtpUnsub();
      this.rtpUnsub = null;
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
    if (pc) {
      try { pc.close(); } catch { /* already closed */ }
    }
    if (sessionUrl) {
      fetch(sessionUrl, { method: 'DELETE' }).catch(() => {});
    }
  }

  stop() {
    this.resetPeer();
    console.log('Pi camera relay stopped');
  }
}

function publicError(err) {
  const message = err && err.message ? err.message : 'Pi camera unreachable';
  if (message.startsWith('Pi camera')) return message;
  return 'Pi camera unreachable';
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function waitForMedia(pc, firstPacket, mediaTimeoutMs = 12000) {
  if (pc.connectionState === 'connected') return Promise.resolve();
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
    const timer = setTimeout(() => finish(new Error('Pi camera WebRTC timed out')), mediaTimeoutMs);
    if (firstPacket) firstPacket.then(() => finish());
    sub = pc.connectionStateChange.subscribe((state) => {
      if (state === 'connected') finish();
      else if (state === 'failed' || state === 'closed') finish(new Error('Pi camera WebRTC failed'));
    });
  });
}

module.exports = {
  PiCameraRelay,
  whepUrl,
  h264PayloadTypes,
};
