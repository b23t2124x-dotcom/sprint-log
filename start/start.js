"use strict";
/*
 * スタート反応計
 * 流れ：スタート → 準備の待ち → 「位置について」 → 「用意」 → ランダムな間 → 号砲 → 動き出しを検出
 * - 号砲は Web Audio で時刻を指定して鳴らし、スピーカーから出る時刻を性能計測用の時計（performance.now）に直して記録する
 * - 加速度センサの値を記録し、号砲の前後から動き出しを探す（detect.js）
 * - 記録はこの端末の localStorage にだけ保存する
 */
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
function lsGet(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
let toastT;
function toast(m) { const t = $("#toast"); t.textContent = m; t.classList.add("show"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 2400); }
const sleep = (ms, sig) => new Promise((res, rej) => { const id = setTimeout(res, ms); if (sig) sig.addEventListener("abort", () => { clearTimeout(id); rej(new Error("abort")); }, { once: true }); });
const fmtRt = (ms) => (ms / 1000).toFixed(3);

/* ---------- 設定 ---------- */
const LS_CFG = "sprintstart.config.v1", LS_HIST = "sprintstart.history.v1";
const LIM = { prep: [0, 60, 0], marks: [2, 30, 0], holdMin: [0.8, 4, 1], holdMax: [0.8, 4, 1], offset: [-200, 200, 0] };
function clampN(v, [lo, hi, dp]) { v = Number(v); if (!isFinite(v)) v = lo; v = Math.max(lo, Math.min(hi, v)); const f = Math.pow(10, dp); return Math.round(v * f) / f; }
function sanitizeCfg(c) {
  c = c && typeof c === "object" ? c : {};
  const d = { prep: 10, marks: 6, holdMin: 1.3, holdMax: 2.0, offset: 0 };
  const o = {};
  Object.keys(LIM).forEach((k) => { o[k] = clampN(c[k] != null ? c[k] : d[k], LIM[k]); });
  if (o.holdMax < o.holdMin) o.holdMax = o.holdMin;
  o.voice = ["ja", "en", "beep"].includes(c.voice) ? c.voice : "ja";
  o.sens = ["low", "mid", "high"].includes(c.sens) ? c.sens : "mid";
  o.volume = clampN(c.volume != null ? c.volume : 100, [0, 100, 0]);
  return o;
}
let CFG = sanitizeCfg(lsGet(LS_CFG, null));
function saveCfg() { lsSet(LS_CFG, CFG); }

/* ---------- 音 ---------- */
const A = { ctx: null, gain: null, gunBuf: null };
function audioInit() {
  if (!A.ctx) {
    try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch (e) {} // iPhone：マナーモードでも鳴らす
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    A.ctx = new AC({ latencyHint: "interactive" });
    A.gain = A.ctx.createGain();
    A.gain.connect(A.ctx.destination);
    A.gunBuf = makeGun(A.ctx);
  }
  A.gain.gain.value = CFG.volume / 100;
  if (A.ctx.state !== "running") A.ctx.resume().catch(() => {});
  return true;
}
// 号砲の音：最初に強い破裂音、そのあと短く減衰する雑音（録音素材は使わず、その場で合成）
function makeGun(ctx) {
  const sr = ctx.sampleRate, len = Math.floor(sr * 0.45);
  const buf = ctx.createBuffer(1, len, sr), d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const env = t < 0.002 ? t / 0.002 : Math.exp(-(t - 0.002) / 0.05) * 0.85 + Math.exp(-(t - 0.002) / 0.006) * 0.15;
    d[i] = (Math.random() * 2 - 1) * env;
  }
  return buf;
}
function playGun(at) {
  const src = A.ctx.createBufferSource();
  src.buffer = A.gunBuf;
  src.connect(A.gain);
  src.start(at);
  return src;
}
function beep(freq, len) {
  if (!A.ctx) return;
  const t = A.ctx.currentTime + 0.02, o = A.ctx.createOscillator(), g = A.ctx.createGain();
  o.frequency.value = freq; g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.8, t + 0.01); g.gain.linearRampToValueAtTime(0, t + len);
  o.connect(g); g.connect(A.gain); o.start(t); o.stop(t + len + 0.02);
}
// 音声の時刻（AudioContext）を performance.now の時刻に直す。スピーカーまでの遅れも含める
function audioToPerf(at) {
  if (A.ctx.getOutputTimestamp) {
    const ts = A.ctx.getOutputTimestamp();
    if (ts && ts.performanceTime > 0) return ts.performanceTime + (at - ts.contextTime) * 1000;
  }
  const lat = (A.ctx.outputLatency || 0) + (A.ctx.baseLatency || 0);
  return performance.now() + (at - A.ctx.currentTime + lat) * 1000;
}
// 合図の声（端末の読み上げ機能）。読み終わるまで待つ
const WORDS = { ja: ["位置について", "用意"], en: ["On your marks", "Set"] };
function say(i, sig) {
  if (CFG.voice === "beep" || !("speechSynthesis" in window)) { beep(i === 0 ? 660 : 990, 0.25); return sleep(400, sig); }
  return new Promise((res, rej) => {
    const u = new SpeechSynthesisUtterance(WORDS[CFG.voice][i]);
    u.lang = CFG.voice === "ja" ? "ja-JP" : "en-US";
    u.rate = 1; u.volume = 1;
    let done = false;
    const fin = () => { if (!done) { done = true; res(); } };
    u.onend = fin; u.onerror = fin;
    setTimeout(fin, 3000); // 読み上げが終わった知らせが来ないとき用
    if (sig) sig.addEventListener("abort", () => { speechSynthesis.cancel(); rej(new Error("abort")); }, { once: true });
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  });
}

