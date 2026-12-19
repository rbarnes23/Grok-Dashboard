const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  DEFAULT_PI_CAM_UPSTREAMS,
  DEFAULT_C920_UPSTREAM,
  piCamUpstreams,
  c920Upstreams,
} = require('../camera-proxy');
const { H264Depacketizer, RtpReorder, annexB } = require('../h264-depacketizer');
const { PiCameraRelay, readerAnswers, cameraRequest, whepUrl, h264PayloadTypes } = require('../pi-relay');

const PI = 'http://100.109.182.59:8889/picam';
const C920 = 'http://100.109.182.59:8889/c920';

test('defaults are the given WebRTC camera URLs', () => {
  assert.deepEqual(DEFAULT_PI_CAM_UPSTREAMS, [PI]);
  assert.equal(DEFAULT_C920_UPSTREAM, C920);
  assert.deepEqual(piCamUpstreams(''), [PI]);
  assert.deepEqual(c920Upstreams(''), [C920]);
  assert.deepEqual(c920Upstreams('not a url'), [C920]);
  assert.deepEqual(c920Upstreams(','), [C920]);
  assert.deepEqual(piCamUpstreams('ftp://example.invalid/picam/'), [PI]);
  assert.equal(whepUrl(PI), 'http://100.109.182.59:8889/picam/whep');
  assert.equal(whepUrl(C920), 'http://100.109.182.59:8889/c920/whep');
  assert.equal(whepUrl('http://100.109.182.59:8889/picam/'), 'http://100.109.182.59:8889/picam/whep');
});

test('an invalid camera upstream does not throw while the relay loads', async () => {
  const relay = new PiCameraRelay(['not a url', ','], 'C920');
  assert.deepEqual(relay.pageUrls, []);
  assert.equal(relay.whep, null);
  relay.clients.add({ readyState: 1, gotKey: false, send() {} });
  await assert.rejects(relay.ensureStarted(), /C920 unreachable/);
  relay.stop();
  await new Promise((resolve) => relay.wss.close(resolve));
});

test('the page plays both cameras through same-origin websockets', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /<video id="video-pi"/);
  assert.match(html, /<video id="video-c920"/);
  assert.match(html, /\/cam\/picam\/live/);
  assert.match(html, /\/cam\/c920\/live/);
  assert.equal(html.includes('100.109.182.59'), false);
  assert.equal(html.includes('8765'), false);
  assert.equal(html.includes('<img id="video-c920"'), false);
  assert.match(html, /Video player failed to load/);
  const sliderAt = html.indexOf("slider.addEventListener('input'");
  const startAt = html.indexOf("armCamera('pi_cam', startPi)");
  assert.ok(sliderAt > 0 && startAt > sliderAt);
});

test('camera reader probe accepts only a page that answers', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/picam' || req.url === '/c920') {
      res.writeHead(302, { Location: `${req.url}/` });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>camera</html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const realFetch = global.fetch;
  try {
    global.fetch = undefined;
    assert.equal(await readerAnswers(`http://127.0.0.1:${port}/picam`), true);
    assert.equal(await readerAnswers(`http://127.0.0.1:${port}/c920`), true);
    assert.equal(await readerAnswers(`http://127.0.0.1:${port}/picam/`), true);
    assert.equal(await readerAnswers('http://127.0.0.1:9/picam'), false);
  } finally {
    global.fetch = realFetch;
    server.close();
  }
});

test('a camera response that closes early does not hang', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': '100' });
    res.write('partial');
    res.socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const started = Date.now();
  try {
    await assert.rejects(cameraRequest(`http://127.0.0.1:${port}/picam`, { timeoutMs: 1500 }));
    assert.ok(Date.now() - started < 1000);
  } finally {
    server.close();
  }
});

