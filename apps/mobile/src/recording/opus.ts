const head = new TextEncoder().encode("OpusHead");
const tags = new TextEncoder().encode("OpusTags");

export function checksum(page: Uint8Array) {
  let crc = 0;
  for (const [i, byte] of page.entries()) {
    if (i < 22 || i > 25) crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
  }
  return crc >>> 0;
}

function validHead(packet: Uint8Array) {
  const channels = packet[9];
  if (
    packet.length < 19 ||
    !head.every((byte, i) => packet[i] === byte) ||
    packet[8] !== 1 ||
    !channels
  )
    return false;
  if (packet[18] === 0) return channels <= 2 && packet.length === 19;
  const family = packet[18];
  if (family !== 255 && (family !== 1 || channels > 8)) return false;
  const streams = packet[19];
  const coupled = packet[20];
  if (
    packet.length !== 21 + channels ||
    !streams ||
    coupled === undefined ||
    coupled > streams ||
    streams + coupled > 255
  )
    return false;
  return packet
    .subarray(21)
    .every((channel) => channel === 255 || channel < streams + coupled);
}

function validTags(packet: Uint8Array) {
  if (packet.length < 16 || !tags.every((byte, i) => packet[i] === byte))
    return false;
  const view = new DataView(
    packet.buffer,
    packet.byteOffset,
    packet.byteLength,
  );
  let cursor = 12 + view.getUint32(8, true);
  if (cursor + 4 > packet.length) return false;
  const count = view.getUint32(cursor, true);
  cursor += 4;
  for (let i = 0; i < count; i++) {
    if (cursor + 4 > packet.length) return false;
    cursor += 4 + view.getUint32(cursor, true);
    if (cursor > packet.length) return false;
  }
  return true;
}

function frameSamples(config: number) {
  if (config >= 16) return 120 << (config & 3);
  if (config >= 12) return 480 << (config & 1);
  return (config & 3) === 3 ? 2880 : 480 << (config & 3);
}

function parseStream(
  packet: Uint8Array,
  start: number,
  selfDelimited: boolean,
) {
  let cursor = start;
  const toc = packet[cursor++];
  if (toc === undefined) return undefined;
  const code = toc & 3;
  let count = code === 0 ? 1 : 2;
  let variable = code === 2;
  let padding = 0;
  if (code === 3) {
    const control = packet[cursor++];
    if (control === undefined) return undefined;
    count = control & 63;
    variable = (control & 128) !== 0;
    if (control & 64) {
      for (;;) {
        const size = packet[cursor++];
        if (size === undefined) return undefined;
        padding += size === 255 ? 254 : size;
        if (cursor + padding > packet.length) return undefined;
        if (size !== 255) break;
      }
    }
  }
  const samples = count * frameSamples(toc >> 3);
  if (count < 1 || count > 48 || samples > 5760) return undefined;
  let payload = 0;
  const explicit = (variable ? count - 1 : 0) + Number(selfDelimited);
  for (let i = 0; i < explicit; i++) {
    const first = packet[cursor++];
    if (first === undefined) return undefined;
    let size = first;
    if (first >= 252) {
      const second = packet[cursor++];
      if (second === undefined) return undefined;
      size += 4 * second;
    }
    payload += variable ? size : count * size;
    if (cursor + payload + padding > packet.length) return undefined;
  }
  if (selfDelimited) return { samples, end: cursor + payload + padding };
  const implicit =
    (packet.length - cursor - payload - padding) / (variable ? 1 : count);
  if (!Number.isInteger(implicit) || implicit < 0 || implicit > 1275)
    return undefined;
  return { samples, end: packet.length };
}

function audioSamples(packet: Uint8Array, streams: number) {
  let cursor = 0;
  let duration = 0;
  for (let i = 0; i < streams; i++) {
    const stream = parseStream(packet, cursor, i + 1 < streams);
    if (!stream || (duration && duration !== stream.samples)) return undefined;
    duration = stream.samples;
    cursor = stream.end;
  }
  return duration;
}

export function inspectOpus(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let serial = 0;
  let preSkip = 0;
  let streams = 1;
  let sequence = 0;
  let packetNumber = 0;
  let decoded = 0;
  let previous = 0;
  const parts: Uint8Array[] = [];
  let pending = 0;
  while (offset + 27 <= bytes.length) {
    if (
      view.getUint32(offset) !== 0x4f676753 ||
      view.getUint8(offset + 4) !== 0
    )
      return undefined;
    const flags = view.getUint8(offset + 5);
    const data = offset + 27 + view.getUint8(offset + 26);
    if (data > bytes.length || view.getUint32(offset + 18, true) !== sequence)
      return undefined;
    const lacing = bytes.subarray(offset + 27, data);
    const end = lacing.reduce((sum, size) => sum + size, data);
    if (
      end > bytes.length ||
      checksum(bytes.subarray(offset, end)) !==
        view.getUint32(offset + 22, true)
    )
      return undefined;
    const pageSerial = view.getUint32(offset + 14, true);
    if (sequence === 0) serial = pageSerial;
    const eos = (flags & 4) !== 0;
    if (
      pageSerial !== serial ||
      flags > 7 ||
      ((flags & 2) !== 0) !== (sequence === 0) ||
      ((flags & 1) !== 0) !== pending > 0
    )
      return "invalid-packet";
    const before = packetNumber;
    let cursor = data;
    for (const size of lacing) {
      const part = bytes.subarray(cursor, cursor + size);
      cursor += size;
      if (size === 255) {
        parts.push(part);
        pending += size;
        continue;
      }
      let packet = part;
      if (pending) {
        packet = new Uint8Array(pending + size);
        let position = 0;
        for (const piece of parts) {
          packet.set(piece, position);
          position += piece.length;
        }
        packet.set(part, pending);
        parts.length = 0;
        pending = 0;
      }
      if (packetNumber === 0) {
        if (!validHead(packet) || view.getUint32(data + 12, true) !== 48000)
          return "invalid-head";
        streams = packet[19] ?? 1;
        preSkip = view.getUint16(data + 10, true);
      } else if (packetNumber === 1) {
        if (!validTags(packet)) return "invalid-packet";
      } else {
        const samples = audioSamples(packet, streams);
        if (!samples) return "invalid-packet";
        decoded += samples;
      }
      packetNumber++;
    }
    if (sequence === 0 && (packetNumber !== 1 || pending))
      return "invalid-head";
    if (before === 1 && (packetNumber > 2 || (packetNumber === 2 && pending)))
      return "invalid-packet";
    const granule = Number(view.getBigInt64(offset + 6, true));
    if (before === packetNumber) {
      if (granule !== -1 || eos) return "invalid-packet";
    } else {
      if (
        granule < previous ||
        granule > decoded ||
        (!eos && granule !== decoded)
      )
        return "invalid-packet";
      previous = granule;
    }
    if (eos) {
      const samples = granule - preSkip;
      if (
        end !== bytes.length ||
        pending ||
        packetNumber < 3 ||
        !Number.isSafeInteger(samples) ||
        samples <= 0
      )
        return "invalid-packet";
      return { serial, durationMs: samples / 48 };
    }
    sequence++;
    offset = end;
  }
  return undefined;
}
