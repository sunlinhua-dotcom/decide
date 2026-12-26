'use strict';
/* decide 前端：一次一张、两个按钮、点完自动下一张。答案经后台监听交回 Claude 会话。 */

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));
/* 「推荐」两个字一律醒目：拆出来包一层，颜色按底色在 style.css .kw-rec 里换 */
// 节标题本身是红色时，「推荐」改琥珀色才看得出
function isRed(c) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(c || '').trim());
  if (!m) return /^(red|crimson|firebrick|tomato)$/i.test(String(c || '').trim());
  const x = m[1].length === 3 ? [...m[1]].map(ch => ch + ch).join('') : m[1];
  const [r, g, b] = [0, 2, 4].map(i => parseInt(x.slice(i, i + 2), 16));
  return r > 150 && g < 110 && b < 110;
}
function hl(t) {
  if (t == null || t === '' || !String(t).includes('推荐')) return t;
  return String(t).split(/(推荐)/).filter(Boolean).map(p => p === '推荐' ? h('b', { class: 'kw-rec' }, p) : p);
}
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const kids = (...k) => k.flat(Infinity).filter(x => x != null && x !== false);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad = n => String(n || 0).padStart(2, '0');
const hover = matchMedia('(hover: hover)').matches;

if (/^#[kt]=/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);

const S = { ver: null, skew: 0, loaded: false, synced: false, projects: [], cards: [], srv: new Map(), byId: new Map(), hide: new Set(), lock: new Map(), pick: new Map(), cur: {}, multi: new Map(), activeQ: 0, last: null, wide: new Set(), docCur: new Map() };
const proj = slug => S.projects.find(p => p.slug === slug);
const pname = slug => proj(slug)?.name || slug;

function device() {
  const ua = navigator.userAgent;
  if (/iPad|Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return 'iPad';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return 'Android';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  return '浏览器';
}
function ago(ts) {
  const d = Math.max(0, Date.now() / 1000 - S.skew - ts);
  if (d < 45) return '刚刚';
  if (d < 3600) return Math.round(d / 60) + ' 分钟前';
  if (d < 86400) return Math.round(d / 3600) + ' 小时前';
  const t = new Date(ts * 1000);
  return `${t.getMonth() + 1} 月 ${t.getDate()} 日`;
}

/* 「3 分钟前」这种字自己往前走，不用等重画 */
setInterval(() => $$('[data-ago]').forEach(e => { const t = ago(+e.dataset.ago); if (e.textContent !== t) e.textContent = t; }), 20000);

let baseTitle = 'decide', flashTimer = null;
function startFlash(text = '● 新卡片') {
  if (flashTimer || !document.hidden) return;
  let on = false;
  flashTimer = setInterval(() => { on = !on; document.title = on ? text : baseTitle; }, 1000);
}
function stopFlash() { if (flashTimer) { clearInterval(flashTimer); flashTimer = null; document.title = baseTitle; } }

/* ---------- 路由 ---------- */
function parseRoute() {
  const p = location.pathname.replace(/\/+$/, '') || '/';
  const q = new URLSearchParams(location.search);
  if (p === '/grid') return { type: 'grid', slugs: (q.get('p') || '').split(',').filter(Boolean).slice(0, 4) };
  if (p === '/done') return { type: 'done' };
  const d = p.match(/^\/done\/([a-z0-9]{4,16})$/);
  if (d) return { type: 'review', id: d[1] };
  if (p === '/paihuo') return { type: 'paihuo' };
  if (p === '/devices') return { type: 'devices' };
  const b = p.match(/^\/batch\/([a-z0-9]{4,16})$/);
  if (b) return { type: 'batch', id: b[1] };
  const m = p.match(/^\/p\/([a-z0-9-]+)$/);
  return { type: 'focus', slug: m ? m[1] : null };
}
function go(url) { history.pushState(null, '', url); render(); window.scrollTo(0, 0); }
window.addEventListener('popstate', render);
document.addEventListener('click', e => {
  const a = e.target.closest('a[data-nav]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target === '_blank') return;
  e.preventDefault(); go(a.getAttribute('href'));
});

function queue(slug) {
  return S.cards.filter(c => c.status === 'pending' && (slug ? c.project === slug : !proj(c.project)?.archived))
    .sort((a, b) => (b.priority - a.priority) || (a.created - b.created));
}

function render() {
  const r = S.route = parseRoute();
  renderBar(r);
  renderCw();
  const main = $('#main');
  if (!S.loaded) return;
  const key = r.type + ':' + (r.slug || r.id || (r.slugs || []).join(','));
  if (main.dataset.view !== key) { main.replaceChildren(); main.dataset.view = key; main._ui = null; main._q = null; main._done = null; main._dev = null; }
  if (r.type === 'focus') {
    const k = 'f:' + (r.slug || '');
    if (!main._ctx || main._ctx.key !== k) main._ctx = { slug: r.slug, key: k };
    renderFocus(main, main._ctx, {});
  }
  else if (r.type === 'grid') renderGrid(main, r.slugs);
  else if (r.type === 'paihuo') renderPaihuo(main);
  else if (r.type === 'review') renderReview(main, r.id);
  else if (r.type === 'batch') renderBatch(main, r.id);
  else if (r.type === 'devices') renderDevices(main);
  else renderDone(main);
  const n = r.type === 'focus' ? queue(r.slug).length : r.type === 'grid' ? r.slugs.reduce((s, x) => s + queue(x).length, 0) : queue(null).length;
  baseTitle = (n ? `(${n}) ` : '') + (r.type === 'focus' && r.slug ? pname(r.slug) + ' · ' : '') + 'decide';
  if (!flashTimer) document.title = baseTitle;
  const all = queue(null).length;
  if (all !== S.badge) { S.badge = all; try { (all ? navigator.setAppBadge?.(all) : navigator.clearAppBadge?.())?.catch?.(() => {}); } catch {} }  // 装成 app 的，图标上标还剩几张
}

/* 顶栏：只留有待定的项目（加上正在看的那个），每个项目一块色块，颜色互不重复；不用紫色、绿色。「全部」有待定时是红块 */
const TAB_COLORS = [['#2563eb', '#fff'], ['#f2b705', '#1d1d1b'], ['#1e3a8a', '#fff'], ['#ea580c', '#fff'], ['#0ea5e9', '#fff'], ['#a16207', '#fff'], ['#475569', '#fff']];
const TAB_RED = ['#d33f2a', '#fff'];
function hashStr(t) { let x = 7; for (const ch of t) x = (x * 31 + ch.charCodeAt(0)) >>> 0; return x; }
// 老项目先挑：按名字哈希取色，和已上顶栏的撞了就往后顺延；上一轮分到的颜色不变，免得一来新项目大家全换色
function tabColors(slugs) {
  const prev = S.pcol || new Map(), out = new Map(), used = new Set();
  const order = [...slugs].sort((a, b) => ((proj(a)?.created || 0) - (proj(b)?.created || 0)) || (a < b ? -1 : 1));
  for (const t of order) if (prev.has(t) && !used.has(prev.get(t))) { out.set(t, prev.get(t)); used.add(prev.get(t)); }
  for (const t of order) {
    if (out.has(t)) continue;
    let i = hashStr(t) % TAB_COLORS.length;
    for (let k = 0; k < TAB_COLORS.length && used.has(i); k++) i = (i + 1) % TAB_COLORS.length;
    out.set(t, i); used.add(i);
  }
  S.pcol = new Map([...prev, ...out]);
  return out;
}
const pcol = slug => TAB_COLORS[S.pcol?.get(slug) ?? (hashStr(slug) % TAB_COLORS.length)];
function renderBar(r) {
  const total = queue(null).length;
  const cur = r.type === 'focus' ? r.slug : null;
  const ps = S.projects.filter(p => !p.archived && (queue(p.slug).length || p.slug === cur))
    .sort((a, b) => (queue(b.slug).length - queue(a.slug).length) || (b.last - a.last));
  tabColors(ps.filter(p => queue(p.slug).length).map(p => p.slug));
  const tab = (href, label, n, on, col) => h('a', { class: 'tab' + (on ? ' on' : '') + (n ? ' has' : ' zero'), href, 'data-nav': true, style: n ? `--tb:${col[0]};--tf:${col[1]}` : null }, label, h('span', { class: 'n' }, n));
  $('#tabs').replaceChildren(...kids(
    tab('/', '全部', total, r.type === 'focus' && !r.slug, TAB_RED),
    ps.map(p => tab('/p/' + p.slug, p.name, queue(p.slug).length, cur === p.slug, pcol(p.slug)))));
  const tb = $('#tabs'), on = $('.tab.on', tb);
  if (on) {  // 正在看的项目整个露出来，左右各留一截看得出还能滑
    const x = on.getBoundingClientRect().left - tb.getBoundingClientRect().left + tb.scrollLeft;
    if (x < tb.scrollLeft + 34 || x + on.offsetWidth > tb.scrollLeft + tb.clientWidth - 34) tb.scrollLeft = x - 46;
  }
  tb.classList.toggle('ov', tb.scrollWidth > tb.clientWidth + 2);
  const band = r.type !== 'focus' ? '' : r.slug ? (queue(r.slug).length ? pcol(r.slug)[0] : '') : total ? TAB_RED[0] : '';
  $('.bar')?.style.setProperty('--band', band || 'transparent');
  const left = r.type === 'focus' ? queue(r.slug).length : 0;
  $('#left').replaceChildren(...(r.type === 'focus' && left ? ['还剩', h('span', { class: 'n' }, left)] : []));
  $$('.right a[data-k]').forEach(a => a.classList.toggle('on', a.dataset.k === (r.type === 'review' ? 'done' : r.type)));
}

/* ---------- 一次一张 ---------- */
function curCard(ctx) {
  const q = queue(ctx.slug);
  let id = S.cur[ctx.key];
  if (!q.some(c => c.id === id)) {
    const i = Math.min(Math.max(ctx.idx ?? 0, 0), q.length - 1); // 空队列时 idx 是 -1，新卡来了要从 0 取，否则停在「都定完了」
    id = i >= 0 ? q[i].id : null;
    S.cur[ctx.key] = id;
  }
  ctx.idx = q.findIndex(c => c.id === id);
  return { q, c: id ? S.byId.get(id) : null };
}
/* 换掉一屏的内容，但正在写字的输入框不离开页面：一摘下来光标就没了，拼到一半的拼音也断 */
function swapKids(root, stay, els) {
  if (!stay || stay.parentNode !== root) return root.replaceChildren(...els);
  [...root.children].forEach(e => { if (e !== stay) e.remove(); });
  let after = false;
  for (const e of els) { if (e === stay) after = true; else if (after) root.append(e); else root.insertBefore(e, stay); }
}
function renderFocus(host, ctx, o) {
  let ui = host._ui;
  if (!ui) { ui = host._ui = { root: h('section', { class: 'focus' }), id: undefined, rev: null }; host.append(ui.root); }
  const { q, c } = curCard(ctx);
  if (!c) {
    if (ui.id !== null) { ui.root.replaceChildren(emptyEl(ctx.slug)); ui.id = null; }
    return;
  }
  if (ui.id !== c.id || ui.rev !== c.rev) {
    ui.root.classList.toggle('textq', tileMode(c));
    ui.root.classList.toggle('docq', docOpts(c).length > 0);
    // 手机上带图 / 视频的卡：题目和选项按钮一起钉在底部，图在上面；不然题目排在图下面、被底栏盖住
    ui.root.classList.toggle('sheet', !o.compact && !tileMode(c));
    const say = !o.review && hasSay(c) ? (ui.id === c.id && $(':scope > .say', ui.root)) || sayEl(c, ctx) : null;
    swapKids(ui.root, say, kids(stageEl(c, ctx, o), infoEl(c, ctx, o), say, factsEl(c, o), o.compact ? null : railEl(q, ctx)));
    if (say) paintSay(say, c, ctx);
    // 换了一张：短暂不接点选。连点两下的第二下、按数字按快了，会落在刚换上来、还没看过的那张上（授权卡点错就是真执行了）
    if (ui.id !== c.id && ui.id !== undefined) {
      const now = performance.now(); S.lock.forEach((t, id) => { if (t < now) S.lock.delete(id); });
      S.lock.set(c.id, now + (isPerm(c) ? 800 : 300));
    }
    ui.root.classList.toggle('hold', isPerm(c) && ui.id !== c.id);
    ui.id = c.id; ui.rev = c.rev;
    if (!o.compact) { watchSheet(ui.root); watchTiles(ui.root); }
    if (!o.compact && tileMode(c) && figIdx(c).length) guardFigs(host, ctx, o, c);
  } else if (!o.compact) {
    const old = $('.rail', ui.root), nr = railEl(q, ctx);
    old ? old.replaceWith(nr) : ui.root.append(nr);
    const k0 = $('.tt .kin', ui.root), k1 = o.review ? null : kinEl(c);  // 同类的又来了几张、或别处定掉了几张：入口上的数跟着变
    if (k0 && k1) k0.replaceWith(k1); else if (k0) k0.remove(); else if (k1) $('.tt h1', ui.root)?.after(k1);
  }
}
/* 运行时兜底：文字题排法下量一次整题的图，任何一张短边被压到看不清就整张卡换回大图 + 底部按钮。
   以后再冒出没见过的卡型（选项多、说明长、图多），也不会把要看的东西挤没 */
function guardFigs(host, ctx, o, c) {
  const check = () => {
    const ui = host._ui;
    // 方案卡不换「大图 + 底部按钮」：方案文字会被底部一排长按钮压到几十 px 高
    if (!ui || ui.id !== c.id || ui.rev !== c.rev || S.wide.has(c.id) || !tileMode(c) || c.plan) return;
    const min = innerWidth > 760 ? 90 : 60;
    const small = [...ui.root.querySelectorAll('.qstage .stage .frame')].some(f => {
      const r = f.getBoundingClientRect(), m = f.querySelector('img, video');
      const ready = m && (m.tagName === 'VIDEO' ? m.readyState >= 1 : m.complete && m.naturalWidth);
      return r.width > 0 && (ready || r.height > 0) && Math.min(r.width, r.height) < min;
    });
    if (!small || (c.options || []).some(x => x.media != null)) return;
    S.wide.add(c.id); ui.rev = null; ctx.review ? render() : renderFocus(host, ctx, o);
  };
  setTimeout(check, 500); setTimeout(check, 1600);
}
function emptyEl(slug) {
  return h('div', { class: 'empty' }, h('h2', null, '都定完了'),
    h('p', null, (slug ? pname(slug) + '没有待定的卡片。' : '') + '新卡片会自己出现，页面开着就行。'));
}
/* 几张图就并排几张：试每种列数，选让图片总面积最大的那种 */
const NARROW = 260, CAP_NARROW = 70; // 与 style.css 里 @container (max-width: 260px) 的说明行高度一致
function bestCols(ars, W, H, gap, cap) {
  const n = ars.length; let best = 1, bestA = -1;
  for (let c = 1; c <= n; c++) {
    const r = Math.ceil(n / c), cw = (W - gap * (c - 1)) / c, ch = (H - gap * (r - 1)) / r - (typeof cap === 'function' ? cap(cw) : cap);
    if (cw <= 0 || ch <= 0) continue;
    let a = 0;
    for (const ar of ars) { const w = Math.min(cw, ch * ar); a += w * w / ar; }
    if (a > bestA * 1.02) { bestA = a; best = c; }
  }
  return best;
}
function gridFit(el, media, opt) {
  const ars = media.map(m => m.w && m.h ? m.w / m.h : 16 / 9);
  const fit = () => {
    const W = el.clientWidth; if (!W) return;
    const o = opt(), H = o.h || el.clientHeight; if (!H) return;
    const cols = bestCols(ars, W, H, o.gap, o.cap);
    el.style.setProperty('--cols', cols);
    el.style.setProperty('--rows', Math.ceil(media.length / cols));
    el.classList.add('multi');
  };
  new ResizeObserver(() => requestAnimationFrame(fit)).observe(el);
  queueMicrotask(fit); // 后台标签页里 ResizeObserver 可能不触发，挂上 DOM 后先算一次
}
function isBroken(label) { return /崩|错|废|旧版|上一版/.test(label || ''); }

/* 文字选择题：选项不带图，就把每个选项画成一块大卡片（示意图有的话放在上面） */
/* 授权卡：本机 Claude 的钩子正等着这张卡，答了 Claude 就继续，所以不能撤回、不能「在对话里说」 */
const isPerm = c => c.kind === 'perm';
/* 不属于任何选项的图 = 整题的示意图；属于选项的图放进那个选项卡 */
const figIdx = c => { const used = new Set((c.options || []).map(x => x.media).filter(m => m != null)); return (c.media || []).map((_, i) => i).filter(i => !used.has(i) && c.media[i].role !== 'src'); };
/* 既有整题示意图、又有选项自带的图（392：两张方案图 + 三张选项小图）：示意图放上面，选项图进各自的卡，不再五张混排 */
const mixed = c => (c.options || []).some(x => x.media != null) && figIdx(c).length > 0;
/* 整题的图本身就是要比的东西（611：六条同种子视频 + 六个文字选项）：两张以上照片 / 视频，不算示意图 */
const subjectFigs = c => figIdx(c).filter(i => c.media[i].kind === 'video' || !/\.svg$/i.test(c.media[i].src || '')).length >= 2;
function tileMode(c) {
  const opts = c.options || [];
  if (docOpts(c).length) return true;
  if (isPerm(c) && opts.every(x => x.media == null)) return true;
  // 兜底量过：文字题排法把图压到看不清，这张卡改回大图 + 底部按钮
  if (S.wide.has(c.id) && opts.every(x => x.media == null)) return false;
  if (mixed(c)) return true;
  // 选项带说明不再把要比的视频 / 照片挤成细条（611 在 1280×690 上六条视频只剩 17 px 高）
  // 没图的卡一个选项也画成卡片（以前只剩一个选项时，整屏空白加一句「这张没有图」）
  return opts.length >= (figIdx(c).length ? 2 : 1) && opts.every(x => x.media == null) && (!figIdx(c).length || Boolean(c.plan) || (opts.some(x => x.desc) && !subjectFigs(c)));
}
/* 每个普通选项都能「选它 + 写哪里要改」；通过 / 返修这类本身带意见框的、多选卡不加 */
const canRevise = (c, x) => !isPerm(c) && !c.multi && c.status === 'pending' && x.style !== 'bad' && x.style !== 'good';
function reviseBtn(c, x, ctx, cls) {
  return h('button', { class: cls || 'rv', type: 'button', title: `选「${x.label}」并写哪里要改`, onclick: e => { e.stopPropagation(); revise(c, x.id, ctx); } }, '要改…');
}
// 「要改…」旁边一个话筒：按住说话，松开把字填进这个选项的意见框；返修 / 要改这类兜底项只放话筒
function rvGroup(c, x, ctx, rv) {
  const vm = c.status === 'pending' && !c.multi && !isPerm(c) && (rv || x.style === 'bad');
  const mic = vm ? micBtn(voNote(c, x.id, cur => revise(cur, x.id, ctx)), `说「${x.label}」哪里要改：按住说话，松开变成文字`) : null;
  if (!rv && !mic) return null;
  return h('div', { class: 'rvg' }, rv ? reviseBtn(c, x, ctx) : null, mic);
}
const four = () => innerWidth >= 1100 ? 4 : 2;
function tilesEl(c, ctx) {
  const opts = c.options || [], sel = S.multi.get(c.id) || new Set();
  const noting = S.note && S.note.id === c.id ? S.note.oid : null;
  const mine = mineOf(c);
  // 带图的选项排一行（最多 3 列），没图的（如「要改」）单独占一整行、排在下面，不和图卡抢格子
  // 四张带图的选项排一行，不排成三加一（5324：第四张掉到屏幕外，上面的对比图也被挤没了）
  const pics = hasPics(c), np = opts.filter(x => optPic(c, x) || x.gen).length, pn = np === 4 ? four() : Math.min(3, np) || 1;
  // 纯文字题：「要改」这类兜底项压成底下一条，正经选项按条数排满，不留空格子（401：4 句 + 要改 曾排成 3+2）
  const slim = x => !pics && x.style === 'bad' && opts.length >= 3;
  const main = opts.filter(x => !slim(x)), m = main.length;
  const long = main.reduce((a, x) => a + (x.label || '').length, 0) / Math.max(1, m) > 14;
  const cols = m <= 3 ? m : m === 4 ? (long ? 2 : 4) : m <= 6 ? 3 : (m === 9 || m === 10) && !long ? 5 : 4;
  return h('div', { class: 'tiles', 'data-np': np, style: `--n:${cols};--pn:${pn}`, role: 'group', 'aria-label': '选项' }, opts.map((x, i) => {
    const rv = !hasSay(c) && canRevise(c, x), g = hasSay(c) ? null : rvGroup(c, x, ctx, rv), pk = S.pick.get(c.id) === x.id;
    return h('div', { class: 'tilew' + (g ? ' has-rv' : '') + (g && g.querySelector('.mic') ? ' has-mic' : '') + (pics && !(optPic(c, x) || x.gen) ? ' nopic' : '') + (slim(x) ? ' slim' : '') },
      h('button', { class: 'tile' + (x.style === 'good' ? ' go' : x.style === 'bad' ? ' no' : '') + (x.rec ? ' rec' : '') + (sel.has(x.id) || noting === x.id || pk || mine.ids.has(x.id) ? ' sel' : ''),
        type: 'button', 'data-oid': x.id, title: i < 9 ? '按 ' + (i + 1) + (rv ? '；Shift + ' + (i + 1) + ' 选它并写意见' : '') : '', onclick: () => choose(c, x.id, ctx) },
        optPic(c, x) || x.gen ? picEl(c, x, ctx) : null,
        h('span', { class: 'tile-k' }, c.multi ? h('span', { class: 'tile-ck', 'aria-hidden': 'true' }) : null, keyNo(i), mine.ids.has(x.id) ? h('span', { class: 'mine' }, mine.tag) : null,
          pk && x.style !== 'bad' && typed(c) ? h('span', { class: 'tile-2' }, '再点一次，连话一起交') : null),
        x.rec && !pk ? h('span', { class: 'tile-tag' }, '推荐') : null,
        h('span', { class: 'tile-t' }, hl(x.label)),
        x.desc ? h('span', { class: 'tile-d' }, hl(x.desc)) : null),
      g);
  }), c.multi && c.status === 'pending' ? multiBar(c, ctx) : null);
}
/* 多选：选项下面一条，写清可多选、已选几项，确定 / 确定并写意见都在手边（407 的确定按钮藏在标题旁） */
function multiBar(c, ctx) {
  const sel = S.multi.get(c.id) || new Set(), n = sel.size;
  return h('div', { class: 'mbar' },
    h('span', { class: 'mh' }, n ? `已选 ${n} 项` : '可多选：点卡片或按数字勾选', h('small', null, n ? '　回车确定' : '')),
    hasSay(c) ? null : h('button', { class: 'tx', type: 'button', disabled: !n, onclick: () => multiNote(c, ctx) }, '确定并写意见'),
    h('button', { class: 'b go', type: 'button', disabled: !n, onclick: () => submit(c, [...sel], ctx) }, n ? `确定（${n} 项）` : '确定'));
}
/* 选项配图：后台出图，出来之前画占位 */
function optPic(c, x) { return x.pic || (x.media != null ? (c.media || [])[x.media] : null); }
function picEl(c, x, ctx) {
  const p = optPic(c, x);
  if (!p) return h('span', { class: 'tile-pic wait', 'aria-hidden': 'true' }, h('span', null, '配图生成中…'));
  const own = x.media != null && p === (c.media || [])[x.media];
  const ar = p.w && p.h ? `aspect-ratio:${p.w} / ${p.h}` : null;
  // 选项自带的图点一下是放大看，不是选它（选它点卡片其余地方或按数字键）
  const zoom = own ? e => { e.stopPropagation(); openLb(c, x.media, ctx); } : null;
  const img = h('img', { src: p.thumb && !/\.svg$/i.test(p.src) ? p.thumb : p.src, alt: '', loading: 'lazy', decoding: 'async' });
  const box = h('span', { class: 'tile-pic' + (/\.svg$/i.test(p.src) ? ' fit' : '') + (own ? ' zoomable' : ''), style: ar, title: own ? (fine ? '点图或滚轮原地放大' : '点图放大') : null, onclick: zoom }, img);
  if (own && fine) { attachZoom(img, box, p.orig || p.src); box.append(bigBtn(() => openLb(c, x.media, ctx), true)); }
  return box;
}
const hasPics = c => (c.options || []).some(x => x.pic || x.gen || x.media != null);
/* 方案文字和卡里其余的视频 / 照片一起排：宽屏文字在左、媒体在右，手机上下排（拆成文字时不能把视频丢了） */
function mixF(c, pick) {
  const all = pick ? (c.media || []).filter(m => m.role !== 'src') : figIdx(c).map(i => c.media[i]);
  const ar = all.length === 1 && all[0].w && all[0].h ? all[0].w / all[0].h : 16 / 9;
  // 竖片只要窄窄一栏，横片和多张给得多一些，剩下的都给文字；挑图卡图是主角，图那栏给最宽
  return pick ? 1.6 : all.length > 1 ? 1.1 : ar < 1 ? 0.5 : 0.9;
}
function planMix(c, ctx, st, pick) {
  return h('div', { class: 'planmix', style: `--mixf:${mixF(c, pick)}fr` }, planEl(c, ctx), st);
}
function stageEl(c, ctx, o) {
  if (docOpts(c).length) return readerEl(c, ctx);
  if (!tileMode(c)) { const st = mediaStage(c, ctx, o); return c.plan ? planMix(c, ctx, st, true) : st; }
  const has = figIdx(c).length > 0 || Boolean(c.code) || Boolean(c.plan);
  // 有示意图：宽屏上选项卡竖排在图右边，图拿满整个高度
  // 选项带图也进右栏：放不下时 sideFit 会加宽、排两列，再不行才挪到图下方（392 方案图被压到 112 px）
  // 选项多也进右栏：排到图下会把图压扁，兜底换回「大图 + 底部按钮」又会折成很多行
  const side = has && (c.options || []).length <= 9;
  const fig = c.plan ? (figIdx(c).length ? planMix(c, ctx, mediaStage(c, ctx, o, figIdx(c))) : planEl(c, ctx))
    : figIdx(c).length ? mediaStage(c, ctx, o, figIdx(c)) : c.code ? codeEl(c) : null;
  const q = h('div', { class: 'qstage' + (has ? ' has-fig' : '') + (side ? ' side' : '') + (hasPics(c) ? ' pics' : '') + (c.plan ? ' planq' : '') }, fig, lkHero(c, o), tilesEl(c, ctx));
  // 方案没有固定宽高比（ars 为空）：求解器取放得下全部选项的最窄右栏，剩下的都给方案文字
  // 方案 + 视频 / 照片：媒体只拿到方案旁边那一栏，按那一栏的宽度算它能画多大（九个长选项把右栏撑宽时，照片会被挤到几十 px）
  if (!has && !hasPics(c)) roomFit(q);
  if (side) sideFit(q, c.plan && !figIdx(c).length ? [] : figIdx(c).map(i => { const m = c.media[i]; return m.w && m.h ? m.w / m.h : 16 / 9; }),
    c.plan ? mixF(c) : 0);
  return q;
}
/* 纯文字题：地方够就把字放大（副屏隔着一米看，原来三个选项缩在中间一小条、四周全空）。从大到小试，选第一个放得下的 */
function roomFit(q) {
  const fit = () => {
    if (!q.isConnected || !q.clientHeight || innerWidth <= 760) return q.classList.remove('xl', 'lg', 'tight');
    const t = q.querySelector('.tiles'); if (!t) return;
    for (const k of ['xl', 'lg', '', 'tight']) {
      q.classList.remove('xl', 'lg', 'tight'); if (k) q.classList.add(k);
      if (q.scrollHeight <= q.clientHeight + 1 && t.getBoundingClientRect().height <= q.clientHeight * .82) break;
    }
  };
  let w = 0, hh = 0;
  new ResizeObserver(() => { if (q.clientWidth === w && q.clientHeight === hh) return; w = q.clientWidth; hh = q.clientHeight; requestAnimationFrame(fit); }).observe(q);
  queueMicrotask(fit);
}
/* ---------- 稿件阅读器：剧本 / 文案稿做成图当选项，一张张点开放大才看得清，太不方便 ----------
   选项带全文（doc）的卡：一稿一屏、网页大字排，顶上一排稿名切换，← → 或左右滑换一稿，每稿底下直接选 / 勾选；
   没有全文的选项（要改、都不要）排在底栏右边。原图还在，「看原图」打开。 */
const docOpts = c => (c.options || []).filter(x => x.doc && (x.doc.lines || []).length);
function docCur(c) {
  const ds = docOpts(c), id = S.docCur.get(c.id);
  return ds.find(x => x.id === id) || ds.find(x => x.rec) || ds[0];
}
/* 分镜稿排成表（排成一段段文字还是看不清，要像分镜表那样清楚）：
   两个以上「01  0:00–0:04」这种镜头头，就每镜一行：镜 · 时间 ｜ 画面 ｜ 台词 / 字幕 ｜ 备注；手机上每镜一块卡 */
const SHOT_RE = /^(?:镜\s*|第\s*|[Ss])?(\d{1,2})镜?\s+(\d{1,2}[:：]\d{2}\s*[–—~～-]\s*\d{1,2}[:：]\d{2}|-)\s*(.*)$/;
const SAY_RE = /^(开场字幕|落版字幕|字幕|台词|对白|旁白|口播|画外音|VO)\s*[：:]\s*/;
function sayLine(t) {
  const m = t.match(SAY_RE), k = m && !/^(台词|对白)$/.test(m[1]) ? m[1] : null;
  const body = (m ? t.slice(m[0].length) : t).replace(/」(?=[^\s，。、；：！？）」』…—])/g, '」\n');
  return h('p', null, k ? h('span', { class: 'sk' }, k) : null, hl(body));
}
function docBody(lines) {
  const line = ([r, t]) => r === 's' ? h('h3', { class: 'doc-s' }, hl(t)) : h('p', { class: 'doc-' + r }, hl(t));
  const intro = [], rows = [];
  let row = null;
  for (const [r, t] of lines) {
    if (r === 's') {
      const m = t.match(SHOT_RE);
      row = m ? { no: m[1].padStart(2, '0'), tm: m[2] === '-' ? '' : m[2].replace(/\s+/g, '').replace(/：/g, ':'), p: m[3] ? [m[3]] : [], say: [], n: [] } : { sec: t };
      rows.push(row);
      continue;
    }
    if (!row || row.sec) { (row ? row.after || (row.after = []) : intro).push([r, t]); continue; }
    (r === 'say' ? row.say : r === 'n' ? row.n : row.p).push(t);
  }
  if (rows.filter(x => x.no).length < 2) return lines.map(line);
  const cell = (cls, k, kids) => h('td', { class: cls, 'data-k': k }, kids);
  return [intro.map(line), h('table', { class: 'stab' },
    h('thead', null, h('tr', null, h('th', { class: 'c-no' }, '镜'), h('th', { class: 'c-p' }, '画面'), h('th', { class: 'c-say' }, '台词 / 字幕'), h('th', { class: 'c-n' }, '备注'))),
    h('tbody', null, rows.map(x => x.sec
      ? h('tr', { class: 'sec' }, h('td', { colspan: '4' }, h('b', null, hl(x.sec)), (x.after || []).map(line)))
      : h('tr', null,
        h('td', { class: 'c-no' }, h('b', null, x.no), h('span', null, x.tm)),
        cell('c-p', '画面', x.p.map(t => h('p', null, hl(t)))),
        cell('c-say', '台词 / 字幕', x.say.map(sayLine)),
        cell('c-n', '备注', x.n.map(t => h('p', null, hl(t.replace(/^(注|备注|说明)\s*[：:]\s*/, '')))))))))];
}
function readerEl(c, ctx) {
  const ds = docOpts(c), cur = docCur(c), i = ds.indexOf(cur), n = ds.length;
  const sel = S.multi.get(c.id) || new Set(), mine = mineOf(c), pend = c.status === 'pending';
  const picked = x => sel.has(x.id) || mine.ids.has(x.id);
  const num = x => (c.options || []).indexOf(x) + 1;
  const tabs = n > 1 ? h('div', { class: 'dtabs', role: 'tablist', 'aria-label': '稿件' }, ds.map(x =>
    h('button', { class: 'dtab' + (x === cur ? ' on' : '') + (picked(x) ? ' sel' : ''), role: 'tab', type: 'button', 'aria-selected': String(x === cur),
      title: x.desc || x.label, onclick: () => docShow(c, ctx, x.id) },
      h('span', { class: 'dk' }, picked(x) ? '✓' : String(num(x))),
      h('span', { class: 'dl' }, hl(x.label)),
      x.rec ? h('b', { class: 'dr' }, '推荐') : null,
      mine.ids.has(x.id) ? h('span', { class: 'mine' }, mine.tag) : null,
      x.desc ? h('span', { class: 'dd' }, hl(x.desc)) : null))) : null;
  const d = cur.doc, m = cur.media != null ? (c.media || [])[cur.media] : null;
  const body = h('article', { class: 'doc', tabindex: '0', 'aria-label': cur.label },
    h('header', { class: 'doc-h' },
      m ? h('button', { class: 'dorig', type: 'button', title: '打开原来那张图', onclick: () => openLb(c, cur.media, ctx) }, '看原图') : null,
      h('h2', null, hl(d.title || cur.label)),
      cur.desc ? h('p', { class: 'doc-why' }, cur.rec ? h('b', { class: 'dr' }, '推荐') : null, hl(cur.desc)) : null),
    docBody(d.lines));
  if (body.querySelector('.stab')) body.classList.add('tbl');
  let x0 = null, y0 = null;
  body.addEventListener('touchstart', e => { if (e.touches.length === 1) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; } }, { passive: true });
  body.addEventListener('touchend', e => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
    if (Math.abs(dx) > 70 && Math.abs(dy) < 50) docGo(c, ctx, dx < 0 ? 1 : -1);
  }, { passive: true });
  const rest = (c.options || []).filter(x => !x.doc);
  const foot = h('div', { class: 'dfoot' },
    n > 1 ? h('span', { class: 'dnavs' },
      h('button', { class: 'dnav', type: 'button', onclick: () => docGo(c, ctx, -1) }, '‹ 上一稿'),
      h('span', { class: 'dpos' }, `${i + 1} / ${n}`),
      h('button', { class: 'dnav', type: 'button', onclick: () => docGo(c, ctx, 1) }, '下一稿 ›')) : null,
    h('span', { class: 'dsp' }),
    pend ? h('button', { class: 'b dpick' + (picked(cur) ? ' sel' : ' go'), type: 'button', 'data-oid': cur.id, onclick: () => choose(c, cur.id, ctx) },
      c.multi ? (picked(cur) ? `✓ 已勾选《${cur.label.replace(/^《|》$/g, '')}》` : `勾选这稿`) : '就选这稿') : null,
    pend ? rest.map(x => h('button', { class: 'b dalt' + (x.style === 'bad' ? ' no' : '') + (sel.has(x.id) ? ' sel' : ''), type: 'button', 'data-oid': x.id,
      title: x.desc || '', onclick: () => choose(c, x.id, ctx) }, hl(x.label))) : null,
    pend && c.multi ? h('button', { class: 'b go dok', type: 'button', disabled: !sel.size, onclick: () => submit(c, [...sel], ctx) },
      sel.size ? `确定（${sel.size} 项）` : '先勾选') : null);
  return h('div', { class: 'reader' + (n > 1 ? '' : ' one'), 'data-cid': c.id }, tabs, body, foot);
}
function docRedraw(c, ctx, keepScroll) {
  const host = ctxHost(ctx), old = host && host.querySelector(`.reader[data-cid="${c.id}"]`);
  if (!old) return;
  const st = keepScroll ? old.querySelector('.doc').scrollTop : 0, tx = (old.querySelector('.dtabs') || {}).scrollLeft || 0;
  const nr = readerEl(c, ctx);
  old.replaceWith(nr);
  nr.querySelector('.doc').scrollTop = st;
  const tb = nr.querySelector('.dtabs');
  if (tb) { tb.scrollLeft = tx; const on = tb.querySelector('.on'); if (on && !keepScroll) on.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
}
function docShow(c, ctx, oid) { S.docCur.set(c.id, oid); docRedraw(c, ctx, false); }
function docGo(c, ctx, d) {
  const ds = docOpts(c), i = ds.indexOf(docCur(c));
  if (ds.length > 1) docShow(c, ctx, ds[(i + d + ds.length) % ds.length].id);
}
/* 一组图在 W×H 里按最佳列数排，能画出的总面积（像素²） */
function gridArea(ars, W, H, gap, cap) {
  let best = 0;
  for (let c = 1; c <= ars.length; c++) {
    const r = Math.ceil(ars.length / c), cw = (W - gap * (c - 1)) / c, ch = (H - gap * (r - 1)) / r - cap;
    if (cw <= 0 || ch <= 0) continue;
    let a = 0;
    for (const ar of ars) { const w = Math.min(cw, ch * ar); a += w * w / ar; }
    best = Math.max(best, a);
  }
  return best;
}
/* 按示意图和选项图的真实宽高比精算排法：
   右栏宽度 × 选项列数 × 选项图上限高度逐个试，再试「选项放下面」，
   挑「示意图实际画出的面积 + 选项图实际画出的面积」最大、且选项全放得下的那一种。 */
function sideFit(q, ars, mix) {
  const wideQ = matchMedia('(min-width: 1100px)');
  const pics = q.classList.contains('pics');
  const tilesOf = () => q.querySelector('.tiles');
  const over = () => { const t = tilesOf(); return t && t.scrollHeight > t.clientHeight + 2; };
  const picArea = () => {
    let a = 0, minH = Infinity;
    for (const sp of q.querySelectorAll('.tile-pic')) {
      const b = sp.getBoundingClientRect(), img = sp.querySelector('img');
      const ar = img && img.naturalWidth ? img.naturalWidth / img.naturalHeight : b.width / Math.max(1, b.height);
      const w = Math.min(b.width, b.height * ar); a += w * w / ar; minH = Math.min(minH, w / ar);
    }
    return { a, minH };
  };
  // 方案 + 视频 / 照片（.planmix）：媒体只拿方案旁边那一栏；那一栏不到 160 px 就改成方案在上、媒体在下（九个长选项
  // 把右栏撑到 759 px 时，照片会被挤成 22 px 宽）
  const mixBox = (W, H) => {
    const w = W - 20 - Math.max(Math.min(W, 380), W / (1 + mix));
    return w >= 160 ? { w, h: H, stack: false } : { w: W, h: Math.max(0, (H - 16) / 2.2), stack: true };
  };
  const stackMix = () => {
    const m = q.querySelector('.planmix');
    if (m && mix) m.classList.toggle('stack', mixBox(m.clientWidth, m.clientHeight).stack);
  };
  const set = (k, v) => v == null ? q.style.removeProperty(k) : q.style.setProperty(k, v);
  const apply = o => {
    q.classList.toggle('side', o.side); q.classList.toggle('below', !o.side); q.classList.toggle('dense', Boolean(o.dn));
    set('--sidew', o.side ? o.S + 'px' : null); set('--tcols', o.tc || null); set('--picmax', o.pm ? o.pm + 'vh' : null);
  };
  const fit = () => {
    if (!q.isConnected || !q.clientHeight) return;
    if (!wideQ.matches) { apply({ side: false }); q.classList.remove('below', 'spill'); return; }  // 手机照旧上下排
    const W = q.clientWidth, H = q.clientHeight, GAP = 22, CAP = 30;
    if (tilesOf().dataset.np === '4') tilesOf().style.setProperty('--pn', four());  // 窗口拉宽拉窄，四张图的列数跟着变
    const pn = Number(getComputedStyle(tilesOf()).getPropertyValue('--pn')) || 1;
    const tcs = pics ? [...new Set([pn, Math.min(2, pn), 1])] : [1, 2];
    const pms = pics ? [56, 46, 38, 31, 25, 20, 16, 14.6] : [0];
    const PICMIN = Math.max(130, H * 0.2);
    let best = null, loose = null, scroll = null;
    const consider = (o, figW, figH) => {
      // 示意图满是小字，面积优先给它；选项图只要认得出：每张至少 PICMIN 高，够了再按半权重往大里加
      if (mix) ({ w: figW, h: figH } = mixBox(figW, figH));
      const f = gridArea(ars, figW, figH, 16, CAP), p = pics ? picArea() : { a: 0, minH: Infinity };
      const a = f + 0.5 * p.a;
      if (p.minH < PICMIN) { if (!loose || a > loose.a * 1.01) loose = { ...o, a }; return; }  // 屏太小谁都够不着保底，就退回面积最大的
      if (!best || a > best.a * 1.01) best = { ...o, a };
    };
    // 文字选项先按常规卡试，右栏放不下再换紧凑卡；紧凑卡可以把右栏放到更宽、排三列
    for (const dn of pics ? [false] : [false, true]) {
      if (best) break;
      for (const frac of dn ? [0.33, 0.38, 0.44, 0.5, 0.56, 0.62, 0.68] : [0.2, 0.24, 0.28, 0.33, 0.38, 0.44, 0.5, 0.56]) {
        const S = Math.round(W * frac);
        for (const tc of dn ? [1, 2, 3] : tcs) for (const pm of pms) {
          if ((S - 10 * (tc - 1)) / tc < (pics ? 180 : 240)) continue;  // 每列选项太窄字会一字一行
          const o = { side: true, S, tc, pm, dn };
          apply(o);
          if (!over()) { consider(o, W - S - GAP, H); if (!pics) break; }
          else if (dn && frac <= 0.56) {  // 都放不下时的退路：右栏里滚，挑露出最多的那种
            const t = tilesOf(), d = t.scrollHeight - t.clientHeight;
            if (!scroll || d < scroll.d - 4) scroll = { ...o, d };
          }
        }
      }
    }
    for (const pm of pms) {  // 选项放在示意图下面：示意图拿剩下的高度
      const o = { side: false, pm };
      apply(o);
      const T = tilesOf().getBoundingClientRect().height;
      if (H - T - 18 > H * 0.3 || (pics && H - T - 18 > 102)) consider(o, W, H - T - 18);
    }
    apply(best || loose || scroll || { side: false });
    q.classList.toggle('spill', !(best || loose || scroll));  // 怎么排都放不下：示意图留够看得清的高度，整块上下滚，别把选项切掉
    stackMix();
  };
  let w = 0, hh = 0;
  new ResizeObserver(() => { if (q.clientWidth === w && q.clientHeight === hh) return; w = q.clientWidth; hh = q.clientHeight; requestAnimationFrame(fit); }).observe(q);
  queueMicrotask(fit);
  for (const img of q.querySelectorAll('.tile-pic img')) img.addEventListener('load', () => { w = 0; fit(); }, { once: true });
}
/* 完整命令 / 改动摘要 / 计划全文：等宽显示，长的先折叠 */
/* 字多的方案图拆出来的方案：网页原生文字排（字号清楚），每节配一张示意图；原图在「看原图」里 */
function planEl(c, ctx) {
  const p = c.plan, src = (c.media || []).findIndex(m => m.role === 'src');
  const pic = x => x.pic ? h('div', { class: 'plan-pic' }, h('img', { src: x.pic.thumb || x.pic.src, alt: '', loading: 'lazy' }))
    : x.gen ? h('div', { class: 'plan-pic wait' }, '配图生成中…') : null;
  // 一节是一条条「加粗条目名 + 一两行说明」时：
  // 条目排成块，宽屏自动分栏、不拆散；条目上面的小组名（「图像生成（4 讲）」）单独一行，每组各自分栏
  const body = x => {
    const b = new Set(x.b || []), g = new Set(x.g || []);
    if (!b.size) return x.lines.map(y => h('p', null, hl(y)));
    const out = [];
    let its = null, it = null;
    x.lines.forEach((y, i) => {
      if (g.has(i)) { out.push(h('h4', { class: 'plan-gh' }, hl(y))); its = it = null; return; }
      if (b.has(i)) {
        if (!its) out.push(its = h('div', { class: 'plan-its' }));
        its.append(it = h('div', { class: 'plan-it' }, h('p', { class: 'it-t' }, hl(y))));
        return;
      }
      if (it) it.append(h('p', { class: 'it-d' }, hl(y)));
      else { out.push(h('p', null, hl(y))); its = null; }
    });
    return out;
  };
  const long = (p.secs || []).some(x => x.lines.length > 16);
  // 图上的大标题和卡头标题一字不差时不再重复一遍
  // 只统一全角半角和空白，不删标点（「课程 1:20」和「课程 120」不能算一样）
  const norm = t => String(t || '').replace(/（/g, '(').replace(/）/g, ')').replace(/：/g, ':').replace(/\s+/g, ' ').trim();
  const title = p.title && norm(p.title) !== norm(c.title) ? p.title : '';
  return h('div', { class: 'plan' + (long ? ' long' : '') },
    title || p.sub || src >= 0 ? h('div', { class: 'plan-h' },
      h('div', null, title ? h('h2', null, hl(title)) : null, p.sub ? h('p', null, hl(p.sub)) : null),
      src >= 0 ? h('button', { class: 'plan-src', type: 'button', onclick: () => openLb(c, src, ctx) }, '看原图') : null) : null,
    (p.lines || []).length ? h('ul', { class: 'plan-l' }, p.lines.map(x => h('li', null, hl(x)))) : null,
    (p.secs || []).length ? h('div', { class: 'plan-g' + (p.secs.length === 1 ? ' one' : '') }, p.secs.map((x, i) =>
      h('section', { class: 'plan-s' + (x.pic || x.gen ? ' has-pic' : '') + (isRed(x.color) ? ' rc' : ''), style: x.color ? `--c:${x.color}` : null },
        pic(x),
        h('div', { class: 'plan-b' }, h('h3', null, hl(x.t)), body(x))))) : null,
    (p.foot || []).length ? h('div', { class: 'plan-f' }, p.foot.map(x => h('p', null, hl(x)))) : null);
}
function codeEl(c) {
  const lines = c.code.split('\n').length;
  const long = lines > 16 || c.code.length > 1400;
  const pre = h('pre', { class: 'code' + (long ? ' fold' : '') }, c.code);
  if (!long) return h('div', { class: 'codew' }, pre);
  const label = `展开全部（${lines} 行）`;
  const btn = h('button', { class: 'more', type: 'button', onclick: () => { btn.textContent = pre.classList.toggle('fold') ? label : '收起'; } }, label);
  return h('div', { class: 'codew' }, pre, btn);
}
/* 每张图就是一个选项的多选卡（八张图挑哪几张返修）：直接在图下勾，不用上面看图、下面再从一排同名按钮里找对应的 */
const onPics = c => {
  if (!c.multi || c.status !== 'pending' || tileMode(c)) return false;
  const ms = (c.options || []).filter(x => x.media != null).map(x => x.media);  // 一图对一个选项、图都看得见才算；两个选项共用一张图的照旧用按钮
  return ms.length > 1 && new Set(ms).size === ms.length && ms.every(i => c.media?.[i] && c.media[i].role !== 'src');
};
const keyNo = i => i < 9 ? String(i + 1) : i === 9 ? '0' : '';
function paintPicks(root, c) {
  const sel = S.multi.get(c.id) || new Set();
  root?.querySelectorAll('.fck').forEach(b => { const on = sel.has(b.dataset.oid); b.setAttribute('aria-checked', String(on)); b.closest('.fig').classList.toggle('sel', on); });
}
function mediaStage(c, ctx, o, only) {
  const all = c.media || [], keep = only || all.map((_, i) => i).filter(i => all[i].role !== 'src'), media = keep.map(i => all[i]);
  const optOf = new Map((c.options || []).filter(x => x.media != null).map(x => [x.media, x]));
  const st = h('div', { class: 'stage' });
  // 选项名是一整句（429「A · 你的 AI 不慢，慢的是你」）时说明条排两行，算图高要多留一行
  const longCap = keep.some(i => { const o = optOf.get(i); return o && o.label.length > 3; });
  // 格子窄（743：八张竖图排三四列）时说明行固定两行高、「要改」放第一行，算排法时按这个高度留
  const hasTxt = keep.some(i => optOf.get(i) ? all[i].caption : (all[i].label || all[i].caption));
  const capOf = (base, cw) => hasTxt && cw < NARROW ? Math.max(base, CAP_NARROW) : base;
  if (media.length > 1) gridFit(st, media, () => innerWidth <= 760 ? { gap: 8, cap: cw => capOf(longCap ? 50 : 22, cw), h: innerHeight * 0.62 } : { gap: 16, cap: cw => capOf(longCap ? 62 : 30, cw) });
  if (!media.length) {
    st.append(h('div', { class: 'noimg' }, '这张没有图，直接在下面选'));
    return st;
  }
  keep.forEach(i => {
    const m = all[i], opt = optOf.get(i);
    const ar = m.w && m.h ? `--ar:${m.w} / ${m.h}` : null;
    const frame = h('div', { class: 'frame', style: ar });
    if (m.kind === 'video') {
      const v = h('video', { src: m.src + '#t=0.1', controls: true, playsinline: true, 'webkit-playsinline': true, preload: 'metadata', poster: m.poster || null });
      v.addEventListener('loadedmetadata', () => { if (!ar && v.videoWidth) frame.style.setProperty('--ar', `${v.videoWidth} / ${v.videoHeight}`); });
      frame.append(v);
    } else {
      const img = h('img', { src: m.src, alt: m.label || '', decoding: 'async' });
      img.addEventListener('load', () => { if (!ar && img.naturalWidth) frame.style.setProperty('--ar', `${img.naturalWidth} / ${img.naturalHeight}`); });
      frame.append(img);
      attachLoupe(img, m);
      attachZoom(img, frame, m.orig);
      if (fine) frame.append(bigBtn(() => openLb(c, i, ctx)));
    }
    frame.addEventListener('click', e => {
      if (e.target.tagName === 'VIDEO') return;
      openLb(c, i, ctx);
    });
    const pk = opt && onPics(c), pn = pk ? keyNo(c.options.indexOf(opt)) : '';
    const txt = opt ? (m.caption || '') : [m.label, m.caption ? ' · ' + m.caption : ''].join('');
    const cap = h('div', { class: 'cap' + (txt ? ' txt' : '') },
      pk ? h('button', { class: 'fck', type: 'button', role: 'checkbox', 'data-oid': opt.id, title: pn ? '按 ' + pn + ' 也能勾' : null, onclick: () => choose(c, opt.id, ctx) }, h('span', { class: 'tile-ck', 'aria-hidden': 'true' }), pn ? h('i', null, pn) : null, h('span', null, hl(opt.label)))
        : opt ? h('span', { class: 'lt' + (opt.label.length > 3 ? ' long' : '') }, hl(opt.label)) : (isBroken(m.label) ? h('i', { class: 'dot' }) : null),
      opt && opt.rec ? h('span', { class: 'rec' }, '推荐') : null,
      opt && mineOf(c).ids.has(opt.id) ? h('span', { class: 'mine' }, mineOf(c).tag) : null,
      h('span', { class: 'ct', title: txt || null }, hl(txt)),
      m.kind === 'video' ? h('button', { class: 'zoom', type: 'button', onclick: () => openLb(c, i, ctx) }, '放大') : null,
      opt && !hasSay(c) && canRevise(c, opt) ? reviseBtn(c, opt, ctx, 'rv cap-rv') : null);  // 图下说明行不放话筒（会把带推荐的那格挤成两行、图变矮）；点「要改…」后意见框里有
    st.append(h('figure', { class: 'fig' + (opt ? ' pick' : '') + (opt && opt.rec ? ' rec' : '') + (opt && mineOf(c).ids.has(opt.id) ? ' mine' : '') }, frame, cap));
  });
  paintPicks(st, c);
  let x0 = null, y0 = null;
  st.addEventListener('touchstart', e => { if (e.touches.length === 1) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; } }, { passive: true });
  st.addEventListener('touchend', e => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
    if (Math.abs(dx) > 70 && Math.abs(dy) < 50) step(ctx, dx < 0 ? 1 : -1);
  }, { passive: true });
  return st;
}

