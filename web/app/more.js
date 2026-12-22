'use strict';
/* decide 的几页附属视图：同类卡一起定、登录过的设备、已定往前翻。后于 app.js 载入。 */

/* ---------- 同类一起定 ----------
   起因：成批的「发 / 改 / 跳过」卡，会被隔半秒一张地点过去——既要点十几下，又没法放在一起比。
   同一个会话推的、选项一模一样的待定卡攒到 3 张以上，就能列在一页：推荐项先替你选好，逐条看，不对的改掉，最后按一次交。
   只有他按了「交」才算数；没有推荐项的那几张不替你选，要他自己点。 */
const kinKey = c => c.kind !== 'ask' || c.multi || c.phone || c.plan || c.code || !c.session || docOpts(c).length || (c.options || []).length < 2 || (c.options || []).length > 4
  || (c.options || []).some(x => x.media != null || x.pic || x.gen) ? '' : JSON.stringify([c.session, (c.options || []).map(x => [x.id, x.label])]);
const kinOf = c => { const k = kinKey(c); return k ? S.cards.filter(x => x.status === 'pending' && kinKey(x) === k).sort((a, b) => (b.priority - a.priority) || (a.created - b.created)) : []; };
const batchable = c => c.status === 'pending' && kinOf(c).length >= 3;
const wantsNote = x => x && (x.style === 'bad' || /^(改|要改|返修|打回)/.test(x.label));

