const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveUpstream, rewriteBody, rewriteLocation, mjpegTarget, DEFAULT_PI_CAM_UPSTREAMS, DEFAULT_C920_UPSTREAM, piCamUpstreams } = require('../camera-proxy');
const { H264Depacketizer, RtpReorder, annexB } = require('../h264-depacketizer');
const { PiCameraRelay, whepUrl, h264PayloadTypes } = require('../pi-relay');

const PI = 'http://100.109.182.59:8889/picam/';
const C920 = 'http://100.109.182.59:8080/';

test('defaults are the given camera URLs', () => {
  assert.deepEqual(DEFAULT_PI_CAM_UPSTREAMS, [
    'http://192.168.254.50:8889/picam/',
    'http://100.109.182.59:8889/picam/',
  ]);
  assert.equal(DEFAULT_C920_UPSTREAM, 'http://100.109.182.59:8080/');
  assert.equal(whepUrl(DEFAULT_PI_CAM_UPSTREAMS[0]), 'http://192.168.254.50:8889/picam/whep');
  assert.equal(whepUrl(DEFAULT_PI_CAM_UPSTREAMS[1]), 'http://100.109.182.59:8889/picam/whep');
  assert.deepEqual(piCamUpstreams('http://192.168.254.50:8889/picam/, http://100.109.182.59:8889/picam/'), DEFAULT_PI_CAM_UPSTREAMS);
});

test('camera paths stay on the known Pi address', () => {
  assert.equal(whepUrl(PI), 'http://100.109.182.59:8889/picam/whep');
  assert.equal(whepUrl('http://192.168.254.50:8889/picam/'), 'http://192.168.254.50:8889/picam/whep');
  assert.equal(
    resolveUpstream('/cam/picam/whep', '/cam/picam', PI).href,
    'http://100.109.182.59:8889/picam/whep'
  );
  assert.equal(
    resolveUpstream('/cam/c920/', '/cam/c920', C920).href,
    'http://100.109.182.59:8080/'
  );
  assert.equal(
    resolveUpstream('/cam/c920/?action=stream', '/cam/c920', C920).href,
    'http://100.109.182.59:8080/?action=stream'
  );
  assert.equal(
    resolveUpstream('/cam/c920/stream', '/cam/c920', C920).href,
    'http://100.109.182.59:8080/stream'
  );
});

test('C920 route is only a GET of the configured stream', () => {
  const ok = mjpegTarget('GET', '/cam/c920/', C920);
  assert.equal(ok.target.href, 'http://100.109.182.59:8080/');
  assert.equal(mjpegTarget('HEAD', '/cam/c920', C920).target.href, 'http://100.109.182.59:8080/');
  assert.equal(mjpegTarget('POST', '/cam/c920/', C920).status, 405);
  assert.equal(mjpegTarget('GET', '/cam/c920/?action=stream', C920).status, 404);
  assert.equal(mjpegTarget('GET', '/cam/c920/stream', C920).status, 404);
  assert.equal(mjpegTarget('GET', '/cam/c920/../secret', C920).status, 404);
});

test('proxy rejects paths that escape the camera prefix', () => {
  assert.equal(resolveUpstream('/cam/c920/../../etc/passwd', '/cam/c920', C920), null);
  assert.equal(resolveUpstream('/cam/picam/%2e%2e/secret', '/cam/picam', PI), null);
  assert.equal(resolveUpstream('/other', '/cam/c920', C920), null);
});

test('rewritten camera HTML does not contain the Tailscale address', () => {
  const html = '<img src="/?action=stream"><img src="http://100.109.182.59:8080/stream">';
  const out = rewriteBody(html, C920, '/cam/c920');
  assert.equal(out.includes('100.109.182.59'), false);
  assert.match(out, /src="\/cam\/c920\/\?action=stream"/);
  assert.match(out, /src="\/cam\/c920\/stream"/);
  assert.equal(
    rewriteLocation('http://100.109.182.59:8080/stream.html', C920, '/cam/c920'),
    '/cam/c920/stream.html'
  );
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
  const relay = new PiCameraRelay('http://192.168.254.50:8889/picam/');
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

test('a failed peer is restarted instead of staying ready', async () => {
  const relay = new PiCameraRelay('http://127.0.0.1:9/picam/');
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
