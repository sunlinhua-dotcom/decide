'use strict';
/* decide 的网络层：增量同步、本机快照（打开就有）、提交队列（断网不丢、重发不重）、离线外壳、换版本。
   先于 app.js 载入；用到的 S / render / toast 在 app.js 里，都是等它们就绪后才调用。

   起因：服务器放在家里时，往外送只有几百 KB/s。以前板上动一下，每台设备就把整份状态（230 KB）重拉一遍，线路一挤就只收到半截、
   页面跟着坏掉。现在只取变了的那几张（一张新卡不到 1 KB），手里那份存在本机，线路再差也打得开、点得动。 */

class ApiErr extends Error { constructor(msg, code) { super(msg); this.code = code; } }
const canRetry = e => !e.code || e.code === 408 || e.code === 429 || e.code >= 500;  // 网断、超时、网关错：再试；4xx 是服务端说不行
async function api(path, opts = {}) {
  const { timeout = 20000, signal, ...init } = opts;
  init.credentials = 'same-origin';
  if (init.body && typeof init.body !== 'string') { init.body = JSON.stringify(init.body); init.headers = { 'Content-Type': 'application/json' }; }
  const ab = new AbortController(), t = setTimeout(() => ab.abort(), timeout), stop = () => ab.abort();
  signal?.addEventListener('abort', stop, { once: true });
  let r, j = null;
  try {
    r = await fetch(path, { ...init, signal: ab.signal });
    j = await r.json().catch(() => null);  // 只收到半截也走到这里：当失败重试，别拿半截数据把页面弄坏
  } catch { throw new ApiErr(ab.signal.aborted ? '网络慢，等太久没回音' : '网络断了', 0); }
  finally { clearTimeout(t); signal?.removeEventListener('abort', stop); }
  if (r.status === 401) { signedOut(); throw new ApiErr('要重新登录', 401); }
  if (!r.ok) throw new ApiErr((j && j.error) || `线路出错了（${r.status}）`, r.status);
  if (!j) throw new ApiErr('网络慢，数据没收全', 0);
  return j;
}
const keep = {
  get(k, dflt) { try { return JSON.parse(localStorage.getItem(k)) ?? dflt; } catch { return dflt; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
};

/* ---------- 同步 ---------- */
const DONE_KEEP = 400, SNAP = 'decide-snap';
const SYNC = { ab: null, wake: null, poked: false, fresh: false, fails: 0, okAt: 0, waiters: new Set(), saveT: null };
function applySync(j) {
  if (typeof j.ver !== 'number' || !Array.isArray(j.cards) || !Array.isArray(j.projects) || j.cards.some(c => !c || typeof c.id !== 'string')) throw new ApiErr('数据不完整', 0);
  const first = !S.synced, by = S.srv;
  const older = S.ver != null && j.ver < S.ver;  // 服务端换过库（从备份恢复）：以它为准
  if (j.full) for (const [id, c] of by) if (c.status === 'pending') by.delete(id);  // 完整的一份里没有的待定卡 = 早就定了 / 撤了
  for (const c of j.cards) if (older || !(by.get(c.id)?.rev > c.rev)) by.set(c.id, c);  // 回得慢的旧样子不盖新的
  if (j.full) S.projects = j.projects;
  else if (j.projects.length) { const m = new Map(S.projects.map(p => [p.slug, p])); j.projects.forEach(p => m.set(p.slug, p)); S.projects = [...m.values()]; }
  S.ver = j.ver; S.skew = Date.now() / 1000 - j.now;
  S.conf = { intake: !!j.intake, voice: !!j.voice, search_ai: !!j.search_ai, chat_wait: j.chat_wait || 900 };
  S.synced = S.loaded = true;
  setCards();
  const pend = S.cards.filter(c => c.status === 'pending');
  if (S.seen && pend.some(c => !S.seen.has(c.id))) startFlash();
  S.seen = new Set(pend.map(c => c.id));
  if (first || j.full || j.cards.length || j.projects.length) {
    useConf();
    if (zoomHold()) ZOOM.pending = true; else render();
    saveSnap();
  }
}
/* S.srv 是服务端说的，只有服务端回来的东西能改它；S.byId / S.cards 是给人看的 = 服务端的 + 这台上还在路上的操作。
   两份分开：操作撤了、别的窗口交完了，重算一遍就准，不会留下改过一半的卡。待定全留，已定的只留最近 400 张 */
function setCards() {
  const done = [...S.srv.values()].filter(c => c.status !== 'pending').sort((a, b) => b.updated - a.updated);
  done.slice(DONE_KEEP).forEach(c => S.srv.delete(c.id));
  S.byId = new Map(S.srv);
  OUT.overlay();
  for (const id of S.hide) { const c = S.byId.get(id); if (c?.status === 'pending') S.byId.set(id, { ...c, status: 'answered', sending: true }); }
  S.cards = [...S.byId.values()];
}
function useConf() {
  const c = S.conf || {};
  S.intake = c.intake; S.voice = c.voice; S.searchAI = c.search_ai; S.chatWait = c.chat_wait || 900;
  $('#ph-link').hidden = !S.intake;
}
function saveSnap(now) {
  if (now) clearTimeout(SYNC.saveT); else if (SYNC.saveT) return;  // 攒 0.8 秒存一次；连着有变动也照样按时存，不往后推
  const write = () => {
    SYNC.saveT = null;
    if (!S.synced || leaving) return;  // 正在登出：别把刚清掉的又存回去
    const all = [...S.srv.values()], pend = all.filter(c => c.status === 'pending');
    const done = all.filter(c => c.status !== 'pending').sort((a, b) => b.updated - a.updated).slice(0, 60);
    const cards = [...pend, ...done], used = new Set(cards.map(c => c.project));
    const snap = { v: 1, at: Date.now(), ver: S.ver, conf: S.conf, projects: S.projects.filter(p => !p.archived || used.has(p.slug)), cards };
    if (!keep.set(SNAP, snap)) keep.set(SNAP, { ...snap, cards: pend });  // 存不下就只存待定的
  };
  if (now) write(); else SYNC.saveT = setTimeout(write, 800);
}
window.addEventListener('pagehide', () => { if (SYNC.saveT) saveSnap(true); });
/* 打开页面先画本机存的那份，同时去问变了什么；存的那份超过三天就不用了 */
function bootSnap() {
  const s = keep.get(SNAP);
  if (!s || s.v !== 1 || !Array.isArray(s.cards) || Date.now() - s.at > 3 * 86400000) return false;
  S.srv = new Map(s.cards.map(c => [c.id, c])); S.projects = s.projects || []; S.ver = s.ver ?? null; S.conf = s.conf;
  S.loaded = true; S.snapAt = s.at;
  setCards(); useConf();
  return true;
}
const nap = ms => new Promise(r => { const t = setTimeout(done, ms); function done() { clearTimeout(t); SYNC.wake = null; r(); } SYNC.wake = done; });
async function syncLoop() {
  for (;;) {
    SYNC.ab = new AbortController(); SYNC.poked = false;
    const wait = SYNC.fresh ? 25 : 1;
    try {
      applySync(await api(`/api/sync?timeout=${wait}${S.ver == null ? '' : '&since=' + S.ver}`, { signal: SYNC.ab.signal, timeout: (wait + 20) * 1000 }));
      Object.assign(SYNC, { fails: 0, fresh: true, okAt: Date.now() }); setConn('live');
      SYNC.waiters.forEach(f => f()); SYNC.waiters.clear();
    } catch (e) {
      if (e.code === 401) return;
      if (SYNC.poked) continue;
      SYNC.fails++; setConn(SYNC.fails > 2 ? 'down' : 'retry');
      if (!S.loaded) $('#main').replaceChildren(h('section', { class: 'focus' }, h('div', { class: 'empty' }, h('h2', null, '还没载入'), h('p', null, e.message + '，正在重试，不用刷新'))));
      await nap(Math.min(1000 * 2 ** SYNC.fails, 15000));
    }
  }
}
/* 回前台、网络恢复：iOS 切走再回来，挂着的那条连接多半已经死了却不报错。掐掉马上重来 */
function poke() { SYNC.poked = true; SYNC.fresh = false; SYNC.ab?.abort(); SYNC.wake?.(); OUT.kick(); }
/* 等到下一次同步（自己刚提交完，长连接会马上带着变动回来）；1.5 秒没等到就催一下，最多等 8 秒 */
function loadState() {
  return new Promise(res => {
    const t1 = setTimeout(poke, 1500), t2 = setTimeout(done, 8000);
    function done() { clearTimeout(t1); clearTimeout(t2); SYNC.waiters.delete(done); res(); }
    SYNC.waiters.add(done);
  });
}
/* 接口直接回了整张卡：立刻用上，不等同步。比手里旧的不要（回得慢的那份可能是撤回之前的样子） */
function gotCard(c) { if (c && c.id && c.status && !(S.srv.get(c.id)?.rev > c.rev)) S.srv.set(c.id, c); setCards(); }
let hidAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hidAt = Date.now(); return; }
  stopFlash(); if (Date.now() - hidAt > 3000) poke(); checkBuild();
});
window.addEventListener('pageshow', e => { if (e.persisted) poke(); });
window.addEventListener('online', poke);
function setConn(s) {
  const el = $('#conn'); el.className = 'conn ' + s;
  el.title = s === 'down' ? '连不上服务，正在重试。板上是上次存下的内容，点了会先记在本机、连上就交' : s === 'retry' ? '连接断了一下，正在重连' : '';
  document.body.classList.toggle('offline', s === 'down');
}