function renderBatch(main, id) {
  let b = S.batch;
  if (!b || b.root !== id) {
    const c = S.byId.get(id), ks = c ? kinOf(c) : [];
    if (!c || !ks.length) { history.replaceState(null, '', '/'); return render(); }
    b = S.batch = { root: id, project: c.project, ids: ks.map(x => x.id), sel: new Map(ks.map(x => [x.id, (x.options.find(o => o.rec) || {}).id || ''])), full: new Set(), el: null };
  }
  // 别处定掉的、撤掉的自己消失；期间又推来的同类也接在后面
  const first = b.ids.map(i => S.byId.get(i)).find(x => x && x.status === 'pending');
  if (first) for (const x of kinOf(first)) if (!b.ids.includes(x.id)) { b.ids.push(x.id); b.sel.set(x.id, (x.options.find(o => o.rec) || {}).id || ''); }
  const cs = b.ids.map(i => S.byId.get(i)).filter(c => c && c.status === 'pending');
  if (!cs.length) { S.batch = null; history.replaceState(null, '', '/'); return render(); }
  if (!b.el || !main.contains(b.el)) {
    b.rows = new Map(); b.list = h('div', { class: 'ba-l' }); b.foot = h('footer', { class: 'ba-f' });
    b.head = h('header', { class: 'ba-h' });
    main.replaceChildren(b.el = h('section', { class: 'ba' }, b.head, b.list, b.foot));
  }
  for (const [i, el] of b.rows) if (!cs.some(c => c.id === i)) { el.remove(); b.rows.delete(i); }
  cs.forEach(c => { if (!b.rows.has(c.id)) { const el = baRow(c, b); b.rows.set(c.id, el); b.list.append(el); } });
  b.head.replaceChildren(h('a', { class: 'back', href: '/p/' + b.project, 'data-nav': true, onclick: () => { S.batch = null; } }, '← 一张张看'),
    h('h1', null, `${pname(b.project)} · ${cs.length} 张一起定`),
    h('p', null, cs.some(c => (c.options || []).some(o => o.rec)) ? '推荐的已经先选好了。逐条看一眼，不对的改掉，再按一次「交」。' : '每条选一个，选完按一次「交」。'));
  baFoot(b, cs);
}
function baRow(c, b) {
  const text = c.sub || '', m = (c.media || []).find(x => x.kind === 'img' && x.role !== 'src'), vid = (c.media || []).some(x => x.kind === 'video');
  const ctx = { key: 'b:' + b.root };
  const ta = h('textarea', { class: 'note ba-n', rows: 2, placeholder: '哪里要改？写清楚改哪、改成什么样', 'aria-label': `第 ${c.seq} 张的意见` });
  ta.value = ND.get(c.id);
  ta.addEventListener('input', () => { ND.set(c.id, ta.value); baFoot(b); });
  const body = h('p', { class: 'ba-x' }, hl(text));
  const more = h('button', { class: 'tx ba-m', type: 'button', hidden: true, onclick: () => { row.classList.add('open'); } }, '展开全文');
  const opts = h('div', { class: 'ba-o', role: 'radiogroup', 'aria-label': `第 ${c.seq} 张怎么定` }, (c.options || []).map(x =>
    h('button', { class: 'ba-b' + (wantsNote(x) ? ' no' : ''), type: 'button', role: 'radio', 'data-oid': x.id, title: x.desc || null, onclick: () => { b.sel.set(c.id, b.sel.get(c.id) === x.id ? '' : x.id); paint(); if (wantsNote(x) && b.sel.get(c.id) === x.id) ta.focus(); baFoot(b); } }, hl(x.label))));
  const row = h('article', { class: 'ba-r', 'data-id': c.id },
    h('div', { class: 'ba-t' },
      h('h2', null, h('span', { class: 'n' }, pad(c.seq)), hl(c.title)),
      text ? body : null, more,
      (c.facts || []).filter(([k]) => !/^(文件|路径|链接)/.test(k)).length ? h('details', { class: 'ba-d' }, h('summary', null, c.facts.filter(([k]) => !/^(文件|路径|链接)/.test(k)).map(([k]) => k).join(' · ')), c.facts.filter(([k]) => !/^(文件|路径|链接)/.test(k)).map(([k, v]) => h('p', null, h('b', null, k), ' ', v))) : null,
      linksEl(c, { compact: true })),
    m || vid ? h('button', { class: 'ba-p', type: 'button', title: '看大图', onclick: () => openLb(c, Math.max(0, (c.media || []).findIndex(x => x === m || (!m && x.kind === 'video'))), ctx) }, m ? h('img', { src: m.thumb || m.src, alt: '', loading: 'lazy' }) : h('span', null, '▶ 视频')) : null,
    h('div', { class: 'ba-c' }, opts, ta));
  function paint() {
    const v = b.sel.get(c.id), x = (c.options || []).find(o => o.id === v);
    opts.querySelectorAll('button').forEach(e => { const on = e.dataset.oid === v; e.classList.toggle('on', on); e.setAttribute('aria-checked', String(on)); });
    row.classList.toggle('noting', wantsNote(x) || !!ta.value.trim()); row.classList.toggle('none', !v);
  }
  paint();
  requestAnimationFrame(() => { more.hidden = body.scrollHeight <= body.clientHeight + 4; });
  return row;
}
const baLeft = b => b.ids.map(i => S.byId.get(i)).filter(c => c && c.status === 'pending');
function baFoot(b, cs = baLeft(b)) {
  const n = new Map(); let none = 0, bare = 0;
  for (const c of cs) {
    const x = (c.options || []).find(o => o.id === b.sel.get(c.id));
    if (!x) { none++; continue; }
    n.set(x.label, (n.get(x.label) || 0) + 1);
    if (wantsNote(x) && !ND.get(c.id).trim()) bare++;
  }
  const go = cs.length - none;
  b.foot.replaceChildren(...kids(
    h('span', { class: 'ba-s' }, [...n].map(([k, v]) => h('span', null, k, ' ', h('b', { class: 'n' }, v))), none ? h('span', { class: 'dim' }, '没选 ', h('b', { class: 'n' }, none)) : null),
    bare ? h('span', { class: 'ba-w' }, `${bare} 张选了要改，还没写改哪里`) : none && go ? h('span', { class: 'ba-w dim' }, '没选的留在板上') : null,
    h('button', { class: 'b go', type: 'button', disabled: !go || bare > 0, onclick: () => baSend(b) }, go ? `交 ${go} 张` : '先选')));
}
/* 按了「交」就回到板上：选的写的先都存在本机，网断了、关了页面也会接着交 */
async function baSend(b) {
  const at = Date.now(), its = baLeft(b).filter(c => b.sel.get(c.id)).map(c => ({ key: newKey(), id: c.id, choice: [b.sel.get(c.id)], note: ND.get(c.id).trim(), device: device(), at }));
  if (!its.length) return;
  const n = its.length, job = OUT.sendMany(its, () => toast(`网络慢，这 ${n} 张先记在这台上，正在往上交`, null, '', 90000));
  its.forEach(it => ND.set(it.id, ''));
  S.last = null; S.batch = null; setCards();
  history.replaceState(null, '', '/p/' + b.project); render();
  toast(`正在交 ${n} 张…`, null, '', 30000);
  const lost = it => { if (it.note && !ND.get(it.id)) ND.set(it.id, it.note); recheck(it.id); };  // 没收下的，写的字还给他
  try {
    const r = await job, ok = its.filter(it => r.ok.includes(it.id)), by = new Map(r.bad.map(x => [x.id, x.error]));
    its.filter(it => by.has(it.id)).forEach(lost);
    toast(`${ok.length} 张都定了${by.size ? `，${by.size} 张没成（${[...by.values()][0]}）` : ''} · ${r.listening ? '已传给 Claude' : 'Claude 下次查看时收到'}`,
      ok.length ? () => undoAll(ok.map(it => [it.id, it.key]), '整批撤回了，都放回板上') : null);
    ok.forEach(it => S.hide.add(it.id)); setCards();  // 等同步把定好的卡带回来，中间不闪回待定
    loadState().then(() => { ok.forEach(it => S.hide.delete(it.id)); setCards(); render(); });
  } catch (e) { if (e.code !== 401) { its.forEach(lost); toast('没交上：' + e.message + '。写的字都还在'); } }
}
function baKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); const p = S.batch?.project; S.batch = null; go(p ? '/p/' + p : '/'); }
}