// 底栏多高，图区就让出多高（标题行数、链接、正在写意见都会变高）
let sheetRO;
function watchSheet(root) {
  const info = $('.info', root), say = $(':scope > .say', root), sheet = root.classList.contains('sheet');
  sheetRO?.disconnect();
  root.style.removeProperty('--sheet'); root.style.removeProperty('--sayh');
  if (typeof ResizeObserver === 'undefined' || !(say || (info && sheet))) return;
  // 手机上输入框这行贴在最底（--sayh），选项条、题目钉在它上面；图区让出的是两块加起来
  sheetRO = new ResizeObserver(() => requestAnimationFrame(() => {
    const s = say ? Math.ceil(say.getBoundingClientRect().height) : 0;
    root.style.setProperty('--sayh', s + 'px');
    if (sheet && info) root.style.setProperty('--sheet', Math.ceil(info.getBoundingClientRect().height) + s + 'px');
  }));
  if (say) sheetRO.observe(say);
  if (sheet && info) sheetRO.observe(info);
}

// 标题过长（比如把 180 字的结论整段塞进标题：桌面 4 行、手机 9 行，选项和补充信息都被往下挤）：
// 超过 60 字且前 40 字里有「：」就从这里切开，前半当标题，后半按正文字号排在下面；没有冒号就照旧
function splitTitle(t) {
  const cs = [...(t || '')];
  if (cs.length <= 60) return [t || '', ''];
  const i = cs.findIndex((ch, k) => k >= 4 && k <= 40 && (ch === '：' || ch === ':'));
  return i < 0 ? [t, ''] : [cs.slice(0, i).join('').trim(), cs.slice(i + 1).join('').trim()];
}
const kinEl = c => batchable(c) ? h('a', { class: 'kin', href: '/batch/' + c.id, 'data-nav': true, title: '同一个会话推的、选项一样的几张，列在一起一次定完（按 B）' }, `同类 ${kinOf(c).length} 张，一起定`, h('i', { 'aria-hidden': 'true' }, '→')) : null;
function infoEl(c, ctx, o) {
  const [tt, tsub] = splitTitle(c.title);
  return h('div', { class: 'info' },
    h('div', { class: 'tt' },
      // 编号、项目、等了多久排一行小字，题目才是主角
      h('div', { class: 'meta' },
        h('span', { class: 'seq n', title: '在 Claude 里说「' + pad(c.seq) + ' 返修 …」就能指这一张' }, pad(c.seq)),
        o.compact ? null : h('span', { class: 'proj', style: `--pc:${pcol(c.project)[0]}` }, pname(c.project)),
        c.status === 'pending' ? h('span', { class: 'age', 'data-ago': c.created }, ago(c.created)) : null,
        c.repeat > 1 ? h('span', { class: 'rp-m' }, `又推了 ${c.repeat - 1} 次`) : null),
      // 长标题在手机上字号小一档：三位数编号挤窄了标题列，40 字的标题会折成四行；
      // 35 字以上再小一档（36 字的标题曾折成四行）
      h('h1', { class: [...tt].length > 34 ? 'long xlong' : [...tt].length > 30 ? 'long' : null }, hl(tt)),
      c.repeat > 1 ? h('p', { class: 'rpt' }, `同样的卡又推了 ${c.repeat - 1} 次，已并进这一张 · 最近一次 ${ago(c.repeat_at || c.updated)}`) : null,
      o.review || o.compact ? null : kinEl(c),
      tsub ? h('p', { class: 'tsub' }, hl(tsub)) : null,
      c.sub ? h('p', null, hl(c.sub)) : null,
      linksEl(c, o),  // 四宫格里也显示链接：要先看网页的卡在副屏上不能看不出来
      o.review ? rvAnsEl(c) : null),
    o.review ? rvActs(c, ctx) : actsEl(c, ctx));
}

