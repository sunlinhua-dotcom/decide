'use strict';
/* ---------- 想说别的：卡片底下常驻一个输入框 ----------
   起因：「如果我要回复其他的应该怎么做才最合理」「还是不够好 再看看」。
   以前写话的入口长在选项上（每个选项一个「要改…」），等于「选它 + 附意见」：统计下来，挂在推荐项上的意见近一半和选项相反（选「就用这版」，写的是「动作不对，重做」）——他只想说话，却带出一个没打算选的选项。
   现在写话和选项分开：
   · 只写话，回车：只交这段话，不带任何选项；
   · 没写话，点选项：点一下就定，和以前一样；
   · 写着话点选项：选项进输入框变成一个能去掉的标签，再点一次（或按「一起交」）才连话一起交；
   · 点完才想起要补：提示条上「补一句」。
   没交的字按卡存着（ND），刷新、切卡、断网都在。授权卡、已定回看不用它，照旧用 noteEl。 */
const hasSay = c => c.status === 'pending' && !isPerm(c) && S.route?.type !== 'review';
const pickOf = c => (c.options || []).find(x => x.id === S.pick.get(c.id)) || null;
const sayIn = (cid, root = document) => [...root.querySelectorAll('.say')].find(e => e._cid === cid);

/* 现在按下去会交什么：[按钮上的字, 要交的选项]；null = 没什么可交 */
function sayPlan(c) {
  const text = ND.get(c.id).trim(), x = pickOf(c), sel = c.multi ? [...(S.multi.get(c.id) || [])] : [];
  if (sel.length) return text ? [`${sel.length} 项连话一起交`, sel] : null;   // 没写话的多选用「确定」
  if (x) return x.style === 'bad' ? [text ? '提交意见' : '先写哪里要改', [x.id]] : [text ? '一起交' : '就选它', [x.id]];
  return text ? ['只交这段话', ['note']] : null;
}
const sayHint = c => innerWidth <= 760 ? '想说别的？直接写' : c.note_hint || '想说别的？直接写，写什么交什么';
function sayEl(c, ctx) {
  const ta = h('textarea', { class: 'say-t', rows: 1, enterkeyhint: 'send', 'aria-label': '想说别的，直接写', placeholder: sayHint(c) });
  ta.value = ND.get(c.id);
  const el = h('div', { class: 'say' },
    h('button', { class: 'chat c-talk', type: 'button', title: '切到推这张卡的 Claude 会话，在那里说，这些卡从这里清掉（按 C）；卡片弹出后你已经在对话里说过就不再提醒', onclick: () => toChat(cur(), ctx) }),
    h('div', { class: 'say-b', onclick: e => { if (e.target === e.currentTarget) ta.focus(); } },
      h('button', { class: 'say-x', type: 'button', title: '去掉这个选项，只交写的话', hidden: true, onclick: () => { S.pick.delete(c.id); refreshActs(cur(), ctx); ta.focus(); } }),
      ta,
      micBtn(t => sayHear(c.id, t), '直接说：按住说话，松开变成文字'),
      h('button', { class: 'tx say-only', type: 'button', hidden: true, title: '只交选项，这段话不带', onclick: () => { const x = pickOf(c); if (x && open1(cur(), true)) { ND.set(c.id, ''); ta.value = ''; submit(cur(), [x.id], ctx, '', true); } } }, '只选，不带话'),
      h('button', { class: 'b go say-go', type: 'button', hidden: true, onclick: () => sayGo(cur(), ctx) })));
  function cur() { return S.byId.get(c.id) || c; }
  el._cid = c.id; el._ta = ta;
  ta.addEventListener('input', () => { ND.set(c.id, ta.value); paintSay(el, cur(), ctx); });
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sayGo(cur(), ctx); }
    else if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); if (S.pick.delete(c.id)) refreshActs(cur(), ctx); else ta.blur(); }
  });
  return el;
}
/* 照现在的状态把输入框这一行画对；只改字和显隐，不重建，光标和正在拼的拼音都不受影响 */
function paintSay(el, c, ctx) {
  if (!el) return;
  const ta = el._ta, text = ND.get(c.id), x = pickOf(c), plan = sayPlan(c), n = chatGroup(c).length;
  if (ta.value !== text) ta.value = text;
  $('.c-talk', el).replaceChildren(h('i', { class: 'ci ci-talk' }), h('span', { class: 'lbl-l' }, n > 1 ? `这 ${n} 张在对话里说` : '在对话里说'), h('span', { class: 'lbl-s' }, n > 1 ? `对话 ${n}` : '对话'));
  const chip = $('.say-x', el); chip.hidden = !x;
  if (x) chip.replaceChildren(h('span', null, '选了「', hl(x.label), '」'), h('i', { 'aria-hidden': 'true' }, '×'));
  $('.say-only', el).hidden = !(x && x.style !== 'bad' && text.trim());
  const go = $('.say-go', el); go.hidden = !plan;
  if (plan) { go.textContent = plan[0]; go.disabled = plan[0] === '先写哪里要改'; }
  ta.placeholder = x ? (x.style === 'bad' ? '哪里要改？改成什么样' : '再补一句，写完按回车') : sayHint(c);
  el.classList.toggle('has', !!(plan || text.trim())); el.classList.toggle('ask', !!x);
  el.parentElement?.classList.toggle('saying', c.multi && !!text.trim());  // 多选写着话：只留输入框里这一个按钮，「确定」先收起来
  ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 132) + 'px';
}
function sayGo(c, ctx) {
  const plan = sayPlan(c), text = ND.get(c.id).trim(), el = sayIn(c.id);
  if (!plan || (!text && pickOf(c)?.style === 'bad')) return el?._ta.focus();
  submit(c, plan[1], ctx, text, true);
}
/* 把选项放进输入框（不提交）。写着话点了选项、点「要改」、按 Shift + 数字、「补一句」都走这里 */
function sayPick(c, oid, ctx, type) {
  if (c.status !== 'pending') return;
  S.pick.set(c.id, oid); if (ctx) S.cur[ctx.key] = c.id;
  S.lock.set(c.id, performance.now() + 350);   // 连点两下的第二下不算「再点一次」
  refreshActs(c, ctx);
  const el = sayIn(c.id); if (!el) return;
  if (type) sayFocus(c.id); else if (hover) $('.say-go', el).focus({ preventScroll: true });
}
/* 正在另一张卡的输入框里写着 */
const sayBusy = cid => { const e = document.activeElement?.closest?.('.say'); return !!e && e._cid !== cid && !!ND.get(e._cid).trim(); };
function sayFocus(cid) {
  const ta = sayIn(cid)?._ta; if (!ta) return;
  setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 30);
}
/* 说出来的字接在已经写的后面。电脑上顺手把光标放进去好按回车；手机上不弹键盘，免得挡住刚填的字 */
async function sayHear(cid, t) {
  const c = S.byId.get(cid);
  if (!c || c.status !== 'pending') {
    const done = await navigator.clipboard?.writeText(t).then(() => true, () => false);
    return done ? toast(`这张已经定了，刚说的已复制：「${ell(t, 30)}」`) : toast(`这张已经定了。刚说的是：「${t}」`, null, '', 60000);
  }
  ND.set(cid, voText(ND.get(cid), t));
  const el = sayIn(cid); if (!el) return toast('已记在这张卡的输入框里');
  paintSay(el, c); el._ta.classList.remove('flash'); void el._ta.offsetWidth; el._ta.classList.add('flash');
  if (hover) sayFocus(cid);
  toast('已填进输入框，看一眼再交');
}
/* 点完选项才想起要补一句：撤回刚才那次，选项留在输入框里，写完一起交 */
async function sayMore(c, choice, ctx, it) {
  $('#toast').hidden = true;
  S.pick.set(c.id, choice); if (ctx) S.cur[ctx.key] = c.id;
  const job = undoAll([[c.id, it.key]], '写完按回车，和刚才选的一起交');
  sayFocus(c.id);
  await job;
}