/* ---------- 加速度センサ ---------- */
const M = { on: false, samples: [], g: null, live: null };
function onMotion(e) {
  let m;
  const a = e.acceleration;
  if (a && a.x != null) m = Math.hypot(a.x, a.y, a.z);
  else {
    // 重力込みの値しかない端末：ゆっくり変わる成分（重力）を引いて、揺れだけを取り出す
    const g = e.accelerationIncludingGravity;
    if (!g || g.x == null) return;
    if (!M.g) M.g = { x: g.x, y: g.y, z: g.z };
    M.g.x = 0.9 * M.g.x + 0.1 * g.x; M.g.y = 0.9 * M.g.y + 0.1 * g.y; M.g.z = 0.9 * M.g.z + 0.1 * g.z;
    m = Math.hypot(g.x - M.g.x, g.y - M.g.y, g.z - M.g.z);
  }
  const t = e.timeStamp > 0 ? e.timeStamp : performance.now();
  if (M.on) { M.samples.push({ t, m }); if (M.samples.length > 3000) M.samples.shift(); }
  if (M.live) M.live(m);
}
async function motionPermission() {
  // iPhone は、ボタンを押したときに許可を求める必要がある
  if (typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function") {
    try { const r = await DeviceMotionEvent.requestPermission(); if (r !== "granted") return false; } catch (e) { return false; }
  }
  if (!M.listening) { window.addEventListener("devicemotion", onMotion); M.listening = true; }
  return true;
}

/* ---------- 画面スリープ防止 ---------- */
let wake = null;
async function keepAwake(on) {
  try {
    if (on && "wakeLock" in navigator && !wake) { wake = await navigator.wakeLock.request("screen"); wake.addEventListener("release", () => { wake = null; }); }
    if (!on && wake) { await wake.release(); wake = null; }
  } catch (e) {}
}