// 完成卡里做完的站点、版本页：图里写的网址点不了，单独排一行可点的链接
// 原来是和标题同色的小药丸，「选题页已上线，看完再挑」这种要先看网页的卡容易漏看——
// 改深色按钮 + 网址，没点开过的标「没打开过」（这台设备记住点过哪些）；没图的文字题第一个链接放到选项上方（lkHero）
let lkSeen;
function lkSeenSet() {
  if (!lkSeen) try { lkSeen = new Set(JSON.parse(localStorage.getItem('decide-lk') || '[]')); } catch { lkSeen = new Set(); }
  return lkSeen;
}
function lkMark(url) {
  const s = lkSeenSet(); s.delete(url); s.add(url);
  try { localStorage.setItem('decide-lk', JSON.stringify([...s].slice(-300))); } catch {}
  $$('[data-lk]').forEach(a => { if (a.dataset.lk === url) a.classList.add('seen'); });
}
function lkName(l) {
  let host = '', name = l.t;
  try { const u = new URL(l.url); host = u.host; if (!name) name = (u.host + u.pathname).replace(/\/$/, ''); } catch { if (!name) name = l.url; }
  return { name, host: l.t && host !== name ? host : '' };  // 没给名字时名字就是网址，不再重复列域名
}
// 四宫格格子太矮，不放大横条，链接都留在标题下一行
const lkHeroOf = (c, o) => !o?.compact && (c.links || []).length && !figIdx(c).length && !c.code && !c.plan && tileMode(c) ? c.links[0] : null;
function lkA(l, cls, kids) {
  return h('a', { class: cls + (lkSeenSet().has(l.url) ? ' seen' : ''), href: l.url, target: '_blank', rel: 'noopener noreferrer', title: l.url, 'data-lk': l.url,
    onclick: e => { e.stopPropagation(); lkMark(l.url); } }, kids);
}
function linksEl(c, o) {
  const hero = lkHeroOf(c, o), ls = (c.links || []).filter(l => l !== hero);
  if (!ls.length) return null;
  return h('div', { class: 'links' }, ls.map(l => {
    const { name, host } = lkName(l);
    return lkA(l, 'lk', [h('span', { class: 'lk-i', 'aria-hidden': 'true' }, '↗'), h('span', { class: 'lk-t' }, name),
      host ? h('span', { class: 'lk-h' }, host) : null, h('span', { class: 'lk-new' }, '没打开过')]);
  }));
}
function lkHero(c, o) {
  const l = lkHeroOf(c, o);
  if (!l) return null;
  const { name, host } = lkName(l);
  return lkA(l, 'lkhero', [h('span', { class: 'lh-k' }, '先打开'), h('span', { class: 'lh-t' }, '「' + name + '」'), h('span', { class: 'lh-k' }, '看完再选'),
    h('span', { class: 'lh-s' }, [host, h('span', { class: 'lk-new' }, '没打开过')]), h('span', { class: 'lh-i', 'aria-hidden': 'true' }, '↗')]);
}

