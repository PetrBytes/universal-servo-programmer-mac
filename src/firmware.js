/*
 * Axon firmware files (.sfw), as used by the "Mode" button of
 * Axon_Servo_Programming_Software_v1.0.5.exe to switch a servo between
 * Servo Mode and CR (continuous rotation) Mode.
 *
 * Format (recovered from the Windows tool, which decrypts the file with its
 * TXAes component, key = sixteen 'T' characters, before reading it as text):
 *   block 0 (16 bytes): AES-128 of [plain length, u32 little-endian] + 'x' * 12
 *   blocks 1..: AES-128-CBC (IV = 0) of a text file with CRLF line endings:
 *     @0801SA33          '@', boot loader bytes (hex, 08 01), model name
 *     $0400              erase the 512-byte flash page at 0x0400
 *     ...
 *     :10044600...       Intel HEX data records (16 bytes max) to write
 *     :00000001FF        end of file
 *
 * This module only reads and checks files. Nothing here talks to a servo.
 * Works in Node (tests) and in the browser/Electron renderer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AxonFirmware = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const KEY = new Uint8Array(16).fill(0x54); // 'TTTTTTTTTTTTTTTT'
  const PAGE = 0x200;
  // Everything below 0x0400 is the servo's boot loader. Axon's files never touch it,
  // and a file that tried to would be refused.
  const MIN_ADDR = 0x0400;
  const MAX_RECORD = 16; // longest data record that fits in one 22-byte packet

  class FirmwareError extends Error {}

  /* ------------------------------------------------- AES-128 (decrypt only) */
  const SBOX = new Uint8Array(256);
  const INV = new Uint8Array(256);
  (function initSbox() {
    let p = 1, q = 1;
    do {
      p = p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0);
      q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff; if (q & 0x80) q ^= 0x09;
      const x = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4));
      SBOX[p] = (x ^ 0x63) & 0xff;
    } while (p !== 1);
    SBOX[0] = 0x63;
    for (let i = 0; i < 256; i++) INV[SBOX[i]] = i;
  })();
  const xt = (a) => ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
  const mul = (a, b) => { let r = 0; while (b) { if (b & 1) r ^= a; a = xt(a); b >>= 1; } return r; };

  function expandKey(key) {
    const w = new Uint8Array(176);
    w.set(key);
    let rcon = 1;
    for (let i = 16; i < 176; i += 4) {
      let t = w.slice(i - 4, i);
      if (i % 16 === 0) {
        t = Uint8Array.of(SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]);
        rcon = xt(rcon);
      }
      for (let j = 0; j < 4; j++) w[i + j] = w[i - 16 + j] ^ t[j];
    }
    return w;
  }
  const ROUND_KEYS = expandKey(KEY);

  function decryptBlock(src, off) {
    const s = new Uint8Array(16);
    for (let i = 0; i < 16; i++) s[i] = src[off + i];
    const add = (r) => { for (let i = 0; i < 16; i++) s[i] ^= ROUND_KEYS[r * 16 + i]; };
    add(10);
    for (let r = 9; r >= 0; r--) {
      // inverse shift rows
      let t = s[13]; s[13] = s[9]; s[9] = s[5]; s[5] = s[1]; s[1] = t;
      t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
      t = s[3]; s[3] = s[7]; s[7] = s[11]; s[11] = s[15]; s[15] = t;
      for (let i = 0; i < 16; i++) s[i] = INV[s[i]];
      add(r);
      if (r) {
        for (let c = 0; c < 16; c += 4) {
          const [a, b, d, e] = [s[c], s[c + 1], s[c + 2], s[c + 3]];
          s[c] = mul(a, 14) ^ mul(b, 11) ^ mul(d, 13) ^ mul(e, 9);
          s[c + 1] = mul(a, 9) ^ mul(b, 14) ^ mul(d, 11) ^ mul(e, 13);
          s[c + 2] = mul(a, 13) ^ mul(b, 9) ^ mul(d, 14) ^ mul(e, 11);
          s[c + 3] = mul(a, 11) ^ mul(b, 13) ^ mul(d, 9) ^ mul(e, 14);
        }
      }
    }
    return s;
  }

  /** Decrypt a .sfw file to its text. Throws FirmwareError if it isn't one. */
  function decrypt(bytes) {
    const d = Uint8Array.from(bytes);
    if (d.length < 32 || d.length % 16) throw new FirmwareError('This is not an Axon firmware (.sfw) file.');
    const head = decryptBlock(d, 0);
    const n = head[0] | (head[1] << 8) | (head[2] << 16) | (head[3] * 0x1000000);
    for (let i = 4; i < 16; i++) if (head[i] !== 0x78) throw new FirmwareError('This is not an Axon firmware (.sfw) file.');
    if (n > d.length - 16 || n <= d.length - 32) throw new FirmwareError('The firmware file is damaged (wrong length).');
    const out = new Uint8Array(d.length - 16);
    for (let off = 16; off < d.length; off += 16) {
      const p = decryptBlock(d, off);
      for (let i = 0; i < 16; i++) out[off - 16 + i] = p[i] ^ (off > 16 ? d[off - 16 + i] : 0);
    }
    let text = '';
    for (let i = 0; i < n; i++) text += String.fromCharCode(out[i]);
    return text;
  }

  const hex2 = (s, i) => parseInt(s.substr(i, 2), 16);

  /**
   * Parse and check a .sfw file. Returns
   *   { model, boot: [b0, b1], steps, pages, records, bytes, image }
   * where steps is the exact sequence the Windows tool sends:
   *   { op: 'erase', page } or { op: 'write', addr, data: Uint8Array, checksum }.
   * Refuses anything Axon's own files don't do (boot loader area, unknown record
   * types, writes to a page that wasn't erased first, bad checksums).
   */
  function parse(bytes) {
    const lines = decrypt(bytes).split(/\r?\n/);
    const head = lines[0] || '';
    if (!/^@[0-9A-Fa-f]{4}\S/.test(head)) throw new FirmwareError('The firmware file has no model header.');
    const boot = [hex2(head, 1), hex2(head, 3)];
    const model = head.substr(5, 8).replace(/ /g, '');
    const steps = [];
    const erased = new Set();
    const image = new Map();
    let records = 0, total = 0, ended = false;
    for (let i = 1; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l) continue;
      if (ended) throw new FirmwareError(`Firmware file line ${i + 1}: data after the end record.`);
      if (l[0] === '$') {
        if (!/^\$[0-9A-Fa-f]{4}$/.test(l)) throw new FirmwareError(`Firmware file line ${i + 1}: bad page "${l}".`);
        const page = parseInt(l.slice(1), 16);
        if (page < MIN_ADDR || page % PAGE) throw new FirmwareError(`Firmware file line ${i + 1}: page 0x${page.toString(16)} is not allowed.`);
        if (erased.has(page)) throw new FirmwareError(`Firmware file line ${i + 1}: page erased twice.`);
        erased.add(page);
        steps.push({ op: 'erase', page });
        continue;
      }
      if (l[0] !== ':' || !/^:([0-9A-Fa-f]{2})+$/.test(l)) throw new FirmwareError(`Firmware file line ${i + 1}: not understood.`);
      const b = [];
      for (let j = 1; j < l.length; j += 2) b.push(hex2(l, j));
      const count = b[0];
      if (b.length !== count + 5) throw new FirmwareError(`Firmware file line ${i + 1}: wrong record length.`);
      if (b.reduce((a, x) => a + x, 0) & 0xff) throw new FirmwareError(`Firmware file line ${i + 1}: bad checksum.`);
      const type = b[3];
      if (type === 0x01) { ended = true; continue; }
      if (type !== 0x00) throw new FirmwareError(`Firmware file line ${i + 1}: unsupported record type ${type}.`);
      if (count < 1 || count > MAX_RECORD) throw new FirmwareError(`Firmware file line ${i + 1}: record too long.`);
      const addr = (b[1] << 8) | b[2];
      if (addr < MIN_ADDR || addr + count > 0x10000) throw new FirmwareError(`Firmware file line ${i + 1}: address 0x${addr.toString(16)} is not allowed.`);
      for (let a = addr; a < addr + count; a++) {
        if (!erased.has(a - (a % PAGE))) throw new FirmwareError(`Firmware file line ${i + 1}: writes to a page that wasn't erased.`);
        if (image.has(a)) throw new FirmwareError(`Firmware file line ${i + 1}: address 0x${a.toString(16)} written twice.`);
        image.set(a, b[4 + (a - addr)]);
      }
      steps.push({ op: 'write', addr, data: Uint8Array.from(b.slice(4, 4 + count)), checksum: b[count + 4] });
      records++; total += count;
    }
    if (!ended) throw new FirmwareError('The firmware file is incomplete (no end record).');
    if (!erased.size || !records) throw new FirmwareError('The firmware file contains no firmware.');
    return { model, boot, steps, pages: [...erased], records, bytes: total, image };
  }

  /*
   * Built-in list of official firmware. The files are NOT shipped with the app
   * (they are Axon's): the app downloads them from Axon's own links when picked
   * and refuses them unless the SHA-256 matches the file listed here, so a
   * changed or broken download can never reach a servo.
   * Source: https://docs.axon-robotics.com/archive/programmer (Software Download).
   */
  const AXON_CDN = 'https://cdn.shopify.com/s/files/1/0657/9182/0008/files/';
  const CATALOG = [
    { id: 'axon-mini-servo', maker: 'Axon', servo: 'Axon MINI+ (MK1)', model: 'SA33', mode: 'Servo', url: AXON_CDN + 'Axon_Mini_Servo_Mode.sfw?v=1679588434', size: 17216, sha256: 'c9f038a854629c1f237e5008c9444a829d2fe5744203bcc959c8fd0c2e95c2c3' },
    { id: 'axon-mini-cr', maker: 'Axon', servo: 'Axon MINI+ (MK1)', model: 'SA33', mode: 'CR', url: AXON_CDN + 'Axon_Mini_Modified_CR_Mode.sfw?v=1679588434', size: 15136, sha256: '684ba8d5f904b183e635469b6f55341b0bf7cb49546a6f069d59504cf9ae6380' },
    { id: 'axon-max-servo', maker: 'Axon', servo: 'Axon MAX+ (MK1)', model: 'SA81BHMW', mode: 'Servo', url: AXON_CDN + 'Axon_Max_Servo_Mode.sfw?v=1679588434', size: 17104, sha256: '6573946de5eeeb3dbf739ea79cfc71c649ba7cbd29bb3e781227a32cdca7db2e' },
    { id: 'axon-max-cr', maker: 'Axon', servo: 'Axon MAX+ (MK1)', model: 'SA81BHMW', mode: 'CR', url: AXON_CDN + 'Axon_Max_Modified_CR_Mode.sfw?v=1679588434', size: 15152, sha256: '1e7428593cac311dea15f470f6ae194ff128bef9de134d6679b4fefbd1985631' },
  ];
  // Shown in the picker but can't be flashed, with the reason.
  const UNAVAILABLE = [
    { servo: 'Axon MINI MK2 / MAX MK2', why: 'Needs Axon’s Programmer MK2 (a different USB box and protocol), which this app can’t drive yet. Use Axon Software MK2.' },
    { servo: 'Axon MICRO+ (MK1)', why: 'Axon hasn’t published Mode firmware files for it.' },
    { servo: 'AGFRC and other generic servos', why: 'No official mode firmware has been published for them.' },
  ];
  const ALLOWED_DOWNLOAD = /^https:\/\/cdn\.shopify\.com\/s\/files\/1\/0657\/9182\/0008\/files\/[A-Za-z0-9_]+\.sfw\?v=\d+$/;

  async function sha256Hex(bytes) {
    const d = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes));
    return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  /** The catalog entry a file is, by SHA-256, or null for any other file. */
  async function official(bytes) {
    const h = await sha256Hex(bytes);
    return CATALOG.find((c) => c.sha256 === h) || null;
  }

  /** Best guess from the file name, for display only ("Axon_Mini_Modified_CR_Mode.sfw"). */
  function guessMode(fileName) {
    const n = String(fileName || '');
    if (/(^|[^a-z])cr([^a-z]|$)|continuous/i.test(n)) return 'CR';
    if (/servo[ _-]?mode|positional/i.test(n)) return 'Servo';
    return null;
  }

  return { parse, decrypt, decryptBlock, guessMode, FirmwareError, KEY, PAGE, MIN_ADDR, CATALOG, UNAVAILABLE, ALLOWED_DOWNLOAD, sha256Hex, official };
});
