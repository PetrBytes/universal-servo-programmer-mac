const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const A = require('../src/protocol.js');
const F = require('../src/firmware.js');

/* Build a .sfw file the way Axon's are built (see src/firmware.js). No Axon firmware is used. */
function sfw(text) {
  const body = Buffer.from(text, 'latin1');
  const padded = Buffer.alloc(Math.ceil(body.length / 16) * 16);
  body.copy(padded);
  const key = Buffer.alloc(16, 0x54);
  const head = Buffer.alloc(16, 0x78);
  head.writeUInt32LE(body.length, 0);
  const h = crypto.createCipheriv('aes-128-ecb', key, null).setAutoPadding(false).update(head);
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16)).setAutoPadding(false);
  return new Uint8Array(Buffer.concat([h, c.update(padded), c.final()]));
}
const rec = (addr, bytes, type = 0) => {
  const b = [bytes.length, addr >> 8, addr & 0xff, type, ...bytes];
  b.push((0x100 - (b.reduce((a, x) => a + x, 0) & 0xff)) & 0xff);
  return ':' + b.map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join('');
};
const EOF = ':00000001FF';
function image({ model = 'SA33', boot = '0801', pages = [0x400, 0x600], records } = {}) {
  const lines = [`@${boot}${model}`, ...pages.map((p) => '$' + p.toString(16).toUpperCase().padStart(4, '0'))];
  const recs = records || [rec(0x400, [0x02, 0x04, 0x46, 0x12, 0x15]), rec(0x410, Array.from({ length: 16 }, (_, i) => i * 3)), rec(0x600, [0xaa, 0xbb])];
  return [...lines, ...recs, EOF, ''].join('\r\n');
}
function sa33Servo(opts = {}) {
  const m = new A.MockServo(opts);
  'SA33****'.split('').forEach((c, i) => (m.P[0x40 + i] = c.charCodeAt(0)));
  return [m, new A.Programmer(m, { delay: 0 })];
}

test('AES decrypt matches Node crypto', () => {
  const key = Buffer.alloc(16, 0x54);
  for (let k = 0; k < 20; k++) {
    const p = crypto.randomBytes(16);
    const c = crypto.createCipheriv('aes-128-ecb', key, null).setAutoPadding(false).update(p);
    assert.deepEqual(Buffer.from(F.decryptBlock(new Uint8Array(c), 0)), p);
  }
});

test('parse reads header, pages and records', () => {
  const fw = F.parse(sfw(image()));
  assert.equal(fw.model, 'SA33');
  assert.deepEqual(fw.boot, [0x08, 0x01]);
  assert.deepEqual(fw.pages, [0x400, 0x600]);
  assert.equal(fw.records, 3);
  assert.equal(fw.bytes, 23);
  assert.deepEqual(fw.steps.map((s) => s.op), ['erase', 'erase', 'write', 'write', 'write']);
  assert.equal(fw.steps[2].addr, 0x400);
  assert.equal(fw.image.get(0x401), 0x04);
});

test('model name with spaces is compared without them', () => {
  assert.equal(F.parse(sfw(image({ model: 'SA81BHMW' }))).model, 'SA81BHMW');
  assert.equal(F.parse(sfw(image({ model: 'SA33 ' }))).model, 'SA33');
});