function actsEl(c, ctx) {
  if (S.note && S.note.id === c.id && c.status === 'pending') return noteEl(c, ctx);
  const all = c.options || [], opts = onPics(c) ? all.filter(x => x.media == null) : all;
  const sel = S.multi.get(c.id) || new Set();
  const box = h('div', { class: 'acts' });
  const many = !tileMode(c) && opts.length > 4, bar = many ? h('span', { class: 'optrow' }) : box;
  if (many) { box.classList.add('many'); box.append(bar); }
  if (!tileMode(c)) opts.forEach((x, i) => {
    const cls = 'b' + (x.media != null && x.label.length <= 2 ? ' lt' : '') + (x.style === 'good' ? ' go' : x.style === 'bad' ? ' no' : '') + (x.rec ? ' rec' : '') + (sel.has(x.id) || S.pick.get(c.id) === x.id ? ' sel' : '');
    // 「A · 一整句」这种选项名：手机按钮只显示 A，全名在图下面
    const pre = (x.label.match(/^\s*([A-Za-z0-9]{1,2}|[①-⑩])\s*[·.、:：]\s*\S/) || x.label.match(/^\s*([①-⑳])\s+\S/) || [])[1];
    bar.append(h('button', { class: cls + (pre ? ' hs' : ''), type: 'button', title: [x.desc, keyNo(all.indexOf(x)) && '按 ' + keyNo(all.indexOf(x))].filter(Boolean).join(' · ') || null, 'data-oid': x.id, onclick: () => choose(c, x.id, ctx) },
      x.rec ? h('b', { class: 'rtag' }, '推荐') : null,
      pre ? [h('span', { class: 'bl-full' }, hl(x.label)), h('span', { class: 'bl-short' }, pre)] : hl(x.label)));
    if (x.style === 'bad' && !c.multi && c.status === 'pending' && !isPerm(c) && !hasSay(c)) {
      const m = micBtn(voNote(c, x.id, cur => revise(cur, x.id, ctx)), `说「${x.label}」哪里要改：按住说话，松开变成文字`, 'big');
      if (m) bar.append(m);
    }
  });
  // 手机上「③ ④ ⑤ … 都还油」混排：缩写成编号的按钮均分，没编号的按字长给够，不被截成「都…」
  const hs = box.querySelectorAll('.b.hs').length;
  if (hs && hs < box.querySelectorAll('.b[data-oid]').length) box.classList.add('mixs');
  if (c.multi && !tileMode(c)) box.append(h('button', { class: 'b go', type: 'button', disabled: !sel.size, onclick: () => submit(c, [...sel], ctx) }, sel.size ? `确定（${sel.size} 项）` : onPics(c) ? '先在图下勾选' : '确定'));
  // 手机上选项一长串，确定条在最底下够不着：底部常驻栏里也放一个
  if (c.multi && tileMode(c)) box.append(h('button', { class: 'b go mgo', type: 'button', disabled: !sel.size, onclick: () => submit(c, [...sel], ctx) }, sel.size ? `确定（${sel.size} 项）` : '先勾选'));
  if (tileMode(c) && !c.multi && !docOpts(c).length && c.status === 'pending') box.append(quickOpts(c, ctx));
  if (hasSay(c)) { box.classList.toggle('bare', !box.querySelector('.b[data-oid], .go')); return box; }  // 写话和「在对话里说」在底下那行（say.js）
  if (isPerm(c)) return box;
  const grp = chatGroup(c);
  // 两个小按钮竖着叠成一小列：按钮多的卡（429：A/B/C + 要改）横排会把标题挤成一列一个字。
  // 带颜色带图标的按钮：在对话里说（蓝）、在这里写意见（白）
  box.prepend(h('span', { class: 'chats' },
    h('button', { class: 'chat c-talk', type: 'button', title: '切到推这张卡的 Claude 会话，意见在那里打，这些卡从这里清掉（按 C）；卡片弹出后你已经在对话里说过就不再提醒', onclick: () => toChat(c, ctx) },
      h('i', { class: 'ci ci-talk' }), grp.length > 1 ? [h('span', { class: 'lbl-l' }, `这 ${grp.length} 张在对话里说`), h('span', { class: 'lbl-s' }, `${grp.length} 张对话里说`)] : '在对话里说'),
    h('span', { class: 'cw' }, h('button', { class: 'chat c-write', type: 'button', title: typed(c) ? `你写了还没交：「${ell(typed(c), 40)}」（按 W）` : '选项都不合适？自己写，写什么交什么（按 W）', onclick: () => freeNote(c, ctx) }, h('i', { class: 'ci ci-pen' }), h('span', { class: 'lbl-l' }, typed(c) ? '接着写' : '我自己写'), h('span', { class: 'lbl-s' }, typed(c) ? '接着写' : '自己写')),
      micBtn(voNote(c, '__note', cur => freeNote(cur, ctx)), '直接说意见：按住说话，松开变成文字'))));
  return box;
}

/* 手机：图和方案长，选项被推到好几屏以下时，底栏先给一排小按钮，不用先滑到底才能定；选项卡滑进视野它就收起来 */
function quickOpts(c, ctx) {
  return h('div', { class: 'qopts', role: 'group', 'aria-label': '选项' }, (c.options || []).map((x, i) =>
    h('button', { class: 'qo' + (S.pick.get(c.id) === x.id ? ' sel' : '') + (x.rec ? ' rec' : '') + (x.style === 'bad' ? ' no' : ''), type: 'button', 'data-oid': x.id, onclick: () => choose(c, x.id, ctx) },
      h('i', null, i + 1), h('span', null, hl(x.label)), x.rec ? h('b', null, '推荐') : null)));
}
let tilesIO;
function watchTiles(root) {
  tilesIO?.disconnect(); root.classList.remove('far');
  const t = $('.tiles', root);
  if (!t || innerWidth > 760 || typeof IntersectionObserver === 'undefined') return;
  tilesIO = new IntersectionObserver(([e]) => root.classList.toggle('far', !e.isIntersecting && e.boundingClientRect.top > 0), { rootMargin: '0px 0px -190px 0px' });
  tilesIO.observe(t);
}

const FACT_NAME = { '画面产品': '产品', '上次崩因': '上次', '这次改法': '这次' };
function factsEl(c, o) {
  const fs = (c.facts || []).filter(([k]) => !/^(文件|路径)/.test(k));
  const rv = (c.options || []).some(x => canRevise(c, x));
  const nopt = Math.min(9, (c.options || []).length), ten = (c.options || []).length > 9;
  const k = (key, what) => h('span', { class: 'nw' }, h('kbd', null, key), what);
  const keys = hover && !o.compact ? h('span', { class: 'keys' }, k(nopt > 1 ? `1–${nopt}${ten ? '、0' : ''}` : '1', c.multi ? '勾选' : '选它'), rv ? k('Shift + 数字', '选它，再补一句') : null, c.multi ? k('回车', '确定') : null,
    batchable(c) ? k('B', '同类一起定') : null, isPerm(c) ? null : [k('W', '写话'), k('C', '在对话里说')], docOpts(c).length > 1 ? k('← →', '换一稿') : queue(S.route?.slug).length > 1 || o.review ? k('← →', '翻页') : null, isPerm(c) ? null : k('Z', '撤回')) : null;
  if (!fs.length && !keys) return null;
  // 正在输入框里写的时候，换成这会儿有用的几个键
  const typing = keys && hasSay(c) ? h('span', { class: 'keys keys-s' }, k('回车', '交'), k('Shift + 回车', '换行'), k('Esc', '回到选项，字留着')) : null;
  return h('div', { class: 'facts' }, fs.map(([k, v]) => h('span', null, h('b', null, FACT_NAME[k] || k), hl(v))), keys, typing);
}

function railEl(q, ctx) {
  const id = S.cur[ctx.key];
  return h('nav', { class: 'rail', 'aria-label': '待定队列', hidden: q.length < 2 }, q.map(c => {
    const m = (c.media || []).find(x => x.kind === 'img');
    return h('button', { class: c.id === id ? 'on' : '', type: 'button', title: pad(c.seq) + ' ' + c.title, onclick: () => { S.cur[ctx.key] = c.id; render(); } },
      m ? h('img', { src: m.thumb || m.src, alt: '', loading: 'lazy' }) : h('span', { class: 'ph' }, pad(c.seq)),
      (c.links || []).length ? h('i', { class: 'lkb', title: '这张有网页要看', 'aria-hidden': 'true' }, '↗') : null);
  }));
}

function step(ctx, d) {
  if (ctx.review) return rvStep(d);
  const q = queue(ctx.slug);
  if (q.length < 2) return;
  const i = q.findIndex(c => c.id === S.cur[ctx.key]);
  S.cur[ctx.key] = q[(i + d + q.length) % q.length].id;
  render();
}

/* ---------- 判断 ---------- */
/* 写了字就以字为准。起因：卡片这边写着意见时点别的选项、
   按取消、断网，字也会丢。规矩：每张卡各留一份没交的字（刷新也在）；有没交的字时，点任何选项都不直接提交，先摆出来让他定「一起交」还是「只选不附」；
   只有真交上去了才清掉。所有提交都走 submit()，闸就设在那里，新加的按钮不用各自记得。 */
const ND = {
  k: id => 'nd:' + id, m: new Map(),
  get(id) { if (this.m.has(id)) return this.m.get(id); let t = ''; try { t = sessionStorage.getItem(this.k(id)) || ''; } catch {} this.m.set(id, t); return t; },
  set(id, t) { const ok = this.put(id, t); if (!ok && !this.told) { this.told = true; toast('这个浏览器存不下没交的字，交之前别刷新页面'); } return ok; },
  put(id, t) { this.m.set(id, t); try { t ? sessionStorage.setItem(this.k(id), t) : sessionStorage.removeItem(this.k(id)); return true; } catch { return !t; } },
};
const typed = c => (S.note && S.note.id === c.id ? S.note.text || '' : ND.get(c.id)).trim();
const ell = (t, n) => { t = [...String(t).replace(/\s+/g, ' ').trim()]; return t.length > n ? t.slice(0, n).join('') + '…' : t.join(''); };
function choose(c, oid, ctx) {
  if (!open1(c)) return;
  const x = (c.options || []).find(o => o.id === oid);
  if (hasSay(c) && !c.multi && x) {
    const text = typed(c), again = S.pick.get(c.id) === oid;
    if (x.style === 'bad' ? !(again && text) : text && !again) return sayPick(c, oid, ctx, !text);
    return submit(c, [oid], ctx, text, true);
  }
  if (!c.multi && x && x.style === 'bad') return typed(c) && !(S.note && S.note.id === c.id && S.note.oid === oid) ? submit(c, [oid], ctx) : revise(c, oid, ctx);   // 写着别的字又点「要改」：也先问怎么交
  if (c.multi) {
    const sel = S.multi.get(c.id) || new Set();
    sel.has(oid) ? sel.delete(oid) : sel.add(oid);
    S.multi.set(c.id, sel);
    refreshActs(c, ctx);
    return;
  }
  submit(c, [oid], ctx);
}
function revise(c, oid, ctx) {
  if (c.status !== 'pending') return;
  if (hasSay(c)) return sayPick(c, oid, ctx, true);
  S.note = { id: c.id, oid, text: S.note && S.note.id === c.id ? S.note.text : ND.get(c.id) };
  S.cur[ctx.key] = c.id;
  refreshActs(c, ctx);
}
function refreshActs(c, ctx) {
  const host = ctxHost(ctx);
  docRedraw(c, ctx, true);
  const t = host && $('.tiles', host);
  if (t) t.replaceWith(tilesEl(c, ctx));
  if (host) { paintPicks(host, c); paintSay(sayIn(c.id, host), S.byId.get(c.id) || c, ctx); }
  const a = host && $('.acts', host);
  if (a) a.replaceWith(actsEl(c, ctx));
  else { if (host && host._ui) host._ui.rev = null; render(); }
}
function freeNote(c, ctx) {
  if (c.status !== 'pending' || isPerm(c)) return;
  if (hasSay(c)) return sayFocus(c.id);
  S.note = { id: c.id, oid: '__note', text: S.note && S.note.id === c.id ? S.note.text : ND.get(c.id) };
  S.cur[ctx.key] = c.id;
  refreshActs(c, ctx);
}
function multiNote(c, ctx) {
  const ids = [...(S.multi.get(c.id) || [])];
  if (!ids.length || c.status !== 'pending') return;
  S.note = { id: c.id, oid: '__multi', ids, text: S.note && S.note.id === c.id ? S.note.text : ND.get(c.id) };
  refreshActs(c, ctx);
}
function noteEl(c, ctx) {
  const free = S.note.oid === '__note', many = S.note.oid === '__multi', ask = !!S.note.ask;
  const x = free ? { id: 'note', label: '写意见', style: 'bad' }
    : many ? { id: '__multi', label: (c.options || []).filter(o => S.note.ids.includes(o.id)).map(o => o.label).join('、') }
    : (c.options || []).find(o => o.id === S.note.oid) || { id: S.note.oid, label: '返修', style: 'bad' };
  const bad = x.style === 'bad';
  const tip = free ? (c.note_hint || '不用选现成选项，直接写：要哪个、哪里要改、改成什么样') : c.note_hint || (bad ? '哪里要改？写清楚改哪、改成什么样' : `选「${x.label}」，但哪里要改？写清楚改哪、改成什么样`);
  const ta = h('textarea', { class: 'note', rows: 2, placeholder: tip, 'aria-label': x.label + '意见' });
  ta._cid = c.id;
  ta.value = S.note.text || '';
  const ids0 = many ? [...S.note.ids] : [x.id];   // 开这个框时选的是什么，交的就是什么
  ta.addEventListener('input', () => { if (S.note && S.note.id === c.id) S.note.text = ta.value; ND.set(c.id, ta.value); });
  const give = note => { const ids = ids0; ND.set(c.id, note || ta.value); if (S.note && S.note.id === c.id) S.note = null; submit(c, ids, ctx, note, true); };
  const send = () => {
    const note = ta.value.trim();
    if (free && !note) { ta.focus(); return; }
    give(note);
  };
  const cancel = () => { const t = ta.value.trim(), kept = ND.set(c.id, ta.value); if (S.note && S.note.id === c.id) S.note = null; refreshActs(c, ctx); if (t) toast(kept ? `没交，字给你留着了：「${ell(t, 20)}」` : `没交，字先留着，别刷新页面：「${ell(t, 20)}」`); };
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
  });
  noteFocus(ta);
  // 写着字时点了选项：不替你猜，把「选了什么」和「写了什么」一起摆出来
  if (ask) return h('div', { class: 'acts noting' }, h('div', { class: 'nfor' }, '你选了 ', h('b', null, x.label), '，还写了字，怎么交？'), ta,
    h('div', { class: 'nbtns askb' },
      h('button', { class: 'tx', type: 'button', onclick: cancel }, '先不交'),
      h('button', { class: 'tx', type: 'button', onclick: () => give('') }, '只选，不附这段字'),
      isPerm(c) ? null : h('button', { class: 'tx', type: 'button', onclick: () => { S.note = { id: c.id, oid: '__note', text: ta.value }; refreshActs(c, ctx); } }, '不选了，只交这段字'),
      h('button', { class: 'b no', type: 'button', onclick: send }, '一起交')));
  return h('div', { class: 'acts noting' }, free ? h('div', { class: 'nfor' }, h('b', null, '我自己写'), ' · 不选现成选项，写什么交什么') : bad ? null : h('div', { class: 'nfor' }, h('b', null, x.label), many ? ' · 附意见' : ' · 要改'), ta,
    h('div', { class: 'nbtns' },
      h('span', { class: 'nh' }, '回车提交 · Shift + 回车换行 · Esc 取消'),
      micBtn(voNote(c, S.note.oid, () => {}), '接着说：按住说话，松开把字接在后面'),
      h('button', { class: 'tx', type: 'button', onclick: cancel }, '取消'),
      h('button', { class: 'b no', type: 'button', onclick: send }, free ? '就按这个交' : bad ? '提交' + x.label : '提交意见')));
}
// 语音填进来的意见框：电脑上照常聚焦好按回车，手机上不聚焦、免得键盘弹出来挡住
function noteFocus(ta) {
  const quiet = S.voQuiet && !hover; S.voQuiet = false;
  if (!quiet) setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 30);
}
function ctxHost(ctx) { return [$('#main'), ...$$('.q .qb')].find(el => el._ctx === ctx); }

