// 网页流程核对：坏线路、断网、刷新、连点、同类一起定、换版本、下线设备。对着 tests/dev.py 起的本地服务跑。
// 用法：node tests/web_flow.mjs http://localhost:8898 <数据目录里的 key> [chromium|webkit]
import { createRequire } from 'node:module';
const pw = createRequire(process.env.PW || import.meta.url)('playwright');
const [, , WEB, KEY, ENG = 'chromium'] = process.argv; let bad = 0, n = 0;
const ok = (name, x, m = '') => { if (!x) bad++; n++; console.log(x ? '✓' : '✗', name, x ? '' : m); };
const API = WEB.replace(/:(\d+)$/, (_, p) => ':' + (+p + 1000)).replace('localhost', '127.0.0.1');
const api = (p, body) => fetch(API + p, { method: body ? 'POST' : 'GET', headers: { 'X-Decide-Key': KEY, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }).then(r => r.json());
const net = q => fetch(WEB + '/__net?' + q);
const push = (o = {}) => api('/api/cards', { project: 'w1', kind: 'ask', title: '这一张', allow_dup: true, options: [{ id: 'a', label: '发', rec: true }, { id: 'b', label: '改' }, { id: 'c', label: '跳过' }], ...o }).then(j => j.id);
const until = async (f, ms = 9000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) return null; await new Promise(r => setTimeout(r, 80)); } };
const card = id => api('/api/cards/' + id);
const b = await pw[ENG].launch();
const open = async (path = '/', o = {}) => {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce', ...o }), p = await ctx.newPage();
  p.errs = []; p.on('pageerror', e => /access control checks/.test(e.message) || p.errs.push(e.message)); p.on('console', m => /Content.Security.Policy|Refused to/i.test(m.text()) && p.errs.push(m.text().slice(0, 200)));  // WebKit 把翻页时掐断的请求也报成错
  await p.goto(WEB + path);
  if (await p.locator('#pw').count()) { await p.fill('#pw', '123456'); await p.press('#pw', 'Enter').catch(() => {}); await p.waitForSelector('#tabs a'); }
  return p;
};
const seen = (p, id) => until(() => p.evaluate(id => S.byId.has(id), id));
const title = p => p.evaluate(() => $('.tt h1')?.textContent || $('.empty h2')?.textContent || '');

{ // 登录：密码 → 每台设备单独令牌；下线一台不影响另一台
  const p = await open(), q = await open();
  const ck = (await p.context().cookies()).map(c => c.name + '=' + c.value).join(';');
  ok('登录 cookie 里没有总密钥', ck && !ck.includes(KEY), ck);
  await p.goto(WEB + '/devices'); await p.waitForSelector('.dv');
  await p.locator('.mark').click(); await p.waitForTimeout(200); await p.goBack(); await p.waitForSelector('.dv', { timeout: 5000 }).catch(() => {});
  ok('设备页列得出两台、标出这台', await p.locator('.dv').count() >= 2 && await p.locator('.dv.me').count() === 1);
  await p.locator('.dv:not(.me) button').first().click();
  ok('被下线的那台回到登录页', await until(async () => { const x = await q.locator('#pw').count().catch(() => 0); return x > 0; }, 30000));
  ok('本机存的卡片也清掉了', await q.evaluate(() => !localStorage.getItem('decide-snap')));
  ok('这台不受影响', await p.evaluate(() => fetch('/api/authcheck').then(r => r.status)) === 200);
  await p.context().close(); await q.context().close();
}
const p = await open('/p/w1');
await until(() => p.evaluate(() => navigator.serviceWorker?.controller ? 1 : navigator.serviceWorker?.getRegistration().then(r => r?.active?.state === 'activated' ? 1 : 0)), 40000);

