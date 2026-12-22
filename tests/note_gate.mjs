// 想说别的：写话和选项分开。每种点法，交上去的话必须和框里的一样，没打算选的选项绝不许跟着出去。
// 用法：node tests/note_gate.mjs <网页地址> <直连接口地址> <测试 key> [webkit|chromium]（本机副本，别对生产跑）。离线外壳接管后 route 拦不到请求，这里关掉它
import { createRequire } from 'node:module';
const pw = createRequire(process.env.PW || import.meta.url)('playwright'), [, , WEB, API, KEY, ENG = 'webkit'] = process.argv; let bad = 0;
const api = (p, body) => fetch(API + p, { method: body ? 'POST' : 'GET', headers: { 'X-Decide-Key': KEY, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).then(r => r.json());
const ok = (n, x, m = '') => { if (!x) bad++; console.log(x ? '✓' : '✗', n, x ? '' : m); };
const nap = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 12000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) return null; await nap(80); } };
let k = 0; const OPT = [{ id: 'yes', label: '确认', rec: true }, { id: 'no', label: '先不付' }, { id: 'redo', label: '要改', style: 'bad' }];
const push = async (o = {}) => (await api('/api/cards', { project: 'g' + ++k, project_name: '测' + k, kind: 'ask', title: '第 ' + k + ' 题 付款', options: OPT, allow_dup: true, ...o })).id;
const card = id => api('/api/cards/' + id), pending = async id => (await card(id)).status === 'pending';
const ans = id => until(async () => { const c = await card(id); return c.status === 'answered' && c.answer; });
const same = (a, c, n) => !!a && a.choice.join() === c && a.note === n;
const b = await pw[ENG].launch();
async function page(id, w = 1280, h = 690) {
  const c = await b.newContext({ viewport: { width: w, height: h }, isMobile: w < 800 && ENG === 'webkit', hasTouch: w < 800, serviceWorkers: 'block', reducedMotion: 'reduce' }), g = await c.newPage();
  g.setDefaultTimeout(25000); await g.goto(`${WEB}/p/${(await card(id)).project}#c-${id}`, { waitUntil: 'domcontentloaded' }); await g.waitForSelector('.say-t, .c-write'); await nap(400); return g;
}
const T = '.say-t', go = g => g.locator('.say-go'), chip = g => g.locator('.say-x'), opt = (g, n) => g.evaluate(x => [...document.querySelectorAll('[data-oid]')].find(e => e.dataset.oid === x && e.offsetParent).click(), n);

