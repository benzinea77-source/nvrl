'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@nvrl.io').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'nvrl-admin';

/* Discord application (needed for the login and the server check). */
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '1582105791555698810';
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || '';
const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID || '1545177744864706662';
const DISCORD_INVITE = process.env.DISCORD_INVITE || 'https://discord.gg/mKt6MCPyn5';
const DISCORD_REDIRECT = process.env.DISCORD_REDIRECT_URI || '';
const DISCORD_API = (process.env.DISCORD_API_BASE || 'https://discord.com/api').replace(/\/+$/, '');

/* The tool is only open to verified Discord members when the app has a secret. */
const GATE_ACTIVE = !!DISCORD_CLIENT_SECRET;

/* How often the site re-asks Discord if a saved member is still in the server. */
const RECHECK_MS = Math.max(1000, Number(process.env.DISCORD_RECHECK_MS || 15 * 60 * 1000));

const SESSION_COOKIE = 'nvrl_sess';
const STATE_COOKIE = 'nvrl_oauth';
const SESSION_TTL = 1000 * 60 * 60 * 24 * 14;
const MAX_ROLLS = 2000;
const MAX_EVENTS = 1200;
const MAX_PREDICTIONS = 500;

const COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];

/* ------------------------------------------------------------------ */
/* store                                                              */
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

let db = emptyDb();

function loadDb() {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    db = Object.assign(emptyDb(), parsed);
    if (!Array.isArray(db.events)) db.events = [];
    if (!db.bans || typeof db.bans !== 'object') db.bans = {};
    if (!db.rolls || typeof db.rolls !== 'object') db.rolls = {};
    if (!db.admins || typeof db.admins !== 'object') db.admins = {};
    if (!db.predictions || typeof db.predictions !== 'object') db.predictions = {};
    if (!db.oauthStates || typeof db.oauthStates !== 'object') db.oauthStates = {};
  } catch {
    db = emptyDb();
  }
}

let saveTimer = null;
function saveDb() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(DB_FILE, JSON.stringify(db));
    } catch (err) {
      console.error('save failed', err.message);
    }
  }, 250);
}

loadDb();

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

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

function sendJson(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(data);
}

function redirect(res, location, cookies = []) {
  const headers = { location, 'cache-control': 'no-store' };
  const existing = res.getHeader('set-cookie');
  const list = existing ? (Array.isArray(existing) ? existing.slice() : [existing]) : [];
  list.push(...cookies);
  if (list.length) headers['set-cookie'] = list;
  res.writeHead(302, headers);
  res.end();
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('bad json'));
      }
    });
    req.on('error', reject);
  });
}

function cookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  let ip = fwd ? String(fwd).split(',')[0].trim() : req.socket.remoteAddress || '0.0.0.0';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}

