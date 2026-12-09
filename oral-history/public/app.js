/* 口述史对听台前端：单 audio 元素 + 单调令牌，乱序响应只认最后确认的选择 */
'use strict';

const $ = (sel) => document.querySelector(sel);
const sessionId = sessionStorage.getItem('oh-session') ||
  (() => { const id = `sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; sessionStorage.setItem('oh-session', id); return id; })();

const state = {
  catalog: null,
  seg: null, version: 1, cues: [], duration: 0,
  loadToken: 0,            // 每次打开/切换自增；过期响应一律丢弃
  audioKey: null,          // 当前确认的音频键 segmentId:version
  activeCueId: null,
  unplayable: false,
  receipts: [],
  rafId: 0,
  metrics: { cueFetches: 0, staleResponses: 0, firstAudioAt: 0, seeks: [] },
};
window.__APP = { state, sessionId, openSegment, cueAt, seekTo };

const el = {
  catalog: $('#catalog-list'), cueTpl: $('#tpl-catalog-row'),
  viewCatalog: $('#view-catalog'), viewPlayer: $('#view-player'), viewReceipts: $('#view-receipts'),
  tabCatalog: $('#tab-catalog'), tabReceipts: $('#tab-receipts'),
  title: $('#player-title'), meta: $('#player-meta'), versionSwitch: $('#version-switch'),
  loading: $('#loading-banner'), unplayable: $('#unplayable-banner'), receiptBanner: $('#receipt-banner'),
  play: $('#btn-play'), pause: $('#btn-pause'), rate: $('#rate-select'), sign: $('#btn-sign'),
  now: $('#clock-now'), total: $('#clock-total'), progress: $('#progress'),
  audio: $('#audio'), cueList: $('#cue-list'), cuesSummary: $('#cues-summary'),
  back: $('#btn-back'), receiptCount: $('#receipt-count'), receiptList: $('#receipt-list'),
};

$('#session-line').textContent = `会话 ${sessionId} · 本机校对签收与复听`;

function showView(name) {
  for (const v of ['Catalog', 'Player', 'Receipts']) $(`#view-${v.toLowerCase()}`).classList.toggle('hidden', v !== name);
  $('#tab-catalog').classList.toggle('active', name === 'Catalog');
  $('#tab-receipts').classList.toggle('active', name === 'Receipts');
}
el.tabCatalog.addEventListener('click', () => backToCatalog());
el.tabReceipts.addEventListener('click', () => renderReceipts());

/* ---------------- 目录 ---------------- */
async function loadCatalog() {
  const res = await fetch('/api/catalog');
  state.catalog = await res.json();
  for (const seg of state.catalog.segments) {
    const node = el.cueTpl.content.firstElementChild.cloneNode(true);
    node.querySelector('.row-title').textContent = seg.title;
    const v1 = seg.versions[0], v2 = seg.versions[1];
    node.querySelector('.row-sub').textContent =
      `时长 ${v1.duration}s / ${v2.duration}s · 字幕 ${v1.cueCount}+${v2.cueCount} 条`;
    node.querySelector('.open-v1').addEventListener('click', () => openSegment(seg.id, 1));
    node.querySelector('.open-v2').addEventListener('click', () => openSegment(seg.id, 2));
    if (seg.unplayable) {
      node.querySelector('[data-role="unplayable"]').classList.remove('hidden');
      node.querySelector('.row-actions').title = '可进入查看字幕目录，但声音与签收停用';
    }
    el.catalog.appendChild(node);
  }
}

/* ---------------- 打开片段（乱序保护核心） ---------------- */
async function openSegment(segId, version, opts = {}) {
  const seg = state.catalog.segments.find((s) => s.id === segId);
  const token = ++state.loadToken;
  state.seg = seg; state.version = version; state.cues = []; state.activeCueId = null;
  state.audioKey = null; state.unplayable = !!seg.unplayable;
  tearDownAudio();
  showView('Player');
  el.title.textContent = seg.title;
  el.meta.textContent = `片段 ${segId} · 载入 v${version}…`;
  el.loading.classList.remove('hidden');
  el.loading.textContent = `载入中（请求令牌 #${token}），该选择尚未确认…`;
  el.unplayable.classList.toggle('hidden', !seg.unplayable);
  el.receiptBanner.classList.add('hidden');
  el.cueList.innerHTML = '';
  setTransportEnabled(false);

  state.metrics.cueFetches++;
  const t0 = performance.now();
  const res = await fetch(`/api/cues/${segId}?version=${version}${opts.netdelay ? `&netdelay=${opts.netdelay}` : ''}`);
  const data = await res.json();
  // 第一段慢、第二段先到：过期响应丢弃，界面只承诺最终确认的选择
  if (token !== state.loadToken) {
    state.metrics.staleResponses++;
    return;
  }
  state.cues = data.cues; state.duration = data.duration; state.audioKey = `${segId}:${version}`;
  el.loading.classList.add('hidden');
  el.meta.textContent = `片段 ${segId} · v${version} · ${data.cues.length} 条字幕线索 · 时长 ${data.duration}s · 令牌 #${token} 已确认`;
  state.metrics.lastCueLatencyMs = Math.round(performance.now() - t0);
  renderVersionSwitch();
  renderCues();
  el.total.textContent = data.duration.toFixed(2);
  el.now.textContent = '0.00';
  setTransportEnabled(!seg.unplayable);
  startClockLoop();
  if (opts.seekTo != null) await seekTo(opts.seekTo, true);
  if (opts.snapshot) {
    el.receiptBanner.classList.remove('hidden');
    el.receiptBanner.textContent = `复听签收引用：${opts.snapshot}`;
  }
}

function renderVersionSwitch() {
  el.versionSwitch.innerHTML = '';
  for (const v of [1, 2]) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'btn' + (v === state.version ? ' active' : '');
    b.textContent = v === 1 ? 'v1 原版' : 'v2 修订版';
    b.addEventListener('click', () => openSegment(state.seg.id, v));
    el.versionSwitch.appendChild(b);
  }
}

