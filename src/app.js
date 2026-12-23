/* Universal Servo Programmer — renderer */
(function () {
  'use strict';
  const A = window.Axon;
  const H = window.AxonHid;
  const F = window.AxonFirmware;

  /* -------- native bridge (with browser fallbacks for development/tests) */
  const LS = {
    get: (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
  };
  const DEFAULTS = { theme: 'system', glass: 60, showLog: true, autoRead: true, showDemo: true, logRetention: 'forever', autoUpdate: true, updateInterval: '6h', includePrerelease: true, skippedVersion: '', onboarded: false, doubleQuit: true };
  const native = window.native || {
    appInfo: async () => ({ version: '0.2.0-dev', repo: 'https://github.com/PetrBytes/universal-servo-programmer-mac' }),
    openRepo: async () => window.open('https://github.com/PetrBytes/universal-servo-programmer-mac'),
    openBackups: async () => {},
    getSettings: async () => ({ ...DEFAULTS, ...LS.get('settings', {}) }),
    setSettings: async (p) => { const s = { ...DEFAULTS, ...LS.get('settings', {}), ...p }; LS.set('settings', s); return s; },
    readLog: async () => LS.get('log', []),
    appendLog: async (lines) => LS.set('log', [...LS.get('log', []), ...lines].slice(-3000)),
    clearLog: async () => LS.set('log', []),
    clearCache: async () => ({ freed: 1234567 }),
    cacheSize: async () => 1234567,
    logSize: async () => JSON.stringify(LS.get('log', [])).length,
    backupsSize: async () => 0,
    clearBackups: async () => 0,
    countBackups: async () => 0,
    setState: () => {},
    saveProfile: async (n, d) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)])); a.download = n + '.servoprofile.json'; a.click(); return a.download; },
    openProfile: async () => null,
    openFirmware: async () => null,
    getFirmware: async () => { throw new Error('Downloading firmware only works in the Mac app.'); },
    openAxonDownloads: async () => window.open(AXON_FW_PAGE),
    saveBackup: async () => null,
    listBackups: async () => [],
    confirm: async ({ message }) => window.confirm(message),
    onMenu: () => {},
    onQuitHint: () => {},
    update: (() => {
      let s = { status: 'idle' }; const subs = [];
      const set = (p) => { s = { ...s, ...p }; subs.forEach((f) => f(s)); return s; };
      return {
        state: async () => s,
        check: async () => { set({ status: 'checking' }); await new Promise((r) => setTimeout(r, 300)); return set({ status: 'available', checkedAt: Date.now(), info: { version: '0.2.1', name: '0.2.1', prerelease: true, notes: '- Example release notes\n- Shown in the browser build', asset: { size: 81e6 } } }); },
        download: async () => { for (let i = 1; i <= 10; i++) { set({ status: 'downloading', progress: i / 10 }); await new Promise((r) => setTimeout(r, 60)); } return set({ status: 'ready' }); },
        install: async () => set({ status: 'manual', manualPath: '~/Downloads/Universal-Servo-Programmer-0.2.1-arm64.dmg' }),
        skip: async () => set({ status: 'uptodate', info: null }),
        onState: (f) => subs.push(f),
      };
    })(),
  };

  const AXON_FW_PAGE = 'https://docs.axon-robotics.com/archive/programmer#software-download';
  const $ = (id) => document.getElementById(id);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const POLL_MS = 400; // Windows polls every 300 ms
  const POLL_BG_MS = 2000; // window in the background
  const pollDelay = () => (document.hidden ? 4000 : document.hasFocus() ? POLL_MS : POLL_BG_MS);

  /* --------------------------------------------------------------- state */
  const st = {
    mode: 'none', // none | usb | demo
    transport: null, prog: null, device: null, mock: null,
    servo: null, base: null, form: null,
    busy: false, present: false, misses: 0, pollTimer: null,
    settings: { ...DEFAULTS },
    logCount: 0,
    update: { status: 'idle' },
    version: '',
  };

  /* -------------------------------------------------------------- themes */
  const THEMES = [
    { id: 'system', name: 'System' },
    { id: 'light', name: 'Light' },
    { id: 'dark', name: 'Dark' },
    { id: 'midnight', name: 'Midnight' },
    { id: 'aurora', name: 'Aurora' },
    { id: 'sunset', name: 'Sunset' },
    { id: 'glass', name: 'Liquid Glass' },
  ];
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  function applyTheme() {
    const t = st.settings.theme;
    const dark = t === 'dark' || ['midnight', 'aurora', 'sunset'].includes(t) || ((t === 'system' || t === 'glass') && mq.matches);
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.style.colorScheme = dark ? 'dark' : 'light';
    if (['midnight', 'aurora', 'sunset', 'glass'].includes(t)) root.dataset.skin = t; else delete root.dataset.skin;
    root.style.setProperty('--glass', String((st.settings.glass ?? 60) / 100));
    $('glassGroup').hidden = t !== 'glass';
    drawStars();
  }
  mq.addEventListener('change', applyTheme);

  /* Stars are painted once onto a canvas (no animation), and only for Midnight. */
  let starsDrawnFor = '';
  function drawStars() {
    const c = $('starCanvas');
    if (st.settings.theme !== 'midnight') { if (starsDrawnFor) { c.width = c.height = 0; starsDrawnFor = ''; } return; }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth, h = window.innerHeight;
    const key = `${w}x${h}@${dpr}`;
    if (starsDrawnFor === key) return;
    starsDrawnFor = key;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    const g = c.getContext('2d', { alpha: false });
    g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height);
    let seed = 1337; // deterministic so resizing doesn't reshuffle the sky
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const count = Math.round((w * h) / 2600);
    for (let i = 0; i < count; i++) {
      const r = rnd() < 0.08 ? 1.3 + rnd() * 0.9 : 0.4 + rnd() * 0.7;
      g.globalAlpha = 0.35 + rnd() * 0.65;
      g.fillStyle = rnd() < 0.15 ? '#ffe9d6' : '#ffffff';
      g.beginPath(); g.arc(rnd() * c.width, rnd() * c.height, r * dpr, 0, Math.PI * 2); g.fill();
    }
    g.globalAlpha = 1;
  }
  let resizeTimer = null;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(drawStars, 250); });

  function renderThemePicker(container, compact) {
    container.innerHTML = '';
    THEMES.forEach((t) => {
      const b = el('button', 'theme-opt');
      b.type = 'button';
      b.dataset.theme = t.id;
      b.append(el('span', `theme-sw sw-${t.id}`), el('span', '', t.name));
      b.addEventListener('click', async () => {
        st.settings = await native.setSettings({ theme: t.id });
        applyTheme(); syncPrefs();
      });
      container.appendChild(b);
    });
    if (compact) container.classList.add('compact');
  }

  /* -------------------------------------------------------------- schema */
  const pctOf = (v) => `${(Math.round((v * 1000) / 255) / 10).toFixed(1)} %`;
  // ProPTL is stored in tenths of a second (raw 30 shows as 3.0 s in the Windows software).
  const secOf = (v) => `${(v / 10).toFixed(1)} s`;
  const SENS = ['Ultra High', 'High', 'Medium', 'Low'];
  const PPM_LABELS = ['500~2500 µs', '900~2100 µs', '1100~1900 µs'];
  const LOST = ['Release', 'Keep Position', 'Go Neutral Position'];

  const AAS = [
    { title: 'Motion', rows: [
      { key: 'range', label: 'Range', win: 'Servo Angle', help: 'How far the servo turns across the full PPM range. 255 = maximum travel.', type: 'slider', min: 1, max: 255 },
      { key: 'neutral', label: 'Middle Position', win: 'Servo Neutral', help: 'Trims the centre point. 0 = factory centre.', type: 'slider', min: -127, max: 127 },
      { key: 'deadband', label: 'Sensitivity', win: 'Deadband', help: 'How small a signal change the servo reacts to. Ultra High reacts to the tiniest change; Low ignores small jitter.', type: 'seg', options: SENS },
      { key: 'inversion', label: 'Inversion', help: 'Reverses the direction of rotation.', type: 'switch' },
    ] },
    { title: 'Power', rows: [
      { key: 'maxPower', label: 'Max Power', win: 'PWM Power', help: 'Maximum motor drive. Lower it to reduce current draw, heat and brownouts.', type: 'slider', min: 100, max: 255, fmt: pctOf },
      { key: 'damping', label: 'Damping Factor', help: 'How strongly the servo slows down as it reaches the target. Higher = softer stop.', type: 'slider', min: 50, max: 600 },
      { key: 'softStart', label: 'Soft Start', help: 'Moves slowly to position at power-up instead of snapping.', type: 'switch' },
      { key: 'lostPPM', label: 'Lose PPM Protection', help: 'What the servo does if the signal stops (e.g. robot disabled or cable unplugged).', type: 'select', options: LOST },
    ] },
    // Axon's Windows software doesn't show these for current Axon servos, so they start collapsed.
    { title: 'Advanced signal settings', collapsed: true, note: 'Axon’s Windows software doesn’t show these settings. Leave them alone unless you know you need them.', rows: [
      { key: 'ppmRange', label: 'PPM Range', help: 'The pulse width the servo treats as full travel. Match it to what your controller sends. In FTC, REV hubs output about 600~2400 µs by default and can be changed in code with ServoImplEx.setPwmRange().', type: 'seg', options: PPM_LABELS, disabledWhen: (s) => s.narrowBand || s.sanwaSSR },
      { key: 'narrowBand', label: 'Narrow Band', win: '450~1050 µs', help: 'For narrow-band receivers. Not used in FTC. Halves Range when switched on, like the Windows software.', type: 'switch', disabledWhen: (s) => s.sanwaSSR },
      { key: 'sanwaSSR', label: 'SANWA SSR', win: '130~470 µs', help: 'Sanwa Super Response mode. Not used in FTC. Rescales Range when switched on, like the Windows software.', type: 'switch', disabledWhen: (s) => s.narrowBand },
    ] },
    { title: 'Over Load Protection', wide: true, custom: 'overload' },
  ];
  const UPL = [
    { title: 'Parameters', rows: [
      { key: 'inversion', label: 'Inversion', help: 'Reverses the direction of rotation.', type: 'switch' },
      { key: 'maxPower', label: 'Max Power', help: 'Maximum motor drive.', type: 'slider', min: 100, max: 255, fmt: pctOf },
      { key: 'proPTL', label: 'ProPTL', help: 'Protection time, shown in seconds like the Windows software.', type: 'slider', min: 0, max: 255, fmt: secOf },
    ] },
  ];
  // AGF servos (identify type 0x33, e.g. AGFRC A81BHMW). Names and ranges follow AGFRC's Windows software.
  const SOFT_LEVELS = Array.from({ length: 11 }, (_, i) => `Level ${i + 1}`);
  const AGF_SCHEMA = [
    { title: 'Motion', rows: [
      { key: 'rangeR', label: 'Travel Range R', help: 'How far the servo turns to one side of centre. Higher = more travel.', type: 'slider', min: 10, max: 255 },
      { key: 'rangeL', label: 'Travel Range L', help: 'How far the servo turns to the other side. Set both the same for symmetric travel.', type: 'slider', min: 10, max: 255 },
      { key: 'neutral', label: 'Servo Neutral', help: 'Trims the centre point. 0 = factory centre.', type: 'slider', min: -25, max: 25 },
      { key: 'sensitivity', label: 'Sensitivity', help: 'Deadband: how small a signal change the servo reacts to. Lower = reacts to smaller changes.', type: 'slider', min: 5, max: 100 },
      { key: 'inversion', label: 'Inversion', help: 'Reverses the direction of rotation.', type: 'switch' },
    ] },
    { title: 'Power', rows: [
      { key: 'maxPower', label: 'PWM Power', help: 'Maximum motor drive. Lower it to reduce current draw, heat and brownouts.', type: 'slider', min: 25, max: 255, fmt: pctOf },
      { key: 'damping', label: 'Damping Factor', help: 'How strongly the servo slows down as it reaches the target. Higher = softer stop.', type: 'slider', min: 1, max: 255 },
      { key: 'softStart', label: 'Soft Start', help: 'How the servo eases into position at power-up, using the same levels as the AGFRC software.', type: 'select', options: SOFT_LEVELS, offset: 1 },
      { key: 'lostPPM', label: 'Lose PPM Protection', help: 'What the servo does if the signal stops (e.g. robot disabled or cable unplugged).', type: 'select', options: LOST },
    ] },
    { title: 'Protection', when: (s) => s.caps && s.caps.otp, rows: [
      { key: 'otp', label: 'OTP', win: 'Over-temperature', help: 'Temperature at which the servo protects itself.', type: 'slider', min: 50, max: 100, fmt: (v) => `${v} °C` },
      { key: 'ocp', label: 'OCP', win: 'Over-current', help: 'Current limit.', type: 'slider', min: 1, max: 20, step: 0.1, fmt: (v) => `${v.toFixed(1)} A` },
    ] },
    { title: 'Advanced signal settings', collapsed: true, note: 'For RC car radios. Leave on Standard for FTC (REV hubs send standard 500~2500 µs servo pulses).', rows: [
      { key: 'signal', label: 'Signal mode', help: 'FUTABA SR / SANWA SR / FUTABA UR are high-speed modes for those radio brands only. A servo in one of these modes will not respond normally to an FTC hub.', type: 'seg', options: A.SIGNAL_MODES },
    ] },
    { title: 'Over Load Protection', wide: true, custom: 'overload' },
  ];
  const LABELS = {
    range: 'Range', neutral: 'Middle Position', deadband: 'Sensitivity', inversion: 'Inversion',
    maxPower: 'Max Power', damping: 'Damping Factor', softStart: 'Soft Start', ppmRange: 'PPM Range',
    lostPPM: 'Lose PPM Protection', narrowBand: 'Narrow Band', sanwaSSR: 'SANWA SSR', overload: 'Over Load Protection', proPTL: 'ProPTL',
    rangeR: 'Travel Range R', rangeL: 'Travel Range L', sensitivity: 'Sensitivity', signal: 'Signal mode', otp: 'OTP', ocp: 'OCP',
  };
  // Labels that read differently on AGF servos (same key, different name in AGFRC's software).
  const AGF_LABELS = { neutral: 'Servo Neutral', maxPower: 'PWM Power' };
  const isAGF = () => !!(st.servo && st.servo.family === A.FAMILY.AGF);
  const labelOf = (k) => (isAGF() && AGF_LABELS[k]) || LABELS[k];
  // Overload scaling per family: Axon stores 0.102 s per step (max 26 s), AGF 0.077 s (max 18 s).
  const olStep = () => (isAGF() ? A.AGF_OL_STEP : 0.102);
  const olMax = () => (isAGF() ? 18 : 26);

  /* ------------------------------------------------------------- helpers */
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  const ago = (t) => { if (!t) return 'never'; const s = Math.round((Date.now() - t) / 1000); if (s < 60) return 'just now'; if (s < 3600) return `${Math.round(s / 60)} min ago`; if (s < 86400) return `${Math.round(s / 3600)} h ago`; return new Date(t).toLocaleDateString(); };

  /* ------------------------------------------------------------- logging */
  const pad = (n) => String(n).padStart(2, '0');
  function stamp(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function renderLogLine(raw, old) {
    const [ts, kind, ...rest] = String(raw).split('|');
    const line = el('div', `log-line ${kind || ''}${old ? ' old' : ''}`);
    const t = el('time', '', (ts || '').slice(11, 19) || ts);
    t.title = ts;
    line.append(t, el('span', 'msg', rest.join('|') || raw));
    return line;
  }
  let sessionBox = null;
  const LOG_DOM_HISTORY = 300; // older lines rendered on screen (the rest stay in the log file)
  const LOG_DOM_SESSION = 800; // lines kept on screen for the current session
  function log(msg, kind = 'info') {
    const raw = `${stamp()}|${kind}|${msg}`;
    const b = $('logBody');
    const stick = b.scrollHeight - b.scrollTop - b.clientHeight < 30;
    sessionBox.appendChild(renderLogLine(raw));
    while (sessionBox.childElementCount > LOG_DOM_SESSION) sessionBox.children[1].remove();
    if (stick) b.scrollTop = b.scrollHeight;
    st.logCount++;
    $('logCount').textContent = st.logCount;
    native.appendLog([raw]).catch(() => {});
  }
  /** History stays above; each launch opens on a clean "New session" view. */
  async function loadLog() {
    const lines = await native.readLog().catch(() => []);
    const b = $('logBody');
    b.innerHTML = '';
    const frag = document.createDocumentFragment();
    if (lines.length) {
      const shown = lines.slice(-LOG_DOM_HISTORY);
      frag.appendChild(el('div', 'log-hint', lines.length > shown.length ? `↑ showing the last ${shown.length} of ${lines.length} older entries` : '↑ older sessions'));
      shown.forEach((l) => frag.appendChild(renderLogLine(l, true)));
    }
    sessionBox = el('div', 'log-session');
    const sep = el('div', 'log-sep');
    const now = new Date();
    sep.append(el('b', '', `// new session · ${now.toLocaleDateString()} ${pad(now.getHours())}:${pad(now.getMinutes())}`));
    if (lines.length) sep.append(el('span', '', `// scroll up to see history (${lines.length})`));
    sessionBox.appendChild(sep);
    frag.appendChild(sessionBox);
    b.appendChild(frag);
    st.logCount = lines.length;
    $('logCount').textContent = st.logCount;
    requestAnimationFrame(() => { b.scrollTop = sessionBox.offsetTop - b.offsetTop; });
  }

  function toast(msg, kind = '', { quiet = false } = {}) {
    const t = el('div', `toast ${kind}`, msg);
    $('toasts').appendChild(t);
    setTimeout(() => t.remove(), kind === 'bad' ? 7000 : 3800);
    if (!quiet) log(msg, kind || 'info');
  }
  function setStatus(kind, title, sub) {
    $('status').className = `status card-ish ${kind}`;
    $('statusTitle').textContent = title;
    $('statusSub').textContent = sub || '';
  }

  /* ---------------------------------------------------------- formatting */
  function fmtVal(key, v) {
    if (key === 'ppmRange') return PPM_LABELS[v] ?? v;
    if (key === 'lostPPM') return LOST[v] ?? v;
    if (key === 'deadband') return SENS[v] ?? v;
    if (key === 'maxPower') return `${v} (${pctOf(v)})`;
    if (key === 'proPTL') return secOf(v);
    if (key === 'softStart' && typeof v === 'number') return v >= 1 ? `Level ${v}` : 'Not set';
    if (key === 'signal') return A.SIGNAL_MODES[v] ?? v;
    if (key === 'otp') return `${v} °C`;
    if (key === 'ocp') return `${Number(v).toFixed(1)} A`;
    if (typeof v === 'boolean') return v ? 'On' : 'Off';
    return String(v);
  }
  function diff(a, b) {
    if (!a || !b) return [];
    const out = [];
    for (const k of Object.keys(LABELS)) {
      if (!(k in a)) continue;
      if (a[k] !== b[k]) out.push({ key: k, label: labelOf(k), from: fmtVal(k, a[k]), to: fmtVal(k, b[k]) });
    }
    if (a.olLevels && b.olLevels && b.overload) {
      a.olLevels.forEach((lv, i) => {
        const n = b.olLevels[i];
        if (lv.power !== n.power) out.push({ key: `ol${i}p`, label: `Level ${i + 1} PWM`, from: `${lv.power} %`, to: `${n.power} %` });
        if (lv.time !== n.time) out.push({ key: `ol${i}t`, label: `Level ${i + 1} Time`, from: `${lv.time} s`, to: `${n.time} s` });
      });
    }
    return out;
  }
  const dirty = () => diff(st.base, st.form).length > 0;

  /* ----------------------------------------------------------- the form */
  function guardNumber(n) {
    // Scrolling the page must never change a value by accident.
    n.addEventListener('wheel', () => n.blur(), { passive: true });
    n.addEventListener('keydown', (e) => { if (e.key === 'Enter') n.blur(); });
  }

  function buildRow(def) {
    const row = el('div', 'row');
    row.dataset.key = def.key;
    const head = el('div', 'row-head');
    const lab = el('div');
    const l = el('div', 'row-label', def.label);
    if (def.win) l.appendChild(el('span', 'win', def.win));
    lab.append(l, el('div', 'row-help', def.help));
    head.appendChild(lab);
    row.appendChild(head);

    if (def.type === 'switch') {
      const sw = el('label', 'switch');
      const inp = Object.assign(document.createElement('input'), { type: 'checkbox' });
      inp.addEventListener('change', () => { onToggle(def.key, inp.checked); refresh(); });
      sw.append(inp, el('span'));
      head.appendChild(sw);
      row._set = (s) => { inp.checked = !!s[def.key]; inp.disabled = !!(def.disabledWhen && def.disabledWhen(s)); };
    } else if (def.type === 'slider') {
      const body = el('div', 'row-body');
      const step = def.step || 1;
      // Snap to the step without float noise (0.1 steps stay at one decimal).
      const snap = (x) => (step === 1 ? Math.round(x) : Math.round(Math.round(x / step) * step * 10) / 10);
      const r = Object.assign(document.createElement('input'), { type: 'range', min: def.min, max: def.max, step });
      const n = Object.assign(document.createElement('input'), { type: 'number', className: 'num', min: def.min, max: def.max, step });
      const ro = el('span', 'readout');
      const paint = (v) => {
        r.style.setProperty('--pct', `${((v - def.min) / (def.max - def.min)) * 100}%`);
        ro.textContent = def.fmt ? def.fmt(v) : '';
        ro.hidden = !def.fmt;
      };
      r.addEventListener('input', () => { const v = snap(+r.value); n.value = v; st.form[def.key] = v; paint(v); markChanged(); });
      n.addEventListener('change', () => {
        let v = snap(Number(n.value));
        if (!Number.isFinite(v)) v = st.form[def.key];
        v = Math.min(def.max, Math.max(def.min, v));
        n.value = v; r.value = v; st.form[def.key] = v; paint(v); markChanged();
      });
      guardNumber(n);
      body.append(r, n, ro);
      row.appendChild(body);
      row._set = (s) => { const v = s[def.key]; r.value = v; n.value = v; paint(v); };
    } else if (def.type === 'seg') {
      const body = el('div', 'row-body');
      const seg = el('div', 'seg');
      const btns = def.options.map((label, i) => {
        const b = el('button', '', label); b.type = 'button';
        b.addEventListener('click', () => { st.form[def.key] = i; refresh(); });
        seg.appendChild(b); return b;
      });
      body.appendChild(seg); row.appendChild(body);
      row._set = (s) => btns.forEach((b, i) => b.classList.toggle('on', s[def.key] === i));
    } else if (def.type === 'select') {
      const sel = document.createElement('select');
      const off = def.offset || 0; // e.g. Soft Start levels are stored 1-based
      def.options.forEach((o, i) => sel.appendChild(Object.assign(document.createElement('option'), { value: i + off, textContent: o })));
      sel.addEventListener('change', () => { st.form[def.key] = +sel.value; refresh(); });
      head.appendChild(sel);
      row._set = (s) => { sel.value = s[def.key]; };
    }
    row._def = def;
    return row;
  }

  /* Windows behaviour (ckNBClick / ckSSRClick). */
  function onToggle(key, on) {
    const s = st.form;
    if (key === 'narrowBand') {
      if (s.sanwaSSR) return;
      s.narrowBand = on;
      s.range = Math.min(255, Math.max(1, on ? Math.trunc(s.range / 2) : s.range * 2));
      return;
    }
    if (key === 'sanwaSSR') {
      if (s.narrowBand) return;
      s.sanwaSSR = on;
      s.range = Math.min(255, Math.max(1, Math.trunc(on ? s.range * 0.4048582995951417 : s.range * 2.47)));
      return;
    }
    s[key] = on;
  }

  const olP = (b) => Math.round(((b * 100) / 255) * 10) / 10;
  const olT = (b) => Math.round(b * olStep() * 10) / 10; // matches protocol olTimeOf / agfOlTimeOf
  function buildOverload() {
    const wrap = el('div');
    const help = 'When the servo stays stalled, power is cut back in three stages to protect the motor. Each level applies after its time.';
    // AGF servos always have it on (the AGFRC software has no switch for it), so only show the explanation.
    if (isAGF()) wrap.appendChild(el('p', 'row-help', `${help} Always on for this servo type.`));
    else wrap.appendChild(buildRow({ key: 'overload', label: 'Over Load Protection', help, type: 'switch' }));
    const row = el('div', 'row');
    row.dataset.key = 'olLevels';
    const t = el('table', 'levels');
    const thead = el('thead'); const hr = el('tr');
    ['', 'PWM (%)', 'Time (s)'].forEach((h) => hr.appendChild(el('th', '', h)));
    thead.appendChild(hr); t.appendChild(thead);
    const tb = document.createElement('tbody');
    const inputs = [];
    for (let i = 0; i < 3; i++) {
      const tr = document.createElement('tr');
      const pMin = isAGF() ? 1 : 0, tMax = olMax();
      const p = Object.assign(document.createElement('input'), { type: 'number', className: 'num', min: pMin, max: 100, step: 0.1 });
      const s = Object.assign(document.createElement('input'), { type: 'number', className: 'num', min: 0, max: tMax, step: 0.1 });
      const commit = () => {
        const lv = st.form.olLevels[i];
        let pv = Number(p.value); if (!Number.isFinite(pv)) pv = lv.power;
        let sv = Number(s.value); if (!Number.isFinite(sv)) sv = lv.time;
        pv = Math.min(100, Math.max(pMin, pv)); sv = Math.min(tMax, Math.max(0, sv));
        const pb = Math.round((pv * 255) / 100), sb = Math.round(sv / olStep());
        lv.power = olP(pb === lv.rawPower ? lv.rawPower : pb);
        lv.time = olT(sb === lv.rawTime ? lv.rawTime : sb);
        p.value = lv.power; s.value = lv.time; markChanged();
      };
      [p, s].forEach((x) => { x.addEventListener('change', commit); guardNumber(x); });
      const td = (c) => { const d = document.createElement('td'); if (typeof c === 'string') d.textContent = c; else d.appendChild(c); return d; };
      tr.append(td(`Level ${i + 1}`), td(p), td(s));
      tb.appendChild(tr);
      inputs.push([p, s]);
    }
    t.appendChild(tb);
    row.appendChild(t);
    row._set = (sv) => { inputs.forEach(([p, s], i) => { p.value = sv.olLevels[i].power; s.value = sv.olLevels[i].time; }); row.classList.toggle('disabled', !sv.overload); };
    wrap.appendChild(row);
    return wrap;
  }

  function buildForm(family) {
    const form = $('form');
    form.innerHTML = '';
    const schema = family === A.FAMILY.UPL ? UPL : family === A.FAMILY.AGF ? AGF_SCHEMA : AAS;
    for (const sec of schema) {
      if (sec.when && !sec.when(st.servo || {})) continue;
      const card = el('section', `card${sec.wide ? ' wide' : ''}`);
      let box = card;
      if (sec.collapsed) {
        box = Object.assign(document.createElement('details'), { className: 'adv' });
        box.appendChild(el('summary', '', sec.title));
        if (sec.note) box.appendChild(el('div', 'adv-note', sec.note));
        card.appendChild(box);
      } else {
        card.appendChild(el('h2', '', sec.title));
      }
      if (sec.custom === 'overload') box.appendChild(buildOverload());
      else sec.rows.forEach((r) => box.appendChild(buildRow(r)));
      form.appendChild(card);
    }
    rowCache = Array.from(form.querySelectorAll('.row'));
  }

  function refresh() {
    if (!st.form) return;
    rowCache.forEach((row) => {
      if (row._set) row._set(st.form);
      const def = row._def;
      if (def && def.type !== 'switch' && def.disabledWhen) row.classList.toggle('disabled', !!def.disabledWhen(st.form));
    });
    markChanged();
  }

  let rowCache = [];
  function markChanged() {
    const changes = diff(st.base, st.form);
    const keys = new Set(changes.map((c) => (c.key.startsWith('ol') ? 'olLevels' : c.key)));
    rowCache.forEach((row) => row.classList.toggle('changed', keys.has(row.dataset.key)));
    document.querySelectorAll('#form details.adv').forEach((d) => { if (d.querySelector('.row.changed')) d.open = true; });
    const n = changes.length;
    $('writeBadge').hidden = n === 0;
    $('writeBadge').textContent = n;
    $('btnWrite').title = n ? `Write ${n} change${n > 1 ? 's' : ''} (⌘↩)` : 'Write (⌘↩)';
    $('btnWrite').classList.toggle('dirty', n > 0);
    updateButtons();
  }

  function updateButtons() {
    const connected = st.mode !== 'none';
    const loaded = !!st.servo && st.servo.family !== A.FAMILY.ANS;
    const d = dirty();
    $('btnRead').disabled = !connected || st.busy;
    $('btnWrite').disabled = !loaded || !d || st.busy || !st.present;
    $('btnRevert').disabled = !d || st.busy;
    const canReset = loaded && A.FACTORY_RESET.has(st.servo.family);
    $('btnFactory').disabled = !canReset || st.busy || !st.present;
    $('btnFactory').title = loaded && !canReset ? `Not available for ${st.servo.family} servos (greyed out in the Windows software too)` : '';
    const canFlash = (loaded && canSwitch(st.servo) && st.present) || (!!st.repair && connected);
    $('btnMode').disabled = !canFlash || st.busy;
    $('btnMode').title = st.repair ? `Repair ${st.repair.model}: flash its firmware again`
      : loaded && !canSwitch(st.servo) ? `No mode firmware for this ${st.servo.family} servo (${st.servo.name || 'unnamed'})` : 'Switch between Servo Mode and CR (continuous rotation) Mode';
    $('btnProfileSave').disabled = !loaded;
    $('btnProfileOpen').disabled = st.busy;
    $('btnRestore').disabled = st.busy;
    $('btnHome').hidden = !connected;
    $('btnHome').title = st.mode === 'demo' ? 'Exit demo mode' : 'Disconnect and go back to the start screen';
    $('editor').classList.toggle('locked', st.busy);
    $('unplugBanner').hidden = !(st.servo && !st.present && connected);
    $('servoChip').textContent = st.present ? 'Connected' : 'Unplugged';
    $('servoChip').classList.toggle('off', !st.present);
    if (lastState.busy !== st.busy || lastState.dirty !== d) { lastState = { busy: st.busy, dirty: d }; native.setState(lastState); }
    syncDemoButtons();
  }
  let lastState = {};

  function showServo(s) {
    st.servo = s;
    $('servoCard').hidden = false;
    $('servoName').textContent = s.name || 'Servo';
    $('servoFamily').textContent = s.family;
    $('servoVersion').textContent = s.version;
    $('servoMade').textContent = s.manufactured || '—';
    if (s.family === A.FAMILY.ANS) {
      st.base = st.form = null;
      $('editor').hidden = true; $('empty').hidden = false;
      $('emptyTitle').textContent = 'This servo has no adjustable settings';
      $('emptyText').textContent = 'The Windows software (Axon or AGFRC) does not expose parameters for this servo type either.';
      setEmptyButtons(false);
      updateButtons();
      return;
    }
    st.base = clone(s.settings);
    st.form = clone(s.settings);
    $('empty').hidden = true; $('editor').hidden = false;
    $('editorTitle').textContent = s.name || 'Servo Settings';
    $('editorSub').textContent = s.family === A.FAMILY.UPL ? 'UPL servo. Changes are only sent when you press Write.'
      : s.family === A.FAMILY.AGF ? `AGFRC-type servo (settings as in AGFRC’s software)${s.caps && s.caps.otp ? '' : '. This firmware has no OTP/OCP settings'}. Changes are only sent when you press Write.`
      : 'Changes are only sent to the servo when you press Write.';
    $('demoPill').hidden = st.mode !== 'demo';
    const warn = A.softCheck(s.family, s.block);
    $('softBanner').hidden = !warn.length;
    $('softText').textContent = warn.length ? `This servo’s data looks different from what this app expects (${warn.join('; ')}). Check the values against the Windows software before writing.` : '';
    buildForm(s.family);
    refresh();
  }

  function setEmptyButtons(show) {
    $('btnConnect').hidden = !show;
    $('btnDemo').hidden = !show || !st.settings.showDemo;
    $('emptyNeed').hidden = !show;
  }

  function showEmpty(title, html) {
    st.servo = st.base = st.form = null;
    $('servoCard').hidden = true;
    $('editor').hidden = true; $('empty').hidden = false;
    $('emptyTitle').textContent = title;
    $('emptyText').innerHTML = html;
    setEmptyButtons(st.mode === 'none');
    updateButtons();
  }
  const HOME_TEXT = 'Plug the <b>servo programmer</b> (the Axon or AGFRC USB box) into your Mac (a USB-C adapter is fine) and connect an Axon or AGFRC-type servo to it. Its settings load automatically.';

  /* -------------------------------------------------------------- busy */
  async function busy(label, fn, { silent = false } = {}) {
    if (st.busy) throw new Error('Busy');
    st.busy = true; updateButtons();
    const prev = [$('status').className, $('statusTitle').textContent, $('statusSub').textContent];
    setStatus('busy', label, 'Don’t unplug the servo');
    try { return await fn(); }
    catch (e) { if (silent) log(e.message || String(e), 'warn'); else toast(e.message || String(e), 'bad'); throw e; }
    finally {
      st.busy = false;
      if ($('status').classList.contains('busy')) { $('status').className = prev[0]; $('statusTitle').textContent = prev[1]; $('statusSub').textContent = prev[2]; }
      updateButtons();
    }
  }

  function connectedStatus() {
    const servoTxt = st.present ? 'Servo connected' : 'No servo connected';
    if (st.mode === 'demo') setStatus('warn', 'Demo mode', `Simulated · ${servoTxt.toLowerCase()}`);
    else if (st.mode === 'usb') setStatus(st.present ? 'ok' : 'warn', 'Programmer connected', servoTxt);
    else setStatus('', 'No programmer connected', 'Plug in the servo programmer');
  }

  /* ---------------------------------------------------- servo polling */
  let polling = false;
  // One self-scheduling timer (not setInterval), so slow replies never pile up and
  // there is never more than one pending poll.
  function schedulePoll(ms) { clearTimeout(st.pollTimer); st.pollTimer = setTimeout(pollTick, ms); }
  async function pollTick() {
    if (!st.polling) return;
    await pollOnce();
    if (st.polling) schedulePoll(pollDelay());
  }
  function startPolling() {
    stopPolling();
    st.present = false; st.misses = 0;
    st.polling = true;
    pollTick();
  }
  function stopPolling() { st.polling = false; clearTimeout(st.pollTimer); st.pollTimer = null; }
  const pollSoon = () => { if (st.polling) schedulePoll(50); };
  window.addEventListener('focus', pollSoon);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pollSoon(); });
  async function pollOnce() {
    if (!st.prog || st.busy || polling) return;
    polling = true;
    const prog = st.prog;
    let fam = null;
    try { fam = await prog.probe(); } catch { fam = null; }
    polling = false;
    if (st.prog !== prog) return;
    if (fam) { st.misses = 0; if (!st.present) servoPlugged(fam); }
    else if (st.present && ++st.misses >= 2) servoUnplugged();
  }
  function servoPlugged(fam) {
    st.present = true;
    log(`Servo plugged in (${fam})`, 'usb');
    connectedStatus();
    updateButtons();
    if (dirty()) { toast('Servo plugged in. You have unsaved changes, so it wasn’t read automatically.', 'warn', { quiet: true }); return; }
    if (st.settings.autoRead) readServo({ auto: true });
    else if (!st.servo) showEmpty('Servo connected', 'Press <b>Read</b> to load its settings.');
  }
  function servoUnplugged() {
    st.present = false;
    log('Servo unplugged', 'usb');
    connectedStatus();
    if (st.servo && !dirty()) showEmpty('Plug in a servo', 'Connect a servo to the programmer. Its settings load automatically.');
    updateButtons();
  }

  /* -------------------------------------------------------- connection */
  async function attach(device) {
    if (st.device === device && st.mode === 'usb') return;
    if (st.mode === 'demo') {
      const ok = !dirty() || await native.confirm({ message: 'Programmer plugged in. Leave demo mode?', detail: 'Your unsaved demo changes will be discarded.', ok: 'Leave Demo' });
      if (!ok) return;
    }
    await detach();
    try {
      const t = new H.WebHidTransport(device);
      await t.open();
      st.transport = t; st.device = device; st.mode = 'usb';
      st.prog = new A.Programmer(t);
      log('Programmer plugged in', 'usb');
      connectedStatus();
      showEmpty('Plug in a servo', 'Programmer connected. Connect a servo and its settings load automatically.');
      try {
        const ok = await st.prog.initModule();
        if (!ok) { setStatus('bad', 'Programmer not ready', 'Unplug it and plug it back in'); log('Programmer did not initialise', 'bad'); return; }
      } catch (e) { log(`Programmer init: ${e.message}`, 'warn'); }
      startPolling();
    } catch (e) {
      setStatus('bad', 'Could not open programmer', e.message);
      toast(`Could not open the programmer: ${e.message}`, 'bad');
    }
  }

  async function detach() {
    stopPolling();
    const t = st.transport;
    st.transport = st.prog = st.device = st.mock = null;
    st.mode = 'none';
    st.present = false;
    if (t) await t.close();
  }

  // Demo Axon servo reads as an original Axon MINI (SA33), so Switch Mode shows real choices.
  function demoServo(family) {
    const m = new A.MockServo({ family });
    if (family === A.FAMILY.AAS) 'SA33****'.split('').forEach((c, i) => (m.P[0x40 + i] = m.factory[0x40 + i] = c.charCodeAt(0)));
    return m;
  }

  async function startDemo() {
    if (st.mode === 'usb') { toast('Disconnect the programmer to use demo mode.', 'warn', { quiet: true }); return; }
    if (st.mode === 'demo') return;
    await detach();
    st.mode = 'demo';
    st.demoFamily = A.FAMILY.AAS;
    st.mock = demoServo(A.FAMILY.AAS);
    st.prog = new A.Programmer(st.mock, { delay: 12 });
    log('Demo mode started (simulated programmer)', 'usb');
    $('demoPlug').textContent = 'Unplug servo';
    connectedStatus();
    setEmptyButtons(false);
    startPolling();
  }

  async function goHome() {
    if (st.mode === 'none' || st.busy) return;
    const leaving = st.mode === 'demo' ? 'Exit demo mode?' : 'Disconnect the programmer?';
    if (dirty()) {
      const ok = await native.confirm({ message: leaving, detail: 'You have changes that haven’t been written. They will be discarded.', ok: st.mode === 'demo' ? 'Exit Demo' : 'Disconnect', destructive: true });
      if (!ok) return;
    }
    log(st.mode === 'demo' ? 'Demo mode ended' : 'Disconnected from programmer', 'usb');
    await detach();
    showEmpty('Connect your servo', HOME_TEXT);
    connectedStatus();
  }

  /* ------------------------------------------------------------ actions */
  async function readServo({ auto = false } = {}) {
    if (!st.prog || st.busy) return;
    if (!auto && dirty()) {
      const ok = await native.confirm({ message: 'Discard unsaved changes?', detail: 'Reading from the servo replaces the changes you haven’t written yet.', ok: 'Read Anyway', destructive: true });
      if (!ok) return;
    }
    try {
      const s = await busy('Reading…', () => st.prog.readServo(), { silent: auto });
      st.present = true; st.misses = 0;
      showServo(s);
      connectedStatus();
      if (st.mode === 'usb') native.saveBackup({ name: s.name, family: s.family, version: s.version, block: Array.from(s.block), settings: s.settings }).catch(() => {});
      log(`Read ${s.name || 'servo'} · ${s.family} ${s.version}`, 'ok');
    } catch { /* logged */ }
  }

  /** In-app sheet. No Enter-to-confirm, so a stray key press can't write. Esc cancels. */
  function sheet(title, bodyEl, actions) {
    return new Promise((resolve) => {
      $('sheetTitle').textContent = title;
      const body = $('sheetBody'); body.innerHTML = ''; body.appendChild(bodyEl);
      const bar = $('sheetActions'); bar.innerHTML = '';
      const close = (v) => { $('sheet').hidden = true; document.removeEventListener('keydown', onKey, true); resolve(v); };
      const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(null); } };
      actions.forEach((a) => {
        const b = el('button', `btn ${a.cls || ''}`, a.label);
        b.addEventListener('click', () => close(a.value));
        bar.appendChild(b);
      });
      document.addEventListener('keydown', onKey, true);
      $('sheet').hidden = false;
      bar.querySelector('.subtle')?.focus();
    });
  }

  async function writeServo() {
    if (!st.prog || !st.form || st.busy || !st.present) return;
    const changes = diff(st.base, st.form);
    if (!changes.length) return;
    const wrap = el('div');
    const t = el('table', 'changes');
    changes.forEach((c) => {
      const tr = document.createElement('tr');
      tr.append(el('td', '', c.label), el('td', 'old', c.from), el('td', '', '→'), el('td', 'new', c.to));
      t.appendChild(tr);
    });
    wrap.appendChild(t);
    const warn = A.softCheck(st.servo.family, st.servo.block);
    if (warn.length) wrap.appendChild(el('p', 'sheet-text', `⚠️ This servo’s data looked unusual when read (${warn.join('; ')}). Only write if the values on screen match what you expect.`));
    const go = await sheet(`Write ${changes.length} change${changes.length > 1 ? 's' : ''} to ${st.servo.name || 'servo'}?`, wrap, [
      { label: 'Cancel', value: false, cls: 'subtle' },
      { label: warn.length ? 'Write Anyway' : 'Write', value: true, cls: warn.length ? 'primary danger' : 'primary' },
    ]);
    if (!go) return;
    try {
      const expect = { family: st.servo.family, version: st.servo.version, block: Array.from(st.servo.block) };
      const r = await busy('Writing…', () => st.prog.writeServo(st.form, { expect }));
      changes.forEach((c) => log(`  ${c.label}: ${c.from} → ${c.to}`));
      logVerify(r);
      if (r.mismatch.length) toast(`Written, but ${r.mismatch.length} setting byte(s) didn’t read back as written. Read the servo again and check, or restore a backup.`, 'warn');
      else toast('Success write parameter! (verified)', 'ok');
      if (st.mode === 'usb') native.saveBackup({ name: r.name, family: r.family, version: r.version, block: Array.from(r.block), settings: r.settings }).catch(() => {});
      showServo(r);
      connectedStatus();
    } catch { /* toast shown */ }
  }

  /** Log exactly which bytes differed after a write, so they can be reported and documented. */
  function logVerify(r) {
    const hex = (n) => n.toString(16).padStart(2, '0');
    const fmt = (l) => l.map((d) => `0x${hex(d.offset)}: wrote ${hex(d.expected)}, read ${hex(d.got)}`).join('; ');
    if (r.mismatch && r.mismatch.length) log(`Verify: setting byte(s) differ: ${fmt(r.mismatch)}`, 'warn');
    if (r.selfChanged && r.selfChanged.length) log(`Servo updated its own byte(s) after writing (normal, not a setting): ${fmt(r.selfChanged)}`);
  }

  async function revert() {
    if (!st.base || !dirty()) return;
    const n = diff(st.base, st.form).length;
    const ok = await native.confirm({ message: `Discard ${n} unsaved change${n > 1 ? 's' : ''}?`, detail: 'The settings go back to what is stored on the servo.', ok: 'Discard', destructive: true });
    if (!ok) return;
    st.form = clone(st.base);
    refresh();
    log('Changes discarded');
    if (!st.present && st.mode !== 'none') showEmpty('Plug in a servo', 'Connect a servo to the programmer. Its settings load automatically.');
  }

  async function factoryReset() {
    if (!st.prog || !st.servo || !st.present) return;
    if (!A.FACTORY_RESET.has(st.servo.family)) { toast(`Factory reset isn’t available for ${st.servo.family} servos.`, 'warn', { quiet: true }); return; }
    const ok = await native.confirm({ message: `Reset ${st.servo.name || 'this servo'} to factory defaults?`, detail: 'This is the Windows “Default” button. All custom settings on the servo are replaced. A backup of the current settings was saved when it was read.', ok: 'Reset', destructive: true });
    if (!ok) return;
    try {
      await busy('Resetting…', () => st.prog.factoryDefault());
      toast('Success to default!', 'ok');
      await readServo({ auto: true });
    } catch { /* shown */ }
  }

  /*
   * Switch Mode: flash Servo Mode or CR Mode firmware, like the Windows tool's Mode
   * button. Pick a built-in entry (downloaded from Axon's own link and checked
   * against a known SHA-256) or a .sfw file from this Mac. Every file, built-in or
   * not, is decrypted and fully checked, and must name the same model as the servo.
   */
  const setRepair = (r) => { st.repair = r; LS.set('flashRepair', r); };
  const modelName = (s) => (s && s.name ? s.name.replace(/ /g, '') : '');
  // Axon-type servos take any checked file for their model; AGF (AGFRC-type) servos only an official AGFRC file.
  const allowedFor = (c, family) => !family || c.families.includes(family);
  const canSwitch = (s) => A.FLASHABLE.has(s.family) || (s.family === A.FAMILY.AGF && F.CATALOG.some((c) => c.model === modelName(s) && allowedFor(c, s.family)));
  const modeLabel = (m) => (m === 'CR' ? 'CR Mode (continuous rotation)' : m === 'Servo' ? 'Servo Mode (normal)' : 'firmware');

  function firmwarePicker(target, repairing, family) {
    let chosen = null;
    const wrap = el('div');
    wrap.appendChild(el('p', 'sheet-text', repairing
      ? `Repairing ${target}: its last flash didn’t finish. Pick ${target} firmware.`
      : `Servo: ${target}. Only firmware made for ${target} can be picked.`));
    const ul = el('ul', 'fw-list');
    const add = (title, sub, ok, id) => {
      const li = el('li', ok ? '' : 'off');
      li.append(el('b', '', title), el('span', '', sub));
      if (ok) li.addEventListener('click', () => { chosen = id; ul.querySelectorAll('li').forEach((x) => x.classList.toggle('sel', x === li)); });
      ul.appendChild(li);
    };
    const mine = F.CATALOG.filter((c) => c.model === target && allowedFor(c, family));
    mine.forEach((c) => add(`${c.model} · ${c.servo} · ${c.maker === 'AGFRC' && c.mode === 'CR' ? 'Winch Mode (continuous rotation)' : modeLabel(c.mode)}`, `Official ${c.maker} file, downloaded from ${c.maker} and checked`, true, c.id));
    F.CATALOG.filter((c) => c.model === target && !allowedFor(c, family)).forEach((c) => add(`${c.model} · ${c.servo} · ${c.mode} Mode`, `Only for Axon-type servos. This one is ${family}.`, false));
    const others = [...new Set(F.CATALOG.filter((c) => c.model !== target).map((c) => c.model))];
    if (others.length) add('Firmware for other models', `${others.join(', ')}. This servo reads as ${target || 'unnamed'}, so they can’t be used on it.`, false);
    F.UNAVAILABLE.forEach((u) => add(u.servo, u.why, false));
    wrap.appendChild(ul);
    if (!mine.length) wrap.appendChild(el('p', 'sheet-text', `There’s no built-in firmware for ${target}. You can still choose a .sfw file made for ${target}.`));
    const agf = family === A.FAMILY.AGF;
    if (agf) wrap.appendChild(el('p', 'sheet-text', 'AGF servos can only take AGFRC’s official files, so choosing your own file is turned off for them.'));
    return sheet('Switch Mode', wrap, [
      { label: 'Cancel', value: null, cls: 'subtle' },
      ...(agf ? [] : [{ label: 'Choose File from Mac…', value: 'file' }]),
      { label: 'Next', value: 'pick', cls: 'primary' },
    ]).then((v) => (v === 'pick' ? (chosen ? { id: chosen } : 'none') : v));
  }

  async function switchMode() {
    if (!st.prog || st.busy) return;
    // A servo that reads fine is flashed normally, whatever a past failed flash left behind.
    const repair = st.repair && !(st.servo && st.present) ? st.repair : null;
    if (!repair && (!st.servo || !st.present || !canSwitch(st.servo))) return;
    if (!repair && dirty()) {
      const ok = await native.confirm({ message: 'Discard unsaved changes?', detail: 'Write or discard your changes before switching mode.', ok: 'Discard', destructive: true });
      if (!ok) return;
    }
    const target = repair ? repair.model : (st.servo.name || '').replace(/ /g, '');
    const family = repair ? repair.family : st.servo.family;
    let pick = await firmwarePicker(target, !!repair, family);
    while (pick === 'none') { toast('Pick a firmware first, or choose a file.', 'warn', { quiet: true }); pick = await firmwarePicker(target, !!repair, family); }
    if (!pick) return;

    let file;
    try {
      if (pick === 'file') file = await native.openFirmware();
      else file = await busy('Getting firmware…', () => native.getFirmware(pick.id), { silent: true });
    } catch (e) { toast(e.message || String(e), 'bad'); return; }
    if (!file) return;

    let fw, entry;
    try {
      fw = F.parse(new Uint8Array(file.data));
      entry = await F.official(file.data, family);
    } catch (e) { toast(`${file.name}: ${e.message}`, 'bad'); return; }
    if (fw.model !== target) {
      toast(`${file.name} is for ${fw.model} servos, but this servo is ${target || 'unnamed'}. Nothing was flashed.`, 'bad');
      return;
    }
    if (family === A.FAMILY.AGF && !(entry && allowedFor(entry, family))) {
      toast('AGF servos can only take AGFRC’s official firmware for their model. Nothing was flashed.', 'bad');
      return;
    }
    const mode = entry ? entry.mode : F.guessMode(file.name);
    const wrap = el('div');
    wrap.appendChild(el('p', 'sheet-text', `${entry ? `${entry.servo}, ${modeLabel(entry.mode)}. Official ${entry.maker} file (checksum verified).` : `${file.name}: firmware for ${fw.model}${mode ? `, ${mode} Mode` : ''}.`}`));
    if (!entry) wrap.appendChild(el('p', 'sheet-text', '⚠️ This isn’t one of Axon’s official files. It passed every check the app can do, but only flash files you trust.'));
    wrap.appendChild(el('p', 'sheet-text', repair
      ? 'The last flash didn’t finish, so the servo has no working firmware. This flashes it again.'
      : `This replaces the servo’s firmware. It takes about ${Math.max(5, Math.round(fw.steps.length * 0.04))} seconds.`));
    wrap.appendChild(el('p', 'sheet-text', '⚠️ Don’t unplug the servo or the programmer, and keep the Mac awake, until it says it’s done. If it stops halfway, the app will offer to flash it again.'));
    if (entry && entry.maker === 'AGFRC') wrap.appendChild(el('p', 'sheet-text', 'Some AGFRC files change how the servo reports itself (for example an AGF-type SA33 shows up as AAS after AGFRC’s 2020 Regular firmware). The app reads it again afterwards and shows the matching settings page.'));
    wrap.appendChild(el('p', 'sheet-text', 'Check the settings afterwards. A backup of the current settings was saved when the servo was read.'));
    const go = await sheet(`Flash ${mode ? mode + ' Mode' : 'firmware'} to ${target}?`, wrap, [
      { label: 'Cancel', value: false, cls: 'subtle' },
      { label: entry ? 'Flash Firmware' : 'Flash Unofficial File', value: true, cls: 'primary danger' },
    ]);
    if (!go) return;
    log(`Flashing ${file.name}${entry ? ' (official)' : ' (own file)'} to ${target}${repair ? ' (repair)' : ''}`, 'usb');
    const expect = repair ? undefined : { family: st.servo.family, version: st.servo.version, block: Array.from(st.servo.block) };
    try {
      const r = await busy('Flashing firmware…', () => st.prog.flashFirmware(fw, {
        expect, official: entry || undefined, recover: repair ? { model: repair.model, family: repair.family } : undefined,
        onProgress: (n, t) => { $('statusSub').textContent = `Step ${n} of ${t} · Don’t unplug the servo`; },
      }));
      if (repair) setRepair(null);
      log(`Firmware flashed (${r.steps} steps, boot loader ${r.boot})`, 'ok');
      toast(`Success! ${target} now has ${mode ? mode + ' Mode' : 'the new'} firmware.`, 'ok');
      st.base = st.form = null; st.servo = null;
      showEmpty('Firmware flashed', 'Reading the servo again… If nothing happens, unplug the servo and plug it back in.');
      await new Promise((res) => setTimeout(res, 1500));
      await readServo({ auto: true });
    } catch (e) {
      if (e && e.firmwareTouched) {
        setRepair({ model: target, family });
        st.base = st.form = null; st.servo = null;
        log(`Flash stopped: ${e.message}`, 'bad');
        showRepair();
      } else if (e) {
        log(`Flash not started: ${e.message}`, 'warn');
      }
      updateButtons();
    }
  }
  function showRepair() {
    const m = st.repair.model;
    showEmpty('Firmware not finished', `A flash of this ${m} servo stopped part way, so it won’t work yet. Keep it plugged in and press <b>Switch Mode</b> to flash ${m} firmware again (either mode works), or use Axon’s Windows software.`);
  }

  async function saveProfile() {
    if (!st.form || !st.servo) return;
    const data = { app: 'axon-mac', format: 1, family: st.servo.family, servo: st.servo.name, settings: st.form };
    const name = await native.saveProfile((st.servo.name || 'servo').replace(/\s+/g, '-'), data);
    if (name) toast(`Saved profile ${name}`, 'ok');
  }

  async function openProfile() {
    let res;
    try { res = await native.openProfile(); } catch (e) { toast(`Couldn’t open profile: ${e.message}`, 'bad'); return; }
    if (!res) return;
    const d = res.data;
    if (!d || d.app !== 'axon-mac' || !d.settings) { toast('That file isn’t a servo profile from this app.', 'bad'); return; }
    if (!st.servo || !st.base) { toast('Plug in and read a servo first, then open the profile to apply it.', 'warn'); return; }
    if (d.family !== st.servo.family) { toast(`That profile is for ${d.family} servos, but this servo is ${st.servo.family}.`, 'bad'); return; }
    const next = clone(st.base);
    // raw* fields describe what is on *this* servo; never take them from a profile.
    for (const k of Object.keys(next)) if (!k.startsWith('raw') && k in d.settings && typeof d.settings[k] === typeof next[k]) next[k] = clone(d.settings[k]);
    if (!Array.isArray(next.olLevels) || next.olLevels.length !== 3) next.olLevels = clone(st.base.olLevels);
    // Profiles from 0.1.40 and earlier stored times like 8.16; snap them to the 0.1 s display.
    next.olLevels.forEach((lv) => { if (Number.isFinite(lv.time)) lv.time = olT(Math.round(lv.time / olStep())); });
    st.form = next;
    refresh();
    toast(`Loaded ${res.name}. Review the changes, then press Write.`, 'ok');
  }

  async function restoreBackup() {
    if (!st.prog || !st.servo || !st.present) { toast('Plug in and read a servo first, then restore a backup to it.', 'warn', { quiet: true }); return; }
    const list = (await native.listBackups()).filter((b) => b.family === st.servo.family && Array.isArray(b.block) && b.block.length === A.blockLen(st.servo.family));
    if (!list.length) { toast('No backups for this servo type yet. One is saved every time a servo is read.', 'warn', { quiet: true }); return; }
    let chosen = 0;
    const ul = el('ul', 'backup-list');
    list.forEach((b, i) => {
      const li = el('li', i === 0 ? 'sel' : '');
      const left = el('span');
      left.append(el('b', '', b.name || 'Servo'), document.createElement('br'), el('small', '', `${b.family} · ${b.version || ''}`));
      li.append(left, el('small', '', new Date(b.savedAt).toLocaleString()));
      li.addEventListener('click', () => { chosen = i; ul.querySelectorAll('li').forEach((x, j) => x.classList.toggle('sel', j === i)); });
      ul.appendChild(li);
    });
    const go = await sheet('Restore a backup', ul, [{ label: 'Cancel', value: false, cls: 'subtle' }, { label: 'Restore to Servo', value: true, cls: 'primary' }]);
    if (!go) return;
    const b = list[chosen];
    if (b.name && st.servo.name && b.name !== st.servo.name) {
      const ok = await native.confirm({ message: `This backup is from a “${b.name}”, but the connected servo is a “${st.servo.name}”.`, detail: 'Only the user settings are copied (never calibration), but a different model may still behave differently.', ok: 'Restore Anyway', destructive: true });
      if (!ok) return;
    }
    try {
      const expect = { family: st.servo.family, version: st.servo.version, block: Array.from(st.servo.block) };
      const r = await busy('Restoring…', () => st.prog.writeServo(null, { rawBlock: Uint8Array.from(b.block), expect }));
      logVerify(r);
      toast(r.mismatch.length ? 'Restored, but verification found differences.' : `Backup from ${new Date(b.savedAt).toLocaleString()} restored ✓`, r.mismatch.length ? 'warn' : 'ok');
      showServo(r);
      connectedStatus();
    } catch { /* shown */ }
  }

  async function connectClick() {
    if (!navigator.hid) { toast('USB HID is not available here.', 'bad'); return; }
    const d = await H.findDevice();
    if (d) attach(d);
    else toast('No servo programmer found. Check the cable is a data cable (not charge-only), try another port or adapter.', 'warn');
  }

  // Demo mode: unplug the simulated servo, then plug in a simulated Axon or AGFRC-type servo.
  function demoPlugIn(family) {
    if (!st.mock || st.mock.present) return;
    Object.assign(st.mock, demoServo(family), { present: true });
    $('demoPlug').textContent = 'Unplug servo';
    syncDemoButtons();
    pollSoon();
  }
  function demoTogglePlug() {
    if (!st.mock) return;
    if (!st.mock.present) { demoPlugIn(A.FAMILY.AAS); return; }
    st.mock.present = false;
    $('demoPlug').textContent = 'Plug in servo';
    pollSoon();
  }
  function syncDemoButtons() {
    const show = st.mode === 'demo' && !!st.mock && !st.mock.present;
    $('btnDemoAxon').hidden = !show;
    $('btnDemoAGF').hidden = !show;
  }

  /* ----------------------------------------------------- log visibility */
  function setLogCollapsed(c) {
    $('activity').classList.toggle('collapsed', c);
    $('activityHead').setAttribute('aria-expanded', String(!c));
    LS.set('logCollapsed', c);
  }
  function applyShowLog() { $('activity').classList.toggle('hidden-pref', !st.settings.showLog); }
  async function toggleLogPref() {
    st.settings = await native.setSettings({ showLog: !st.settings.showLog });
    applyShowLog();
    if (st.settings.showLog) setLogCollapsed(false);
    syncPrefs();
  }

  /* ------------------------------------------------------------ updates */
  function renderUpdate(u) {
    st.update = u || { status: 'idle' };
    const info = u && u.info;
    const actions = $('updActions');
    actions.innerHTML = '';
    const btn = (label, cls, fn) => { const b = el('button', `btn small ${cls || ''}`, label); b.addEventListener('click', fn); actions.appendChild(b); return b; };
    $('updProgress').hidden = true;
    $('updNotes').hidden = true;
    let title = 'Universal Servo Programmer', sub = `Version ${st.version}`;
    const has = info && ['available', 'downloading', 'ready', 'installing', 'relaunching', 'manual'].includes(u.status);
    if (has) {
      title = `Version ${info.version} is available${info.prerelease ? ' (pre-release)' : ''}`;
      sub = `You have ${st.version}${info.asset && info.asset.size ? ` · ${fmtBytes(info.asset.size)}` : ''}`;
      if (info.notes) { $('updNotes').hidden = false; $('updNotes').textContent = info.notes; }
    }
    switch (u && u.status) {
      case 'checking': sub = 'Checking for updates…'; break;
      case 'uptodate': sub = `You’re up to date (${st.version}) · checked ${ago(u.checkedAt || Date.now())}`; btn('Check Now', '', checkUpdates); break;
      case 'idle': sub = `Version ${st.version} · checks automatically when the app opens`; btn('Check for Updates', '', checkUpdates); break;
      case 'error':
        if (u.phase === 'download' && info) { sub = `Download failed: ${u.error}`; btn('Try Again', '', async () => { await native.update.download(); }); }
        else if (u.phase === 'install') { sub = `Couldn’t install: ${u.error}`; btn('Try Again', '', checkUpdates); }
        else { sub = `Couldn’t check: ${u.error}`; btn('Try Again', '', checkUpdates); }
        break;
      case 'available':
        btn('Download & Install', 'primary', async () => { await native.update.download(); });
        btn('Skip This Version', 'subtle', async () => { await native.update.skip(info.version); });
        break;
      case 'downloading':
        sub = `Downloading… ${Math.round((u.progress || 0) * 100)}%`;
        $('updProgress').hidden = false; $('updBar').style.width = `${Math.round((u.progress || 0) * 100)}%`;
        break;
      case 'ready':
        sub = 'Downloaded and ready to install.';
        btn('Restart & Install', 'primary', installUpdate);
        break;
      case 'installing': sub = 'Verifying and installing…'; break;
      case 'relaunching': sub = 'Restarting…'; break;
      case 'manual': sub = `Opened the installer in Finder${u.manualPath ? ` (${u.manualPath.split('/').pop()})` : ''}. Drag the app into Applications to finish.${u.error ? ` (${u.error})` : ''}`; break;
      default: btn('Check for Updates', '', checkUpdates);
    }
    $('updTitle').textContent = title;
    $('updSub').textContent = sub;
    const show = has && u.status !== 'manual';
    $('updateBanner').hidden = !show;
    $('tabUpdateDot').hidden = !show;
    if (show) $('updateBannerVer').textContent = u.status === 'downloading' ? `Downloading ${info.version}… ${Math.round((u.progress || 0) * 100)}%` : u.status === 'ready' ? `${info.version} ready — restart to install` : `Version ${info.version} · click to see what’s new`;
    $('aboutCheck').disabled = u && ['checking', 'downloading', 'installing'].includes(u.status);
  }
  async function checkUpdates() { renderUpdate({ ...st.update, status: 'checking' }); renderUpdate(await native.update.check()); }
  async function installUpdate() {
    if (st.busy) { toast('Wait for the servo to finish writing first.', 'warn', { quiet: true }); return; }
    if (dirty()) {
      const ok = await native.confirm({ message: 'Install the update now?', detail: 'You have changes that haven’t been written to the servo. They will be lost when the app restarts.', ok: 'Install Anyway', destructive: true });
      if (!ok) return;
    }
    native.setState({ busy: false, dirty: false });
    try { renderUpdate(await native.update.install()); } catch (e) { toast(e.message, 'bad'); }
  }

  /* -------------------------------------------------------- preferences */
  function prefsTab(name) {
    document.querySelectorAll('.prefs-tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
    document.querySelectorAll('.prefs-pane').forEach((p) => { p.hidden = p.dataset.pane !== name; });
    if (name === 'data') refreshDataInfo();
  }
  async function refreshDataInfo(flash) {
    $('prefLogInfo').textContent = `${st.logCount} entr${st.logCount === 1 ? 'y' : 'ies'}.`;
    const [cs, ls, bs, n] = await Promise.all([native.cacheSize(), native.logSize(), native.backupsSize(), native.countBackups()].map((p) => p.catch(() => 0)));
    [['cacheSize', cs], ['logSize', ls], ['backupSize', bs]].forEach(([id, v]) => {
      const e = $(id), txt = fmtBytes(v || 0);
      if (flash && e.textContent !== txt) { e.classList.remove('flash'); void e.offsetWidth; e.classList.add('flash'); }
      e.textContent = txt;
    });
    $('prefBackupInfo').textContent = n ? `${n} saved automatically when servos were read.` : 'None yet. One is saved every time a servo is read.';
  }
  function syncPrefs() {
    document.querySelectorAll('.theme-opt').forEach((b) => b.classList.toggle('on', b.dataset.theme === st.settings.theme));
    $('prefShowLog').checked = st.settings.showLog;
    $('prefAutoRead').checked = st.settings.autoRead;
    $('prefShowDemo').checked = st.settings.showDemo;
    $('prefRetention').value = st.settings.logRetention;
    $('prefAutoUpdate').checked = st.settings.autoUpdate;
    $('prefUpdateInterval').value = st.settings.updateInterval;
    $('prefUpdateInterval').disabled = !st.settings.autoUpdate;
    $('prefPre').checked = st.settings.includePrerelease;
    $('prefDoubleQuit').checked = st.settings.doubleQuit !== false;
    $('glassRange').value = st.settings.glass ?? 60;
    $('glassGroup').hidden = st.settings.theme !== 'glass';
  }
  function openPrefs(tab = 'appearance') {
    if (!$('welcome').hidden) return;
    syncPrefs();
    prefsTab(tab);
    $('prefs').hidden = false;
  }
  function closePrefs() { $('prefs').hidden = true; }

  /* ----------------------------------------------------------- welcome */
  function openWelcome() {
    $('wAutoRead').checked = st.settings.autoRead;
    $('wAutoUpdate').checked = st.settings.autoUpdate;
    $('wShowDemo').checked = st.settings.showDemo;
    syncPrefs();
    closePrefs();
    $('welcome').hidden = false;
  }
  async function finishWelcome() {
    st.settings = await native.setSettings({ autoRead: $('wAutoRead').checked, autoUpdate: $('wAutoUpdate').checked, showDemo: $('wShowDemo').checked, onboarded: true });
    $('welcome').hidden = true;
    setEmptyButtons(st.mode === 'none');
    log('Setup complete');
  }

  /* -------------------------------------------------------------- wiring */
  $('btnRead').addEventListener('click', () => readServo());
  $('btnWrite').addEventListener('click', writeServo);
  $('btnRevert').addEventListener('click', revert);
  $('btnFactory').addEventListener('click', factoryReset);
  $('btnMode').addEventListener('click', switchMode);
  $('btnAxonFw').addEventListener('click', () => native.openAxonDownloads());
  $('btnProfileSave').addEventListener('click', saveProfile);
  $('btnProfileOpen').addEventListener('click', openProfile);
  $('btnRestore').addEventListener('click', restoreBackup);
  $('btnConnect').addEventListener('click', connectClick);
  $('btnDemo').addEventListener('click', startDemo);
  $('btnDemoAxon').addEventListener('click', () => demoPlugIn(A.FAMILY.AAS));
  $('btnDemoAGF').addEventListener('click', () => demoPlugIn(A.FAMILY.AGF));
  $('btnHome').addEventListener('click', goHome);
  $('demoPill').addEventListener('click', demoTogglePlug);
  $('btnSettings').addEventListener('click', () => openPrefs());
  $('updateBanner').addEventListener('click', () => openPrefs('updates'));
  $('activityHead').addEventListener('click', () => setLogCollapsed(!$('activity').classList.contains('collapsed')));

  document.querySelectorAll('.prefs-tab').forEach((b) => b.addEventListener('click', () => prefsTab(b.dataset.tab)));
  const pref = (id, key, get = (e) => e.target.checked, after) => $(id).addEventListener('change', async (e) => { st.settings = await native.setSettings({ [key]: get(e) }); syncPrefs(); if (after) after(); });
  pref('prefShowLog', 'showLog', undefined, applyShowLog);
  pref('prefAutoRead', 'autoRead');
  pref('prefShowDemo', 'showDemo', undefined, () => { if (st.mode === 'none' && !st.servo) setEmptyButtons(true); });
  pref('prefAutoUpdate', 'autoUpdate');
  pref('prefPre', 'includePrerelease');
  pref('prefDoubleQuit', 'doubleQuit');
  pref('prefRetention', 'logRetention', (e) => e.target.value);
  pref('prefUpdateInterval', 'updateInterval', (e) => e.target.value);
  $('glassRange').addEventListener('input', (e) => { document.documentElement.style.setProperty('--glass', String(e.target.value / 100)); });
  $('glassRange').addEventListener('change', async (e) => { st.settings = await native.setSettings({ glass: +e.target.value }); });
  /**
   * Runs a Settings action with clear feedback: optional confirmation, a working
   * state on the button, then "✓ Done" on the button and refreshed sizes.
   */
  async function runAction(btn, { confirm, work, done }) {
    if (btn.disabled) return;
    if (confirm && !(await native.confirm(await confirm()))) return;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Working…';
    let result;
    try { result = await work(); } catch (e) { btn.textContent = label; btn.disabled = false; toast(`Couldn’t finish: ${e.message}`, 'bad'); return; }
    await refreshDataInfo(true);
    btn.classList.add('done');
    btn.textContent = `✓ ${typeof done === 'function' ? done(result) : done}`;
    setTimeout(() => { btn.classList.remove('done'); btn.textContent = label; btn.disabled = false; }, 2600);
  }
  $('prefClearCache').addEventListener('click', (e) => runAction(e.currentTarget, {
    confirm: async () => ({ message: 'Clear the cache?', detail: `It’s using ${fmtBytes(await native.cacheSize().catch(() => 0))}. Your settings, activity log and servo backups are kept.`, ok: 'Clear Cache' }),
    work: () => native.clearCache(),
    done: (r) => (r && r.freed ? `Freed ${fmtBytes(r.freed)}` : 'Cleared'),
  }));
  $('prefClearLog').addEventListener('click', (e) => runAction(e.currentTarget, {
    confirm: async () => ({ message: 'Clear the activity log?', detail: `All ${st.logCount} entries will be deleted. This can’t be undone.`, ok: 'Clear Log', destructive: true }),
    work: async () => { await native.clearLog(); await loadLog(); },
    done: 'Cleared',
  }));
  $('prefClearBackups').addEventListener('click', (e) => runAction(e.currentTarget, {
    confirm: async () => ({ message: 'Delete all servo backups?', detail: 'You won’t be able to restore old settings from them. This can’t be undone.', ok: 'Delete All', destructive: true }),
    work: () => native.clearBackups(),
    done: (n) => `Deleted ${n || 0}`,
  }));
  $('prefShowBackups').addEventListener('click', () => native.openBackups());
  $('prefShowWelcome').addEventListener('click', openWelcome);
  $('prefsDone').addEventListener('click', closePrefs);
  $('prefs').addEventListener('mousedown', (e) => { if (e.target === $('prefs')) closePrefs(); });
  $('aboutGithub').addEventListener('click', () => native.openRepo());
  $('aboutIssue').addEventListener('click', async () => { const i = await native.appInfo(); window.open(i.repo + '/issues'); });
  $('aboutCheck').addEventListener('click', () => { prefsTab('updates'); checkUpdates(); });
  $('welcomeGo').addEventListener('click', finishWelcome);
  native.update.onState(renderUpdate);
  let quitHintTimer = null;
  native.onQuitHint(() => {
    const h = $('quitHint');
    h.hidden = false; h.classList.remove('out');
    clearTimeout(quitHintTimer);
    quitHintTimer = setTimeout(() => { h.classList.add('out'); setTimeout(() => { h.hidden = true; }, 200); }, 1400);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('prefs').hidden) { closePrefs(); return; }
    if (!window.native && (e.metaKey || e.ctrlKey)) {
      if (e.key === ',') { e.preventDefault(); openPrefs(); }
      if (e.key.toLowerCase() === 'l') { e.preventDefault(); toggleLogPref(); }
    }
  });

  native.onMenu((ch) => ({
    read: () => readServo(), write: writeServo, revert, factory: factoryReset, 'switch-mode': switchMode, restore: restoreBackup,
    'save-profile': saveProfile, 'open-profile': openProfile, demo: startDemo, log: toggleLogPref,
    settings: () => openPrefs(), home: goHome, 'check-updates': () => { openPrefs('updates'); checkUpdates(); },
  }[ch] || (() => {}))());

  /* --------------------------------------------------------------- boot */
  (async function boot() {
    st.settings = { ...st.settings, ...(await native.getSettings().catch(() => ({}))) };
    renderThemePicker($('themeGrid'), false);
    renderThemePicker($('welcomeThemes'), true);
    applyTheme();
    applyShowLog();
    setLogCollapsed(LS.get('logCollapsed', false));
    const info = await native.appInfo().catch(() => ({ version: '?' }));
    st.version = info.version;
    $('aboutVer').textContent = `Version ${info.version}`;
    await loadLog();
    log(`App started (version ${info.version})`);
    renderUpdate(await native.update.state().catch(() => ({ status: 'idle' })));
    setEmptyButtons(true);
    st.repair = LS.get('flashRepair', null);
    if (st.repair) log(`A firmware flash of a ${st.repair.model} servo didn’t finish. Use Switch Mode to flash it again.`, 'warn');
    if (!st.settings.onboarded) openWelcome();

    if (navigator.hid) {
      navigator.hid.addEventListener('connect', (e) => { if (H.isAxon(e.device)) attach(e.device); });
      navigator.hid.addEventListener('disconnect', async (e) => {
        if (st.device && e.device === st.device) {
          log('Programmer unplugged', 'usb');
          await detach();
          showEmpty('Connect your servo', HOME_TEXT);
          setStatus('', 'Programmer unplugged', 'Plug it back in to continue');
        }
      });
      const d = (await navigator.hid.getDevices()).find(H.isAxon);
      if (d) attach(d); else connectedStatus();
    } else {
      setStatus('bad', 'USB not available', 'Use the Mac app, or try Demo Mode');
    }
    updateButtons();
  })();
})();
