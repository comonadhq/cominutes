export function page(
  serial: number,
  index: number,
  flags: number,
  granule: number,
  packets: Uint8Array[],
) {
  const header = Buffer.alloc(27);
  header.write("OggS");
  header[5] = flags;
  header.writeBigInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(serial, 14);
  header.writeUInt32LE(index, 18);
  header[26] = packets.length;
  const bytes = Buffer.concat([
    header,
    Buffer.from(packets.map((packet) => packet.length)),
    ...packets,
  ]);
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
  }
  bytes.writeUInt32LE(crc >>> 0, 22);
  return bytes;
}

export function silence(
  sequence: number,
  frames = 100,
  changeHead: (head: Buffer) => void = () => {},
) {
  const head = opusHead();
  changeHead(head);
  const tags = opusTags();
  const bytes = Buffer.concat([
    page(sequence, 0, 2, 0, [head]),
    page(sequence, 1, 0, 0, [tags]),
    page(
      sequence,
      2,
      4,
      frames * 960,
      Array.from({ length: frames }, () => Buffer.from([0xf8, 0xff, 0xfe])),
    ),
  ]);
  return { sequence, durationMs: frames * 20, bytes };
}

export function opusHead(family = 0, channels = 1, streams = 1) {
  const head = Buffer.alloc(family === 0 ? 19 : 21 + channels);
  head.write("OpusHead");
  head[8] = 1;
  head[9] = channels;
  head.writeUInt32LE(48000, 12);
  if (family) {
    head[18] = family;
    head[19] = streams;
    for (let i = 0; i < channels; i++) head[21 + i] = i % streams;
  }
  return head;
}

export function opusTags() {
  const tags = Buffer.alloc(16);
  tags.write("OpusTags");
  return tags;
}

export function stream(
  packets: number[][],
  head = opusHead(),
  tags = opusTags(),
  granule = 960,
) {
  return Buffer.concat([
    page(1, 0, 2, 0, [head]),
    page(1, 1, 0, 0, [tags]),
    page(
      1,
      2,
      4,
      granule,
      packets.map((packet) => Buffer.from(packet)),
    ),
  ]);
}
