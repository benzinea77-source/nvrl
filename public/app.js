'use strict';

/* ------------------------------------------------------------------ */
/* constants                                                          */
/* ------------------------------------------------------------------ */

const COLORS = [
  { name: 'Red', c1: '#ff5566', c2: '#a80d1b' },
  { name: 'Orange', c1: '#ffb066', c2: '#b55a10' },
  { name: 'Yellow', c1: '#ffe680', c2: '#a98a12' },
  { name: 'Green', c1: '#7bf0a6', c2: '#127a45' },
  { name: 'Blue', c1: '#7fb6ff', c2: '#1249a8' },
  { name: 'Purple', c1: '#c79dff', c2: '#5b1fb0' },
];

const KEYS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];

const PIPS = [0, 2, 3, 5, 6, 8];

const state = {
  user: null,
  rolls: [],
  predictions: [],
  gate: { active: false, open: true, message: '' },
  discordConfigured: false,
  discordInvite: 'https://discord.gg/mKt6MCPyn5',
  dice: [0, 2, 4, 1],
  tool: ['red', 'green', 'blue'],
  authMode: 'login',
  busy: false,
  tab: 'tracker',
};

/* ------------------------------------------------------------------ */
/* helpers                                                            */
/* ------------------------------------------------------------------ */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('on');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('on'), 2800);
}

function pct(value, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}