for (const [name, w, h] of [['电脑', 1280, 690], ['手机', 390, 664]]) {
  let id = await push(), g = await page(id, w, h);
  ok(name + '·输入框一开始就在，没写字时没有多余按钮', await g.locator(T).isVisible() && !await go(g).isVisible() && !await g.locator('.rv').count());
  await g.fill(T, '分批付，先付一半'); ok(name + '·写了话，按钮写明只交话', await go(g).innerText() === '只交这段话');
  await g.press(T, 'Enter'); ok(name + '·只写话：不带任何选项', same(await ans(id), 'note', '分批付，先付一半'));

  id = await push(); g = await page(id, w, h); await g.fill(T, '分批付'); await opt(g, 'yes'); await opt(g, 'yes'); await nap(500);
  ok(name + '·写着话点选项：不直接交，连点两下也不交', await pending(id) && await g.inputValue(T) === '分批付');
  ok(name + '·选项进了输入框，看得见', /确认/.test(await chip(g).innerText()) && await go(g).innerText() === '一起交');
  const over = await g.evaluate(() => { const W = document.documentElement.clientWidth; return [...document.querySelectorAll('.say, .say *')].filter(e => { const r = e.getBoundingClientRect(); return r.width && (r.right > W + 1 || r.left < -1); }).length + Math.max(0, document.documentElement.scrollWidth - innerWidth); }); ok(name + '·不出框', over === 0, over);
  await go(g).click(); ok(name + '·一起交：选项和话都在', same(await ans(id), 'yes', '分批付'));

  id = await push(); g = await page(id, w, h); await g.fill(T, '分批付'); await opt(g, 'yes'); await nap(450); await opt(g, 'yes'); ok(name + '·再点一次选项也算一起交', same(await ans(id), 'yes', '分批付'));
  id = await push(); g = await page(id, w, h); await g.fill(T, '分批付'); await opt(g, 'yes'); await chip(g).click(); await go(g).click(); ok(name + '·去掉选项，只交话', same(await ans(id), 'note', '分批付'));
  id = await push(); g = await page(id, w, h); await g.fill(T, '写错了'); await opt(g, 'yes'); if (w > 760) await g.locator('.say-only').click(); else { await g.fill(T, ''); ok(name + '·字删掉，按钮变成「就选它」', await go(g).innerText() === '就选它'); await go(g).click(); } ok(name + '·明说不带话才不带', same(await ans(id), 'yes', ''));
  id = await push(); g = await page(id, w, h); await opt(g, 'redo'); await nap(100); ok(name + '·点「要改」没写字：交不了，等他写', await pending(id) && await go(g).isDisabled());
  await g.fill(T, '金额不对'); await go(g).click(); ok(name + '·要改 + 写的话', same(await ans(id), 'redo', '金额不对'));
  id = await push(); g = await page(id, w, h); await opt(g, 'yes'); ok(name + '·没写字时点一下就交，和以前一样', same(await ans(id), 'yes', ''));
  await g.locator('#toast-c').click(); await until(() => pending(id)); ok(name + '·补一句：放回来，选项还在输入框里', await pending(id) && /确认/.test(await chip(g).innerText()));
  await g.fill(T, '周五前付'); await g.press(T, 'Enter'); ok(name + '·补的话和选项一起交', same(await ans(id), 'yes', '周五前付'));
  await until(() => g.evaluate(() => !document.querySelector('#toast-b').hidden)); await g.locator('#toast-b').click(); await until(() => pending(id));
  ok(name + '·撤回后写过的话还在', await until(async () => await g.locator(T).count() && await g.inputValue(T) === '周五前付') && /确认/.test(await chip(g).innerText()));
}
{ // 正写着，卡的内容变了、又来新卡：光标和字都不动
  const id = await push({ allow_dup: false, session: 's-focus', title: '写到一半' }), g = await page(id), c = await card(id); await g.click(T); await g.keyboard.type('写到');
  await api('/api/cards', { project: c.project, kind: 'ask', title: '写到一半', options: OPT, session: 's-focus' }); await api('/api/cards', { project: c.project, kind: 'ask', title: '新来的', options: OPT, allow_dup: true });
  await until(() => g.evaluate(x => S.byId.get(x)?.rev > 1, id)); await nap(200); await g.keyboard.type('一半');
  ok('写着的时候卡刷新：光标没丢，字接得上', await g.inputValue(T) === '写到一半' && await g.evaluate(() => document.activeElement?.className.includes('say-t')));
}
{ // 刷新、断网
  const id = await push(), g = await page(id); await g.fill(T, '分批付'); await g.press(T, 'Escape'); await g.reload({ waitUntil: 'domcontentloaded' }); await g.waitForSelector(T); await until(async () => await g.inputValue(T) === '分批付');
  ok('刷新以后字还在', await g.inputValue(T) === '分批付'); await nap(400); await g.keyboard.press('1'); await nap(500);
  ok('写着话按数字键：先放进输入框，不直接交', await pending(id) && /确认/.test(await chip(g).innerText()));
  await g.route('**/answer', r => r.abort()); await go(g).click(); await g.waitForFunction(() => /先记在这台上/.test(document.querySelector('#toast-t').textContent));
  ok('断网没交上，字记在本机', await g.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('decide-out:') && localStorage.getItem(k).includes('分批付')))); await g.unroute('**/answer');
  ok('通了自动补交，字一起上去', same(await until(async () => (await card(id)).answer, 30000), 'yes', '分批付'));
}
{ // 多选
  const id = await push({ multi: true }), g = await page(id); await g.fill(T, '第二笔分批'); await opt(g, 'yes'); await opt(g, 'no'); ok('多选写了话：按钮写明几项连话', await go(g).innerText() === '2 项连话一起交');
  ok('多选写着话：只剩一个能按的按钮', await g.locator('.go:visible').count() === 1); await g.press(T, 'Enter'); const a = await ans(id); ok('多选回车也带上话', a?.choice.length === 2 && a.note === '第二笔分批');
}
{ // 多选写了话交上去又撤回：勾的、写的都回来
  const id = await push({ multi: true }), g = await page(id); await g.fill(T, '这两笔分批'); await opt(g, 'yes'); await opt(g, 'no'); await go(g).click(); await ans(id);
  await until(() => g.evaluate(() => !document.querySelector('#toast-b').hidden && /已记下|已传给|下次查看/.test(document.querySelector('#toast-t').textContent))); await g.locator('#toast-b').click(); await until(() => pending(id));
  ok('多选撤回：勾的和写的都还在', await until(async () => await g.locator(T).count() && await g.inputValue(T) === '这两笔分批') && await go(g).innerText() === '2 项连话一起交');
}
{ // 两张卡的字不串
  const A = await push({ project: 'two' }); await push({ project: 'two', title: '另一题 合同' }); const g = await page(A); await g.fill(T, '给第一张的'); await g.press(T, 'Escape'); await g.keyboard.press('ArrowRight'); await nap(500);
  ok('两张卡的字不串', await g.inputValue(T) === ''); await g.fill(T, '给第二张的'); await g.press(T, 'Escape'); await g.keyboard.press('ArrowLeft'); await nap(500); ok('回到第一张，字还在', await g.inputValue(T) === '给第一张的');
}
{ // 在对话里说：没交的字先复制走
  const p1 = await push({ project: 'talk', session: 'sess-1', title: '甲题 付款' }), p2 = await push({ project: 'talk', session: 'sess-1', title: '乙题 合同' }), g = await page(p1); await g.evaluate(() => { window.__clip = null; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { if (window.__deny) throw new Error('no'); window.__clip = t; } }, configurable: true }); });
  for (const w of ['甲的话', '乙的话']) { await g.fill(T, w); await g.press(T, 'Escape'); await g.keyboard.press('ArrowRight'); await nap(500); }
  await g.evaluate(() => { window.__deny = true; }); await g.click('.c-talk'); await nap(500); ok('复制不成：卡不清', await pending(p1) && await pending(p2));
  await g.evaluate(() => { window.__deny = false; document.activeElement.blur(); }); await g.keyboard.press('c'); await until(async () => !await pending(p2)); const z = await g.evaluate(() => window.__clip) || ''; ok('在对话里说：两张卡写的字都带走', /甲的话/.test(z) && /乙的话/.test(z) && !await pending(p2), JSON.stringify(z));
}
await b.close(); console.log(ENG, '不对的', bad); process.exit(bad ? 1 : 0);