function setTransportEnabled(on) {
  for (const b of [el.play, el.pause, el.sign, el.progress]) b.disabled = !on;
  el.rate.disabled = !on;
}

/* ---------------- 音频：用户手势后才绑定音源 ---------------- */
function ensureAudioSrc() {
  if (state.unplayable || !state.audioKey) return false;
  const [segId, version] = state.audioKey.split(':');
  const want = `/audio/${segId}-v${version}.wav`;
  if (el.audio.getAttribute('src') !== want) {
    el.audio.src = want;
    if (!state.metrics.firstAudioAt) state.metrics.firstAudioAt = Math.round(performance.now());
  }
  return true;
}
function tearDownAudio() {
  cancelAnimationFrame(state.rafId);
  el.audio.pause();
  el.audio.removeAttribute('src');
  el.audio.load();
  el.progress.value = 0;
}

el.play.addEventListener('click', async () => {
  if (!ensureAudioSrc()) return;
  try { await el.audio.play(); } catch (e) { el.loading.textContent = `播放被拒绝：${e.message}`; el.loading.classList.remove('hidden'); }
});
el.pause.addEventListener('click', () => el.audio.pause());
el.rate.addEventListener('change', () => { el.audio.playbackRate = Number(el.rate.value); });
el.progress.addEventListener('input', () => seekTo(Number(el.progress.value) / 1000 * state.duration, false));