/* ---------- 登录过的设备 ---------- */
async function renderDevices(main) {
  const paint = (rows, now) => main.replaceChildren(h('div', { class: 'page' }, h('h2', { class: 'h' }, '登录过的设备'),
    h('p', { class: 'dv-p' }, '每台设备一个单独的登录。手机丢了、在别人电脑上登过，在这里下线那一台就行，别的不受影响。'),
    rows.map(d => h('div', { class: 'dv' + (d.me ? ' me' : '') }, h('b', null, d.name), h('span', { class: 'm' }, `${d.me ? '就是这台' : ago(d.seen) + '用过'} · ${ago(d.created)}登录${d.ip ? ' · ' + d.ip : ''}`),
      h('button', { class: 'x', type: 'button', onclick: async () => {
        try { if (d.me) { await api('/api/logout', { method: 'POST', body: {} }); return signedOut(); } await api(`/api/devices/${d.id}/drop`, { method: 'POST', body: {} }); toast(`「${d.name}」下线了`); load(); }
        catch (e) { toast(e.message); }
      } }, d.me ? '退出登录' : '下线')))));
  async function load() { try { const j = await api('/api/devices'); if (S.route.type === 'devices') paint(j.devices, j.now); } catch (e) { if (S.route.type === 'devices') main.replaceChildren(h('div', { class: 'page' }, h('p', null, e.message))); } }
  if (main._dev) return; main._dev = true;
  await load();
}

/* ---------- 已定：往前翻 ---------- */
async function doneMore(ui) {
  if (ui.more) return; ui.more = true;
  const rows = ui.older || (ui.older = []), last = ui.cursor || doneList().slice(-1)[0];
  try {
    const j = await api('/api/cards?status=done&limit=100' + (last ? `&before=${last.updated}&before_seq=${last.seq}` : ''));
    for (const c of j.cards) if (!S.byId.has(c.id)) { (S.rvExtra ||= new Map()).set(c.id, c); rows.push(c); }
    ui.end = j.cards.length < 100; ui.cursor = j.cards[j.cards.length - 1] || last;
  } catch (e) { toast(e.message); }
  ui.more = false; paintDone(ui);
}
const dayName = ts => {
  const d = new Date(ts * 1000), t = new Date(), k = x => x.getFullYear() * 400 + x.getMonth() * 32 + x.getDate();
  const y = new Date(t); y.setDate(t.getDate() - 1);
  return k(d) === k(t) ? '今天' : k(d) === k(y) ? '昨天' : `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};

/* ---------- 启动：几个脚本都载完了再开始。先画本机存的那份（没有就空着），再去问变了什么 ---------- */
OUT.load();
bootSnap();
render();
syncLoop();
OUT.resume();
