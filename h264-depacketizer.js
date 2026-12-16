class H264Depacketizer {
  constructor() {
    this.fragments = [];
    this.started = false;
  }

  push(payload) {
    if (!payload || payload.length < 1) return [];
    const nalType = payload[0] & 0x1f;
    if (nalType >= 1 && nalType <= 23) {
      this.fragments = [];
      this.started = false;
      return [Buffer.from(payload)];
    }
    if (nalType === 24) {
      return unstaple(payload);
    }
    if (nalType === 28 && payload.length >= 2) {
      return this.fragment(payload);
    }
    return [];
  }

  fragment(payload) {
    const start = (payload[1] & 0x80) !== 0;
    const end = (payload[1] & 0x40) !== 0;
    const originalType = payload[1] & 0x1f;
    const nalHeader = (payload[0] & 0xe0) | originalType;
    const piece = payload.subarray(2);
    if (start) {
      this.fragments = [Buffer.from([nalHeader]), piece];
      this.started = true;
    } else if (this.started) {
      this.fragments.push(piece);
    } else {
      return [];
    }
    if (!end) return [];
    const nal = Buffer.concat(this.fragments);
    this.fragments = [];
    this.started = false;
    return [nal];
  }
}

function unstaple(payload) {
  const nals = [];
  let offset = 1;
  while (offset + 2 <= payload.length) {
    const size = payload.readUInt16BE(offset);
    offset += 2;
    if (size <= 0 || offset + size > payload.length) break;
    nals.push(Buffer.from(payload.subarray(offset, offset + size)));
    offset += size;
  }
  return nals;
}

class RtpReorder {
  constructor(limit = 32) {
    this.limit = limit;
    this.buffer = new Map();
    this.next = null;
  }

  push(seq, packet) {
    if (this.next === null) this.next = seq;
    const ahead = (seq - this.next) & 0xffff;
    // Drops duplicates and packets already delivered. Keeping them would fill the
    // buffer until every later packet was forced through the gap skip.
    if (ahead > 0x8000) return [];
    this.buffer.set(seq, packet);
    const out = [];
    this.drain(out);
    while (this.buffer.size > this.limit) {
      let skip = null;
      let skipDist = 0x10000;
      for (const key of this.buffer.keys()) {
        const dist = (key - this.next) & 0xffff;
        if (dist === 0 || dist > 0x8000) {
          this.buffer.delete(key);
          continue;
        }
        if (dist < skipDist) {
          skip = key;
          skipDist = dist;
        }
      }
      if (skip === null) break;
      this.next = skip;
      this.drain(out);
    }
    return out;
  }

  drain(out) {
    while (this.buffer.has(this.next)) {
      out.push(this.buffer.get(this.next));
      this.buffer.delete(this.next);
      this.next = (this.next + 1) & 0xffff;
    }
  }
}

function annexB(nals) {
  const parts = [];
  for (const nal of nals) {
    parts.push(Buffer.from([0, 0, 0, 1]));
    parts.push(nal);
  }
  return Buffer.concat(parts);
}

function nalType(nal) {
  return nal[0] & 0x1f;
}

module.exports = {
  H264Depacketizer,
  RtpReorder,
  annexB,
  nalType,
};