function fmtTime(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${d.toLocaleDateString(undefined, { month: 'short', day: '2-digit' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

function colorOf(key) {
  return COLORS[Math.max(0, KEYS.indexOf(String(key).toLowerCase()))];
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.method || 'GET',
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) {
    const error = new Error(data.error || `Request failed (${res.status})`);
    error.data = data;
    throw error;
  }
  return data;
}

function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

function normalCdf(z) {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

function chiSquareP(x, df) {
  if (x <= 0) return 1;
  const k = 2 / (9 * df);
  const z = (Math.cbrt(x / df) - (1 - k)) / Math.sqrt(k);
  return 1 - normalCdf(z);
}

/* ------------------------------------------------------------------ */
/* tabs                                                               */
/* ------------------------------------------------------------------ */

const VIEWS = {
  tracker: 'viewTracker',
  tool: 'viewTool',
  predictions: 'viewPredictions',
  stats: 'viewStats',
  fairness: 'viewFairness',
};

function showTab(name) {
  if (!VIEWS[name]) name = 'tracker';
  state.tab = name;
  for (const [key, id] of Object.entries(VIEWS)) {
    const el = $(`#${id}`);
    if (el) el.hidden = key !== name;
  }
  $$('.section-tab').forEach((tab) => {
    const on = tab.dataset.tab === name;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  if (history.replaceState) history.replaceState(null, '', `#${name}`);
}

/* ------------------------------------------------------------------ */
/* dice board                                                         */
/* ------------------------------------------------------------------ */

function paintDie(el, index) {
  const color = COLORS[index];
  el.style.setProperty('--c1', color.c1);
  el.style.setProperty('--c2', color.c2);
  el.querySelector('.die-label').textContent = color.name;
  el.setAttribute('aria-label', `${color.name} die. Click to change colour.`);
}

function buildDice() {
  const row = $('#diceRow');
  row.innerHTML = '';
  state.dice.forEach((colorIndex, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'die';
    btn.dataset.index = String(i);
    btn.innerHTML = `
      <span class="die-face"></span>
      <span class="pips">${Array.from({ length: 9 }, () => '<i></i>').join('')}</span>
      <span class="die-label"></span>`;
    btn.querySelectorAll('.pips i').forEach((pip, idx) => {
      if (PIPS.includes(idx)) pip.classList.add('pip-on');
    });
    paintDie(btn, colorIndex);
    btn.addEventListener('click', () => {
      state.dice[i] = (state.dice[i] + 1) % COLORS.length;
      paintDie(btn, state.dice[i]);
    });
    row.appendChild(btn);
  });
}

/* ------------------------------------------------------------------ */
/* stats                                                              */
/* ------------------------------------------------------------------ */

function computeStats() {
  const diceStream = [];
  for (const roll of state.rolls) diceStream.push(...roll.row);
  const total = diceStream.length;
  const counts = new Array(COLORS.length).fill(0);
  for (const c of diceStream) counts[c] += 1;

  const expected = total / COLORS.length;
  let chi2 = 0;
  if (total > 0) {
    for (const count of counts) chi2 += (count - expected) ** 2 / expected;
  }
  const pValue = total > 0 ? chiSquareP(chi2, COLORS.length - 1) : null;

  let streak = 0;
  let streakColor = null;
  if (diceStream.length) {
    streakColor = diceStream[diceStream.length - 1];
    for (let i = diceStream.length - 1; i >= 0; i -= 1) {
      if (diceStream[i] !== streakColor) break;
      streak += 1;
    }
  }

  let gap = 0;
  let gapColor = null;
  if (diceStream.length) {
    let worst = -1;
    for (let c = 0; c < COLORS.length; c += 1) {
      let back = diceStream.length;
      for (let i = diceStream.length - 1; i >= 0; i -= 1) {
        if (diceStream[i] === c) { back = diceStream.length - 1 - i; break; }
      }
      if (back > worst) { worst = back; gapColor = c; }
    }
    gap = worst;
  }

  return { total, counts, chi2, pValue, streak, streakColor, gap, gapColor };
}

function freqMarkup(counts, total) {
  return COLORS.map((color, i) => {
    const share = total ? counts[i] / total : 0;
    return `
      <div class="freq">
        <span class="freq-name"><span class="freq-dot" style="background:${color.c1};color:${color.c1}"></span>${color.name}</span>
        <span class="freq-bar" style="--bar:${color.c1}"><i style="width:${(share * 100).toFixed(1)}%"></i></span>
        <span class="freq-count">${counts[i]} · ${total ? pct(share, 1) : '—'}</span>
      </div>`;
  }).join('');
}

function renderStats() {
  const s = computeStats();
  $('#diceCount').textContent = `${s.total} dice`;
  $('#diceCount2').textContent = `${s.total} dice`;
  $('#freqList').innerHTML = freqMarkup(s.counts, s.total);
  $('#freqList2').innerHTML = freqMarkup(s.counts, s.total);

  if (s.total < 30) {
    $('#chiValue').textContent = s.total ? `${s.chi2.toFixed(1)}` : '—';
    $('#chiNote').textContent = `Add ${30 - s.total} more dice for a usable test.`;
  } else {
    $('#chiValue').textContent = s.chi2.toFixed(1);
    $('#chiNote').textContent = `p = ${s.pValue.toFixed(3)} · ${s.pValue < 0.05 ? 'unusual spread' : 'looks uniform'}`;
  }

  const streakText = s.streak ? `${s.streak}× ${COLORS[s.streakColor].name}` : '—';
  const gapText = s.total ? `${s.gap} · ${COLORS[s.gapColor].name}` : '—';
  $('#streakValue').textContent = streakText;
  $('#streakValue2').textContent = streakText;
  $('#gapValue').textContent = gapText;
  $('#gapValue2').textContent = gapText;
}

/* ------------------------------------------------------------------ */
/* edge test                                                          */
/* ------------------------------------------------------------------ */

function backtest() {
  const rolls = state.rolls;
  const predict = window.NVRLPredict ? window.NVRLPredict.predictColor : null;
  let hits = 0;
  let trials = 0;
  let chanceSum = 0;
  const prior = [];
  const stream = [];

  for (let r = 0; r < rolls.length; r += 1) {
    const roll = rolls[r];
    const row = Array.isArray(roll.row) ? roll.row : [];
    if (predict && stream.length >= 3 && row.length) {
      const inputs = stream.slice(-3).map((c) => KEYS[c] || 'red');
      const result = predict(inputs, prior);
      const guessIndex = KEYS.indexOf(result.guess);
      trials += 1;
      chanceSum += 1 - (5 / 6) ** row.length;
      if (row.includes(guessIndex)) hits += 1;
    }
    prior.push(roll);
    stream.push(...row);
  }

  const rate = trials ? hits / trials : null;
  const chance = trials ? chanceSum / trials : 1 - (5 / 6) ** 4;
  const se = trials ? Math.sqrt((chance * (1 - chance)) / trials) : 0;
  const z = trials ? (rate - chance) / se : 0;

  $('#btHits').textContent = trials ? String(hits) : '—';
  $('#btTrials').textContent = trials ? String(trials) : '—';
  $('#btRate').textContent = trials ? pct(rate, 1) : '—';
  $('#btChance').textContent = pct(chance, 2);

  const pill = $('#verdictPill');
  const box = $('#verdictBox');
  box.classList.remove('good', 'bad');

  if (trials < 10) {
    pill.textContent = 'No data';
    pill.className = 'pill';
    box.textContent = 'Log ten or more rolls. This panel shows if the tool rule beats chance, or if it only fits noise.';
    return;
  }

  const diff = rate - chance;
  if (Math.abs(z) < 1.96) {
    pill.textContent = 'Within luck';
    pill.className = 'pill good';
    box.textContent = `${hits} hits in ${trials} rolls is ${pct(rate, 1)} against ${pct(chance, 2)} by chance. z = ${z.toFixed(2)}, so this is normal luck. The rule found no edge.`;
  } else if (diff > 0) {
    pill.textContent = 'Above chance';
    pill.className = 'pill warn';
    box.textContent = `${hits} hits in ${trials} rolls is ${pct(rate, 1)}. z = ${z.toFixed(2)}. This is a small sample that happened to fit. Replay it on new rolls before you trust it, and expect it to fall back to ${pct(chance, 2)}.`;
  } else {
    pill.textContent = 'Below chance';
    pill.className = 'pill bad';
    box.textContent = `${hits} hits in ${trials} rolls is ${pct(rate, 1)}. z = ${z.toFixed(2)}. The fitted rule is worse than chance, which is what an over-fitted model does.`;
  }
}

/* ------------------------------------------------------------------ */
/* roll history                                                       */
/* ------------------------------------------------------------------ */

function renderHistory() {
  const list = $('#historyList');
  $('#historyCount').textContent = `${state.rolls.length} roll${state.rolls.length === 1 ? '' : 's'}`;
  if (!state.rolls.length) {
    list.innerHTML = '<p class="empty">No rolls yet. Log one above.</p>';
    return;
  }
  list.innerHTML = state.rolls
    .slice(-60)
    .reverse()
    .map((roll) => `
      <div class="history-row">
        <span class="history-time">${fmtTime(roll.t)}</span>
        ${roll.row.map((c) => `<span class="chip" style="--chip:linear-gradient(150deg, ${COLORS[c].c1}, ${COLORS[c].c2});color:${COLORS[c].c1}" title="${COLORS[c].name}"></span>`).join('')}
        <span class="history-kind">${roll.kind === 'shift' ? 'shift · 1 new' : 'roll · 4 new'}</span>
      </div>`)
    .join('');
}

/* ------------------------------------------------------------------ */
/* colour tool                                                        */
/* ------------------------------------------------------------------ */

function buildSelects() {
  const wrap = $('#colorSelects');
  wrap.innerHTML = '';
  state.tool.forEach((value, i) => {
    const field = document.createElement('label');
    field.className = 'select-field';
    field.innerHTML = `<span>Die ${i + 1}</span>`;
    const select = document.createElement('select');
    select.className = 'color-select';
    select.dataset.index = String(i);
    for (const key of KEYS) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = colorOf(key).name;
      if (key === value) option.selected = true;
      select.appendChild(option);
    }
    select.style.setProperty('--c', colorOf(value).c1);
    select.addEventListener('change', () => {
      state.tool[i] = select.value;
      select.style.setProperty('--c', colorOf(select.value).c1);
    });
    field.appendChild(select);
    wrap.appendChild(field);
  });
}

function renderGate() {
  const gate = state.gate || {};
  const open = !!gate.open;
  $('#gateBox').hidden = open;
  $('#predictBtn').disabled = !open;
  $('#inviteBtn').href = gate.invite || state.discordInvite;

  const recheck = $('#gateRecheckBtn');
  const canRecheck = !open && !!state.discordConfigured && !!state.user && !!state.user.discord;
  recheck.hidden = !canRecheck;
  if (!canRecheck) recheck.disabled = false;

  const checkedAt = state.user && state.user.discord ? state.user.discord.checkedAt : null;
  const meta = $('#gateMeta');
  meta.hidden = open || !checkedAt;
  if (!meta.hidden) meta.textContent = `Last Discord check: ${fmtTime(checkedAt)}.`;

  if (open) {
    $('#gateText').textContent = '';
    return;
  }
  if (!state.discordConfigured) {
    $('#gateText').textContent =
      'The Discord app secret is not set on this site yet. Add DISCORD_CLIENT_SECRET and the gate turns on.';
  } else if (gate.reason === 'no-discord') {
    $('#gateText').textContent = 'Sign in with Discord. The site then checks if you are inside the NVRL server.';
  } else if (gate.reason === 'not-in-server') {
    $('#gateText').textContent = 'Your Discord account is not in the NVRL server. Join it, then sign in with Discord again.';
  } else if (gate.reason === 'verify-again') {
    $('#gateText').textContent = 'Your Discord check is out of date. Sign in with Discord once more to renew it.';
  } else {
    $('#gateText').textContent = gate.message || 'The tool is locked.';
  }
}

async function recheckDiscord() {
  if (!state.user || state.busy) return;
  const btn = $('#gateRecheckBtn');
  state.busy = true;
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const data = await api('/api/auth/discord/recheck', { method: 'POST' });
    if (data.gate) state.gate = data.gate;
    if (state.user.discord && data.checkedAt) state.user.discord.checkedAt = data.checkedAt;
    renderGate();
    renderUser();
    toast(state.gate.open ? 'Discord member verified. The tool is open.' : 'Still not in the NVRL server.');
  } catch (err) {
    if (err.data && err.data.gate) state.gate = err.data.gate;
    renderGate();
    toast(err.message);
  } finally {
    state.busy = false;
    btn.textContent = 'Check again';
    btn.disabled = false;
  }
}

function renderPredictions() {
  const list = state.predictions;
  $('#predCount').textContent = `${list.length} use${list.length === 1 ? '' : 's'}`;
  $('#toolUses').textContent = `${list.length} use${list.length === 1 ? '' : 's'}`;

  $('#predList').innerHTML = list.length
    ? list
        .slice()
        .reverse()
        .slice(0, 80)
        .map((p) => `
        <div class="history-row pred-row">
          <span class="history-time">${fmtTime(p.t)}</span>
          ${p.dice.map((key) => `<span class="chip" style="--chip:linear-gradient(150deg, ${colorOf(key).c1}, ${colorOf(key).c2});color:${colorOf(key).c1}" title="${colorOf(key).name}"></span>`).join('')}
          <span class="pred-arrow" aria-hidden="true">→</span>
          <span class="pred-guess" style="color:${colorOf(p.guess).c1}">${colorOf(p.guess).name}</span>
        </div>`)
        .join('')
    : '<p class="empty">No predictions yet. Open the colour tool.</p>';

  $('#predTotal').textContent = String(list.length);
  const guessCounts = {};
  for (const p of list) guessCounts[p.guess] = (guessCounts[p.guess] || 0) + 1;
  const top = Object.entries(guessCounts).sort((a, b) => b[1] - a[1])[0];
  $('#predTop').textContent = top ? colorOf(top[0]).name : '—';
  $('#predDays').textContent = list.length ? fmtTime(list[list.length - 1].t) : '—';

  const counts = KEYS.map((key) => guessCounts[key] || 0);
  $('#predFreq').innerHTML = freqMarkup(counts, list.length);
}

async function useTool() {
  if (state.busy) return;
  if (!state.user) {
    openAuth('login');
    toast('Sign in first.');
    return;
  }
  if (!state.gate.open) {
    renderGate();
    toast('The tool is locked. Read the Discord gate above the colours.');
    return;
  }
  state.busy = true;
  $('#predictBtn').disabled = true;
  try {
    const data = await api('/api/predict', { method: 'POST', body: { dice: state.tool } });
    state.predictions = data.predictions || state.predictions;
    const color = colorOf(data.guess);
    $('#resultCard').style.setProperty('--r', color.c1);
    $('#resultCard').classList.add('filled');
    $('#resultValue').textContent = color.name;
    $('#resultRule').textContent = `${data.rule}. ${data.used} saved use${data.used === 1 ? '' : 's'}.`;
    renderPredictions();
    showTab('tool');
  } catch (err) {
    if (err.data && err.data.gate) {
      state.gate = err.data.gate;
      renderGate();
    }
    toast(err.message);
  } finally {
    state.busy = false;
    $('#predictBtn').disabled = !state.gate.open;
  }
}

/* ------------------------------------------------------------------ */
/* profile + auth                                                     */
/* ------------------------------------------------------------------ */

function applyAccent(accent) {
  const value = ['red', 'crimson', 'chrome', 'steel'].includes(accent) ? accent : 'red';
  document.body.dataset.accent = value;
  $$('.swatch').forEach((s) => s.classList.toggle('active', s.dataset.accent === value));
}

function renderUser() {
  const user = state.user;
  const logged = !!user;

  $('#profileLoggedOut').hidden = logged;
  $('#profileLoggedIn').hidden = !logged;
  $('#savedPill').textContent = logged ? 'Saved' : 'Local only';
  $('#savedPill').className = logged ? 'pill good' : 'pill';

  if (!logged) {
    $('#cornerName').textContent = 'Guest';
    $('#avatarChip').textContent = '?';
    return;
  }

  const initial = (user.username || user.email || 'N').trim().charAt(0).toUpperCase();
  $('#cornerName').textContent = user.username;
  $('#avatarChip').textContent = initial;
  $('#profileAvatar').textContent = initial;
  $('#profileName').textContent = user.username;
  $('#profileEmail').textContent = user.email;
  $('#usernameInput').value = user.username;
  $('#bioInput').value = user.bio || '';
  applyAccent(user.accent);

  const badges = [];
  if (user.discord) {
    badges.push(user.discord.inGuild
      ? `<span class="badge ok">Discord member</span>`
      : `<span class="badge warn">Not in server</span>`);
  } else {
    badges.push('<span class="badge">No Discord</span>');
  }
  if (state.gate.active) {
    badges.push(state.gate.open ? '<span class="badge ok">Tool open</span>' : '<span class="badge warn">Tool locked</span>');
  } else {
    badges.push('<span class="badge">Gate off</span>');
  }
  $('#profileBadges').innerHTML = badges.join('');
}

function renderSession(session) {
  if (!session) return;
  $('#sessionIp').textContent = session.ip;
  $('#sessionUa').textContent = session.ua.length > 80 ? `${session.ua.slice(0, 78)}…` : session.ua;
  $('#sessionSince').textContent = fmtTime(session.since);
}

async function loadMe() {
  try {
    const data = await api('/api/me');
    state.user = data.user;
    state.rolls = data.rolls || [];
    state.predictions = data.predictions || [];
    state.gate = data.gate || state.gate;
    state.discordConfigured = !!data.discordConfigured;
    if (data.discordInvite) state.discordInvite = data.discordInvite;
    $('#inviteBtn').href = state.discordInvite;
    renderUser();
    renderSession(data.session);
    renderGate();
    renderStats();
    renderHistory();
    renderPredictions();
    backtest();
  } catch (err) {
    console.warn(err.message);
  }
}

function openAuth(mode = 'login') {
  state.authMode = mode;
  $('#authError').textContent = '';
  $('#authModal').classList.add('open');
  $('#authModal').setAttribute('aria-hidden', 'false');
  setAuthMode(mode);
  setTimeout(() => $('#authEmail').focus(), 120);
}

function closeAuth() {
  $('#authModal').classList.remove('open');
  $('#authModal').setAttribute('aria-hidden', 'true');
}

function setAuthMode(mode) {
  state.authMode = mode;
  $$('.tab[data-mode]').forEach((t) => t.classList.toggle('active', t.dataset.mode === mode));
  const register = mode === 'register';
  $('#authTitle').textContent = register ? 'Create account' : 'Sign in';
  $('#authSubmit').textContent = register ? 'Create account' : 'Sign in';
  $('#authPassword').autocomplete = register ? 'new-password' : 'current-password';
  $('#usernameField').hidden = !register;
  $('#authError').textContent = '';
}

async function submitAuth(event) {
  event.preventDefault();
  if (state.busy) return;
  const email = $('#authEmail').value.trim();
  const password = $('#authPassword').value;
  const username = $('#authUsername').value.trim();
  state.busy = true;
  $('#authSubmit').disabled = true;
  try {
    const registering = state.authMode === 'register';
    const path = registering ? '/api/auth/register' : '/api/auth/login';
    const body = registering ? { email, password, username } : { email, password };
    const data = await api(path, { method: 'POST', body });
    state.user = data.user;
    if (data.gate) state.gate = data.gate;
    closeAuth();
    await loadMe();
    toast(registering ? 'Account created.' : 'Signed in.');
  } catch (err) {
    $('#authError').textContent = err.message;
  } finally {
    state.busy = false;
    $('#authSubmit').disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* drawers                                                            */
/* ------------------------------------------------------------------ */

function openDrawer(which) {
  const drawer = which === 'profile' ? $('#profileDrawer') : $('#menuDrawer');
  closeDrawers();
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  $('#scrim').classList.add('on');
  (which === 'profile' ? $('#profileBtn') : $('#menuBtn')).setAttribute('aria-expanded', 'true');
}

function closeDrawers() {
  $$('.drawer').forEach((d) => {
    d.classList.remove('open');
    d.setAttribute('aria-hidden', 'true');
  });
  $('#scrim').classList.remove('on');
  $('#profileBtn').setAttribute('aria-expanded', 'false');
  $('#menuBtn').setAttribute('aria-expanded', 'false');
}

/* ------------------------------------------------------------------ */
/* odds                                                               */
/* ------------------------------------------------------------------ */

function renderOdds() {
  const n = Number($('#diceRange').value);
  const chance = 1 - (5 / 6) ** n;
  $('#oddsValue').textContent = pct(chance, 2);
  $('#oddsNote').textContent = n === 1 ? 'on one die' : `on at least one of ${n} dice`;
}

/* ------------------------------------------------------------------ */
/* wiring                                                             */
/* ------------------------------------------------------------------ */

function wire() {
  buildDice();
  buildSelects();

  $('#profileBtn').addEventListener('click', () => openDrawer('profile'));
  $('#menuBtn').addEventListener('click', () => openDrawer('menu'));
  $('#scrim').addEventListener('click', closeDrawers);
  $$('[data-close-drawer]').forEach((el) => el.addEventListener('click', closeDrawers));

  $$('[data-tab]').forEach((el) => {
    el.addEventListener('click', (event) => {
      event.preventDefault();
      closeDrawers();
      showTab(el.dataset.tab);
      window.scrollTo({ top: 120, behavior: 'smooth' });
    });
  });
  $('#sectionTabs').addEventListener('click', (event) => {
    const tab = event.target.closest('.section-tab');
    if (tab) showTab(tab.dataset.tab);
  });

  $('#openAuthBtn').addEventListener('click', () => openAuth('login'));
  $('#authClose').addEventListener('click', closeAuth);
  $('#authForm').addEventListener('submit', submitAuth);
  $$('.tab[data-mode]').forEach((tab) => tab.addEventListener('click', () => setAuthMode(tab.dataset.mode)));
  $('#authModal').addEventListener('click', (e) => { if (e.target.id === 'authModal') closeAuth(); });

  $('#accentSwatches').addEventListener('click', (e) => {
    const swatch = e.target.closest('.swatch');
    if (!swatch) return;
    applyAccent(swatch.dataset.accent);
  });

  $('#saveProfileBtn').addEventListener('click', async () => {
    if (!state.user) return openAuth('login');
    try {
      const data = await api('/api/profile', {
        method: 'POST',
        body: {
          username: $('#usernameInput').value.trim(),
          bio: $('#bioInput').value.trim(),
          accent: document.body.dataset.accent,
        },
      });
      state.user = data.user;
      renderUser();
      toast('Profile saved.');
    } catch (err) {
      toast(err.message);
    }
  });

  $('#logoutBtn').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch { /* ignore */ }
    state.user = null;
    state.rolls = [];
    state.predictions = [];
    renderUser();
    renderStats();
    renderHistory();
    renderPredictions();
    backtest();
    renderGate();
    toast('Signed out.');
  });

  $('#logBtn').addEventListener('click', async () => {
    const row = [...state.dice];
    if (state.user) {
      try {
        const data = await api('/api/rolls', { method: 'POST', body: { row } });
        state.rolls = data.rolls;
      } catch (err) {
        toast(err.message);
        return;
      }
    } else {
      state.rolls.push({ t: Date.now(), row, kind: 'roll' });
    }
    renderStats();
    renderHistory();
    backtest();
    $('#logHint').textContent = `Logged ${row.map((c) => COLORS[c].name).join(', ')}.`;
    if (!state.user) toast('Saved on this device. Sign in to keep the history.');
  });

  $('#undoBtn').addEventListener('click', async () => {
    if (!state.rolls.length) return;
    if (state.user) {
      try {
        const data = await api('/api/rolls/undo', { method: 'POST' });
        state.rolls = data.rolls;
      } catch (err) {
        toast(err.message);
        return;
      }
    } else {
      state.rolls.pop();
    }
    renderStats();
    renderHistory();
    backtest();
    $('#logHint').textContent = 'Last roll removed.';
  });

  $('#clearBtn').addEventListener('click', async () => {
    if (!state.rolls.length) return;
    if (!confirm('Clear the whole dice history?')) return;
    if (state.user) {
      try {
        await api('/api/rolls', { method: 'DELETE' });
      } catch (err) {
        toast(err.message);
        return;
      }
    }
    state.rolls = [];
    renderStats();
    renderHistory();
    backtest();
    $('#logHint').textContent = 'History cleared.';
  });

  $('#predictBtn').addEventListener('click', useTool);
  $('#gateRecheckBtn').addEventListener('click', recheckDiscord);

  /* Keep the gate honest while the page stays open. */
  setInterval(() => {
    if (state.user && document.visibilityState === 'visible') loadMe();
  }, 5 * 60 * 1000);

  $('#clearPredsBtn').addEventListener('click', async () => {
    if (!state.predictions.length) return;
    if (!confirm('Clear the prediction history?')) return;
    try {
      await api('/api/predictions', { method: 'DELETE' });
      state.predictions = [];
      renderPredictions();
      toast('Prediction history cleared.');
    } catch (err) {
      toast(err.message);
    }
  });

  $('#diceRange').addEventListener('input', renderOdds);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeDrawers();
      closeAuth();
    }
  });
}

function handleQuery() {
  const params = new URLSearchParams(location.search);
  const discord = params.get('discord');
  if (!discord) return;
  const messages = {
    member: 'Discord member verified. The tool is open.',
    notmember: 'You are not in the NVRL Discord server, so the tool stays locked.',
    blocked: 'This account is blocked.',
    unconfigured: 'Discord login is not set up yet. Add DISCORD_CLIENT_SECRET.',
    error: 'Discord sign-in did not finish. Try again.',
  };
  toast(messages[discord] || 'Discord sign-in finished.');
  history.replaceState(null, '', location.pathname);
}

wire();
renderOdds();
applyAccent('red');
showTab(location.hash.replace('#', '') || 'tracker');
handleQuery();
loadMe();
