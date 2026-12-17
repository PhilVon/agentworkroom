// Detail drawer: every Agent field, tokens, tool histogram, files, tree, live timeline.
import { state, seedEvents } from './store.js';
import { api } from './conn.js';
import { statusInfo, vendorInfo, esc, fmtNum, fmtUSD, fmtDur, hms, shortModel, ctxInfo, EVENT_GLYPH, setText } from './util.js';

const drawer = document.getElementById('drawer');
const body = document.getElementById('drawer-body');
let openId = null;
let loadErr = null;
let renderedSeq = -1;
let onNavigate = () => {};

export const drawerId = () => openId;

export function initDrawer({ onOpen, onClose }) {
  onNavigate = onOpen;
  drawer.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) return onClose();
    const link = e.target.closest('[data-goto]');
    if (link) onOpen(link.dataset.goto);
  });
}

export async function openDrawer(id) {
  openId = id;
  loadErr = null;
  renderedSeq = -1;
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  renderDrawer(true);
  try {
    const d = await api(`/api/agents/${encodeURIComponent(id)}`);
    if (openId !== id) return;
    seedEvents(id, d.events || []);
    renderDrawer(true);
  } catch (e) {
    if (openId !== id) return;
    loadErr = e.message;
    renderDrawer(true);
  }
}

export function closeDrawer() {
  openId = null;
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
}

const row = (k, v, mono) => v == null || v === '' ? '' : `<dt>${esc(k)}</dt><dd${mono ? ' class="mono"' : ''}>${esc(v)}</dd>`;
const when = (iso) => iso ? `${hms(iso)} (${fmtDur(Date.now() - Date.parse(iso))} ago)` : '';

/** Full re-render of the static sections; timeline appended incrementally. */
export function renderDrawer(full = false) {
  if (!openId) return;
  const a = state.agents.get(openId);
  if (!a) {
    body.innerHTML = `<div class="dr-gone"><p>This agent has left the floor.</p><button data-close>Close</button></div>`;
    return;
  }
  const si = statusInfo(a.status), vi = vendorInfo(a.vendor);
  const p = state.projects.get(a.projectId);
  const t = a.tokens || {};
  const tokTotal = (t.input || 0) + (t.output || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0);
  const c = ctxInfo(a);
  const tools = Object.entries(a.tools || {}).sort((x, y) => y[1] - x[1]);
  const tmax = tools.length ? tools[0][1] : 1;
  const parent = a.parentId && state.agents.get(a.parentId);
  const root = parent || a;
  const kids = [...state.agents.values()].filter((k) => k.parentId === root.id)
    .sort((x, y) => Date.parse(x.startedAt) - Date.parse(y.startedAt));

  const html = `
  <header class="dr-head s-${esc(a.status)}">
    <div class="dr-top">
      <span class="vbadge" style="--vc:${vi.color}">${esc(vi.abbr)}</span>
      <span class="dr-kind">${esc(a.kind === 'subagent' ? `subagent · ${a.agentType || '?'}` : `session · ${a.entrypoint || a.vendor}`)}</span>
      <button class="x" data-close title="Close (Esc)">✕</button>
    </div>
    <h2>${esc(a.title || a.id)}</h2>
    <div class="dr-status"><span class="pill s-${esc(a.status)}">${esc(si.icon)} ${esc(si.long)}</span>
      <span class="since">for <b id="dr-el">${fmtDur(Date.now() - Date.parse(a.statusSince))}</b></span>
      <span class="proj">${esc(p?.name || a.projectId)}${a.gitBranch ? ` · ⎇ ${esc(a.gitBranch)}` : ''}</span></div>
  </header>
  ${a.currentTool ? `<section class="dr-now"><h3>Now running</h3><div class="now-tool"><b>▶ ${esc(a.currentTool.name)}</b> <span class="mono">${esc(a.currentTool.summary)}</span> <em>${fmtDur(Date.now() - Date.parse(a.currentTool.startedAt))}</em></div></section>` : ''}
  ${a.lastUserPrompt || a.lastText ? `<section class="dr-msgs">
    ${a.lastUserPrompt ? `<div class="msg user"><label>› last prompt</label><p>${esc(a.lastUserPrompt)}</p></div>` : ''}
    ${a.lastText ? `<div class="msg asst"><label>‹ last reply</label><p>${esc(a.lastText)}</p></div>` : ''}</section>` : ''}
  <section class="dr-grid2">
    <div>
      <h3>Tokens <span class="h-aside">${fmtNum(tokTotal)} total${a.costUSD != null ? ` · ${fmtUSD(a.costUSD)}` : ''}</span></h3>
      <div class="tokbar">${['input', 'output', 'cacheRead', 'cacheWrite'].map((k) => t[k] ? `<i class="tk-${k}" style="flex:${t[k]}" title="${k}: ${fmtNum(t[k])}"></i>` : '').join('')}</div>
      <dl class="toks">
        ${['input', 'output', 'cacheRead', 'cacheWrite', 'thinking'].map((k) => `<dt><i class="sw tk-${k}"></i>${k}</dt><dd>${fmtNum(t[k] || 0)}</dd>`).join('')}
      </dl>
    </div>
    <div>
      <h3>Context window</h3>
      <div class="bigctx ${c.pct >= 80 ? 'hot' : c.pct >= 60 ? 'warm' : ''} ${c.known ? '' : 'unk'}"><i style="width:${c.pct ?? 0}%"></i><span>${c.known ? `${fmtNum(c.used)} / ${fmtNum(c.lim)} · ${Math.round(c.pct)}%` : a.contextTokens != null ? `${fmtNum(a.contextTokens)} · limit unknown` : 'unknown'}</span></div>
      <dl class="counts">
        <dt>turns</dt><dd>${a.counts?.turns ?? 0}</dd><dt>tool calls</dt><dd>${a.counts?.toolCalls ?? 0}</dd>
        <dt>errors</dt><dd class="${a.counts?.errors ? 'err' : ''}">${a.counts?.errors ?? 0}</dd><dt>compactions</dt><dd>${a.counts?.compactions ?? 0}</dd>
        <dt>subagents</dt><dd>${a.counts?.subagents ?? 0}</dd>
      </dl>
    </div>
  </section>
  <section><h3>Tool histogram <span class="h-aside">${tools.length} tools</span></h3>
    <div class="hist">${tools.map(([n, v]) => `<div class="hb"><span class="hn">${esc(n)}</span><span class="hbar"><i style="width:${(v / tmax * 100).toFixed(1)}%"></i></span><span class="hv">${v}</span></div>`).join('') || '<p class="nil">No tool calls yet</p>'}</div>
  </section>
  <section><h3>Team <span class="h-aside">${kids.length} subagent${kids.length === 1 ? '' : 's'}</span></h3>
    <ul class="tree">
      ${treeItem(root, a.id, 0)}
      ${kids.map((k) => treeItem(k, a.id, 1)).join('')}
    </ul>
  </section>
  <section><h3>Files touched <span class="h-aside">${(a.filesTouched || []).length}</span></h3>
    <ul class="files">${(a.filesTouched || []).map((f) => `<li>${esc(f)}</li>`).join('') || '<li class="nil">None recorded</li>'}</ul>
  </section>
  <section><h3>Fields</h3><dl class="fields">
    ${row('id', a.id, true)}${row('sessionId', a.sessionId, true)}${row('parentId', a.parentId, true)}
    ${row('vendor', vi.name)}${row('kind', a.kind)}${row('agentType', a.agentType)}${row('description', a.description)}
    ${row('model', a.model, true)}${row('effort', a.effort)}${row('entrypoint', a.entrypoint)}${row('version', a.version, true)}
    ${row('permissionMode', a.permissionMode)}${row('gitBranch', a.gitBranch, true)}${row('worktree', a.worktree, true)}
    ${row('project', p?.path || a.projectId, true)}${row('startedAt', when(a.startedAt))}${row('lastActivity', when(a.lastActivity))}
    ${row('statusSince', when(a.statusSince))}${row('source', a.source)}${row('costUSD', a.costUSD != null ? fmtUSD(a.costUSD) : '')}
  </dl></section>
  <section class="dr-tl"><h3>Timeline <span class="h-aside" id="dr-tl-n"></span></h3>
    ${loadErr ? `<p class="nil">Could not load history: ${esc(loadErr)}</p>` : ''}
    <ol class="timeline" id="dr-tl"></ol>
  </section>`;
  const tl = document.getElementById('dr-tl');
  const keep = tl && !full ? tl : null;
  const scroll = body.scrollTop;
  body.innerHTML = html;
  if (keep) document.getElementById('dr-tl').replaceWith(keep);
  else { renderedSeq = -1; appendTimeline(); }
  body.scrollTop = scroll;
  setText(document.getElementById('dr-tl-n'), `${(state.events.get(openId) || []).length} events`);
}