test('parse refuses damaged or unsafe files', () => {
  assert.throws(() => F.parse(new Uint8Array(40)), F.FirmwareError);
  assert.throws(() => F.parse(sfw('hello\r\n')), /model header/);
  assert.throws(() => F.parse(sfw(image({ records: [rec(0x400, [1, 2])] }).replace(EOF + '\r\n', ''))), /incomplete/);
  const bad = rec(0x400, [1, 2]).slice(0, -2) + '00';
  assert.throws(() => F.parse(sfw(image({ records: [bad] }))), /checksum/);
  assert.throws(() => F.parse(sfw(image({ pages: [0x200], records: [rec(0x200, [1])] }))), /not allowed/);
  assert.throws(() => F.parse(sfw(image({ records: [rec(0x3f0, [1])] }))), /not allowed/);
  assert.throws(() => F.parse(sfw(image({ records: [rec(0x800, [1])] }))), /wasn't erased/);
  assert.throws(() => F.parse(sfw(image({ records: [rec(0x400, [1]), rec(0x400, [2])] }))), /written twice/);
  assert.throws(() => F.parse(sfw(image({ records: [rec(0x400, [1], 4)] }))), /record type/);
  assert.throws(() => F.parse(sfw(image({ records: [rec(0x400, new Array(17).fill(1))] }))), /too long/);
  // a flipped byte in the encrypted file breaks the text
  const f = sfw(image()); f[40] ^= 1;
  assert.throws(() => F.parse(f), F.FirmwareError);
});

test('guessMode from file names', () => {
  assert.equal(F.guessMode('Axon_Mini_Modified_CR_Mode.sfw'), 'CR');
  assert.equal(F.guessMode('Axon_Mini_Servo_Mode.sfw'), 'Servo');
  assert.equal(F.guessMode('firmware.sfw'), null);
});

test('firmware commands stay blocked everywhere except flashFirmware', async () => {
  const [, p] = sa33Servo();
  for (const c of A.FLASH_CMDS) {
    assert.ok(!A.ALLOWED_CMDS.has(c));
    await assert.rejects(p._packet(c, 0, 0), /Blocked/);
    await assert.rejects(p._flashPacket(c, new Uint8Array(1)), /Blocked/);
  }
});

test('flash writes exactly the file into the simulated servo', async () => {
  const [m, p] = sa33Servo();
  const fw = F.parse(sfw(image()));
  const s = await p.readServo();
  const progress = [];
  const r = await p.flashFirmware(fw, { expect: { family: s.family, version: s.version, block: Array.from(s.block) }, onProgress: (n, t) => progress.push([n, t]) });
  assert.equal(r.boot, 'V1.2');
  assert.deepEqual(m.erasedPages, [0x400, 0x600]);
  for (const [a, v] of fw.image) assert.equal(m.flash[a], v);
  assert.equal(m.flash[0x405], 0xff); // erased, not written
  assert.equal(m.flash[0x3ff], 0xff); // boot loader area untouched
  assert.equal(m.ended, true);
  assert.deepEqual(progress.at(-1), [5, 5]);
  // packet layout: report id 4, command, 22-byte length for key/steps/end
  const flashPk = m.packets.filter((x) => A.FLASH_CMDS.has(x[1]));
  assert.deepEqual(flashPk[0], [4, 0x80, 4, 1, 2]);
  assert.deepEqual(flashPk.slice(1).map((x) => x[2]), new Array(flashPk.length - 1).fill(22));
  assert.deepEqual(flashPk.map((x) => x[1]), [0x80, 0x81, 0x82, 0x82, 0x82, 0x82, 0x82, 0x83]);
});

test('wrong model is refused before the boot loader is touched', async () => {
  const [m, p] = sa33Servo();
  const fw = F.parse(sfw(image({ model: 'SA81BHMW' })));
  await assert.rejects(p.flashFirmware(fw), (e) => e instanceof A.FlashError && /for SA81BHMW, but the servo is SA33/.test(e.message) && !e.firmwareTouched);
  assert.equal(m.packets.filter((x) => A.FLASH_CMDS.has(x[1])).length, 0);
});

test('AGF and ANS servos are refused', async () => {
  for (const family of [A.FAMILY.AGF, A.FAMILY.ANS]) {
    const m = new A.MockServo({ family });
    const p = new A.Programmer(m, { delay: 0 });
    await assert.rejects(p.flashFirmware(F.parse(sfw(image()))), family === A.FAMILY.AGF ? /only be switched with AGFRC/ : /isn't available/);
    assert.equal(m.packets.filter((x) => A.FLASH_CMDS.has(x[1])).length, 0);
  }
});

test('a different servo than the one read is refused', async () => {
  const [m, p] = sa33Servo();
  const s = await p.readServo();
  m.P[0x30] = 1; // different manufacture date
  await assert.rejects(p.flashFirmware(F.parse(sfw(image())), { expect: { family: s.family, version: s.version, block: Array.from(s.block) } }), /different servo/);
  assert.equal(m.packets.filter((x) => A.FLASH_CMDS.has(x[1])).length, 0);
});

test('boot loader mismatch aborts before erasing (Windows error 1030)', async () => {
  const [m, p] = sa33Servo();
  m.bootBytes = [0x09, 0x01];
  await assert.rejects(p.flashFirmware(F.parse(sfw(image()))), (e) => /1030/.test(e.message) && !e.firmwareTouched);
  assert.deepEqual(m.erasedPages, []);
  assert.equal(m.ended, true); // told the boot loader to stop
});

test('old boot loader is refused', async () => {
  const [m, p] = sa33Servo();
  m.bootVersion = 'V0.2';
  await assert.rejects(p.flashFirmware(F.parse(sfw(image()))), /too old/);
  assert.deepEqual(m.erasedPages, []);
});

test('failure mid-flash stops, reports erased firmware, and can be repaired', async () => {
  const [m, p] = sa33Servo();
  const fw = F.parse(sfw(image()));
  m.failAt = 4; // second write
  await assert.rejects(p.flashFirmware(fw), (e) => e.stage === 'write' && e.firmwareTouched === true);
  assert.equal(m.ended, true);
  // the servo can't identify now; repair by model only
  await assert.rejects(p.readServo());
  m.failAt = 0;
  await assert.rejects(p.flashFirmware(fw, { recover: { model: 'SA81BHMW' } }), /being repaired/);
  await p.flashFirmware(fw, { recover: { model: 'SA33' } });
  for (const [a, v] of fw.image) assert.equal(m.flash[a], v);
  assert.equal((await p.readServo()).name, 'SA33'); // works again
});

test('a servo that still answers never takes the repair shortcut', async () => {
  // repair remembered for SA33, but a healthy MAX (SA81BHMW) is plugged in
  const m = new A.MockServo({ family: A.FAMILY.UPL });
  'SA81BHMW'.split('').forEach((c, i) => (m.P[0x40 + i] = c.charCodeAt(0)));
  const p = new A.Programmer(m, { delay: 0 });
  await assert.rejects(p.flashFirmware(F.parse(sfw(image())), { recover: { model: 'SA33' } }), /for SA33, but the servo is SA81BHMW/);
  assert.equal(m.packets.filter((x) => A.FLASH_CMDS.has(x[1])).length, 0);
});

test('catalog: official entries are maker links with pinned checksums', async () => {
  for (const c of F.CATALOG) {
    assert.match(c.url, F.ALLOWED_DOWNLOAD);
    assert.match(c.sha256, /^[0-9a-f]{64}$/);
    assert.ok(['CR', 'Servo'].includes(c.mode));
    assert.ok(Array.isArray(c.families) && c.families.length);
    if (c.maker === 'Axon') assert.ok(!c.families.includes('AGF') && ['SA33', 'SA81BHMW'].includes(c.model));
    if (c.maker === 'AGFRC') assert.ok(c.entry && c.url.endsWith('.zip'));
  }
  // every model has both modes
  const byModel = {};
  for (const c of F.CATALOG) (byModel[c.maker + c.model] ||= new Set()).add(c.mode);
  for (const k in byModel) assert.equal(byModel[k].size, 2, k);
  assert.equal(new Set(F.CATALOG.map((c) => c.id)).size, F.CATALOG.length);
  assert.ok(!F.ALLOWED_DOWNLOAD.test('https://evil.example/Axon_Mini_Servo_Mode.sfw?v=1'));
  assert.equal(await F.official(sfw(image())), null);
});

function agfSA33() {
  const m = new A.MockServo({ family: A.FAMILY.AGF });
  'SA33****'.split('').forEach((c, i) => (m.P[0x22 + i] = c.charCodeAt(0)));
  return [m, new A.Programmer(m, { delay: 0 })];
}

test('AGF servos take only an official file whose entry lists AGF', async () => {
  const fw = F.parse(sfw(image()));
  const agfEntry = F.CATALOG.find((c) => c.id === 'agfrc-sa33-winch');
  const axonEntry = F.CATALOG.find((c) => c.id === 'axon-mini-cr');
  let [m, p] = agfSA33();
  await assert.rejects(p.flashFirmware(fw), /only be switched with AGFRC/);
  await assert.rejects(p.flashFirmware(fw, { official: axonEntry }), /only be switched with AGFRC/);
  await assert.rejects(p.flashFirmware(fw, { official: { ...agfEntry, model: 'SA18' } }), /only be switched with AGFRC/);
  assert.equal(m.packets.filter((x) => A.FLASH_CMDS.has(x[1])).length, 0);
  await p.flashFirmware(fw, { official: agfEntry });
  for (const [a, v] of fw.image) assert.equal(m.flash[a], v);
  // the model check still applies with an official entry
  [m, p] = agfSA33();
  await assert.rejects(p.flashFirmware(F.parse(sfw(image({ model: 'SA18' }))), { official: { ...agfEntry, model: 'SA18' } }), /for SA18, but the servo is SA33/);
});

test('repairing an AGF servo needs the official AGFRC file', async () => {
  const [m, p] = agfSA33();
  const fw = F.parse(sfw(image()));
  const agfEntry = F.CATALOG.find((c) => c.id === 'agfrc-sa33-winch');
  m.failAt = 3;
  await assert.rejects(p.flashFirmware(fw, { official: agfEntry }), (e) => e.firmwareTouched);
  m.failAt = 0;
  await assert.rejects(p.flashFirmware(fw, { recover: { model: 'SA33', family: 'AGF' } }), /official firmware/);
  await p.flashFirmware(fw, { recover: { model: 'SA33', family: 'AGF' }, official: agfEntry });
});

test('official() prefers the entry allowed for the servo family', async () => {
  // AGFRC's Regular SA33 file is byte-identical to Axon's MINI+ Servo Mode file
  const a = F.CATALOG.find((c) => c.id === 'axon-mini-servo');
  const g = F.CATALOG.find((c) => c.id === 'agfrc-sa33-servo');
  assert.equal(a.sha256, g.sha256);
});

test('zipEntry reads stored and deflated files', () => {
  const zlib = require('node:zlib');
  const mk = (name, data, method) => {
    const body = method === 8 ? zlib.deflateRawSync(data) : data;
    const n = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(method, 8); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(method, 10); cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(n.length, 28); cen.writeUInt32LE(0, 42);
    const localPart = Buffer.concat([local, n, body]);
    const cenPart = Buffer.concat([cen, n]);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(cenPart.length, 12); end.writeUInt32LE(localPart.length, 16);
    return Buffer.concat([localPart, cenPart, end]);
  };
  const data = crypto.randomBytes(3000);
  for (const method of [0, 8]) {
    const z = mk('dir/fw.sfw', data, method);
    assert.deepEqual(Buffer.from(F.zipEntry(z, 'dir/fw.sfw', zlib.inflateRawSync)), data);
    assert.throws(() => F.zipEntry(z, 'other.sfw', zlib.inflateRawSync), /wasn’t found/);
  }
  assert.throws(() => F.zipEntry(Buffer.alloc(100), 'x', zlib.inflateRawSync), /valid zip/);
});

test('the real Axon files parse, if present locally (not in the repo)', async (t) => {
  const dir = process.env.AXON_SFW_DIR;
  if (!dir) return t.skip('set AXON_SFW_DIR to a folder with Axon .sfw files');
  const fs = require('node:fs');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sfw'))) {
    const fw = F.parse(fs.readFileSync(`${dir}/${f}`));
    assert.match(fw.model, /^(SA33|SA81BHMW)$/);
    assert.deepEqual(fw.boot, [0x08, 0x01]);
    const entry = await F.official(fs.readFileSync(`${dir}/${f}`));
    assert.ok(entry, `${f} matches a catalog checksum`);
    assert.equal(entry.model, fw.model);
  }
});