function ua(req) {
  return String(req.headers['user-agent'] || 'unknown').slice(0, 240);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function passwordOk(password, salt, hash) {
  const candidate = Buffer.from(hashPassword(password, salt), 'hex');
  const stored = Buffer.from(hash, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}

function newId() {
  return crypto.randomBytes(12).toString('hex');
}

/* Constant-time compare for short tokens (OAuth state, passwords). */
function sameSecret(a, b) {
  const left = Buffer.from(String(a == null ? '' : a));
  const right = Buffer.from(String(b == null ? '' : b));
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/* A browser form post from another site must not pass as our own. */
function foreignOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
  try {
    const parsed = new URL(origin);
    return parsed.host !== host;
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

function logEvent(type, req, extra = {}) {
  const entry = {
    id: newId(),
    t: now(),
    type,
    ip: extra.ip || (req ? clientIp(req) : 'system'),
    ua: req ? ua(req) : 'server scheduler',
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

function createSession(res, req, { userId, adminRole, adminEmail, adminId }) {
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = {
    userId: userId || null,
    admin: !!adminRole,
    adminRole: adminRole || null,
    adminEmail: adminEmail || null,
    adminId: adminId || null,
    created: now(),
    lastSeen: now(),
    ip: clientIp(req),
    ua: ua(req),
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
  if (String(req.headers['x-forwarded-proto'] || '') === 'https') flags.push('Secure');
  res.setHeader('set-cookie', flags.join('; '));
  return token;
}

function clearSessionCookie(res) {
  res.setHeader('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function pruneSessions() {
  const cutoff = now() - SESSION_TTL;
  for (const [token, sess] of Object.entries(db.sessions)) {
    if (!sess || sess.created < cutoff) delete db.sessions[token];
  }
}

function sessionOf(req) {
  const token = cookies(req)[SESSION_COOKIE];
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

function currentUser(req) {
  const found = sessionOf(req);
  if (!found || !found.sess.userId) return null;
  const user = db.users[found.sess.userId];
  if (!user || user.banned) return null;
  return { user, session: found.sess };
}

function currentAdmin(req) {
  const found = sessionOf(req);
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

function baseUrl(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])/.test(host);
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (isLocal ? 'http' : 'https');
  return `${proto}://${host}`;
}

function redirectUri(req) {
  return DISCORD_REDIRECT || `${baseUrl(req)}/api/auth/discord/callback`;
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
    body: new URLSearchParams(params),
  });
  if (!res.ok) {
    const err = new Error(`Discord token request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function discordExchange(req, code) {
  return discordTokenRequest({
    client_id: DISCORD_CLIENT_ID,
    client_secret: DISCORD_CLIENT_SECRET,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(req),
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

let recheckBusy = false;

async function recheckAll() {
  if (recheckBusy) return;
  recheckBusy = true;
  try {
    const targets = Object.values(db.users).filter((u) => u.discord && (u.discord.accessToken || u.discord.refreshToken));
    for (const user of targets) {
      try {
        await recheckUser(user);
      } catch (err) {
        user.discord.lastRecheck = now();
        user.discord.recheckError = String(err.message || err).slice(0, 120);
        saveDb();
        console.error('discord recheck failed', user.id, err.message);
      }
      /* Stay well under the Discord rate limit. */
      await new Promise((r) => setTimeout(r, 400));
    }
  } finally {
    recheckBusy = false;
  }
}

let recheckTimer = null;

function startRechecks() {
  if (!GATE_ACTIVE || recheckTimer) return;
  recheckTimer = setInterval(() => {
    recheckAll().catch((err) => console.error('discord recheck run failed', err.message));
  }, RECHECK_MS);
  if (recheckTimer.unref) recheckTimer.unref();
  /* One quiet run after boot, so a restart does not wait a full cycle. */
  setTimeout(() => {
    recheckAll().catch((err) => console.error('discord recheck run failed', err.message));
  }, 20000).unref?.();
}

function findUserByDiscord(discordId) {
  return Object.values(db.users).find((u) => u.discord && u.discord.id === discordId) || null;
}

/* ------------------------------------------------------------------ */
/* rate limiting                                                      */
/* ------------------------------------------------------------------ */

const limits = new Map();

function rateLimited(req, key, max, windowMs) {
  const ip = clientIp(req);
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
/* static files                                                       */
/* ------------------------------------------------------------------ */

function securityHeaders() {
  return {
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'x-frame-options': 'SAMEORIGIN',
    'content-security-policy':
      "default-src 'self'; img-src 'self' data: https://cdn.discordapp.com; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'",
  };
}

function sendFile(res, filePath, status = 200) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(status, Object.assign({
      'content-type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
    }, securityHeaders()));
    res.end(data);
  });
}

/* ------------------------------------------------------------------ */
/* the color rule (same idea as the userscript, one step stronger)     */
/* ------------------------------------------------------------------ */

function predictColor(inputs, history) {
  const counts = {};
  for (const c of COLORS) counts[c] = 0;
  for (const c of inputs) counts[c] += 1;

  const majority = COLORS.find((c) => counts[c] >= 2);
  if (majority) {
    const missing = COLORS.find((c) => counts[c] === 0);
    return { guess: missing || majority, rule: 'repeat pattern: picks the color missing from the set' };
  }

  /* All three differ. Use the color with the lowest count in saved history. */
  const tally = {};
  for (const c of COLORS) tally[c] = 0;
  for (const row of Array.isArray(history) ? history : []) {
    for (const v of row.row || []) {
      const color = COLORS[v];
      if (color) tally[color] += 1;
    }
  }
  let pick = null;
  let lowest = Infinity;
  for (const c of COLORS) {
    if (tally[c] < lowest) {
      lowest = tally[c];
      pick = c;
    }
  }
  return { guess: pick || 'red', rule: 'cold color: picks the least seen color in your history' };
}

/* ------------------------------------------------------------------ */
/* api                                                               */
/* ------------------------------------------------------------------ */

async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  const ip = clientIp(req);

  if (db.bans[ip]) {
    logEvent('blocked_banned_ip', req, { detail: url.pathname });
    return sendJson(res, 403, { error: 'This IP address is blocked.' });
  }

  /* A POST or DELETE must come from our own page, not from another site. */
  if (req.method !== 'GET' && foreignOrigin(req)) {
    logEvent('blocked_foreign_origin', req, { detail: url.pathname });
    return sendJson(res, 403, { error: 'Request refused.' });
  }

  if (!url.pathname.startsWith('/api/auth/discord/') && rateLimited(req, 'api', 240, 60 * 1000)) {
    logEvent('rate_limit', req, { detail: url.pathname });
    return sendJson(res, 429, { error: 'Too many requests. Wait one minute.' });
  }

  /* ---------------- discord oauth ---------------- */

  if (route === 'GET /api/auth/discord/start') {
    if (!DISCORD_CLIENT_SECRET) {
      return redirect(res, '/?discord=unconfigured');
    }
    if (rateLimited(req, 'discord_start', 20, 5 * 60 * 1000)) {
      logEvent('rate_limit_discord_start', req);
      return redirect(res, '/?discord=error');
    }
    const state = crypto.randomBytes(16).toString('hex');
    db.oauthStates[state] = { t: now(), ip };
    for (const [key, value] of Object.entries(db.oauthStates)) {
      if (value.t < now() - 10 * 60 * 1000) delete db.oauthStates[key];
    }
    saveDb();
    const params = new URLSearchParams({
      client_id: DISCORD_CLIENT_ID,
      redirect_uri: redirectUri(req),
      response_type: 'code',
      scope: 'identify guilds',
      state,
      prompt: 'consent',
    });
    return redirect(res, `https://discord.com/oauth2/authorize?${params.toString()}`, [
      `${STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`,
    ]);
  }

  if (route === 'GET /api/auth/discord/callback') {
    const state = url.searchParams.get('state') || '';
    const cookieState = cookies(req)[STATE_COOKIE] || '';
    const code = url.searchParams.get('code') || '';
    /* The state must match both the one-time record and this browser's cookie. */
    const stored = state ? db.oauthStates[state] : null;
    if (state && db.oauthStates[state]) {
      delete db.oauthStates[state];
      saveDb();
    }
    const clearState = `${STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
    if (!stored || !code || !sameSecret(state, cookieState) || stored.ip !== ip) {
      logEvent('discord_bad_state', req, {
        detail: !cookieState ? 'no state cookie' : !stored ? 'unknown state' : stored.ip !== ip ? 'other ip' : 'state mismatch',
      });
      return redirect(res, '/?discord=error', [clearState]);
    }

    try {
      const token = await discordExchange(req, code);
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
          const salt = crypto.randomBytes(16).toString('hex');
          const id = newId();
          db.users[id] = {
            id,
            email,
            username,
            bio: '',
            salt,
            hash: hashPassword(crypto.randomBytes(24).toString('hex'), salt),
            accent: 'red',
            createdAt: now(),
            lastSeen: now(),
            lastLogin: now(),
            logins: 1,
            ip,
            ua: ua(req),
            banned: false,
          };
          db.rolls[id] = [];
          user = db.users[id];
        }
      }

      if (user.banned) {
        logEvent('login_blocked', req, { email: user.email, detail: 'discord login on blocked account' });
        return redirect(res, '/?discord=blocked', [clearState]);
      }

      user.discord = { id: String(me.id), tag, inGuild: guild.inGuild, checkedAt: now() };
      storeDiscordTokens(user, token);
      user.lastLogin = now();
      user.lastSeen = now();
      user.logins = (user.logins || 0) + 1;
      user.ip = ip;
      user.ua = ua(req);
      if (!db.rolls[user.id]) db.rolls[user.id] = [];
      createSession(res, req, { userId: user.id });
      saveDb();
      logEvent(guild.inGuild ? 'discord_login_member' : 'discord_login_outsider', req, {
        email: user.email,
        detail: `${tag} · ${guild.inGuild ? 'in server' : 'not in server'}`,
      });
      return redirect(res, guild.inGuild ? '/?discord=member' : '/?discord=notmember', [clearState]);
    } catch (err) {
      console.error('discord callback failed', err.message);
      logEvent('discord_login_failed', req, { detail: err.message.slice(0, 120) });
      return redirect(res, '/?discord=error', [clearState]);
    }
  }

  /* Ask Discord again right now, for a user who presses "check again". */
  if (route === 'POST /api/auth/discord/recheck') {
    const ctx = currentUser(req);
    if (!ctx) return sendJson(res, 401, { error: 'Sign in with Discord first.' });
    if (!ctx.user.discord) return sendJson(res, 400, { error: 'Link Discord to this account first.' });
    if (rateLimited(req, 'discord_recheck', 10, 5 * 60 * 1000)) {
      return sendJson(res, 429, { error: 'Wait a few minutes before the next check.' });
    }
    try {
      await recheckUser(ctx.user);
    } catch (err) {
      logEvent('discord_recheck_failed', req, { email: ctx.user.email, detail: err.message.slice(0, 120) });
      return sendJson(res, 502, { error: 'Discord did not answer. Try again later.', gate: gateFor(ctx.user) });
    }
    return sendJson(res, 200, {
      gate: gateFor(ctx.user),
      checkedAt: ctx.user.discord.checkedAt || null,
      note: 'The site checks the server again every few minutes. You can also press this button.',
    });
  }

  /* ---------------- auth ---------------- */

  if (route === 'POST /api/auth/register') {
    if (rateLimited(req, 'auth', 12, 5 * 60 * 1000)) {
      logEvent('rate_limit_auth', req, { detail: 'register' });
      return sendJson(res, 429, { error: 'Too many attempts. Wait five minutes.' });
    }
    const body = await readBody(req);
    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    const username = normalizeUsername(body.username);
    if (!emailLooksValid(email)) return sendJson(res, 400, { error: 'Enter a valid email.' });
    if (password.length < 8) return sendJson(res, 400, { error: 'Password needs 8 or more characters.' });
    if (!usernameLooksValid(username)) {
      return sendJson(res, 400, { error: 'Username: 3 to 20 letters, numbers, dot, dash or underscore.' });
    }
    if (usernameTaken(username)) return sendJson(res, 409, { error: 'That username is taken.' });
    if (Object.values(db.users).some((u) => u.email === email)) {
      logEvent('register_duplicate', req, { email });
      return sendJson(res, 409, { error: 'This email already has an account.' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const id = newId();
    db.users[id] = {
      id,
      email,
      username,
      bio: '',
      salt,
      hash: hashPassword(password, salt),
      accent: 'red',
      createdAt: now(),
      lastSeen: now(),
      lastLogin: now(),
      logins: 1,
      ip,
      ua: ua(req),
      banned: false,
    };
    db.rolls[id] = [];
    createSession(res, req, { userId: id });
    logEvent('register', req, { email, detail: username });
    return sendJson(res, 200, { user: publicUser(db.users[id]), gate: gateFor(db.users[id]) });
  }

  if (route === 'POST /api/auth/login') {
    if (rateLimited(req, 'auth', 12, 5 * 60 * 1000)) {
      logEvent('rate_limit_auth', req, { detail: 'login' });
      return sendJson(res, 429, { error: 'Too many attempts. Wait five minutes.' });
    }
    const body = await readBody(req);
    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    const user = Object.values(db.users).find((u) => u.email === email);
    if (!user || !passwordOk(password, user.salt, user.hash)) {
      logEvent('login_failed', req, { email, detail: 'bad credentials' });
      return sendJson(res, 401, { error: 'Wrong email or password.' });
    }
    if (user.banned) {
      logEvent('login_blocked', req, { email });
      return sendJson(res, 403, { error: 'This account is blocked.' });
    }
    user.lastLogin = now();
    user.lastSeen = now();
    user.logins = (user.logins || 0) + 1;
    user.ip = ip;
    user.ua = ua(req);
    if (!db.rolls[user.id]) db.rolls[user.id] = [];
    createSession(res, req, { userId: user.id });
    logEvent('login', req, { email });
    return sendJson(res, 200, { user: publicUser(user), gate: gateFor(user) });
  }

  if (route === 'POST /api/auth/logout') {
    const token = cookies(req)[SESSION_COOKIE];
    const found = token ? db.sessions[token] : null;
    if (found && found.userId && db.users[found.userId]) {
      logEvent('logout', req, { email: db.users[found.userId].email });
    }
    if (token) delete db.sessions[token];
    saveDb();
    clearSessionCookie(res);
    return sendJson(res, 200, { ok: true });
  }

  if (route === 'GET /api/me') {
    const ctx = currentUser(req);
    if (!ctx) {
      return sendJson(res, 200, {
        user: null,
        gate: { active: GATE_ACTIVE, open: !GATE_ACTIVE, reason: GATE_ACTIVE ? 'discord' : null },
        discordInvite: DISCORD_INVITE,
        discordConfigured: !!DISCORD_CLIENT_SECRET,
      });
    }
    ctx.user.lastSeen = now();
    ctx.user.ip = ip;
    saveDb();
    return sendJson(res, 200, {
      user: publicUser(ctx.user),
      session: { ip, ua: ua(req), since: ctx.session.created },
      rolls: db.rolls[ctx.user.id] || [],
      predictions: db.predictions[ctx.user.id] || [],
      gate: gateFor(ctx.user),
      discordInvite: DISCORD_INVITE,
      discordConfigured: !!DISCORD_CLIENT_SECRET,
    });
  }

  /* ---------------- rolls + profile ---------------- */

  if (route === 'GET /api/rolls') {
    const ctx = currentUser(req);
    if (!ctx) return sendJson(res, 401, { error: 'Sign in first.' });
    return sendJson(res, 200, { rolls: db.rolls[ctx.user.id] || [] });
  }

  if (route === 'POST /api/rolls') {
    const ctx = currentUser(req);
    if (!ctx) return sendJson(res, 401, { error: 'Sign in first.' });
    const body = await readBody(req);
    const row = Array.isArray(body.row) ? body.row : null;
    const kind = body.kind === 'shift' ? 'shift' : 'roll';
    if (!row || row.length !== 4) return sendJson(res, 400, { error: 'A roll needs four dice.' });
    for (const v of row) {
      if (!Number.isInteger(v) || v < 0 || v > 5) {
        return sendJson(res, 400, { error: 'Dice colors must be 0 to 5.' });
      }
    }
    const list = db.rolls[ctx.user.id] || (db.rolls[ctx.user.id] = []);
    list.push({ t: now(), row, kind });
    if (list.length > MAX_ROLLS) list.splice(0, list.length - MAX_ROLLS);
    saveDb();
    return sendJson(res, 200, { rolls: list });
  }

  if (route === 'POST /api/rolls/undo') {
    const ctx = currentUser(req);
    if (!ctx) return sendJson(res, 401, { error: 'Sign in first.' });
    const list = db.rolls[ctx.user.id] || [];
    list.pop();
    saveDb();
    return sendJson(res, 200, { rolls: list });
  }

  if (route === 'DELETE /api/rolls') {
    const ctx = currentUser(req);
    if (!ctx) return sendJson(res, 401, { error: 'Sign in first.' });
    db.rolls[ctx.user.id] = [];
    saveDb();
    logEvent('history_cleared', req, { email: ctx.user.email });
    return sendJson(res, 200, { rolls: [] });
  }

  if (route === 'POST /api/profile') {
    const ctx = currentUser(req);
    if (!ctx) return sendJson(res, 401, { error: 'Sign in first.' });
    const body = await readBody(req);
    const username = normalizeUsername(body.username ?? ctx.user.username);
    const bio = String(body.bio ?? ctx.user.bio ?? '').trim().slice(0, 160);
    const accent = ['red', 'chrome', 'crimson', 'steel'].includes(body.accent) ? body.accent : ctx.user.accent;
    if (!usernameLooksValid(username)) {
      return sendJson(res, 400, { error: 'Username: 3 to 20 letters, numbers, dot, dash or underscore.' });
    }
    if (usernameTaken(username, ctx.user.id)) return sendJson(res, 409, { error: 'That username is taken.' });
    ctx.user.username = username;
    ctx.user.bio = bio;
    ctx.user.accent = accent;
    saveDb();
    return sendJson(res, 200, { user: publicUser(ctx.user) });
  }

  /* ---------------- prediction tool ---------------- */

  if (route === 'POST /api/predict') {
    const ctx = currentUser(req);
    if (!ctx) return sendJson(res, 401, { error: 'Sign in to use the tool.' });
    const gate = gateFor(ctx.user);
    if (!gate.open) {
      return sendJson(res, 403, { error: gate.message, gate });
    }
    if (rateLimited(req, 'predict', 90, 60 * 1000)) {
      logEvent('rate_limit_predict', req, { email: ctx.user.email });
      return sendJson(res, 429, { error: 'Slow down. Wait one minute.' });
    }
    const body = await readBody(req);
    const raw = Array.isArray(body.dice) ? body.dice : [];
    if (raw.length !== 3) return sendJson(res, 400, { error: 'Pick three colors.' });
    const inputs = [];
    for (const value of raw) {
      const color = String(value || '').toLowerCase();
      if (!COLORS.includes(color)) return sendJson(res, 400, { error: 'Pick three colors.' });
      inputs.push(color);
    }
    const history = db.rolls[ctx.user.id] || [];
    const result = predictColor(inputs, history);
    const list = db.predictions[ctx.user.id] || (db.predictions[ctx.user.id] = []);
    list.push({ t: now(), dice: inputs, guess: result.guess, rule: result.rule });
    if (list.length > MAX_PREDICTIONS) list.splice(0, list.length - MAX_PREDICTIONS);
    saveDb();
    logEvent('predict', req, { email: ctx.user.email, detail: `${inputs.join(',')} → ${result.guess}` });
    return sendJson(res, 200, {
      guess: result.guess,
      rule: result.rule,
      used: list.length,
      predictions: list,
      chance: 1 / 6,
    });
  }

  if (route === 'GET /api/predictions') {
    const ctx = currentUser(req);
    if (!ctx) return sendJson(res, 401, { error: 'Sign in first.' });
    return sendJson(res, 200, { predictions: db.predictions[ctx.user.id] || [] });
  }

  if (route === 'DELETE /api/predictions') {
    const ctx = currentUser(req);
    if (!ctx) return sendJson(res, 401, { error: 'Sign in first.' });
    db.predictions[ctx.user.id] = [];
    saveDb();
    return sendJson(res, 200, { predictions: [] });
  }

  /* ---------------- admin ---------------- */

  if (route === 'POST /api/admin/login') {
    if (rateLimited(req, 'admin_auth', 8, 10 * 60 * 1000)) {
      logEvent('rate_limit_admin', req, { detail: 'admin login' });
      return sendJson(res, 429, { error: 'Too many attempts. Wait ten minutes.' });
    }
    const body = await readBody(req);
    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    const account = adminExists(email);

    if (account && account.role === 'owner') {
      if (!sameSecret(password, ADMIN_PASSWORD)) {
        logEvent('admin_login_failed', req, { email, detail: 'bad owner password' });
        return sendJson(res, 401, { error: 'Wrong admin credentials.' });
      }
      createSession(res, req, { adminRole: 'owner', adminEmail: email });
      logEvent('admin_login', req, { email, detail: 'owner' });
      return sendJson(res, 200, { ok: true, email, role: 'owner' });
    }

    if (account && account.role === 'admin') {
      const rec = account.rec;
      if (!rec || !passwordOk(password, rec.salt, rec.hash)) {
        logEvent('admin_login_failed', req, { email, detail: 'bad admin password' });
        return sendJson(res, 401, { error: 'Wrong admin credentials.' });
      }
      rec.lastLogin = now();
      createSession(res, req, { adminRole: 'admin', adminEmail: email, adminId: rec.id });
      saveDb();
      logEvent('admin_login', req, { email, detail: 'admin' });
      return sendJson(res, 200, { ok: true, email, role: 'admin' });
    }

    logEvent('admin_login_failed', req, { email, detail: 'unknown admin' });
    return sendJson(res, 401, { error: 'Wrong admin credentials.' });
  }

  if (url.pathname.startsWith('/api/admin/')) {
    const admin = currentAdmin(req);
    if (!admin) return sendJson(res, 401, { error: 'Admin session required.' });

    if (route === 'POST /api/admin/logout') {
      delete db.sessions[admin.token];
      saveDb();
      clearSessionCookie(res);
      return sendJson(res, 200, { ok: true });
    }

    if (route === 'GET /api/admin/overview') {
      const users = Object.values(db.users);
      return sendJson(res, 200, {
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
      return sendJson(res, 200, { users });
    }

    if (route === 'POST /api/admin/user-ban') {
      const body = await readBody(req);
      const user = db.users[String(body.id || '')];
      if (!user) return sendJson(res, 404, { error: 'No such user.' });
      user.banned = !!body.banned;
      if (user.banned) {
        for (const [token, sess] of Object.entries(db.sessions)) {
          if (sess.userId === user.id) delete db.sessions[token];
        }
      }
      saveDb();
      logEvent(user.banned ? 'admin_user_blocked' : 'admin_user_unblocked', req, { email: user.email });
      return sendJson(res, 200, { ok: true });
    }

    if (route === 'GET /api/admin/events') {
      return sendJson(res, 200, { events: db.events.slice(0, 400) });
    }

    if (route === 'GET /api/admin/bans') {
      return sendJson(res, 200, { bans: db.bans });
    }

    if (route === 'POST /api/admin/ban') {
      const body = await readBody(req);
      const target = String(body.ip || '').trim();
      if (!/^[0-9a-fA-F:.]{3,45}$/.test(target)) return sendJson(res, 400, { error: 'Enter a valid IP.' });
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
      logEvent('admin_ip_banned', req, { ip: target, detail: body.reason ? String(body.reason).slice(0, 120) : null });
      return sendJson(res, 200, { bans: db.bans });
    }

    if (route === 'POST /api/admin/unban') {
      const body = await readBody(req);
      const target = String(body.ip || '').trim();
      delete db.bans[target];
      saveDb();
      logEvent('admin_ip_unbanned', req, { ip: target });
      return sendJson(res, 200, { bans: db.bans });
    }

    if (route === 'GET /api/admin/security') {
      return sendJson(res, 200, {
        security: securityReport(),
        bans: db.bans,
        ips: suspiciousIps(),
      });
    }

    /* ---------------- admins (owner only) ---------------- */

    if (url.pathname.startsWith('/api/admin/admins')) {
      if (admin.role !== 'owner') return sendJson(res, 403, { error: 'Owner access only.' });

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
        return sendJson(res, 200, { admins: list });
      }

      if (route === 'POST /api/admin/admins') {
        const body = await readBody(req);
        const email = normalizeEmail(body.email);
        const password = String(body.password || '');
        if (!emailLooksValid(email)) return sendJson(res, 400, { error: 'Enter a valid email.' });
        if (password.length < 10) return sendJson(res, 400, { error: 'Admin password needs 10 or more characters.' });
        if (email === ADMIN_EMAIL || Object.values(db.admins).some((a) => a.email === email)) {
          return sendJson(res, 409, { error: 'An admin with that email already exists.' });
        }
        const salt = crypto.randomBytes(16).toString('hex');
        const id = newId();
        db.admins[id] = {
          id,
          email,
          salt,
          hash: hashPassword(password, salt),
          addedAt: now(),
          addedBy: admin.email,
          lastLogin: null,
        };
        saveDb();
        logEvent('admin_added', req, { email, detail: `by ${admin.email}` });
        return sendJson(res, 200, { ok: true });
      }

      if (route === 'POST /api/admin/admins/delete') {
        const body = await readBody(req);
        const id = String(body.id || '');
        const rec = db.admins[id];
        if (!rec) return sendJson(res, 404, { error: 'No such admin.' });
        delete db.admins[id];
        for (const [token, sess] of Object.entries(db.sessions)) {
          if (sess.adminId === id) delete db.sessions[token];
        }
        saveDb();
        logEvent('admin_removed', req, { email: rec.email, detail: `by ${admin.email}` });
        return sendJson(res, 200, { ok: true });
      }
    }
  }

  return sendJson(res, 404, { error: 'Unknown endpoint.' });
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
    { name: 'Password storage', state: 'ok', note: 'scrypt hash with a unique salt per account.' },
    { name: 'Session cookies', state: 'ok', note: 'HttpOnly, SameSite=Lax, 14-day expiry, server-side sessions.' },
    { name: 'Rate limits', state: limited > 0 ? 'warn' : 'ok', note: `${limited} limit hit(s) in the last hour.` },
    { name: 'Failed sign-ins', state: failed > 6 ? 'warn' : 'ok', note: `${failed} in the last hour.` },
    { name: 'IP bans', state: bannedIps > 0 ? 'active' : 'ok', note: `${bannedIps} address(es) blocked.` },
    { name: 'Blocked requests', state: blocked > 0 ? 'warn' : 'ok', note: `${blocked} request(s) refused in the last hour.` },
    { name: 'Sign-up probing', state: duplicates > 3 ? 'warn' : 'ok', note: `${duplicates} duplicate email attempt(s).` },
    { name: 'Discord gate', state: GATE_ACTIVE ? 'ok' : 'warn', note: GATE_ACTIVE ? `${outsiders} non-member sign-in(s) refused and ${leftServer} check(s) that found a member gone, in the last hour.` : 'Set DISCORD_CLIENT_SECRET to switch it on.' },
    { name: 'Membership recheck', state: GATE_ACTIVE ? 'ok' : 'warn', note: GATE_ACTIVE ? `Every ${Math.round(RECHECK_MS / 60000) || 1} minute(s), the site asks Discord again.` : 'Off with the gate.' },
    { name: 'Transport', state: 'warn', note: 'Set Secure cookies only after you add HTTPS.' },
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
/* router                                                            */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400).end('bad request');
    return;
  }

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end('method not allowed');
      return;
    }

    if (db.bans[clientIp(req)]) {
      logEvent('blocked_banned_ip', req, { detail: url.pathname });
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('This IP address is blocked.');
      return;
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      sendFile(res, path.join(PUBLIC_DIR, 'index.html'));
      return;
    }
    if (url.pathname === '/admin' || url.pathname === '/admin/') {
      sendFile(res, path.join(PUBLIC_DIR, 'admin.html'));
      return;
    }

    const clean = path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, '');
    const filePath = path.join(PUBLIC_DIR, clean);
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    sendFile(res, filePath);
  } catch (err) {
    console.error('request failed', err.message);
    if (!res.headersSent) sendJson(res, 400, { error: 'Bad request.' });
    else res.end();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`NVRL running on http://0.0.0.0:${PORT}`);
  console.log(`Admin email: ${ADMIN_EMAIL}`);
  console.log(`Admin password: ${ADMIN_PASSWORD}${process.env.ADMIN_PASSWORD ? '' : '  (default: set ADMIN_PASSWORD to change)'}`);
  console.log(`Discord gate: ${GATE_ACTIVE ? 'on' : 'off (set DISCORD_CLIENT_SECRET)'} · guild ${DISCORD_GUILD_ID}`);
  if (GATE_ACTIVE) {
    const span = RECHECK_MS >= 60000 ? `${Math.round(RECHECK_MS / 60000)} minute(s)` : `${Math.round(RECHECK_MS / 1000)} second(s)`;
    console.log(`Discord recheck every ${span}`);
  }
  startRechecks();
});