// sure：意见框里已经看着字点的「交」，不用再问。返回真的交上去没有
/* 这张现在能不能定：以最新的状态为准（手里这份可能是上一次画的），刚换上来的先等一下 */
const open1 = (c, seen) => (S.byId.get(c.id) || c).status === 'pending' && (seen || performance.now() >= (S.lock.get(c.id) || 0));
async function submit(c, choice, ctx, note, sure) {
  if (!choice.length || !open1(c, note !== undefined)) return false;
  if (!sure && note === undefined && typed(c) && hasSay(c)) {  // 多选点「确定」、看大图里点选：写着话就一起带上 / 先放进输入框
    if (!c.multi) return sayPick(c, choice[0], ctx), false;
    note = typed(c);
  } else if (!sure && note === undefined && typed(c)) {
    const text = S.note && S.note.id === c.id ? S.note.text : ND.get(c.id);
    S.note = { id: c.id, oid: choice.length === 1 ? choice[0] : '__multi', ids: choice, text, ask: true };
    if (ctx) S.cur[ctx.key] = c.id;
    refreshActs(c, ctx); return false;
  }
  const was = ND.get(c.id);   // 交的这一刻留着的字；回执到了，期间又写的不动
  const labels = (c.options || []).filter(x => choice.includes(x.id)).map(x => x.label).join('、') || '写了意见';
  const num = h('span', { class: 'n' }, pad(c.seq)), said = ` ${labels}${note ? `：「${ell(note, 40)}」` : ''} · `;
  const it = { key: newKey(), id: c.id, choice, note: note || '', device: device(), at: Date.now() };
  const back = isPerm(c) ? null : () => undo(c.id, ctx, it);
  S.multi.delete(c.id); S.pick.delete(c.id);
  OUT.put(it); setCards();
  S.last = isPerm(c) ? null : [c.id, it.key];  // 按 Z 撤的是最后点的那张，不是最后回执到的那张
  render();
  try {
    const r = await OUT.send(it, () => toast([num, said + (it.kept ? '网络慢，先记在这台上，正在往上交' : '网络慢，正在重试；这台存不下东西，先别关这一页')], back, '', 90000));
    gotCard(r);
    if (r.answer?.key !== it.key) { if (S.last?.[1] === it.key) S.last = null; render(); toast([num, r.status === 'pending' ? ' 这次选择已经在别处撤回了，还在板上' : ' 已经在别处定过了，以那边的为准']); return false; }
    if (ND.get(c.id) === was) ND.set(c.id, '');
    const perm = isPerm(c);
    const jump = c.app?.url && (c.options || []).some(x => x.jump && choice.includes(x.id));
    const where = jump ? (device() === 'Mac' ? '正在打开 app 里的这个会话' : 'Mac 上的 Claude 会切到「' + (c.app.t || '这个会话') + '」')
      : perm ? '已交给 Claude' : !c.session ? '已记下' : r.listening ? '已传给 Claude' : 'Claude 下次查看时收到';
    toast([num, said + where], back, '', 0, back && !note && !c.multi && !jump && choice[0] !== 'note' ? ['补一句', () => sayMore(c, choice[0], ctx, it)] : null);
    // 跳回原会话：板开在 Mac 上就当场用深链接打开；别的设备由 Mac 上的 decide listen 替你切过去
    if (jump && canOpen(c)) openApp(c);
  } catch (e) {
    if (S.last?.[1] === it.key) S.last = null;
    if (e.code === -1 || e.code === 401) return false;  // 还没交上去就点了撤回：undo 那边接着收尾；登录过期：留在本机，登录后接着交
    if (note && ND.get(c.id) === was) ND.set(c.id, note);
    if (note && hasSay(S.srv.get(c.id) || c)) { if (choice[0] !== 'note' && !c.multi) S.pick.set(c.id, choice[0]); if (ctx && !sayBusy(c.id)) S.cur[ctx.key] = c.id; }  // 正在别的卡上写就不抢过去
    else if (note && !S.note) { S.note = { id: c.id, oid: choice.length > 1 ? '__multi' : choice[0] === 'note' ? '__note' : choice[0], ids: choice, text: ND.get(c.id) || note }; if (ctx) S.cur[ctx.key] = c.id; }   // 正在别的卡上写就不抢过去，字留在原卡上
    render();
    toast('没提交上：' + e.message + (note ? '。你写的字还在' : ''));
    recheck(c.id); return false;
  }
  loadState();
  return true;
}
/* 撤回只撤那一次提交（认提交号）：这台上立刻放回待定，送不出去就一直重试；晚到的旧提交、后来重新选的都不会弄混 */
async function undo(cid, ctx, it) {
  if (ctx) S.cur[ctx.key] = cid;
  const key = it?.key || S.srv.get(cid)?.answer?.key;
  if (!key) {  // 以前的卡、命令行记的答案没有提交号
    try { gotCard(await api('/api/cards/' + cid + '/reopen', { method: 'POST', body: {} })); render(); toast('已撤回，重新定这一张'); }
    catch (e) { toast('撤回失败：' + e.message); }
    return;
  }
  await undoAll([[cid, key]], '已撤回，重新定这一张');
}
async function undoAll(xs, msg) {
  const jobs = xs.map(([id, key]) => {
    const it = OUT.items.get(key), a = it || S.srv.get(id)?.answer; if (it) OUT.drop(it);  // 还在路上的那次不再交
    if (a?.note && a.key === key && !ND.get(id)) {  // 撤的就是这一次：写过的字、选过的项放回输入框（别处后来定的那份不动）
      ND.set(id, a.note); const ch = (a.choice || []).filter(x => x !== 'note');
      if (S.srv.get(id)?.multi) S.multi.set(id, new Set(ch)); else if (ch[0]) S.pick.set(id, ch[0]);
    }
    return OUT.send({ undo: true, key, id, at: Date.now() }, () => toast('这台上已经撤回了；网络慢，正在告诉服务端', null, '', 90000));
  });
  OUT.kick(); setCards(); render(); toast(msg);
  const done = await Promise.allSettled(jobs), bad = done.filter(r => r.status === 'rejected' && r.reason?.code !== -1);
  done.forEach((r, i) => r.status === 'fulfilled' ? gotCard(r.value) : recheck(xs[i][0]));
  const still = done.filter(r => r.value?.status === 'answered').length;
  render();
  if (bad.length || still) toast(bad.length ? `有 ${bad.length} 张没撤成：${bad[0].reason.message}` : '这张后来又定过，以后来的为准');
}

/* 跳到推卡的那个会话：由 Mac 上收答案的 decide listen 切过去，断了由每分钟的巡检切；
   板开在 Mac 上、又没有 listen 在等时（服务端说 open），网页自己用深链接打开 app */
const appOf = c => c.app?.url || '';
const appName = c => { const t = [...(c.app?.t || '这个会话')]; return t.length > 24 ? t.slice(0, 24).join('') + '…' : t.join(''); };
const canOpen = c => device() === 'Mac' && Boolean(appOf(c));
function openApp(c) {
  try { location.href = appOf(c); } catch (e) { toast('没能打开 app：' + e.message); }
}
/* 「在对话里说」：同一个 Claude 会话推来的待定卡一起清掉，那个会话会收到通知，并切到那个会话 */
function chatGroup(c) {
  return c.session ? S.cards.filter(x => x.status === 'pending' && x.session === c.session) : [c];
}
async function toChat(c, ctx) {
  askNotify();
  // 卡一清，写的字跟着没：这一组每张没交的字都先复制好，复制不成就不清卡
  const pack = () => chatGroup(c).filter(x => x.status === 'pending').map(x => x.id + '|' + typed(x)).join('\n'), had = pack();
  const left = chatGroup(c).filter(x => x.status === 'pending' && typed(x));
  const mineText = left.map(x => (left.length > 1 ? `${pad(x.seq)} ${x.title}：` : '') + typed(x)).join('\n');
  if (mineText) {
    try { await navigator.clipboard.writeText(mineText); }
    catch { if (S.note?.id !== c.id && typed(c)) freeNote(c, ctx); return toast('你写的字没能自动复制，卡先不清。把字复制走，或者直接在这里交'); }
    if (pack() !== had) return toast('刚刚又有变化，再点一次「在对话里说」');
    if (S.note && left.some(x => x.id === S.note.id)) S.note = null;
  }
  const grp = chatGroup(c).filter(x => x.status === 'pending');
  if (!grp.length) return;
  const back = () => { grp.forEach(x => S.hide.delete(x.id)); setCards(); render(); };
  grp.forEach(x => { S.hide.add(x.id); S.multi.delete(x.id); });
  setCards(); render();
  try {
    const r = await api('/api/chat', { method: 'POST', body: { ids: grp.map(x => x.id), device: device(), can_open: canOpen(c) } });
    const seqs = r.seqs.map(pad);
    const span = seqs.length > 2 ? `${seqs[0]}–${seqs[seqs.length - 1]}` : seqs.join('、');
    // 卡片弹出后你已经在那个对话里发过消息：算说过了，不计时提醒
    const said = (r.said || []).length === r.seqs.length;
    const mins = Math.round((S.chatWait || 900) / 60);
    const jump = !appOf(c) ? '' : r.open || canOpen(c) ? `正在切到「${appName(c)}」`
      : `Mac 上的 Claude ${r.hearing ? '' : '一分钟左右'}会切到「${appName(c)}」`;
    const where = !c.session ? '已清掉' : said ? jump || '你已经在对话里说过，不再提醒'
      : (jump || (r.listening ? '已告诉 Claude，去对话里说吧' : 'Claude 下次查看时知道')) + `；${mins} 分钟没说会提醒`;
    S.last = null;
    toast([h('span', { class: 'n' }, span), ` 在对话里说 · ${mineText ? '你写的字已复制，过去粘贴就行；' : ''}${where}`], async () => {
      try { for (const id of r.ids) await api('/api/cards/' + id + '/reopen', { method: 'POST', body: {} }); toast('已撤回'); await loadState(); }
      catch (e) { toast('撤回失败：' + e.message); }
    });
    if (r.open) openApp(c);
  } catch (e) {
    back();
    toast('没清掉：' + e.message);
  }
  loadState().then(back);
}

let toastTimer = null;
function toast(content, onUndo, hint, ms, more) {
  const el = $('#toast'), b = $('#toast-b'), m = $('#toast-c');
  m.hidden = !more; m.textContent = more ? more[0] : ''; m.onclick = more ? () => { el.hidden = true; more[1](); } : null;
  $('#toast-t').replaceChildren(...[content].flat());
  b.hidden = !onUndo;
  b.onclick = onUndo ? () => { el.hidden = true; onUndo(); } : null;
  el.hidden = false;
  el.title = hint || '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms || (onUndo ? 10000 : 3500));
}

/* ---------- 四宫格 ---------- */
function renderGrid(main, slugs) {
  if (!slugs.length) {
    const ps = S.projects.filter(p => !p.archived).sort((a, b) => (queue(b.slug).length - queue(a.slug).length) || (b.last - a.last)).slice(0, 4);
    if (!ps.length) { main.replaceChildren(h('section', { class: 'focus' }, emptyEl(null))); return; }
    history.replaceState(null, '', '/grid?p=' + ps.map(p => p.slug).join(','));
    return render();
  }
  if (!main._q) {
    const cols = slugs.length === 1 ? 1 : slugs.length === 3 ? 3 : 2;
    const quads = h('div', { class: 'quads', style: '--cols:' + cols });
    main._q = slugs.map((slug, i) => {
      const sel = h('select', { 'aria-label': '换项目', onchange: e => { const s = [...slugs]; s[i] = e.target.value; go('/grid?p=' + s.join(',')); } });
      const count = h('span');
      const body = h('div', { class: 'qb' });
      body._ctx = { slug, key: 'g' + i + ':' + slug };
      const q = h('section', { class: 'q', onpointerdown: () => { S.activeQ = i; $$('.q').forEach((x, j) => x.classList.toggle('act', j === i)); } },
        h('div', { class: 'qh' }, sel, count, h('a', { href: '/p/' + slug, target: '_blank', rel: 'noopener', class: 'solo' }, '单独窗口')), body);
      quads.append(q);
      return { slug, sel, count, body };
    });
    main.append(quads);
  }
  main._q.forEach((x, i) => {
    const ps = S.projects.filter(p => !p.archived || p.slug === x.slug);
    x.sel.replaceChildren(...ps.map(p => h('option', { value: p.slug, selected: p.slug === x.slug }, p.name)));
    if (!proj(x.slug)) x.sel.append(h('option', { value: x.slug, selected: true }, x.slug));
    const n = queue(x.slug).length;
    x.count.textContent = n ? `还剩 ${n}` : '';
    renderFocus(x.body, x.body._ctx, { compact: true });
  });
  $$('.q').forEach((x, j) => x.classList.toggle('act', j === S.activeQ));
}

/* ---------- 已定 ---------- */
const doneList = () => S.cards.filter(c => c.status !== 'pending').sort((a, b) => b.updated - a.updated).slice(0, 200);
function doneRow(c, order, hits) {
  const a = c.answer || {};
  const m = (c.media || []).find(x => x.kind === 'img');
  const bad = a.redo || (c.options || []).some(x => (a.choice || []).includes(x.id) && x.style === 'bad');
  const verdict = c.status === 'cancelled' ? (isPerm(c) ? '别处答了' : '已撤销') : (a.labels || []).join('、');
  const deliver = c.status === 'cancelled' || isPerm(c) ? '' : c.acked ? '已交给 Claude' : c.session ? 'Claude 还没收到' : '';
  const meta = [pname(c.project), ago(c.updated), a.device, deliver].filter(Boolean).join(' · ');
  const mk = t => hits && hits.length ? markHits(t, hits) : hl(t);
  // 整行点开重看：只看不问意见，要返修在里面点
  const open = () => { S.rvOrder = order; go('/done/' + c.id); };
  return h('div', { class: 'row', role: 'link', tabindex: '0', title: '点开重看', onclick: open, onkeydown: e => { if (e.key === 'Enter' && e.target === e.currentTarget) { e.preventDefault(); open(); } } },
    h('span', { class: 'n s' }, pad(c.seq)),
    m ? h('img', { src: m.thumb || m.src, alt: '', loading: 'lazy' }) : h('span', { class: 'ph' }),
    h('div', null, h('div', { class: 't' }, mk(c.title)), h('div', { class: 'm' }, meta), a.note ? h('div', { class: 'm' }, (a.redo ? '返修：' : '备注：'), mk(a.note)) : null),
    h('span', { class: 'v' + (c.status === 'cancelled' ? ' cx' : bad ? ' no' : ''), title: verdict }, mk(verdict)),
    isPerm(c) ? h('span') : h('button', { class: 'x', type: 'button', onclick: e => { e.stopPropagation(); reopenCard(c); } }, '撤回重定'));
}
// 命中的词标黄
function markHits(t, hits) {
  t = String(t ?? '');
  const ws = [...new Set(hits.map(String).filter(w => w.trim()))].sort((a, b) => b.length - a.length).slice(0, 24);
  if (!ws.length || !t) return t;
  const re = new RegExp('(' + ws.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'ig');
  return t.split(re).filter(Boolean).map(p => ws.some(w => w.toLowerCase() === p.toLowerCase()) ? h('mark', null, p) : p);
}
/* 已定列表 + 搜索：边打边搜（编号、标题、选项、意见、备注，字面 + 模糊），回车交给配置的对话模型按意思找 */
function renderDone(main) {
  let ui = main._done;
  if (!ui) {
    const q = new URLSearchParams(location.search).get('q') || '';
    const inp = h('input', { class: 'sq', type: 'search', enterkeyhint: 'search', autocomplete: 'off', 'aria-label': '搜索已定的卡',
      placeholder: S.searchAI ? '搜编号、标题、意见…　回车按意思找' : '搜编号、标题、意见…' });
    inp.value = q;
    ui = main._done = { inp, info: h('div', { class: 'sinfo', 'aria-live': 'polite' }), list: h('div', { class: 'dlist' }), projs: h('div'), q: '', res: null, seq: 0, busy: '', err: '', timer: null };
    inp.addEventListener('input', () => { clearTimeout(ui.timer); ui.timer = setTimeout(() => doneSearch(ui, inp.value, false), 220); });
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); clearTimeout(ui.timer); doneSearch(ui, inp.value, S.searchAI); }
      else if (e.key === 'Escape' && inp.value) { e.preventDefault(); e.stopPropagation(); inp.value = ''; doneSearch(ui, '', false); }
    });
    main.replaceChildren(h('div', { class: 'page' },
      h('div', { class: 'dhead' }, h('h2', { class: 'h' }, '已定'),
        h('div', { class: 'sbox', role: 'search' }, inp, micBtn(t => { inp.value = t; doneSearch(ui, t, S.searchAI); }, '说要找哪张：按住说话，松开就搜'))),
      ui.info, ui.list, ui.projs));
    const last = S.doneLast;
    if (q && last && last.q === q) { ui.q = q; ui.res = last.res; }
    else if (q) doneSearch(ui, q, false);
  }
  paintDone(ui);
}
async function doneSearch(ui, q, ai) {
  q = q.trim();
  const my = ++ui.seq;
  const url = q ? '/done?q=' + encodeURIComponent(q) : '/done';
  if (location.pathname + location.search !== url) history.replaceState(null, '', url);
  S.doneHref = url;
  ui.err = '';
  if (!q) { ui.q = ''; ui.res = null; ui.busy = ''; S.doneLast = null; return paintDone(ui); }
  ui.busy = ai ? 'ai' : 'lex'; paintInfo(ui);
  let res = null;
  try { res = await api('/api/search?q=' + encodeURIComponent(q) + (ai ? '&ai=1' : ''), { timeout: ai ? 60000 : 20000 }); }
  catch (e) {
    if (my !== ui.seq) return;
    ui.err = e.message;
    if (ai) { try { res = await api('/api/search?q=' + encodeURIComponent(q)); } catch {} }
  }
  if (my !== ui.seq) return;
  ui.busy = '';
  if (res) { ui.q = q; ui.res = res; S.doneLast = { q, res }; }
  paintDone(ui);
}
function paintInfo(ui) {
  const n = ui.q && ui.res ? ui.res.cards.length : 0;
  const bits = ui.busy === 'ai' ? [h('span', { class: 'busy' }, '正在按意思找…')]
    : ui.busy ? [h('span', { class: 'busy' }, '搜索中…')]
    : !ui.q ? ['点一行重看；要改在里面点「返修」', S.searchAI ? '搜索框里回车：按意思找' : null]
    : ui.res.ai ? [`按意思找到 ${n} 张`, h('button', { class: 'tx', type: 'button', onclick: () => doneSearch(ui, ui.inp.value, false) }, '看字面匹配')]
    : [`找到 ${ui.res.total ?? n} 张${(ui.res.total ?? n) > n ? `，先列 ${n} 张` : ''}`, S.searchAI ? '回车按意思再找' : null];
  ui.info.replaceChildren(...kids(bits, ui.err ? h('span', { class: 'err' }, ui.err) : null));
}
function paintDone(ui) {
  paintInfo(ui);
  const q = ui.q && ui.res ? ui.q : '';
  if (q) for (const x of ui.res.cards) if (!S.byId.has(x.id)) (S.rvExtra ||= new Map()).set(x.id, x);
  const cards = q ? ui.res.cards.map(x => S.byId.has(x.id) ? Object.assign({}, S.byId.get(x.id), { hits: x.hits }) : x) : [...doneList(), ...(ui.older || []).filter(c => !S.byId.has(c.id))];
  const order = cards.map(c => c.id);
  const rows = [];
  let day = '', n = 0;
  for (const c of cards) {
    const d = q ? '' : dayName(c.updated);
    if (d !== day) { day = d; rows.push(h('h3', { class: 'dday' }, d)); }
    rows.push(doneRow(c, order, c.hits)); n++;
  }
  ui.list.replaceChildren(...(n ? rows : [h('p', { class: 'empty-s' }, q ? (ui.res.ai ? '按意思也没找到。换个说法试试' : S.searchAI ? '没找到。按回车按意思找' : '没找到，换个说法试试') : '还没有定过的卡片。')]),
    ...(q || ui.end || !n ? [] : [h('button', { class: 'dmore', type: 'button', onclick: () => doneMore(ui) }, '再往前 100 张')]));
  if (q) return ui.projs.replaceChildren();
  const take = (n, j) => { if (n === ui.askN) { ui.all = j.projects; paintDone(ui); } };  // 只认最后问的那次，先问后到的不盖掉
  if (!ui.all) { ui.all = S.projects; const n = ui.askN = 1; api('/api/projects').then(j => take(n, j)).catch(() => {}); }
  const flip = async p => {  // 连着点几个：各交各的，最后一个回来时再问一遍准的
    const n = ++ui.askN; ui.fly = (ui.fly || 0) + 1;
    try { take(n, await api('/api/projects', { method: 'POST', body: { slug: p.slug, archived: !p.archived } })); } catch (e) { toast(e.message); }
    if (!--ui.fly) { const k = ++ui.askN; api('/api/projects').then(j => take(k, j)).catch(() => {}); }
  };
  const prow = p => h('div', { class: 'prow' + (p.archived ? ' arch' : '') }, h('span', null, p.name), h('span', { class: 'm' }, `待定 ${queue(p.slug).length} · 已定 ${p.answered} · ${ago(p.last)}`),
    h('button', { class: 'x', type: 'button', onclick: () => flip(p) }, p.archived ? '恢复' : '归档'));
  const on = ui.all.filter(p => !p.archived), off = ui.all.filter(p => p.archived);
  const open = $('details[open]', ui.projs);
  ui.projs.replaceChildren(h('div', { class: 'projs' }, h('h3', null, `项目 ${on.length}`), h('p', { class: 'dv-p' }, '30 天没动静的自动归档，来了新卡自动恢复。'), on.map(prow),
    off.length ? h('details', { open: Boolean(open) }, h('summary', null, `已归档 ${off.length} 个`), off.map(prow)) : null,
    h('p', { class: 'dv-p' }, h('a', { href: '/devices', 'data-nav': true, class: 'dv-a' }, '登录过的设备 →'))));
}
async function reopenCard(c) {
  try { await api('/api/cards/' + c.id + '/reopen', { method: 'POST', body: {} }); S.cur['f:' + c.project] = c.id; go('/p/' + c.project); }
  catch (e) { toast(e.message); }
}

