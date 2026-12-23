/* decide 的离线外壳：只存页面骨架和脚本样式，让板子在线路差、断网时也能立刻打开。
   卡片数据不归它管（net.js 存在 localStorage），接口、图片、视频、邮件页、帮助页一律直接走网络。
   换版本由页面自己发现（net.js 的 checkBuild）：先把新外壳写进来，再刷新，旧版本也由它清。
   要整个停掉它：把本文件换成 self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.map(k=>caches.delete(k)))).then(()=>self.registration.unregister()))) */
const SHELL = 'decide-shell', FONTS = 'decide-fonts';
const APP = /^\/($|p\/|done|grid|paihuo|devices|batch\/)/;
const CODE = /^\/[\w-]+\.(js|css)$/;   // 只有根目录下带版本号的脚本样式归它管，别的地址带不带 v 都不碰
const ASSETS = html => [...new Set(html.match(/\/[\w-]+\.(?:js|css)\?v=[\w-]+/g) || [])];
const isCode = r => r.ok && !r.redirected && /javascript|css/.test(r.headers.get('content-type') || '');

/* 第一次装：页面和它点名的脚本样式都拿到、都对，才算装好；登录页、错误页一律不存 */
async function fill() {
  const res = await fetch('/', { cache: 'no-store', credentials: 'same-origin' }), html = await res.clone().text(), urls = ASSETS(html);
  if (!res.ok || !urls.some(u => u.startsWith('/net.js'))) throw new Error('没登录，外壳先不存');
  const got = await Promise.all(urls.map(async u => [u, await fetch(u, { credentials: 'same-origin' })]));
  if (!got.every(([, r]) => isCode(r))) throw new Error('脚本没拿全，外壳先不存');
  const c = await caches.open(SHELL);
  await Promise.all(got.map(([u, r]) => c.put(u, r)));
  await c.put('/', res);
}
self.addEventListener('install', e => e.waitUntil(fill().then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const req = e.request, u = new URL(req.url);
  if (req.method !== 'GET' || u.origin !== location.origin) return;
  if (req.mode === 'navigate') {
    if (APP.test(u.pathname) && !u.searchParams.has('auth')) e.respondWith(caches.match('/', { cacheName: SHELL }).catch(() => null).then(hit => hit || fetch(req)));  // 本机缓存坏了就走网络
  } else if (CODE.test(u.pathname) && u.searchParams.has('v')) keep(e, SHELL, isCode);
  else if (u.pathname.startsWith('/fonts/')) keep(e, FONTS, r => r.ok && !r.redirected);
});
/* 内容不会变的东西：本机有就用本机的，没有就取一次存下 */
function keep(e, name, good) {
  const got = caches.open(name).then(async c => [c, await c.match(e.request)]).catch(() => []).then(async ([c, hit]) => {
    if (hit) return [hit];
    const res = await fetch(e.request);
    return [res, c && good(res) ? c.put(e.request, res.clone()) : null];
  });
  e.respondWith(got.then(x => x[0]));
  e.waitUntil(got.then(x => x[1]).catch(() => {}));
}