/* ---------- 提交队列：点了就先记在本机，再往上交；交不上去自动重发，刷新、关页面、断网都不丢 ----------
   每次提交带一个编号，服务端见过就只回「记上了」，重发不会变成第二个决定。 */
const OUT_K = 'decide-out:', OUT_MAX = 6 * 3600 * 1000;
const newKey = () => { const a = new Uint8Array(12); crypto.getRandomValues(a); return [...a].map(x => x.toString(16).padStart(2, '0')).join(''); };
const tooOld = it => Date.now() - it.at > OUT_MAX;
const undoUp = () => !$('#toast').hidden && !$('#toast-b').hidden;  // 正显示着「撤回」：后台的小消息别把它盖掉
const rid = it => (it.undo ? 'u-' : '') + it.key;
const OUT = {
  items: new Map(), naps: new Set(), tail: new Map(), stale: 0,
  /* 一张一条地存：同时开几个窗口时，一个窗口存盘不会把另一个窗口没交上的冲掉 */
  load() {
    let ks = []; try { ks = Object.keys(localStorage).filter(k => k.startsWith(OUT_K)); } catch {}
    for (const k of ks) {
      const it = keep.get(k, null);
      if (it && it.id && it.key && !tooOld(it)) this.items.set(rid(it), { ...it, kept: true });
      else { keep.set(k, null); if (it) this.stale++; }
    }
    this.items = new Map([...this.items].sort((a, b) => a[1].at - b[1].at));  // 先撤后选的要按这个顺序补
  },
  put(it) { this.items.set(rid(it), it); it.kept = keep.set(OUT_K + rid(it), it); },
  /* 还要不要交：这个窗口撤回了、或别的窗口撤回 / 交完了，就不再交 */
  alive(it) {
    if (!this.items.has(rid(it))) return false;
    try { return !it.kept || localStorage.getItem(OUT_K + rid(it)) !== null; } catch { return true; }  // 本机存储一时读不了，不等于撤回了
  },
  drop(it) { this.items.delete(rid(it)); keep.set(OUT_K + rid(it), null); },
  kick() { this.naps.forEach(f => f()); },
  /* 服务端给的是它知道的，这里把还在路上的盖上去：点了的先当已定，撤了的先当待定 */
  overlay() {
    for (const it of this.items.values()) {
      const c = S.byId.get(it.id); if (!c) continue;
      if (it.undo) { if (c.status === 'answered' && c.answer?.key === it.key) S.byId.set(it.id, { ...c, status: 'pending', answer: null }); }
      else if (c.status === 'pending') S.byId.set(it.id, { ...c, status: 'answered', sending: true, updated: it.at / 1000, answer: { choice: it.choice, labels: (c.options || []).filter(x => it.choice.includes(x.id)).map(x => x.label), note: it.note, at: it.at / 1000, device: it.device } });
    }
  },
  /* 交一件（选了 / 撤了）：先落本机再发，发不出去就一直重试。返回服务端的卡；服务端明确说不行才抛错。
     同一张卡的几件按先后一件一件来：撤回没送到之前，后面重新选的那次先等着 */
  send(it, onSlow) { this.put(it); return this.go(it, onSlow); },
  go(it, onSlow) {
    const prev = this.tail.get(it.id), p = (async () => { if (prev) await prev.catch(() => {}); return this.run(it, onSlow); })();
    this.tail.set(it.id, p); p.catch(() => {}).then(() => { if (this.tail.get(it.id) === p) this.tail.delete(it.id); });
    return p;
  },
  async run(it, onSlow) {
    const slow = setTimeout(() => onSlow?.(), 2500), path = '/api/cards/' + it.id + (it.undo ? '/reopen' : '/answer');
    let again = false;
    try {
      for (let n = 1; ; n++) {
        if (!this.alive(it)) throw new ApiErr('撤回了', -1);
        if (tooOld(it)) throw new ApiErr('断了 6 小时以上，没再补交，请重新定', -2);
        try {
          const r = await api(path, { method: 'POST', keepalive: true, timeout: 15000, body: it.undo ? { key: it.key } : { choice: it.choice, note: it.note, device: it.device, key: it.key } });
          if (!this.alive(it)) throw new ApiErr('撤回了', -1);  // 送到的同时你点了撤回：后面那件撤回会接着去撤
          return r;
        } catch (e) {
          if (e.code < 0 || !canRetry(e)) { again = e.code === 401; throw e; }  // 登录过期：留着，重新登录后接着交
          onSlow?.();
          await new Promise(res => { const f = () => { clearTimeout(t); this.naps.delete(f); res(); }, t = setTimeout(f, Math.min(800 * 2 ** n, 15000)); this.naps.add(f); });
        }
      }
    } finally { clearTimeout(slow); if (!again) this.drop(it); }
  },
  /* 一批一次交（同类一起定）。每张照样先各自落本机：半路刷新、关页面，回来由 resume 一张张接着交，提交号不变不会重复 */
  sendMany(its, onSlow) {
    its.forEach(it => this.put(it));
    const prev = its.map(it => this.tail.get(it.id)).filter(Boolean), p = (async () => { await Promise.allSettled(prev); return this.runMany(its, onSlow); })();
    its.forEach(it => { this.tail.set(it.id, p); p.catch(() => {}).then(() => { if (this.tail.get(it.id) === p) this.tail.delete(it.id); }); });
    return p;
  },
  async runMany(its, onSlow) {
    const slow = setTimeout(() => onSlow?.(), 2500);
    let again = false;
    try {
      for (let n = 1; ; n++) {
        const live = its.filter(it => this.alive(it) && !tooOld(it));
        if (!live.length) throw new ApiErr('都撤回了', -1);
        try { return await api('/api/answers', { method: 'POST', timeout: 20000, body: { items: live.map(({ id, choice, note, key }) => ({ id, choice, note, key })), device: device() } }); }
        catch (e) {
          if (!canRetry(e)) { again = e.code === 401; throw e; }
          onSlow?.();
          await new Promise(res => { const f = () => { clearTimeout(t); this.naps.delete(f); res(); }, t = setTimeout(f, Math.min(800 * 2 ** n, 15000)); this.naps.add(f); });
        }
      }
    } finally { clearTimeout(slow); if (!again) its.forEach(it => this.drop(it)); }
  },
  /* 上次没交完就关了页面：接着交 */
  resume() {
    if (this.stale) toast(`有 ${this.stale} 张断网时点的过了 6 小时还没交上，没再补交：回来看看还在不在板上`);
    for (const it of [...this.items.values()]) this.go(it).then(c => {
      gotCard(c); if (it.note && ND.get(it.id).trim() === it.note) ND.set(it.id, ''); render();
      if (!undoUp()) toast([h('span', { class: 'n' }, pad(c.seq)), it.undo ? ' 刚才那次撤回，已经送到了' : ' 刚才没交上的这张，已经补交了']);
    }).catch(e => { setCards(); render(); if (e.code !== -1 && e.code !== 401) { recheck(it.id); toast('有一张没交上：' + e.message); } });
  },
};
/* 别的窗口把它交完了 / 撤掉了：这边也别再盖着旧样子 */
window.addEventListener('storage', e => {
  const it = e.key?.startsWith(OUT_K) && e.newValue === null && OUT.items.get(e.key.slice(OUT_K.length));
  if (it) { OUT.items.delete(rid(it)); OUT.kick(); setCards(); if (S.loaded) render(); }
});
/* 一张卡到底什么状态，问服务端要准的（自己先改了样子、结果没交成的时候用） */
async function recheck(id) {
  setCards(); render();
  try { gotCard(await api('/api/cards/' + id)); render(); } catch { S.ver = null; poke(); }
}

