/*
 * NVRL on Cloudflare Workers.
 *
 * - The Worker serves the static pages from the GitHub repo (cached at the edge).
 * - All /api/* requests go to one Durable Object (NvrlStore), which keeps the
 *   whole database in its own SQLite-backed storage and runs the Discord
 *   membership recheck on an alarm. This replaces the old Node server.js.
 *
 * Env vars (Worker settings): ADMIN_EMAIL, ADMIN_PASSWORD, DISCORD_CLIENT_ID,
 * DISCORD_CLIENT_SECRET, DISCORD_GUILD_ID, DISCORD_INVITE, DISCORD_REDIRECT_URI,
 * DISCORD_RECHECK_MS.
 */

const ASSET_BASE = 'https://raw.githubusercontent.com/benzinea77-source/nvrl/main/public/';
const ASSET_PATHS = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/admin': 'admin.html',
  '/admin/': 'admin.html',
  '/admin.html': 'admin.html',
  '/app.js': 'app.js',
  '/predict.js': 'predict.js',
  '/styles.css': 'styles.css',
  '/admin.js': 'admin.js',
  '/admin.css': 'admin.css',
  '/img/favicon.svg': 'img/favicon.svg',
  '/favicon.svg': 'img/favicon.svg',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/* ------------------------------------------------------------------ */
/* colour tool logic (same as public/predict.js)                      */
/* ------------------------------------------------------------------ */

const NVRL_PREDICT = (function () {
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
})();
const COLORS = NVRL_PREDICT.COLORS;
const predictColor = NVRL_PREDICT.predictColor;

/* ------------------------------------------------------------------ */
/* settings from the Worker env                                       */
/* ------------------------------------------------------------------ */

let ADMIN_EMAIL = 'admin@nvrl.io';
let ADMIN_PASSWORD = 'nvrl-admin';
let DISCORD_CLIENT_ID = '1582105791555698810';
let DISCORD_CLIENT_SECRET = '';
let DISCORD_GUILD_ID = '1545177744864706662';
let DISCORD_INVITE = 'https://discord.gg/mKt6MCPyn5';
let DISCORD_REDIRECT = '';
let DISCORD_API = 'https://discord.com/api';
let GATE_ACTIVE = false;
let RECHECK_MS = 15 * 60 * 1000;

function applyEnv(env) {
  const e = env || {};
  ADMIN_EMAIL = String(e.ADMIN_EMAIL || 'admin@nvrl.io').toLowerCase();
  ADMIN_PASSWORD = String(e.ADMIN_PASSWORD || 'nvrl-admin');
  DISCORD_CLIENT_ID = String(e.DISCORD_CLIENT_ID || '1582105791555698810');
  DISCORD_CLIENT_SECRET = String(e.DISCORD_CLIENT_SECRET || '');
  DISCORD_GUILD_ID = String(e.DISCORD_GUILD_ID || '1545177744864706662');
  DISCORD_INVITE = String(e.DISCORD_INVITE || 'https://discord.gg/mKt6MCPyn5');
  DISCORD_REDIRECT = String(e.DISCORD_REDIRECT_URI || '');
  DISCORD_API = String(e.DISCORD_API_BASE || 'https://discord.com/api').replace(/\/+$/, '');
  GATE_ACTIVE = !!DISCORD_CLIENT_SECRET;
  RECHECK_MS = Math.max(1000, Number(e.DISCORD_RECHECK_MS || 15 * 60 * 1000));
}

const SESSION_COOKIE = 'nvrl_sess';
const STATE_COOKIE = 'nvrl_oauth';
const SESSION_TTL = 1000 * 60 * 60 * 24 * 14;
const MAX_ROLLS = 2000;
const MAX_EVENTS = 1200;
const MAX_PREDICTIONS = 500;

/* ------------------------------------------------------------------ */
/* store (held in the Durable Object)                                 */
/* ------------------------------------------------------------------ */

const emptyDb = () => ({
  users: {},
  admins: {},
  sessions: {},
  events: [],
  bans: {},
  rolls: {},
  predictions: {},
  oauthStates: {},
});

let db = null;
let dirty = false;
let pendingCookies = [];

function normalizeDb(saved) {
  const next = Object.assign(emptyDb(), saved || {});
  if (!Array.isArray(next.events)) next.events = [];
  if (!next.bans || typeof next.bans !== 'object') next.bans = {};
  if (!next.rolls || typeof next.rolls !== 'object') next.rolls = {};
  if (!next.admins || typeof next.admins !== 'object') next.admins = {};
  if (!next.predictions || typeof next.predictions !== 'object') next.predictions = {};
  if (!next.oauthStates || typeof next.oauthStates !== 'object') next.oauthStates = {};
  if (!next.sessions || typeof next.sessions !== 'object') next.sessions = {};
  if (!next.users || typeof next.users !== 'object') next.users = {};
  return next;
}

async function ensureDb(storage) {
  if (db) return;
  let saved = null;
  try {
    saved = await storage.get('db');
  } catch {
    saved = null;
  }
  db = normalizeDb(saved);
}

function saveDb() {
  dirty = true;
}

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

const encoder = new TextEncoder();

function toHex(bytes) {
  let out = '';
  for (const b of new Uint8Array(bytes)) out += b.toString(16).padStart(2, '0');
  return out;
}

function fromHex(hex) {
  const clean = String(hex || '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

function newId() {
  return randomHex(12);
}

const PASSWORD_ITERATIONS = 20000;

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: fromHex(salt), iterations: PASSWORD_ITERATIONS, hash: 'SHA-256' },
    key,
    256,
  );
  return toHex(bits);
}

async function passwordOk(password, salt, hash) {
  const candidate = fromHex(await hashPassword(password, salt));
  const stored = fromHex(hash);
  if (!candidate.length || candidate.length !== stored.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i += 1) diff |= candidate[i] ^ stored[i];
  return diff === 0;
}