function treeItem(x, cur, depth) {
  const si = statusInfo(x.status);
  return `<li class="${depth ? 'kid' : 'root'}${x.id === cur ? ' cur' : ''}" data-goto="${esc(x.id)}">
    <span class="ti s-${esc(x.status)}">${esc(si.icon)} ${esc(si.label)}</span>
    <span class="tn">${esc(x.kind === 'subagent' ? (x.agentType || 'subagent') + ' · ' : '')}${esc(x.title || x.id)}</span>
    <span class="tm">${esc(shortModel(x.model))}</span></li>`;
}

/** Prepend events newer than what's rendered (timeline is newest-first). */
export function appendTimeline() {
  if (!openId) return;
  const tl = document.getElementById('dr-tl');
  if (!tl) return;
  const evs = state.events.get(openId) || [];
  const fresh = evs.filter((e) => e.seq > renderedSeq);
  if (!fresh.length) { if (!evs.length) tl.innerHTML = '<li class="nil">No events yet</li>'; return; }
  tl.querySelector('.nil')?.remove();
  const html = fresh.map((ev) => `<li class="k-${esc(ev.kind)}${renderedSeq >= 0 ? ' new' : ''}"><time>${hms(ev.ts)}</time><span class="g">${esc(EVENT_GLYPH[ev.kind] || '·')}</span><span class="k">${esc(ev.tool || ev.kind.replace('_', ' '))}</span><span class="s">${ev.summary === ev.tool ? "" : esc(ev.summary)}</span></li>`).reverse().join('');
  tl.insertAdjacentHTML('afterbegin', html);
  renderedSeq = fresh[fresh.length - 1].seq;
  while (tl.children.length > 300) tl.lastElementChild.remove();
  setText(document.getElementById('dr-tl-n'), `${evs.length} events`);
}

export function tickDrawer() {
  if (!openId) return;
  const a = state.agents.get(openId), el = document.getElementById('dr-el');
  if (a && el) setText(el, fmtDur(Date.now() - Date.parse(a.statusSince)));
}