/* ---------- 計測の流れ ---------- */
let run = null; // { ctl: AbortController }
function setState(state, text, sub) {
  document.body.dataset.state = state;
  $("#state").textContent = text;
  if (sub != null) $("#sub").textContent = sub;
}
async function startRun() {
  const permP = motionPermission(); // 押した直後に許可を求める
  if (!audioInit()) { toast("このブラウザでは音を鳴らせません"); return; }
  // iPhone：読み上げはボタンを押した流れの中で一度鳴らしておくと、あとで声が出る
  if ("speechSynthesis" in window && CFG.voice !== "beep") { const u = new SpeechSynthesisUtterance(" "); u.volume = 0; speechSynthesis.speak(u); }
  const ok = await permP;
  if (!ok) { toast("動きのセンサを使えません。iPhoneは「設定」→「アプリ」→「Safari」→「モーションと画面の向きのアクセス」をオンにしてください"); return; }
  stopTest();
  const ctl = new AbortController(), sig = ctl.signal;
  run = { ctl };
  $("#startBtn").disabled = true; $("#stopBtn").disabled = false;
  document.body.classList.add("running");
  keepAwake(true);
  $("#rt").textContent = "—";
  try {
    // 準備の待ち（残り秒を表示）
    for (let s = CFG.prep; s > 0; s--) { setState("prep", "準備", `あと ${s} 秒で「${CFG.voice === "en" ? "On your marks" : "位置について"}」`); await sleep(1000, sig); }
    setState("marks", CFG.voice === "en" ? "On your marks" : "位置について", "ブロックについてください");
    await say(0, sig);
    await sleep(CFG.marks * 1000, sig);
    setState("set", CFG.voice === "en" ? "Set" : "用意", "動かずに号砲を待ちます");
    M.samples = []; M.g = null; M.on = true; // 用意から記録する
    await say(1, sig);
    const hold = CFG.holdMin + Math.random() * (CFG.holdMax - CFG.holdMin);
    const at = A.ctx.currentTime + hold;
    playGun(at);
    // 号砲の直前に、音の時計と画面の時計の対応を取り直す（ずれを小さくするため）
    await sleep(Math.max(0, hold * 1000 - 150), sig);
    const gun = audioToPerf(at);
    await sleep(150, sig);
    setState("go", "計測中", "");
    await sleep(1500, sig);
    M.on = false;
    finishRun(gun);
  } catch (e) {
    M.on = false;
    setState("idle", "中止しました", "スタートを押すと、もう一度始めます");
  } finally {
    run = null;
    $("#startBtn").disabled = false; $("#stopBtn").disabled = true;
    document.body.classList.remove("running");
    keepAwake(false);
  }
}
function finishRun(gun) {
  const r = detectOnset(M.samples, gun, CFG.sens);
  drawWave(M.samples, gun, r);
  if (!r.ok) {
    setState("none", "検出できませんでした", r.reason === "few" ? "センサの値が届いていません。置き方とセンサの許可を確かめてください" : "動き出しが見つかりませんでした。感度を「高い」にしてみてください");
    addHist({ rt: null, kind: "none" });
    return;
  }
  const rt = r.rt + CFG.offset;
  const j = judge(rt);
  $("#rt").textContent = j === "before" ? "フライング" : fmtRt(rt);
  if (j === "ok") setState("ok", "反応時間", (r.shaky ? "用意の姿勢で少し揺れていました。" : "") + "号砲から動き出しまでの時間（秒）です");
  else setState("fs", "フライング", j === "before" ? "号砲より前に動きました" : `号砲から ${fmtRt(rt)} 秒（0.100秒未満）で動きました`);
  if (j === "false") $("#rt").textContent = fmtRt(rt);
  addHist({ rt: Math.round(rt), kind: j });
}

