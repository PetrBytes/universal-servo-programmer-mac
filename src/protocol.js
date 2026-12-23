/*
 * Servo programmer protocol (reverse engineered from
 * Axon_Servo_Programming_Software_v1.0.5.exe and AGFRC's AllInV2_agf_3.76.exe).
 *
 * Both tools drive the same USB HID programmer, VID 0x0471 PID 0x13AA, with the
 * same packets. Every exchange is one 64-byte output report followed by one
 * 64-byte input report:
 *   out: [0x04, cmd, addrHi, addrLo, len (<=59), data...]
 *   in : [id, status(!=0 ok), err(0 ok for reads), ?, ?, data...]
 *
 * The AGFRC tool is a newer build of the same program. On top of Axon's AAS /
 * ANS / UPL servo types it knows a fourth type (identify byte 0x33) with a
 * 43-byte parameter block in a different layout. This app calls that type AGF.
 *
 * Works in Node (tests) and in the browser/Electron renderer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Axon = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VENDOR_ID = 0x0471;
  const PRODUCT_ID = 0x13aa;
  const REPORT_ID = 0x04;
  const CHUNK = 59;
  const PARAM_LEN = 0x5f;
  const PACKET_DELAY_MS = 25;

  const CMD = {
    MODULE_STATUS: 0x91,
    MODULE_INIT: 0x90,
    IDENTIFY: 0x8a,
    READ_PARAMS: 0xcd,
    WRITE_PARAMS: 0xcb,
    FACTORY_DEFAULT: 0x5a,
  };

  // Servo families, as the original tools tell them apart.
  const FAMILY = {
    AAS: 'AAS', // standard Axon servos: full parameter page
    UPL: 'UPL', // reduced page: inversion, max power, ProPTL
    ANS: 'ANS', // recognised but the original software exposes no parameters
    AGF: 'AGF', // AGFRC-style servos (identify type 0x33), e.g. A81BHMW: 43-byte block
  };

  // Parameter block length per family (the AGFRC tool reads 0x2b bytes for type 0x33).
  const BLOCK_LEN = { AAS: PARAM_LEN, UPL: PARAM_LEN, ANS: PARAM_LEN, AGF: 0x2b };
  const blockLen = (family) => BLOCK_LEN[family] || PARAM_LEN;

  /*
   * AGF servos whose firmware's second version byte has 0x5_ or 0x6_ in the high
   * nibble also have over-temperature (OTP) and over-current (OCP) protection.
   * The AGFRC tool greys those settings out on every other firmware and then
   * only writes the first 0x18 bytes instead of 0x1c.
   */
  const agfHasOTP = (verByte) => (verByte & 0xf0) === 0x50 || (verByte & 0xf0) === 0x60;
  const AGF_WRITE_LEN = 0x18;
  const AGF_WRITE_LEN_OTP = 0x1c;
  // AGF parameter block layout.
  const AGF = {
    damping: 0x01, sensitivity: 0x02, maxPower: 0x06, rangeL: 0x08, rangeR: 0x09, softStart: 0x0a,
    olPower: 0x0c, olTime: 0x0f, signalByte: 0x12, flags: 0x14, neutral: 0x16, otp: 0x18, ocp: 0x19,
  };
  const AGF_SIGNAL_SSR = 0xdc; // byte 0x12 when SANWA SR is on
  const AGF_SIGNAL_UR = 0x8f; // byte 0x12 when FUTABA UR is on
  const AGF_OL_STEP = 0.077; // seconds per raw overload time step (AGF: 1 / 12.987)
  const SIGNAL_MODES = ['Standard', 'FUTABA SR', 'SANWA SR', 'FUTABA UR'];

  const PPM_RANGES = [
    { label: '500 – 2500 µs', hi: 0x3bd0, lo: 0x0bf6 },
    { label: '900 – 2100 µs', hi: 0x323e, lo: 0x1588 },
    { label: '1100 – 1900 µs', hi: 0x2d75, lo: 0x1a51 },
  ];
  const NB_RANGE = { label: '450 – 1050 µs (Narrow Band)', hi: 0x191f, lo: 0x0ac4 };
  const SSR_RANGE = { label: '130 – 470 µs (Sanwa SSR)', hi: 0x0b3e, lo: 0x031c };

  const LOST_PPM = ['Release', 'Keep Position', 'Go to Neutral'];

  const LIMITS = {
    range: [1, 255],
    neutral: [-127, 127],
    deadband: [0, 3],
    maxPower: [100, 255],
    damping: [50, 600],
    ppmRange: [0, 2],
    olPower: [0, 100], // percent
    olTime: [0, 26], // seconds (byte * 0.102)
    uplMaxPower: [100, 255],
    uplProPTL: [0, 255],
    // AGF limits, as the AGFRC tool sets its controls for type 0x33 servos.
    agfRange: [10, 255],
    agfNeutral: [-25, 25],
    agfSensitivity: [5, 100],
    agfMaxPower: [25, 255],
    agfDamping: [1, 255],
    agfSoftStart: [1, 11], // Level 11 is stored as 0xff
    agfOlPower: [1, 100], // percent
    agfOlTime: [0, 18], // seconds
    agfOTP: [50, 100], // °C
    agfOCP: [1, 20], // A
  };

  /*
   * SAFETY. Only these commands can ever be sent. Firmware commands used by the
   * Windows "UPF" tab (0x80-0x83) are deliberately absent, so this app cannot
   * erase or flash a servo even if there were a bug elsewhere.
   */
  const ALLOWED_CMDS = new Set([0x91, 0x90, 0x8a, 0xcd, 0xcb, 0x5a]);

  /*
   * Firmware ("Mode") commands, as sent by the Windows tool's Mode button.
   * They never go through _packet (ALLOWED_CMDS above still blocks them there).
   * Only flashFirmware() can send them, and only while it is running.
   *   0x80 enter boot loader, reply 'V' + 3 version chars + 2 boot bytes
   *   0x81 key exchange: 22 random bytes out, 22 back, session key = out XOR back
   *   0x82 one step, XORed with the session key: erase a page or write a record
   *   0x83 leave the boot loader (ff 55 aa), also sent to abort
   */
  const FLASH = { BOOT: 0x80, KEY: 0x81, STEP: 0x82, END: 0x83 };
  const FLASH_CMDS = new Set(Object.values(FLASH));
  const FLASH_LEN = 22;
  const ERASE_OK = 0x55;
  // Families with an Axon "Mode" firmware (the files name the model: SA33 MINI, SA81BHMW MAX).
  const FLASHABLE = new Set(['AAS', 'UPL']);

  /*
   * SAFETY. The only parameter-block bytes a write may change, per family.
   * These are exactly the bytes the Windows software's encoders touch.
   * Everything else (calibration, identity, unknown bytes) is always copied
   * back unchanged from what the servo currently holds.
   */
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  const WRITABLE = {
    AAS: new Set([...range(0x00, 0x06), 0x0a, 0x0b, 0x0c, 0x0f, 0x11, 0x12, 0x13, 0x25, ...range(0x27, 0x2c), ...range(0x35, 0x3a)]),
    UPL: new Set([0x12, 0x25, 0x36]),
    // Bytes the AGFRC tool's type-0x33 encoder sets from the visible controls.
    // (It also rewrites 0x00 and 0x07 from a hidden factory page; they are kept as read.)
    AGF: new Set([0x01, 0x02, 0x06, 0x08, 0x09, 0x0a, ...range(0x0c, 0x11), 0x12, 0x14, 0x16, 0x17]),
  };
  const WRITABLE_AGF_OTP = new Set([...WRITABLE.AGF, 0x18, 0x19]);
  /** The writable bytes for a family; AGF depends on whether the firmware has OTP/OCP. */
  const writableFor = (family, caps) => (family === FAMILY.AGF && caps && caps.otp ? WRITABLE_AGF_OTP : WRITABLE[family]);

  /*
   * SAFETY. Families the Windows software lets you factory-reset. Its Default
   * button is greyed out for UPL servos, so this app refuses too.
   */
  const FACTORY_RESET = new Set([FAMILY.AAS]);

  // Manufacture date (0x30-0x32) and model name (0x40-0x47).
  const IDENTITY_BYTES = [0x30, 0x31, 0x32, 0x40, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47];
  // AGF: manufacture date (0x1f day, 0x20 month, 0x21 year) and model name (0x22-0x29).
  const AGF_IDENTITY_BYTES = [0x1f, 0x20, 0x21, ...range(0x22, 0x29)];
  const identityBytes = (family) => (family === FAMILY.AGF ? AGF_IDENTITY_BYTES : IDENTITY_BYTES);
  const nameAt = (family) => (family === FAMILY.AGF ? 0x22 : 0x40);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, [a, b]) => Math.min(b, Math.max(a, v));
  const u16 = (p, i) => (p[i] << 8) | p[i + 1];
  const put16 = (p, i, v) => { p[i] = (v >> 8) & 0xff; p[i + 1] = v & 0xff; };

  const olPowerOf = (b) => Math.round(((b * 100) / 255) * 10) / 10; // %
  // Seconds, rounded to 0.1 s like the Windows software. Raw steps are 0.102 s, so
  // every raw byte still maps to a different displayed value.
  const olTimeOf = (b) => Math.round(b * 0.102 * 10) / 10;

  class ProtocolError extends Error {}
  /** A firmware flash that failed. firmwareTouched: the old firmware was already (partly) erased. */
  class FlashError extends ProtocolError {
    constructor(message, { stage, firmwareTouched = false } = {}) { super(message); this.stage = stage; this.firmwareTouched = firmwareTouched; }
  }
  const defaultRandom = (n) => {
    const b = new Uint8Array(n);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b);
    else for (let i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256);
    return b;
  };
  const modelOf = (name) => String(name || '').replace(/ /g, '');

  /* ---------------------------------------------------------------- codec */

  function decodeInfo(P, family = FAMILY.AAS) {
    const at = nameAt(family);
    let name = '';
    for (let i = 0; i < 8; i++) {
      const c = P[at + i];
      name += c === 0x2a || c === 0 ? ' ' : String.fromCharCode(c);
    }
    const [d, m, y] = family === FAMILY.AGF ? [P[0x1f], P[0x20], P[0x21]] : [P[0x30], P[0x31], P[0x32]];
    return { name: name.trim(), manufactured: `${2000 + y}/${m}/${d}` };
  }

  function decodeAAS(P) {
    const f = P[0x25];
    const s = {
      softStart: !!(f & 0x10),
      narrowBand: !!(f & 0x08),
      sanwaSSR: !!(f & 0x04),
      inversion: !!(f & 0x02),
      overload: !!(f & 0x80),
      lostPPM: f & 0x40 ? (f & 0x20 ? 2 : 1) : 0,
      range: P[0x04],
      neutral: P[0x06] - 128,
      deadband: 0,
      ppmRange: 2,
      maxPower: 0,
      damping: 0,
      olLevels: [],
    };
    const n = P[0x0c] >> 4;
    s.deadband = n > 1 ? n - 1 : 0;
    if (s.deadband > 3) s.deadband = 3;

    const us = u16(P, 0) * 0.16326530612244897;
    s.ppmRange = us > 2450 ? 0 : us > 2005 ? 1 : 2;

    if (P[0x26] & 0x40) { s.maxPower = P[0x13]; s.damping = u16(P, 0x27); }
    else { s.maxPower = P[0x12]; s.damping = u16(P, 0x0a); }

    for (let i = 0; i < 3; i++) {
      s.olLevels.push({
        power: olPowerOf(P[0x35 + 2 * i]),
        time: olTimeOf(P[0x36 + 2 * i]),
        rawPower: P[0x35 + 2 * i],
        rawTime: P[0x36 + 2 * i],
      });
    }
    return s;
  }

  function setInversion(P, on) {
    // The original toggles bit 0 whenever bit 1 (inversion) changes.
    const was = !!(P[0x25] & 0x02);
    if (on === was) return;
    if (on) P[0x25] |= 0x02; else P[0x25] &= ~0x02 & 0xff;
    P[0x25] ^= 0x01;
  }

  function encodeAAS(src, s) {
    const P = Uint8Array.from(src);
    const range = clamp(s.range | 0, LIMITS.range);

    if (s.softStart) P[0x25] |= 0x10; else P[0x25] &= 0xef;

    let ppm;
    if (s.narrowBand) { P[0x25] |= 0x08; ppm = NB_RANGE; }
    else if (s.sanwaSSR) { P[0x25] |= 0x04; ppm = SSR_RANGE; }
    else { P[0x25] &= 0xf3; ppm = PPM_RANGES[clamp(s.ppmRange | 0, LIMITS.ppmRange)]; }
    put16(P, 0, ppm.hi);
    put16(P, 2, ppm.lo);
    P[0x04] = range;
    P[0x05] = range;

    setInversion(P, !!s.inversion);

    if (s.overload) {
      P[0x25] |= 0x80;
      s.olLevels.forEach((lv, i) => {
        // Keep the original byte if the user didn't touch it (avoids rounding drift).
        P[0x35 + 2 * i] = lv.rawPower !== undefined && lv.power === olPowerOf(lv.rawPower)
          ? lv.rawPower
          : clamp(Math.round((lv.power * 255) / 100), [0, 255]);
        P[0x36 + 2 * i] = lv.rawTime !== undefined && lv.time === olTimeOf(lv.rawTime)
          ? lv.rawTime
          : clamp(Math.round(lv.time / 0.102), [0, 255]);
      });
    } else {
      P[0x25] &= 0x7f;
    }

    const lost = clamp(s.lostPPM | 0, [0, 2]);
    if (lost === 0) P[0x25] &= 0x9f;
    else if (lost === 1) { P[0x25] &= 0xdf; P[0x25] |= 0x40; }
    else P[0x25] |= 0x60;

    P[0x06] = (clamp(s.neutral | 0, LIMITS.neutral) + 0x80) & 0xff;
    P[0x0c] = ((clamp(s.deadband | 0, LIMITS.deadband) + 1) << 4) & 0xff;

    const pwr = clamp(s.maxPower | 0, LIMITS.maxPower);
    P[0x12] = pwr; P[0x13] = pwr; P[0x11] = pwr;
    P[0x0f] = (pwr - 20) & 0xff;

    const damp = clamp(s.damping | 0, LIMITS.damping);
    put16(P, 0x0a, damp); put16(P, 0x27, damp);
    put16(P, 0x29, damp); put16(P, 0x2b, damp);
    return P;
  }

  function decodeUPL(P) {
    return { inversion: !!(P[0x25] & 0x02), maxPower: P[0x12], proPTL: P[0x36] };
  }

  function encodeUPL(src, s) {
    const P = Uint8Array.from(src);
    setInversion(P, !!s.inversion);
    P[0x12] = clamp(s.maxPower | 0, [0, 255]);
    P[0x36] = clamp(s.proPTL | 0, LIMITS.uplProPTL);
    return P;
  }

  /* AGF (type 0x33). Mirrors the AGFRC tool's decoder (0x4084b8) and encoder (0x40ad80). */
  const agfOlPowerOf = olPowerOf;
  const agfOlTimeOf = (b) => Math.round(b * AGF_OL_STEP * 10) / 10;
  const s16le = (p, i) => { const v = p[i] | (p[i + 1] << 8); return v & 0x8000 ? v - 0x10000 : v; };

  function agfSignalOf(P) {
    const f = P[AGF.flags];
    if (f & 0x10) return 1; // FUTABA SR (the AGFRC tool checks this one first)
    if (f & 0x80) {
      if (P[AGF.signalByte] === AGF_SIGNAL_SSR) return 2;
      if (P[AGF.signalByte] === AGF_SIGNAL_UR) return 3;
    }
    return 0;
  }

  function decodeAGF(P, caps = {}) {
    const f = P[AGF.flags];
    const ss = P[AGF.softStart];
    const s = {
      rangeR: P[AGF.rangeR],
      rangeL: P[AGF.rangeL],
      neutral: s16le(P, AGF.neutral),
      sensitivity: P[AGF.sensitivity],
      maxPower: P[AGF.maxPower],
      damping: P[AGF.damping],
      inversion: !!(f & 0x01),
      signal: agfSignalOf(P),
      lostPPM: f & 0x40 ? (f & 0x08 ? 2 : 1) : 0,
      // 1..10 as stored; anything above 10 (the tool writes 0xff) is Level 11. 0 = not set.
      softStart: ss > 10 ? 11 : ss,
      rawSoftStart: ss,
      overload: true, // always on for this type; the AGFRC tool has no switch for it
      olLevels: [],
    };
    for (let i = 0; i < 3; i++) {
      const rp = P[AGF.olPower + i], rt = P[AGF.olTime + i];
      s.olLevels.push({ power: agfOlPowerOf(rp), time: agfOlTimeOf(rt), rawPower: rp, rawTime: rt });
    }
    if (caps.otp) {
      s.otp = P[AGF.otp];
      s.ocp = Math.round(P[AGF.ocp]) / 10;
      s.rawOCP = P[AGF.ocp];
    }
    return s;
  }

  function encodeAGF(src, s, caps = {}) {
    const P = Uint8Array.from(src);
    const L = LIMITS;
    // Soft start: Level 1-10 stored as 1-10, Level 11 as 0xff. Keep the raw byte if untouched.
    const lvl = s.softStart | 0;
    if (s.rawSoftStart !== undefined && lvl === (s.rawSoftStart > 10 ? 11 : s.rawSoftStart)) P[AGF.softStart] = s.rawSoftStart & 0xff;
    else { const c = clamp(lvl, L.agfSoftStart); P[AGF.softStart] = c === 11 ? 0xff : c; }
    P[AGF.rangeR] = clamp(s.rangeR | 0, L.agfRange);
    P[AGF.rangeL] = clamp(s.rangeL | 0, L.agfRange);
    const n = clamp(s.neutral | 0, L.agfNeutral) & 0xffff; // int16, little endian
    P[AGF.neutral] = n & 0xff; P[AGF.neutral + 1] = (n >> 8) & 0xff;
    P[AGF.damping] = clamp(s.damping | 0, L.agfDamping);
    P[AGF.maxPower] = clamp(s.maxPower | 0, L.agfMaxPower);
    P[AGF.sensitivity] = clamp(s.sensitivity | 0, L.agfSensitivity);

    if (s.inversion) P[AGF.flags] |= 0x01; else P[AGF.flags] &= 0xfe;

    // Signal mode. Keep everything as read unless the user picked a different mode,
    // so an unrecognised bit pattern is never "tidied up" by accident.
    const sig = clamp(s.signal | 0, [0, 3]);
    if (sig !== agfSignalOf(src)) {
      if (sig === 1) { P[AGF.flags] |= 0x10; P[AGF.flags] &= 0x7f; }
      else {
        P[AGF.flags] &= 0xef;
        if (sig === 2 || sig === 3) { P[AGF.flags] |= 0x80; P[AGF.signalByte] = sig === 2 ? AGF_SIGNAL_SSR : AGF_SIGNAL_UR; }
        else P[AGF.flags] &= 0x7f;
      }
    }

    (s.olLevels || []).slice(0, 3).forEach((lv, i) => {
      P[AGF.olPower + i] = lv.rawPower !== undefined && lv.power === agfOlPowerOf(lv.rawPower)
        ? lv.rawPower
        : clamp(Math.round((clamp(lv.power, L.agfOlPower) * 255) / 100), [0, 255]);
      P[AGF.olTime + i] = lv.rawTime !== undefined && lv.time === agfOlTimeOf(lv.rawTime)
        ? lv.rawTime
        : clamp(Math.round(clamp(lv.time, L.agfOlTime) / AGF_OL_STEP), [0, 255]);
    });

    const lost = clamp(s.lostPPM | 0, [0, 2]);
    if (lost === 0) P[AGF.flags] &= 0xb7;
    else if (lost === 1) { P[AGF.flags] &= 0xf7; P[AGF.flags] |= 0x40; }
    else P[AGF.flags] |= 0x48;

    if (caps.otp) {
      P[AGF.otp] = clamp(Math.round(s.otp), L.agfOTP);
      P[AGF.ocp] = s.rawOCP !== undefined && s.ocp === Math.round(s.rawOCP) / 10
        ? s.rawOCP
        : Math.round(clamp(s.ocp, L.agfOCP) * 10);
    }
    return P;
  }

  function decode(family, P, caps) {
    if (family === FAMILY.AAS) return decodeAAS(P);
    if (family === FAMILY.UPL) return decodeUPL(P);
    if (family === FAMILY.AGF) return decodeAGF(P, caps);
    return {};
  }
  function encode(family, P, s, caps) {
    if (family === FAMILY.AAS) return encodeAAS(P, s);
    if (family === FAMILY.UPL) return encodeUPL(P, s);
    if (family === FAMILY.AGF) return encodeAGF(P, s, caps);
    throw new ProtocolError('This servo type has no writable parameters.');
  }

  /* -------------------------------------------------------------- checks */

  /** Returns a reason string if a block is clearly not a valid parameter block. */
  function hardCheck(P, family = FAMILY.AAS) {
    if (!P || P.length !== blockLen(family)) return 'the servo returned the wrong amount of data.';
    const first = P[0];
    if (P.every((b) => b === first)) return 'the servo returned blank data (every byte the same).';
    const at = nameAt(family);
    for (let i = at; i < at + 8; i++) {
      const c = P[i];
      if (c !== 0 && (c < 0x20 || c > 0x7e)) return 'the servo name area contains unexpected data.';
    }
    return null;
  }

  /**
   * Non-fatal: things the Windows software always leaves consistent. If any
   * are off, the servo may use a layout this app doesn't know, so the UI asks
   * for extra confirmation before writing.
   */
  function softCheck(family, P) {
    const w = [];
    if (family === FAMILY.AGF) {
      const inR = (v, [a, b]) => v >= a && v <= b;
      if (!inR(P[AGF.rangeR], LIMITS.agfRange) || !inR(P[AGF.rangeL], LIMITS.agfRange)) w.push('Travel Range is outside 10–255');
      if (!inR(s16le(P, AGF.neutral), LIMITS.agfNeutral)) w.push('Servo Neutral is outside −25…25');
      if (!inR(P[AGF.sensitivity], LIMITS.agfSensitivity)) w.push('Sensitivity is outside 5–100');
      if (!inR(P[AGF.maxPower], LIMITS.agfMaxPower)) w.push('PWM Power is below 25');
      if (P[AGF.damping] === 0) w.push('Damping Factor is 0');
      const ss = P[AGF.softStart];
      if (!(ss <= 10 || ss === 0xff)) w.push('Soft Start byte is not one the AGFRC software writes');
      if ((P[AGF.flags] & 0x80) && !(P[AGF.flags] & 0x10) && P[AGF.signalByte] !== AGF_SIGNAL_SSR && P[AGF.signalByte] !== AGF_SIGNAL_UR) w.push('signal mode is not one the AGFRC software knows');
      return w;
    }
    if (family !== FAMILY.AAS) return w;
    const hi = u16(P, 0);
    const known = [...PPM_RANGES, NB_RANGE, SSR_RANGE].map((r) => r.hi);
    if (!known.includes(hi)) w.push('PPM range value is not one the Windows software uses');
    if (P[4] === 0) w.push('Range is 0');
    if (P[4] !== P[5]) w.push('the two Range bytes differ');
    const sens = P[0x0c] >> 4;
    if ((P[0x0c] & 0x0f) !== 0 || sens < 1 || sens > 4) w.push('Sensitivity byte is out of the usual range');
    const damp = u16(P, P[0x26] & 0x40 ? 0x27 : 0x0a);
    if (damp < 50 || damp > 600) w.push('Damping is outside 50–600');
    const pwr = P[P[0x26] & 0x40 ? 0x13 : 0x12];
    if (pwr < 100) w.push('Max Power is below 100');
    return w;
  }

  /* ----------------------------------------------------------- transport */

  /**
   * transport.exchange(Uint8Array(64)) -> Promise<Uint8Array(64)>
   * byte 0 of both is the report id.
   */
  class Programmer {
    constructor(transport, { delay = PACKET_DELAY_MS, log = () => {} } = {}) {
      this.t = transport;
      this.delay = delay;
      this.log = log;
      this.busy = Promise.resolve();
    }

    // Serialise all USB traffic so overlapping clicks can't interleave packets.
    _lock(fn) {
      const run = this.busy.then(fn, fn);
      this.busy = run.catch(() => {});
      return run;
    }

    async _packet(cmd, addr, len, data) {
      if (!ALLOWED_CMDS.has(cmd)) throw new ProtocolError(`Blocked command 0x${cmd.toString(16)}.`);
      if (len > CHUNK) throw new ProtocolError('Packet too long.');
      const out = new Uint8Array(64);
      out[0] = REPORT_ID; out[1] = cmd;
      out[2] = (addr >> 8) & 0xff; out[3] = addr & 0xff; out[4] = len;
      if (data) out.set(data.subarray(0, len), 5);
      if (this.delay) await sleep(this.delay);
      const r = await this.t.exchange(out);
      if (!r || r.length < 5) throw new ProtocolError('No reply from programmer.');
      return r;
    }

    async _read(cmd, addr, length) {
      const buf = new Uint8Array(length);
      let off = 0;
      while (off < length) {
        const n = Math.min(CHUNK, length - off);
        const r = await this._packet(cmd, addr + off, n);
        if (r[1] === 0 || r[2] !== 0) {
          throw new ProtocolError(`Read 0x${cmd.toString(16)} rejected (status ${r[1]}, ${r[2]}).`);
        }
        buf.set(r.subarray(5, 5 + n), off);
        off += n;
      }
      return buf;
    }

    async _write(cmd, addr, data) {
      let off = 0;
      while (off < data.length) {
        const n = Math.min(CHUNK, data.length - off);
        const r = await this._packet(cmd, addr + off, n, data.subarray(off, off + n));
        if (r[1] === 0) throw new ProtocolError(`Write 0x${cmd.toString(16)} rejected.`);
        off += n;
      }
    }

    /** Adapter handshake done by the original when the USB stick is plugged in. */
    initModule() {
      return this._lock(async () => {
        let st = await this._read(CMD.MODULE_STATUS, 0, 0x20);
        if (st[0] === 1) return true;
        if (st[0] === 0) {
          await this._write(CMD.MODULE_INIT, 0x100, st);
          st = await this._read(CMD.MODULE_STATUS, 0, 0x20);
          return st[0] === 1;
        }
        return false;
      });
    }

    _identify() {
      return this._read(CMD.IDENTIFY, 0, 4).then((d) => {
        const version = 'V' + [d[1], d[2], d[3]].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
        let family = null;
        if (d[0] === 3 && d[2] === 1) family = FAMILY.AAS;
        else if (d[0] === 2 && d[2] === 1) family = FAMILY.ANS;
        else if (d[0] === 0x33 && d[2] === 1) family = FAMILY.AGF;
        else if (d[0] === 4) family = FAMILY.UPL;
        const caps = family === FAMILY.AGF ? { otp: agfHasOTP(d[1]) } : {};
        return { family, version, caps, raw: Array.from(d) };
      });
    }

    /**
     * Presence check, exactly like the Windows tools' polling timer:
     * one identify packet; a servo is present only if the reply is
     * status 1 / error 0, byte 2 == 1 and the type is AAS (3), AGF (0x33) or UPL (4).
     * Never throws for a missing servo; resolves null instead.
     */
    probe() {
      return this._lock(async () => {
        const r = await this._packet(CMD.IDENTIFY, 0, 4);
        if (r[1] !== 1 || r[2] !== 0) return null;
        const d = r.subarray(5, 9);
        if (d[2] !== 1) return null;
        if (d[0] === 3) return FAMILY.AAS;
        if (d[0] === 0x33) return FAMILY.AGF;
        if (d[0] === 4) return FAMILY.UPL;
        return null;
      });
    }

    /** Identify the servo and read its parameter block. */
    readServo() {
      return this._lock(async () => {
        const id = await this._identify();
        if (!id.family) throw new ProtocolError(`No supported servo detected (identify ${id.raw.map((b) => b.toString(16).padStart(2, '0')).join(' ')}). Check the servo is plugged into the programmer.`);
        const block = await this._read(CMD.READ_PARAMS, 0, blockLen(id.family));
        return {
          ...id,
          ...(id.family === FAMILY.ANS ? { name: '', manufactured: '' } : decodeInfo(block, id.family)),
          block,
          settings: decode(id.family, block, id.caps),
        };
      });
    }

    /**
     * Read-modify-write exactly like the original, with extra safety checks,
     * then read back and verify. Returns the freshly read servo state.
     *
     * expect: { family, version, block } from the read the user edited. The
     * write is refused if a different servo (or a changed one) is now plugged in.
     * rawBlock: restore a backup; only WRITABLE bytes are taken from it.
     */
    writeServo(settings, { rawBlock, expect } = {}) {
      return this._lock(async () => {
        const id = await this._identify();
        if (!id.family) throw new ProtocolError('No servo detected.');
        const writable = writableFor(id.family, id.caps);
        if (!writable) throw new ProtocolError('This servo type has no writable parameters.');
        if (expect && (expect.family !== id.family || expect.version !== id.version)) {
          throw new ProtocolError('A different servo is plugged in now. Nothing was written. Read it first.');
        }
        const len = blockLen(id.family);
        const current = await this._read(CMD.READ_PARAMS, 0, len);
        const sanity = hardCheck(current, id.family);
        if (sanity) throw new ProtocolError(`Refusing to write: ${sanity} Nothing was written.`);
        if (expect && expect.block) {
          for (const i of identityBytes(id.family)) {
            if (current[i] !== expect.block[i]) throw new ProtocolError('A different servo is plugged in now. Nothing was written. Read it first.');
          }
        }

        let next;
        if (rawBlock) {
          if (rawBlock.length !== len) throw new ProtocolError('Backup has the wrong size. Nothing was written.');
          next = Uint8Array.from(current);
          for (const i of writable) next[i] = rawBlock[i];
        } else {
          next = encode(id.family, current, settings, id.caps);
        }
        if (next.length !== len) throw new ProtocolError('Bad parameter block length.');
        // Belt and braces: anything outside the writable set must be untouched.
        for (let i = 0; i < len; i++) {
          if (!writable.has(i) && next[i] !== current[i]) {
            throw new ProtocolError(`Internal safety check failed (byte 0x${i.toString(16)}). Nothing was written.`);
          }
        }
        let changed = 0;
        for (let i = 0; i < len; i++) if (next[i] !== current[i]) changed++;
        if (changed) {
          // AGF: like the AGFRC tool, send only the settings area at the start of the block
          // (0x18 bytes, or 0x1c with OTP/OCP). Name, date and the rest are never sent.
          const sendLen = id.family === FAMILY.AGF ? (id.caps.otp ? AGF_WRITE_LEN_OTP : AGF_WRITE_LEN) : len;
          await this._write(CMD.WRITE_PARAMS, 0, next.subarray(0, sendLen));
        }

        const back = await this._read(CMD.READ_PARAMS, 0, len);
        /*
         * Verify the settings we wrote: every writable byte must read back as sent.
         * Other bytes are the servo's own (identity, calibration, and on AGF servos
         * apparently a byte the firmware updates itself after a write, such as a
         * checksum). Those are reported separately and are not an error.
         */
        const mismatch = [];
        const selfChanged = [];
        for (let i = 0; i < len; i++) {
          if (back[i] === next[i]) continue;
          (writable.has(i) ? mismatch : selfChanged).push({ offset: i, expected: next[i], got: back[i] });
        }
        return {
          ...id, ...decodeInfo(back, id.family), block: back,
          settings: decode(id.family, back, id.caps), previous: current, mismatch, selfChanged, changedBytes: changed,
        };
      });
    }

    /* ------------------------------------------------- firmware (Mode) */

    async _flashPacket(cmd, payload) {
      if (!this._flashing || !FLASH_CMDS.has(cmd)) throw new ProtocolError(`Blocked command 0x${cmd.toString(16)}.`);
      const out = new Uint8Array(64);
      out[0] = REPORT_ID; out[1] = cmd;
      out.set(payload, 2);
      if (this.delay) await sleep(this.delay);
      const r = await this.t.exchange(out);
      if (!r || r.length < 5) throw new ProtocolError('No reply from programmer.');
      return r;
    }

    /** One XORed 22-byte step, like the Windows tool: random padding, then XOR with the session key. */
    async _flashStep(plain, key, random) {
      const buf = random(FLASH_LEN);
      buf.set(plain, 0);
      for (let i = 0; i < FLASH_LEN; i++) buf[i] ^= key[i];
      const r = await this._flashPacket(FLASH.STEP, Uint8Array.of(FLASH_LEN, ...buf));
      return r[1] !== 0 && r[2] === 0 ? r[5] : null;
    }

    _flashEnd() {
      const p = new Uint8Array(FLASH_LEN + 1);
      p[0] = FLASH_LEN; p[1] = 0xff; p[2] = 0x55; p[3] = 0xaa;
      return this._flashPacket(FLASH.END, p);
    }

    /**
     * Flash an Axon .sfw firmware (parsed by AxonFirmware.parse), the same way
     * the Windows tool's Mode button does. This is how a servo is switched
     * between Servo Mode and CR Mode.
     *
     * Safety, before anything is erased:
     *  - the servo must identify as AAS/UPL and its model name must equal the
     *    file's (SA33 file only on a SA33 servo), and it must be the servo the
     *    user read (expect.block identity bytes);
     *  - the boot loader must answer 'V..' and its two boot bytes must match the
     *    file's header (Windows "Error 1030");
     *  - the file itself was fully checked by the parser (no boot loader area,
     *    every write goes to a page erased first, checksums).
     * Every erase must answer 0x55 and every write must echo the record's
     * checksum, or the flash stops and the boot loader is told to stop (0x83).
     *
     * official: the AxonFirmware catalog entry this file is (by SHA-256), if any.
     *   AGF servos accept only an official file whose entry lists AGF.
     * recover: { model, family } to re-flash a servo whose firmware a failed flash
     * already erased (it can't identify any more). Only the model remembered
     * from that servo is accepted. If the plugged-in servo does identify, the
     * normal checks apply instead, so a healthy servo of another model can't
     * receive the remembered model's firmware.
     */
    flashFirmware(fw, { expect, recover, official, onProgress = () => {}, random = defaultRandom } = {}) {
      return this._lock(async () => {
        if (!fw || !fw.steps || !fw.model) throw new FlashError('No firmware file loaded.', { stage: 'check' });
        // A servo that still answers is never treated as "being repaired": it gets every normal check.
        let answers = null;
        if (recover) answers = await this._identify().then((id) => (id.family ? id : null), () => null);
        if (recover && !answers) {
          if (recover.family === 'AGF' && !(official && official.families && official.families.includes('AGF') && official.model === fw.model)) {
            throw new FlashError('This AGF servo can only be repaired with AGFRC’s official firmware for its model. Nothing was flashed.', { stage: 'check' });
          }
          if (modelOf(recover.model) !== fw.model) throw new FlashError(`This firmware is for ${fw.model}, but the servo being repaired is ${recover.model}. Nothing was flashed.`, { stage: 'check' });
        } else {
          const id = answers || await this._identify();
          if (!id.family) throw new FlashError('No servo detected. Nothing was flashed.', { stage: 'check' });
          // AGF (AGFRC-type) servos: only a maker's official file listed for AGF servos, never a file of unknown origin.
          const agfOk = id.family === 'AGF' && official && official.families && official.families.includes('AGF') && official.model === fw.model;
          if (!FLASHABLE.has(id.family) && !agfOk) {
            throw new FlashError(id.family === 'AGF'
              ? 'AGF servos can only be switched with AGFRC’s official firmware for their model. Nothing was flashed.'
              : `Mode switching isn't available for ${id.family} servos. Nothing was flashed.`, { stage: 'check' });
          }
          const block = await this._read(CMD.READ_PARAMS, 0, blockLen(id.family));
          if (expect) {
            if (expect.family !== id.family || expect.version !== id.version) throw new FlashError('A different servo is plugged in now. Read it first. Nothing was flashed.', { stage: 'check' });
            if (expect.block) for (const i of identityBytes(id.family)) {
              if (block[i] !== expect.block[i]) throw new FlashError('A different servo is plugged in now. Read it first. Nothing was flashed.', { stage: 'check' });
            }
          }
          const name = modelOf(decodeInfo(block, id.family).name);
          if (name !== fw.model) throw new FlashError(`This firmware is for ${fw.model}, but the servo is ${name || 'unnamed'}. Nothing was flashed.`, { stage: 'check' });
        }

        this._flashing = true;
        let touched = false;
        let stage = 'boot';
        const fail = async (msg) => {
          try { await this._flashEnd(); } catch { /* best effort */ }
          throw new FlashError(msg, { stage, firmwareTouched: touched });
        };
        try {
          const b = await this._flashPacket(FLASH.BOOT, Uint8Array.of(4, 1, 2, 3, 4));
          const v = b.subarray(5, 11);
          if (b[1] === 0 || b[2] !== 0 || v[0] !== 0x56) await fail('The servo’s boot loader didn’t answer. Nothing was flashed.');
          const boot = String.fromCharCode(v[0], v[1], v[2], v[3]);
          if (v[1] === 0x30 && v[3] === 0x32) await fail(`Boot loader ${boot} is too old to update. Nothing was flashed.`);
          if (v[4] !== fw.boot[0] || v[5] !== fw.boot[1]) await fail('This firmware doesn’t match the servo’s boot loader (Windows error 1030). Nothing was flashed.');

          stage = 'key';
          const mine = random(FLASH_LEN);
          const kr = await this._flashPacket(FLASH.KEY, Uint8Array.of(FLASH_LEN, ...mine));
          if (kr[1] === 0 || kr[2] !== 0) await fail('The servo didn’t accept the update (key exchange). Nothing was flashed.');
          const key = new Uint8Array(FLASH_LEN);
          for (let i = 0; i < FLASH_LEN; i++) key[i] = mine[i] ^ kr[5 + i];

          const total = fw.steps.length;
          for (let n = 0; n < total; n++) {
            const s = fw.steps[n];
            if (s.op === 'erase') {
              stage = 'erase'; touched = true;
              const got = await this._flashStep(Uint8Array.of(0x0a, s.page >> 8, s.page & 0xff), key, random);
              if (got !== ERASE_OK) await fail(`Erase failed at page 0x${s.page.toString(16)}.`);
            } else {
              stage = 'write';
              const rec = Uint8Array.of(0x3a, s.data.length, s.addr >> 8, s.addr & 0xff, 0x00, ...s.data);
              const got = await this._flashStep(rec, key, random);
              if (got !== s.checksum) await fail(`Write failed at 0x${s.addr.toString(16)} (step ${n + 1} of ${total}).`);
            }
            onProgress(n + 1, total);
          }
          stage = 'end';
          await this._flashEnd();
          return { boot, steps: total, model: fw.model };
        } catch (e) {
          if (e instanceof FlashError) throw e;
          try { await this._flashEnd(); } catch { /* best effort */ }
          throw new FlashError(`${e.message || e}`, { stage, firmwareTouched: touched });
        } finally {
          this._flashing = false;
        }
      });
    }

    factoryDefault() {
      return this._lock(async () => {
        const id = await this._identify().catch(() => ({}));
        if (!id.family || !writableFor(id.family, id.caps)) throw new ProtocolError('No supported servo detected. Nothing was reset.');
        if (!FACTORY_RESET.has(id.family)) throw new ProtocolError(`Factory reset isn't available for ${id.family} servos (the Windows software doesn't allow it either). Nothing was reset.`);
        const r = await this._read(CMD.FACTORY_DEFAULT, 0, 1);
        if (r[0] !== 0xaa) throw new ProtocolError("Servo refused factory reset.");
        return true;
      });
    }
  }

  /* ------------------------------------------------------- mock (tests/demo) */

  /*
   * An AGF block with the values the AGFRC tool showed for an A81BHMW
   * (firmware V320102, made 2024/6/12): Travel Range 130/130, Neutral 0,
   * Damping 120, PWM 92.2 %, Sensitivity 25, Soft Start Level 8, Keep Position,
   * overload 79.2 %/4.0 s, 45.1 %/8.0 s, 32.2 %/12.0 s.
   */
  function mockAGFBlock() {
    const P = new Uint8Array(0x2b);
    P[0x00] = 0x0c; P[0x07] = 0x14; // hidden factory-page values: never written by this app
    P[AGF.damping] = 120; P[AGF.sensitivity] = 25; P[AGF.maxPower] = 235;
    P[AGF.rangeL] = 130; P[AGF.rangeR] = 130; P[AGF.softStart] = 8;
    [202, 115, 82].forEach((b, i) => (P[AGF.olPower + i] = b));
    [52, 104, 156].forEach((b, i) => (P[AGF.olTime + i] = b));
    P[AGF.signalByte] = 0x46; P[AGF.flags] = 0x40;
    P[AGF.otp] = 0x50; P[AGF.ocp] = 50;
    P[0x1a] = 0x33; P[0x1b] = 0x07; P[0x1c] = 0x5a; P[0x1d] = 0x01; P[0x1e] = 0x9c; // opaque
    P[0x1f] = 12; P[0x20] = 6; P[0x21] = 24;
    'A81BHMW'.padEnd(8, '*').split('').forEach((c, i) => (P[0x22 + i] = c.charCodeAt(0)));
    P[0x2a] = 0xa7; // opaque
    return P;
  }

  class MockServo {
    constructor({ family = FAMILY.AAS, moduleState = 1, otp = false } = {}) {
      this.module = moduleState;
      this.type = family === FAMILY.UPL ? [4, 0x01, 0x01, 0x03]
        : family === FAMILY.ANS ? [2, 0x01, 0x01, 0x00]
        : family === FAMILY.AGF ? [0x33, otp ? 0x52 : 0x32, 0x01, 0x02]
        : [3, 0x02, 0x01, 0x05];
      this.writes = [];
      if (family === FAMILY.AGF) {
        this.P = mockAGFBlock();
        this.factory = Uint8Array.from(this.P);
        this.status = new Uint8Array(0x20);
        this.present = true;
        this.packets = [];
        return;
      }
      const P = new Uint8Array(PARAM_LEN);
      put16(P, 0, 0x3bd0); put16(P, 2, 0x0bf6);
      P[4] = P[5] = 255; P[6] = 128; P[0x0c] = 0x10;
      P[0x0f] = 235; P[0x11] = P[0x12] = P[0x13] = 255;
      put16(P, 0x0a, 200); put16(P, 0x27, 200); put16(P, 0x29, 200); put16(P, 0x2b, 200);
      P[0x25] = 0x10 | 0x80; P[0x26] = 0x00;
      P[0x35] = 204; P[0x36] = 20; P[0x37] = 153; P[0x38] = 40; P[0x39] = 102; P[0x3a] = 80;
      P[0x30] = 12; P[0x31] = 6; P[0x32] = 23;
      'AXON MAX'.split('').forEach((c, i) => (P[0x40 + i] = c === ' ' ? 0x2a : c.charCodeAt(0)));
      P[0x50] = 0x5a; // some opaque calibration byte we must never lose
      this.P = P;
      this.factory = Uint8Array.from(P);
      this.status = new Uint8Array(0x20);
      this.present = true;
      this.packets = [];
    }
    async exchange(out) {
      this.packets.push(Array.from(out.subarray(0, 5)));
      const r = new Uint8Array(64);
      r[0] = REPORT_ID; r[1] = 1; r[2] = 0;
      if (FLASH_CMDS.has(out[1])) return this._boot(out, r);
      // A servo whose firmware was erased by an unfinished flash only answers its boot loader.
      if (this.flashIncomplete && out[1] !== CMD.MODULE_STATUS && out[1] !== CMD.MODULE_INIT) { r[1] = 0; return r; }
      const cmd = out[1], addr = (out[2] << 8) | out[3], n = out[4];
      if (out[0] !== REPORT_ID || n > CHUNK) { r[1] = 0; return r; }
      if (!this.present && cmd !== CMD.MODULE_STATUS && cmd !== CMD.MODULE_INIT) { r[1] = 0; return r; }
      const src = {
        [CMD.MODULE_STATUS]: () => { const s = new Uint8Array(0x20); s[0] = this.module; return s; },
        [CMD.IDENTIFY]: () => Uint8Array.from(this.type),
        [CMD.READ_PARAMS]: () => this.P,
        [CMD.FACTORY_DEFAULT]: () => { this.P = Uint8Array.from(this.factory); return Uint8Array.of(0xaa); },
      }[cmd];
      if (cmd === CMD.WRITE_PARAMS) {
        if (addr + n > this.P.length) { r[1] = 0; return r; }
        this.writes.push({ addr, len: n });
        this.P.set(out.subarray(5, 5 + n), addr);
        if (this.onWrite) this.onWrite(this.P); // simulate firmware-side changes in tests
        return r;
      }
      if (cmd === CMD.MODULE_INIT) { this.module = 1; return r; }
      if (!src) { r[1] = 0; return r; }
      const d = src();
      const a = cmd === CMD.FACTORY_DEFAULT ? 0 : addr;
      r.set(d.subarray(a, a + n), 5);
      return r;
    }

    /*
     * Simulated boot loader for the firmware commands (tests and demo).
     * flash: 64 KB code memory; bootVersion / bootBytes: what 0x80 answers;
     * failAt: make step number n (1-based, counting 0x82 packets) fail.
     */
    _boot(out, r) {
      if (!this.flash) { this.flash = new Uint8Array(0x10000).fill(0xff); this.erasedPages = []; this.stepCount = 0; }
      if (!this.present) { r[1] = 0; return r; }
      const cmd = out[1];
      if (cmd === FLASH.BOOT) {
        this.inBoot = true; this.key = null; this.sessionFailed = false;
        const v = this.bootVersion || 'V1.2';
        const bb = this.bootBytes || [0x08, 0x01];
        r.set([...v].map((c) => c.charCodeAt(0)).concat(bb), 5);
        return r;
      }
      if (cmd === FLASH.END) {
        this.inBoot = false; this.key = null;
        this.ended = (out[3] === 0xff && out[4] === 0x55 && out[5] === 0xaa);
        if (this.ended && !this.sessionFailed) this.flashIncomplete = false;
        r[5] = 0x55;
        return r;
      }
      if (!this.inBoot || out[2] !== FLASH_LEN) { r[1] = 0; return r; }
      if (cmd === FLASH.KEY) {
        const mine = new Uint8Array(FLASH_LEN);
        for (let i = 0; i < FLASH_LEN; i++) mine[i] = (i * 37 + 11 + this.packets.length) & 0xff;
        this.key = out.slice(3, 3 + FLASH_LEN).map((b, i) => b ^ mine[i]);
        r.set(mine, 5);
        return r;
      }
      if (!this.key) { r[1] = 0; return r; }
      const d = out.slice(3, 3 + FLASH_LEN).map((b, i) => b ^ this.key[i]);
      this.stepCount++;
      if (this.failAt === this.stepCount) { this.sessionFailed = true; r[5] = 0; return r; }
      if (d[0] === 0x0a) {
        const page = (d[1] << 8) | d[2];
        if (page < 0x400 || page % 0x200) { r[5] = 0; return r; }
        this.flash.fill(0xff, page, page + 0x200);
        this.flashIncomplete = true;
        this.erasedPages.push(page);
        r[5] = 0x55;
        return r;
      }
      if (d[0] === 0x3a) {
        const n = d[1], addr = (d[2] << 8) | d[3];
        let sum = n + d[2] + d[3] + d[4];
        for (let i = 0; i < n; i++) { this.flash[addr + i] &= d[5 + i]; sum += d[5 + i]; }
        r[5] = (0x100 - (sum & 0xff)) & 0xff;
        return r;
      }
      r[1] = 0;
      return r;
    }
  }

  return {
    VENDOR_ID, PRODUCT_ID, REPORT_ID, PARAM_LEN, CMD, FAMILY, LIMITS,
    PPM_RANGES, NB_RANGE, SSR_RANGE, LOST_PPM, SIGNAL_MODES, AGF, AGF_OL_STEP,
    Programmer, MockServo, ProtocolError, FlashError, FLASH, FLASH_CMDS, FLASHABLE,
    decode, encode, decodeInfo, hardCheck, softCheck, WRITABLE, FACTORY_RESET, ALLOWED_CMDS, IDENTITY_BYTES,
    AGF_IDENTITY_BYTES, blockLen, writableFor, identityBytes, agfHasOTP,
  };
});