test('H264 RTP depacketizer reassembles single NAL, STAP-A, and FU-A', () => {
  const dep = new H264Depacketizer();
  assert.deepEqual(dep.push(Buffer.from([0x67, 0x01])).map((n) => [...n]), [[0x67, 0x01]]);

  const stap = Buffer.from([0x78, 0x00, 0x02, 0x67, 0xaa, 0x00, 0x02, 0x68, 0xbb]);
  const stapNals = dep.push(stap).map((n) => [...n]);
  assert.deepEqual(stapNals, [[0x67, 0xaa], [0x68, 0xbb]]);

  const fu = new H264Depacketizer();
  assert.deepEqual(fu.push(Buffer.from([0x7c, 0x85, 0x11, 0x22])), []);
  const done = fu.push(Buffer.from([0x7c, 0x45, 0x33, 0x44]));
  assert.deepEqual([...done[0]], [0x65, 0x11, 0x22, 0x33, 0x44]);
  assert.ok(annexB(done).subarray(0, 4).equals(Buffer.from([0, 0, 0, 1])));
});

test('RTP reorder drops packets that were already delivered', () => {
  const reorder = new RtpReorder(2);
  assert.deepEqual(reorder.push(10, 'a'), ['a']);
  for (let i = 0; i < 5; i++) assert.deepEqual(reorder.push(9, 'stale'), []);
  assert.equal(reorder.buffer.size, 0);
  assert.deepEqual(reorder.push(12, 'd'), []);
  assert.deepEqual(reorder.push(11, 'c'), ['c', 'd']);

  const wrapped = new RtpReorder(4);
  assert.deepEqual(wrapped.push(65535, 'a'), ['a']);
  assert.deepEqual(wrapped.push(65534, 'old'), []);
  assert.deepEqual(wrapped.push(1, 'c'), []);
  assert.deepEqual(wrapped.push(0, 'b'), ['b', 'c']);
});

test('stopping a relay clears the previous picture and does not stay ready', async () => {
  const relay = new PiCameraRelay(C920, 'C920');
  const messages = [];
  const ws = {
    readyState: 1,
    gotKey: true,
    send(data) { messages.push(String(data)); },
  };
  relay.clients.add(ws);
  relay.lastKeyframe = Buffer.from([1, 2, 3]);
  relay.sps = Buffer.from([7]);
  relay.pps = Buffer.from([8]);
  const pending = relay.ensureStarted();
  relay.stop();
  await assert.rejects(pending, (err) => err && err.code === 'stopped');
  assert.equal(relay.ready, false);
  assert.equal(relay.pc, null);
  assert.equal(relay.lastKeyframe, null);
  assert.equal(relay.sps, null);
  assert.equal(ws.gotKey, false);
  assert.ok(messages.some((item) => item.includes('"reset"')));
  relay.clients.clear();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(relay.ready, false);
  await new Promise((resolve) => relay.wss.close(resolve));
});

test('a finished relay start is not reused', async () => {
  const relay = new PiCameraRelay('http://127.0.0.1:9/picam/');
  relay.clients.add({ readyState: 1, gotKey: false, send() {} });
  const first = relay.ensureStarted();
  await assert.rejects(first);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(relay.starting, null);
  const second = relay.ensureStarted();
  assert.notStrictEqual(second, first);
  await assert.rejects(second);
  relay.stop();
  await new Promise((resolve) => relay.wss.close(resolve));
});

test('a failed peer is restarted instead of staying ready', async () => {
  const relay = new PiCameraRelay('http://127.0.0.1:9/c920/', 'C920');
  const messages = [];
  const ws = {
    readyState: 1,
    gotKey: true,
    send(data) { messages.push(String(data)); },
  };
  relay.clients.add(ws);
  relay.ready = true;
  relay.lastKeyframe = Buffer.from([9]);
  relay.pc = {
    connectionState: 'failed',
    close() {},
    connectionStateChange: { subscribe() { return { unSubscribe() {} }; } },
  };
  await assert.rejects(relay.ensureStarted());
  assert.equal(relay.ready, false);
  assert.equal(relay.lastKeyframe, null);
  assert.equal(ws.gotKey, false);
  assert.ok(messages.some((item) => item.includes('"reset"')));
  relay.stop();
  await new Promise((resolve) => relay.wss.close(resolve));
});

test('answer SDP reports H264 payload types only', () => {
  const sdp = [
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 97',
    'a=rtpmap:96 H264/90000',
    'a=rtpmap:97 rtx/90000',
  ].join('\r\n');
  assert.deepEqual([...h264PayloadTypes(sdp)], [96]);
});