/* ---------- 已定重看：点开只看，不问意见；点「返修」才出意见框，提交后交回推卡的会话 ---------- */
/* 当时选的是哪几项；返修过的卡标「原来选的」 */
function mineOf(c) {
  const a = c.status === 'pending' ? null : c.answer;
  if (!a) return { ids: new Set(), tag: '' };
  return a.redo ? { ids: new Set((a.prev && a.prev.choice) || []), tag: '原来选的' } : { ids: new Set(a.choice || []), tag: '你选的' };
}
const rvOrder = () => { const ids = doneList().map(c => c.id); return S.rvOrder && S.rvOrder.some(id => S.byId.has(id)) ? S.rvOrder.filter(id => S.byId.has(id)) : ids; };
function rvCard(id) { return S.byId.get(id) || (S.rvExtra && S.rvExtra.get(id)); }
function renderReview(main, id) {
  const c = rvCard(id);
  if (!c) {
    // 太早的卡不在 /api/state 里（只给最近 400 张）：单独拉一次
    if (!main._ui) {
      main._ui = { root: h('section', { class: 'focus review' }, h('div', { class: 'empty' }, h('p', null, '载入中…'))), id: null };
      main.append(main._ui.root);
      api('/api/cards/' + id).then(x => { (S.rvExtra ||= new Map()).set(x.id, x); main._ui = null; main.replaceChildren(); render(); })
        .catch(() => main._ui.root.replaceChildren(h('div', { class: 'empty' }, h('h2', null, '找不到这张卡'), h('p', null, h('a', { href: '/done', 'data-nav': true }, '← 回已定列表')))));
    }
    return;
  }
  if (c.status === 'pending') { S.cur['f:' + c.project] = c.id; history.replaceState(null, '', '/p/' + c.project); return render(); }
  let ui = main._ui;
  if (!ui || ui.id === null) { main.replaceChildren(); ui = main._ui = { root: h('section', { class: 'focus review' }), id: undefined, rev: null }; main.append(ui.root); }
  // 交没交给 Claude 不改 rev：ack 变了也要重画，不然一直显示「Claude 还没收到」
  if (ui.id === c.id && ui.rev === c.rev && ui.ack === c.acked) return;
  const ctx = main._ctx = { key: 'r:' + c.id, review: true, id: c.id };
  ui.root.classList.toggle('textq', tileMode(c));
  ui.root.classList.toggle('sheet', !tileMode(c));
  ui.root.replaceChildren(...kids(rvNav(c), stageEl(c, ctx, {}), infoEl(c, ctx, { review: true }), factsEl(c, { compact: true })));
  ui.id = c.id; ui.rev = c.rev; ui.ack = c.acked;
  watchSheet(ui.root);
  if (tileMode(c) && figIdx(c).length) guardFigs(main, ctx, {}, c);
}
function rvNav(c) {
  const ids = rvOrder(), i = ids.indexOf(c.id), n = ids.length;
  return h('nav', { class: 'rvnav', 'aria-label': '翻看已定' },
    h('a', { class: 'back', href: S.doneHref || '/done', 'data-nav': true }, '← 已定列表'),
    h('button', { class: 'tx', type: 'button', disabled: i <= 0, onclick: () => rvStep(-1) }, '‹ 上一张'),
    h('span', { class: 'pos' }, i >= 0 ? `${i + 1} / ${n}` : ''),
    h('button', { class: 'tx', type: 'button', disabled: i < 0 || i >= n - 1, onclick: () => rvStep(1) }, '下一张 ›'),
    hover ? h('span', { class: 'keys' }, isPerm(c) ? '← → 翻看　Esc 回列表' : '← → 翻看　R 返修　Esc 回列表') : null);
}
/* 当时怎么定的：选了什么、写的意见、在哪台设备、几时、交没交给 Claude */
function rvAnsEl(c) {
  const a = c.answer || {};
  const when = [a.device, ago(a.at || c.updated)].filter(Boolean).join(' · ');
  const deliver = c.status === 'cancelled' || isPerm(c) ? '' : c.acked ? '已交给 Claude' : c.session ? 'Claude 还没收到' : '没绑会话';
  const opts = c.options || [], mine = mineOf(c);
  // 大图 + 底部按钮的卡：选项在重看时不画按钮，在这里排一行，当时选的那项标黑
  const chips = !tileMode(c) && !opts.some(x => x.media != null) && opts.length
    ? h('div', { class: 'rv-opts' }, opts.map(x => h('span', { class: 'rv-opt' + (mine.ids.has(x.id) ? ' on' : '') + (x.style === 'bad' ? ' no' : '') }, hl(x.label)))) : null;
  let head;
  if (c.status === 'cancelled') head = [h('b', null, isPerm(c) ? '别处答了' : '已撤销'), '这张没有定，是 Claude 撤掉或你选了在对话里说'];
  else if (a.redo) head = [h('b', { class: 'no' }, '你点了返修'), (a.prev && (a.prev.labels || []).length) ? `原来选的：${a.prev.labels.join('、')}` : ''];
  else head = [h('b', null, '你定的：' + (a.labels || []).join('、'))];
  return h('div', { class: 'rv-ans' },
    h('div', { class: 'rv-h' }, head),
    a.note ? h('div', { class: 'rv-note' }, (a.redo ? '返修意见：' : '当时写的：') + a.note) : null,
    a.redo && a.prev && a.prev.note ? h('div', { class: 'rv-note old' }, '原来写的：' + a.prev.note) : null,
    chips,
    h('div', { class: 'rv-m' }, [when, deliver].filter(Boolean).join(' · ')));
}
function rvActs(c, ctx) {
  if (isPerm(c)) return null;  // 授权卡答完 Claude 就继续了：只看
  if (S.note && S.note.id === c.id && S.note.oid === '__redo') return redoNoteEl(c, ctx);
  return h('div', { class: 'acts rv-acts' },
    h('span', { class: 'chats' }, h('button', { class: 'chat', type: 'button', title: '把这张放回待定队列，重新选一次', onclick: () => reopenCard(c) }, h('i', { class: 'ci ci-undo' }), '撤回重定')),
    micBtn(voNote(c, '__redo', cur => redoOpen(cur, ctx)), '说返修意见：按住说话，松开变成文字', 'big'),
    h('button', { class: 'b no', type: 'button', title: '写哪里要改，交回推这张卡的 Claude 会话（按 R）', onclick: () => redoOpen(c, ctx) }, '返修'));
}
function rvRefreshActs(c, ctx) {
  const root = $('#main .focus.review'), a = root && $('.info > .acts', root);
  if (a) a.replaceWith(rvActs(c, ctx) || '');
}
function redoOpen(c, ctx) {
  if (isPerm(c) || c.status === 'pending') return;
  S.note = { id: c.id, oid: '__redo', text: S.note && S.note.id === c.id ? S.note.text : ND.get(c.id) };
  rvRefreshActs(c, ctx);
}
function redoNoteEl(c, ctx) {
  const ta = h('textarea', { class: 'note', rows: 2, placeholder: '哪里要改？写清楚改哪、改成什么样', 'aria-label': '返修意见' });
  ta._cid = c.id;
  ta.value = S.note.text || '';
  ta.addEventListener('input', () => { if (S.note && S.note.id === c.id) S.note.text = ta.value; ND.set(c.id, ta.value); });
  const btn = h('button', { class: 'b no', type: 'button' }, '提交返修');
  const send = async () => {
    const note = ta.value.trim();
    if (!note) { ta.focus(); return; }
    if (btn.disabled) return;
    btn.disabled = true; btn.textContent = '提交中…'; ND.set(c.id, ta.value);
    try {
      const r = await api('/api/cards/' + c.id + '/redo', { method: 'POST', body: { note, device: device() } });
      if (ND.get(c.id).trim() === note || !ND.get(c.id).trim()) { ND.set(c.id, ''); if (S.note && S.note.id === c.id) S.note = null; }   // 等回执时又写的字、别的卡的框，都不动
      const where = !c.session ? '已记下（这张没绑会话，Claude 不会自动收到）' : r.listening ? '已传给 Claude' : 'Claude 下次查看时收到';
      toast([h('span', { class: 'n' }, pad(c.seq)), ` 返修 · ${where}`]);
      await loadState();
    } catch (e) { btn.disabled = false; btn.textContent = '提交返修'; toast('没提交上：' + e.message); }
  };
  const cancel = () => { S.note = null; rvRefreshActs(c, ctx); };
  btn.addEventListener('click', send);
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
  });
  noteFocus(ta);
  return h('div', { class: 'acts noting' }, h('div', { class: 'nfor' }, h('b', null, '返修'), c.session ? ' · 交回推这张卡的 Claude 会话' : ' · 这张没绑会话，只记在板上'), ta,
    h('div', { class: 'nbtns' },
      h('span', { class: 'nh' }, '回车提交 · Shift + 回车换行 · Esc 取消'),
      micBtn(voNote(c, '__redo', () => {}), '接着说：按住说话，松开把字接在后面'),
      h('button', { class: 'tx', type: 'button', onclick: cancel }, '取消'), btn));
}
function rvStep(d) {
  const ids = rvOrder(), i = ids.indexOf(S.route.id), j = i + d;
  if (i < 0 || j < 0 || j >= ids.length) return;
  if (S.note && S.note.oid === '__redo') S.note = null;
  history.replaceState(null, '', '/done/' + ids[j]); render(); window.scrollTo(0, 0);
}
function rvKey(e) {
  const c = rvCard(S.route.id);
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); rvStep(e.key === 'ArrowRight' ? 1 : -1); }
  else if (e.key === 'Escape') { e.preventDefault(); go(S.doneHref || '/done'); }
  else if ((e.key === 'r' || e.key === 'R') && c) { e.preventDefault(); redoOpen(c, $('#main')._ctx); }
  else if ((e.key === 'o' || e.key === ' ') && c && (c.media || []).length) { e.preventDefault(); openLb(c, 0, $('#main')._ctx); }
}

/* ---------- 派活：文字 + 附件交给分拣台 ---------- */
const PH = { key: '', text: '', chat: '', note: '', files: [], recent: [], info: null, busy: false, active: 0, seq: 0 };
const PH_LABEL = { sending: '交件中…', submitted: '网关已收，排队中', queued: '已交分拣台', failed: '没交出去' };
function phKey() { const a = new Uint8Array(8); crypto.getRandomValues(a); return [...a].map(x => x.toString(16).padStart(2, '0')).join(''); }
function phDirty() { return !!(PH.text.trim() || PH.chat.trim() || PH.note.trim() || PH.files.length || PH.busy); }
function fmtSize(n) { return n < 1 << 20 ? Math.max(1, Math.round(n / 1024)) + ' KB' : (n / (1 << 20)).toFixed(n < 10 << 20 ? 1 : 0) + ' MB'; }
async function phLoad() {
  try { const j = await api('/api/intake'); PH.info = j; PH.recent = j.recent || []; } catch (e) { PH.loadErr = e.message; }
  phPaint();
}
function phAdd(list) {
  const max = PH.info?.max_bytes || 95 << 20, cap = PH.info?.max_files || 30;
  for (const f of list) {
    if (PH.files.length >= cap) { toast(`一次最多 ${cap} 个附件`); break; }
    const it = { lid: ++PH.seq, file: f, name: f.name || ('粘贴的图片-' + PH.seq + '.png'), size: f.size, pct: 0, fid: '', err: '' };
    if (f.size > max) it.err = `超过 ${fmtSize(max)}`;
    if (/^image\//.test(f.type)) it.thumb = URL.createObjectURL(f);
    PH.files.push(it);
  }
  phPump(); phPaint();
}
function phPump() {
  for (const it of PH.files) {
    if (PH.active >= 3) break;
    if (it.fid || it.err || it.xhr) continue;
    PH.active++;
    const x = it.xhr = new XMLHttpRequest();
    x.open('POST', '/api/intake/file');
    x.setRequestHeader('X-Filename', encodeURIComponent(it.name));
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.upload.onprogress = e => { if (e.lengthComputable) { it.pct = e.loaded / e.total; phChip(it); } };
    x.onloadend = () => {
      PH.active--; it.xhr = null;
      if (!PH.files.includes(it)) return phPump();
      if (x.status === 401) return signedOut();
      let j = {}; try { j = JSON.parse(x.responseText || '{}'); } catch {}
      if (x.status === 201 && j.id) { it.fid = j.id; it.pct = 1; }
      else it.err = j.error || (x.status ? '上传失败（' + x.status + '）' : '网络断了');
      phPump(); phPaint();
    };
    x.send(it.file);
  }
}
function phRemove(it) {
  if (it.xhr) it.xhr.abort();
  if (it.thumb) URL.revokeObjectURL(it.thumb);
  PH.files = PH.files.filter(x => x !== it); phPaint();
}
function phChip(it) {
  const el = PH.el && PH.el.querySelector(`[data-lid="${it.lid}"]`);
  if (!el) return;
  const st = it.err ? it.err : it.fid ? fmtSize(it.size) : Math.round(it.pct * 100) + '%';
  el.className = 'ph-chip' + (it.err ? ' bad' : it.fid ? ' ok' : ' up');
  el.querySelector('.st').textContent = st;
  el.querySelector('.bar i').style.width = (it.fid ? 100 : Math.round(it.pct * 100)) + '%';
}
async function phSubmit() {
  if (PH.busy) return;
  if (PH.files.some(x => !x.fid && !x.err)) return toast('附件还在上传，传完再交');
  if (PH.files.some(x => x.err)) return toast('有附件没传上去，先删掉或重试');
  if (!PH.text.trim() && !PH.files.length) return toast('写几句话或加个附件');
  PH.busy = true; phPaint();
  try {
    const row = await api('/api/intake', { method: 'POST', body: { key: PH.key, text: PH.text, chat: PH.chat, note: PH.note, files: PH.files.map(x => x.fid) } });
    PH.files.forEach(x => x.thumb && URL.revokeObjectURL(x.thumb));
    Object.assign(PH, { key: phKey(), text: '', chat: '', note: '', files: [] });
    PH.recent = [row, ...PH.recent.filter(r => r.id !== row.id)];
    PH.el = null;  // 重画编辑区，清掉输入框
    toast('交出去了，分拣台判断好会在这块板上请你确认');
  } catch (e) { toast(e.message); }
  PH.busy = false; phPaint();
}
async function phRetry(id) {
  try { const row = await api('/api/intake/' + id + '/retry', { method: 'POST', body: {} }); PH.recent = PH.recent.map(r => r.id === id ? row : r); phPaint(); }
  catch (e) { toast(e.message); }
}
setInterval(() => { if (S.route?.type === 'paihuo' && !document.hidden && PH.recent.some(r => r.status === 'sending' || r.status === 'submitted')) phLoad(); }, 4000);
document.addEventListener('paste', e => {
  if (S.route?.type !== 'paihuo') return;
  const fs = [...(e.clipboardData?.files || [])];
  if (!fs.length) return;
  e.preventDefault(); phAdd(fs);
});
function renderPaihuo(main) {
  document.title = baseTitle = '派活 · decide';
  if (!PH.key) PH.key = phKey();
  if (!PH.info && !PH.loading) { PH.loading = true; phLoad(); }
  if (main._ph && PH.el && main.contains(PH.el)) return phPaint();
  main._ph = true; PH.el = null; phPaint();
}
function phPaint() {
  const main = $('#main');
  if (S.route?.type !== 'paihuo' || !main._ph) return;
  if (!PH.el || !main.contains(PH.el)) {
    const pick = h('input', { type: 'file', multiple: true, class: 'ph-file', onchange: e => { phAdd([...e.target.files]); e.target.value = ''; } });
    const field = (k, tag, attrs) => h(tag, { ...attrs, oninput: e => { PH[k] = e.target.value; phState(); } });
    const ta = field('text', 'textarea', { class: 'ph-ta', rows: 7, placeholder: '对方原话 / 要做的事。聊天里复制过来原样粘贴就行，不用整理。', 'aria-label': '对方原话或要做的事' });
    const chat = field('chat', 'input', { class: 'ph-in', maxlength: 120, placeholder: '哪个群 / 哪个人（可不填）', 'aria-label': '来自哪个群或哪个人' });
    const note = field('note', 'input', { class: 'ph-in', maxlength: 2000, placeholder: '给分拣台的提示，如「片三的」（可不填）', 'aria-label': '给分拣台的提示' });
    ta.value = PH.text; chat.value = PH.chat; note.value = PH.note;
    const box = h('section', { class: 'ph-box' },
      ta,
      h('div', { class: 'ph-chips', id: 'ph-chips' }),
      h('div', { class: 'ph-row' },
        h('label', { class: 'ph-add' }, pick, h('span', null, '＋ 附件'), h('small', null, hover ? '拖进来、粘贴截图也行' : '拍照 / 相册 / 文件')),
        h('span', { class: 'ph-lim', id: 'ph-lim' })),
      h('div', { class: 'ph-meta' }, chat, note),
      h('button', { class: 'ph-go', id: 'ph-go', type: 'button', onclick: phSubmit }, '交给分拣台'));
    let depth = 0;
    box.addEventListener('dragenter', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); depth++; box.classList.add('drop'); } });
    box.addEventListener('dragover', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
    box.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; box.classList.remove('drop'); } });
    box.addEventListener('drop', e => { e.preventDefault(); depth = 0; box.classList.remove('drop'); phAdd([...(e.dataTransfer?.files || [])]); });
    PH.el = h('div', { class: 'page ph' },
      h('h2', { class: 'h' }, '派活'),
      h('p', { class: 'ph-sub' }, '交给分拣台：它判断这件事该给哪个 Claude 会话，再到这块板上请你确认。'),
      box,
      h('div', { class: 'ph-recent', id: 'ph-recent' }));
    main.replaceChildren(PH.el);
  }
  $('#ph-chips').replaceChildren(...PH.files.map(it => {
    const ext = (it.name.match(/\.([a-z0-9]{1,5})$/i) || [])[1] || '文件';
    const el = h('div', { class: 'ph-chip', 'data-lid': it.lid, title: it.name },
      it.thumb ? h('img', { src: it.thumb, alt: '' }) : h('span', { class: 'ext' }, ext.toUpperCase()),
      h('span', { class: 'nm' }, it.name),
      h('span', { class: 'st' }),
      h('span', { class: 'bar' }, h('i')),
      it.err && it.file.size <= (PH.info?.max_bytes || 95 << 20) ? h('button', { class: 'rt', type: 'button', onclick: () => { it.err = ''; it.pct = 0; phPump(); phPaint(); } }, '重试') : null,
      h('button', { class: 'rm', type: 'button', 'aria-label': '删掉这个附件', onclick: () => phRemove(it) }, '×'));
    return el;
  }));
  PH.files.forEach(phChip);
  phState();
  const rows = PH.recent.map(r => {
    const st = PH_LABEL[r.status] || r.status;
    const meta = [ago(r.created), r.chat, r.files.length ? r.files.length + ' 个附件' : ''].filter(Boolean).join(' · ');
    return h('div', { class: 'ph-item ' + r.status },
      h('span', { class: 'ph-st' }, st),
      h('div', null,
        h('div', { class: 't' }, r.text || (r.files.map(f => f.name).join('、')) || '（空）'),
        h('div', { class: 'm' }, meta),
        r.error ? h('div', { class: 'm err' }, r.error) : null),
      r.status === 'failed' ? h('button', { class: 'x', type: 'button', onclick: () => phRetry(r.id) }, '重试') : h('span'));
  });
  $('#ph-recent').replaceChildren(...kids(
    PH.loadErr ? h('p', { class: 'm err' }, '载入失败：' + PH.loadErr) : null,
    rows.length ? [h('h3', null, '最近交的'), rows] : null));
}