/* ---------- 記録 ---------- */
function getHist() { const h = lsGet(LS_HIST, []); return Array.isArray(h) ? h.filter((x) => x && typeof x.at === "number" && ["ok", "false", "before", "none"].includes(x.kind)).slice(-500) : []; }
function addHist(x) { const h = getHist(); h.push({ at: Date.now(), rt: x.rt, kind: x.kind, sens: CFG.sens }); lsSet(LS_HIST, h.slice(-500)); renderHist(); }
let clearPending = false;
function renderHist() {
  const h = getHist();
  const ok = h.filter((x) => x.kind === "ok" && typeof x.rt === "number");
  const last = ok.slice(-10);
  $("#sAvg").textContent = last.length ? fmtRt(last.reduce((a, x) => a + x.rt, 0) / last.length) : "—";
  $("#sBest").textContent = ok.length ? fmtRt(Math.min.apply(null, ok.map((x) => x.rt))) : "—";
  $("#sFs").textContent = h.filter((x) => x.kind === "false" || x.kind === "before").length;
  const label = { ok: "", false: "フライング", before: "フライング（号砲前）", none: "検出できず" };
  $("#history").innerHTML = h.slice(-30).reverse().map((x) => {
    const d = new Date(x.at);
    const when = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const val = typeof x.rt === "number" && x.kind !== "before" ? fmtRt(x.rt) : "—";
    return `<div class="item ${x.kind}"><span class="hint">${when}</span><span class="num v">${val}</span><span class="tag">${label[x.kind]}</span></div>`;
  }).join("") || `<p class="hint">まだ記録がありません。</p>`;
  $("#clearBtn").textContent = clearPending ? "本当に消す" : "記録をすべて消す";
}

/* ---------- グラフ ---------- */
function drawWave(samples, gun, r) {
  const cv = $("#wave"), c = cv.getContext("2d");
  const W = cv.width, H = cv.height, pad = 28;
  const from = gun - 800, to = gun + 900;
  const pts = samples.filter((x) => x.t >= from && x.t <= to);
  $("#waveCard").hidden = false;
  c.clearRect(0, 0, W, H);
  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue("--muted").trim() || "#93a1b1";
  const maxM = Math.max(1, r && r.th ? r.th * 1.6 : 1, ...pts.map((x) => x.m));
  const X = (t) => pad + ((t - from) / (to - from)) * (W - pad * 2);
  const Y = (m) => H - pad - (m / maxM) * (H - pad * 2);
  c.strokeStyle = "rgba(147,161,177,.25)"; c.lineWidth = 1;
  for (let t = -800; t <= 900; t += 200) { c.beginPath(); c.moveTo(X(gun + t), pad / 2); c.lineTo(X(gun + t), H - pad); c.stroke(); }
  c.fillStyle = ink; c.font = "12px sans-serif"; c.textAlign = "center";
  for (let t = -800; t <= 800; t += 400) c.fillText((t / 1000).toFixed(1) + "秒", X(gun + t), H - 8);
  if (r && r.th) { c.strokeStyle = "rgba(201,144,42,.9)"; c.setLineDash([5, 4]); c.beginPath(); c.moveTo(pad, Y(r.th)); c.lineTo(W - pad, Y(r.th)); c.stroke(); c.setLineDash([]); }
  c.strokeStyle = "#e9eef4"; c.lineWidth = 2; c.beginPath();
  pts.forEach((x, i) => { if (i) c.lineTo(X(x.t), Y(x.m)); else c.moveTo(X(x.t), Y(x.m)); });
  c.stroke();
  c.strokeStyle = "#e5483c"; c.lineWidth = 2; c.beginPath(); c.moveTo(X(gun), pad / 2); c.lineTo(X(gun), H - pad); c.stroke();
  if (r && r.ok) { c.strokeStyle = "#5d93ef"; c.beginPath(); c.moveTo(X(r.onset), pad / 2); c.lineTo(X(r.onset), H - pad); c.stroke(); }
  const rate = pts.length > 1 ? Math.round((pts.length - 1) / ((pts[pts.length - 1].t - pts[0].t) / 1000)) : 0;
  $("#waveNote").textContent = `点線が「動いた」とみなす高さです。センサの値は1秒に約${rate}回届いています。`;
}