{ // 新卡自己出现；换卡保护：连点两下不会把下一张也定了
  const [x, y] = [await push({ title: '第一张', priority: 5 }), await push({ title: '第二张' })];
  ok('新卡自己出现', await seen(p, y));
  await until(async () => (await title(p)) === '第一张');
  await p.waitForTimeout(400);
  await p.locator('.tile').first().dblclick({ delay: 5 });
  await until(async () => (await card(x)).status === 'answered');
  await p.waitForTimeout(500);
  ok('连点两下只定了一张', (await card(x)).status === 'answered' && (await card(y)).status === 'pending');
  await p.locator('.tile').first().click();
  ok('过一会儿再点就正常', await until(async () => (await card(y)).status === 'answered'));
}
{ // 断网点了：先记本机，恢复后自动交，只交一次
  const x = await push({ title: '断网时点的' }); await seen(p, x); await until(async () => (await title(p)) === '断网时点的'); await p.waitForTimeout(400);
  await net('down=1');
  await p.keyboard.press('1');
  ok('断网时点了，提示先记在本机', await until(() => p.evaluate(() => /先记在这台上/.test($('#toast-t').textContent))));
  ok('断网时服务端还没有', (await card(x)).status === 'pending');

  await p.reload().catch(() => {});
  ok('断网刷新也打得开（离线外壳）', await until(() => p.evaluate(() => typeof S !== 'undefined' && S.loaded).catch(() => false)), await p.evaluate(async () => [location.href, document.body.innerText.slice(0, 80), !!navigator.serviceWorker?.controller, (await caches.keys()).join(), Object.keys(localStorage).join(), (localStorage.getItem('decide-snap') || '').slice(0, 90)].join(' / ')).catch(e => e.message));
  await net('down=0');
  const c = await until(async () => { const c = await card(x); return c.status === 'answered' && c; }, 25000);
  ok('恢复后自动补交', c && c.answer.choice[0] === 'a' && c.rev === 2, JSON.stringify(c?.answer));
}
{ // 断网时点了又撤回：不许偷偷交上去
  const x = await push({ title: '断网撤回' }); await seen(p, x); await until(async () => (await title(p)) === '断网撤回'); await p.waitForTimeout(400);
  await net('down=1'); await p.keyboard.press('3');
  const up = await until(() => p.evaluate(() => !$('#toast-b').hidden && /先记/.test($('#toast-t').textContent)));
  if (!up) console.log('现场', await p.evaluate(x => [document.activeElement?.className, $('#toast-t').textContent, $('#toast').hidden, $('.tt h1')?.textContent, S.byId.get(x)?.status, [...S.lock], [...S.pick], performance.now(), [...OUT.items.values()].map(i => i.id + ':' + i.choice), S.route.type, S.batch && 1].map(v => JSON.stringify(v)).join(' ｜ '), x), (await card(x)).status);
  await p.locator('#toast-b').click({ timeout: 4000 }).catch(() => ok('断网点的那张没出撤回按钮', false)); await net('down=0'); await p.waitForTimeout(2500);
  ok('断网撤回的没有交上去', (await card(x)).status === 'pending' && await p.evaluate(id => S.byId.get(id)?.status === 'pending', x));
  await api(`/api/cards/${x}/cancel`, {});
}
{ // 交上去以后断网撤回、再重新选：先撤后选，按顺序补，最后算新选的
  const x = await push({ title: '先交后撤' }); await seen(p, x); await until(async () => (await title(p)) === '先交后撤'); await p.waitForTimeout(400);
  await p.keyboard.press('1'); await until(async () => (await card(x)).status === 'answered'); await until(() => p.evaluate(() => !$('#toast').hidden && !$('#toast-b').hidden));
  await net('down=1'); await p.keyboard.press('z');  // 和点「撤回」同一条路，不赌提示条还在不在
  ok('断网撤回：这台上马上放回来', await until(async () => (await title(p)) === '先交后撤') && (await card(x)).status === 'answered');
  await p.waitForTimeout(400); await p.keyboard.press('2'); await p.waitForTimeout(300);
  const note = await p.locator('.say-t').count(); if (note) { await p.fill('.say-t', '改成这样'); await p.keyboard.press('Enter'); }
  await p.waitForTimeout(300); await net('down=0');
  const c = await until(async () => { const c = await card(x); return c.status === 'answered' && c.answer.choice[0] === 'b' && c; }, 30000);
  ok('通了以后：旧的撤掉、新选的算数', !!c, JSON.stringify((await card(x)).answer));
  ok('队列清空了', await until(() => p.evaluate(() => !Object.keys(localStorage).some(k => k.startsWith('decide-out:')))));
}
{ // 断网点了，恢复时发现登录已被下线：答案留在本机，重新登录后接着交
  const q = await open('/p/w9'), x = await push({ title: '登录过期', project: 'w9' }); await seen(q, x); await until(async () => (await title(q)) === '登录过期'); await q.waitForTimeout(400);
  const me = (await q.evaluate(() => fetch('/api/devices').then(r => r.json()))).devices.find(d => d.me).id;
  await net('down=1'); await q.keyboard.press('1'); await until(() => q.evaluate(() => /先记在这台上/.test($('#toast-t').textContent)));
  await api(`/api/devices/${me}/drop`, {}); await net('down=0');
  ok('下线后回到登录页，没交上的还留着', await until(async () => await q.locator('#pw').count().catch(() => 0), 30000) && await q.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('decide-out:'))));
  await q.fill('#pw', '123456'); await q.press('#pw', 'Enter').catch(() => {});
  ok('重新登录后自动补交', await until(async () => (await card(x)).status === 'answered', 20000));
  await q.context().close();
}
{ // 接口只回半截：页面不坏，恢复后跟上
  await net('cut=1'); const x = await push({ title: '半截之后来的' }); await p.waitForTimeout(1500);
  ok('收到半截数据页面不坏', await p.evaluate(() => S.loaded && typeof S.ver === 'number' && !!$('#main').children.length));
  await net('cut=0'); ok('恢复后跟上', await until(() => p.evaluate(id => S.byId.has(id), x), 20000));
  await api(`/api/cards/${x}/cancel`, {});
}
{ // 写意见、撤回
  const x = await push({ title: '写意见' }); await seen(p, x); await until(async () => (await title(p)) === '写意见'); await p.waitForTimeout(400);
  await p.keyboard.press('Shift+Digit1'); await p.fill('.say-t', '把第二句删掉'); await p.keyboard.press('Enter');
  const c = await until(async () => { const c = await card(x); return c.status === 'answered' && c; });
  ok('选项附意见', c?.answer.note === '把第二句删掉' && c.answer.choice[0] === 'a');
  await until(() => p.evaluate(() => !$('#toast').hidden && !$('#toast-b').hidden)); await p.locator('#toast-b').click();
  ok('撤回后回到板上', await until(async () => (await card(x)).status === 'pending') && await until(async () => (await title(p)) === '写意见'));
  await api(`/api/cards/${x}/cancel`, {});
}
{ // 同类一起定
  const ids = []; for (let i = 0; i < 5; i++) ids.push(await push({ title: `帖子 ${i}`, sub: `第 ${i} 条的正文`, session: 'sess-w', project: 'w2' }));
  await p.goto(WEB + '/p/w2'); await until(() => p.locator('.kin').count());
  await p.keyboard.press('b'); await p.waitForSelector('.ba-r');
  ok('同类 5 张列在一起，推荐的先选好', await p.locator('.ba-r').count() === 5 && await p.locator('.ba-b.on').count() === 5);
  await p.locator('.ba-r').nth(1).locator('.ba-b').nth(2).click();
  await p.locator('.ba-r').nth(2).locator('.ba-b').nth(1).click();
  ok('选了改、没写改哪里，交不了', await p.locator('.ba-f .b.go').isDisabled());
  await p.locator('.ba-r').nth(2).locator('textarea').fill('标题改短');
  await p.locator('.ba-r').nth(3).locator('.ba-b').nth(0).click();
  ok('底下写清要交几张', (await p.locator('.ba-f .b.go').textContent()) === '交 4 张');
  await net('down=1'); await p.locator('.ba-f .b.go').click(); await p.waitForTimeout(300);
  ok('断网交整批：先记在本机', await p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('decide-out:')).length) === 4 && await p.locator('.ba-r').count() === 0);
  await p.reload().catch(() => {}); await until(() => p.evaluate(() => S.loaded).catch(() => 0)); await net('down=0');  // 半路刷新也不丢
  await until(async () => (await card(ids[4])).status === 'answered', 20000);
  const cs = await Promise.all(ids.map(card));
  ok('交的和选的一样，没选的留在板上', cs.map(c => c.answer?.choice[0] || '-').join('') === 'acb-a' && cs[2].answer.note === '标题改短', cs.map(c => c.answer?.choice[0] || '-').join(''));
  await until(() => p.evaluate(() => !Object.keys(localStorage).some(k => k.startsWith('decide-out:'))));
  await p.goto(WEB + '/p/w2'); await seen(p, ids[3]);
  await until(() => p.evaluate(() => kinOf(S.cards.find(c => c.status === 'pending' && c.project === 'w2')).length === 1));
  const more = []; for (let i = 5; i < 8; i++) more.push(await push({ title: `帖子 ${i}`, session: 'sess-w', project: 'w2' }));
  await until(() => p.locator('.kin').count()); await p.waitForTimeout(400); await p.keyboard.press('b'); await p.waitForSelector('.ba-r'); await p.locator('.ba-f .b.go').click();
  ok('在线交整批', await until(async () => (await Promise.all(more.map(card))).every(c => c.status === 'answered')));
  await until(() => p.evaluate(() => !$('#toast-b').hidden && /都定了/.test($('#toast-t').textContent))); await p.locator('#toast-b').click();
  ok('整批能撤回', await until(async () => (await Promise.all(more.map(card))).every(c => c.status === 'pending')));
  await Promise.all(more.map(i => api(`/api/cards/${i}/cancel`, {})));
  await Promise.all(ids.map(i => api(`/api/cards/${i}/cancel`, {})));
}
{ // 图就是选项的多选：在图下勾，底下不再重复一排名字
  const x = await push({ title: '哪几张返修', project: 'w4', multi: true, media: [1, 2, 3].map(i => ({ kind: 'img', src: `/media/w4/${i}.jpg`, w: 1600, h: 900 })), options: [{ id: 'p1', label: '第一张要返修', media: 0 }, { id: 'p2', label: '第二张要返修', media: 1 }, { id: 'p3', label: '第三张要返修', media: 2 }, { id: 'none', label: '都不用' }] });
  await p.goto(WEB + '/p/w4'); await seen(p, x); await p.waitForSelector('.fck'); await p.waitForTimeout(400);
  ok('底下只留没有图的选项', await p.locator('.acts .b[data-oid]').count() === 1);
  await p.locator('.fck').nth(0).click(); await p.keyboard.press('3');
  ok('点图下、按数字都能勾', await p.locator('.fig.sel').count() === 2 && await p.locator('.fck[aria-checked=true]').count() === 2);
  await p.keyboard.press('Enter'); const c = await until(async () => { const c = await card(x); return c.status === 'answered' && c; });
  ok('勾了哪几张就交哪几张', c?.answer.choice.join() === 'p1,p3', JSON.stringify(c?.answer));
}
{ // 分镜稿排成表：台词列要看得到台词原文，不能画成输入框（app.js 和 say.js 曾经都有一个 sayEl，后载入的盖掉前面的）
  const doc = { title: '雨伞', lines: [['s', '01  0:00–0:04'], ['p', '公交站，雨很大'], ['say', '台词：「你那边湿了。」'], ['s', '02  0:04–0:09'], ['p', '他把伞歪过去'], ['say', '字幕：一把伞，两个人'], ['n', '注：只拍背影']] };
  const x = await push({ title: '剧本挑一稿', project: 'w5', options: [{ id: 'a', label: '雨伞', doc }, { id: 'no', label: '都不要', style: 'bad' }] });
  await p.goto(WEB + '/p/w5'); await seen(p, x); await p.waitForSelector('.stab');
  const says = await p.locator('.stab td.c-say').allInnerTexts();
  ok('分镜表的台词列是台词原文', says.length === 2 && says[0].includes('「你那边湿了。」') && says[1].includes('一把伞，两个人'), JSON.stringify(says));
  ok('分镜表里没有输入框', await p.locator('.stab textarea, .stab .say').count() === 0);
  ok('底部的输入框还在，只有一个', await p.locator('.say .say-t').count() === 1);
  await api(`/api/cards/${x}/cancel`, {});
}
{ // 授权卡刚换上来 0.8 秒点不动
  const x = await push({ title: '普通的', project: 'w3', priority: 9 }), y = await push({ title: 'Bash · rm', kind: 'perm', project: 'w3', options: [{ id: 'allow', label: '允许' }, { id: 'deny', label: '拒绝', style: 'bad' }] });
  await p.goto(WEB + '/p/w3'); await seen(p, y); await until(async () => (await title(p)) === '普通的'); await p.waitForTimeout(400);
  await p.keyboard.press('1'); await until(async () => (await title(p)) === 'Bash · rm'); await p.waitForTimeout(250); await p.keyboard.press('1'); await p.waitForTimeout(700);
  ok('紧跟着按的数字不会替你点「允许」', (await card(y)).status === 'pending');
  await p.waitForTimeout(300); await p.keyboard.press('1'); ok('看清了再按就生效', await until(async () => (await card(y)).status === 'answered'));
}
ok('全程没有脚本报错', !p.errs.length, p.errs.join(' | '));
await b.close(); await net('down=0&cut=0&kbps=0');
console.log(`${ENG}：${n} 项，${bad} 项没过`); process.exit(bad ? 1 : 0);
