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
  const AGF_FILES = 'https://www.agfrc.com/res/excel/';
  const AXON = ['AAS', 'UPL'];
  const ANY = ['AAS', 'UPL', 'AGF'];
  const CATALOG = [
    { id: 'axon-mini-servo', maker: 'Axon', servo: 'Axon MINI+ (MK1)', model: 'SA33', mode: 'Servo', url: AXON_CDN + 'Axon_Mini_Servo_Mode.sfw?v=1679588434', size: 17216, sha256: 'c9f038a854629c1f237e5008c9444a829d2fe5744203bcc959c8fd0c2e95c2c3', families: AXON },
    { id: 'axon-mini-cr', maker: 'Axon', servo: 'Axon MINI+ (MK1)', model: 'SA33', mode: 'CR', url: AXON_CDN + 'Axon_Mini_Modified_CR_Mode.sfw?v=1679588434', size: 15136, sha256: '684ba8d5f904b183e635469b6f55341b0bf7cb49546a6f069d59504cf9ae6380', families: AXON },
    { id: 'axon-max-servo', maker: 'Axon', servo: 'Axon MAX+ (MK1)', model: 'SA81BHMW', mode: 'Servo', url: AXON_CDN + 'Axon_Max_Servo_Mode.sfw?v=1679588434', size: 17104, sha256: '6573946de5eeeb3dbf739ea79cfc71c649ba7cbd29bb3e781227a32cdca7db2e', families: AXON },
    { id: 'axon-max-cr', maker: 'Axon', servo: 'Axon MAX+ (MK1)', model: 'SA81BHMW', mode: 'CR', url: AXON_CDN + 'Axon_Max_Modified_CR_Mode.sfw?v=1679588434', size: 15152, sha256: '1e7428593cac311dea15f470f6ae194ff128bef9de134d6679b4fefbd1985631', families: AXON },
    // AGFRC (makers of the SA33 that Axon sells as the MINI+): "Regular" and "Winch"
    // (their continuous rotation) files, inside zips on agfrc.com's download page.
    // Their own software (AGF-SP V4 3.73) flashes them with the same steps and the
    // same model-name check, including onto AGF-type servos.
    { id: 'agfrc-sa33-servo', maker: 'AGFRC', servo: 'AGFRC SA33', model: 'SA33', mode: 'Servo', url: AGF_FILES + 'e88ed2a528729b1d.zip', entry: 'SA33 Smart Firwmare/Regular Servo Firmware for Smart Servo SA33.sfw', size: 17216, sha256: 'c9f038a854629c1f237e5008c9444a829d2fe5744203bcc959c8fd0c2e95c2c3', families: ANY },
    { id: 'agfrc-sa33-winch', maker: 'AGFRC', servo: 'AGFRC SA33', model: 'SA33', mode: 'CR', url: AGF_FILES + 'e88ed2a528729b1d.zip', entry: 'SA33 Smart Firwmare/Servo Winch Firmware for Smart Servo SA33.sfw', size: 15504, sha256: '52c759adcc5865534a00bde7e7553cf4a038533ab24988023a7aa337af7ddbed', families: ANY },
    { id: 'agfrc-sa18-servo', maker: 'AGFRC', servo: 'AGFRC SA18', model: 'SA18', mode: 'Servo', url: AGF_FILES + '821ac83997da044b.zip', entry: 'SA18 Smart Firmware/Regular Servo Firmware for Smart Servo SA18.sfw', size: 16304, sha256: '92c6f4b8858d09fb7e9f6ad71d76ad946ccfb31f0e7bb354222e36dd18869b34', families: ANY },
    { id: 'agfrc-sa18-winch', maker: 'AGFRC', servo: 'AGFRC SA18', model: 'SA18', mode: 'CR', url: AGF_FILES + '821ac83997da044b.zip', entry: 'SA18 Smart Firmware/Servo Winch Firmware for Smart Servo SA18.sfw', size: 14640, sha256: 'a48d0dc7423a4571fec6dcf5749c8babc4e827872914ab64564a17384be961c9', families: ANY },
    { id: 'agfrc-sa66bvmw-servo', maker: 'AGFRC', servo: 'AGFRC SA66BVMW', model: 'SA66BVMW', mode: 'Servo', url: AGF_FILES + 'ddddd920227b546b.zip', entry: 'SA66BVMW/Regular Servo firmware SA66BVMW -20211229.sfw', size: 17104, sha256: 'fbe0dfbbd0d406b908901cd3fd97c1de7a47bc07672b5d6f78e2d7b7cdff043f', families: ANY },
    { id: 'agfrc-sa66bvmw-winch', maker: 'AGFRC', servo: 'AGFRC SA66BVMW', model: 'SA66BVMW', mode: 'CR', url: AGF_FILES + 'ddddd920227b546b.zip', entry: 'SA66BVMW/Servo Winch firmware for SA66BVMW-20211229.sfw', size: 15504, sha256: '162a960dcd3b9a5a70344fc7ef17d3dde08a88ba8d33a3faf1c757d1b06f431e', families: ANY },
    { id: 'agfrc-sa81fhmw-servo', maker: 'AGFRC', servo: 'AGFRC SA81FHMW', model: 'SA81FHMW', mode: 'Servo', url: AGF_FILES + '2e22054b22eb2f76.zip', entry: 'SA81FHMW Firmware/SA81FHMW Regular Servo Mode -(20210909).sfw', size: 17104, sha256: '79c7058840cf9db5f86e12a2457a5f62387b48714074ea3c6b2e51bf6558f2b0', families: ANY },
    { id: 'agfrc-sa81fhmw-winch', maker: 'AGFRC', servo: 'AGFRC SA81FHMW', model: 'SA81FHMW', mode: 'CR', url: AGF_FILES + '2e22054b22eb2f76.zip', entry: 'SA81FHMW Firmware/SA81FHMW Winch Mode -(20210927).sfw', size: 15504, sha256: '7d48de6def3c482cdd643ff10c85e88006001e44f0ef0389dd2857bc1e3e2f1c', families: ANY },
    { id: 'agfrc-sa81fhsw-servo', maker: 'AGFRC', servo: 'AGFRC SA81FHSW', model: 'SA81FHSW', mode: 'Servo', url: AGF_FILES + '26c902d730812ac3.zip', entry: 'SA81FHSW Firmware/SA81FHSW Regular Servo Mode -(20211019).sfw', size: 17104, sha256: 'fc245e043c3b34aacef54df0f3a717568a3ae114d4800d834f0ce01a0ccc2461', families: ANY },
    { id: 'agfrc-sa81fhsw-winch', maker: 'AGFRC', servo: 'AGFRC SA81FHSW', model: 'SA81FHSW', mode: 'CR', url: AGF_FILES + '26c902d730812ac3.zip', entry: 'SA81FHSW Firmware/SA81FHSW Winch Mode -(20211019)(1).sfw', size: 15504, sha256: '947be23975c73e68f138f678b3923749a58cb45886f8d202eb49af60c7d6db95', families: ANY },
    { id: 'agfrc-sa81fhxw-servo', maker: 'AGFRC', servo: 'AGFRC SA81FHXW', model: 'SA81FHXW', mode: 'Servo', url: AGF_FILES + 'c1f5b72658f2c9c1.zip', entry: 'SA81FHXW Firmware/SA81FHXW Regular Servo Mode -(20220211).sfw', size: 17104, sha256: 'd9f55278b4718fff848494b42d41c19778a941209365abdc0d836d4555f345ed', families: ANY },
    { id: 'agfrc-sa81fhxw-winch', maker: 'AGFRC', servo: 'AGFRC SA81FHXW', model: 'SA81FHXW', mode: 'CR', url: AGF_FILES + 'c1f5b72658f2c9c1.zip', entry: 'SA81FHXW Firmware/SA81FHXW Winch Mode -(20220211).sfw', size: 15504, sha256: '5edf24676c0f63a822657f8540f96603bd338e90052baef5b94d4afa3fc22933', families: ANY },
    { id: 'agfrc-sa30bhm-servo', maker: 'AGFRC', servo: 'AGFRC SA30BHM', model: 'SA30BHM', mode: 'Servo', url: AGF_FILES + 'a404d1c3746595a5.zip', entry: 'SA30BHM Firmware/Regular Mode -SA30BHM(0108)(AGF0426BL-21)-20230419.sfw', size: 17104, sha256: '44ad8683131f985efcea8aa6fd70b2a6827cb9bf1032094db226a8024cb02e99', families: ANY },
    { id: 'agfrc-sa30bhm-winch', maker: 'AGFRC', servo: 'AGFRC SA30BHM', model: 'SA30BHM', mode: 'CR', url: AGF_FILES + 'a404d1c3746595a5.zip', entry: 'SA30BHM Firmware/Winch Mode -SRA30BHM(0108)(GULBRU0808)(20221103).sfw', size: 15504, sha256: '5a0349c0da9239b06c5299811e26457a969d6b80f7c5d1608949c8699cfa4d6a', families: ANY },
    { id: 'agfrc-sa75bhlw-servo', maker: 'AGFRC', servo: 'AGFRC SA75BHLW', model: 'SA75BHLW', mode: 'Servo', url: AGF_FILES + '9b72aac752b03898.zip', entry: 'SA75BHLW/SA75BHLW(V32)(0108)(ASSV32)-20260516.sfw', size: 16032, sha256: 'ef7fcc3a91996d1c76ffef6b870fb7e077b39b4fedd1ccbc5769d2a514679e52', families: ANY },
    { id: 'agfrc-sa75bhlw-winch', maker: 'AGFRC', servo: 'AGFRC SA75BHLW', model: 'SA75BHLW', mode: 'CR', url: AGF_FILES + '9b72aac752b03898.zip', entry: 'SA75BHLW/SRA75BHLW(0108)(GULBRU0808)-20261012.sfw', size: 15504, sha256: '19bbe3bc9f91d259b83bd2484c3af5024412f063477fd798f2fabb9c771b48da', families: ANY },
    { id: 'agfrc-sa73blwp-servo', maker: 'AGFRC', servo: 'AGFRC SA73BLWP', model: 'SA73BLWP', mode: 'Servo', url: AGF_FILES + '0adb79c370bb819d.zip', entry: 'SA73BLWP/SA73BLWP(V32)(0108)(ASSV32)-20260516.sfw', size: 16032, sha256: '7d48735ec80f9957ec1ad62b67c5f3aeff52c0b5ed311c13018881a46c399429', families: ANY },
    { id: 'agfrc-sa73blwp-winch', maker: 'AGFRC', servo: 'AGFRC SA73BLWP', model: 'SA73BLWP', mode: 'CR', url: AGF_FILES + '0adb79c370bb819d.zip', entry: 'SA73BLWP/SRA73BLWP(0108)(GULBRU0808)-20261012.sfw', size: 15504, sha256: '336e97e34fd7b86e5c9ac0382c7e42178da71f5b54b27fec019343d804dd387b', families: ANY },
    { id: 'agfrc-sa53blwp-servo', maker: 'AGFRC', servo: 'AGFRC SA53BLWP', model: 'SA53BLWP', mode: 'Servo', url: AGF_FILES + '39ad7bf05327595b.zip', entry: 'SA53BLWP/SA53BLWP(V32)(0108)(ASSV32)-20260516.sfw', size: 16032, sha256: 'dd39e92bb817b1338a0c967877e87173ed35526eaa5c052badb4d6f9bbe0be71', families: ANY },
    { id: 'agfrc-sa53blwp-winch', maker: 'AGFRC', servo: 'AGFRC SA53BLWP', model: 'SA53BLWP', mode: 'CR', url: AGF_FILES + '39ad7bf05327595b.zip', entry: 'SA53BLWP/SRA53BLWP(0108)(GULBRU0808)-20261012.sfw', size: 15504, sha256: 'cf94c5f8a9bc328d5ff19b5529e0652badfbe9eeee7eaeabf90e9f20b6bc62fa', families: ANY },
  ];
  // Shown in the picker but can't be flashed, with the reason.
  const UNAVAILABLE = [
    { servo: 'Axon MINI MK2 / MAX MK2', why: 'Needs Axon’s Programmer MK2 (a different USB box and protocol), which this app can’t drive yet. Use Axon Software MK2.' },
    { servo: 'Axon MICRO+ (MK1)', why: 'Axon hasn’t published Mode firmware files for it.' },
    { servo: 'AGFRC SA19 and others', why: 'AGFRC publishes SA19 only as a .rar archive, which the app can’t open. Other AGFRC models have no published mode files.' },
    { servo: 'Other generic servos', why: 'No official mode firmware has been published for them.' },
  ];
  const ALLOWED_DOWNLOAD = /^(https:\/\/cdn\.shopify\.com\/s\/files\/1\/0657\/9182\/0008\/files\/[A-Za-z0-9_]+\.sfw\?v=\d+|https:\/\/www\.agfrc\.com\/res\/excel\/[0-9a-f]{16}\.zip)$/;

  async function sha256Hex(bytes) {
    const d = await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes));
    return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  /**
   * The catalog entry a file is, by SHA-256, or null for any other file. The same
   * file can be listed by two makers (AGFRC's Regular SA33 = Axon's MINI+ Servo
   * Mode); with family given, an entry allowed for that servo type is preferred.
   */
  async function official(bytes, family) {
    const h = await sha256Hex(bytes);
    const all = CATALOG.filter((c) => c.sha256 === h);
    return (family && all.find((c) => c.families.includes(family))) || all[0] || null;
  }

  /**
   * One file out of a .zip (stored or deflated), using the central directory.
   * inflateRaw: (Uint8Array) => Uint8Array, e.g. Node's zlib.inflateRawSync.
   */
  function zipEntry(buf, name, inflateRaw) {
    const b = Uint8Array.from(buf);
    const u16 = (o) => b[o] | (b[o + 1] << 8);
    const u32 = (o) => (u16(o) | (u16(o + 2) << 16)) >>> 0;
    let eocd = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (u32(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new FirmwareError('The download isn’t a valid zip file.');
    let p = u32(eocd + 16);
    const count = u16(eocd + 10);
    for (let n = 0; n < count; n++) {
      if (u32(p) !== 0x02014b50) break;
      const method = u16(p + 10), csize = u32(p + 20), nlen = u16(p + 28), xlen = u16(p + 30), clen = u16(p + 32), local = u32(p + 42);
      const fname = String.fromCharCode(...b.subarray(p + 46, p + 46 + nlen));
      if (fname === name) {
        const data = local + 30 + u16(local + 26) + u16(local + 28);
        const raw = b.subarray(data, data + csize);
        if (method === 0) return Uint8Array.from(raw);
        if (method === 8) return Uint8Array.from(inflateRaw(raw));
        throw new FirmwareError('Unsupported zip compression.');
      }
      p += 46 + nlen + xlen + clen;
    }
    throw new FirmwareError('The firmware wasn’t found in the download.');
  }

  /** Best guess from the file name, for display only ("Axon_Mini_Modified_CR_Mode.sfw"). */
  function guessMode(fileName) {
    const n = String(fileName || '');
    if (/(^|[^a-z])cr([^a-z]|$)|continuous/i.test(n)) return 'CR';
    if (/servo[ _-]?mode|positional/i.test(n)) return 'Servo';
    return null;
  }

  return { parse, decrypt, decryptBlock, guessMode, FirmwareError, KEY, PAGE, MIN_ADDR, CATALOG, UNAVAILABLE, ALLOWED_DOWNLOAD, sha256Hex, official, zipEntry };
});
