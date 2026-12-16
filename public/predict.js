'use strict';

/*
 * Colour tool logic. Shared by the server (require) and the browser (window.NVRLPredict).
 * Merged 11-model engine (AMBITIOUS statistical + IRISH structural):
 *   Statistical: Recency, Long-run, Context, Markov, Positional, Pattern,
 *                Hot streak, Anti-repeat, Cold/due
 *   Structural:  Irish Pair-rule, Irish Any-slot
 * Each model gives a probability for the six colours. The models are blended with
 * weights learned from the saved roll history (exponential weights by log-loss).
 * The blend is still a guess on a fair roll: each colour stays 1 in 6.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NVRLPredict = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];
  const NC = 6;
  const MAX_ROWS = 80;
  const TRAIN_STEPS = 12;
  const WARMUP = 10;
  const ETA = 0.45;
  const SHARE = 0.03;

  function zeros() { return [0, 0, 0, 0, 0, 0]; }
  function filled(x) { return [x, x, x, x, x, x]; }
  function normalize(v) {
    let s = 0;
    for (let i = 0; i < NC; i += 1) s += v[i];
    if (s <= 0) return filled(1 / NC);
    return v.map((x) => x / s);
  }
  function countsOf(roll) {
    const c = zeros();
    for (const v of roll) c[v] += 1;
    return c;
  }
  function argmax(v) {
    let best = -Infinity;
    let bi = 0;
    for (let i = 0; i < NC; i += 1) if (v[i] > best) { best = v[i]; bi = i; }
    return bi;
  }

  function validRows(history) {
    const rows = [];
    if (!Array.isArray(history)) return rows;
    for (const item of history) {
      const row = item && Array.isArray(item.row) ? item.row : null;
      if (!row || row.length !== 4) continue;
      let ok = true;
      for (const v of row) if (!Number.isInteger(v) || v < 0 || v >= NC) { ok = false; break; }
      if (ok) rows.push(row);
    }
    return rows.slice(-MAX_ROWS);
  }

  /* ---------------- statistical models (AMBITIOUS) ---------------- */

  const STAT_MODELS = [
    { key: 'recency', label: 'Recency', fn: (ctx) => {
      if (ctx.ns === 0) return filled(1 / NC);
      const v = filled(1);
      const half = 24;
      for (let i = ctx.ns; i >= Math.max(1, ctx.ns - 160); i -= 1) {
        const age = ctx.ns - i;
        v[ctx.S[i - 1]] += 0.5 ** (age / half);
      }
      return normalize(v);
    } },
    { key: 'longrun', label: 'Long-run', fn: (ctx) => {
      if (ctx.ns === 0) return filled(1 / NC);
      const v = filled(3);
      for (let i = 0; i < ctx.ns; i += 1) v[ctx.S[i]] += 1;
      return normalize(v);
    } },
    { key: 'context', label: 'Context', fn: (ctx) => {
      const S = ctx.S;
      const ns = ctx.ns;
      if (ns < 2) return filled(1 / NC);
      const out = zeros();
      let totalLambda = 0.6;
      for (let i = 0; i < NC; i += 1) out[i] = 0.6 / NC;
      for (let k = 1; k <= Math.min(4, ns - 1); k += 1) {
        const v = filled(0.25);
        let hits = 0;
        const lo = Math.max(k, ns - 400);
        for (let i = ns - 1; i >= lo; i -= 1) {
          let match = true;
          for (let j = 0; j < k; j += 1) {
            if (S[i - j - 1] !== S[ns - j - 1]) { match = false; break; }
          }
          if (match) { const w = 0.997 ** (ns - i); v[S[i]] += w; hits += w; }
        }
        if (hits > 0) {
          const lambda = (k * hits) / (hits + 2);
          const p = normalize(v);
          for (let i = 0; i < NC; i += 1) out[i] += lambda * p[i];
          totalLambda += lambda;
        }
      }
      for (let i = 0; i < NC; i += 1) out[i] /= totalLambda;
      return out;
    } },
    { key: 'markov', label: 'Markov', fn: (ctx) => {
      const C = ctx.C;
      const n = ctx.n;
      if (n < 2) return filled(1 / NC);
      const T = [];
      for (let a = 0; a < NC; a += 1) T[a] = filled(0.5);
      let w = 1;
      for (let k = n - 2; k >= Math.max(0, n - 150); k -= 1) {
        const ca = C[k];
        const cb = C[k + 1];
        for (let a = 0; a < NC; a += 1) {
          if (ca[a] > 0) {
            for (let b = 0; b < NC; b += 1) {
              if (cb[b] > 0) T[a][b] += w * ca[a] * cb[b];
            }
          }
        }
        w *= 0.98;
      }
      const out = zeros();
      const last = C[n - 1];
      for (let a = 0; a < NC; a += 1) {
        if (last[a] > 0) {
          const row = normalize(T[a]);
          for (let b = 0; b < NC; b += 1) out[b] += last[a] * row[b];
        }
      }
      return normalize(out);
    } },
    { key: 'positional', label: 'Positional', fn: (ctx) => {
      const R = ctx.R;
      const n = ctx.n;
      if (n < 2) return filled(1 / NC);
      const T = [];
      for (let d = 0; d < 4; d += 1) {
        T[d] = [];
        for (let a = 0; a < NC; a += 1) T[d][a] = filled(0.5);
      }
      let w = 1;
      for (let k = n - 2; k >= Math.max(0, n - 150); k -= 1) {
        for (let d = 0; d < 4; d += 1) T[d][R[k][d]][R[k + 1][d]] += w;
        w *= 0.98;
      }
      const out = zeros();
      for (let d = 0; d < 4; d += 1) {
        const row = normalize(T[d][R[n - 1][d]]);
        for (let b = 0; b < NC; b += 1) out[b] += row[b] / 4;
      }
      return out;
    } },
    { key: 'pattern', label: 'Pattern', fn: (ctx) => {
      const C = ctx.C;
      const n = ctx.n;
      if (n < 3) return filled(1 / NC);
      const v = filled(0.5);
      const last = C[n - 1];
      const prev = C[n - 2];
      for (let j = n - 2; j >= Math.max(0, n - 200); j -= 1) {
        let s1 = 0;
        for (let i = 0; i < NC; i += 1) s1 += Math.min(C[j][i], last[i]);
        let sim = s1 / 4;
        if (j > 0) {
          let s2 = 0;
          for (let i = 0; i < NC; i += 1) s2 += Math.min(C[j - 1][i], prev[i]);
          sim = 0.7 * sim + 0.3 * (s2 / 4);
        }
        const wt = (sim ** 3) * (0.995 ** (n - j));
        if (wt > 0) {
          const nx = C[j + 1];
          for (let i = 0; i < NC; i += 1) v[i] += wt * nx[i];
        }
      }
      return normalize(v);
    } },
    { key: 'hot', label: 'Hot streak', fn: (ctx) => {
      if (ctx.n === 0) return filled(1 / NC);
      const out = zeros();
      const last = ctx.C[ctx.n - 1];
      for (let i = 0; i < NC; i += 1) out[i] = 0.5 * (last[i] / 4) + 0.5 / NC;
      return out;
    } },
    { key: 'anti', label: 'Anti-repeat', fn: (ctx) => {
      if (ctx.n === 0) return filled(1 / NC);
      const v = filled(1);
      const last = ctx.C[ctx.n - 1];
      for (let i = 0; i < NC; i += 1) v[i] = 1 / (1 + 0.6 * last[i]);
      return normalize(v);
    } },
    { key: 'cold', label: 'Cold / due', fn: (ctx) => {
      if (ctx.ns === 0) return filled(1 / NC);
      const unit = 4;
      const v = zeros();
      for (let c = 0; c < NC; c += 1) {
        let gap = ctx.ns;
        for (let i = ctx.ns - 1; i >= 0; i -= 1) {
          if (ctx.S[i] === c) { gap = ctx.ns - i - 1; break; }
        }
        v[c] = 1 + 0.5 * Math.min(gap / unit, 8);
      }
      return normalize(v);
    } },
  ];

  /* ---------------- structural models (IRISH) ---------------- */

  const IRISH_MODELS = [
    { key: 'irish-pair', label: 'Irish Pair-rule', fn: (ctx) => {
      const n = ctx.n;
      if (n === 0) return filled(1 / NC);
      const last = ctx.R[n - 1];
      const counts = zeros();
      for (const c of last) counts[c] += 1;
      let pairColor = -1;
      for (let c = 0; c < NC; c += 1) if (counts[c] === 2) { pairColor = c; break; }
      if (pairColor === -1) return filled(1 / NC);
      const v = zeros();
      for (let c = 0; c < NC; c += 1) if (counts[c] === 0) v[c] = 1;
      if (v.every((x) => x === 0)) return filled(1 / NC);
      return normalize(v);
    } },
    { key: 'irish-any', label: 'Irish Any-slot', fn: (ctx) => {
      if (ctx.n === 0) return filled(1 / NC);
      const v = filled(0.5);
      for (let i = 0; i < ctx.n; i += 1) {
        for (let d = 0; d < 4; d += 1) v[ctx.R[i][d]] += 1;
      }
      return normalize(v);
    } },
  ];

  const MODELS = STAT_MODELS.concat(IRISH_MODELS);
  const NM = MODELS.length;

  function buildContext(rows) {
    const S = [];
    for (const r of rows) for (const c of r) S.push(c);
    return { R: rows, C: rows.map(countsOf), S, n: rows.length, ns: S.length };
  }

  function distsFor(rows) {
    const ctx = buildContext(rows);
    return MODELS.map((m) => m.fn(ctx));
  }

  /* Learn model weights from the roll history: each model predicts one step ahead
   * on the last TRAIN_STEPS rolls, and lower log-loss gets a higher weight. */
  function learnWeights(rows) {
    const logLoss = new Array(NM).fill(0);
    let steps = 0;
    const logU = Math.log(NC);
    const start = Math.max(1, rows.length - TRAIN_STEPS);
    for (let k = start; k < rows.length; k += 1) {
      const ctx = buildContext(rows.slice(0, k));
      const actual = rows[k];
      const share = countsOf(actual).map((x) => x / actual.length);
      for (let m = 0; m < NM; m += 1) {
        const d = MODELS[m].fn(ctx);
        let loss = 0;
        for (let i = 0; i < NC; i += 1) {
          if (share[i] > 0) loss -= share[i] * Math.log(Math.max(d[i], 1e-4));
        }
        logLoss[m] += loss - logU;
      }
      steps += 1;
    }
    const w = new Array(NM).fill(1 / NM);
    if (steps === 0) return w;
    let sum = 0;
    for (let m = 0; m < NM; m += 1) {
      w[m] = Math.exp(-ETA * (logLoss[m] / steps));
      sum += w[m];
    }
    if (!(sum > 0)) return new Array(NM).fill(1 / NM);
    for (let m = 0; m < NM; m += 1) w[m] = (1 - SHARE) * (w[m] / sum) + SHARE / NM;
    return w;
  }

  function blend(dists, weights, n) {
    const p = zeros();
    for (let m = 0; m < NM; m += 1) {
      for (let i = 0; i < NC; i += 1) p[i] += weights[m] * dists[m][i];
    }
    const s = n / (n + WARMUP);
    for (let i = 0; i < NC; i += 1) p[i] = s * p[i] + (1 - s) / NC;
    return normalize(p);
  }

  function pctText(p) {
    return `${(p * 100).toFixed(1)}%`;
  }

  function predictColor(inputs, history) {
    const dice = [];
    for (const v of Array.isArray(inputs) ? inputs : []) {
      const i = COLORS.indexOf(String(v || '').toLowerCase());
      if (i >= 0) dice.push(i);
    }

    const rows = validRows(history);
    const dists = distsFor(rows);
    const weights = learnWeights(rows);
    let p = blend(dists, weights, rows.length);

    const signals = [];
    if (rows.length > 0) {
      const order = weights
        .map((w, i) => ({ i, w }))
        .sort((a, b) => b.w - a.w);
      for (const { i } of order.slice(0, 5)) {
        const m = MODELS[i];
        signals.push({ key: m.key, label: m.label, pick: COLORS[argmax(dists[i])] });
      }
    }

    /* the three picked colours: pair rule boosts the colours not picked */
    if (dice.length === 3) {
      const inCounts = zeros();
      for (const d of dice) inCounts[d] += 1;
      const hasPair = inCounts.some((n) => n >= 2);
      if (hasPair) {
        let q = new Array(NC).fill(0);
        for (let c = 0; c < NC; c += 1) q[c] = inCounts[c] === 0 ? 1 : 0;
        q = normalize(q);
        p = normalize(p.map((x, c) => 0.8 * x + 0.2 * q[c]));
        let best = -1;
        for (let c = 0; c < NC; c += 1) {
          if (inCounts[c] === 0 && (best < 0 || p[c] > p[best])) best = c;
        }
        if (best >= 0) signals.unshift({ key: 'pattern', label: 'Repeat rule', pick: COLORS[best] });
      }
    }

    const pick = argmax(p);
    const pTop = p[pick];
    const confidence = 1 - (1 - pTop) ** 4;
    const agree = signals.filter((s) => s.pick === COLORS[pick]).length;
    const names = signals.filter((s) => s.pick === COLORS[pick]).map((s) => s.label.toLowerCase());

    let rule;
    if (rows.length === 0 && signals.length === 0) {
      rule = 'no roll history yet, so it uses the first colour you picked';
    } else {
      rule = `${agree} of ${signals.length} signals point to ${COLORS[pick]} (${names.join(', ') || 'none agree'})`;
      rule += `; ${pctText(pTop)} per die, ${(confidence * 100).toFixed(1)}% at least once in 4 dice`;
    }

    let guess = pick;
    if (rows.length === 0 && signals.length === 0 && dice.length) guess = dice[0];

    return {
      guess: COLORS[guess],
      rule,
      signals,
      agreement: { agree, total: signals.length },
      probability: p[pick],
      confidence,
      weights: MODELS.map((m, i) => ({ key: m.key, label: m.label, weight: Number(weights[i].toFixed(4)) })),
      chance: 1 / 6,
    };
  }

  return { predictColor, COLORS };
});