/* ---------- 動きのテスト ---------- */
let testOn = false;
async function startTest() {
  const ok = await motionPermission();
  if (!ok) { toast("動きのセンサを使えません。iPhoneは「設定」→「アプリ」→「Safari」→「モーションと画面の向きのアクセス」をオンにしてください"); return; }
  testOn = true;
  $("#meterBox").hidden = false; $("#testBtn").textContent = "テストを終える";
  const hist = [];
  M.live = (m) => {
    hist.push(m); if (hist.length > 60) hist.shift();
    const base = hist.slice(0, Math.max(5, hist.length - 10));
    const mean = base.reduce((a, b) => a + b, 0) / base.length;
    const sd = Math.sqrt(base.reduce((a, b) => a + (b - mean) * (b - mean), 0) / base.length);
    const s = SENS[CFG.sens], th = mean + Math.max(s.k * sd, s.min), scale = th * 2;
    $("#meter").style.width = Math.min(100, (m / scale) * 100) + "%";
    $("#meterTh").style.left = Math.min(100, (th / scale) * 100) + "%";
    $("#meter").classList.toggle("hit", m > th);
  };
}
function stopTest() { testOn = false; M.live = null; $("#meterBox").hidden = true; $("#testBtn").textContent = "動きのテスト"; }

/* ---------- 設定画面 ---------- */
function fillForm() {
  Object.keys(LIM).forEach((k) => { $("#" + k).value = LIM[k][2] ? CFG[k].toFixed(LIM[k][2]) : String(CFG[k]); });
  $$("#voice .chip").forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.v === CFG.voice)));
  $$("#sens .chip").forEach((c) => c.setAttribute("aria-pressed", String(c.dataset.v === CFG.sens)));
  $("#volume").value = CFG.volume;
}
function setVal(k, v) {
  CFG[k] = clampN(v, LIM[k]);
  if (k === "holdMin" && CFG.holdMax < CFG.holdMin) CFG.holdMax = CFG.holdMin;
  if (k === "holdMax" && CFG.holdMin > CFG.holdMax) CFG.holdMin = CFG.holdMax;
  saveCfg(); fillForm();
}
function build() {
  $$("[data-k]").forEach((b) => b.addEventListener("click", () => setVal(b.dataset.k, CFG[b.dataset.k] + Number(b.dataset.d))));
  Object.keys(LIM).forEach((k) => $("#" + k).addEventListener("change", (e) => setVal(k, String(e.target.value).replace(/[０-９．－]/g, (c) => ({ "．": ".", "－": "-" }[c] || String.fromCharCode(c.charCodeAt(0) - 0xfee0))))));
  $("#voice").addEventListener("click", (e) => { const b = e.target.closest(".chip"); if (b) { CFG.voice = b.dataset.v; saveCfg(); fillForm(); } });
  $("#sens").addEventListener("click", (e) => { const b = e.target.closest(".chip"); if (b) { CFG.sens = b.dataset.v; saveCfg(); fillForm(); } });
  $("#volume").addEventListener("input", (e) => { CFG.volume = clampN(e.target.value, [0, 100, 0]); if (A.gain) A.gain.gain.value = CFG.volume / 100; saveCfg(); });
  $("#soundBtn").addEventListener("click", () => { if (audioInit()) playGun(A.ctx.currentTime + 0.05); });
  $("#testBtn").addEventListener("click", () => (testOn ? stopTest() : startTest()));
  $("#startBtn").addEventListener("click", startRun);
  $("#stopBtn").addEventListener("click", () => { if (run) run.ctl.abort(); });
  $("#clearBtn").addEventListener("click", () => {
    if (!clearPending) { clearPending = true; renderHist(); setTimeout(() => { clearPending = false; renderHist(); }, 4000); return; }
    clearPending = false; lsSet(LS_HIST, []); renderHist(); toast("記録を消しました");
  });
}
build();
fillForm();
renderHist();
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
