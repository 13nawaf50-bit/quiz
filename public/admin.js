'use strict';
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let KEY = sessionStorage.getItem('adm') || '';
const A = { cats: [], cat: null, qs: [], search: '', edit: null, msg: '' };
function toast(t, k = 'good') { const e = document.createElement('div'); e.className = 'toast ' + k; e.textContent = t; $('#toasts').appendChild(e); setTimeout(() => e.remove(), 3000); }
async function call(method, path, body) {
  const r = await fetch('/api/admin' + path, { method, headers: { 'x-admin-key': KEY, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { KEY = ''; sessionStorage.removeItem('adm'); draw(); throw new Error('كلمة المرور غير صحيحة'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'خطأ');
  return j;
}
const run = async (fn) => { try { await fn(); } catch (e) { toast(e.message, 'bad'); } };
async function loadCats() { A.cats = await call('GET', '/categories'); if (A.cat && !A.cats.some((c) => c.id === A.cat)) A.cat = null; draw(); }
async function loadQs() { A.qs = A.cat ? await call('GET', `/questions?category=${A.cat}&q=${encodeURIComponent(A.search)}`) : []; draw(); }
function draw() {
  const root = $('#root');
  if (!KEY) {
    root.innerHTML = `<div class="card stack" style="max-width:380px;margin:10vh auto"><h2>إدارة بنك الأسئلة</h2><input id="pw" type="password" placeholder="كلمة مرور المشرف"><button class="btn" id="login">دخول</button><a class="mut sm" href="/">العودة للعبة</a></div>`;
    $('#login').onclick = () => run(async () => { KEY = $('#pw').value; await call('GET', '/ping'); sessionStorage.setItem('adm', KEY); await loadCats(); });
    $('#pw').onkeydown = (e) => { if (e.key === 'Enter') $('#login').click(); };
    return;
  }
  const c = A.cats.find((x) => x.id === A.cat);
  root.innerHTML = `<div class="row sb"><h2 style="margin:0">إدارة بنك الأسئلة</h2><div class="row"><a class="btn sm ghost" href="/">اللعبة</a><a class="btn sm ghost" id="exp">تصدير JSON</a><label class="btn sm ghost" style="cursor:pointer">استيراد<input type="file" id="imp" accept="application/json" hidden></label></div></div>
  <div class="two"><div class="card"><h2>التصنيفات (${A.cats.length})</h2>
    <div class="row" style="margin-bottom:8px"><input id="nn" placeholder="اسم تصنيف جديد" style="flex:1"><input id="ni" placeholder="🎲" style="width:70px"><button class="btn sm" id="addc">إضافة</button></div>
    <div class="cl">${A.cats.map((x) => { const ok = x.counts[200] >= 2 && x.counts[400] >= 2 && x.counts[600] >= 2; return `<button data-c="${x.id}" aria-pressed="${A.cat === x.id}"><span>${esc(x.icon)} ${esc(x.name)}${x.active ? '' : ' <span class="pill">مخفي</span>'}</span><span class="pill ${ok ? '' : 'g'}">${x.counts[200]}/${x.counts[400]}/${x.counts[600]}</span></button>`; }).join('')}</div></div>
  <div class="card">${c ? `<div class="row sb"><h2 style="margin:0">${esc(c.icon)} ${esc(c.name)}</h2><div class="row"><button class="btn xs ghost" id="rn">تعديل</button><button class="btn xs ghost" id="tg">${c.active ? 'إخفاء' : 'إظهار'}</button><button class="btn xs bad" id="dc">حذف</button></div></div>
    <div class="card" style="margin:10px 0"><div class="stack"><textarea id="qt" placeholder="نص السؤال">${esc(A.edit ? A.edit.text : '')}</textarea><div class="row"><input id="qa" placeholder="الإجابة" style="flex:1" value="${esc(A.edit ? A.edit.answer : '')}"><select id="qp" style="width:110px">${[200, 400, 600].map((p) => `<option ${A.edit && A.edit.points === p ? 'selected' : ''}>${p}</option>`).join('')}</select></div>
    <div class="row"><button class="btn grow" id="saveq">${A.edit ? 'حفظ التعديل' : 'إضافة سؤال'}</button>${A.edit ? '<button class="btn ghost" id="cx">إلغاء</button>' : ''}</div></div></div>
    <input id="sq" type="search" placeholder="بحث في الأسئلة" value="${esc(A.search)}" style="margin-bottom:8px">
    <div class="stack">${A.qs.map((q) => `<div class="qrow ${q.active ? '' : 'off'}"><div class="row"><span class="pill g">${q.points}</span><span class="t grow">${esc(q.text)}</span></div><div class="mut">الإجابة: ${esc(q.answer)}</div><div class="row"><button class="btn xs ghost" data-e="${q.id}">تعديل</button><button class="btn xs ghost" data-t="${q.id}">${q.active ? 'تعطيل' : 'تفعيل'}</button><button class="btn xs bad" data-d="${q.id}">حذف</button></div></div>`).join('') || '<div class="empty">لا أسئلة</div>'}</div>` : '<div class="empty">اختر تصنيفاً</div>'}</div></div>`;
  root.querySelectorAll('[data-c]').forEach((b) => b.onclick = () => { A.cat = Number(b.dataset.c); A.edit = null; A.search = ''; run(loadQs); });
  $('#addc').onclick = () => run(async () => { const r = await call('POST', '/categories', { name: $('#nn').value, icon: $('#ni').value }); A.cat = r.id; await loadCats(); await loadQs(); });
  $('#exp').onclick = () => run(async () => { const r = await fetch('/api/admin/export', { headers: { 'x-admin-key': KEY } }); const u = URL.createObjectURL(await r.blob()); const a = document.createElement('a'); a.href = u; a.download = 'question-bank.json'; a.click(); });
  $('#imp').onchange = (e) => run(async () => { const f = e.target.files[0]; if (!f) return; const r = await call('POST', '/import', JSON.parse(await f.text())); toast(`أُضيف ${r.addedQuestions} سؤال و${r.addedCategories} تصنيف`); await loadCats(); await loadQs(); });
  if (!c) return;
  $('#rn').onclick = () => { const n = prompt('اسم التصنيف', c.name); if (n) run(async () => { await call('PUT', '/categories/' + c.id, { name: n }); await loadCats(); }); };
  $('#tg').onclick = () => run(async () => { await call('PUT', '/categories/' + c.id, { active: !c.active }); await loadCats(); });
  $('#dc').onclick = () => { if (confirm('حذف التصنيف وكل أسئلته؟')) run(async () => { await call('DELETE', '/categories/' + c.id); A.cat = null; await loadCats(); }); };
  $('#saveq').onclick = () => run(async () => {
    const b = { points: Number($('#qp').value), text: $('#qt').value, answer: $('#qa').value };
    if (A.edit) await call('PUT', '/questions/' + A.edit.id, b); else await call('POST', '/questions', { ...b, category_id: A.cat });
    A.edit = null; toast('تم الحفظ'); await loadQs(); await loadCats();
  });
  if ($('#cx')) $('#cx').onclick = () => { A.edit = null; draw(); };
  let st; $('#sq').oninput = (e) => { A.search = e.target.value; clearTimeout(st); st = setTimeout(() => run(async () => { await loadQs(); const s = $('#sq'); s.focus(); s.setSelectionRange(s.value.length, s.value.length); }), 300); };
  root.querySelectorAll('[data-e]').forEach((b) => b.onclick = () => { A.edit = A.qs.find((q) => q.id === Number(b.dataset.e)); draw(); window.scrollTo(0, 0); });
  root.querySelectorAll('[data-t]').forEach((b) => b.onclick = () => run(async () => { const q = A.qs.find((x) => x.id === Number(b.dataset.t)); await call('PUT', '/questions/' + q.id, { active: !q.active }); await loadQs(); await loadCats(); }));
  root.querySelectorAll('[data-d]').forEach((b) => b.onclick = () => { if (confirm('حذف السؤال؟')) run(async () => { await call('DELETE', '/questions/' + b.dataset.d); await loadQs(); await loadCats(); }); });
}
if (KEY) run(loadCats); else draw();
