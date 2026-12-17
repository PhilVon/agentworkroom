// Global header: KPIs, status/vendor breakdown bars, live floor feed, connection indicator.
import { state, computeStats } from './store.js';
import { STATUS_ORDER, statusInfo, vendorInfo, fmtNum, fmtUSD, esc, hms, EVENT_GLYPH, setText } from './util.js';

const $ = (id) => document.getElementById(id);
const FEED_LINES = 6;
let feedPaused = false;
let feedLastRender = 0;
const evTimes = [];

export function initHeader(onOpen) {
  const feed = $('feed-list');
  feed.addEventListener('mouseenter', () => { feedPaused = true; $('feed').classList.add('paused'); });
  feed.addEventListener('mouseleave', () => { feedPaused = false; $('feed').classList.remove('paused'); renderFeed(true); });
  feed.addEventListener('click', (e) => {
    const li = e.target.closest('li[data-id]');
    if (li) onOpen(li.dataset.id);
  });
}

export function noteEvents(n) {
  const now = Date.now();
  for (let i = 0; i < n; i++) evTimes.push(now);
}

function kpi(id, main, sub) {
  const el = $(id);
  setText(el.querySelector('b'), main);
  setText(el.querySelector('.sub'), sub ?? '');
}

export function renderHeader() {
  const s = computeStats();
  kpi('k-active', s.agentsActive, `/ ${s.agentsTotal}`);
  kpi('k-projects', s.projectsActive, `/ ${s.projectsTotal}`);
  kpi('k-tokens', fmtNum(s.tokensPerMin), '');
  kpi('k-tools', s.toolCallsPerMin == null ? '–' : fmtNum(s.toolCallsPerMin), '');
  kpi('k-cost', fmtUSD(s.costUSDToday), '');
  $('k-active').classList.toggle('zero', !s.agentsActive);
  const wait = s.byStatus.waiting_user || 0;
  kpi('k-wait', wait, '');
  $('k-wait').classList.toggle('alert', wait > 0);

  renderBar('bar-status', 'leg-status', STATUS_ORDER.concat(Object.keys(s.byStatus).filter((k) => !STATUS_ORDER.includes(k)))
    .map((k) => ({ key: k, n: s.byStatus[k] || 0, label: statusInfo(k).label.toLowerCase(), icon: statusInfo(k).icon, cls: `s-${k}` })),
    s.agentsTotal);
  renderBar('bar-vendor', 'leg-vendor', Object.entries(s.byVendor).sort((a, b) => b[1] - a[1])
    .map(([k, n]) => { const vi = vendorInfo(k); return { key: k, n, label: vi.name.toLowerCase(), icon: vi.abbr, color: vi.color }; }),
    s.agentsTotal);
  document.title = s.agentsActive ? `(${s.agentsActive}${wait ? ` · ${wait}⏸` : ''}) AgentWorkroom` : 'AgentWorkroom';
}

function renderBar(barId, legId, parts, total) {
  const bar = $(barId), leg = $(legId);
  const key = parts.map((p) => p.key + p.n).join() + total;
  if (bar._key === key) return;
  bar._key = key;
  bar.innerHTML = parts.filter((p) => p.n).map((p) =>
    `<i class="${p.cls || ''}" style="flex:${p.n};${p.color ? `background:${p.color}` : ''}" title="${esc(p.label)}: ${p.n}"></i>`).join('')
    || '<i class="none" style="flex:1"></i>';
  leg.innerHTML = parts.filter((p) => p.n || barId === 'bar-status').map((p) =>
    `<span class="lg ${p.cls || ''}${p.n ? '' : ' nil'}"${p.color ? ` style="--vc:${p.color}"` : ''}><em>${esc(p.icon)}</em>${esc(p.label)} <b>${p.n}</b></span>`).join('');
}

export function renderFeed(force = false) {
  const now = Date.now();
  while (evTimes.length && evTimes[0] < now - 10000) evTimes.shift();
  setText($('feed-rate'), `${(evTimes.length / 10).toFixed(1)} ev/s`);
  if (feedPaused && !force) return;
  if (!force && now - feedLastRender < 250) return;
  feedLastRender = now;
  const list = $('feed-list');
  const evs = state.feed.slice(-FEED_LINES).reverse();
  const key = evs.map((e) => e.agentId + e.seq).join();
  if (list._key === key) return;
  list._key = key;
  list.innerHTML = evs.map((ev) => {
    const a = state.agents.get(ev.agentId);
    const p = a && state.projects.get(a.projectId);
    const vi = vendorInfo(a?.vendor || ev.agentId.split(':')[0]);
    const who = a ? `${p?.name || ''}${a.kind === 'subagent' ? ' › ' + (a.agentType || 'sub') : ''}` : ev.agentId;
    return `<li data-id="${esc(ev.agentId)}" class="k-${esc(ev.kind)}"><time>${hms(ev.ts)}</time>` +
      `<span class="fv" style="color:${vi.color}">${esc(vi.abbr)}</span>` +
      `<span class="fw" title="${esc(a?.title || '')}">${esc(who)}</span>` +
      `<span class="fg">${esc(EVENT_GLYPH[ev.kind] || '·')}</span>` +
      `<span class="ft">${esc(ev.tool || ev.kind.replace('_', ' '))}</span>` +
      `<span class="fs">${esc(ev.summary)}</span></li>`;
  }).join('') || '<li class="nil">No activity yet</li>';
}

export function setConn(st, info) {
  const el = $('conn');
  el.className = `conn ${st}`;
  clearInterval(el._t);
  const label = el.querySelector('span');
  if (st === 'live') label.textContent = 'live';
  else if (st === 'connecting') label.textContent = 'connecting…';
  else if (st === 'retrying') {
    const upd = () => label.textContent = `offline · retry ${Math.max(0, Math.ceil((info.at - Date.now()) / 1000))}s`;
    upd(); el._t = setInterval(upd, 500);
  }
  el.title = st === 'retrying' ? `Connection lost (attempt ${info.attempt}). Click to retry now.` : `WebSocket: ${st}`;
}