function seekTo(t, keepPaused) {
  return seekToAsync(t, keepPaused);
}
async function seekToAsync(t, keepPaused) {
  if (state.unplayable || !state.cues.length) return;
  if (!ensureAudioSrc()) return;          // 用户点击手势内才允许绑定音源
  const clamped = Math.max(0, Math.min(t, state.duration - 0.02));
  // 全新音源须先拿到元数据，否则 seeked 事件不会触发
  if (el.audio.readyState < 1) {
    await new Promise((resolve) => {
      el.audio.addEventListener('loadedmetadata', resolve, { once: true });
      setTimeout(resolve, 3000);
    });
  }
  // 个别浏览器会在首次 seek 时静默丢弃请求，故最多重试 3 次
  for (let attempt = 0; attempt < 3; attempt++) {
    if (Math.abs(el.audio.currentTime - clamped) <= 0.05) { el.audio.currentTime = clamped; break; }
    await new Promise((resolve) => {
      const done = () => { el.audio.removeEventListener('seeked', done); resolve(); };
      el.audio.addEventListener('seeked', done);
      el.audio.currentTime = clamped;
      setTimeout(done, 3000);              // 兜底，避免极端情况下永久挂起
    });
    if (Math.abs(el.audio.currentTime - clamped) <= 0.05) break;
  }
  // 音源重载可能把时钟短暂归零：轮询至目标位置稳定，再返回给调用方
  for (let i = 0; i < 20 && Math.abs(el.audio.currentTime - clamped) > LIMIT_180MS; i++) {
    if (el.audio.readyState >= 1) el.audio.currentTime = clamped;
    await new Promise((r) => setTimeout(r, 50));
  }
  state.metrics.seeks.push({ at: Math.round(performance.now()), to: +clamped.toFixed(3) });
  refreshActiveCue();
  if (!keepPaused && el.audio.paused) {
    try { await el.audio.play(); } catch (_) { /* 手势外自动播放被拒时保持暂停 */ }
  }
}

/* ---------------- 字幕列表与活动句段 ---------------- */
function renderCues() {
  el.cueList.innerHTML = '';
  el.cuesSummary.textContent = `共 ${state.cues.length} 条（上限 90）· 含合法静音段 · 误差预算 180ms`;
  for (const cue of state.cues) {
    const li = document.createElement('li');
    li.className = 'cue-item' + (cue.silent ? ' silent' : '');
    li.dataset.cueId = cue.id;
    const time = document.createElement('span');
    time.className = 'cue-time';
    time.textContent = `${cue.start.toFixed(2)}–${cue.end.toFixed(2)}s${cue.silent ? ' 🔇' : ''}`;
    const text = document.createElement('span');
    text.className = 'cue-text'; text.textContent = cue.text;
    const edit = document.createElement('button');
    edit.type = 'button'; edit.className = 'btn cue-save'; edit.textContent = '修订';
    edit.addEventListener('click', (ev) => { ev.stopPropagation(); startEdit(cue, text, edit); });
    li.append(time, text, edit);
    li.addEventListener('click', () => seekTo(cue.start, true));
    el.cueList.appendChild(li);
  }
}

async function startEdit(cue, textEl, btn) {
  if (btn.textContent === '修订') {
    textEl.contentEditable = 'true'; textEl.focus(); btn.textContent = '保存';
    return;
  }
  const newText = textEl.textContent.trim();
  btn.disabled = true;
  const res = await fetch('/api/corrections', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ segmentId: state.seg.id, version: state.version, cueId: cue.id, text: newText }),
  });
  const data = await res.json();
  btn.disabled = false; btn.textContent = '修订';
  textEl.contentEditable = 'false';
  if (res.ok) { cue.text = data.cue.text; textEl.textContent = data.cue.text; }
  else alert(`修订失败：${data.error}`);
}

function cueAt(t) {
  // 精确边界：t === end 归入下一条；最后一条右端点闭合
  const cues = state.cues;
  let lo = 0, hi = cues.length - 1, found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, c = cues[mid];
    if (t < c.start) hi = mid - 1;
    else if (t >= c.end) { if (mid === cues.length - 1 && t <= c.end) { found = c; break; } lo = mid + 1; }
    else { found = c; break; }
  }
  return found;
}