function phState() {
  const go = $('#ph-go'); if (!go) return;
  const off = PH.info && !PH.info.enabled;
  const up = PH.files.filter(x => !x.fid && !x.err).length;
  $('#ph-lim').textContent = PH.files.length ? `${PH.files.length} 个附件` + (up ? `，${up} 个在传` : '') : `单个不超过 ${fmtSize(PH.info?.max_bytes || 95 << 20)}`;
  go.disabled = off || PH.busy || !!up || PH.files.some(x => x.err) || (!PH.text.trim() && !PH.files.length);
  go.textContent = off ? '派活入口没开' : PH.busy ? '正在交…' : up ? '附件上传中…' : '交给分拣台';
}

/* ---------- 键盘 ---------- */
function activeCtx() {
  if (S.route?.type === 'grid') { const q = $$('.q .qb')[S.activeQ]; return q && q._ctx; }
  if (S.route?.type === 'focus') return $('#main')._ctx;
  return null;
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && ZOOM.img && !e.target.matches('input, textarea, select')) { e.preventDefault(); zoomReset(ZOOM.img); return; }
  if ($('#lb').open) return lbKey(e);
  if (e.target.matches('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '?') { location.href = '/help'; return; }
  if (S.route?.type === 'review') return rvKey(e);
  if (S.route?.type === 'batch') return baKey(e);
  if (S.route?.type === 'done' && e.key === '/') { const i = $('#main .sq'); if (i) { e.preventDefault(); i.focus(); } return; }
  const ctx = activeCtx(); if (!ctx) return;
  const c = curCard(ctx).c;
  const dg = (e.code || '').match(/^(?:Digit|Numpad)([0-9])$/);
  if (dg && c) {
    const x = (c.options || [])[(+dg[1] || 10) - 1];  // 0 是第十项
    if (x && e.shiftKey) { if (canRevise(c, x)) { e.preventDefault(); revise(c, x.id, ctx); } }
    else if (x) { e.preventDefault(); if (x.doc && docOpts(c).length) S.docCur.set(c.id, x.id); choose(c, x.id, ctx); }
  } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && c && docOpts(c).length > 1) {
    e.preventDefault(); docGo(c, ctx, e.key === 'ArrowRight' ? 1 : -1);
  } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault(); step(ctx, e.key === 'ArrowRight' ? 1 : -1);
  } else if ((e.key === 'c' || e.key === 'C') && c && !isPerm(c)) {
    e.preventDefault(); toChat(c, ctx);
  } else if ((e.key === 'b' || e.key === 'B') && c && batchable(c)) {
    e.preventDefault(); go('/batch/' + c.id);
  } else if ((e.key === 'w' || e.key === 'W') && c && !isPerm(c)) {
    e.preventDefault(); freeNote(c, ctx);
  } else if ((e.key === 'z' || e.key === 'Z') && S.last) {
    e.preventDefault(); const [id, key] = S.last; S.last = null; $('#toast').hidden = true; undo(id, ctx, { key });
  } else if (e.key === 'Enter' && c && c.multi) {
    const sel = S.multi.get(c.id); if (sel && sel.size) { e.preventDefault(); submit(c, [...sel], ctx); }
  } else if ((e.key === 'o' || e.key === ' ') && c && (c.media || []).length) {
    e.preventDefault(); openLb(c, 0, ctx);
  }
});

/* ---------- 放大镜（电脑：鼠标移到图上看细节，滚轮调倍数） ---------- */
const fine = matchMedia('(hover: hover) and (pointer: fine)').matches;
const LOUPE = { el: null, img: null, z: 3 };
function loupeEl() {
  if (!LOUPE.el) LOUPE.el = h('div', { class: 'loupe', 'aria-hidden': 'true' }, h('span', { class: 'z n' }));
  // 大图层开着时它在顶层（top layer），圈要挂进去才不会被盖住
  const host = $('#lb').open ? $('#lb') : document.body;
  if (LOUPE.el.parentNode !== host) host.append(LOUPE.el);
  return LOUPE.el;
}
function hideLoupe() { if (LOUPE.el) LOUPE.el.classList.remove('on'); LOUPE.img = null; }
function attachLoupe(img, m) {
  if (!fine || !m || m.kind === 'video') return;
  const hi = m.orig || m.src;
  img.classList.add('lp');
  img.addEventListener('pointerenter', e => {
    LOUPE.img = img;
    const el = loupeEl();
    el.style.backgroundImage = `url("${img.currentSrc || img.src}")`;
    if (hi !== (img.currentSrc || img.src)) {
      const pre = new Image(); pre.src = hi;
      pre.decode().then(() => { if (LOUPE.img === img) el.style.backgroundImage = `url("${hi}")`; }).catch(() => {});
    }
    moveLoupe(e, img);
  });
  img.addEventListener('pointerleave', () => { if (LOUPE.img === img) hideLoupe(); });
  img.addEventListener('pointermove', e => { if (LOUPE.img === img) moveLoupe(e, img); });
}
function moveLoupe(e, img) {
  if (img._z && img._z.z > 1) { loupeEl().classList.remove('on'); return; }  // 原地放大着就不出圈
  const el = loupeEl(), r = img.getBoundingClientRect();
  const nw = img.naturalWidth || r.width, nh = img.naturalHeight || r.height, k = Math.min(r.width / nw, r.height / nh);
  const dw = nw * k, dh = nh * k, ox = r.left + (r.width - dw) / 2, oy = r.top + (r.height - dh) / 2;
  const x = e.clientX - ox, y = e.clientY - oy;
  if (x < 0 || y < 0 || x > dw || y > dh) { el.classList.remove('on'); return; }
  const L = el.offsetWidth || 260, Z = LOUPE.z;
  el.style.transform = `translate(${e.clientX - L / 2}px, ${e.clientY - L / 2}px)`;
  el.style.backgroundSize = `${dw * Z}px ${dh * Z}px`;
  el.style.backgroundPosition = `${L / 2 - x * Z}px ${L / 2 - y * Z}px`;
  el.firstChild.textContent = '×' + (Math.round(Z * 10) / 10);
  el.classList.add('on');
}
addEventListener('scroll', hideLoupe, { passive: true });

/* ---------- 原地放大（电脑：点图 2.5 倍、滚轮 1–8 倍，图在原来的框里变大、跟着鼠标看；再点 / Esc / 缩回 1 倍还原）
   说明图退回整张贴图时字太小，放大镜圈里看一小块不够：要整张在原地放大 ---------- */
const ZOOM = { img: null, hover: false, pending: false };
function zoomTo(img, z, cx, cy) {
  const s = img._z, box = img._zbox;
  z = Math.min(8, z);
  if (z <= 1.02) return zoomReset(img);
  if (ZOOM.img && ZOOM.img !== img) zoomReset(ZOOM.img);
  if (img._hi && !s.hi) {  // 头一回放大换原图（卡片上多半是缩略图）
    s.hi = true;
    const pre = new Image(); pre.src = img._hi;
    pre.decode().then(() => { if (img.isConnected && !img.src.endsWith(img._hi)) img.src = img._hi; }).catch(() => {});
  }
  const r = img.getBoundingClientRect(), b = box.getBoundingClientRect();
  const w = img.offsetWidth, hh = img.offsetHeight, lx = r.left - s.tx, ly = r.top - s.ty;
  // 放大后没框大：绕原中心放大、不出框；比框大：鼠标在框里的比例 = 看到图上的比例，移到框边正好看到图边
  const at = (c, b0, bw, l0, n) => {
    const zn = n * z;
    return zn <= bw ? Math.min(b0 + bw - zn, Math.max(b0, l0 + n / 2 - zn / 2)) : b0 - (zn - bw) * Math.min(1, Math.max(0, (c - b0) / bw));
  };
  s.z = z; s.tx = at(cx, b.left, b.width, lx, w) - lx; s.ty = at(cy, b.top, b.height, ly, hh) - ly;
  img.style.transform = `translate(${s.tx}px, ${s.ty}px) scale(${z})`;
  img.classList.add('zin'); box.classList.add('zin');
  ZOOM.img = img; ZOOM.hover = true; hideLoupe();
}
function zoomReset(img) {
  if (!img || !img._z) return;
  Object.assign(img._z, { z: 1, tx: 0, ty: 0 });
  img.style.transform = ''; img.classList.remove('zin'); img._zbox.classList.remove('zin');
  if (ZOOM.img !== img) return;
  ZOOM.img = null;
  if (ZOOM.pending) { ZOOM.pending = false; render(); }
}
// 放大着、鼠标还在图上时板上来了新卡：先不重画（一重画放大就没了），鼠标移开或还原再画
const zoomHold = () => !!(ZOOM.img && ZOOM.img.isConnected && ZOOM.hover);
function attachZoom(img, box, hi, { click = true } = {}) {
  if (!fine) return;
  img._zbox = box; img._hi = hi && hi !== img.getAttribute('src') ? hi : null; img._z = { z: 1, tx: 0, ty: 0 };
  if (click) img.addEventListener('click', e => { e.stopPropagation(); img._z.z > 1 ? zoomReset(img) : zoomTo(img, 2.5, e.clientX, e.clientY); });
  img.addEventListener('wheel', e => {
    const z = img._z.z;
    if (z <= 1 && e.deltaY > 0) return;  // 没放大时往下滚照常翻页
    e.preventDefault();
    const d = e.deltaY * (e.deltaMode === 1 ? 33 : 1);
    zoomTo(img, z * Math.exp(-d * (e.ctrlKey ? 0.01 : 0.0025)), e.clientX, e.clientY);
  }, { passive: false });
  img.addEventListener('pointermove', e => { if (img._z.z > 1) zoomTo(img, img._z.z, e.clientX, e.clientY); });
  img.addEventListener('pointerleave', () => {
    if (ZOOM.img !== img) return;
    ZOOM.hover = false;
    if (ZOOM.pending) { ZOOM.pending = false; render(); }
  });
}
// 卡片上的图点一下是原地放大，要开图层点右上角「大图」（在选项按钮里不能套 button）
const bigBtn = (open, inBtn) => h(inBtn ? 'span' : 'button', { class: 'zbig', type: inBtn ? null : 'button', role: inBtn ? 'button' : null, title: '打开大图层',
  onclick: e => { e.stopPropagation(); open(); } }, '大图');

/* ---------- 图层看大图（× / 点空白 / Esc / 安卓返回手势 关） ----------
   原生 <dialog> + showModal()（modern-web-guidance: dialog、animate-to-from-top-layer）：
   浏览器负责背后页面变惰性、焦点关在层里、关掉后焦点回到点开它的地方、Esc 与返回手势；不再手写这些。 */
const LB = { c: null, i: 0, cmp: false, ctx: null, grid: false };
function openLb(c, i, ctx) {
  hideLoupe(); zoomReset(ZOOM.img);
  Object.assign(LB, { c, i, cmp: false, ctx: ctx || activeCtx(), grid: (c.media || []).length >= 3 });
  const lb = $('#lb');
  lb.removeAttribute('data-closing');
  if (!lb.open) lb.showModal();
  drawLb();
}
// 退场动画：Chrome 能直接对 display / overlay 做过渡；Safari、Firefox 不行，先挂 data-closing 播完淡出再 close()
let canDisplayTransition;
function topLayerExitNative() {
  if (canDisplayTransition === undefined) {
    canDisplayTransition = false;
    if (window.CSS?.supports?.('overlay', 'auto') && CSS.supports('transition-behavior', 'allow-discrete')) {
      const probe = document.createElement('div');
      probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
      document.body.append(probe);
      getComputedStyle(probe).display;
      probe.style.display = 'none';
      canDisplayTransition = getComputedStyle(probe).display === 'block';
      probe.remove();
    }
  }
  return canDisplayTransition;
}
async function closeLb() {
  const lb = $('#lb'); if (!lb.open || lb.hasAttribute('data-closing')) return;
  hideLoupe(); zoomReset(ZOOM.img);
  if (!topLayerExitNative()) {
    lb.setAttribute('data-closing', '');
    const anims = lb.getAnimations();
    if (anims.length) await Promise.race([Promise.allSettled(anims.map(a => a.finished)), new Promise(r => setTimeout(r, 400))]);
    if (!lb.hasAttribute('data-closing')) return;  // 淡出途中又被打开了
    lb.removeAttribute('data-closing');
  }
  lb.close();
}
function lbActs(c, opt) {
  if (c.status !== 'pending' || c.multi) return [];
  const go = x => () => { closeLb(); choose(c, x.id, LB.ctx); };
  if (LB.grid) return (c.options || []).map(x => h('button', { class: 'b' + (x.media != null && x.label.length <= 2 ? ' lt' : '') + (x.style === 'good' ? ' go' : x.style === 'bad' ? ' no' : ''), type: 'button', onclick: go(x) }, x.label));
  if (opt) return [h('button', { class: 'b go', type: 'button', onclick: go(opt) }, '选 ' + opt.label),
    canRevise(c, opt) ? h('button', { class: 'b no', type: 'button', onclick: () => { closeLb(); revise(c, opt.id, LB.ctx); } }, '选 ' + opt.label + '，再补一句') : null];
  if ((c.options || []).some(x => x.media != null)) return [];
  return (c.options || []).map(x => h('button', { class: 'b' + (x.style === 'good' ? ' go' : x.style === 'bad' ? ' no' : ''), type: 'button', onclick: go(x) }, x.label));
}
function drawLb() {
  const c = LB.c, media = c.media || [], m = media[LB.i];
  const stage = $('#lb-stage'), foot = $('#lb-foot');
  const imgs = media.map((x, i) => x.kind === 'img' ? i : -1).filter(i => i >= 0);
  const opt = (c.options || []).find(x => x.media === LB.i);
  hideLoupe(); zoomReset(ZOOM.img);
  stage.classList.remove('zoomed');
  // 长图（高是宽的 1.8 倍以上；12-12 课程大纲 1400×4684 缩到一屏高只剩一条、放大也看不清）：图层里按宽度排、上下滚着读
  const tall = !LB.grid && !LB.cmp && m.kind === 'img' && m.w > 0 && m.h / m.w > 1.8;
  stage.classList.toggle('tall', tall);
  stage.style.setProperty('--tw', tall ? `${Math.max(m.w, 720)}px` : null);
  stage.scrollTop = 0;
  $('#lb-t').replaceChildren(h('span', { class: 'n' }, pad(c.seq)), hl(c.title));
  $('#lb-prev').hidden = $('#lb-next').hidden = media.length < 2 || LB.grid;
  if (LB.grid) return drawLbGrid(c, media);
  const tools = [
    media.length >= 2 ? h('button', { class: 'tl', type: 'button', onclick: () => { LB.grid = true; LB.cmp = false; drawLb(); } }, `并排看 ${media.length} 张`) : null,
    m.kind === 'img' && imgs.length >= 2 ? h('button', { class: 'tl' + (LB.cmp ? ' on' : ''), type: 'button', onclick: () => { LB.cmp = !LB.cmp; drawLb(); } }, LB.cmp ? '退出叠图' : '叠图对比') : null];
  const label = [opt ? opt.label : null, m.label || `第 ${LB.i + 1} 张`, m.caption].filter(Boolean).join(' · ');
  const files = (c.facts || []).filter(([k]) => /^(文件|路径)/.test(k)).map(([, v]) => h('span', { class: 'path' }, v));
  let extra = null;
  if (LB.cmp) {
    const j = imgs[(imgs.indexOf(LB.i) + 1) % imgs.length], m2 = media[j];
    const a = h('img', { src: m.orig || m.src, alt: '' }), b = h('img', { src: m2.orig || m2.src, alt: '' }), ln = h('div', { class: 'ln' });
    const range = h('input', { type: 'range', min: '0', max: '100', value: '50', 'aria-label': '分界线' });
    const set = v => { b.style.clipPath = `inset(0 0 0 ${v}%)`; ln.style.left = v + '%'; };
    range.addEventListener('input', () => set(range.value)); set(50);
    stage.replaceChildren(h('div', { class: 'lb-cmp' }, a, b, ln));
    extra = [h('span', null, `左：${m.label || ''}　右：${m2.label || ''}　拖滑杆移动分界线`), range];
  } else if (m.kind === 'video') {
    stage.replaceChildren(h('figure', { class: 'lb-fig' }, h('video', { src: m.src, controls: true, playsinline: true, autoplay: true })));
  } else {
    const img = h('img', { src: m.src, alt: m.label || '' });
    if (m.orig && m.orig !== m.src) { const hi = new Image(); hi.onload = () => { if (img.isConnected && LB.c === c) img.src = m.orig; }; hi.src = m.orig; }
    if (!tall) { attachLoupe(img, m); attachZoom(img, stage, null); }
    if (!fine) img.addEventListener('click', e => {
      const r = img.getBoundingClientRect(), fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
      if (stage.classList.toggle('zoomed')) requestAnimationFrame(() => {
        stage.scrollLeft = img.offsetWidth * fx - stage.clientWidth / 2;
        stage.scrollTop = img.offsetHeight * fy - stage.clientHeight / 2;
      });
    });
    stage.replaceChildren(h('figure', { class: 'lb-fig' }, img));
  }
  const hint = m.kind === 'img' && !LB.cmp ? (tall ? (fine ? '长图：上下滚着看' : '长图：上下滑着看，点图放大，再点还原')
    : fine ? '移上去看细节，点图或滚轮原地放大，再点还原' : '点图放大，再点还原') : null;
  foot.replaceChildren(...kids(
    h('div', { class: 'lb-meta' },
      h('span', { class: 'lb-lab' }, hl(label)),
      media.length > 1 ? h('span', { class: 'n' }, `${LB.i + 1} / ${media.length}`) : null,
      m.w && !LB.cmp ? h('span', null, `${m.w} × ${m.h}`) : null,
      hint ? h('span', null, hint) : null, files),
    h('div', { class: 'lb-tools' }, tools, lbActs(c, opt)),
    extra));
}
function drawLbGrid(c, media) {
  const stage = $('#lb-stage'), foot = $('#lb-foot');
  const optOf = new Map((c.options || []).filter(x => x.media != null).map(x => [x.media, x]));
  const box = h('div', { class: 'lb-grid' });
  media.forEach((m, k) => {
    const o = optOf.get(k);
    let el;
    if (m.kind === 'video') el = h('video', { src: m.src + '#t=0.1', controls: true, playsinline: true, preload: 'metadata' });
    else {
      el = h('img', { src: m.src, alt: m.label || '' });
      if (m.orig && m.orig !== m.src) { const hi = new Image(); hi.onload = () => { if (el.isConnected) el.src = m.orig; }; hi.src = m.orig; }
      attachLoupe(el, m);
      el.addEventListener('click', () => { LB.grid = false; LB.i = k; drawLb(); });
    }
    box.append(h('figure', { class: 'lb-cell' + (k === LB.i ? ' cur' : '') + (o && o.rec ? ' rec' : '') }, h('div', { class: 'im' }, el),
      h('figcaption', null, o ? h('b', null, o.label) : (isBroken(m.label) ? h('i', { class: 'dot' }) : null), h('span', null, hl(o ? (m.caption || m.label || '') : [m.label, m.caption ? ' · ' + m.caption : ''].join(''))))));
  });
  stage.replaceChildren(box);
  // 并排里点一张是单独看，只给滚轮原地放大
  box.querySelectorAll('.im > img').forEach(el => attachZoom(el, el.parentNode, null, { click: false }));
  gridFit(box, media, () => innerWidth <= 760 ? { gap: 8, cap: 24 } : { gap: 14, cap: 28 });
  const hint = fine ? '移上去看细节，滚轮原地放大 · 点一张单独看' : '点一张单独看';
  foot.replaceChildren(...kids(
    h('div', { class: 'lb-meta' }, h('span', { class: 'lb-lab' }, `并排 ${media.length} 张`), h('span', null, hint)),
    h('div', { class: 'lb-tools' }, lbActs(c, null))));
}
function lbStep(d) { const n = (LB.c.media || []).length; if (n < 2 || LB.grid) return; LB.i = (LB.i + d + n) % n; LB.cmp = false; drawLb(); }
function lbKey(e) {
  if (e.key === 'ArrowLeft') { e.preventDefault(); lbStep(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); lbStep(1); }
}
$('#lb-close').onclick = closeLb;
// Esc、安卓返回手势先到 cancel：拦下来走同一个带淡出的关法（原生 close 会瞬间消失）
$('#lb').addEventListener('cancel', e => { e.preventDefault(); closeLb(); });
$('#lb').addEventListener('close', () => {
  const lb = $('#lb');
  lb.removeAttribute('data-closing'); hideLoupe(); zoomReset(ZOOM.img);
  setTimeout(() => { if (!lb.open) $('#lb-stage').replaceChildren(); }, 200);
});
$('#lb-prev').onclick = () => lbStep(-1);
$('#lb-next').onclick = () => lbStep(1);
$('#lb').addEventListener('click', e => {
  if (e.target === e.currentTarget || e.target.matches('.lb-stage:not(.zoomed), .lb-top, .lb-foot, .lb-fig, .lb-meta, .lb-grid, .lb-cell, .lb-cell .im')) closeLb();
});
{
  let x0 = null, y0 = null;
  const st = $('#lb-stage');
  st.addEventListener('touchstart', e => { if (e.touches.length === 1 && !st.classList.contains('zoomed')) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; } else x0 = null; }, { passive: true });
  st.addEventListener('touchend', e => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
    if (Math.abs(dx) > 60 && Math.abs(dy) < 50) lbStep(dx < 0 ? 1 : -1);
  }, { passive: true });
}

