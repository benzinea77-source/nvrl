'use strict';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  view: 'overview',
  role: null,
  users: [],
  bans: {},
  events: [],
  security: null,
  admins: [],
  timer: null,
  search: '',
};

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('on');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('on'), 2600);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.method || 'GET',
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (res.status === 401) {
    showLogin();
    throw new Error(data.error || 'Admin session required.');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));

function when(ms) {
  if (!ms) return '—';
  const diff = Date.now() - ms;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.round(diff / 60000)} min ago`;
  if (diff < 86400000) return `${Math.round(diff / 3600000)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: '2-digit' });
}

/* ------------------------------------------------------------------ */
/* auth                                                              */
/* ------------------------------------------------------------------ */

function showLogin() {
  $('#loginPanel').hidden = false;
  $('#adminApp').hidden = true;
  $('#adminWho').textContent = 'Not signed in';
  $('#refreshBtn').hidden = true;
  $('#adminLogoutBtn').hidden = true;
  clearInterval(state.timer);
  state.timer = null;
}

function showApp(email, role) {
  state.role = role === 'owner' ? 'owner' : 'admin';
  $('#loginPanel').hidden = true;
  $('#adminApp').hidden = false;
  $('#adminWho').textContent = `${email} · ${state.role}`;
  $('#refreshBtn').hidden = false;
  $('#adminLogoutBtn').hidden = false;
  $('#teamTab').hidden = state.role !== 'owner';
}

async function trySession() {
  try {
    const data = await api('/api/admin/overview');
    showApp(data.admin.email, data.admin.role);
    renderOverview(data);
    await loadUsers();
    await loadEvents();
    startAutoRefresh();
  } catch {
    showLogin();
  }
}

/* ------------------------------------------------------------------ */
/* render                                                            */
/* ------------------------------------------------------------------ */

function renderSecurity(security, target) {
  if (!security) return;
  const ring = target === 'ov' ? $('#ovScoreRing') : $('#secRing');
  const score = target === 'ov' ? $('#ovScore') : $('#secScore');
  ring.style.setProperty('--angle', `${(security.score / 100) * 360}deg`);
  score.textContent = String(security.score);

  if (target === 'ov') {
    $('#ovGrade').textContent = `Grade ${security.grade}`;
    $('#ovScoreNote').textContent = `${security.failed} failed sign-in(s), ${security.limited} rate limit hit(s), ${security.bannedIps} blocked address(es) in the last hour.`;
    const pill = $('#ovSecPill');
    pill.textContent = security.score >= 90 ? 'Healthy' : security.score >= 70 ? 'Watch' : 'At risk';
    pill.className = `pill ${security.score >= 90 ? 'good' : 'warn'}`;
    return;
  }

  $('#secGrade').textContent = `Grade ${security.grade}`;
  $('#secCounts').textContent = `${security.failed} failed sign-in(s) · ${security.limited} limit hit(s) · ${security.blocked} blocked request(s) · ${security.duplicates} duplicate sign-up attempt(s) · ${security.outsiders || 0} non-member Discord sign-in(s).`;
  const pill = $('#secPill');
  pill.textContent = security.score >= 90 ? 'Healthy' : security.score >= 70 ? 'Watch' : 'At risk';
  pill.className = `pill ${security.score >= 90 ? 'good' : 'warn'}`;

  $('#secChecks').innerHTML = security.checks.map((c) => `
    <div class="check ${esc(c.state)}">
      <i></i>
      <div><b>${esc(c.name)}</b><p>${esc(c.note)}</p></div>
    </div>`).join('');
}

function renderOverview(data) {
  const c = data.counts;
  $('#kpiUsers').textContent = c.users;
  $('#kpiActive').textContent = c.activeToday;
  $('#kpiSessions').textContent = c.sessions;
  $('#kpiBans').textContent = c.bannedIps;
  $('#kpiRolls').textContent = c.rolls;
  $('#kpiPreds').textContent = c.predictions;
  $('#kpiMembers').textContent = c.discordMembers;
  $('#kpiBlockedUsers').textContent = c.bannedUsers;
  renderSecurity(data.security, 'ov');
}

async function loadEvents() {
  const data = await api('/api/admin/events');
  state.events = data.events;
  const rows = data.events.slice(0, 8);
  $('#ovEvents').innerHTML = rows.length
    ? rows.map((e) => `
        <div class="mini-row">
          <time>${when(e.t)}</time>
          <span>${esc(e.type.replace(/_/g, ' '))}${e.email ? ` · ${esc(e.email)}` : ''}</span>
          <span class="tag">${esc(e.ip)}</span>
        </div>`).join('')
    : '<p class="empty">No events yet.</p>';

  $('#eventCount').textContent = String(data.events.length);
  $('#eventTable').innerHTML = data.events.map((e) => `
    <tr>
      <td class="mono">${new Date(e.t).toLocaleString()}</td>
      <td>${esc(e.type)}</td>
      <td>${e.email ? esc(e.email) : '—'}</td>
      <td class="mono">${esc(e.ip)}</td>
      <td><span class="truncate" title="${esc(e.detail || '')}">${e.detail ? esc(e.detail) : '—'}</span></td>
    </tr>`).join('') || '<tr><td colspan="5">No events.</td></tr>';
}

