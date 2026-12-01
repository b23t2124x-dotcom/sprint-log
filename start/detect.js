"use strict";
/*
 * 動き出しの検出（画面やセンサに依存しない計算だけ。テストしやすいように分けている）
 * samples: [{ t: ミリ秒, m: 加速度の大きさ(m/s²) }]（時刻順）
 * gun: 号砲がスピーカーから出た時刻（同じ時計のミリ秒）
 * 号砲の少し前の静かな区間を「ふだんの揺れ」として、それより十分大きい揺れが続いた最初の時刻を動き出しとする。
 * センサの値は1/60秒ごとにしか来ないので、しきい値を越えた瞬間は前後の値から直線で補って求める。
 */
const SENS = {
  low: { k: 8, min: 0.6 },
  mid: { k: 6, min: 0.3 },
  high: { k: 4, min: 0.15 },
};
function detectOnset(samples, gun, sensKey, opts) {
  const o = Object.assign({ baseFrom: -700, baseTo: -120, searchFrom: -700, searchTo: 1500 }, opts || {});
  const s = SENS[sensKey] || SENS.mid;
  const base = samples.filter((x) => x.t >= gun + o.baseFrom && x.t <= gun + o.baseTo).map((x) => x.m);
  if (base.length < 5) return { ok: false, reason: "few" }; // 静かな区間のデータが足りない
  // 中央値と、中央値からのずれ（MAD）を使う。静かな区間の一部で動いていても、ふだんの揺れを正しく見積もれる
  const med = (arr) => { const v = arr.slice().sort((x, y) => x - y), n = v.length; return n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2; };
  const mean = med(base);
  const sd = 1.4826 * med(base.map((v) => Math.abs(v - mean)));
  const th = mean + Math.max(s.k * sd, s.min);
  const shaky = sd > s.min; // 用意の姿勢で揺れが大きい
  // 号砲の0.7秒前から探す（それより前の、用意で腰を上げる動きは見ない）
  const idx = samples.findIndex((x, i) => i > 0 && x.t >= gun + o.searchFrom && x.t <= gun + o.searchTo &&
    x.m > th && (samples[i + 1] ? samples[i + 1].m > th * 0.7 : true));
  if (idx < 0) return { ok: false, reason: "none", th, mean, sd, shaky };
  const a = samples[idx - 1], b = samples[idx];
  const f = b.m === a.m ? 1 : Math.min(1, Math.max(0, (th - a.m) / (b.m - a.m)));
  const onset = a.t + f * (b.t - a.t);
  return { ok: true, onset, rt: onset - gun, th, mean, sd, shaky };
}
// 反応時間（ミリ秒）の判定
function judge(rtMs) {
  if (rtMs < 0) return "before"; // 号砲より前
  if (rtMs < 100) return "false"; // 0.100秒未満はフライング
  return "ok";
}
if (typeof module !== "undefined") module.exports = { detectOnset, judge, SENS };