// 高亮用：媒体时钟按帧量化，seek/播放可能越过边界数十毫秒，
// 落在 180ms 对齐预算内的间隙时仍绑定最近句段，界面不丢对齐
function activeCueAt(t) {
  const c = cueAt(t);
  if (c || !state.cues.length) return c;
  let best = null, bestDist = Infinity;
  for (const q of state.cues) {
    const d = t < q.start ? q.start - t : t - q.end;
    if (d < bestDist) { bestDist = d; best = q; }
  }
  return bestDist <= LIMIT_180MS ? best : null;
}
const LIMIT_180MS = 0.18;

function refreshActiveCue() {
  const t = el.audio.currentTime || 0;
  const cue = activeCueAt(t);
  const id = cue ? cue.id : null;
  if (id !== state.activeCueId) {
    state.activeCueId = id;
    for (const li of el.cueList.children) li.classList.toggle('active', li.dataset.cueId === id);
    const node = id && el.cueList.querySelector(`[data-cue-id="${id}"]`);
    if (node) node.scrollIntoView({ block: 'nearest' });
  }
  el.now.textContent = t.toFixed(2);
  el.progress.value = state.duration ? Math.round((t / state.duration) * 1000) : 0;
  state.metrics.activeCueId = id;
  state.metrics.audioClock = +t.toFixed(3);
}
function startClockLoop() {
  cancelAnimationFrame(state.rafId);
  const tick = () => { refreshActiveCue(); state.rafId = requestAnimationFrame(tick); };
  state.rafId = requestAnimationFrame(tick);
}

/* ---------------- 签收与复听 ---------------- */
el.sign.addEventListener('click', async () => {
  const cue = cueAt(el.audio.currentTime || 0);
  if (!cue) { alert('当前播放位置不在任何句段内（含静音间隙），无法签收'); return; }
  const res = await fetch('/api/receipts', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId, segmentId: state.seg.id, version: state.version, cueId: cue.id,
      text: cue.text, audioClock: el.audio.currentTime,
    }),
  });
  const data = await res.json();
  if (!res.ok) { alert(`签收被拒绝：${data.error}`); return; }
  state.receipts.push(data);
  el.receiptCount.textContent = state.receipts.length;
  el.receiptBanner.classList.remove('hidden');
  el.receiptBanner.textContent = `已签收 ${data.receiptId}：v${data.version} 第 ${data.seq + 1} 句，字幕已随引用条固化。`;
});

async function renderReceipts() {
  showView('Receipts');
  const res = await fetch(`/api/receipts?sessionId=${encodeURIComponent(sessionId)}`);
  state.receipts = await res.json();
  el.receiptCount.textContent = state.receipts.length;
  el.receiptList.innerHTML = '';
  if (!state.receipts.length) { el.receiptList.textContent = '本会话暂无签收记录。'; return; }
  for (const rcp of state.receipts) {
    const card = document.createElement('article');
    card.className = 'receipt-card';
    card.innerHTML = `<h3>${rcp.receiptId}</h3>
      <p class="meta">${rcp.segmentId} · v${rcp.version} · 第 ${rcp.seq + 1} 句 · ${rcp.start.toFixed(2)}–${rcp.end.toFixed(2)}s · ${rcp.at}</p>
      <div class="quote"></div>`;
    card.querySelector('.quote').textContent = `“${rcp.text}”`;
    const actions = document.createElement('div'); actions.className = 'receipt-actions';
    const replay = document.createElement('button'); replay.className = 'btn primary'; replay.type = 'button'; replay.textContent = '按当时版本复听';
    replay.addEventListener('click', () => openSegment(rcp.segmentId, rcp.version, { seekTo: rcp.start, snapshot: `引用 ${rcp.receiptId} 的固化原文：${rcp.text}` }));
    actions.appendChild(replay);
    card.appendChild(actions);
    el.receiptList.appendChild(card);
  }
}

/* ---------------- 回到目录：声音与网络都要停 ---------------- */
function backToCatalog() {
  tearDownAudio();
  state.loadToken++;          // 使任何在途响应失效
  showView('Catalog');
}
el.back.addEventListener('click', backToCatalog);

loadCatalog().catch((e) => { el.catalog.textContent = `目录加载失败：${e.message}`; });