/* ---------- 按住说话：录音交给服务器配置的转写服务（不留录音），文字填进意见框，不自动提交 ---------- */
const VO = { rec: null, stream: null, chunks: [], t0: 0, timer: null, mode: '', btn: null, deliver: null, busy: false, cancel: false };
const canVoice = () => S.voice && !!window.MediaRecorder && !!navigator.mediaDevices?.getUserMedia;
function micBtn(deliver, title, cls) {
  if (!canVoice()) return null;
  const b = h('button', { class: 'mic' + (cls ? ' ' + cls : ''), type: 'button', title: title || '按住说话，松开变成文字（点一下开始、再点一下结束也行）', 'aria-label': '语音输入' },
    h('span', { class: 'mic-i', 'aria-hidden': 'true' }), h('span', { class: 'mic-l' }, '按住说'));
  b.addEventListener('pointerdown', e => { if (e.button) return; e.preventDefault(); e.stopPropagation(); voPress(b, deliver); });
  b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); if (e.detail === 0) voPress(b, deliver, true); });  // 键盘回车 / 空格：当成点一下
  b.addEventListener('contextmenu', e => e.preventDefault());
  return b;
}
// 按住超过 0.35 秒算「按住说话」，松开就结束；点一下算「开始」，再点一下或点浮条上的「说完了」结束；最长 60 秒
async function voPress(btn, deliver, tap) {
  if (VO.busy) return;
  if (VO.rec || VO.btn) { if (VO.mode === 'toggle') voStop(); return; }
  VO.btn = btn; VO.deliver = deliver; VO.mode = tap ? 'toggle' : 'hold'; VO.pressAt = Date.now(); VO.cancel = false;
  // 8 秒还没打开（权限框没点、别的程序占着话筒）就收掉，不让面板一直停在「打开话筒…」、之后再按都没反应
  clearTimeout(VO.openT);
  VO.openT = setTimeout(() => { if (VO.btn === btn && !VO.rec && !VO.busy) { voReset(); toast('话筒 8 秒还没打开：看看地址栏的话筒权限，或者是不是会议、录音软件占着话筒'); } }, 8000);
  try { const AC = window.AudioContext || window.webkitAudioContext; if (AC && !VO.ac) { VO.ac = new AC(); VO.ac.resume?.(); } } catch {}
  voPlace(btn);
  const up = () => {
    window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
    if (VO.mode !== 'hold') return;
    if (!VO.rec || Date.now() - VO.pressAt < 350) VO.mode = 'toggle'; else voStop();
  };
  if (!tap) { window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up); }
  document.body.classList.add('voicing');
  let stream;
  try { stream = await voOpen(); }
  catch (e) {
    up(); voReset();
    return toast(e.name === 'NotAllowedError' ? '没拿到话筒权限：在浏览器里允许使用麦克风后再按'
      : e.name === 'NotReadableError' ? '话筒被别的程序占着（会议、录音软件），关掉再按'
      : e.name === 'NotFoundError' ? '没找到话筒：插上耳机，或在系统设置里选好输入设备' : '打不开话筒：' + (e.message || e.name));
  }
  if (VO.btn !== btn || VO.cancel) { stream.getTracks().forEach(t => t.stop()); if (VO.btn === btn) voReset(); return; }
  const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'].find(m => MediaRecorder.isTypeSupported?.(m)) || '';
  let rec;
  try { rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined); }
  catch (e) { stream.getTracks().forEach(t => t.stop()); voReset(); return toast('这个浏览器录不了音：' + (e.message || e.name)); }
  clearTimeout(VO.openT);
  Object.assign(VO, { rec, stream, chunks: [], t0: Date.now() });
  rec.ondataavailable = e => { if (e.data && e.data.size) VO.chunks.push(e.data); };
  rec.onstop = () => { if (VO.rec === rec) voSend(rec.mimeType || mime || 'audio/webm'); };
  rec.start(250);
  try { navigator.vibrate?.(20); } catch {}  // 手机上震一下：真开始录了
  btn.classList.add('on'); document.body.classList.add('voicing'); voPaint(); voLevel(stream);
  VO.timer = setInterval(() => { voPaint(); if (Date.now() - VO.t0 >= 60000) voStop(); }, 250);
}
// 10-27：Mac 装了向日葵 / BlackHole 这类虚拟声卡，iPhone 话筒一断，浏览器的默认话筒会落到虚拟声卡上，录下来全是静音。
// 打开后看一眼是哪支，是虚拟的就换成真话筒（优先电脑自带的）；没有真话筒就照用，报错时说出用的是哪支
const VIRT_MIC = /oray|blackhole|virtual|loopback|soundflower|vb-audio|voicemeeter|zoomaudiodevice|teams audio|background music/i;
async function voOpen() {
  const opt = { echoCancellation: true, noiseSuppression: true };
  const s = await navigator.mediaDevices.getUserMedia({ audio: opt });
  VO.mic = s.getAudioTracks()[0]?.label || '';
  if (!VIRT_MIC.test(VO.mic)) return s;
  const mics = (await navigator.mediaDevices.enumerateDevices().catch(() => []))
    .filter(d => d.kind === 'audioinput' && d.label && !['default', 'communications', ''].includes(d.deviceId) && !VIRT_MIC.test(d.label));
  const pick = mics.find(d => /macbook|built-in|内建|内置/i.test(d.label)) || mics[0];
  if (!pick) return s;
  try {
    const s2 = await navigator.mediaDevices.getUserMedia({ audio: { ...opt, deviceId: { exact: pick.deviceId } } });
    s.getTracks().forEach(t => t.stop());
    VO.mic = s2.getAudioTracks()[0]?.label || pick.label;
    return s2;
  } catch { return s; }
}
function voReset() { clearTimeout(VO.openT); VO.btn = null; VO.mode = ''; voLevelOff(); document.body.classList.remove('voicing'); }
function voStop(cancel) {
  VO.cancel = !!cancel;
  const rec = VO.rec;
  if (!rec) {  // 话筒还没打开就点了「说完了」：这时说的话没录上，收掉面板，免得它打开后接着录、再按都没反应
    if (VO.btn && !VO.busy) { voReset(); if (!cancel) toast('话筒还没打开就结束了：等面板上出现「在听…」再开口'); }
    return;
  }
  clearInterval(VO.timer); VO.timer = null; voLevelOff();
  VO.btn?.classList.remove('on');
  try { if (rec.state !== 'inactive') rec.stop(); else voSend(rec.mimeType || 'audio/webm'); } catch { voSend(rec.mimeType || 'audio/webm'); }
  VO.stream?.getTracks().forEach(t => t.stop());
  setTimeout(() => { if (VO.rec === rec) voSend(rec.mimeType || 'audio/webm'); }, 2500);  // 个别浏览器停了录音不发 onstop，自己送
}
async function voSend(type) {
  const blob = new Blob(VO.chunks, { type: type.split(';')[0] }), deliver = VO.deliver, dur = Date.now() - VO.t0;
  Object.assign(VO, { rec: null, stream: null, chunks: [], mode: '' });
  if (VO.cancel || dur < 600 || blob.size < 800) {
    VO.btn = null; document.body.classList.remove('voicing');
    if (!VO.cancel) toast('太短了：按住话筒说完再松开');
    return;
  }
  VO.busy = true; voPaint();
  const ab = new AbortController(), abT = setTimeout(() => ab.abort(), 80000);
  try {
    const r = await fetch('/api/voice', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': blob.type || 'audio/webm' }, body: blob, signal: ab.signal });
    if (r.status === 401) { signedOut(); return; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j.error || '识别失败（' + r.status + '）') + (r.status === 422 && VO.mic ? `。这次录的是「${VO.mic}」，在地址栏的话筒图标里换一支` : ''));
    const t = String(j.text || '').trim();
    if (!t) toast('没听清，再说一次'); else deliver(t);
  } catch (e) { toast(e.name === 'AbortError' ? '转文字超时了，再说一次' : e.message || '识别失败'); }
  finally { clearTimeout(abT); VO.busy = false; VO.btn = null; document.body.classList.remove('voicing'); voPaint(); }
}
function voPaint() {
  let el = $('#vo');
  if (!el) {
    el = h('div', { id: 'vo', role: 'status', 'aria-live': 'polite' },
      h('div', { class: 'vo-h' }, h('span', { class: 'dot' }), h('span', { class: 'vt' }), h('span', { class: 'vs' })),
      h('div', { class: 'vlv', 'aria-hidden': 'true' }, h('i')),
      h('div', { class: 'vhint' }),
      h('button', { class: 'vdone', type: 'button', onclick: () => voStop() }, '说完了'),
      h('button', { class: 'vx', type: 'button', onclick: () => voStop(true) }, '取消'));
    document.body.append(el);
  }
  el.classList.toggle('busy', VO.busy);
  const s = Math.floor((Date.now() - VO.t0) / 1000);
  $('.vt', el).textContent = VO.busy ? '正在转文字…' : VO.rec ? '在听…' : '打开话筒…';
  $('.vs', el).textContent = VO.busy || !VO.rec ? '' : `${Math.floor(s / 60)}:${pad(s % 60)} / 1:00`;
  $('.vhint', el).textContent = VO.busy ? '转好就填进意见框，不会自动提交' : !VO.rec ? '等出现「在听…」再开口' : VO.mode === 'hold' ? '松手就结束' : '说完点「说完了」' + (hover ? '，或按空格 / 回车' : '');
  $('.vlv', el).hidden = VO.busy;
  $('.vdone', el).hidden = VO.busy || VO.mode !== 'toggle';
  $('.vx', el).hidden = VO.busy;
}
// 电脑上面板贴在话筒旁（上方放得下就放上方）；手机上 CSS 让它从底部升起
function voPlace(btn) {
  voPaint();
  const el = $('#vo'), r = btn.getBoundingClientRect(), W = 320, H = 190;
  const x = Math.min(Math.max(8, r.left + r.width / 2 - W / 2), innerWidth - W - 8);
  const y = r.top - H - 12 >= 8 ? r.top - H - 12 : Math.min(r.bottom + 12, innerHeight - H - 8);
  el.style.setProperty('--vx', x + 'px'); el.style.setProperty('--vy', y + 'px');
}
// 音量条：跟着声音动，看得出话筒在听
function voLevel(stream) {
  try {
    const ac = VO.ac; if (!ac) return;
    ac.resume?.();
    const src = ac.createMediaStreamSource(stream), an = ac.createAnalyser();
    an.fftSize = 512; src.connect(an);
    const buf = new Uint8Array(an.fftSize), bar = $('#vo .vlv i');
    let lv = 0;
    const tick = () => {
      if (!VO.rec) return;
      an.getByteTimeDomainData(buf);
      let sum = 0; for (const v of buf) { const d = (v - 128) / 128; sum += d * d; }
      lv = lv * 0.55 + Math.min(1, Math.sqrt(sum / buf.length) * 5) * 0.45;
      bar.style.transform = `scaleX(${Math.max(0.04, lv).toFixed(3)})`;
      VO.raf = requestAnimationFrame(tick);
    };
    VO.src = src; tick();
  } catch {}
}
function voLevelOff() {
  cancelAnimationFrame(VO.raf);
  try { VO.src?.disconnect(); } catch {}
  try { VO.ac?.close(); } catch {}
  VO.src = null; VO.ac = null;
  const bar = $('#vo .vlv i'); if (bar) bar.style.transform = '';
}
window.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return;
  if (VO.busy) {  // 正在转文字：回车别把意见框按旧字提交掉，刚说的还没填进来
    if (e.key === 'Enter' && e.target.matches?.('textarea.note')) { e.preventDefault(); e.stopImmediatePropagation(); toast('正在转文字，填进来再提交'); }
    return;
  }
  if (!(VO.rec || VO.btn)) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); voStop(true); }
  // 意见框有焦点时也算结束：以前回车会先把卡按旧字提交、刚说的被丢，空格会打进框里而录音不停
  else if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); if (VO.mode === 'toggle') voStop(); }
}, true);
// 识别出来的字接在已经写的意见后面；意见框还没开就先打开再填
function voText(prev, t) { prev = String(prev || '').replace(/\s+$/, ''); return prev ? prev + (/[，。！？、,.!?;；:：]$/.test(prev) ? '' : '，') + t : t; }
function voNote(c, oid, open) {
  return t => {
    const cur = rvCard(c.id) || c;
    const mine = S.note && S.note.id === c.id;
    const text = voText(mine ? S.note.text : ND.get(c.id), t);
    const flash = () => {
      const ta = $$('textarea.note').find(x => x._cid === c.id);
      if (ta) { ta.classList.remove('flash'); void ta.offsetWidth; ta.classList.add('flash'); }
      toast('已填入意见框，看一眼再提交');
    };
    if (mine && S.note.oid === oid) {
      S.note.text = text; ND.set(c.id, text);
      const ta = $$('textarea.note').find(x => x._cid === c.id);
      if (ta) { ta.value = text; return flash(); }
    }
    S.note = { id: c.id, text }; ND.set(c.id, text); S.voQuiet = true;
    open(cur);
    if (!S.note || !S.note.oid) {  // 卡在说话时被定了 / 撤了：刚说的别丢，复制下来
      S.note = null; S.voQuiet = false;
      navigator.clipboard?.writeText(t).catch(() => {});
      toast(`这张已经定了，刚说的已复制：「${t.length > 30 ? t.slice(0, 30) + '…' : t}」`);
      return;
    }
    flash();
  };
}

/* ---------- 「在对话里说」提醒：板上点了在对话里说，那个会话 15 分钟没发消息，顶上红条 + 系统通知 ---------- */
function chatDue() {
  const now = Date.now() / 1000 - S.skew, wait = S.chatWait || 900;
  return S.cards.filter(c => {
    const a = c.answer || {};
    if (c.status !== 'answered' || !a.chat || !a.wait || a.heard || !c.session) return false;
    return now >= (a.remind_at || a.at + wait) && now - a.at < 43200;  // 超过半天的不提了
  }).sort((a, b) => a.answer.at - b.answer.at);
}
function renderCw() {
  let el = $('#cw');
  if (!el) { el = h('div', { id: 'cw', role: 'alert', hidden: true }); $('#main').before(el); }
  const due = S.loaded ? chatDue() : [];
  el.hidden = !due.length;
  if (!due.length) return el.replaceChildren();
  const mins = Math.round((Date.now() / 1000 - S.skew - due[0].answer.at) / 60);
  const groups = new Map();
  due.forEach(c => { if (!groups.has(c.project)) groups.set(c.project, []); groups.get(c.project).push(c); });
  el.replaceChildren(
    h('div', { class: 'cw-t' }, h('b', null, `你说要在对话里说的 ${due.length} 张`), `，${mins} 分钟了还没在对话里说`),
    h('div', { class: 'cw-l' }, [...groups].map(([slug, cs]) => h('span', { class: 'cw-p', style: `--pc:${pcol(slug)[0]}` }, pname(slug), ' ',
      cs.map(c => h('a', { href: '/done/' + c.id, 'data-nav': true, title: c.title }, pad(c.seq)))))),
    h('div', { class: 'cw-b' },
      h('button', { class: 'b go', type: 'button', title: '这就去对话里说，不再提醒', onclick: () => cwAct(due, 'done') }, '我去说'),
      h('button', { class: 'b', type: 'button', onclick: () => cwAct(due, 'snooze') }, '再等 15 分钟'),
      h('button', { class: 'b', type: 'button', title: '这几张恢复待定，直接在板上点', onclick: () => cwBoard(due) }, '放回板上定')));
  cwNotify(due, mins);
}
setInterval(() => { if (S.loaded) renderCw(); }, 30000);
async function cwAct(due, act) {
  try {
    await api('/api/chatwait', { method: 'POST', body: { ids: due.map(c => c.id), act } });
    const to = act === 'done' && due.find(canOpen);
    toast(act === 'done' ? '好，这几张不再提醒' + (to ? '，正在打开会话' : '') : '15 分钟后再提醒');
    if (to) openApp(to);
    await loadState();
  } catch (e) { toast('没记上：' + e.message); }
}
async function cwBoard(due) {
  try {
    for (const c of due) await api('/api/cards/' + c.id + '/reopen', { method: 'POST', body: {} });
    S.cur['f:' + due[0].project] = due[0].id;
    await loadState();
    go('/p/' + due[0].project);
    toast(`放回板上了 ${due.length} 张`);
  } catch (e) { toast('没放回去：' + e.message); }
}
function askNotify() {
  try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission()?.catch?.(() => {}); } catch {}
}
// 每张（每次顺延）只通知一次：多块屏 / 刷新都不重复
function cwNotify(due, mins) {
  let seen;
  try { seen = new Set(JSON.parse(localStorage.getItem('decide-cw') || '[]')); } catch { seen = new Set(); }
  const key = c => c.id + ':' + (c.answer.remind_at || c.answer.at);
  const fresh = due.filter(c => !seen.has(key(c)));
  if (!fresh.length) return;
  fresh.forEach(c => seen.add(key(c)));
  try { localStorage.setItem('decide-cw', JSON.stringify([...seen].slice(-300))); } catch {}
  startFlash('● 该去对话里说了');
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const n = new Notification('该去对话里说了', { body: `${[...new Set(due.map(c => pname(c.project)))].join('、')}：${due.length} 张，${mins} 分钟了还没说`, tag: 'decide-cw' });
    n.onclick = () => { window.focus(); n.close(); };
  } catch {}
}