/* ---------- 登录失效 / 换版本 / 离线外壳 ---------- */
let leaving = false;
async function signedOut() {
  if (leaving) return; leaving = true;
  keep.set(SNAP, null);
  try { for (const k of await caches.keys()) if (k.startsWith('decide-')) await caches.delete(k); } catch {}
  location.replace('/?auth=' + Date.now());  // 带 auth 的地址离线外壳不接，直接去服务器拿登录页
}
if (/[?&]auth=/.test(location.search)) history.replaceState(null, '', location.pathname);

const BUILD = (document.currentScript?.src.match(/[?&]v=([\w-]+)/) || [])[1] || '';
/* 页面开着期间部署了新版本：先把新外壳存好再刷新（正在写意见、看大图、派活时不刷，忙完再刷） */
const busy = () => !!(S.note || S.pick.size || /^(TEXTAREA|INPUT)$/.test(document.activeElement?.tagName) || S.batch || phDirty() || $('#lb').open || VO.rec || OUT.items.size);
async function checkBuild() {
  if (!BUILD || document.hidden || busy()) return;
  try {
    const res = await fetch('/', { cache: 'no-store', credentials: 'same-origin' }), html = await res.clone().text();
    const v = (html.match(/net\.js\?v=([\w-]+)/) || [])[1];
    if (!v || v === BUILD) return;
    await storeShell(res);
    if (busy()) return;  // 下新版的这会儿你又写上了：等写完再换
    location.reload();
  } catch {}
}
async function storeShell(res) {
  if (!window.caches || !navigator.serviceWorker?.controller) return;
  const html = await res.clone().text(), c = await caches.open('decide-shell');
  const use = [...new Set(html.match(/\/[\w-]+\.(?:js|css)\?v=[\w-]+/g) || [])];
  await c.addAll(use);
  await c.put('/', res);
  for (const r of await c.keys()) { const u = new URL(r.url); if (u.search && !use.includes(u.pathname + u.search) && !u.search.endsWith(BUILD)) c.delete(r); }  // 更早的版本清掉，正在用的这版留着
}
setInterval(checkBuild, 60000); setTimeout(checkBuild, 2500);
if ('serviceWorker' in navigator && BUILD !== 'dev') window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
/* 字体不挡首屏：页面画出来以后再取，取过一次就在本机 */
window.addEventListener('load', () => document.head.append(h('link', { rel: 'stylesheet', href: '/fonts/fonts.css' })));