async function loadUsers() {
  const data = await api('/api/admin/users');
  state.users = data.users;
  renderUsers();
}

function renderUsers() {
  const q = state.search.toLowerCase();
  const rows = state.users.filter((u) => !q
    || (u.email || '').toLowerCase().includes(q)
    || (u.username || '').toLowerCase().includes(q)
    || (u.ip || '').includes(q));
  $('#userTable').innerHTML = rows.map((u) => `
    <tr>
      <td>
        <b>${esc(u.username || '—')}</b><br />
        <span class="fine">${esc(u.email)}</span>
        ${u.bio ? `<br /><span class="fine">${esc(u.bio)}</span>` : ''}
      </td>
      <td>${u.discord
        ? (u.discord.inGuild ? `<span class="tag ok">member</span><br /><span class="fine">${esc(u.discord.tag || '')}</span>` : `<span class="tag warn">left</span><br /><span class="fine">${esc(u.discord.tag || '')}</span>`)
        : '<span class="tag">none</span>'}</td>
      <td class="mono">${esc(u.ip || '—')}</td>
      <td class="mono">${u.logins}</td>
      <td>${when(u.lastSeen)}</td>
      <td class="mono">${u.rolls}</td>
      <td class="mono">${u.predictions}</td>
      <td>${u.banned ? '<span class="tag bad">blocked</span>' : u.bannedIp ? '<span class="tag warn">IP banned</span>' : '<span class="tag ok">active</span>'}</td>
      <td>
        <button class="row-btn ${u.banned ? '' : 'danger'}" data-user="${esc(u.id)}" data-banned="${u.banned ? '1' : '0'}">
          ${u.banned ? 'Unblock user' : 'Block user'}
        </button>
        ${u.ip ? `<button class="row-btn danger" data-banip="${esc(u.ip)}">Ban IP</button>` : ''}
      </td>
    </tr>`).join('') || '<tr><td colspan="9">No accounts yet.</td></tr>';
}

async function loadSecurity() {
  const data = await api('/api/admin/security');
  state.security = data.security;
  state.bans = data.bans;
  renderSecurity(data.security, 'sec');

  $('#suspTable').innerHTML = data.ips.map((row) => `
    <tr>
      <td class="mono">${esc(row.ip)}</td>
      <td class="mono">${row.hits}</td>
      <td>${when(row.last)}</td>
      <td>${Object.keys(row.types).map((t) => `<span class="tag warn">${esc(t.replace(/_/g, ' '))}</span>`).join(' ')}
        <button class="row-btn danger" data-banip="${esc(row.ip)}">Ban</button></td>
    </tr>`).join('') || '<tr><td colspan="4">Nothing suspicious.</td></tr>';

  renderBans();
}

function renderBans() {
  const entries = Object.entries(state.bans).sort((a, b) => b[1].t - a[1].t);
  $('#banCount').textContent = String(entries.length);
  $('#banTable').innerHTML = entries.map(([ip, info]) => `
    <tr>
      <td class="mono">${esc(ip)}</td>
      <td>${esc(info.reason || '—')}</td>
      <td>${when(info.t)}</td>
      <td>${esc(info.by || 'admin')}<br /><span class="fine">${esc(info.role || '')}</span></td>
      <td><button class="row-btn" data-unban="${esc(ip)}">Unban</button></td>
    </tr>`).join('') || '<tr><td colspan="5">No banned addresses.</td></tr>';
}

async function loadTeam() {
  if (state.role !== 'owner') return;
  const data = await api('/api/admin/admins');
  state.admins = data.admins;
  $('#teamTable').innerHTML = data.admins.map((a) => `
    <tr>
      <td>${esc(a.email)}</td>
      <td><span class="tag ${a.role === 'owner' ? 'ok' : ''}">${esc(a.role)}</span></td>
      <td>${a.addedAt ? when(a.addedAt) : 'fixed'}</td>
      <td>${when(a.lastLogin)}</td>
      <td>${a.permanent ? '—' : `<button class="row-btn danger" data-admin="${esc(a.id)}">Remove</button>`}</td>
    </tr>`).join('') || '<tr><td colspan="5">No admins.</td></tr>';
}

/* ------------------------------------------------------------------ */
/* actions                                                           */
/* ------------------------------------------------------------------ */