/* Constant-time compare for short tokens (OAuth state, passwords). */
function sameSecret(a, b) {
  const left = String(a == null ? '' : a);
  const right = String(b == null ? '' : b);
  if (!left.length || left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function addCookie(value) {
  pendingCookies.push(value);
}

function responseHeaders(extra) {
  const headers = new Headers({
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  if (extra) for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return headers;
}

function json(code, body, extra) {
  const headers = responseHeaders(extra);
  headers.set('content-type', 'application/json; charset=utf-8');
  for (const c of pendingCookies) headers.append('set-cookie', c);
  return new Response(JSON.stringify(body), { status: code, headers });
}

function redirect(location, extraCookies = []) {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  for (const c of pendingCookies) headers.append('set-cookie', c);
  for (const c of extraCookies) headers.append('set-cookie', c);
  return new Response(null, { status: 302, headers });
}

async function readBody(request, limit = 64 * 1024) {
  const text = await request.text();
  if (!text) return {};
  if (text.length > limit) throw new Error('body too large');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('bad json');
  }
  return parsed && typeof parsed === 'object' ? parsed : {};
}

function cookiesOf(request) {
  const out = {};
  const raw = request.headers.get('cookie');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function clientIp(request) {
  const cf = request.headers.get('cf-connecting-ip');
  const fwd = request.headers.get('x-forwarded-for');
  let ip = cf || (fwd ? String(fwd).split(',')[0].trim() : '') || '0.0.0.0';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}

function ua(request) {
  return String(request.headers.get('user-agent') || 'unknown').slice(0, 240);
}

/* A browser form post from another site must not pass as our own. */
function foreignOrigin(request, url) {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  try {
    return new URL(origin).host !== url.host;
  } catch {
    return true;
  }
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function emailLooksValid(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 160;
}

function normalizeUsername(value) {
  return String(value || '').trim();
}

function usernameLooksValid(name) {
  return /^[a-zA-Z0-9_.-]{3,20}$/.test(name);
}

function usernameTaken(name, exceptId) {
  const wanted = name.toLowerCase();
  return Object.values(db.users).some((u) => u.id !== exceptId && String(u.username || '').toLowerCase() === wanted);
}

function now() {
  return Date.now();
}

function logEvent(type, request, extra = {}) {
  const entry = {
    id: newId(),
    t: now(),
    type,
    ip: extra.ip || (request ? clientIp(request) : 'system'),
    ua: request ? ua(request) : 'server scheduler',
    email: extra.email || null,
    detail: extra.detail || null,
  };
  db.events.unshift(entry);
  if (db.events.length > MAX_EVENTS) db.events.length = MAX_EVENTS;
  saveDb();
  return entry;
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    bio: user.bio || '',
    accent: user.accent,
    createdAt: user.createdAt,
    lastSeen: user.lastSeen,
    logins: user.logins,
    ip: user.ip,
    banned: !!user.banned,
    discord: user.discord
      ? {
          id: user.discord.id,
          tag: user.discord.tag,
          inGuild: !!user.discord.inGuild,
          checkedAt: user.discord.checkedAt,
          verified: !!(user.discord.accessToken || user.discord.refreshToken),
          needsReauth: !!user.discord.needsReauth,
        }
      : null,
  };
}

function createSession(request, { userId, adminRole, adminEmail, adminId }) {
  const token = randomHex(24);
  db.sessions[token] = {
    userId: userId || null,
    admin: !!adminRole,
    adminRole: adminRole || null,
    adminEmail: adminEmail || null,
    adminId: adminId || null,
    created: now(),
    lastSeen: now(),
    ip: clientIp(request),
    ua: ua(request),
  };
  pruneSessions();
  saveDb();
  const flags = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL / 1000)}`,
  ];
  if (String(request.headers.get('x-forwarded-proto') || '') === 'https' || /^https:/.test(baseUrl(request))) flags.push('Secure');
  addCookie(flags.join('; '));
  return token;
}

function clearSessionCookie() {
  addCookie(`${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function pruneSessions() {
  const cutoff = now() - SESSION_TTL;
  for (const [token, sess] of Object.entries(db.sessions)) {
    if (!sess || sess.created < cutoff) delete db.sessions[token];
  }
}

function sessionOf(request) {
  const token = cookiesOf(request)[SESSION_COOKIE];
  if (!token) return null;
  const sess = db.sessions[token];
  if (!sess) return null;
  if (sess.created < now() - SESSION_TTL) {
    delete db.sessions[token];
    saveDb();
    return null;
  }
  sess.lastSeen = now();
  return { token, sess };
}

function currentUser(request) {
  const found = sessionOf(request);
  if (!found || !found.sess.userId) return null;
  const user = db.users[found.sess.userId];
  if (!user || user.banned) return null;
  return { user, session: found.sess };
}

function currentAdmin(request) {
  const found = sessionOf(request);
  if (!found || !found.sess.admin) return null;
  return {
    token: found.token,
    session: found.sess,
    role: found.sess.adminRole === 'admin' ? 'admin' : 'owner',
    email: found.sess.adminEmail || ADMIN_EMAIL,
    id: found.sess.adminId || null,
  };
}

function adminExists(email) {
  if (email === ADMIN_EMAIL) return { role: 'owner', id: null, email };
  const found = Object.values(db.admins).find((a) => a.email === email);
  return found ? { role: 'admin', id: found.id, email, rec: found } : null;
}

/* ------------------------------------------------------------------ */
/* discord                                                            */
/* ------------------------------------------------------------------ */

function baseUrl(request) {
  try {
    return new URL(request.url).origin;
  } catch {
    return 'http://localhost';
  }
}

function redirectUri(request) {
  return DISCORD_REDIRECT || `${baseUrl(request)}/api/auth/discord/callback`;
}

async function discordGet(pathname, accessToken) {
  const res = await fetch(`${DISCORD_API}${pathname}`, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`Discord returned ${res.status}`);
  return res.json();
}

async function discordTokenRequest(params) {
  const res = await fetch(`${DISCORD_API}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  if (!res.ok) {
    const err = new Error(`Discord token request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function discordExchange(request, code) {
  return discordTokenRequest({
    client_id: DISCORD_CLIENT_ID,
    client_secret: DISCORD_CLIENT_SECRET,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(request),
  });
}

function discordRefresh(refreshToken) {
  return discordTokenRequest({
    client_id: DISCORD_CLIENT_ID,
    client_secret: DISCORD_CLIENT_SECRET,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
}

/* One guild lookup: 404 means the account is not a member of that server. */
async function checkGuild(accessToken) {
  const res = await fetch(`${DISCORD_API}/users/@me/guilds/${encodeURIComponent(DISCORD_GUILD_ID)}`, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 404) return { inGuild: false };
  if (!res.ok) throw new Error(`Discord guild check returned ${res.status}`);
  const guild = await res.json();
  return { inGuild: !!guild && String(guild.id) === String(DISCORD_GUILD_ID) };
}

/* Save the tokens the callback got, so the schedule can check the server later. */
function storeDiscordTokens(user, token) {
  const seconds = Number(token.expires_in || 604800);
  user.discord.accessToken = token.access_token || null;
  if (token.refresh_token) user.discord.refreshToken = token.refresh_token;
  user.discord.expiresAt = now() + seconds * 1000;
  user.discord.needsReauth = false;
}

/* The access token lasts about a week; renew it with the refresh token. */
async function freshAccessToken(user) {
  const d = user.discord;
  if (!d) return null;
  if (d.accessToken && (!d.expiresAt || d.expiresAt - 60000 > now())) return d.accessToken;
  if (!d.refreshToken) return null;
  try {
    const token = await discordRefresh(d.refreshToken);
    storeDiscordTokens(user, token);
    saveDb();
    return d.accessToken;
  } catch (err) {
    if (err.status === 400 || err.status === 401) {
      /* Discord refused the refresh token: the old check is no longer trusted. */
      d.accessToken = null;
      d.refreshToken = null;
      d.expiresAt = null;
      d.needsReauth = true;
      d.inGuild = false;
      saveDb();
      logEvent('discord_check_expired', null, { email: user.email, detail: err.message });
      return null;
    }
    throw err;
  }
}

/* Ask Discord again if this saved member is still in the NVRL server. */
async function recheckUser(user) {
  const d = user.discord;
  if (!d || !(d.accessToken || d.refreshToken)) return null;
  const token = await freshAccessToken(user);
  d.lastRecheck = now();
  if (!token) {
    d.recheckError = 'needs a new Discord sign-in';
    saveDb();
    return null;
  }
  const guild = await checkGuild(token);
  const before = !!d.inGuild;
  d.inGuild = guild.inGuild;
  d.checkedAt = now();
  d.recheckError = null;
  saveDb();
  if (before !== d.inGuild) {
    logEvent(d.inGuild ? 'discord_rejoined_server' : 'discord_left_server', null, {
      email: user.email,
      detail: d.inGuild ? 'tool opened again' : 'tool locked again',
    });
  }
  return { before, after: d.inGuild };
}

async function recheckAll() {
  const targets = Object.values(db.users)
    .filter((u) => u.discord && (u.discord.accessToken || u.discord.refreshToken))
    .slice(0, 20);
  for (const user of targets) {
    try {
      await recheckUser(user);
    } catch (err) {
      user.discord.lastRecheck = now();
      user.discord.recheckError = String(err.message || err).slice(0, 120);
      saveDb();
    }
    /* Stay well under the Discord rate limit. */
    await new Promise((r) => setTimeout(r, 250));
  }
}

function findUserByDiscord(discordId) {
  return Object.values(db.users).find((u) => u.discord && u.discord.id === discordId) || null;
}

/* ------------------------------------------------------------------ */
/* rate limiting                                                      */
/* ------------------------------------------------------------------ */

const limits = new Map();

function rateLimited(request, key, max, windowMs) {
  const ip = clientIp(request);
  const bucketKey = `${key}:${ip}`;
  const t = now();
  const bucket = limits.get(bucketKey);
  if (!bucket || bucket.reset < t) {
    limits.set(bucketKey, { count: 1, reset: t + windowMs });
    return false;
  }
  bucket.count += 1;
  return bucket.count > max;
}

/* ------------------------------------------------------------------ */
/* api                                                                */
/* ------------------------------------------------------------------ */

async function handleApi(request, url) {
  const route = `${request.method} ${url.pathname}`;
  const ip = clientIp(request);

  if (db.bans[ip]) {
    logEvent('blocked_banned_ip', request, { detail: url.pathname });
    return json(403, { error: 'This IP address is blocked.' });
  }

  /* A POST or DELETE must come from our own page, not from another site. */
  if (request.method !== 'GET' && foreignOrigin(request, url)) {
    logEvent('blocked_foreign_origin', request, { detail: url.pathname });
    return json(403, { error: 'Request refused.' });
  }

  if (!url.pathname.startsWith('/api/auth/discord/') && rateLimited(request, 'api', 240, 60 * 1000)) {
    logEvent('rate_limit', request, { detail: url.pathname });
    return json(429, { error: 'Too many requests. Wait one minute.' });
  }

  /* ---------------- discord oauth ---------------- */

  if (route === 'GET /api/auth/discord/start') {
    if (!DISCORD_CLIENT_SECRET) {
      return redirect('/?discord=unconfigured');
    }
    if (rateLimited(request, 'discord_start', 20, 5 * 60 * 1000)) {
      logEvent('rate_limit_discord_start', request);
      return redirect('/?discord=error');
    }
    const state = randomHex(16);
    db.oauthStates[state] = { t: now(), ip };
    for (const [key, value] of Object.entries(db.oauthStates)) {
      if (value.t < now() - 10 * 60 * 1000) delete db.oauthStates[key];
    }
    saveDb();
    const params = new URLSearchParams({
      client_id: DISCORD_CLIENT_ID,
      redirect_uri: redirectUri(request),
      response_type: 'code',
      scope: 'identify guilds',
      state,
      prompt: 'consent',
    });
    return redirect(`https://discord.com/oauth2/authorize?${params.toString()}`, [
      `${STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure`,
    ]);
  }

  if (route === 'GET /api/auth/discord/callback') {
    const state = url.searchParams.get('state') || '';
    const cookieState = cookiesOf(request)[STATE_COOKIE] || '';
    const code = url.searchParams.get('code') || '';
    /* The state must match both the one-time record and this browser's cookie. */
    const stored = state ? db.oauthStates[state] : null;
    if (state && db.oauthStates[state]) {
      delete db.oauthStates[state];
      saveDb();
    }
    const clearState = `${STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`;
    if (!stored || !code || !sameSecret(state, cookieState) || stored.ip !== ip) {
      logEvent('discord_bad_state', request, {
        detail: !cookieState ? 'no state cookie' : !stored ? 'unknown state' : stored.ip !== ip ? 'other ip' : 'state mismatch',
      });
      return redirect('/?discord=error', [clearState]);
    }

    try {
      const token = await discordExchange(request, code);
      const me = await discordGet('/users/@me', token.access_token);
      const guild = await checkGuild(token.access_token);
      const tag = me.discriminator && me.discriminator !== '0' ? `${me.username}#${me.discriminator}` : me.username;

      let user = findUserByDiscord(me.id);
      if (!user) {
        /* Link by mailbox only when Discord says the address is verified. */
        const email = normalizeEmail(me.email || `discord-${me.id}@nvrl.local`);
        user = me.email && me.verified
          ? Object.values(db.users).find((u) => u.email === email) || null
          : null;
        if (!user) {
          let username = normalizeUsername(me.username || 'member').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 20);
          if (username.length < 3) username = `member${String(me.id).slice(-5)}`;
          while (usernameTaken(username)) username = `${username.slice(0, 15)}${Math.floor(Math.random() * 9000 + 1000)}`;
          const salt = randomHex(16);
          const id = newId();
          db.users[id] = {
            id,
            email,
            username,
            bio: '',
            salt,
            hash: await hashPassword(randomHex(24), salt),
            accent: 'red',
            createdAt: now(),
            lastSeen: now(),
            lastLogin: now(),
            logins: 1,
            ip,
            ua: ua(request),
            banned: false,
          };
          db.rolls[id] = [];
          user = db.users[id];
        }
      }

      if (user.banned) {
        logEvent('login_blocked', request, { email: user.email, detail: 'discord login on blocked account' });
        return redirect('/?discord=blocked', [clearState]);
      }

      user.discord = { id: String(me.id), tag, inGuild: guild.inGuild, checkedAt: now() };
      storeDiscordTokens(user, token);
      user.lastLogin = now();
      user.lastSeen = now();
      user.logins = (user.logins || 0) + 1;
      user.ip = ip;
      user.ua = ua(request);
      if (!db.rolls[user.id]) db.rolls[user.id] = [];
      createSession(request, { userId: user.id });
      saveDb();
      logEvent(guild.inGuild ? 'discord_login_member' : 'discord_login_outsider', request, {
        email: user.email,
        detail: `${tag} · ${guild.inGuild ? 'in server' : 'not in server'}`,
      });
      return redirect(guild.inGuild ? '/?discord=member' : '/?discord=notmember', [clearState]);
    } catch (err) {
      logEvent('discord_login_failed', request, { detail: String(err.message || err).slice(0, 120) });
      return redirect('/?discord=error', [clearState]);
    }
  }

  /* Ask Discord again right now, for a user who presses "check again". */
  if (route === 'POST /api/auth/discord/recheck') {
    const ctx = currentUser(request);
    if (!ctx) return json(401, { error: 'Sign in with Discord first.' });
    if (!ctx.user.discord) return json(400, { error: 'Link Discord to this account first.' });
    if (rateLimited(request, 'discord_recheck', 10, 5 * 60 * 1000)) {
      return json(429, { error: 'Wait a few minutes before the next check.' });
    }
    try {
      await recheckUser(ctx.user);
    } catch (err) {
      logEvent('discord_recheck_failed', request, { email: ctx.user.email, detail: String(err.message || err).slice(0, 120) });
      return json(502, { error: 'Discord did not answer. Try again later.', gate: gateFor(ctx.user) });
    }
    saveDb();
    return json(200, {
      gate: gateFor(ctx.user),
      checkedAt: ctx.user.discord.checkedAt || null,
      note: 'The site checks the server again every few minutes. You can also press this button.',
    });
  }

  /* ---------------- auth ---------------- */

  if (route === 'POST /api/auth/register') {
    if (rateLimited(request, 'auth', 12, 5 * 60 * 1000)) {
      logEvent('rate_limit_auth', request, { detail: 'register' });
      return json(429, { error: 'Too many attempts. Wait five minutes.' });
    }
    const body = await readBody(request);
    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    const username = normalizeUsername(body.username);
    if (!emailLooksValid(email)) return json(400, { error: 'Enter a valid email.' });
    if (password.length < 8) return json(400, { error: 'Password needs 8 or more characters.' });
    if (!usernameLooksValid(username)) {
      return json(400, { error: 'Username: 3 to 20 letters, numbers, dot, dash or underscore.' });
    }
    if (usernameTaken(username)) return json(409, { error: 'That username is taken.' });
    if (Object.values(db.users).some((u) => u.email === email)) {
      logEvent('register_duplicate', request, { email });
      return json(409, { error: 'This email already has an account.' });
    }
    const salt = randomHex(16);
    const id = newId();
    db.users[id] = {
      id,
      email,
      username,
      bio: '',
      salt,
      hash: await hashPassword(password, salt),
      accent: 'red',
      createdAt: now(),
      lastSeen: now(),
      lastLogin: now(),
      logins: 1,
      ip,
      ua: ua(request),
      banned: false,
    };
    db.rolls[id] = [];
    createSession(request, { userId: id });
    logEvent('register', request, { email, detail: username });
    return json(200, { user: publicUser(db.users[id]), gate: gateFor(db.users[id]) });
  }

  if (route === 'POST /api/auth/login') {
    if (rateLimited(request, 'auth', 12, 5 * 60 * 1000)) {
      logEvent('rate_limit_auth', request, { detail: 'login' });
      return json(429, { error: 'Too many attempts. Wait five minutes.' });
    }
    const body = await readBody(request);
    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    const user = Object.values(db.users).find((u) => u.email === email);
    if (!user || !(await passwordOk(password, user.salt, user.hash))) {
      logEvent('login_failed', request, { email, detail: 'bad credentials' });
      return json(401, { error: 'Wrong email or password.' });
    }
    if (user.banned) {
      logEvent('login_blocked', request, { email });
      return json(403, { error: 'This account is blocked.' });
    }
    user.lastLogin = now();
    user.lastSeen = now();
    user.logins = (user.logins || 0) + 1;
    user.ip = ip;
    user.ua = ua(request);
    if (!db.rolls[user.id]) db.rolls[user.id] = [];
    createSession(request, { userId: user.id });
    logEvent('login', request, { email });
    return json(200, { user: publicUser(user), gate: gateFor(user) });
  }

  if (route === 'POST /api/auth/logout') {
    const token = cookiesOf(request)[SESSION_COOKIE];
    const found = token ? db.sessions[token] : null;
    if (found && found.userId && db.users[found.userId]) {
      logEvent('logout', request, { email: db.users[found.userId].email });
    }
    if (token) delete db.sessions[token];
    saveDb();
    clearSessionCookie();
    return json(200, { ok: true });
  }

  if (route === 'GET /api/me') {
    const ctx = currentUser(request);
    if (!ctx) {
      return json(200, {
        user: null,
        gate: { active: GATE_ACTIVE, open: !GATE_ACTIVE, reason: GATE_ACTIVE ? 'discord' : null },
        discordInvite: DISCORD_INVITE,
        discordConfigured: !!DISCORD_CLIENT_SECRET,
      });
    }
    ctx.user.lastSeen = now();
    ctx.user.ip = ip;
    saveDb();
    return json(200, {
      user: publicUser(ctx.user),
      session: { ip, ua: ua(request), since: ctx.session.created },
      rolls: db.rolls[ctx.user.id] || [],
      predictions: db.predictions[ctx.user.id] || [],
      gate: gateFor(ctx.user),
      discordInvite: DISCORD_INVITE,
      discordConfigured: !!DISCORD_CLIENT_SECRET,
    });
  }

  /* ---------------- rolls + profile ---------------- */

  if (route === 'GET /api/rolls') {
    const ctx = currentUser(request);
    if (!ctx) return json(401, { error: 'Sign in first.' });
    return json(200, { rolls: db.rolls[ctx.user.id] || [] });
  }

  if (route === 'POST /api/rolls') {
    const ctx = currentUser(request);
    if (!ctx) return json(401, { error: 'Sign in first.' });
    const body = await readBody(request);
    const row = Array.isArray(body.row) ? body.row : null;
    const kind = body.kind === 'shift' ? 'shift' : 'roll';
    if (!row || row.length !== 4) return json(400, { error: 'A roll needs four dice.' });
    for (const v of row) {
      if (!Number.isInteger(v) || v < 0 || v > 5) {
        return json(400, { error: 'Dice colors must be 0 to 5.' });
      }
    }
    const list = db.rolls[ctx.user.id] || (db.rolls[ctx.user.id] = []);
    list.push({ t: now(), row, kind });
    if (list.length > MAX_ROLLS) list.splice(0, list.length - MAX_ROLLS);
    saveDb();
    return json(200, { rolls: list });
  }

  if (route === 'POST /api/rolls/undo') {
    const ctx = currentUser(request);
    if (!ctx) return json(401, { error: 'Sign in first.' });
    const list = db.rolls[ctx.user.id] || [];
    list.pop();
    saveDb();
    return json(200, { rolls: list });
  }

  if (route === 'DELETE /api/rolls') {
    const ctx = currentUser(request);
    if (!ctx) return json(401, { error: 'Sign in first.' });
    db.rolls[ctx.user.id] = [];
    saveDb();
    logEvent('history_cleared', request, { email: ctx.user.email });
    return json(200, { rolls: [] });
  }

  if (route === 'POST /api/profile') {
    const ctx = currentUser(request);
    if (!ctx) return json(401, { error: 'Sign in first.' });
    const body = await readBody(request);
    const username = normalizeUsername(body.username ?? ctx.user.username);
    const bio = String(body.bio ?? ctx.user.bio ?? '').trim().slice(0, 160);
    const accent = ['red', 'chrome', 'crimson', 'steel'].includes(body.accent) ? body.accent : ctx.user.accent;
    if (!usernameLooksValid(username)) {
      return json(400, { error: 'Username: 3 to 20 letters, numbers, dot, dash or underscore.' });
    }
    if (usernameTaken(username, ctx.user.id)) return json(409, { error: 'That username is taken.' });
    ctx.user.username = username;
    ctx.user.bio = bio;
    ctx.user.accent = accent;
    saveDb();
    return json(200, { user: publicUser(ctx.user) });
  }

  /* ---------------- prediction tool ---------------- */

  if (route === 'POST /api/predict') {
    const ctx = currentUser(request);
    if (!ctx) return json(401, { error: 'Sign in to use the tool.' });
    const gate = gateFor(ctx.user);
    if (!gate.open) {
      return json(403, { error: gate.message, gate });
    }
    if (rateLimited(request, 'predict', 90, 60 * 1000)) {
      logEvent('rate_limit_predict', request, { email: ctx.user.email });
      return json(429, { error: 'Slow down. Wait one minute.' });
    }
    const body = await readBody(request);
    const raw = Array.isArray(body.dice) ? body.dice : [];
    if (raw.length !== 3) return json(400, { error: 'Pick three colors.' });
    const inputs = [];
    for (const value of raw) {
      const color = String(value || '').toLowerCase();
      if (!COLORS.includes(color)) return json(400, { error: 'Pick three colors.' });
      inputs.push(color);
    }
    const history = db.rolls[ctx.user.id] || [];
    const result = predictColor(inputs, history);
    const list = db.predictions[ctx.user.id] || (db.predictions[ctx.user.id] = []);
    list.push({ t: now(), dice: inputs, guess: result.guess, rule: result.rule });
    if (list.length > MAX_PREDICTIONS) list.splice(0, list.length - MAX_PREDICTIONS);
    saveDb();
    logEvent('predict', request, { email: ctx.user.email, detail: `${inputs.join(',')} → ${result.guess}` });
    return json(200, {
      guess: result.guess,
      rule: result.rule,
      signals: result.signals,
      agreement: result.agreement,
      used: list.length,
      predictions: list,
      chance: 1 / 6,
    });
  }

  if (route === 'GET /api/predictions') {
    const ctx = currentUser(request);
    if (!ctx) return json(401, { error: 'Sign in first.' });
    return json(200, { predictions: db.predictions[ctx.user.id] || [] });
  }

  if (route === 'DELETE /api/predictions') {
    const ctx = currentUser(request);
    if (!ctx) return json(401, { error: 'Sign in first.' });
    db.predictions[ctx.user.id] = [];
    saveDb();
    return json(200, { predictions: [] });
  }

  /* ---------------- admin ---------------- */

  if (route === 'POST /api/admin/login') {
    if (rateLimited(request, 'admin_auth', 8, 10 * 60 * 1000)) {
      logEvent('rate_limit_admin', request, { detail: 'admin login' });
      return json(429, { error: 'Too many attempts. Wait ten minutes.' });
    }
    const body = await readBody(request);
    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    const account = adminExists(email);

    if (account && account.role === 'owner') {
      if (!sameSecret(password, ADMIN_PASSWORD)) {
        logEvent('admin_login_failed', request, { email, detail: 'bad owner password' });
        return json(401, { error: 'Wrong admin credentials.' });
      }
      createSession(request, { adminRole: 'owner', adminEmail: email });
      logEvent('admin_login', request, { email, detail: 'owner' });
      return json(200, { ok: true, email, role: 'owner' });
    }

    if (account && account.role === 'admin') {
      const rec = account.rec;
      if (!rec || !(await passwordOk(password, rec.salt, rec.hash))) {
        logEvent('admin_login_failed', request, { email, detail: 'bad admin password' });
        return json(401, { error: 'Wrong admin credentials.' });
      }
      rec.lastLogin = now();
      createSession(request, { adminRole: 'admin', adminEmail: email, adminId: rec.id });
      saveDb();
      logEvent('admin_login', request, { email, detail: 'admin' });
      return json(200, { ok: true, email, role: 'admin' });
    }

    logEvent('admin_login_failed', request, { email, detail: 'unknown admin' });
    return json(401, { error: 'Wrong admin credentials.' });
  }

  if (url.pathname.startsWith('/api/admin/')) {
    const admin = currentAdmin(request);
    if (!admin) return json(401, { error: 'Admin session required.' });

    if (route === 'POST /api/admin/logout') {
      delete db.sessions[admin.token];
      saveDb();
      clearSessionCookie();
      return json(200, { ok: true });
    }

    if (route === 'GET /api/admin/overview') {
      const users = Object.values(db.users);
      return json(200, {
        admin: { email: admin.email, role: admin.role, ip },
        counts: {
          users: users.length,
          activeToday: users.filter((u) => u.lastSeen > now() - 86400000).length,
          bannedIps: Object.keys(db.bans).length,
          bannedUsers: users.filter((u) => u.banned).length,
          events: db.events.length,
          sessions: Object.values(db.sessions).filter((s) => s.userId).length,
          adminSessions: Object.values(db.sessions).filter((s) => s.admin).length,
          rolls: Object.values(db.rolls).reduce((a, l) => a + (l ? l.length : 0), 0),
          predictions: Object.values(db.predictions).reduce((a, l) => a + (l ? l.length : 0), 0),
          discordMembers: users.filter((u) => u.discord && u.discord.inGuild).length,
          admins: Object.keys(db.admins).length,
        },
        security: securityReport(),
      });
    }

    if (route === 'GET /api/admin/users') {
      const users = Object.values(db.users)
        .map((u) => ({
          ...publicUser(u),
          ua: u.ua || null,
          lastLogin: u.lastLogin || null,
          sessions: Object.values(db.sessions).filter((s) => s.userId === u.id).length,
          rolls: (db.rolls[u.id] || []).length,
          predictions: (db.predictions[u.id] || []).length,
          bannedIp: !!db.bans[u.ip],
        }))
        .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
      return json(200, { users });
    }

    if (route === 'POST /api/admin/user-ban') {
      const body = await readBody(request);
      const user = db.users[String(body.id || '')];
      if (!user) return json(404, { error: 'No such user.' });
      user.banned = !!body.banned;
      if (user.banned) {
        for (const [token, sess] of Object.entries(db.sessions)) {
          if (sess.userId === user.id) delete db.sessions[token];
        }
      }
      saveDb();
      logEvent(user.banned ? 'admin_user_blocked' : 'admin_user_unblocked', request, { email: user.email });
      return json(200, { ok: true });
    }

    if (route === 'GET /api/admin/events') {
      return json(200, { events: db.events.slice(0, 400) });
    }

    if (route === 'GET /api/admin/bans') {
      return json(200, { bans: db.bans });
    }

    if (route === 'POST /api/admin/ban') {
      const body = await readBody(request);
      const target = String(body.ip || '').trim();
      if (!/^[0-9a-fA-F:.]{3,45}$/.test(target)) return json(400, { error: 'Enter a valid IP.' });
      db.bans[target] = {
        t: now(),
        reason: String(body.reason || 'manual').slice(0, 120),
        by: admin.email,
        role: admin.role,
      };
      for (const [token, sess] of Object.entries(db.sessions)) {
        if (sess.ip === target) delete db.sessions[token];
      }
      saveDb();
      logEvent('admin_ip_banned', request, { ip: target, detail: body.reason ? String(body.reason).slice(0, 120) : null });
      return json(200, { bans: db.bans });
    }

    if (route === 'POST /api/admin/unban') {
      const body = await readBody(request);
      const target = String(body.ip || '').trim();
      delete db.bans[target];
      saveDb();
      logEvent('admin_ip_unbanned', request, { ip: target });
      return json(200, { bans: db.bans });
    }

    if (route === 'GET /api/admin/security') {
      return json(200, {
        security: securityReport(),
        bans: db.bans,
        ips: suspiciousIps(),
      });
    }

    /* ---------------- admins (owner only) ---------------- */

    if (url.pathname.startsWith('/api/admin/admins')) {
      if (admin.role !== 'owner') return json(403, { error: 'Owner access only.' });

      if (route === 'GET /api/admin/admins') {
        const list = [
          { id: null, email: ADMIN_EMAIL, role: 'owner', addedAt: null, lastLogin: null, permanent: true },
          ...Object.values(db.admins).map((a) => ({
            id: a.id,
            email: a.email,
            role: 'admin',
            addedAt: a.addedAt,
            lastLogin: a.lastLogin || null,
            addedBy: a.addedBy,
          })),
        ];
        return json(200, { admins: list });
      }

      if (route === 'POST /api/admin/admins') {
        const body = await readBody(request);
        const email = normalizeEmail(body.email);
        const password = String(body.password || '');
        if (!emailLooksValid(email)) return json(400, { error: 'Enter a valid email.' });
        if (password.length < 10) return json(400, { error: 'Admin password needs 10 or more characters.' });
        if (email === ADMIN_EMAIL || Object.values(db.admins).some((a) => a.email === email)) {
          return json(409, { error: 'An admin with that email already exists.' });
        }
        const salt = randomHex(16);
        const id = newId();
        db.admins[id] = {
          id,
          email,
          salt,
          hash: await hashPassword(password, salt),
          addedAt: now(),
          addedBy: admin.email,
          lastLogin: null,
        };
        saveDb();
        logEvent('admin_added', request, { email, detail: `by ${admin.email}` });
        return json(200, { ok: true });
      }

      if (route === 'POST /api/admin/admins/delete') {
        const body = await readBody(request);
        const id = String(body.id || '');
        const rec = db.admins[id];
        if (!rec) return json(404, { error: 'No such admin.' });
        delete db.admins[id];
        for (const [token, sess] of Object.entries(db.sessions)) {
          if (sess.adminId === id) delete db.sessions[token];
        }
        saveDb();
        logEvent('admin_removed', request, { email: rec.email, detail: `by ${admin.email}` });
        return json(200, { ok: true });
      }
    }
  }

  return json(404, { error: 'Unknown endpoint.' });
}

function gateFor(user) {
  if (!GATE_ACTIVE) {
    return { active: false, open: true, reason: null, message: 'The Discord gate is off until the app secret is set.' };
  }
  if (!user.discord) {
    return {
      active: true,
      open: false,
      reason: 'no-discord',
      message: 'Sign in with Discord to use the tool.',
      invite: DISCORD_INVITE,
    };
  }
  if (user.discord.needsReauth || !(user.discord.accessToken || user.discord.refreshToken)) {
    return {
      active: true,
      open: false,
      reason: 'verify-again',
      message: 'Your Discord check is out of date. Sign in with Discord once more to renew it.',
      invite: DISCORD_INVITE,
    };
  }
  if (!user.discord.inGuild) {
    return {
      active: true,
      open: false,
      reason: 'not-in-server',
      message: `Join the NVRL Discord server, then sign in with Discord again. ${DISCORD_INVITE}`,
      invite: DISCORD_INVITE,
    };
  }
  return {
    active: true,
    open: true,
    reason: null,
    message: 'Discord member verified.',
    checkedAt: user.discord.checkedAt || null,
  };
}

function securityReport() {
  const hourAgo = now() - 3600000;
  const failed = db.events.filter((e) => e.t > hourAgo && (e.type === 'login_failed' || e.type === 'admin_login_failed')).length;
  const limited = db.events.filter((e) => e.t > hourAgo && e.type.startsWith('rate_limit')).length;
  const blocked = db.events.filter((e) => e.t > hourAgo && (e.type === 'blocked_banned_ip' || e.type === 'blocked_foreign_origin')).length;
  const leftServer = db.events.filter((e) => e.t > hourAgo && e.type === 'discord_left_server').length;
  const bannedIps = Object.keys(db.bans).length;
  const duplicates = db.events.filter((e) => e.t > hourAgo && e.type === 'register_duplicate').length;
  const outsiders = db.events.filter((e) => e.t > hourAgo && e.type === 'discord_login_outsider').length;

  const penalties = Math.min(failed * 6, 45) + Math.min(limited * 9, 30) + Math.min(bannedIps * 3, 12);
  const score = Math.max(4, Math.round(100 - penalties));
  const grade = score >= 90 ? 'A' : score >= 78 ? 'B' : score >= 62 ? 'C' : score >= 45 ? 'D' : 'E';

  const checks = [
    { name: 'Password storage', state: 'ok', note: 'PBKDF2-SHA256 hash with a unique salt per account.' },
    { name: 'Session cookies', state: 'ok', note: 'HttpOnly, SameSite=Lax, Secure, 14-day expiry, server-side sessions.' },
    { name: 'Rate limits', state: limited > 0 ? 'warn' : 'ok', note: `${limited} limit hit(s) in the last hour.` },
    { name: 'Failed sign-ins', state: failed > 6 ? 'warn' : 'ok', note: `${failed} in the last hour.` },
    { name: 'IP bans', state: bannedIps > 0 ? 'active' : 'ok', note: `${bannedIps} address(es) blocked.` },
    { name: 'Blocked requests', state: blocked > 0 ? 'warn' : 'ok', note: `${blocked} request(s) refused in the last hour.` },
    { name: 'Sign-up probing', state: duplicates > 3 ? 'warn' : 'ok', note: `${duplicates} duplicate email attempt(s).` },
    { name: 'Discord gate', state: GATE_ACTIVE ? 'ok' : 'warn', note: GATE_ACTIVE ? `${outsiders} non-member sign-in(s) refused and ${leftServer} check(s) that found a member gone, in the last hour.` : 'Set DISCORD_CLIENT_SECRET to switch it on.' },
    { name: 'Membership recheck', state: GATE_ACTIVE ? 'ok' : 'warn', note: GATE_ACTIVE ? `Every ${Math.round(RECHECK_MS / 60000) || 1} minute(s), the site asks Discord again.` : 'Off with the gate.' },
    { name: 'Transport', state: 'ok', note: 'HTTPS is on (Cloudflare).' },
  ];

  return { score, grade, failed, limited, blocked, bannedIps, duplicates, outsiders, checks };
}

function suspiciousIps() {
  const map = new Map();
  const types = ['login_failed', 'admin_login_failed', 'rate_limit', 'rate_limit_auth', 'rate_limit_admin', 'rate_limit_predict', 'register_duplicate'];
  for (const e of db.events) {
    if (!types.includes(e.type)) continue;
    const row = map.get(e.ip) || { ip: e.ip, hits: 0, last: 0, types: {} };
    row.hits += 1;
    row.last = Math.max(row.last, e.t);
    row.types[e.type] = (row.types[e.type] || 0) + 1;
    map.set(e.ip, row);
  }
  return [...map.values()].sort((a, b) => b.hits - a.hits).slice(0, 25);
}

/* ------------------------------------------------------------------ */
/* durable object: one object holds the whole database                */
/* ------------------------------------------------------------------ */

export class NvrlStore {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    state.blockConcurrencyWhile(async () => {
      applyEnv(env);
      await ensureDb(state.storage);
    });
  }

  async fetch(request) {
    applyEnv(this.env);
    pendingCookies = [];
    dirty = false;
    await ensureDb(this.state.storage);

    let response;
    try {
      const url = new URL(request.url);
      response = await handleApi(request, url);
    } catch {
      response = json(400, { error: 'Bad request.' });
    }

    if (dirty) {
      try {
        await this.state.storage.put('db', db);
      } catch {
        /* keep going; the in-memory copy is still correct for this instance */
      }
      dirty = false;
    }

    if (GATE_ACTIVE) {
      try {
        const alarm = await this.state.storage.getAlarm();
        if (alarm == null) await this.state.storage.setAlarm(Date.now() + RECHECK_MS);
      } catch {
        /* alarm is only needed for gate rechecks */
      }
    }
    return response;
  }

  async alarm() {
    applyEnv(this.env);
    pendingCookies = [];
    dirty = false;
    await ensureDb(this.state.storage);
    try {
      await recheckAll();
    } catch {
      /* try again on the next alarm */
    }
    if (dirty) {
      try {
        await this.state.storage.put('db', db);
      } catch {
        /* ignore */
      }
      dirty = false;
    }
    if (GATE_ACTIVE) {
      try {
        await this.state.storage.setAlarm(Date.now() + RECHECK_MS);
      } catch {
        /* ignore */
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* static pages (from the GitHub repo, cached at the edge)            */
/* ------------------------------------------------------------------ */

function assetHeaders(contentType) {
  return {
    'content-type': contentType,
    'cache-control': 'public, max-age=60',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'x-frame-options': 'SAMEORIGIN',
    'content-security-policy':
      "default-src 'self'; img-src 'self' data: https://cdn.discordapp.com; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'",
  };
}

async function serveStatic(request, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('method not allowed', { status: 405, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  const asset = ASSET_PATHS[url.pathname];
  if (!asset) {
    return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  const ext = asset.slice(asset.lastIndexOf('.'));
  const contentType = MIME[ext] || 'application/octet-stream';
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const cacheKey = new Request(`https://nvrl-assets.internal/${asset}`, { method: 'GET' });

  let body = null;
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) body = await hit.arrayBuffer();
  }
  if (!body) {
    const upstream = await fetch(ASSET_BASE + asset, { cf: { cacheEverything: true, cacheTtl: 300 } });
    if (!upstream.ok) {
      return new Response('asset fetch failed', { status: 502, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    body = await upstream.arrayBuffer();
    if (cache) {
      try {
        await cache.put(cacheKey, new Response(body.slice(0), { headers: assetHeaders(contentType) }));
      } catch {
        /* cache is optional */
      }
    }
  }
  return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers: assetHeaders(contentType) });
}

/* ------------------------------------------------------------------ */
/* worker entry                                                       */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const id = env.NVRL_STORE.idFromName('nvrl-main');
      const stub = env.NVRL_STORE.get(id);
      return stub.fetch(request);
    }
    try {
      return await serveStatic(request, url);
    } catch {
      return new Response('asset fetch failed', { status: 502, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
  },
};