async function banIp(ip, reason) {
  if (!ip) return;
  try {
    const data = await api('/api/admin/ban', { method: 'POST', body: { ip, reason } });
    state.bans = data.bans;
    renderBans();
    toast(`Banned ${ip}.`);
    await refresh();
  } catch (err) {
    toast(err.message);
  }
}

async function unbanIp(ip) {
  try {
    const data = await api('/api/admin/unban', { method: 'POST', body: { ip } });
    state.bans = data.bans;
    renderBans();
    toast(`Unbanned ${ip}.`);
  } catch (err) {
    toast(err.message);
  }
}

async function setUserBan(id, banned) {
  try {
    await api('/api/admin/user-ban', { method: 'POST', body: { id, banned } });
    toast(banned ? 'User blocked.' : 'User unblocked.');
    await loadUsers();
    await loadEvents();
  } catch (err) {
    toast(err.message);
  }
}

async function refresh() {
  try {
    const overview = await api('/api/admin/overview');
    renderOverview(overview);
    if (state.view === 'users') await loadUsers();
    if (state.view === 'security') await loadSecurity();
    if (state.view === 'events') await loadEvents();
    if (state.view === 'team') await loadTeam();
  } catch { /* session ended; showLogin already ran */ }
}

function switchView(view) {
  if (view === 'team' && state.role !== 'owner') view = 'overview';
  state.view = view;
  $$('.tab[data-view]').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  ['overview', 'users', 'security', 'events', 'team'].forEach((name) => {
    const el = $(`#view${name.charAt(0).toUpperCase()}${name.slice(1)}`);
    if (el) el.hidden = name !== view;
  });
  if (view === 'users') loadUsers().catch((e) => toast(e.message));
  if (view === 'security') loadSecurity().catch((e) => toast(e.message));
  if (view === 'events') loadEvents().catch((e) => toast(e.message));
  if (view === 'team') loadTeam().catch((e) => toast(e.message));
  if (view === 'overview') refresh();
}

function startAutoRefresh() {
  clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (document.hidden) return;
    refresh();
  }, 25000);
}

/* ------------------------------------------------------------------ */
/* wiring                                                            */
/* ------------------------------------------------------------------ */

$('#adminForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('#adminError').textContent = '';
  try {
    const data = await api('/api/admin/login', {
      method: 'POST',
      body: { email: $('#adminEmail').value.trim(), password: $('#adminPass').value },
    });
    showApp(data.email, data.role);
    await loadUsers();
    await loadEvents();
    await refresh();
    startAutoRefresh();
  } catch (err) {
    $('#adminError').textContent = err.message;
  }
});

$('#adminLogoutBtn').addEventListener('click', async () => {
  try { await api('/api/admin/logout', { method: 'POST' }); } catch { /* ignore */ }
  showLogin();
  $('#adminPass').value = '';
});

$('#refreshBtn').addEventListener('click', async () => {
  await loadEvents();
  await refresh();
  toast('Refreshed.');
});

$('#goEvents').addEventListener('click', () => switchView('events'));

$('#adminTabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.tab[data-view]');
  if (tab) switchView(tab.dataset.view);
});

$('#userSearch').addEventListener('input', (e) => {
  state.search = e.target.value;
  renderUsers();
});

$('#userTable').addEventListener('click', (e) => {
  const banBtn = e.target.closest('[data-banip]');
  if (banBtn) {
    banIp(banBtn.dataset.banip, 'manual ban from user list');
    return;
  }
  const userBtn = e.target.closest('[data-user]');
  if (userBtn) {
    const banned = userBtn.dataset.banned === '1';
    setUserBan(userBtn.dataset.user, !banned);
  }
});

$('#suspTable').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-banip]');
  if (btn) banIp(btn.dataset.banip, 'suspicious activity');
});

$('#banTable').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-unban]');
  if (btn) unbanIp(btn.dataset.unban);
});

$('#banForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const ip = $('#banIp').value.trim();
  const reason = $('#banReason').value.trim() || 'manual';
  banIp(ip, reason);
  $('#banIp').value = '';
  $('#banReason').value = '';
});

$('#teamForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#teamError').textContent = '';
  try {
    await api('/api/admin/admins', {
      method: 'POST',
      body: { email: $('#teamEmail').value.trim(), password: $('#teamPass').value },
    });
    $('#teamEmail').value = '';
    $('#teamPass').value = '';
    toast('Admin created.');
    await loadTeam();
  } catch (err) {
    $('#teamError').textContent = err.message;
  }
});

$('#teamTable').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-admin]');
  if (!btn) return;
  if (!confirm('Remove this admin?')) return;
  try {
    await api('/api/admin/admins/delete', { method: 'POST', body: { id: btn.dataset.admin } });
    toast('Admin removed.');
    await loadTeam();
  } catch (err) {
    toast(err.message);
  }
});

trySession();
