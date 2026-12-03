/* البناء المنهجي — personal LMS. Vanilla JS, no build step. */
(() => {
  'use strict';
  const C = window.CURRICULUM;
  const $ = (s, r = document) => r.querySelector(s);
  const main = $('#main');

  // ---------------------------------------------------------------- data index
  const courseById = Object.fromEntries(C.courses.map((c) => [c.id, c]));
  const stageByN = Object.fromEntries(C.stages.map((s) => [s.n, s]));
  const lessons = Object.values(C.lessons).sort((a, b) => a.id.localeCompare(b.id));
  const majlisById = Object.fromEntries(C.majalis.map((m) => [m.id, m]));
  const examById = Object.fromEntries(C.exams.map((e) => [e.id, e]));
  const lessonNo = {}; // lesson id -> number inside its course
  C.courses.forEach((c) => c.lessons.forEach((id, i) => (lessonNo[id] = i + 1)));
  const studyDays = C.days.filter((d) => !d.rest && d.lessons.length);

  // ---------------------------------------------------------------- dates
  const fmtG = new Intl.DateTimeFormat('ar-u-nu-latn', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const fmtGs = new Intl.DateTimeFormat('ar-u-nu-latn', { day: 'numeric', month: 'short' });
  let fmtH;
  try { fmtH = new Intl.DateTimeFormat('ar-SA-u-ca-islamic-umalqura-nu-latn', { day: 'numeric', month: 'long' }); } catch { fmtH = null; }
  const toDate = (iso) => new Date(iso + 'T12:00:00');
  const gShort = (iso) => fmtGs.format(toDate(iso));
  const hijri = (iso) => (fmtH ? fmtH.format(toDate(iso)).replace(/\s*هـ$/, '') : '');
  const localISO = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const clock = (s) => { s = Math.floor(s || 0); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };

  // ---------------------------------------------------------------- store & sync
  const KEY = 'binaa-lms-v1';
  const emptyState = () => ({ v: 1, items: {}, settings: { madhhab: '', speed: 1, u: 0 }, u: 0 });
  let state;
  try { state = JSON.parse(localStorage.getItem(KEY)) || emptyState(); } catch { state = emptyState(); }
  state.items ||= {}; state.settings ||= { speed: 1, u: 0 };

  function mergeState(a, b) {
    a = a || emptyState(); b = b || emptyState();
    const items = { ...(a.items || {}) };
    for (const [id, it] of Object.entries(b.items || {})) if (!items[id] || (it.u || 0) >= (items[id].u || 0)) items[id] = it;
    const sa = a.settings || {}, sb = b.settings || {};
    return { v: 1, items, settings: { ...sa, ...((sb.u || 0) > (sa.u || 0) ? sb : {}) }, u: Math.max(a.u || 0, b.u || 0) };
  }
  const item = (id) => state.items[id] || {};
  function persist() { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {} }
  function setItem(id, patch, { quiet = false } = {}) {
    state.items[id] = { ...item(id), ...patch, u: Date.now() };
    state.u = Date.now(); persist(); scheduleSync(quiet ? 8000 : 1200);
  }
  function setSetting(k, v) { state.settings = { ...state.settings, [k]: v, u: Date.now() }; state.u = Date.now(); persist(); scheduleSync(800); }

  // Private link (server started with LINKS=1): the link …/#k=<key> is the person's key. It is kept per device in its own
  // localStorage entry (the progress key and shape are unchanged) and sent as a header; it never reaches server logs.
  const LKEY = 'binaa-lms-key';
  const link = { enabled: false, key: '', prev: '', error: '', fresh: false, shown: false };
  try { link.key = localStorage.getItem(LKEY) || ''; link.prev = localStorage.getItem(LKEY + '-prev') || ''; } catch {}
  {
    const m = /^#k=([A-Za-z0-9_-]{43})$/.exec(location.hash);
    if (m) {
      history.replaceState(null, '', location.pathname + location.search + '#/');
      try { BinaaUI.set({ linkSaved: m[1].slice(-6) }); } catch {}  // opened from a saved link: it is kept somewhere
      if (m[1] !== link.key) {
        if (link.key && !link.prev) link.prev = link.key;  // remembered until its progress is handed back (survives reloads)
        link.key = m[1]; link.fresh = true;
        try { localStorage.setItem(LKEY, m[1]); if (link.prev) localStorage.setItem(LKEY + '-prev', link.prev); } catch {}
      }
    }
  }
  const linkUrl = (k = link.key) => `${location.origin}${location.pathname}#k=${k}`;
  const keyHeader = (k = link.key) => (k ? { 'x-binaa-key': k } : {});
  // a shared/hosted build (SHARE_BUILD=1) does not carry the group export: its files stay in the group, named only
  const srv = { share: false };
  const groupOnly = (p) => srv.share && /^group-export\//.test(p || '');
  function setLinkKey(k) { link.key = k; link.error = ''; try { k ? localStorage.setItem(LKEY, k) : localStorage.removeItem(LKEY); } catch {} }

  const sync = { mode: 'checking', status: 'busy', at: 0, timer: 0 };
  function renderSync() {
    const labels = {
      checking: 'جارٍ التحقق من الخادم…',
      local: 'محفوظ على هذا الجهاز فقط',
      nolink: link.error === 'unknown-link' ? 'الرابط الخاص لم يعد صالحًا — محفوظ على هذا الجهاز' : 'محفوظ على هذا الجهاز فقط — أنشئ رابطك الخاص من الإعدادات',
      server: sync.status === 'ok' ? `متزامن${sync.at ? ' · ' + new Date(sync.at).toLocaleTimeString('ar-u-nu-latn', { hour: '2-digit', minute: '2-digit' }) : ''}` : sync.status === 'busy' ? 'جارٍ الحفظ…' : 'تعذّر الحفظ على الخادم — محفوظ محليًا',
      auth: 'يلزم رمز الدخول',
    };
    const s = sync.mode === 'local' ? 'ok' : sync.mode === 'nolink' ? (link.error ? 'err' : 'ok') : sync.status;
    $('#sync').textContent = labels[sync.mode];
    $('#sync').dataset.s = s; $('#syncDot').dataset.s = s; $('#syncDot').title = labels[sync.mode];
  }
  async function api(method, body) {
    const r = await fetch('api/state', { method, headers: { 'content-type': 'application/json', ...keyHeader() }, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    if (r.status === 401) { sync.mode = 'auth'; throw new Error('auth'); }
    if (r.status === 403) {
      const e = (await r.json().catch(() => ({}))).error;
      if (e === 'no-link' || e === 'unknown-link') { sync.mode = 'nolink'; link.error = e === 'unknown-link' ? e : ''; throw new Error(e); }
    }
    if (!r.ok) throw new Error('http ' + r.status);
    return r.json();
  }
  // This device opened a different link than the one it held. If the old link still exists, its progress is saved
  // to it and this device starts clean with the new one (a shared device never mixes two people). If the old link
  // was replaced or deleted, this device's progress joins the new link (same person, new link).
  async function switchLink() {
    const prev = link.prev;
    const r = await fetch('api/state', { method: 'PUT', headers: { 'content-type': 'application/json', ...keyHeader(prev) }, body: JSON.stringify(state), credentials: 'same-origin' });
    if (!r.ok && r.status !== 403) throw new Error('switch ' + r.status);  // busy/offline: try again on the next sync
    link.prev = ''; try { localStorage.removeItem(LKEY + '-prev'); } catch {}
    if (r.ok) { state = emptyState(); persist(); toast('فُتح رابط آخر على هذا الجهاز؛ حُفظ تقدّم الرابط السابق عليه.'); }
  }
  // the site's own domain (server CANONICAL_HOST): a visitor on another address (e.g. the old …replit.app) is moved there
  // with their private link in the hash — browsers keep localStorage per address, so a server redirect would lose it.
  // Only when the new address answers, and only once this device's progress has been saved to the server.
  async function moveHost(host) {
    if (!host || location.host === host || /^(localhost|127\.|\[::1\])/.test(location.host) || !/^[a-z0-9.-]+$/i.test(host)) return;
    if (link.key && !(sync.mode === 'server' && sync.status === 'ok')) return setTimeout(() => moveHost(host), 5000);
    try { await fetch(`https://${host}/api/ping`, { mode: 'no-cors', cache: 'no-store' }); } catch { return; }  // not reachable yet: stay
    location.replace(`https://${host}/${link.key ? '#k=' + link.key : '#/'}`);
  }
  async function pull() {
    try {
      const ping = await fetch('api/ping', { credentials: 'same-origin' });
      if (!ping.ok || !(ping.headers.get('content-type') || '').includes('json')) throw new Error('no server');
      const info = await ping.json();
      link.enabled = !!info.links; srv.share = !!info.share; srv.cal = info.cal || ''; srv.reminders = !!info.reminders;
      if (info.canonical) setTimeout(() => moveHost(info.canonical), 2500);
      if (link.enabled && !link.key) {
        sync.mode = 'nolink'; sync.status = 'ok'; renderSync();
        if (['', '#/', '#/settings', '#/mylink'].includes(location.hash)) { route.keepScroll = true; route(); } else renderNav();
        return;
      }
      if (link.enabled && link.prev) await switchLink();
      const hadLocal = link.fresh && Object.keys(state.items).length > 0;
      sync.mode = 'server';
      const remote = await api('GET');
      state = mergeState(state, remote); persist();
      await push();
      if (hadLocal && sync.mode === 'server') toast('ضُمّ تقدّم هذا الجهاز إلى رابطك الخاص.');
      link.fresh = false;
      route.keepScroll = true; route();
    } catch (e) {
      if (sync.mode === 'nolink') { if (['', '#/', '#/settings', '#/mylink'].includes(location.hash)) { route.keepScroll = true; route(); } else renderNav(); }
      else if (sync.mode !== 'auth') sync.mode = 'local';
      sync.status = 'ok';
    }
    renderSync();
  }
  async function push() {
    if (sync.mode !== 'server') return;
    sync.status = 'busy'; renderSync();
    try {
      const merged = await api('PUT', state);
      // keep anything typed while the request was in flight
      state = mergeState(merged, state); persist();
      sync.status = 'ok'; sync.at = Date.now();
    } catch { sync.status = 'err'; }
    renderSync();
  }
  function scheduleSync(ms) { clearTimeout(sync.timer); sync.timer = setTimeout(push, ms); }
  window.addEventListener('focus', () => sync.mode === 'server' && pull());
  document.addEventListener('visibilitychange', () => { if (document.hidden) push(); });

  // ---------------------------------------------------------------- progress helpers
  const isDone = (id) => !!item(id).done;
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  const plural = (n) => (n === 1 ? 'درس واحد' : n === 2 ? 'درسان' : n <= 10 ? `${n} دروس` : `${n} درسًا`);
  const stageCourses = (n) => [...new Set(lessons.filter((l) => l.stage === n).map((l) => l.course))].map((id) => courseById[id]);
  function courseProgress(c) { const d = c.lessons.filter(isDone).length; return { done: d, total: c.lessons.length, pct: pct(d, c.lessons.length) }; }
  function stageProgress(n) {
    const ids = lessons.filter((l) => l.stage === n).map((l) => l.id);
    const d = ids.filter(isDone).length; return { done: d, total: ids.length, pct: pct(d, ids.length) };
  }
  function overall() { const d = lessons.filter((l) => isDone(l.id)).length; return { done: d, total: lessons.length, pct: pct(d, lessons.length) }; }
  function streak() {
    const days = new Set(Object.values(state.items).filter((i) => i.done && i.doneAt).map((i) => localISO(new Date(i.doneAt))));
    let n = 0; const d = new Date();
    if (!days.has(localISO(d))) d.setDate(d.getDate() - 1);
    while (days.has(localISO(d))) { n++; d.setDate(d.getDate() - 1); }
    return n;
  }
  function doneThisWeek() {
    const since = Date.now() - 7 * 864e5;
    return Object.values(state.items).filter((i) => i.done && (i.doneAt || 0) >= since).length;
  }
  const nextDay = () => studyDays.find((d) => d.lessons.some((id) => !isDone(id)));

  // ---------------------------------------------------------------- «مساري»: personal study plan (state.settings.plan, synced)
  // plan = {from:'YYYY-MM-DD', pace:'cohort'|'perday'|'target', perDay, target, rest:[weekday]} — null = follow the cohort dates.
  // Always the official order; lessons finished before `from` are not rescheduled (so "replan from today" just moves `from`).
  const WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
  const OFFICIAL_REST = 5; // the channel's «استدراك وراحة» day is Friday
  const addDays = (iso, n) => { const d = toDate(iso); d.setDate(d.getDate() + n); return localISO(d); };
  const doneBefore = (id, from) => { const it = item(id); return !!(it.done && it.doneAt && localISO(new Date(it.doneAt)) < from); };
  function computePlan(p = state.settings.plan) {
    if (!p || !p.from) return null;
    const rest = new Set(Array.isArray(p.rest) ? p.rest : [OFFICIAL_REST]);
    if (rest.size >= 7) rest.clear();
    const isStudy = (iso) => !rest.has(toDate(iso).getDay());
    const days = studyDays.map((d) => d.lessons.filter((id) => !doneBefore(id, p.from))).filter((ls) => ls.length);
    const flat = days.flat();
    let perDay = 0;
    if (p.pace === 'perday') perDay = Math.max(1, Number(p.perDay) || 1);
    if (p.pace === 'target' && p.target > p.from) {
      let n = 0; for (let d = p.from; d <= p.target; d = addDays(d, 1)) if (isStudy(d)) n++;
      perDay = Math.max(1, Math.ceil(flat.length / Math.max(1, n)));
    }
    const at = {};
    if (!perDay) {
      // the cohort's own calendar (rest days, exam weeks and breaks included), shifted to start on `from`
      const first = flat.length ? C.lessons[flat[0]].date : p.from;
      const shift = Math.round((toDate(p.from) - toDate(first)) / 864e5);
      flat.forEach((id) => (at[id] = addDays(C.lessons[id].date, shift)));
    } else {
      let d = p.from; while (!isStudy(d)) d = addDays(d, 1);
      const step = () => { d = addDays(d, 1); while (!isStudy(d)) d = addDays(d, 1); };
      flat.forEach((id, i) => { at[id] = d; if ((i + 1) % perDay === 0 && i + 1 < flat.length) step(); });
    }
    const end = flat.length ? at[flat[flat.length - 1]] : p.from;
    const stageEnd = {}; lessons.forEach((l) => { if (at[l.id] && (!stageEnd[l.stage] || at[l.id] > stageEnd[l.stage])) stageEnd[l.stage] = at[l.id]; });
    // an exam covers the stage lessons the cohort had before it; warn if the plan reaches them after the exam date
    const now = localISO();
    const warnings = C.exams.filter((e) => e.date >= now).map((e) => {
      const last = lessons.filter((l) => l.stage === e.stage && l.date <= e.date && at[l.id]).map((l) => at[l.id]).sort().pop();
      return last && last > e.date ? { exam: e, last } : null;
    }).filter(Boolean);
    return { p, at, end, perDay, count: flat.length, stageEnd, warnings };
  }
  let PL = null; // current plan, recomputed on every route()
  const myDate = (id) => (PL ? PL.at[id] : null);
  function toggleDone(id, val) {
    const v = val ?? !isDone(id);
    setItem(id, { done: v, doneAt: v ? Date.now() : null }); remSyncSoon();
    return v;
  }

  // ---------------------------------------------------------------- tiny DOM helpers
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const html = (strings, ...vals) => strings.reduce((o, s, i) => o + s + (i < vals.length ? (Array.isArray(vals[i]) ? vals[i].join('') : vals[i] ?? '') : ''), '');
  const bar = (p, done) => `<div class="bar${done ? ' done' : ''}"><i style="width:${p}%"></i></div>`;
  function toast(msg, link) {
    const t = $('#toast');
    t.innerHTML = esc(msg) + (link ? ` <a href="${link.href}">${esc(link.label)}</a>` : '');
    t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 4200);
  }
  function mediaIcons(l) {
    const t = new Set((l.media || []).map((m) => m.type));
    if (l.tracks) t.add('youtube');
    const out = [];
    if (t.has('youtube')) out.push('<span title="فيديو">▶</span>');
    if (t.has('drive')) out.push('<span title="كتاب / ملف">📖</span>');
    if (l.audio && l.audio.length) out.push('<span title="صوتية">🎧</span>');
    else if (window.AUDIOBOOKS && window.AUDIOBOOKS.lessons[l.id]) out.push('<span title="الكتاب مسموعًا" data-abi>🎧</span>');
    if (item(l.id).note) out.push('<span title="لديك ملاحظات">✎</span>');
    if (item(l.id).review) out.push('<span title="للمراجعة">★</span>');
    return `<span class="icons" data-lid="${esc(l.id)}">${out.join('')}</span>`;
  }
  const lessonTitle = (l) => `${courseById[l.course].title}`;
  const lessonSub = (l) => l.portion || `الدرس ${lessonNo[l.id]}`;
  // two dates per lesson: the cohort's (official channel) and, with a plan, mine
  function dateMeta(l, showDate) {
    const my = myDate(l.id); const today = localISO();
    const late = my && !isDone(l.id) && my < today ? ' <span class="chip warn-chip">متأخر عن خطتك</span>' : '';
    if (my) return `موعدي ${gShort(my)} · <span title="تاريخ نشره في القناة الرسمية">الدفعة ${gShort(l.date)}</span>${late}`;
    return showDate ? `${gShort(l.date)} · ${hijri(l.date)}` : '';
  }
  function lessonRow(l, { showCourse = true, showDate = true } = {}) {
    const d = isDone(l.id);
    return `<div class="li${d ? ' is-done' : ''}">
      <button class="check${d ? ' on' : ''}" data-done="${l.id}" aria-label="تم">✓</button>
      <div><a class="title" href="#/lesson/${l.id}">${esc(showCourse ? lessonTitle(l) : lessonSub(l))}</a>
        <div class="meta">${showCourse ? esc(lessonSub(l)) + ' · ' : ''}${dateMeta(l, showDate)}</div></div>
      ${mediaIcons(l)}</div>`;
  }

  // ---------------------------------------------------------------- nav
  function renderNav() {
    const r = location.hash || '#/';
    const a = (href, ico, label, extra = '', cls = '') => `<a href="${href}" class="${cls}${r === href || (href !== '#/' && r.startsWith(href + '/')) ? ' active' : ''}"><span class="ico">${ico}</span>${label}${extra}</a>`;
    $('#nav').innerHTML = [
      a('#/', '◉', 'اليوم'),
      a('#/plan', '⌁', 'مساري'),
      a('#/guide', '📘', 'دليل الدراسة'),
      ...C.stages.map((s) => a(`#/stage/${s.n}`, String(s.n), s.title, `<span class="pct num">${stageProgress(s.n).pct}%</span>`)),
      '<div class="sep"></div>',
      a('#/majalis', '◎', 'المجالس والمراجعات'),
      a('#/enrich', '؟', 'أسئلة وإرشادات'),
      a('#/hifz', '۞', 'ورد الحفظ'),
      a('#/review', '★', 'للمراجعة'),
      a('#/notebook', '✎', 'دفتري'),
      a('#/resources', '❖', 'الموارد'),
      a('#/settings', '⚙', 'الإعدادات'),
      ...(link.enabled ? [a('#/mylink', '🔑', 'رابطي الخاص', link.key && !link.error && !linkSaved() ? '<span class="pct" title="لم تحفظه بعد">!</span>' : '')] : []),
      a('#/share', '📣', 'انشر المنصة'),
      a('#/help', '🧭', 'استخدام المنصة'),
      a('#/about', 'ℹ', 'عن البرنامج'),
      a('#/feedback', '✉', 'راسل المطوّر'),
    ].join('');
    const nd = nextDay();
    const curStage = nd ? nd.stage : C.stages[C.stages.length - 1].n;
    const on = (test) => (test ? ' class="on" aria-current="page"' : '');
    $('#tabbar').innerHTML = [
      `<a href="#/"${on(r === '#/' || r === '')}><span class="ico">◉</span>اليوم</a>`,
      `<a href="#/stage/${curStage}"${on(/^#\/(stage|course|lesson)\//.test(r))}><span class="ico">▤</span>المراحل</a>`,
      `<a href="#/majalis"${on(/^#\/majal|^#\/majlis/.test(r))}><span class="ico">◎</span>المجالس</a>`,
      `<a href="#/notebook"${on(r === '#/notebook')}><span class="ico">✎</span>دفتري</a>`,
      `<button type="button" data-more aria-controls="side"><span class="ico">☰</span>المزيد</button>`,
    ].join('');
  }

  // ---------------------------------------------------------------- enrichment (B5): lazy, approved items only
  // Arabic search key — same rules as tools/enrich/common.py norm_ar (search only, never for display)
  const normAr = (s) => String(s || '').normalize('NFKC').replace(/[ؐ-ًؚ-ٰٟۖ-ۭـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').replace(/[_\-]/g, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
  let enrichP = null;
  function loadEnrich() {
    if (window.ENRICH) return Promise.resolve(window.ENRICH);
    enrichP ||= new Promise((res) => {
      const s = document.createElement('script'); s.src = 'enrichment.js';
      s.onload = () => res(window.ENRICH || null); s.onerror = () => res(null); document.head.append(s);
    });
    return enrichP;
  }
  const lazy = {};
  function loadData(src, name) {
    if (window[name]) return Promise.resolve(window[name]);
    lazy[src] ||= new Promise((res) => { const s = document.createElement('script'); s.src = src; s.onload = () => res(window[name] || null); s.onerror = () => res(null); document.head.append(s); });
    return lazy[src];
  }
  const courseByTitle = Object.fromEntries(C.courses.map((c) => [c.title, c]));
  const MAD = { 'الحنفي': /حنف|احناف/, 'المالكي': /مالك/, 'الشافعي': /شافع/, 'الحنبلي': /حنبل|حنابله/ };
  function itemMadhahib(it) {
    const t = normAr(it.title + ' ' + it.body + ' ' + (it.links || []).map((l) => l.label).join(' '));
    return Object.keys(MAD).filter((m) => MAD[m].test(t));
  }
  // hide items that only concern other madhahib than the student's (all shown when none is chosen)
  const otherMadhhab = (it) => { const my = state.settings.madhhab; if (!my) return false; const ms = itemMadhahib(it); return ms.length > 0 && !ms.includes(my); };
  const KIND_AR = { resource: 'مصدر', faq: 'سؤال', tip: 'نصيحة', summary: 'ملخص', correction: 'تصويب', announcement: 'إعلان', schedule_change: 'تغيير في الخطة' };
  const CARD_AR = { book: 'الكتاب', lectures: 'محاضرات', transcripts: 'تفريغات', summaries: 'ملخصات', mindmaps: 'تشجير', questions: 'أسئلة', audio: 'صوتيات', video: 'فيديو', notes: 'تدوين', other: 'مواد' };
  function fileHref(f) { return f.path && !groupOnly(f.path) ? encodeURI(f.path) : ''; }
  function enrichItem(it, { open = false } = {}) {
    const badge = it.from === 'إشراف' ? '<span class="chip teal">من الإشراف</span>' : '<span class="chip">من مشاركات الطلاب</span>';
    const share = it.share_count > 1 ? `<span class="chip gold" title="عدد مرات المشاركة في المجموعة">تكرر ${it.share_count}×</span>` : '';
    const links = (it.links || []).map((l) => `<a class="elink" href="${esc(l.url.startsWith('http') ? l.url : 'https://' + l.url)}" target="_blank" rel="noopener">🔗 ${esc(l.label)}</a>`).join('');
    const files = (it.files || []).map((f) => fileHref(f) ? `<a class="elink" href="${esc(fileHref(f))}" target="_blank" rel="noopener">📎 ${esc(f.name)}</a>` : `<span class="elink"${groupOnly(f.path) ? ' title="الملف متاح في مجموعة البرنامج"' : ''}>📎 ${esc(f.name)}</span>`).join('');
    const res = it.resource && !it.links?.length && it.resource.url ? `<a class="elink" href="${esc(it.resource.url)}" target="_blank" rel="noopener">🔗 رابط</a>` : '';
    const src = (it.sources || []).slice(0, 3).map((s) => `<a href="${esc(s.link)}" target="_blank" rel="noopener" title="يفتح لأعضاء المجموعة فقط">${s.admin ? 'الإشراف' : 'طالب'} · ${esc(s.topic)} · ${s.date}</a>`).join(' · ');
    const kind = it.card_type ? CARD_AR[it.card_type] || 'مصدر' : KIND_AR[it.kind] || '';
    if (it.kind === 'faq') {
      const [q, ...rest] = String(it.body).split(/الجواب\s*:?/);
      const a = rest.join('الجواب:').replace(/^\s*الإشراف\s*:?\s*/, '');
      return `<details class="efaq"${open ? ' open' : ''}><summary><b>${esc(it.title)}</b></summary>
        ${a ? `<p class="reading muted">${esc(q.replace(/^\s*(السؤال|سؤال)\s*:?\s*/, ''))}</p><p class="reading">${esc(a)}</p>` : `<p class="reading">${esc(it.body)}</p>`}
        <div class="esrc">${badge} ${src}</div></details>`;
    }
    return `<div class="ecard"><div class="row spread"><b>${esc(it.title)}</b><span class="row" style="gap:6px"><span class="chip">${kind}</span>${badge}${share}</span></div>
      <p class="reading">${esc(it.body)}</p>${links || files || res ? `<div class="elinks">${links}${files}${res}</div>` : ''}
      ${src ? `<div class="esrc">${src}</div>` : ''}</div>`;
  }
  function enrichSections(E, ids, { hidden = 0 } = {}) {
    const its = ids.map((id) => E.items[id]).filter(Boolean);
    const shown = its.filter((it) => !otherMadhhab(it));
    const n = its.length - shown.length + hidden;
    const by = (f) => shown.filter(f);
    const sec = (title, list, open) => (list.length ? `<div class="section"><h3>${title} <span class="muted small num">(${list.length})</span></h3>${list.map((it) => enrichItem(it, { open })).join('')}</div>` : '');
    return [
      sec('تصويبات وتنبيهات', by((x) => x.kind === 'correction' || x.kind === 'schedule_change')),
      sec('مصادر', by((x) => x.kind === 'resource' || x.kind === 'summary')),
      sec('أسئلة شائعة', by((x) => x.kind === 'faq')),
      sec('نصائح', by((x) => x.kind === 'tip')),
      sec('إعلانات', by((x) => x.kind === 'announcement')),
      n ? `<p class="muted small">أُخفي ${n} عنصرًا يخص مذاهب أخرى غير مذهبك (${esc(state.settings.madhhab)}). <a href="#/settings">تغيير المذهب</a></p>` : '',
    ].join('');
  }

  // ---------------------------------------------------------------- views
  const views = {};
  let cleanup = [];
  const studyActions = { done: null };

  views.home = () => {
    const o = overall(); const nd = nextDay(); const today = localISO();
    const reviews = lessons.filter((l) => item(l.id).review).slice(0, 5);
    const recent = Object.entries(state.items).filter(([id, i]) => i.note && (C.lessons[id] || majlisById[id])).sort((a, b) => b[1].u - a[1].u).slice(0, 3);
    const lastCohortDay = [...studyDays].reverse().find((d) => d.date <= today);
    const myIdx = nd ? studyDays.indexOf(nd) : studyDays.length;
    // catch-up: lessons the cohort has already reached that are not done yet
    // behind = against my plan when I have one, otherwise against the cohort
    const overdue = PL ? lessons.filter((l) => PL.at[l.id] && PL.at[l.id] < today && !isDone(l.id)) : lessons.filter((l) => l.date <= today && !isDone(l.id));
    const planAll = PL ? lessons.filter((l) => PL.at[l.id] === today) : [];
    const planToday = planAll.filter((l) => !isDone(l.id)); // finished lessons leave the list (tick → page re-renders)
    const planDoneN = planAll.length - planToday.length;
    const behindDays = studyDays.filter((d) => d.date <= today && d.lessons.some((id) => !isDone(id))).length;
    const todayDay = studyDays.find((d) => d.date === today);
    const W = Number(sessionStorage.getItem('cuW')) || 4;
    const perDay = Math.ceil(overdue.length / (W * 7));
    const nextExam = C.exams.filter((e) => e.date >= today).sort((a, b) => a.date.localeCompare(b.date))[0];
    const daysTo = nextExam ? Math.round((toDate(nextExam.date) - toDate(today)) / 864e5) : 0;
    return html`
      <div class="hero">
        <div class="date">${fmtG.format(new Date())}${fmtH ? ' · ' + fmtH.format(new Date()) : ''}</div>
        <h1>${o.done ? 'تابع مسيرك' : 'بسم الله نبدأ'}</h1>
      </div>
      <div class="stats">
        <div class="stat"><b>${o.pct}%</b><span>${o.done} من ${o.total} درسًا</span></div>
        <div class="stat"><b>${streak()}</b><span>أيام متتالية</span></div>
        <div class="stat"><b>${doneThisWeek()}</b><span>دروس آخر ٧ أيام</span></div>
        <div class="stat"><b>${myIdx}<small class="muted" style="font-size:.9rem"> / ${studyDays.length}</small></b><span>يومًا دراسيًا أنجزته</span></div>
      </div>
      ${nextExam ? '' : '<div id="homeExam"></div>'}
      ${nextExam ? html`<div class="section card exam-card"><div class="row spread"><h2>${esc(nextExam.title)}</h2>
        <span class="chip gold">${daysTo === 0 ? 'اليوم' : daysTo === 1 ? 'غدًا' : `بعد ${daysTo} يومًا`} · ${gShort(nextExam.date)}</span></div>
        ${nextExam.note ? `<p class="muted">${esc(nextExam.note)}</p>` : ''}<a href="#/enrich" data-entab-go="faq">أسئلة الطلاب عن الاختبارات ←</a></div>` : ''}
      ${PL ? html`<div class="section card plan-card">
        <div class="row spread"><h2>مقرر اليوم حسب خطتك</h2><a class="chip teal" href="#/plan">مساري · تنتهي ${gShort(PL.end)}</a></div>
        ${planToday.length ? `<div class="list">${planToday.map((l) => lessonRow(l)).join('')}</div>` : `<p class="muted">${PL.p.from > today ? `تبدأ خطتك في ${gShort(PL.p.from)}.` : planDoneN ? 'أنهيت مقرر اليوم في خطتك، بارك الله فيك ✓' : 'لا دروس في خطتك اليوم (يوم راحة).'}</p>`}
        ${planToday.length && planDoneN ? `<p class="muted small">✓ أنهيت ${planDoneN} من ${planAll.length} من دروس اليوم.</p>` : ''}
        ${PL.warnings.map((w) => `<p class="warn-line">⚠ ستصل في خطتك إلى آخر دروس «${esc(w.exam.title)}» في ${gShort(w.last)}، بعد موعد الاختبار ${gShort(w.exam.date)}.</p>`).join('')}
      </div>` : html`<div class="section card"><div class="row spread"><div><h3 style="margin:0">مساري: خطتك الخاصة</h3>
        <p class="muted small" style="margin:4px 0 0">بدأت متأخرًا أو تريد مسارًا أسرع؟ حدّد تاريخ بدايتك وإيقاعك، وسنرتّب لك المقررات بتواريخك.</p></div>
        <a class="btn" href="#/plan">أنشئ خطتي ←</a></div></div>`}
      ${overdue.length && PL ? html`<div class="section card catchup">
        <div class="row spread"><h2>متأخر عن خطتك</h2><span class="chip">${overdue.length} درسًا</span></div>
        <div class="list">${overdue.slice(0, 5).map((l) => lessonRow(l))}</div>
        ${overdue.length > 5 ? `<p class="muted small">و${overdue.length - 5} درسًا آخر — ابدأ بالأقدم.</p>` : ''}
        <div class="row"><button class="btn" data-replan>⟳ أعد الجدولة من اليوم</button><span class="muted small">يوزّع ما بقي على أيامك القادمة بنفس الإيقاع.</span></div>
      </div>` : ''}
      ${overdue.length && !PL ? html`<div class="section card catchup">
        <div class="row spread"><h2>خطة الاستدراك <span class="muted small">(اقتراح)</span></h2><span class="chip">${overdue.length} درسًا متأخرًا · ${behindDays} يومًا دراسيًا</span></div>
        <p>أنت متأخر عن الدفعة بـ <b>${overdue.length}</b> درسًا. لتلحق بها خلال
          <span class="seg cu" role="group">${[2, 4, 8].map((w) => `<button type="button" data-cuw="${w}" class="${w === W ? 'on' : ''}">${w} أسابيع</button>`).join('')}</span></p>
        <p class="reading">تابع مقرر الدفعة اليومي كما هو، وزد عليه نحو <b>${perDay}</b> ${perDay === 1 ? 'درسًا' : 'دروس'} يوميًا من المتأخر، واستعن بيوم «الاستدراك والراحة» الأسبوعي لما يزيد.</p>
        <div class="list">${overdue.slice(0, 5).map((l) => lessonRow(l))}</div>
        ${overdue.length > 5 ? `<p class="muted small">و${overdue.length - 5} درسًا آخر — ابدأ بالأقدم.</p>` : ''}
      </div>` : ''}
      ${overdue.length && !PL && todayDay && todayDay.lessons.some((id) => !isDone(id)) ? html`<div class="section card">
        <div class="row spread"><h2>مقرر الدفعة اليوم</h2><span class="chip teal">${gShort(today)} · ${hijri(today)}</span></div>
        <div class="list">${todayDay.lessons.filter((id) => !isDone(id)).map((id) => lessonRow(C.lessons[id], { showDate: false }))}</div></div>` : ''}
      ${nd ? html`
      <div class="section card">
        <div class="row spread"><h2>${PL ? 'التالي في ترتيب المقرر' : overdue.length ? 'تابع من حيث توقفت' : 'مقرر اليوم التالي'}</h2><span class="chip teal">${stageByN[nd.stage].title} · ${gShort(nd.date)} · ${hijri(nd.date)}</span></div>
        <div class="list">${nd.lessons.filter((id) => !isDone(id)).map((id) => lessonRow(C.lessons[id], { showDate: false }))}</div>
        <div class="row" style="margin-top:10px">
          <a class="btn primary" href="#/lesson/${nd.lessons.find((id) => !isDone(id))}">ابدأ الدراسة ←</a>
          ${lastCohortDay ? `<span class="muted small">الدفعة وصلت إلى ${gShort(lastCohortDay.date)} (${esc(courseById[C.lessons[lastCohortDay.lessons[0]].course].title)})</span>` : ''}
        </div>
      </div>` : `<div class="section card"><h2>أتممت كل الدروس المتاحة 🌿</h2><p class="muted">ستظهر الدروس الجديدة عند تحديث البيانات من القناة.</p></div>`}
      <div class="section"><h2>المراحل</h2>
        <div class="grid cols">${C.stages.map((s) => { const p = stageProgress(s.n); return html`
          <a class="card ccard" href="#/stage/${s.n}"><h3>${s.title}</h3><div class="muted small">${s.subtitle}</div>${bar(p.pct, p.pct === 100)}
          <div class="foot"><span>${stageCourses(s.n).length} مواد</span><span class="num">${p.done}/${p.total}</span></div></a>`; })}</div>
      </div>
      ${reviews.length ? html`<div class="section"><h2>★ للمراجعة</h2><div class="card list">${reviews.map((l) => lessonRow(l))}</div></div>` : ''}
      ${recent.length ? html`<div class="section"><h2>آخر ملاحظاتك</h2><div class="card">${recent.map(([id, i]) => noteItem(id, i.note))}</div></div>` : ''}`;
  };

  views.stage = (n) => {
    n = Number(n); const s = stageByN[n]; if (!s) return notFound();
    const p = stageProgress(n); const tab = sessionStorage.getItem('stageTab') || 'courses';
    const exams = C.exams.filter((e) => e.stage === n);
    const days = C.days.filter((d) => d.stage === n);
    let week = 0, lastWeek = -1;
    const firstDate = toDate(days[0].date);
    const timeline = days.map((d) => {
      week = Math.floor((toDate(d.date) - firstDate) / (7 * 864e5));
      const wh = week !== lastWeek ? `<div class="week-h">الأسبوع ${week + 1}</div>` : ''; lastWeek = week;
      if (d.rest) return wh + `<div class="day-h"><b>${gShort(d.date)}</b> ${hijri(d.date)} · استدراك وراحة</div>`;
      return wh + `<div class="day"><div class="day-h"><b>${gShort(d.date)}</b> ${hijri(d.date)}</div>${d.lessons.map((id) => lessonRow(C.lessons[id], { showDate: false })).join('')}</div>`;
    }).join('');
    return html`
      <div class="crumbs"><a href="#/">اليوم</a> ‹ ${s.title}</div>
      <div class="row spread"><div><h1>${s.title}</h1><div class="muted">${s.subtitle}</div></div>
        <a class="btn" href="${encodeURI(s.pdf)}" target="_blank" rel="noopener">📄 جدول المرحلة (PDF)</a></div>
      <div class="card" style="margin-top:14px"><div class="row spread small"><span>التقدّم في المرحلة</span><span class="num">${p.done}/${p.total} · ${p.pct}%</span></div>${bar(p.pct, p.pct === 100)}</div>
      <div id="stageGuide"></div>
      <div class="section">
        <div class="tabs"><button data-tab="courses" class="${tab === 'courses' ? 'on' : ''}">المواد</button><button data-tab="timeline" class="${tab === 'timeline' ? 'on' : ''}">الجدول اليومي</button></div>
        ${tab === 'courses' ? html`<div class="grid cols">${stageCourses(n).map((c) => { const ids = c.lessons.filter((x) => C.lessons[x].stage === n); const dn = ids.filter(isDone).length; const cp = pct(dn, ids.length); const spans = ids.length < c.lessons.length; return html`
          <a class="card ccard" href="#/course/${c.id}"><h3>${esc(c.title)}</h3><span class="row" style="gap:6px">${spans ? '<span class="chip">مادة ممتدة عبر المراحل</span>' : ''}<span class="chip teal" data-ecount="${esc(c.title)}" hidden></span></span>${bar(cp, cp === 100)}
          <div class="foot"><span>${plural(ids.length)}${spans ? ' في هذه المرحلة' : ''}</span><span class="num">${cp}%</span></div></a>`; })}</div>`
        : `<div class="card list">${timeline}</div>`}
      </div>
      ${exams.length ? html`<div class="section"><h2>الاختبارات</h2><div class="card list">${exams.map((e) => html`
        <div class="li${isDone(e.id) ? ' is-done' : ''}"><button class="check${isDone(e.id) ? ' on' : ''}" data-done="${e.id}" aria-label="تم">✓</button>
        <div><span class="title">${esc(e.title)}</span><div class="meta">${gShort(e.date)} · ${esc(e.note)}</div></div><span></span></div>`)}</div></div>` : ''}
      ${s.resources.length ? html`<div class="section"><h2>موارد المرحلة</h2>${gallery(s.resources)}</div>` : ''}`;
  };

  views.course = (id) => {
    const c = courseById[id]; if (!c) return notFound();
    const s = stageByN[c.stage]; const p = courseProgress(c);
    const next = c.lessons.find((x) => !isDone(x));
    return html`
      <div class="crumbs"><a href="#/">اليوم</a> ‹ <a href="#/stage/${s.n}">${s.title}</a> ‹ ${esc(c.title)}</div>
      <div class="row spread"><h1>${esc(c.title)}</h1>${next ? `<a class="btn primary" href="#/lesson/${next}">${p.done ? 'تابع' : 'ابدأ'} ←</a>` : '<span class="chip done">مكتملة ✓</span>'}</div>
      <div class="card" style="margin-top:10px"><div class="row spread small"><span>${p.done} من ${p.total}</span><span class="num">${p.pct}%</span></div>${bar(p.pct, p.pct === 100)}</div>
      ${(() => { const t = sessionStorage.getItem('ctab') || 'lessons'; return `<div class="tabs section" id="ctabs" role="tablist">
        <button role="tab" data-ctab="lessons" class="${t === 'lessons' ? 'on' : ''}">الدروس <span class="muted small num">(${c.lessons.length})</span></button>
        <button role="tab" data-ctab="about" class="${t === 'about' ? 'on' : ''}">عن المادة</button>
        <button role="tab" data-ctab="enrich" class="${t === 'enrich' ? 'on' : ''}">إثراء <span class="muted small num" id="cEnN"></span></button>
        <button role="tab" data-ctab="quiz" class="${t === 'quiz' ? 'on' : ''}" hidden>مراجعة ذاتية <span class="muted small num" id="cQzN"></span></button></div>`; })()}
      <div data-cpane="lessons"><div class="card list">${c.lessons.map((lid, i) => { const l = C.lessons[lid]; const d = isDone(lid); return html`
        <div class="li${d ? ' is-done' : ''}"><button class="check${d ? ' on' : ''}" data-done="${lid}" aria-label="تم">✓</button>
        <div><a class="title" href="#/lesson/${lid}">${i + 1}. ${esc(l.portion || 'الدرس ' + (i + 1))}</a><div class="meta">${dateMeta(l, true)}</div></div>${mediaIcons(l)}</div>`; })}</div></div>
      <div data-cpane="about"><div id="courseGuide"></div><div id="courseAbout"></div>
        ${c.resources.length ? html`<div class="section"><h2>مقاصد وتوضيحات المادة</h2>${gallery(c.resources)}</div>` : ''}
        <p class="muted small section"><a href="#/stage/${s.n}">← ${s.title}: ${esc(s.subtitle)}</a></p></div>
      <div data-cpane="enrich"><div id="courseEnrich" class="empty">جارٍ التحميل…</div></div>
      <div data-cpane="quiz" hidden><div id="courseQuiz"></div></div>`;
  };
  function showCTab(name) {
    document.querySelectorAll('#ctabs [data-ctab]').forEach((b) => { const on = b.dataset.ctab === name; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
    document.querySelectorAll('[data-cpane]').forEach((p) => { p.hidden = p.dataset.cpane !== name; });
    sessionStorage.setItem('ctab', name);
  }
  function mountCourseEnrich(c) {
    loadData('guide.js', 'GUIDE').then((G) => { const el = $('#courseGuide'); if (G && el) el.innerHTML = guideCourseHtml(G, c.title); });
    const want = sessionStorage.getItem('ctab') || 'lessons';
    showCTab(want === 'quiz' ? 'lessons' : want);
    loadData('quizzes.js', 'QUIZ').then((Q) => {
      const sets = Q && Q.courses[c.title]; const box = $('#courseQuiz'); if (!sets || !box) return;
      const my = state.settings.madhhab;
      const shown = sets.filter((s) => !my || !s.madhhab || s.madhhab === my);
      const n = shown.reduce((a, s) => a + s.questions.length, 0);
      $('[data-ctab="quiz"]').hidden = false; $('#cQzN').textContent = `(${n})`;
      box.innerHTML = `<p class="muted small">${esc(Q.note)}${my ? ` يظهر ما يخص مذهبك (${esc(my)}).` : ''}</p>` + shown.map((st, si) => `<details class="egroup quiz"><summary><h3>${esc(st.header)} <span class="muted small num">(${st.questions.length})</span></h3></summary>
        ${st.questions.map((q, qi) => `<div class="qz"><p class="reading"><b>${qi + 1}.</b> ${esc(q.q)}</p><div class="qz-opts">${q.options.map((o) => `<button type="button" class="qz-o" data-qz>${esc(o)}</button>`).join('')}</div></div>`).join('')}</details>`).join('');
      if (want === 'quiz') showCTab('quiz');
    });
    loadEnrich().then((E) => {
      const box = $('#courseEnrich'); const ce = E && E.courses[c.title]; if (!box) return;
      if (!ce) { box.textContent = 'لا يوجد إثراء معتمد لهذه المادة بعد.'; $('#courseAbout').innerHTML = ''; return; }
      box.className = '';
      const brief = ce.brief ? `<div class="card section brief-card"><h2>عن المادة من مجموعة الطلاب</h2><p class="reading">${esc(ce.brief)}</p>
        ${(ce.key_points || []).length ? `<h3>نقاط مهمة</h3><ul class="reading">${ce.key_points.map((k) => `<li>${esc(k.text)}</li>`).join('')}</ul>` : ''}
        ${(ce.common_mistakes || []).length ? `<h3>أخطاء شائعة</h3><ul class="reading">${ce.common_mistakes.map((k) => `<li>${esc(k.text)}</li>`).join('')}</ul>` : ''}
        <p class="muted small">تركيب آلي من عناصر راجعها صاحب الموقع؛ المرجع هو المقرر الرسمي.</p></div>` : '';
      $('#courseAbout').innerHTML = brief || '';
      $('#cEnN').textContent = `(${(ce.items || []).length})`;
      box.innerHTML = enrichSections(E, ce.items || []) || '<p class="muted">لا عناصر.</p>';
    });
  }

  // ---- study view (lessons, majalis)
  const doneLabel = (d) => (d ? '✓ تم الإنجاز' : 'أنهيت هذا الدرس');
  function studyView(unit) {
    const it = item(unit.id);
    const isLesson = !!C.lessons[unit.id];
    const c = isLesson ? courseById[unit.course] : null;
    const crumbs = isLesson
      ? `<a href="#/">اليوم</a> ‹ <a href="#/stage/${unit.stage}">${stageByN[unit.stage].title}</a> ‹ <a href="#/course/${c.id}">${esc(c.title)}</a>`
      : `<a href="#/majalis">المجالس</a> ‹ ${esc(unit.series)}`;
    const title = isLesson ? c.title : unit.title;
    const sub = isLesson ? `${lessonNo[unit.id]}/${c.lessons.length} · ${esc(unit.portion || '')}` : esc(unit.desc || '');
    // neighbours
    let prev, next;
    if (isLesson) { const i = lessons.findIndex((l) => l.id === unit.id); prev = lessons[i - 1]; next = lessons[i + 1]; }
    else { const i = C.majalis.findIndex((m) => m.id === unit.id); prev = C.majalis[i - 1]; next = C.majalis[i + 1]; }
    const link = (u, lbl) => (u ? `<a class="btn small" href="#/${C.lessons[u.id] ? 'lesson' : 'majlis'}/${u.id}" ${lbl.startsWith('→') ? 'data-nav-prev' : ''}>${lbl}</a>` : '<span></span>');
    const resources = isLesson ? c.resources : [];
    return html`
      <div class="crumbs">${crumbs}</div>
      <div class="row spread study-head"><div><h1>${esc(title)}</h1><div class="muted reading">${sub}</div></div>
        <div class="row"><span class="chip" title="تاريخ نشره في القناة الرسمية">${myDate(unit.id) ? 'الدفعة: ' : ''}${gShort(unit.date)} · ${hijri(unit.date)}</span>${myDate(unit.id) ? `<span class="chip teal">موعدي: ${gShort(myDate(unit.id))}</span>` : ''}
          ${isLesson ? `<a class="btn small ghost" href="#/course/${c.id}" data-ctab-go="about" title="مقاصد المادة والمطلوب فيها">ℹ عن المادة</a>` : ''}
          ${isLesson ? `<button type="button" class="btn small ghost" data-share-lesson="${unit.id}" title="أرسل هذا الدرس لغيرك (رابط الدرس فقط، لا رابطك الخاص)">↗ شارك</button>` : ''}
          <button class="btn small ghost desk-only" data-focus-toggle title="وضع التركيز (f)">⤢ تركيز</button></div></div>
      <div class="study section" style="margin-top:14px">
        <div class="lesson-main">
          <div class="tabs stabs" id="stabs" role="tablist"${isLesson ? '' : ' hidden'}>
            <button role="tab" data-stab="lesson" class="on" aria-selected="true">${isLesson ? 'الدرس' : 'المجلس'}</button>
            ${isLesson ? '<button role="tab" data-stab="enrich">إثراء <span class="muted small num" id="enrichN"></span></button>' : ''}
            <button role="tab" data-stab="transcript" hidden>التفريغ <span class="muted small">(آلي)</span></button></div>
          <div class="player" id="player" data-pane="lesson"></div>
          <div class="pane" id="paneEnrich" data-pane="enrich" hidden></div>
          <div class="pane" id="paneTranscript" data-pane="transcript" hidden></div>
        </div>
        <aside class="panel">
          <button class="btn big ${it.done ? 'done' : 'primary'}" id="doneBtn" data-done-btn>${doneLabel(it.done)}</button>
          <div class="card notes-card" id="notesCard" role="region" aria-label="ملاحظاتي">
            <div class="sheet-h"><b>ملاحظاتي</b><button class="btn small ghost" data-sheet-close aria-label="إغلاق الملاحظات">إغلاق ✕</button></div>
            <div class="row spread"><h3 style="margin:0" class="sheet-hide">ملاحظاتي</h3>
              <label class="toggle"><input type="checkbox" id="reviewChk" ${it.review ? 'checked' : ''}> للمراجعة ★</label></div>
            <textarea class="notes" id="notes" placeholder="فوائد، أسئلة، تلخيص، ما يحتاج إلى مراجعة…">${esc(it.note || '')}</textarea>
            <div class="saved" id="saved">${it.note ? 'محفوظ' : ''}</div>
          </div>
          <div class="nextnav">${link(next, 'التالي ←')}${link(prev, '→ السابق')}</div>
        </aside>
      </div>
      <div class="studybar" role="toolbar" aria-label="أدوات الدرس">
        <button class="btn ${it.done ? 'done' : 'primary'}" data-done-btn>${doneLabel(it.done)}</button>
        <button class="btn" data-sheet-open aria-controls="notesCard">✎ ملاحظات</button>
        ${next ? `<a class="btn" href="#/${C.lessons[next.id] ? 'lesson' : 'majlis'}/${next.id}" data-nav-next>التالي ←</a>` : '<span></span>'}
      </div>
      ${!isLesson && resources.length ? html`<div class="section"><h2>مقاصد وتوضيحات المادة</h2>${gallery(resources)}</div>` : ''}`;
  }
  function mountStudy(unit) {
    const player = $('#player');
    const it = item(unit.id);
    const blocks = [];
    if (unit.tracks) {
      const mads = Object.keys(unit.tracks);
      const chosen = pendingSeek && pendingSeek.mad && unit.tracks[pendingSeek.mad] ? pendingSeek.mad  // a transcript hit on that madhhab's lecture
        : state.settings.madhhab && unit.tracks[state.settings.madhhab] !== undefined ? state.settings.madhhab : mads[0];
      const wrap = document.createElement('div'); wrap.className = 'stack';
      wrap.innerHTML = `<div class="media-h"><span>المسار الفقهي</span><div class="mad-tabs">${mads.map((m) => `<button data-mad="${m}" class="${m === chosen ? 'on' : ''}">${m}</button>`).join('')}</div></div><div class="track"></div>`;
      const box = wrap.querySelector('.track');
      const show = (m) => {
        box.innerHTML = '';
        wrap.querySelectorAll('[data-mad]').forEach((b) => b.classList.toggle('on', b.dataset.mad === m));
        const media = unit.tracks[m];
        if (media) box.append(mediaBlock(media, `${unit.id}|${m}`));
        else box.innerHTML = '<div class="card empty">لم يُرفق رابط لهذا المذهب في القناة.</div>';
      };
      wrap.addEventListener('click', (e) => { const b = e.target.closest('[data-mad]'); if (b) show(b.dataset.mad); });
      show(chosen);
      if (!state.settings.madhhab) wrap.insertAdjacentHTML('afterbegin', '<div class="chip gold">اختر مذهبك من الإعدادات ليظهر مساره تلقائيًا</div>');
      blocks.push(wrap);
    }
    (unit.media || []).forEach((m, i) => blocks.push(mediaBlock(m, `${unit.id}|${i}`)));
    (unit.audio || []).forEach((a, i) => blocks.push(audioBlock(a, `${unit.id}|a${i}`)));
    if (!blocks.length) player.innerHTML = '<div class="card empty">لا يوجد محتوى مرفق لهذا الدرس.</div>';
    blocks.forEach((b) => player.append(b));
    if (C.lessons[unit.id] && (unit.media || []).some((m) => m.type === 'drive')) { // reading lesson: the book read aloud
      const slot = document.createElement('div'); slot.className = 'ab-slot'; player.prepend(slot);
      loadData('audiobooks.js', 'AUDIOBOOKS').then((AB) => { const cid = AB && AB.lessons[unit.id]; if (cid && slot.isConnected) mountAudiobook(unit, AB.courses[cid], cid, slot); else slot.remove(); });
    }
    if (C.lessons[unit.id]) mountLessonExtras(unit);
    else mountTranscriptFor(unit); // majalis: only the transcript tab (enrichment is per lesson)

    const btns = main.querySelectorAll('[data-done-btn]');
    const onDone = () => {
      const v = toggleDone(unit.id);
      btns.forEach((b) => { b.classList.toggle('done', v); b.classList.toggle('primary', !v); b.textContent = doneLabel(v); });
      renderNav();
      if (v) {
        const at = lessons.findIndex((l) => l.id === unit.id);
        const nxt = at >= 0 ? (lessons.slice(at + 1).find((l) => !isDone(l.id)) || lessons.find((l) => !isDone(l.id))) : null;
        toast('بارك الله فيك، تمّ الإنجاز', nxt ? { href: `#/lesson/${nxt.id}`, label: 'الدرس التالي ←' } : null);
      }
    };
    btns.forEach((b) => (b.onclick = onDone));
    studyActions.done = onDone;
    cleanup.push(() => { studyActions.done = null; setSheet(false); });
    $('#reviewChk').onchange = (e) => setItem(unit.id, { review: e.target.checked });
    const notes = $('#notes'); const saved = $('#saved'); let t;
    notes.oninput = () => {
      saved.textContent = 'يكتب…'; clearTimeout(t);
      t = setTimeout(() => { setItem(unit.id, { note: notes.value }); saved.textContent = 'محفوظ ' + new Date().toLocaleTimeString('ar-u-nu-latn', { hour: '2-digit', minute: '2-digit' }); }, 600);
    };
    cleanup.push(() => { if (notes.value !== (item(unit.id).note || '')) setItem(unit.id, { note: notes.value }); });
  }

  function showTab(name) {
    const tabs = $('#stabs'); if (!tabs) return;
    tabs.querySelectorAll('[data-stab]').forEach((b) => { const on = b.dataset.stab === name; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
    // hide/show only: the player stays mounted so audio/video keep playing
    document.querySelectorAll('.lesson-main [data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== name; });
    sessionStorage.setItem('stab', name);
  }
  function mountLessonExtras(l) {
    const tabs = $('#stabs'); const c = courseById[l.course];
    const galleryHtml = c.resources.length ? `<details class="section egal"><summary><b>مقاصد وتوضيحات المادة</b> <span class="muted small">(${c.resources.length} صور رسمية)</span></summary>${gallery(c.resources)}</details>` : '';
    $('#paneEnrich').innerHTML = '<p class="muted">جارٍ التحميل…</p>';
    loadEnrich().then((E) => {
      if (!$('#paneEnrich')) return;
      const ids = (E && E.lessons[l.id]) || [];
      const lessonSet = new Set(ids);
      const courseCards = E ? ((E.courses[c.title] || {}).items || []).filter((id) => !lessonSet.has(id) && E.items[id] && E.items[id].card_type && !(E.items[id].lessons || []).length && !otherMadhhab(E.items[id])) : [];
      const n = ids.length + courseCards.length;
      $('#enrichN').textContent = n ? `(${n})` : '';
      $('#paneEnrich').innerHTML = (ids.length ? enrichSections(E, ids) : '<p class="muted">لا عناصر خاصة بهذا الدرس.</p>')
        + (courseCards.length ? `<div class="section"><h3>من مصادر المادة</h3>${courseCards.map((id) => enrichItem(E.items[id])).join('')}</div>` : '')
        + galleryHtml
        + `<p class="muted small">الإثراء من مجموعة الطلاب التفاعلية، بعد المراجعة. <a href="#/course/${c.id}">المزيد في صفحة المادة ←</a></p>`;
    });
    if (sessionStorage.getItem('stab') === 'enrich') showTab('enrich');
    mountTranscriptFor(l);
  }
  // التفريغ tab for any study unit (lesson or majlis) whose YouTube video has transcripts/<id>.json
  function mountTranscriptFor(u) {
    const tabs = $('#stabs'); if (!tabs) return;
    const yt = [...(u.media || []), ...Object.values(u.tracks || {})].find((m) => m && m.type === 'youtube');
    if (yt) fetch(`transcripts/${yt.id}.json`).then((r) => (r.ok ? r.json() : null)).then((tr) => {
      if (!tr || !tr.length || !$('#paneTranscript')) return;
      mountTranscript(yt.id, tr); tabs.hidden = false; tabs.querySelector('[data-stab="transcript"]').hidden = false;
      if (sessionStorage.getItem('stab') === 'transcript') showTab('transcript');
    }).catch(() => {});
  }
  function mountTranscript(vid, lines) {
    const pane = $('#paneTranscript');
    pane.innerHTML = `<div class="row spread"><input type="search" id="trq" placeholder="ابحث في التفريغ…" style="flex:1;max-width:none">
      <button class="btn small" id="trToNotes" title="أضف النص المحدد إلى ملاحظاتي">✎ أضف المحدد إلى ملاحظاتي</button></div>
      <p class="muted small">تفريغ آلي من ترجمة يوتيوب، قد يحتوي أخطاء. اضغط على أي سطر للانتقال إليه.</p>
      <div class="tr reading" id="trLines">${lines.map((x, i) => `<p data-t="${x.start}" data-i="${i}"><button class="trt num" data-seek="${x.start}">${clock(x.start)}</button> ${esc(x.text)}</p>`).join('')}</div>`;
    const box = $('#trLines');
    $('#trq').oninput = (e) => { const q = normAr(e.target.value); box.querySelectorAll('p').forEach((p) => { p.hidden = q && !normAr(p.textContent).includes(q); }); };
    box.onclick = (e) => { const p = e.target.closest('p[data-t]'); if (!p || window.getSelection().toString()) return; const pl = ytPlayers[vid]; if (pl) { try { pl.seekTo(Number(p.dataset.t), true); pl.playVideo(); } catch {} } };
    $('#trToNotes').onclick = () => {
      const sel = window.getSelection().toString().trim(); const notes = $('#notes'); if (!sel || !notes) return toast('حدّد نصًا من التفريغ أولًا');
      notes.value += (notes.value ? '\n' : '') + '«' + sel + '»'; notes.dispatchEvent(new Event('input')); toast('أُضيف إلى ملاحظاتك');
    };
    let last = -1;
    const iv = setInterval(() => {
      const pl = ytPlayers[vid]; if (!pl || pane.hidden) return; let t; try { t = pl.getCurrentTime(); } catch { return; }
      let i = lines.findIndex((x, k) => t >= x.start && (k === lines.length - 1 || t < lines[k + 1].start));
      if (i === last || i < 0) return; last = i;
      box.querySelectorAll('p.now').forEach((p) => p.classList.remove('now'));
      const p = box.querySelector(`p[data-i="${i}"]`); if (p) { p.classList.add('now'); p.scrollIntoView({ block: 'nearest' }); }
    }, 1000);
    cleanup.push(() => clearInterval(iv));
  }
  const ytPlayers = {};

  const getPos = (key, id) => (item(id).pos || {})[key] || 0;
  function savePos(id, key, sec) {
    const pos = { ...(item(id).pos || {}) };
    if (Math.abs((pos[key] || 0) - sec) < 3) return;
    pos[key] = Math.floor(sec); setItem(id, { pos }, { quiet: true });
  }

  function mediaBlock(m, key) {
    const id = key.split('|')[0];
    const el = document.createElement('div'); el.className = 'stack';
    if (m.type === 'youtube') {
      const range = m.start || m.end ? `المقطع المطلوب: ${m.start ? clock(m.start) : 'البداية'} ← ${m.end ? clock(m.end) : 'النهاية'}` : 'المحاضرة كاملة';
      const saved = getPos(key, id);
      el.innerHTML = `<div class="media-h"><span>▶ ${range}${saved > (m.start || 0) + 5 ? ` · تستأنف من ${clock(saved)}` : ''}</span>
        <span class="row">${saved ? '<button class="btn small ghost" data-restart>من بداية المقطع</button>' : ''}<a class="btn small ghost" href="${esc(m.url)}" target="_blank" rel="noopener">YouTube ↗</a></span></div>
        <div class="embed"><div></div></div>`;
      const host = el.querySelector('.embed > div');
      const start = Math.max(m.start || 0, saved && (!m.end || saved < m.end - 5) ? saved : 0);
      ytPlayer(host, m, start, (sec) => savePos(id, key, sec));
      el.querySelector('[data-restart]')?.addEventListener('click', () => {
        const pos = { ...(item(id).pos || {}) }; delete pos[key]; setItem(id, { pos }); route();
      });
    } else if (m.type === 'drive') {
      el.innerHTML = `<div class="media-h"><span>📖 الكتاب / الملف</span><span class="row"><button class="btn small ghost" data-reader-max>⛶ قراءة بملء الشاشة</button><a class="btn small ghost" href="${esc(m.url)}" target="_blank" rel="noopener">فتح في Drive ↗</a></span></div>
        <div class="embed doc"><iframe src="https://drive.google.com/file/d/${m.id}/preview" allow="autoplay; fullscreen" allowfullscreen loading="lazy" title="ملف"></iframe></div>`;
    } else {
      el.innerHTML = `<a class="btn" href="${esc(m.url)}" target="_blank" rel="noopener">رابط ↗ ${esc(m.url.slice(0, 60))}</a>`;
    }
    return el;
  }

  let ytReady;
  function loadYT() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    ytReady ||= new Promise((res, rej) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { prev && prev(); res(); };
      const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; s.onerror = rej; document.head.append(s);
      setTimeout(() => rej(new Error('timeout')), 8000);
    });
    return ytReady;
  }
  function ytPlayer(host, m, start, onTime) {
    if (pendingSeek && pendingSeek.v === m.id) { start = pendingSeek.t; pendingSeek = null; }  // opened from a transcript search hit
    const fallback = () => {
      const q = new URLSearchParams({ rel: 0, playsinline: 1 }); if (start) q.set('start', Math.floor(start)); if (m.end) q.set('end', m.end);
      host.outerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${m.id}?${q}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen title="فيديو"></iframe>`;
    };
    if (location.protocol === 'file:') return fallback();
    loadYT().then(() => {
      if (!host.isConnected) return;
      const vars = { rel: 0, playsinline: 1, modestbranding: 1, start: Math.floor(start) };
      if (m.end) vars.end = m.end;
      const p = new YT.Player(host, { videoId: m.id, playerVars: vars,
        events: { onReady: (e) => { try { e.target.setPlaybackRate(Number(state.settings.speed) || 1); } catch {} } } });
      ytPlayers[m.id] = p;
      const iv = setInterval(() => { try { const t = p.getCurrentTime(); if (t > 1) onTime(t); } catch {} }, 5000);
      cleanup.push(() => { clearInterval(iv); delete ytPlayers[m.id]; try { const t = p.getCurrentTime(); if (t > 1) onTime(t); p.destroy(); } catch {} });
    }).catch(fallback);
  }

  function audioBlock(a, key) {
    const id = key.split('|')[0];
    const el = document.createElement('div'); el.className = 'card audio-card';
    const speeds = [1, 1.25, 1.5, 1.75, 2];
    el.innerHTML = `<div class="row spread"><div class="t">🎧 ${esc(a.title)}</div><div class="speed">${speeds.map((s) => `<button data-sp="${s}">${s}×</button>`).join('')}</div></div>
      <audio controls preload="metadata" src="${encodeURI(a.src)}"></audio><div class="saved"></div>`;
    const au = el.querySelector('audio'); const info = el.querySelector('.saved');
    const setSp = (s) => { au.playbackRate = s; el.querySelectorAll('[data-sp]').forEach((b) => b.classList.toggle('on', Number(b.dataset.sp) === s)); };
    setSp(Number(state.settings.speed) || 1);
    el.querySelector('.speed').onclick = (e) => { const b = e.target.closest('[data-sp]'); if (b) setSp(Number(b.dataset.sp)); };
    const saved = getPos(key, id);
    au.addEventListener('loadedmetadata', () => { if (saved && saved < au.duration - 5) { au.currentTime = saved; info.textContent = `تستأنف من ${clock(saved)}`; } });
    au.addEventListener('timeupdate', () => savePos(id, key, au.currentTime));
    au.addEventListener('pause', () => savePos(id, key, au.currentTime));
    au.addEventListener('error', () => { info.textContent = 'تعذّر تحميل الملف الصوتي — تأكد أن مجلد files موجود بجانب الموقع.'; });
    return el;
  }

  // ---- «الكتاب مسموعًا»: the reading lessons' book read aloud (audiobooks.js from tools/audiobooks/, loaded lazily).
  // «اقرأ واستمع»: the page image follows the voice (media/books/<cid>/pages/); «استماع فقط»: a calm full-screen player
  // with the page's text as captions (media/books/<cid>/book.json). Plays only the lesson's segments [part, start, end];
  // local audio in media/books/, else YouTube with start/end (the deploy copy carries no audio). Position: pos['<id>|book'].
  const AB_SPEEDS = [1, 1.25, 1.5, 1.75, 2];
  const AB_SLEEP = [0, 10, 20, 30, 45, 60];
  const abUrl = (f) => 'media/books/' + f.split('/').map(encodeURIComponent).join('/');
  const arNum = (n) => String(n).replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]);
  function abSegs(L) { const off = []; let acc = 0; L.segs.forEach((s) => { off.push(acc); acc += s[2] - s[1]; }); return { segs: L.segs, off, total: acc }; }
  function abLocate(S, t) { let i = S.segs.length - 1; while (i > 0 && S.off[i] > t) i--; return [i, S.segs[i][1] + Math.max(0, t - S.off[i])]; }
  function abLocal(A, S) {
    const au = new Audio(); au.preload = 'metadata';
    let si = 0, cur = -1, rate = 1, pend = null; // pend: seek target until the file's metadata is in
    const ct = () => (pend != null ? pend : au.currentTime);
    const load = (i, ps, play) => {
      si = i; const p = S.segs[i][0]; pend = ps;
      const go = () => { try { au.currentTime = ps; } catch {} pend = null; au.playbackRate = rate; if (play) au.play().catch(() => {}); };
      if (cur !== p) { cur = p; au.src = abUrl(A.parts[p].file); au.addEventListener('loadedmetadata', go, { once: true }); }
      else if (au.readyState >= 1) go(); else au.addEventListener('loadedmetadata', go, { once: true });
    };
    const eng = {
      kind: 'local', au, onend: null,
      paused: () => au.paused,
      where: () => [S.segs[si][0], ct()],
      time: () => S.off[si] + Math.max(0, Math.min(ct(), S.segs[si][2]) - S.segs[si][1]),
      seek: (t, play = !au.paused) => { const [i, ps] = abLocate(S, Math.max(0, Math.min(S.total - 0.5, t))); load(i, ps, play); },
      play: () => (eng.time() >= S.total - 1 ? eng.seek(0, true) : au.play().catch(() => {})),
      pause: () => au.pause(),
      setRate: (r) => { rate = r; au.defaultPlaybackRate = r; au.playbackRate = r; },
      setVolume: (v) => { au.volume = v; },
      destroy: () => { au.pause(); au.removeAttribute('src'); try { au.load(); } catch {} },
    };
    au.addEventListener('timeupdate', () => {
      if (pend != null || au.currentTime < S.segs[si][2] - 0.05) return;
      if (si + 1 < S.segs.length) load(si + 1, S.segs[si + 1][1], true); else { au.pause(); eng.onend && eng.onend(); }
    });
    return eng;
  }
  function abYouTube(A, S, host, startAt) {
    let p = null, si = 0, rate = 1, want = false, pend = null, pendAt = 0; // pend: seek target while the player catches up
    const vid = (i) => A.parts[S.segs[i][0]].id;
    const load = (i, ps, play) => {
      const same = p && i === si && p.getVideoData && p.getVideoData().video_id === vid(i);
      si = i; want = play; pend = ps; pendAt = Date.now(); if (!p) return;
      if (same) { p.seekTo(ps, true); play ? p.playVideo() : p.pauseVideo(); return; }
      const o = { videoId: vid(i), startSeconds: ps, endSeconds: S.segs[i][2] };
      play ? p.loadVideoById(o) : p.cueVideoById(o);
    };
    const now = () => {
      try { const t = p.getCurrentTime(); if (pend != null && Math.abs(t - pend) > 2 && Date.now() - pendAt < 5000) return pend; pend = null; return t || S.segs[si][1]; }
      catch { return pend != null ? pend : S.segs[si][1]; }
    };
    const eng = {
      kind: 'youtube', onend: null,
      paused: () => { try { const s = p.getPlayerState(); return s !== 1 && s !== 3; } catch { return !want; } },
      where: () => [S.segs[si][0], now()],
      time: () => S.off[si] + Math.max(0, Math.min(now(), S.segs[si][2]) - S.segs[si][1]),
      seek: (t, play = !eng.paused()) => { const [i, ps] = abLocate(S, Math.max(0, Math.min(S.total - 0.5, t))); load(i, ps, play); },
      play: () => { want = true; if (eng.time() >= S.total - 1) return eng.seek(0, true); try { p.playVideo(); } catch {} },
      pause: () => { want = false; try { p.pauseVideo(); } catch {} },
      setRate: (r) => { rate = r; try { p.setPlaybackRate(r); } catch {} },
      setVolume: (v) => { try { p.setVolume(Math.round(v * 100)); } catch {} },
      destroy: () => { try { p.destroy(); } catch {} },
    };
    const [i0, ps0] = abLocate(S, startAt); si = i0; pend = ps0; pendAt = Date.now() + 60000;
    const ready = location.protocol === 'file:' ? Promise.reject(new Error('file')) : loadYT();
    eng.ready = ready.then(() => new Promise((res) => {
      if (!host.isConnected) return res(false);
      p = new YT.Player(host, { videoId: vid(si), playerVars: { rel: 0, playsinline: 1, modestbranding: 1, start: Math.floor(ps0), end: Math.ceil(S.segs[si][2]) },
        events: { onReady: () => { try { p.setPlaybackRate(rate); } catch {} pendAt = Date.now(); res(true); },
          onStateChange: (e) => { if (e.data === 0) { if (si + 1 < S.segs.length) load(si + 1, S.segs[si + 1][1], true); else eng.onend && eng.onend(); } } } });
    }));
    return eng;
  }
  function abPlain(A, S, box) { // last resort (no iframe API): one plain embed per segment
    box.innerHTML = S.segs.map(([pt, s, e]) => `<div class="embed"><iframe src="https://www.youtube-nocookie.com/embed/${A.parts[pt].id}?${new URLSearchParams({ rel: 0, playsinline: 1, start: Math.floor(s), end: Math.ceil(e) })}" allow="encrypted-media; picture-in-picture; fullscreen" allowfullscreen loading="lazy" title="الكتاب مسموعًا"></iframe></div>`).join('');
  }

  // a search hit on the book's text opens the lesson's player at that line: sessionStorage['binaa-ab-go'] = {lid, part, t}
  function abTakeGo(lid, S) {
    let g = null; try { g = JSON.parse(sessionStorage.getItem('binaa-ab-go') || 'null'); sessionStorage.removeItem('binaa-ab-go'); } catch {}
    if (!g || g.lid !== lid) return null;
    const i = S.segs.findIndex((x) => x[0] === g.part && g.t >= x[1] - 0.5 && g.t <= x[2] + 0.5);
    return i < 0 ? null : S.off[i] + Math.max(0, g.t - S.segs[i][1]);
  }
  function mountAudiobook(l, A, cid, slot) {
    const L = A.lessons[l.id]; if (!L || !L.segs.length) return slot.remove();
    const S = abSegs(L); const key = `${l.id}|book`;
    const pageList = A.pages.filter((x) => (L.from == null || x[0] >= L.from) && (L.to == null || x[0] <= L.to));
    const byTime = [...pageList].sort((a, b) => a[1] - b[1] || a[2] - b[2]);
    const pFirst = pageList.length ? pageList[0][0] : null, pLast = pageList.length ? pageList[pageList.length - 1][0] : null;
    const range = `صـ ${L.from == null ? 'البداية' : arNum(L.from)} – ${L.to == null ? 'النهاية' : arNum(L.to)}`;
    const src = `https://www.youtube.com/watch?v=${A.parts[S.segs[0][0]].id}&t=${Math.floor(S.segs[0][1])}s`;
    const credit = A.ai ? `قراءة آلية (ليست بصوت بشر): ${esc(A.reader || '')} — ${esc(A.credit || '')}`
      : `التسجيل: ${A.reader ? `بصوت ${esc(A.reader)} — ` : ''}${esc(A.credit || A.channel || '')} · <a href="${esc(src)}" target="_blank" rel="noopener">المصدر على يوتيوب ↗</a>`;
    const bar = (full) => `<input type="range" class="ab-seek" data-ab-seek min="0" max="${Math.floor(S.total)}" step="1" value="0" aria-label="موضع الاستماع">
      ${full ? '<div class="row spread small num ab-times"><span data-ab-el dir="ltr">0:00</span><span data-ab-rem dir="ltr"></span></div>' : ''}`;
    slot.innerHTML = html`<div class="card ab" id="ab">
      <div class="ab-h"><div class="ab-title"><b>🎧 الكتاب مسموعًا</b><span class="muted small">${range} · ${clock(S.total)}${L.approx ? ' · <span class="chip gold" title="لا تتوفر نسخة PDF كاملة محليًا لمطابقة الصفحات">حدود الدرس تقريبية</span>' : ''}</span></div>
        <div class="seg" role="group" aria-label="طريقة الاستماع"><button data-abm="read" class="on" aria-pressed="true">📖 اقرأ واستمع</button><button data-abm="listen" aria-pressed="false">🎧 استماع فقط</button></div></div>
      <div class="ab-yt" data-ab-yt hidden><div class="embed"><div></div></div></div>
      <div class="ab-bar" data-ab-bar>
        <button class="ab-btn ab-main" data-ab="toggle" aria-label="تشغيل">▶</button>
        <button class="ab-btn" data-ab="back" dir="ltr" aria-label="رجوع ١٥ ثانية">−١٥</button>
        <button class="ab-btn" data-ab="fwd" dir="ltr" aria-label="تقديم ١٥ ثانية">+١٥</button>
        ${bar(false)}
        <span class="ab-time num small" data-ab-time dir="ltr">0:00 / ${clock(S.total)}</span>
        <button class="ab-btn" data-ab="speed" dir="ltr" aria-label="سرعة التشغيل">1×</button>
      </div>
      <div class="ab-page" data-ab-pagebox hidden>
        <div class="row spread ab-pg-h"><span class="small">صفحة <b class="num" data-ab-pg>—</b></span>
          <span class="row"><button class="btn small ghost" data-ab="follow" hidden>↺ إلى موضع القارئ</button><button class="btn small ghost" data-ab="frompage" hidden>▶ استمع من هذه الصفحة</button>
            <button class="btn small ghost" data-ab="pgprev" aria-label="الصفحة السابقة">→</button><button class="btn small ghost" data-ab="pgnext" aria-label="الصفحة التالية">←</button></span></div>
        <div class="ab-img"><img data-ab-img alt="" decoding="async"></div>
      </div>
      ${(L.missing || []).map(([a, b]) => `<p class="small ab-miss">⚠ هذا التسجيل من طبعة أقدم لا تتضمن ${a === b ? `صـ ${arNum(a)}` : `صـ ${arNum(a)}–${arNum(b)}`}؛ اقرأها من الكتاب.</p>`).join('')}
      <p class="muted small ab-credit">${credit}</p>
      <p class="muted small ab-credit">من الإشراف: «حاول أن تقرأ الكتاب.. ولو جزءًا منه». الاستماع عونٌ على القراءة.</p>
      <div class="ab-full" data-ab-full role="dialog" aria-modal="true" aria-label="استماع فقط" hidden>
        <div class="ab-full-top"><button class="btn small ghost" data-ab="close">✕ إغلاق</button>
          <div class="ab-full-title"><b>${esc(A.book)}</b><span class="muted small">الدرس ${arNum(lessonNo[l.id])} · ${range}</span></div>
          <button class="btn small ghost" data-ab="sleep" aria-label="مؤقت الإيقاف">⏾ <span data-ab-sleep>مؤقت</span></button></div>
        <div class="ab-cap reading" data-ab-cap></div>
        <div class="ab-full-bottom">
          <div class="muted small">صفحة <b class="num" data-ab-pg>—</b></div>
          ${bar(true)}
          <div class="ab-full-ctrl"><button class="ab-btn" data-ab="speed" dir="ltr" aria-label="سرعة التشغيل">1×</button><button class="ab-btn" data-ab="back" dir="ltr" aria-label="رجوع ١٥ ثانية">−١٥</button>
            <button class="ab-btn ab-main" data-ab="toggle" aria-label="تشغيل">▶</button><button class="ab-btn" data-ab="fwd" dir="ltr" aria-label="تقديم ١٥ ثانية">+١٥</button>
            <button class="ab-btn" data-ab="sleep" aria-label="مؤقت الإيقاف">⏾</button></div>
          <p class="muted small ab-credit">${credit}</p></div>
      </div></div>`;
    const card = slot.querySelector('.ab'); const full = card.querySelector('[data-ab-full]');
    const all = (s) => card.querySelectorAll(s);
    const saved = getPos(key, l.id); const go = abTakeGo(l.id, S); const startAt = go != null ? go : saved && saved < S.total - 5 ? saved : 0;
    let eng = null, rate = Number(state.settings.speed) || 1, follow = true, shown = null, sleepAt = 0, sleepIdx = 0, book = null, fading = false;
    const pageAt = (where) => { let pg = null; for (const x of byTime) { if (x[1] < where[0] || (x[1] === where[0] && x[2] <= where[1] + 0.5)) pg = x; else break; } return pg || pageList[0] || null; };
    const imgOf = (p) => `media/books/${cid}/pages/${p + (A.offset || 0)}.jpg`;
    const img = card.querySelector('[data-ab-img]'); const pagebox = card.querySelector('[data-ab-pagebox]');
    const showPage = (p) => {
      if (p == null || p === shown) return; shown = p;
      all('[data-ab-pg]').forEach((b) => (b.textContent = arNum(p)));
      if (A.pageImages && !pagebox.dataset.off) { img.src = imgOf(p); img.alt = `صفحة ${arNum(p)} من ${A.book}`; const nx = new Image(); nx.src = imgOf(p + 1); }
      renderCaptions(true);
    };
    img.addEventListener('load', () => { pagebox.hidden = false; }, { once: true });
    img.addEventListener('error', () => { pagebox.hidden = true; pagebox.dataset.off = '1'; }); // no page images here (deploy copy)
    const capBox = card.querySelector('[data-ab-cap]'); let capPage = null, capLine = -1;
    function renderCaptions(force) {
      if (full.hidden || !eng) return;
      const where = eng.where(); const pg = book && book.pages[String(shown)];
      if (!pg) { if (force || capPage !== -1) { capPage = -1; capBox.innerHTML = `<p class="ab-cap-none">صفحة <b class="num">${shown != null ? arNum(shown) : '—'}</b><br><span class="muted small">${book === false || !A.pageImages ? 'نص الصفحة غير متوفر هنا؛ استمع فقط.' : 'جارٍ تحميل النص…'}</span></p>`; } return; }
      if (capPage !== shown) { capPage = shown; capLine = -1; capBox.innerHTML = pg.lines.map((t, i) => { const ref = pg.v && pg.v[i]; return `<p data-i="${i}"${t === '﴿…﴾' || ref ? ' class="ab-verse"' : ''}>${esc(t)}${ref ? `<small class="ab-ref">${esc(ref)}</small>` : ''}</p>`; }).join(''); }
      let i = 0; pg.t.forEach((t, k) => { if (t[0] < where[0] || (t[0] === where[0] && t[1] <= where[1])) i = k; });
      if (i === capLine) return; capLine = i;
      capBox.querySelectorAll('p.now').forEach((p) => p.classList.remove('now'));
      const p = capBox.querySelector(`p[data-i="${i}"]`); if (p) { p.classList.add('now'); p.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); }
    }
    const loadBook = () => { if (book !== null || !A.pageImages) return; book = undefined; fetch(`media/books/${cid}/book.json`).then((r) => (r.ok ? r.json() : false)).catch(() => false).then((b) => { book = b; renderCaptions(true); }); };
    const setRateUI = () => all('[data-ab="speed"]').forEach((b) => (b.textContent = `${rate}×`));
    const sleepLabel = () => { const m = sleepAt ? Math.max(1, Math.ceil((sleepAt - Date.now()) / 60000)) : 0; card.querySelector('[data-ab-sleep]').textContent = m ? `بعد ${arNum(m)} د` : 'مؤقت'; all('[data-ab="sleep"]').forEach((b) => b.classList.toggle('on', !!m)); };
    const ms = 'mediaSession' in navigator ? navigator.mediaSession : null;
    function tick() {
      if (!eng) return;
      const t = eng.time(); const paused = eng.paused();
      all('[data-ab="toggle"]').forEach((b) => { b.textContent = paused ? '▶' : '❚❚'; b.setAttribute('aria-label', paused ? 'تشغيل' : 'إيقاف مؤقت'); });
      all('[data-ab-seek]').forEach((r) => { if (document.activeElement !== r) r.value = Math.floor(t); });
      card.querySelector('[data-ab-time]').textContent = `${clock(t)} / ${clock(S.total)}`;
      const el = card.querySelector('[data-ab-el]'); if (el) { el.textContent = clock(t); card.querySelector('[data-ab-rem]').textContent = '−' + clock(S.total - t); }
      const pg = pageAt(eng.where());
      if (pg && (follow || !full.hidden)) showPage(pg[0]);
      renderCaptions(false);
      if (!paused) savePos(l.id, key, t);
      if (sleepAt && Date.now() >= sleepAt && !fading) { // calm stop: fade out over 8 s
        fading = true; let v = 1; const f = setInterval(() => { v -= 0.1; if (v <= 0 || !eng) { clearInterval(f); eng && (eng.pause(), eng.setVolume(1)); fading = false; sleepAt = 0; sleepIdx = 0; sleepLabel(); } else eng.setVolume(v); }, 800);
      } else if (sleepAt) sleepLabel();
      if (ms && eng.kind === 'local' && ms.setPositionState) { try { ms.setPositionState({ duration: S.total, playbackRate: rate, position: Math.min(t, S.total) }); } catch {} }
    }
    const act = {
      toggle: () => (eng.paused() ? eng.play() : eng.pause()),
      back: () => seekTo(eng.time() - 15),
      fwd: () => seekTo(eng.time() + 15),
      speed: () => { rate = AB_SPEEDS[(AB_SPEEDS.indexOf(rate) + 1) % AB_SPEEDS.length]; eng.setRate(rate); setRateUI(); setSetting('speed', rate); },
      sleep: () => { sleepIdx = (sleepIdx + 1) % AB_SLEEP.length; sleepAt = AB_SLEEP[sleepIdx] ? Date.now() + AB_SLEEP[sleepIdx] * 60000 : 0; sleepLabel(); toast(sleepAt ? `يتوقف الاستماع بعد ${arNum(AB_SLEEP[sleepIdx])} دقيقة` : 'أُلغي مؤقت الإيقاف'); },
      pgprev: () => flip(-1), pgnext: () => flip(1),
      follow: () => { follow = true; shown = null; tick(); flipUI(); },
      frompage: () => { const x = pageList.find((y) => y[0] === shown); if (!x) return; let tt = null; S.segs.forEach(([pt, s, e], i) => { if (tt == null && pt === x[1] && x[2] >= s - 1 && x[2] <= e) tt = S.off[i] + Math.max(0, x[2] - s); }); if (tt != null) { seekTo(tt, true); follow = true; flipUI(); } },
      close: () => setMode('read'),
    };
    function flipUI() { card.querySelector('[data-ab="follow"]').hidden = follow; card.querySelector('[data-ab="frompage"]').hidden = follow; }
    function flip(d) {
      if (shown == null) return; const p = shown + d;
      if ((pFirst != null && p < pFirst) || (pLast != null && p > pLast)) return;
      follow = false; showPage(p); flipUI();
    }
    let lastFocus = null;
    function setMode(m) {
      all('[data-abm]').forEach((b) => { const on = b.dataset.abm === m; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
      if (m === 'listen') {
        lastFocus = document.activeElement; full.hidden = false; root.classList.add('ab-open'); loadBook(); follow = true; flipUI(); shown = null; tick(); renderCaptions(true);
        full.querySelector('.ab-main').focus();
      } else if (!full.hidden) { full.hidden = true; root.classList.remove('ab-open'); capPage = null; lastFocus && lastFocus.focus && lastFocus.focus(); }
    }
    card.addEventListener('click', (e) => {
      const m = e.target.closest('[data-abm]'); if (m) return setMode(m.dataset.abm);
      const b = e.target.closest('[data-ab]'); if (b && eng && act[b.dataset.ab]) act[b.dataset.ab]();
    });
    const seekTo = (t, play) => { t = Math.max(0, Math.min(S.total - 1, t)); eng.seek(t, play ?? !eng.paused()); savePos(l.id, key, t); };
    card.addEventListener('input', (e) => { if (e.target.matches('[data-ab-seek]')) card.querySelector('[data-ab-time]').textContent = `${clock(e.target.value)} / ${clock(S.total)}`; });
    card.addEventListener('change', (e) => { if (e.target.matches('[data-ab-seek]') && eng) { seekTo(Number(e.target.value)); all('[data-ab-seek]').forEach((r) => (r.value = e.target.value)); } });
    const onKey = (e) => {
      if (full.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); setMode('read'); }
      else if (e.code === 'Space' && !e.target.closest('input[type=range]')) { e.preventDefault(); act.toggle(); }
      else if (e.key === 'ArrowLeft' && !e.target.closest('input')) { e.preventDefault(); act.fwd(); } // RTL: left = forward
      else if (e.key === 'ArrowRight' && !e.target.closest('input')) { e.preventDefault(); act.back(); }
      else if (e.key === 'Tab') { const f = focusables(full); if (!f.length) return; if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); } }
    };
    document.addEventListener('keydown', onKey, true);
    const start = (local) => {
      if (!slot.isConnected) return;
      if (local) eng = abLocal(A, S);
      else if (A.ai) { // AI-read audio has no YouTube copy: only where the files are on disk
        card.querySelector('[data-ab-bar]').hidden = true; card.querySelector('[data-ab-pagebox]').hidden = true;
        card.querySelector('.ab-credit').insertAdjacentHTML('beforebegin', '<p class="muted small ab-miss">الصوت غير متوفر في هذه النسخة بعد.</p>'); return;
      } else {
        const box = card.querySelector('[data-ab-yt]'); box.hidden = false;
        eng = abYouTube(A, S, box.querySelector('.embed > div'), startAt);
        eng.ready.catch(() => { eng = null; card.querySelector('[data-ab-bar]').hidden = true; abPlain(A, S, box); });
      }
      eng.setRate(rate); setRateUI();
      if (local) eng.seek(startAt, false);
      eng.onend = () => { savePos(l.id, key, S.total); toast('انتهى مقطع هذا الدرس من الكتاب'); };
      if (ms && local) {
        ms.metadata = new MediaMetadata({ title: `${A.book} — الدرس ${lessonNo[l.id]}`, artist: A.reader || A.channel || '', album: 'البناء المنهجي', artwork: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' }] });
        const h = { play: () => eng.play(), pause: () => eng.pause(), seekbackward: () => act.back(), seekforward: () => act.fwd(), seekto: (d) => d.seekTime != null && eng.seek(d.seekTime), stop: () => eng.pause() };
        Object.entries(h).forEach(([k, f]) => { try { ms.setActionHandler(k, f); } catch {} });
      }
      tick();
    };
    // local file present? (a 2-byte range request; the deploy copy has none → YouTube)
    fetch(abUrl(A.parts[S.segs[0][0]].file), { headers: { Range: 'bytes=0-1' } }).then((r) => { const ok = r.ok; try { r.body && r.body.cancel(); } catch {} return ok; }).catch(() => false).then(start);
    const iv = setInterval(tick, 400);
    cleanup.push(() => {
      clearInterval(iv); document.removeEventListener('keydown', onKey, true); root.classList.remove('ab-open');
      if (eng) { try { const t = eng.time(); if (t > 1) savePos(l.id, key, t); } catch {} eng.destroy(); }
      if (ms) ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'stop'].forEach((k) => { try { ms.setActionHandler(k, null); } catch {} });
      eng = null;
    });
  }

  function gallery(list) {
    return `<div class="gallery">${list.map((r) => r.kind === 'image'
      ? `<figure style="margin:0"><button data-img="${esc(encodeURI(r.src))}"><img loading="lazy" src="${esc(encodeURI(r.src))}" alt="${esc(r.title)}"></button><figcaption>${esc(r.title)}</figcaption></figure>`
      : '').join('')}</div>`;
  }

  const stageView = views.stage;
  views.stage = (n) => [stageView(n), () => (loadData('guide.js', 'GUIDE').then((G) => { const el = $('#stageGuide'); if (G && el) el.innerHTML = guideStageHtml(G, Number(n)); }), loadEnrich()).then((E) => {
    if (!E) return;
    document.querySelectorAll('[data-ecount]').forEach((el) => { const n = ((E.courses[el.dataset.ecount] || {}).items || []).length; if (n) { el.textContent = `إثراء ${n}`; el.hidden = false; } });
  })];
  const courseView = views.course;
  views.course = (id) => { const out = courseView(id); const c = courseById[id]; return c ? [out, () => mountCourseEnrich(c)] : out; };

  // program-wide FAQs, tips and announcements from the group, grouped by theme and searchable
  const THEMES_Q = [
    ['الاختبارات والدرجات', /اختبار|امتحان|درج|نتيج|معدل|تقييم|اسئله الاختبار/],
    ['الاستدراك والتأخر', /استدراك|فات|فاتني|تاخر|متاخر|تراكم|غياب|اللحاق|ابدا من/],
    ['طريقة الدراسة', /تلخيص|ملخص|تدوين|فوائد|حفظ|مذاكره|مراجعه|تنظيم|وقت|فهم|قراءه/],
    ['الكتب والمصادر', /كتاب|كتب|نسخه|pdf|شراء|طباعه|تفريغ|رابط|ملف/],
    ['المذهب والفقه', /مذهب|حنف|مالك|شافع|حنبل/],
    ['البرنامج والتسجيل', /مستوي|مرحله|تسجيل|شهاده|انتقال|بوت|الدعم|الاداره|الدفعه|برنامج/],
  ];
  const themeOf = (it) => { const t = normAr(it.title + ' ' + it.body); return (THEMES_Q.find(([, re]) => re.test(t)) || ['أخرى'])[0]; };
  views.enrich = () => [html`<h1>أسئلة وإرشادات</h1>
    <p class="muted">أسئلة عامة عن البرنامج ونصائح وإعلانات من مجموعة الطلاب التفاعلية، بعد المراجعة. المرجع دائمًا هو القناة الرسمية. أسئلة كل مادة تجدها في صفحتها.</p>
    <div class="tabs" id="enTabs">${['faq', 'tip', 'resource', 'announcement'].map((k) => `<button data-entab="${k}" class="${(sessionStorage.getItem('entab') || 'faq') === k ? 'on' : ''}">${{ faq: 'أسئلة شائعة', tip: 'نصائح', resource: 'مصادر عامة', announcement: 'إعلانات' }[k]} <span class="muted small num" data-encount="${k}"></span></button>`).join('')}</div>
    <input type="search" id="enq" placeholder="ابحث في الأسئلة والنصائح…" value="${esc(sessionStorage.getItem('enq') || '')}" style="width:100%;max-width:none;margin-bottom:10px">
    <div id="enBody" class="empty">جارٍ التحميل…</div>`, () => {
    loadEnrich().then((E) => {
      const box = $('#enBody'); if (!box) return;
      if (!E) { box.textContent = 'ملف الإثراء غير متوفر.'; return; }
      const match = (k) => (it) => (k === 'resource' ? it.kind === 'resource' || it.kind === 'summary' : k === 'announcement' ? ['announcement', 'schedule_change', 'correction'].includes(it.kind) : it.kind === k);
      const all = E.general.map((id) => E.items[id]).filter(Boolean);
      document.querySelectorAll('[data-encount]').forEach((el) => { el.textContent = `(${all.filter(match(el.dataset.encount)).length})`; });
      const k = sessionStorage.getItem('entab') || 'faq';
      const render = () => {
        const q = normAr($('#enq')?.value || ''); sessionStorage.setItem('enq', $('#enq')?.value || '');
        const its = all.filter(match(k)).filter((it) => !q || normAr(it.title + ' ' + it.body).includes(q)).filter((it) => !otherMadhhab(it));
        const groups = {};
        its.forEach((it) => (groups[themeOf(it)] ||= []).push(it));
        const order = [...THEMES_Q.map((t) => t[0]), 'أخرى'];
        box.className = '';
        box.innerHTML = its.length ? order.filter((g) => groups[g]).map((g) => `<details class="egroup" ${q || order.filter((x) => groups[x]).length === 1 ? 'open' : ''}><summary><h3>${g} <span class="muted small num">(${groups[g].length})</span></h3></summary>${groups[g].map((it) => enrichItem(it, { open: !!q })).join('')}</details>`).join('')
          : '<div class="card empty">لا نتائج.</div>';
      };
      $('#enq').oninput = () => { clearTimeout(render.t); render.t = setTimeout(render, 200); };
      render();
    });
  }];

  // optional memorization program run by the supervisors (ورد الحفاظ), tracked like lessons (item ids hifz-*)
  views.hifz = () => [html`<h1>ورد الحفظ <span class="muted small">(اختياري)</span></h1><div id="hifzBody" class="empty">جارٍ التحميل…</div>`, () => {
    loadData('hifz.js', 'HIFZ').then((H) => {
      const box = $('#hifzBody'); if (!box) return;
      if (!H) { box.textContent = 'ملف الحفظ غير متوفر.'; return; }
      const tab = sessionStorage.getItem('htab') || 'manhaj';
      const tr = H.tracks[tab]; const pre = tab === 'manhaj' ? 'hifz-m-' : 'hifz-a-';
      const done = tr.items.filter((x) => isDone(pre + x.n)).length;
      const next = tr.items.find((x) => !isDone(pre + x.n));
      box.className = '';
      box.innerHTML = html`<p class="muted">${esc(H.source)}.${H.intro ? ' ' + esc(H.intro) : ''}</p>
        <div class="tabs">${Object.entries(H.tracks).map(([k, t]) => `<button data-htab="${k}" class="${k === tab ? 'on' : ''}">${esc(t.title)} <span class="muted small num">(${t.items.length})</span></button>`).join('')}</div>
        <div class="card"><div class="row spread small"><span>${esc(tr.note)} · حفظت ${done} من ${tr.items.length}</span><span class="num">${pct(done, tr.items.length)}%</span></div>${bar(pct(done, tr.items.length), done === tr.items.length)}
          ${next ? `<p class="small" style="margin:8px 0 0">التالي: <a href="#hifz-${pre}${next.n}" data-hjump="${pre}${next.n}">${esc(next.label || 'الجزء ' + next.n)}</a></p>` : ''}</div>
        <div class="section">${tr.items.map((x) => { const id = pre + x.n; const d = isDone(id); return `<div class="card hz${d ? ' is-done' : ''}" id="hifz-${id}">
          <div class="row spread"><div class="row"><button class="check${d ? ' on' : ''}" data-done="${id}" aria-label="حفظت">✓</button><b>${esc(x.label || 'الجزء ' + x.n)}</b></div><span class="muted small">${gShort(x.date)}</span></div>
          ${x.bab ? `<div class="muted small">${esc(x.bab)}${x.hadith ? ' · ' + esc(x.hadith) : ''}</div>` : ''}
          <p class="reading hz-text">${esc(x.text)}</p>${x.takhrij ? `<div class="muted small">${esc(x.takhrij)}</div>` : ''}
          ${x.video && !groupOnly(x.video) ? `<video controls preload="none" src="${esc(encodeURI(x.video))}"></video>` : x.video ? '<div class="muted small">🎬 الفيديو في المنشور الأصلي</div>' : ''}
          <div class="esrc"><a href="${esc(x.link)}" target="_blank" rel="noopener">المنشور الأصلي</a></div></div>`; }).join('')}</div>`;
    });
  }];

  // ---------------------------------------------------------------- الدليل (guide.js, curated; every entry cites its sources)
  const srcLabel = (G, code) => {
    const [k, ...rest] = String(code).split(' ');
    const base = (G.sourceNames || {})[k] || k;
    const d = rest.join(' ');
    return d && /^\d{4}-\d{2}-\d{2}/.test(d) ? `${base} (${gShort(d.slice(0, 10))}${d.length > 10 ? ' ' + d.slice(10).trim() : ''})` : d ? `${base}: ${d}` : base;
  };
  const srcLine = (G, list) => (list && list.length ? `<div class="esrc">المصدر: ${list.map((x) => esc(srcLabel(G, x))).join(' · ')}</div>` : '');
  const ulist = (arr) => (arr && arr.length ? `<ul class="reading">${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
  function guideCourseHtml(G, title) {
    const g = G.courses[title]; if (!g) return '';
    return html`<div class="card section guide-card"><h2>عن المادة <span class="muted small">(الدليل)</span></h2>
      <div class="row" style="gap:6px">${g.section ? `<span class="chip teal">${esc(g.section)}</span>` : ''}${g.teacher ? `<span class="chip">${esc(g.teacher)}</span>` : ''}${g.note ? `<span class="chip">${esc(g.note)}</span>` : ''}</div>
      ${g.objectives ? `<h3>مقاصد تقرير هذه المادة</h3>${ulist(g.objectives)}` : ''}
      ${g.required ? `<h3>المطلوب من الطالب — قسم واجب</h3>${ulist(g.required)}` : ''}
      ${g.recommended ? `<h3>قسم مستحب</h3>${ulist(g.recommended)}` : ''}
      ${g.takeaways ? `<h3>نخرج مما سبق</h3>${ulist(g.takeaways)}` : ''}
      ${!g.objectives ? '<p class="muted small">لم تُنشر صورة «مقاصد» لهذه المادة في القناة؛ المعروض من جدول المرحلة.</p>' : ''}
      ${srcLine(G, g.sources)}</div>`;
  }
  function guideStageHtml(G, n) {
    const st = G.stages[n]; if (!st) return '';
    const ex = G.exams.list.filter((e) => e.stage === n);
    return html`<details class="card section guide-card"><summary><b>عن هذه المرحلة</b> <span class="muted small">(الدليل)</span></summary>
      <p class="reading">${esc(st.brief)}</p>
      ${st.focus ? `<div class="row" style="gap:6px">${st.focus.map((f) => `<span class="chip">${esc(f)}</span>`).join('')}</div>` : ''}
      ${st.books ? `<h3>كتب المرحلة</h3>${ulist(st.books.list)}<p class="small">${esc(st.books.where)}: <a href="${esc(st.books.url)}" target="_blank" rel="noopener">${esc(st.books.url.replace(/^https?:\/\//, ''))} ↗</a></p>${srcLine(G, st.books.sources)}` : ''}
      ${st.maqasid ? `<h3>توضيحات «${esc(st.maqasid.title)}»</h3>${ulist(st.maqasid.objectives)}` : ''}
      ${st.upcoming ? `<h3>مواد قادمة في هذه المرحلة</h3><div class="list">${st.upcoming.map((u) => `<div class="li"><span></span><div><b>${esc(u.title)}</b><div class="meta">${esc(u.teacher)} · ${esc(u.section)} · ${esc(u.when)}</div></div><span></span></div>`).join('')}</div>` : ''}
      ${ex.length ? `<h3>الاختبارات</h3>${ex.map((e) => `<p class="small"><b>${esc(e.title)}</b>: ${gShort(e.date)} – ${gShort(e.end)}. ${esc(e.note)}</p>`).join('')}` : ''}
      ${srcLine(G, st.sources)}</details>`;
  }
  views.guide = () => [html`<h1>دليل الدراسة</h1><p class="muted small">كيف تدرس في البرنامج، من كلام البرنامج نفسه. لاستعمال الموقع نفسه انظر <a href="#/help">🧭 استخدام المنصة</a>.</p><div id="guideBody" class="empty">جارٍ التحميل…</div>`, () => {
    Promise.all([loadData('guide.js', 'GUIDE'), loadEnrich()]).then(([G, E]) => {
      const box = $('#guideBody'); if (!box) return;
      if (!G) { box.textContent = 'ملف الدليل غير متوفر.'; return; }
      const P = G.program; const today = localISO();
      const tips = E ? E.general.map((id) => E.items[id]).filter((it) => it && it.kind === 'tip' && it.from === 'إشراف').slice(0, 20) : [];
      const toc = [['g-about', 'عن البرنامج'], ['g-study', 'كيف تدرس'], ['g-exams', 'الاختبارات'], ['g-stages', 'المراحل'], ['g-courses', 'المواد'], ['g-tips', 'نصائح الإشراف'], ['g-src', 'المصادر']];
      box.className = '';
      box.innerHTML = html`<div class="row gtoc">${toc.map(([id, t]) => `<a class="chip" href="#${id}" data-gto="${id}">${t}</a>`).join('')}</div>
        <section id="g-about" class="section"><h2>عن البرنامج</h2><p class="reading">${esc(P.overview)}</p>
          <h3>الأهداف</h3>${ulist(P.goals)}
          <h3>المساقات</h3><ul class="reading">${P.tracks.map((t) => `<li><b>${esc(t.title)}</b>: ${esc(t.note)}</li>`).join('')}</ul>
          <h3>كيف يسير البرنامج</h3>${ulist(P.howItWorks)}${srcLine(G, P.sources)}</section>
        <section id="g-study" class="section"><h2>كيف تدرس</h2>${G.howToStudy.map((h) => `<div class="card ecard"><b>${esc(h.title)}</b>${h.suggestion ? ' <span class="chip">اقتراح</span>' : ''}<p class="reading">${esc(h.text)}</p>${h.suggestion ? '' : srcLine(G, h.sources)}</div>`).join('')}</section>
        <section id="g-exams" class="section"><h2>الاختبارات</h2>${ulist(G.exams.rules)}${srcLine(G, G.exams.sources)}
          <div class="card list">${G.exams.list.map((e) => `<div class="li"><span class="chip ${e.end < today ? '' : 'gold'}">${e.end < today ? 'انتهى' : 'قادم'}</span><div><b>${esc(e.title)}</b><div class="meta">${gShort(e.date)} – ${gShort(e.end)} · ${esc(e.note)}</div></div><span></span></div>`).join('')}</div></section>
        <section id="g-stages" class="section"><h2>المراحل</h2>${C.stages.map((s) => `<h3><a href="#/stage/${s.n}">${s.title}: ${esc(s.subtitle)}</a></h3>${guideStageHtml(G, s.n).replace('<details class="card section guide-card">', '<details class="card section guide-card" open>')}`).join('')}</section>
        <section id="g-courses" class="section"><h2>المواد</h2><div class="grid cols">${C.courses.map((c) => { const g = G.courses[c.title] || {}; return `<a class="card ccard" href="#/course/${c.id}" data-ctab-go="about"><h3>${esc(c.title)}</h3><div class="muted small">${esc(g.section || '')}${g.teacher ? ' · ' + esc(g.teacher) : ''}</div><div class="foot"><span>${stageByN[c.stage].title}</span><span>${g.objectives ? 'مقاصد ✓' : ''}</span></div></a>`; }).join('')}</div></section>
        <section id="g-tips" class="section"><h2>نصائح وتوجيهات الإشراف</h2><p class="muted small">من المجموعة التفاعلية بعد المراجعة.</p>${tips.map((it) => enrichItem(it)).join('') || '<p class="muted">لا عناصر.</p>'}<p><a href="#/enrich" data-entab-go="tip">كل النصائح ←</a></p></section>
        <section id="g-src" class="section"><h2>المصادر</h2><ul class="reading">${Object.entries(G.sourceNames).map(([k, v]) => `<li><b>${esc(k)}</b>: ${esc(v)}</li>`).join('')}</ul>
          <p class="muted small">كل ما في الدليل منقول من هذه المصادر؛ وما كان من اقتراح الموقع فهو معلَّم بـ«اقتراح».</p></section>`;
    });
  }];

  // home: when the channel has not announced the next exam yet, count down to the official stage-PDF date
  const homeView = views.home;
  views.home = () => [homeView(), () => {
    // private-link mode: a gentle, dismissible nudge once there is progress worth keeping
    if (link.enabled && (!link.key || link.error) && Object.keys(state.items).length && BinaaUI.get().linkNudge !== 'off')
      $('#main').insertAdjacentHTML('afterbegin', `<div class="card linknudge"><div><b>${link.error ? 'رابطك الخاص لم يعد صالحًا.' : 'تقدّمك محفوظ على هذا الجهاز فقط.'}</b>
        <span class="muted">أنشئ رابطًا خاصًّا يفتح تقدّمك على أي جهاز، بلا اسم ولا كلمة مرور.</span></div>
        <div class="row"><a class="btn small primary" href="#/settings">أنشئ رابطي ←</a><button class="btn small" data-nudge-x aria-label="إخفاء التنبيه">✕</button></div></div>`);
    else if (link.enabled && link.key && !link.error && !linkSaved() && BinaaUI.get().linkSaveNudge !== link.key.slice(-6))
      $('#main').insertAdjacentHTML('afterbegin', `<div class="card linknudge linksavenudge"><div><b>احفظ رابطك الخاص.</b>
        <span class="muted">هو مفتاح تقدّمك الوحيد: انسخه أو أرسله لبريدك أو امسح رمزه بهاتفك، في ثوانٍ.</span></div>
        <div class="row"><a class="btn small primary" href="#/mylink">🔑 احفظه الآن ←</a><button class="btn small" data-savenudge-x aria-label="إخفاء التنبيه">✕</button></div></div>`);
    const doneN = Object.values(state.items).filter((x) => x && x.done).length;
    if (doneN >= 7 && !BinaaUI.get().shareAsk && $('#main') && !$('.shareask')) {
      const at = $('.whatsnew') || $('.daywords') || $('#main h1');
      const box = `<div class="card section shareask"><div class="row spread"><h2>زكاة العلم نشره 🌿</h2><button type="button" class="btn small ghost" data-shareask-x aria-label="إخفاء">✕</button></div>
        <p class="reading small">أنهيت <span class="num">${doneN}</span> درسًا، بارك الله فيك. أتعرف من يسلك طريق البناء المنهجي أو ينويه؟ دُلّه على المنصة، فالدالّ على الخير كفاعله.</p>
        <div class="row"><a class="btn small primary" href="#/share" data-shareask-x>📣 شارك المنصة ←</a></div></div>`;
      at ? at.insertAdjacentHTML('afterend', box) : $('#main').insertAdjacentHTML('afterbegin', box);
    }
    return homeGuide();
  }];
  const homeGuide = () => loadData('guide.js', 'GUIDE').then((G) => {
    const el = $('#homeExam'); if (!G || !el) return;
    const today = localISO();
    const e = G.exams.list.filter((x) => x.end >= today).sort((x, y) => x.date.localeCompare(y.date))[0]; if (!e) return;
    const d = Math.round((toDate(e.date) - toDate(today)) / 864e5);
    el.innerHTML = `<div class="section card exam-card"><div class="row spread"><h2>${esc(e.title)}</h2><span class="chip gold">${d <= 0 ? 'جارٍ الآن' : d === 1 ? 'غدًا' : `بعد ${d} يومًا`} · ${gShort(e.date)} – ${gShort(e.end)}</span></div>
      <p class="muted small">${esc(e.note)}</p><a href="#/guide">قواعد الاختبار في الدليل ←</a></div>`;
  });

  // «مساري» editor: draft → live preview → save into synced settings
  let planDraft = null;
  function planPreview(dr) {
    const P = computePlan(dr); if (!P) return '<p class="muted">اختر تاريخ البداية.</p>';
    const today = localISO();
    const officialEnd = studyDays[studyDays.length - 1].date;
    return html`<div class="stats">
        <div class="stat"><b>${P.count}</b><span>درسًا في خطتك</span></div>
        <div class="stat"><b>${P.perDay ? P.perDay : '≈1'}</b><span>${P.perDay ? 'دروس في كل يوم دراسي' : 'مقرر يوم من القناة في كل يوم دراسي'}</span></div>
        <div class="stat"><b class="small-b">${gShort(P.end)}</b><span>نهاية المتاح حتى الآن</span></div>
      </div>
      <div class="card section"><h3>نهاية كل مرحلة في خطتك</h3><div class="list">${C.stages.filter((st) => P.stageEnd[st.n]).map((st) => `<div class="li"><span></span><div><b>${st.title}</b><div class="meta">في خطتك ${gShort(P.stageEnd[st.n])} · عند الدفعة ${gShort(lessons.filter((l) => l.stage === st.n).map((l) => l.date).sort().pop())}</div></div><span></span></div>`).join('')}</div></div>
      ${P.warnings.length ? `<div class="card section warn-card">${P.warnings.map((w) => `<p>⚠ «${esc(w.exam.title)}» موعده ${gShort(w.exam.date)}، وخطتك تصل إلى آخر دروسه في ${gShort(w.last)}. الاختبارات بموعد الإدارة، فاختر إيقاعًا أسرع أو راجع الإدارة.</p>`).join('')}</div>` : ''}
      <p class="muted small">آخر درس منشور حتى الآن بتاريخ ${gShort(officialEnd)}؛ الدروس الجديدة تُضاف إلى خطتك تلقائيًا عند تحديث البيانات من القناة. ${P.p.from < today ? 'الدروس التي أنهيتها قبل تاريخ البداية لا تُعاد جدولتها.' : ''}</p>`;
  }
  views.plan = () => {
    const cur = state.settings.plan; const today = localISO();
    planDraft = { from: today, pace: 'cohort', perDay: 2, target: '', rest: [OFFICIAL_REST], ...(cur || {}) };
    const dr = planDraft;
    return html`<h1>مساري <span class="muted small">(خطتي الخاصة)</span></h1>
      <p class="muted">رتّب مقررات المستوى بتواريخك أنت: إن بدأت بعد الدفعة أو أردت أن تعود بعد انقطاع أو تسرع. الترتيب هو ترتيب القناة الرسمية دائمًا، ويبقى تاريخ الدفعة ظاهرًا بجانب تاريخك. <span class="chip">اقتراح</span></p>
      <div class="card section plan-form">
        <div class="field"><label for="plFrom">تاريخ البداية</label>
          <div class="row"><input type="date" id="plFrom" value="${dr.from}" data-pl="from">
            <button type="button" class="btn small" data-plset="from:${studyDays[0].date}">مع بداية الدفعة</button>
            <button type="button" class="btn small" data-plset="from:${today}">اليوم</button></div></div>
        <div class="field"><label>الإيقاع</label>
          <label class="toggle"><input type="radio" name="plPace" value="cohort" data-pl="pace" ${dr.pace === 'cohort' ? 'checked' : ''}> إيقاع الدفعة: مقرر يوم من القناة في كل يوم دراسي</label>
          <label class="toggle"><input type="radio" name="plPace" value="perday" data-pl="pace" ${dr.pace === 'perday' ? 'checked' : ''}> عدد دروس يوميًا:
            <select data-pl="perDay">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${Number(dr.perDay) === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
          <label class="toggle"><input type="radio" name="plPace" value="target" data-pl="pace" ${dr.pace === 'target' ? 'checked' : ''}> أريد أن أنهي المتاح بتاريخ:
            <input type="date" data-pl="target" value="${dr.target || ''}" min="${dr.from}"></label></div>
        <div class="field"><label>أيام الراحة</label>
          <div class="row">${WEEKDAYS.map((w, i) => `<label class="toggle"><input type="checkbox" data-plrest="${i}" ${dr.rest.includes(i) ? 'checked' : ''}> ${w}</label>`).join('')}</div>
          <span class="muted small">يوم «الاستدراك والراحة» في البرنامج هو الجمعة. «إيقاع الدفعة» يتبع تقويم الدفعة نفسه (بأيام راحته وتوقفاته)، وأيام الراحة هنا للإيقاعين الآخرين.</span></div>
      </div>
      <div id="plPreview" class="section">${planPreview(dr)}</div>
      <div class="row section"><button class="btn primary" data-plsave>حفظ خطتي</button>
        ${cur ? '<button class="btn" data-replan>⟳ أعد الجدولة من اليوم</button><button class="btn ghost" data-plclear>العودة إلى مواعيد الدفعة</button>' : ''}</div>
      <p class="muted small">تُحفظ الخطة مع تقدّمك وتتزامن بين أجهزتك.</p>`;
  };
  function planInput(e) {
    if (!planDraft || !$('#plPreview')) return false;
    const t = e.target;
    if (t.dataset.pl) planDraft[t.dataset.pl] = t.type === 'radio' ? t.value : t.value;
    else if (t.dataset.plrest !== undefined) { const i = Number(t.dataset.plrest); planDraft.rest = t.checked ? [...new Set([...planDraft.rest, i])] : planDraft.rest.filter((x) => x !== i); }
    else return false;
    if (t.dataset.pl === 'target' && t.value) { planDraft.pace = 'target'; const r = document.querySelector('input[name=plPace][value=target]'); if (r) r.checked = true; }
    if (t.dataset.pl === 'perDay') { planDraft.pace = 'perday'; const r = document.querySelector('input[name=plPace][value=perday]'); if (r) r.checked = true; }
    $('#plPreview').innerHTML = planPreview(planDraft);
    return true;
  }
  document.addEventListener('change', planInput);
  document.addEventListener('input', (e) => { if (e.target.type === 'date') planInput(e); });

  views.lesson = (id) => { const l = C.lessons[id]; if (!l) return notFound(); return [studyView(l), () => mountStudy(l)]; };
  views.majlis = (id) => { const m = majlisById[id]; if (!m) return notFound(); return [studyView(m), () => mountStudy(m)]; };

  views.majalis = () => {
    const series = [...new Set(C.majalis.map((m) => m.series))];
    const tab = sessionStorage.getItem('majTab') || series[0];
    const list = C.majalis.filter((m) => m.series === tab);
    const d = list.filter((m) => isDone(m.id)).length;
    return html`<h1>المجالس والمراجعات</h1><p class="muted">لقاءات الاستهداء بالقرآن الأسبوعية، وتسجيلات مجالس المراجعة قبل الاختبارات.</p>
      <div class="tabs">${series.map((s) => `<button data-mtab="${esc(s)}" class="${s === tab ? 'on' : ''}">${esc(s)} <span class="muted small num">(${C.majalis.filter((m) => m.series === s).length})</span></button>`)}</div>
      <div class="muted small" style="margin-bottom:8px">${d} من ${list.length} مُنجز</div>
      ${(() => {
        // number each majlis within its series and group by month; keep a distinctive title, otherwise show the number
        const fmtM = new Intl.DateTimeFormat('ar-u-nu-latn', { month: 'long', year: 'numeric' });
        const months = {};
        list.forEach((m, i) => (months[m.date.slice(0, 7)] ||= []).push([m, i + 1]));
        return Object.entries(months).map(([ym, ms]) => html`<h3 class="week-h">${fmtM.format(toDate(ym + '-15'))}</h3><div class="card list">${ms.map(([m, n]) => {
          const generic = normAr(m.title) === normAr(tab) || normAr(m.title).startsWith(normAr('مجلس'));
          return html`<div class="li${isDone(m.id) ? ' is-done' : ''}">
          <button class="check${isDone(m.id) ? ' on' : ''}" data-done="${m.id}" aria-label="تم">✓</button>
          <div><a class="title" href="#/majlis/${m.id}"><span class="num muted">${n}.</span> ${generic ? `المجلس ${n}` : esc(m.title)}</a>
            <div class="meta">${generic ? '' : esc(tab) + ' · '}${gShort(m.date)} · ${hijri(m.date)}${m.desc ? ' · ' + esc(m.desc).slice(0, 80) : ''}</div></div>${mediaIcons(m)}</div>`; })}</div>`).join('');
      })()}`;
  };

  views.review = () => {
    const list = [...lessons, ...C.majalis].filter((u) => item(u.id).review);
    return html`<h1>★ للمراجعة</h1><p class="muted">الدروس التي علّمتها للمراجعة من صفحة الدرس.</p>
      ${list.length ? `<div class="card list">${list.map((u) => (C.lessons[u.id] ? lessonRow(u) : `<div class="li"><span></span><div><a class="title" href="#/majlis/${u.id}">${esc(u.title)}</a><div class="meta">${esc(u.series)}</div></div><span></span></div>`)).join('')}</div>`
        : '<div class="card empty">لا شيء بعد. علّم أي درس بـ«للمراجعة» ليظهر هنا.</div>'}`;
  };

  function unitLabel(id) {
    if (C.lessons[id]) { const l = C.lessons[id]; return { href: `#/lesson/${id}`, title: courseById[l.course].title, sub: lessonSub(l), date: l.date, course: courseById[l.course].title }; }
    if (majlisById[id]) { const m = majlisById[id]; return { href: `#/majlis/${id}`, title: m.title, sub: m.series, date: m.date, course: m.series }; }
    return null;
  }
  function noteItem(id, note, q) {
    const u = unitLabel(id); if (!u) return '';
    let body = esc(note);
    if (q) body = body.replace(new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), (x) => `<mark>${x}</mark>`);
    return `<div class="note-item"><div class="h"><a href="${u.href}">${esc(u.title)}</a> · ${esc(u.sub)} · ${gShort(u.date)}</div><p>${body}</p></div>`;
  }

  views.notebook = () => {
    const q = sessionStorage.getItem('nbq') || '';
    const entries = Object.entries(state.items).filter(([id, i]) => i.note && unitLabel(id) && (!q || i.note.includes(q) || unitLabel(id).title.includes(q)));
    const groups = {};
    entries.sort((a, b) => a[0].localeCompare(b[0])).forEach(([id, i]) => (groups[unitLabel(id).course] ||= []).push([id, i]));
    return html`<div class="row spread"><h1>دفتري</h1><div class="row"><button class="btn" id="exportMd">⬇ تصدير الملاحظات (Markdown)</button></div></div>
      <input type="search" id="nbq" value="${esc(q)}" placeholder="ابحث في ملاحظاتك…" style="width:100%;max-width:none;margin:8px 0 4px">
      <div class="muted small">${entries.length} ملاحظة</div>
      ${entries.length ? Object.entries(groups).map(([g, list]) => html`<div class="section"><h2>${esc(g)}</h2><div class="card">${list.map(([id, i]) => noteItem(id, i.note, q))}</div></div>`).join('')
        : '<div class="card empty section">لا ملاحظات بعد. اكتب ملاحظاتك بجانب أي درس وستُجمع هنا.</div>'}`;
  };

  views.resources = () => html`<h1>الموارد</h1>
    <div class="section"><h2>عن البرنامج</h2><div class="card stack">
      <div>${esc(C.program.title)} — ${esc(C.program.level)} · ${esc(C.program.cohort)} · بإشراف ${esc(C.program.supervisor)}</div>
      ${C.resources.map((r) => r.kind === 'video' ? `<div><div class="media-h">${esc(r.title)}</div><video controls preload="metadata" src="${esc(encodeURI(r.src))}"></video></div>`
        : r.kind === 'audio' ? `<div><div class="media-h">🎧 ${esc(r.title)}</div><audio controls preload="metadata" src="${esc(encodeURI(r.src))}"></audio></div>`
        : `<a class="btn" href="${esc(encodeURI(r.src))}" target="_blank" rel="noopener">📄 ${esc(r.title)}</a>`).join('')}
    </div></div>
    <div class="section"><h2>جداول المراحل</h2><div class="row">${C.stages.map((s) => `<a class="btn" href="${esc(encodeURI(s.pdf))}" target="_blank" rel="noopener">📄 ${s.title}</a>`).join('')}</div></div>
    <div class="section"><h2>مقاصد وتوضيحات المواد</h2>${gallery([...C.stages.flatMap((s) => s.resources), ...C.courses.flatMap((c) => c.resources.map((r) => ({ ...r, title: c.title + ' — ' + r.title })))])}</div>`;

  const THEMES = [
    ['auto', 'تلقائي', 'linear-gradient(135deg,#f6f3ec 50%,#111615 50%)'], ['paper', 'ورقي', '#f6f3ec'], ['sepia', 'سيبيا', '#f1e7d0'],
    ['night', 'ليلي', '#111615'], ['amber', 'ليل دافئ', '#17120c'], ['contrast', 'تباين عالٍ', '#ffffff'],
  ];
  const FONTS = [['plex', 'بلكس (افتراضي)'], ['naskh', 'نسخ'], ['amiri', 'أميري']];
  const LHS = [['normal', 'متقارب'], ['relaxed', 'متوسط'], ['loose', 'واسع']];
  function appearanceCard() {
    const p = window.BinaaUI ? BinaaUI.get() : {};
    const theme = p.theme || 'auto', size = p.size | 0, font = p.font || 'plex', lh = p.lh || 'relaxed';
    const seg = (key, opts, cur) => `<div class="seg" role="group">${opts.map(([v, l]) => `<button type="button" data-ui="${key}:${v}" class="${String(cur) === String(v) ? 'on' : ''}" aria-pressed="${String(cur) === String(v)}">${l}</button>`).join('')}</div>`;
    return html`<div class="card section" id="appearance"><h2>المظهر والقراءة</h2>
      <div class="field"><label>السمة</label><div class="swatches" role="group" aria-label="السمة">${THEMES.map(([v, l, bg]) => `<button type="button" class="swatch${theme === v ? ' on' : ''}" data-ui="theme:${v}" aria-pressed="${theme === v}"><i style="background:${bg}"></i><span>${l}</span></button>`)}</div></div>
      <div class="field"><label>حجم خط القراءة</label>${seg('size', [[0, 'أ'], [1, 'أ+'], [2, 'أ++'], [3, 'أ+++']], size)}</div>
      <div class="field"><label>خط القراءة</label>${seg('font', FONTS, font)}</div>
      <div class="field"><label>تباعد الأسطر</label>${seg('lh', LHS, lh)}</div>
      <div class="preview reading">نموذج لنص القراءة: تظهر الملاحظات ونصوص الدروس بهذا الخط وهذا الحجم.</div>
      <p class="muted small">تُحفظ إعدادات المظهر على هذا الجهاز فقط ولا تُزامَن مع أجهزتك الأخرى.</p>
      <p><button type="button" class="btn small" data-onboard>عرض شاشة الترحيب من جديد</button></p>
      <p class="muted small desk-only">اختصارات لوحة المفاتيح في صفحة الدرس: <span class="kbd">n</span> الملاحظات · <span class="kbd">d</span> أنهيت · <span class="kbd">j</span> التالي · <span class="kbd">k</span> السابق · <span class="kbd">f</span> وضع التركيز</p>
    </div>`;
  }

  // the private link: several ways to keep it (copy, send to yourself, e-mail, a file, a QR code for the phone), a
  // «saved» mark per device (BinaaUI.linkSaved = the key's last 6 characters), and «I already have a link» on a new device
  const linkSaved = () => !!link.key && BinaaUI.get().linkSaved === link.key.slice(-6);
  const linkStateHtml = () => (linkSaved() ? '<p class="linkstate ok small">✓ حفظته بإحدى هذه الطرق. يكفي أن تجده حين تحتاجه.</p>'
    : '<p class="linkstate warn small">لم تحفظه بعد: اختر طريقة واحدة على الأقل، فالرابط لا يمكن استعادته إن ضاع.</p>');
  function markSaved() {
    if (!link.key || linkSaved()) return;
    BinaaUI.set({ linkSaved: link.key.slice(-6) });
    const n = $('.linksavenudge'); if (n) n.hidden = true;
    document.querySelectorAll('.linkstate').forEach((e) => { e.outerHTML = linkStateHtml(); });
  }
  const linkMail = () => `mailto:?subject=${encodeURIComponent('رابطي الخاص — منصة البناء المنهجي')}&body=${encodeURIComponent(`هذا رابطي الخاص لمنصة البناء المنهجي. أفتحه على أي جهاز ليظهر تقدّمي وملاحظاتي:\n\n${linkUrl()}\n\nلا أشاركه مع أحد: من يملكه يرى تقدّمي ويعدّله.`)}`;
  const restoreBox = (have) => html`<details class="linkrestore"${have ? '' : ' open'}><summary>${have ? 'افتح رابطًا آخر على هذا الجهاز' : 'عندك رابط خاص من قبل؟'}</summary>
      <p class="muted small">الصق رابطك هنا، أو افتحه مباشرة من مفضّلتك أو رسالتك، أو امسح رمزه بكاميرا الهاتف${have ? '. سيتحوّل هذا الجهاز إلى ذلك الرابط، ويُضمّ تقدّمه إليه.' : '، فيظهر تقدّمك على هذا الجهاز.'}</p>
      <div class="row"><input class="linkbox" id="linkPaste" dir="ltr" placeholder="https://…/#k=…" aria-label="الصق رابطك الخاص" autocomplete="off" spellcheck="false"><button class="btn" id="linkOpen">افتح</button></div></details>`;
  function linkCard(page) {
    if (!link.enabled) return '';
    const warn = `<ul class="linkwarn">
      <li><b>لا تشاركه</b> مع أحد: من يملكه يرى تقدّمك وملاحظاتك ويعدّلها. لمشاركة المنصة نفسها: <a href="#/share">📣 انشر المنصة</a>.</li>
      <li>على جهاز آخر: افتح الرابط (أو امسح الرمز)، فيُحمَّل تقدّمك.</li>
      <li>تجده دائمًا في <a href="#/mylink">🔑 رابطي الخاص</a> من القائمة، ما دام هذا الجهاز مربوطًا.</li></ul>`;
    if (!link.key || link.error) return html`<div class="card section" id="linkCard"><h2>رابطك الخاص</h2>
      ${link.error ? '<p class="warnbox">الرابط المحفوظ على هذا الجهاز لم يعد صالحًا (استُبدل أو حُذف). تقدّمك على هذا الجهاز باقٍ، ويُضمّ إلى رابط جديد إن أنشأته.</p>' : ''}
      <p class="muted">رابط واحد يفتح تقدّمك على أي جهاز: لا اسم ولا بريد ولا كلمة مرور، فالرابط نفسه هو المفتاح. لا يُحفظ على الخادم إلا بصمته، لا الرابط.</p>
      <button class="btn primary" id="linkCreate">أنشئ رابطي الخاص</button>
      ${Object.keys(state.items).length ? '<p class="muted small">سيُضمّ تقدّمك المحفوظ على هذا الجهاز إلى الرابط.</p>' : ''}
      ${restoreBox(false)}</div>`;
    const url = linkUrl(), open = link.shown || page;
    return html`<div class="card section" id="linkCard"><h2>رابطك الخاص</h2>
      ${open ? html`<input class="linkbox" id="linkBox" readonly value="${esc(url)}" dir="ltr" aria-label="رابطك الخاص">
        <p class="muted small">احفظه بطريقة واحدة على الأقل:</p>
        <div class="row linksave">
          <button class="btn primary" id="linkCopy">📋 نسخ الرابط</button>
          ${navigator.share ? '<button class="btn" id="linkShare">📤 أرسله لنفسي…</button>' : ''}
          <a class="btn" href="${esc(linkMail())}" data-link-saved>✉ إلى بريدي</a>
          <button class="btn" id="linkFile" title="ملف صغير يفتح رابطك حين تضغطه">⬇ احفظه في ملف</button>
          <button class="btn" id="linkQr" aria-expanded="false" aria-controls="linkQrBox">▦ رمز QR للهاتف</button>
          ${page ? '' : '<button class="btn ghost" id="linkHide">إخفاء</button>'}</div>
        <div class="qrbox" id="linkQrBox" hidden><div class="qrimg"></div><p class="muted small">امسحه بكاميرا هاتفك فيفتح تقدّمك عليه. يُرسم على جهازك، ولا يُرسل الرابط إلى أي مكان. لا تعرضه لغيرك.</p></div>
        ${linkStateHtml()}${warn}`
      : html`<p class="muted">تقدّمك مربوط برابط خاص ينتهي بـ <span class="num" dir="ltr">…${esc(link.key.slice(-4))}</span>، ويتزامن على كل جهاز تفتحه عليه.</p>
        <div class="row"><button class="btn" id="linkShow">إظهار الرابط وطرق حفظه</button><a class="btn ghost" href="#/mylink">🔑 صفحة رابطي</a></div>${linkStateHtml()}`}
      ${page ? restoreBox(true) : ''}
      <details class="linkmore"><summary>خيارات أخرى</summary>
        <div class="row">
          <button class="btn" id="linkRotate" title="ينشئ رابطًا جديدًا بالتقدّم نفسه ويُبطل القديم">رابط جديد (يُبطل القديم)</button>
          <button class="btn" id="linkForget">فصل هذا الجهاز</button>
          <button class="btn" id="linkDelete" style="color:var(--warn)">حذف بياناتي من الخادم</button>
        </div>
        <p class="muted small">«رابط جديد» إن ظننت أن رابطك وصل إلى غيرك. «فصل هذا الجهاز» يزيل الرابط وتقدّمك من هذا الجهاز فقط ويبقيهما على الخادم. «حذف بياناتي» يمحو تقدّمك من الخادم ونسخه الاحتياطية نهائيًّا.</p>
      </details></div>`;
  }
  // «انشر المنصة»: the site's public address only (never #k=…). Share buttons are plain links/intents: nothing is sent
  // anywhere until the student presses one, and the platform learns nothing about who shared with whom.
  const SITE = () => location.origin + '/';
  const shareText = () => `زكاة العلم نشره 🌿
منصة مجانية لطلاب «البناء المنهجي»: مقرر كل يوم كما تنشره القناة الرسمية، والمحاضرات مع تفريغها، وبعض الكتب مسموعة، وخطة تناسب وقتك، وتذكير يومي، وتعمل دون إنترنت. بلا حساب ولا إعلانات.
(منصة طلابية غير رسمية، تعرض محتوى البرنامج كما هو)
${SITE()}`;
  function sharePlatform(how) {
    const text = ($('#shareMsg') && $('#shareMsg').value.trim()) || shareText(), url = SITE(), en = encodeURIComponent;
    const go = (u) => window.open(u, '_blank', 'noopener');
    if (how === 'native') return navigator.share({ title: 'منصة البناء المنهجي', text }).catch(() => {});
    if (how === 'copy') return navigator.clipboard.writeText(text).then(() => toast('نُسخت الرسالة، فألصقها حيث شئت.'), () => { $('#shareMsg').select(); document.execCommand('copy'); toast('نُسخت الرسالة.'); });
    if (how === 'copyurl') return navigator.clipboard.writeText(url).then(() => toast('نُسخ رابط المنصة.'), () => prompt('انسخ الرابط:', url));
    if (how === 'wa') return go(`https://wa.me/?text=${en(text)}`);
    if (how === 'tg') return go(`https://t.me/share/url?url=${en(url)}&text=${en(text.replace(url, '').trim())}`);
    if (how === 'x') return go(`https://x.com/intent/post?text=${en(text)}`);
    if (how === 'mail') { location.href = `mailto:?subject=${en('منصة البناء المنهجي')}&body=${en(text)}`; return; }
    if (how === 'qr') { const b = $('#shareQr'); b.hidden = !b.hidden; if (!b.hidden && !b.querySelector('svg')) b.querySelector('.qrimg').innerHTML = BinaaQR.svg(url, 'رمز المنصة'); return; }
    if (how === 'qrsave') return download('منصة-البناء-المنهجي-QR.svg', BinaaQR.svg(url, 'منصة البناء المنهجي'), 'image/svg+xml');
  }
  function shareLesson(id) {
    const l = C.lessons[id]; if (!l) return;
    const c = C.courses.find((x) => x.id === l.course), url = `${SITE()}#/lesson/${id}`;
    const text = `${c ? c.title : ''}${l.portion ? ' — ' + l.portion : ''}\nمن مقرر «البناء المنهجي» على منصة الطلاب:`;
    if (navigator.share) return navigator.share({ title: c ? c.title : 'درس', text, url }).catch(() => {});
    navigator.clipboard.writeText(`${text}\n${url}`).then(() => toast('نُسخ رابط الدرس (رابط الدرس فقط، لا رابطك الخاص).'), () => prompt('انسخ رابط الدرس:', url));
  }
  views.share = () => html`<h1>📣 انشر المنصة</h1>
    <div class="card section sharehero"><h2>زكاة العلم نشره</h2>
      <p class="reading">من دلّ على خير فله مثل أجر فاعله. إن نفعتك المنصة فدُلّ عليها زملاءك في الدفعة، ومن ينوي الالتحاق بالبرنامج، ومن يحب أن يتعلم.</p>
      <div class="row shareurl"><input class="linkbox" readonly dir="ltr" value="${esc(SITE())}" aria-label="رابط المنصة"><button class="btn" data-share="copyurl">نسخ الرابط</button></div></div>
    <div class="card section"><h2>رسالة جاهزة</h2><p class="muted small">عدّلها كما تحب، ثم اختر أين ترسلها.</p>
      <textarea class="notes" id="shareMsg" rows="6" aria-label="نص الرسالة">${esc(shareText())}</textarea>
      <div class="row section sharebtns">
        ${navigator.share ? '<button class="btn primary" data-share="native">📤 مشاركة…</button>' : ''}
        <button class="btn${navigator.share ? '' : ' primary'}" data-share="copy">📋 نسخ الرسالة</button>
        <button class="btn" data-share="wa">واتساب</button>
        <button class="btn" data-share="tg">تيليجرام</button>
        <button class="btn" data-share="x">X</button>
        <button class="btn" data-share="mail">✉ بريد</button></div></div>
    <div class="card section"><h2>وجهًا لوجه</h2><p class="muted small">في الحلقة أو المسجد أو اللقاء: اعرض الرمز على من بجوارك فيمسحه بكاميرا هاتفه.</p>
      <div class="row"><button class="btn" data-share="qr" aria-controls="shareQr">▦ اعرض رمز QR</button><button class="btn ghost" data-share="qrsave">⬇ حفظ الرمز صورة</button></div>
      <div class="qrbox" id="shareQr" hidden><div class="qrimg"></div></div></div>
    <div class="card section"><h2>شارك درسًا بعينه</h2><p class="muted small">في رأس كل درس زر «↗ شارك» يرسل رابط ذلك الدرس فقط.</p>
      <p class="warnbox small">شارك رابط المنصة أو الدرس، <b>لا رابطك الخاص</b> (🔑): ذاك مفتاح تقدّمك أنت. ولكلّ من يفتح المنصة رابطه الخاص.</p>
      <p class="muted small">${DISCLAIMER}</p></div>`;
  views.mylink = () => html`<h1>🔑 رابطي الخاص</h1>
    <p class="muted reading">لا حساب ولا كلمة مرور في المنصة: رابطك الخاص هو مفتاح تقدّمك وملاحظاتك. هنا تجده متى احتجته، وتحفظه، وتفتحه على جهاز آخر.</p>
    ${link.enabled ? linkCard(true) : '<div class="card empty">تقدّمك محفوظ في هذا المتصفح فقط: هذه النسخة من الموقع لا تعمل بالروابط الخاصة.</div>'}
    ${link.enabled ? html`<div class="card section"><h2>ضاع رابطي؟</h2><ul class="reading small">
      <li>ابحث عنه حيث حفظته: مفضّلة المتصفح، ملاحظات الهاتف، بريدك (ابحث عن «رابطي الخاص — منصة البناء المنهجي»)، أو ملف «رابطي-البناء-المنهجي» في التنزيلات.</li>
      <li>جهاز ما زال مربوطًا؟ افتح فيه هذه الصفحة: الرابط ظاهر أعلاها، فانسخه أو امسح رمزه.</li>
      <li>التطبيق المثبّت على شاشتك الرئيسية يحتفظ بالرابط أيضًا، فافتح منه هذه الصفحة.</li>
      <li>إن ضاع من كل مكان فلا يمكن استعادته: الخادم لا يحفظ الرابط نفسه بل بصمته فقط، حفاظًا على خصوصيتك. أنشئ رابطًا جديدًا، وعلّم ما أنهيته من صفحات المواد.</li></ul></div>` : ''}`;
  async function linkCall(method, url) {
    const r = await fetch(url, { method, headers: keyHeader(), credentials: 'same-origin' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'http ' + r.status);
    return j;
  }
  const linkErr = (e) => toast({ rate: 'محاولات كثيرة، حاول بعد قليل.', full: 'اكتمل عدد الروابط على هذا الخادم.', 'unknown-link': 'هذا الرابط لم يعد صالحًا.' }[e.message] || 'تعذّر الاتصال بالخادم.');
  async function linkAction(id) {
    if (id === 'linkCreate') {
      const { key } = await linkCall('POST', 'api/link');
      setLinkKey(key); link.fresh = true; link.shown = true; await pull(); toast('أُنشئ رابطك الخاص. احفظه الآن.');
    } else if (id === 'linkShow' || id === 'linkHide') { link.shown = id === 'linkShow'; route.keepScroll = true; route(); }
    else if (id === 'linkCopy') {
      const box = $('#linkBox');
      try { await navigator.clipboard.writeText(linkUrl()); } catch { box.select(); document.execCommand('copy'); }
      toast('نُسخ الرابط');
      markSaved();
    } else if (id === 'linkShare') { navigator.share({ title: 'رابطي الخاص — البناء المنهجي', url: linkUrl() }).then(markSaved, () => {}); }
    else if (id === 'linkFile') {
      const u = esc(linkUrl());
      download('رابطي-البناء-المنهجي.html', `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>رابطي الخاص — البناء المنهجي</title><meta http-equiv="refresh" content="0;url=${u}"><p>افتح رابطك الخاص: <a href="${u}">${u}</a></p><p>لا تشاركه مع أحد.</p></html>`, 'text/html');
      markSaved(); toast('حُفظ الملف في التنزيلات: اضغطه متى شئت ليفتح تقدّمك.');
    } else if (id === 'linkQr') {
      const box = $('#linkQrBox'), b = $('#linkQr'), on = box.hidden;
      if (on && !box.querySelector('svg')) box.querySelector('.qrimg').innerHTML = BinaaQR.svg(linkUrl(), 'رمز رابطك الخاص');
      box.hidden = !on; b.setAttribute('aria-expanded', String(on)); if (on) markSaved();
    } else if (id === 'linkOpen') {
      const m = /(?:#k=|^)([A-Za-z0-9_-]{43})\s*$/.exec(($('#linkPaste').value || '').trim());
      if (!m) { toast('هذا لا يبدو رابطًا خاصًّا من المنصة. الصقه كاملًا كما حفظته.'); return; }
      if (m[1] === link.key) { toast('هذا رابط هذا الجهاز نفسه.'); return; }
      if (link.key && !link.error && !confirm('سيتحوّل هذا الجهاز إلى الرابط الذي ألصقته، ويُضمّ تقدّمه إليه. متابعة؟')) return;
      location.hash = 'k=' + m[1];
    }
    else if (id === 'linkRotate') {
      if (!confirm('سيتوقف الرابط الحالي عن العمل على كل الأجهزة، وتحصل على رابط جديد بالتقدّم نفسه. افتح الرابط الجديد على أجهزتك الأخرى. متابعة؟')) return;
      await push(); const { key } = await linkCall('POST', 'api/link/rotate');
      setLinkKey(key); link.shown = true; route.keepScroll = true; route(); toast('هذا رابطك الجديد. احفظه، فالقديم لم يعد يعمل.');
    } else if (id === 'linkForget') {
      if (!confirm('سيُزال الرابط وتقدّمك من هذا الجهاز فقط، ويبقيان على الخادم. تأكّد أنك حفظت الرابط قبل المتابعة. متابعة؟')) return;
      await push(); setLinkKey(''); state = emptyState(); persist(); sync.mode = 'nolink'; renderSync(); route(); toast('فُصل هذا الجهاز.');
    } else if (id === 'linkDelete') {
      if (!confirm('سيُحذف تقدّمك وملاحظاتك من الخادم ومن نسخه الاحتياطية نهائيًّا، ويتوقف الرابط. تبقى نسخة على هذا الجهاز فقط. متابعة؟')) return;
      await linkCall('DELETE', 'api/link'); setLinkKey(''); sync.mode = 'nolink'; renderSync(); route(); toast('حُذفت بياناتك من الخادم.');
    }
  }

  views.settings = () => html`<h1>الإعدادات</h1>
    ${linkCard()}
    ${appearanceCard()}
    <div class="card section"><div class="row spread"><div><h2 style="margin:0">مساري</h2><p class="muted small" style="margin:4px 0 0">${state.settings.plan ? `خطة خاصة من ${gShort(state.settings.plan.from)}` : 'تتبع مواعيد الدفعة'}</p></div><a class="btn" href="#/plan">${state.settings.plan ? 'تعديل خطتي' : 'أنشئ خطتي'} ←</a></div></div>
    <div class="card section">
      <div class="field"><label for="mad">مذهبي في الفقه</label>
        <select id="mad"><option value="">— لم يُحدَّد —</option>${C.program.madhahib.map((m) => `<option ${state.settings.madhhab === m ? 'selected' : ''}>${m}</option>`)}</select>
        <span class="muted small">يُعرض مسار هذا المذهب تلقائيًا في دروس الفقه، ويمكنك التبديل داخل الدرس.</span></div>
      <div class="field"><label for="spd">سرعة التشغيل الافتراضية</label>
        <select id="spd">${[1, 1.25, 1.5, 1.75, 2].map((s) => `<option value="${s}" ${Number(state.settings.speed) === s ? 'selected' : ''}>${s}×</option>`)}</select></div>
    </div>
    <div class="card section"><h2>الحفظ والمزامنة</h2>
      <p class="muted">${sync.mode === 'server' ? 'التقدّم يُحفظ على الخادم ويتزامن بين أجهزتك، مع نسخة محلية في المتصفح.' : sync.mode === 'nolink' ? 'التقدّم محفوظ في هذا المتصفح فقط حتى تنشئ رابطك الخاص (أعلاه).' : sync.mode === 'auth' ? 'الخادم يطلب رمز الدخول. أعد تحميل الصفحة وأدخل الرمز.' : 'لا يوجد خادم مزامنة، فالتقدّم محفوظ في هذا المتصفح فقط. صدّر نسخة احتياطية دوريًا، أو شغّل الموقع عبر server.js (محليًا أو على Replit) للمزامنة بين الأجهزة.'}</p>
      <div class="row">
        ${sync.mode === 'server' ? '<button class="btn" id="syncNow">⟳ مزامنة الآن</button>' : ''}
        <button class="btn" id="exportJson">⬇ نسخة احتياطية (JSON)</button>
        <label class="btn">⬆ استيراد نسخة<input type="file" id="importJson" accept="application/json" hidden></label>
      </div>
      <p class="muted small">الاستيراد يدمج النسخة مع تقدّمك الحالي ولا يحذف شيئًا.</p>
    </div>
    <div class="card section"><h2>منطقة الخطر</h2><button class="btn" id="resetAll" style="color:var(--warn)">مسح كل التقدّم من هذا الجهاز</button></div>`;

  views.search = (q) => {
    q = decodeURIComponent(q || '').trim();
    // tashkeel- and hamza-insensitive (same normalization as the pipeline)
    const nq = normAr(q); const has = (t) => !!nq && normAr(t).includes(nq);
    const cs = C.courses.filter((c) => has(c.title));
    const ls = lessons.filter((l) => has(l.portion) || has(courseById[l.course].title)).slice(0, 60);
    const ms = C.majalis.filter((m) => has(m.title) || has(m.desc));
    const ns = Object.entries(state.items).filter(([id, i]) => i.note && has(i.note) && unitLabel(id));
    return html`<h1>نتائج: «${esc(q)}»</h1>
      ${cs.length ? html`<div class="section"><h2>المواد</h2><div class="row">${cs.map((c) => `<a class="btn" href="#/course/${c.id}">${esc(c.title)}</a>`)}</div></div>` : ''}
      ${ls.length ? html`<div class="section"><h2>الدروس</h2><div class="card list">${ls.map((l) => lessonRow(l))}</div></div>` : ''}
      ${ms.length ? html`<div class="section"><h2>المجالس</h2><div class="card list">${ms.map((m) => `<div class="li"><span></span><div><a class="title" href="#/majlis/${m.id}">${esc(m.title)}</a><div class="meta">${esc(m.series)} · ${gShort(m.date)}</div></div><span></span></div>`)}</div></div>` : ''}
      ${ns.length ? html`<div class="section"><h2>في ملاحظاتك</h2><div class="card">${ns.map(([id, i]) => noteItem(id, i.note, q))}</div></div>` : ''}
      <div id="searchEnrich"></div><div id="searchPdf"></div>
      ${!cs.length && !ls.length && !ms.length && !ns.length ? '<div class="card empty" id="noResults">لا نتائج.</div>' : ''}`;
  };
  const searchView = views.search;
  views.search = (q) => [searchView(q), () => loadEnrich().then((E) => {
    const box = $('#searchEnrich'); if (!E || !box) return;
    const nq = normAr(decodeURIComponent(q || '')); if (!nq) return;
    const hits = Object.entries(E.items).filter(([, it]) => normAr(it.title + ' ' + it.body + ' ' + (it.links || []).map((l) => l.label).join(' ')).includes(nq)).slice(0, 40);
    if (!hits.length) return;
    $('#noResults')?.remove();
    box.innerHTML = `<div class="section"><h2>في الإثراء <span class="muted small num">(${hits.length}${hits.length === 40 ? '+' : ''})</span></h2>${hits.map(([, it]) => `<div class="muted small">${esc(it.course || 'عام')}</div>` + enrichItem(it)).join('')}</div>`;
  }).then(() => pdfSearchMount(decodeURIComponent(q || '')))];

  // ---- inside the group's PDFs: server-side page search (/api/pdfsearch, local server only; hidden when unavailable)
  const PDF_KINDS = { transcript: 'تفريغ', summary: 'ملخص', book: 'كتاب', mindmap: 'تشجير', questions: 'أسئلة', document: 'ملف' };
  const pdfSnip = (d, s) => `<div class="psnip"><a class="chip num" href="${esc(d.url)}#page=${s.page}" target="_blank" rel="noopener" title="افتح الملف على هذه الصفحة">ص ${s.page}</a>
    <span>…${s.segs.map(([t, h]) => h ? `<mark>${esc(t)}</mark>` : esc(t)).join('')}…</span></div>`;
  const pdfDoc = (d) => {
    const cs = d.courses.map((t) => courseByTitle[t]).filter(Boolean);
    return `<div class="ecard pdoc" data-pdoc="${esc(d.id)}"><div class="row spread"><a class="title" href="${esc(d.url)}" target="_blank" rel="noopener"><b>${esc(d.name)}</b></a>
      <span class="row" style="gap:6px"><span class="chip">${PDF_KINDS[d.kind] || 'ملف'}</span><span class="chip num">${d.pages} ص</span>${d.ocr ? '<span class="chip gold" title="نص مستخرج آليًّا من صور الصفحات، قد يحوي أخطاء">نص آلي</span>' : ''}</span></div>
      ${cs.length ? `<div class="muted small">ضمن إثراء: ${cs.map((c) => `<a href="#/course/${c.id}">${esc(c.title)}</a>`).join('، ')}</div>` : ''}
      <div class="psnips">${d.snippets.map((s) => pdfSnip(d, s)).join('') || '<div class="muted small">ورد البحث في اسم الملف.</div>'}</div>
      ${d.hits > d.snippets.length ? `<button class="btn small" data-pall="${esc(d.id)}">كل المواضع في الملف (${d.hits})</button>` : ''}</div>`;
  };
  function pdfSearchMount(q) {
    const box = $('#searchPdf'); if (!box || !q.trim()) return;
    let kind = '';
    const load = () => fetch(`/api/pdfsearch?q=${encodeURIComponent(q)}${kind ? '&kind=' + kind : ''}`).then((r) => r.ok ? r.json() : null).catch(() => null).then((R) => {
      if (!R || !R.ready || !$('#searchPdf')) return;
      if (!R.total && !kind) { box.innerHTML = ''; return; }
      $('#noResults')?.remove();
      const all = Object.values(R.kinds || {}).reduce((a, b) => a + b, 0);
      box.innerHTML = `<div class="section"><h2>داخل ملفات المجموعة <span class="muted small num">(${R.total} ملفًّا)</span></h2>
        <p class="muted small">بحث في نصوص الكتب والملخصات والتفريغات التي شاركها الطلاب والإشراف. النتائج تفتح الملف على الصفحة.</p>
        <div class="row pkinds" style="gap:6px;flex-wrap:wrap"><button class="chip${kind ? '' : ' teal'}" data-pkind="">الكل</button>${Object.entries(PDF_KINDS).filter(([k]) => R.kinds?.[k] || k === kind).map(([k, t]) => `<button class="chip${k === kind ? ' teal' : ''}" data-pkind="${k}">${t} <span class="num">${R.kinds?.[k] || 0}</span></button>`).join('')}</div>
        ${R.docs.map(pdfDoc).join('')}${R.total > R.docs.length ? `<p class="muted small">تُعرض أول ${R.docs.length} نتيجة؛ دقّق البحث بكلمة إضافية.</p>` : ''}</div>`;
      if (kind && !all) box.querySelector('.pkinds').insertAdjacentHTML('afterend', '<div class="card empty">لا نتائج من هذا النوع.</div>');
    });
    box.onclick = (e) => {
      const k = e.target.closest('[data-pkind]'); if (k) { kind = k.dataset.pkind; load(); return; }
      const b = e.target.closest('[data-pall]'); if (!b) return;
      b.disabled = true;
      fetch(`/api/pdfsearch?q=${encodeURIComponent(q)}&doc=${encodeURIComponent(b.dataset.pall)}`).then((r) => r.json()).then((R) => {
        const d = R.docs[0]; if (!d) return;
        const card = b.closest('.pdoc'); card.querySelector('.psnips').innerHTML = d.snippets.map((s) => pdfSnip(d, s)).join(''); b.remove();
      }).catch(() => { b.disabled = false; });
    };
    load();
  }

  // ================================================================ v3 (2026-11-22)
  // transcript search · listen mode · «الحد الأدنى» · offline · calendar · live numbers · feedback to the developer
  let vidIndex = null;
  function unitsByVideo() {  // YouTube id -> the lessons/majalis that play it (with the madhhab for fiqh tracks)
    if (vidIndex) return vidIndex;
    vidIndex = {};
    const add = (m, u, mad) => { if (m && m.type === 'youtube') (vidIndex[m.id] ||= []).push({ u, mad: mad || '' }); };
    for (const l of lessons) { (l.media || []).forEach((m) => add(m, l)); Object.entries(l.tracks || {}).forEach(([mad, m]) => add(m, l, mad)); }
    for (const m of C.majalis) (m.media || []).forEach((x) => add(x, m));
    return vidIndex;
  }
  const unitHref = (u) => `#/${C.lessons[u.id] ? 'lesson' : 'majlis'}/${u.id}`;
  const unitName = (u) => (C.lessons[u.id] ? `${courseById[u.course].title} — ${u.portion || ''}` : u.title);
  // a transcript hit opens its lesson at that second (and on that madhhab's track)
  let pendingSeek = null;
  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-seekto]'); if (!a) return;
    const [v, t, mad] = a.dataset.seekto.split('|'); pendingSeek = { v, t: Number(t) || 0, mad: mad || '' };
  }, true);
  const segsHtml = (segs) => segs.map(([t, h]) => (h ? `<mark>${esc(t)}</mark>` : esc(t))).join('');
  function mountTranscriptSearch(q) {
    if (q.length < 2) return;
    const box = document.createElement('div'); box.id = 'searchTr'; $('#main').append(box);
    fetch(`api/tsearch?q=${encodeURIComponent(q)}`, { credentials: 'same-origin' }).then((r) => (r.ok ? r.json() : null)).then((R) => {
      if (!R || !box.isConnected) return;
      const idx = unitsByVideo();
      const rows = R.videos.map((V) => {
        const us = idx[V.v]; if (!us) return '';
        const { u, mad } = us[0];
        return `<div class="li tr-hit"><span></span><div><a class="title" href="${unitHref(u)}" data-seekto="${V.v}|${V.hits[0] ? V.hits[0].t : 0}|${esc(mad)}">${esc(unitName(u))}</a>
          <div class="meta">${mad ? esc(mad) + ' · ' : ''}${gShort(u.date)} · ${V.n} ${V.n === 1 ? 'موضع' : 'مواضع'}</div>
          ${V.hits.map((h) => `<a class="trsnip" href="${unitHref(u)}" data-seekto="${V.v}|${h.t}|${esc(mad)}"><span class="num trt">${clock(h.t)}</span> ${segsHtml(h.segs)}</a>`).join('')}</div><span></span></div>`;
      }).filter(Boolean);
      if (!rows.length) return;
      $('#noResults')?.remove();
      box.innerHTML = `<div class="section"><h2>في تفريغ المحاضرات <span class="muted small num">(${rows.length})</span></h2>
        <p class="muted small">تفريغ آلي من ترجمة يوتيوب. اضغط على أي مقطع لتفتح المحاضرة عند تلك الثانية.</p><div class="card list">${rows.join('')}</div></div>`;
    }).catch(() => {});
  }
  const searchV3 = views.search;
  views.search = (q) => {
    const out = searchV3(q); const [h, after] = Array.isArray(out) ? out : [out, null];
    return [h, () => { after && after(); mountTranscriptSearch(decodeURIComponent(q || '').trim()); }];
  };

  // ---- search inside the audiobooks' text (media/books/<cid>/book.json, fetched on demand; a hit opens «الكتاب مسموعًا» at that line)
  const bookText = {};
  const loadBookText = (cid) => (bookText[cid] ||= fetch(`media/books/${cid}/book.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null));
  function mountBookSearch(q) {
    const nq = normAr(q); if (!nq || nq.length < 2) return;
    const anchor = $('#searchPdf') || $('#searchEnrich'); if (!anchor) return;
    const box = document.createElement('div'); box.id = 'searchBook'; anchor.after(box);
    loadData('audiobooks.js', 'AUDIOBOOKS').then(async (AB) => {
      if (!AB || !box.isConnected) return;
      const qw = new Set(nq.split(/\s+/)); const out = []; let more = false;
      for (const [cid, A] of Object.entries(AB.courses)) {
        const bk = A.pageImages && await loadBookText(cid); if (!bk || !box.isConnected) continue;
        const lessonOf = (p) => Object.entries(A.lessons).find(([, L]) => (L.from == null || p >= L.from) && (L.to == null || p <= L.to));
        for (const [pg, d] of Object.entries(bk.pages)) {
          const norm = d.lines.map((t) => normAr(t)); let acc = 0; const starts = norm.map((t) => { const s = acc; acc += t.length + 1; return s; });
          const at = norm.join(' ').indexOf(nq); if (at < 0) continue;
          let i = 0; starts.forEach((s, k) => { if (s <= at) i = k; });
          const les = lessonOf(Number(pg)); if (!les) continue;
          if (out.length >= 40) { more = true; break; }
          out.push({ cid, A, pg: Number(pg), i, lid: les[0], line: d.lines[i], t: d.t[i], ref: d.v && d.v[i] });
        }
      }
      if (!out.length || !box.isConnected) return;
      $('#noResults')?.remove();
      const mark = (line) => line.split(/(\s+)/).map((w) => (qw.has(normAr(w)) ? `<mark>${esc(w)}</mark>` : esc(w))).join('');
      box.innerHTML = `<div class="section"><h2>في نص الكتب المسموعة <span class="muted small num">(${out.length}${more ? '+' : ''})</span></h2><div class="card list">${out.map((h) => `<a class="li bsearch" href="#/lesson/${h.lid}" data-bgo='${esc(JSON.stringify({ lid: h.lid, part: h.t[0], t: h.t[1] }))}'>
        <span class="chip num">صـ ${arNum(h.pg)}</span><div><div class="meta">${esc(h.A.book)}${h.A.ai ? ' · قراءة آلية' : ''}</div><div class="bs-line${h.ref ? ' ab-verse' : ''}">${mark(h.line)}${h.ref ? ` <small class="ab-ref">${esc(h.ref)}</small>` : ''}</div></div><span>🎧</span></a>`).join('')}</div></div>`;
    });
  }
  document.addEventListener('click', (e) => { const a = e.target.closest('[data-bgo]'); if (a) { try { sessionStorage.setItem('binaa-ab-go', a.dataset.bgo); } catch {} } }, true);
  const searchV4 = views.search;
  views.search = (q) => {
    const out = searchV4(q); const [h, after] = Array.isArray(out) ? out : [out, null];
    return [h, () => { after && after(); mountBookSearch(decodeURIComponent(q || '').trim()); }];
  };

  // ---- listen mode: a calm player for lectures (the video stays small but visible, as YouTube requires)
  let wake = null;
  const wakeOn = async () => { try { wake = await navigator.wakeLock?.request('screen'); } catch {} };
  const wakeOff = () => { try { wake && wake.release(); } catch {} wake = null; };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && root.classList.contains('listen')) wakeOn(); });
  function listenBar(unit) {
    const next = (() => {
      if (C.lessons[unit.id]) { const i = lessons.findIndex((l) => l.id === unit.id); return lessons.slice(i + 1).find((l) => !isDone(l.id)); }
      const i = C.majalis.findIndex((m) => m.id === unit.id); return C.majalis[i + 1];
    })();
    const bar = document.createElement('div'); bar.className = 'listenbar'; bar.setAttribute('role', 'region'); bar.setAttribute('aria-label', 'وضع الاستماع');
    bar.innerHTML = `<div class="lb-t"><b>${esc(C.lessons[unit.id] ? courseById[unit.course].title : unit.title)}</b><span class="muted small">${esc(unit.portion || unit.series || '')}</span></div>
      <div class="lb-time num" dir="ltr"><span data-lb-now>0:00</span> / <span data-lb-dur>–</span></div>
      <div class="lb-ctl"><button class="btn" data-lb="-15" aria-label="رجوع 15 ثانية">↻ ١٥</button>
        <button class="btn primary lb-play" data-lb="play" aria-label="تشغيل أو إيقاف">⏯</button>
        <button class="btn" data-lb="15" aria-label="تقدّم 15 ثانية">١٥ ↺</button>
        <button class="btn" data-lb="speed" aria-label="السرعة"><span data-lb-sp>1×</span></button></div>
      <div class="lb-end" hidden>${next ? `انتهى المقطع. <a class="btn small primary" href="${unitHref(next)}" data-lb-next>التالي: ${esc(unitName(next)).slice(0, 60)} ←</a>` : 'انتهى المقطع.'}</div>
      <button class="btn small ghost" data-lb="exit">إغلاق وضع الاستماع ✕</button>`;
    const pl = () => Object.values(ytPlayers)[0];
    const speeds = [1, 1.25, 1.5, 1.75, 2];
    bar.addEventListener('click', (e) => {
      const b = e.target.closest('[data-lb]'); if (!b) return; const p = pl();
      const k = b.dataset.lb;
      if (k === 'exit') return setListen(false, unit);
      if (!p) return toast('انتظر حتى يجهز المشغّل');
      try {
        if (k === 'play') (p.getPlayerState() === 1 ? p.pauseVideo() : p.playVideo());
        else if (k === 'speed') { const s = speeds[(speeds.indexOf(p.getPlaybackRate()) + 1) % speeds.length]; p.setPlaybackRate(s); bar.querySelector('[data-lb-sp]').textContent = s + '×'; }
        else p.seekTo(Math.max(0, p.getCurrentTime() + Number(k)), true);
      } catch {}
    });
    const iv = setInterval(() => {
      const p = pl(); if (!p || !bar.isConnected) return;
      try {
        bar.querySelector('[data-lb-now]').textContent = clock(p.getCurrentTime());
        const d = p.getDuration(); if (d) bar.querySelector('[data-lb-dur]').textContent = clock(d);
        bar.querySelector('[data-lb-sp]').textContent = p.getPlaybackRate() + '×';
        bar.querySelector('.lb-end').hidden = p.getPlayerState() !== 0;
      } catch {}
    }, 1000);
    cleanup.push(() => clearInterval(iv));
    return bar;
  }
  function setListen(on, unit) {
    root.classList.toggle('listen', on); sessionStorage.setItem('listen', on ? '1' : '');
    $('.listenbar')?.remove();
    if (on) { $('#main').append(listenBar(unit)); wakeOn(); } else wakeOff();
    $('[data-listen]')?.setAttribute('aria-pressed', String(on));
  }

  // ---- «الحد الأدنى»: what to do on a day with only a few minutes, so the thread is not lost
  function minimumCard(l) {
    const c = courseById[l.course]; const it = item(l.id);
    return `<details class="card minimum" ${it.min && !it.done ? 'open' : ''}><summary><b>⏱ الحد الأدنى</b> <span class="muted small">إن ضاق وقتك اليوم</span></summary>
      <p class="muted small">اقتراح: خيرٌ من ترك الدرس كلّه، ثم أكمله حين تتسع.</p>
      <ol class="small reading">
        ${c.resources.length ? `<li>تأمّل <a href="#/course/${c.id}" data-ctab-go="about">مقاصد المادة وتوضيحاتها</a> (${c.resources.length} صور رسمية).</li>` : ''}
        <li>استمع إلى أول المقطع ولو عشر دقائق، بسرعة أعلى إن شئت (من «🎧 استماع»).</li>
        <li>أجب عن <a href="#/course/${c.id}" data-ctab-go="quiz">أسئلة المراجعة</a> الخاصة بالمادة إن وُجدت.</li>
        <li>اكتب فائدة واحدة في ملاحظاتك.</li></ol>
      <button class="btn small ${it.min && !it.done ? 'done' : ''}" data-min="${l.id}">${it.min && !it.done ? '✓ سُجّل حدًّا أدنى — أكمله لاحقًا' : 'سجّلته حدًّا أدنى'}</button></details>`;
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-min]'); if (!b) return;
    const id = b.dataset.min; const on = !item(id).min;
    setItem(id, { min: on ? Date.now() : 0 });
    b.classList.toggle('done', on); b.textContent = on ? '✓ سُجّل حدًّا أدنى — أكمله لاحقًا' : 'سجّلته حدًّا أدنى';
    toast(on ? 'سُجّل حدًّا أدنى، وسيظهر في «أكمله لاحقًا»' : 'أُلغي');
  });
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-listen]'); if (b) { const u = C.lessons[b.dataset.listen] || majlisById[b.dataset.listen]; if (u) setListen(!root.classList.contains('listen'), u); } });
  for (const name of ['lesson', 'majlis']) {
    const v = views[name];
    views[name] = (id) => {
      const out = v(id); if (!Array.isArray(out)) return out;
      const [h, after] = out; const u = C.lessons[id] || majlisById[id];
      return [h, () => {
        after && after();
        const head = $('.study-head > .row'); const hasVideo = [...(u.media || []), ...Object.values(u.tracks || {})].some((m) => m && m.type === 'youtube');
        if (head && hasVideo) head.insertAdjacentHTML('afterbegin', `<button class="btn small ghost" data-listen="${id}" aria-pressed="false" title="مشغّل هادئ بأزرار كبيرة، والشاشة لا تنطفئ">🎧 استماع</button>`);
        if (C.lessons[id]) $('#doneBtn')?.insertAdjacentHTML('afterend', minimumCard(u));
        if (hasVideo && sessionStorage.getItem('listen') === '1') setListen(true, u);
        cleanup.push(() => { root.classList.remove('listen'); wakeOff(); });
      }];
    };
  }

  // ---- live numbers, presence and the «أكمله لاحقًا» list on the home page
  let statsCache = { t: 0, v: null };
  const getStats = () => (Date.now() - statsCache.t < 60e3 ? Promise.resolve(statsCache.v)
    : fetch('api/stats', { credentials: 'same-origin' }).then((r) => (r.ok && (r.headers.get('content-type') || '').includes('json') ? r.json() : null)).catch(() => null).then((v) => { statsCache = { t: Date.now(), v }; return v; }));
  const nf = (n) => Number(n).toLocaleString('ar-EG');
  const homeV3 = views.home;
  views.home = () => {
    const out = homeV3(); const [h, after] = Array.isArray(out) ? out : [out, null];
    return [h, () => {
      const r = after && after();
      const later = lessons.filter((l) => item(l.id).min && !isDone(l.id)).slice(0, 6);
      if (later.length) $('#main').insertAdjacentHTML('beforeend', `<div class="section"><h2>⏱ أكمله لاحقًا <span class="muted small">(درسته حدًّا أدنى)</span></h2><div class="card list">${later.map((l) => lessonRow(l)).join('')}</div></div>`);
      getStats().then((S) => {
        if (!S || !$('#main') || root.dataset.route !== 'home' || $('.statsbar')) return;
        const parts = [S.registered != null ? `<span>👥 <b class="num">${nf(S.registered)}</b> طالبًا مسجّلًا</span>` : '',
          `<span><i class="live" aria-hidden="true"></i><b class="num">${nf(S.active)}</b> يدرسون الآن</span>`, `<span><b class="num">${nf(S.today)}</b> درسوا اليوم</span>`].filter(Boolean);
        $('#main').insertAdjacentHTML('afterbegin', `<div class="statsbar" role="status" aria-label="أرقام الموقع">${parts.join('')}</div>`);
      });
      return r;
    }];
  };
  // ---- the program's own words: each daily post closes with a du'a and a line of verse (curriculum.js days[].dua/.poem,
  // kept as written). Shown on the lesson it came with, and one a day on the home page, to keep spirits up.
  const dayOfLesson = {}; C.days.forEach((d) => d.lessons.forEach((id) => { dayOfLesson[id] = d; }));
  const wordDays = C.days.filter((d) => d.poem || d.dua);
  const dayWords = (d, label) => (d && (d.poem || d.dua) ? `<aside class="daywords" aria-label="${label}">
      ${d.poem ? `<blockquote class="dw-poem">${d.poem.map((l) => `<span>${esc(l)}</span>`).join('')}</blockquote>` : ''}
      ${d.dua ? `<p class="dw-dua">${esc(d.dua)}</p>` : ''}
      <p class="dw-src muted small">${label} · ${gShort(d.date)}</p></aside>` : '');
  const todaysWords = () => {
    const t = localISO(new Date());
    const own = wordDays.find((d) => d.date === t);
    if (own) return own;
    const n = Math.floor(toDate(t).getTime() / 864e5);
    return wordDays.length ? wordDays[((n % wordDays.length) + wordDays.length) % wordDays.length] : null;
  };
  { const homeW = views.home;
    views.home = () => { const [h, after] = homeW(); return [h, () => {
      const r = after && after(); const d = todaysWords(); const m = $('#main');
      if (d && m && !$('.daywords', m)) { const at = $('h1', m); (at || m).insertAdjacentHTML(at ? 'afterend' : 'afterbegin', dayWords(d, 'بيت اليوم من رسائل البرنامج')); }
      return r; }]; };
    const lessonW = views.lesson;
    views.lesson = (id) => { const out = lessonW(id); if (!Array.isArray(out)) return out; const [h, after] = out; return [h, () => {
      const r = after && after(); const d = dayOfLesson[id]; const head = $('#main .study-head');
      if (d && head && !$('#main .daywords')) head.insertAdjacentHTML('afterend', dayWords(d, 'من رسالة يومه في القناة'));
      return r; }]; };
  }
  // ---- search inside this lesson: its transcript (التفريغ) and its book's text (الكتاب مسموعًا), all in the browser.
  // A transcript hit plays the video from that second; a book hit plays the book from that line (this lesson's part),
  // or opens the lesson that reads it. Button in the lesson head; "/" when on a lesson page.
  function mountLessonSearch(u) {
    const head = $('#main .study-head'); if (!head || $('#lsBox')) return;
    const isLesson = !!C.lessons[u.id];
    const yt = [...(u.media || []), ...Object.values(u.tracks || {})].find((m) => m && m.type === 'youtube');
    const btnRow = head.querySelector('.row:last-child') || head;
    btnRow.insertAdjacentHTML('afterbegin', `<button class="btn small ghost" id="lsOpen" aria-expanded="false" aria-controls="lsBox" title="ابحث في تفريغ هذا الدرس ونص كتابه (/)">🔍 ابحث في الدرس</button>`);
    const dw = $('#main .daywords'); (dw || head).insertAdjacentHTML('afterend', `<div class="card ls" id="lsBox" hidden role="search">
      <div class="row"><input type="search" id="lsQ" placeholder="كلمة أو عبارة من الدرس…" aria-label="ابحث في هذا الدرس" style="flex:1;max-width:none" autocomplete="off"><button class="btn small ghost" id="lsClose" aria-label="إغلاق البحث">✕</button></div>
      <div id="lsOut" class="ls-out" role="status" aria-live="polite"></div></div>`);
    const box = $('#lsBox'), q = $('#lsQ'), outEl = $('#lsOut'), open = $('#lsOpen');
    let tr = null, bk = null, A = null, cid = null;
    const ready = Promise.all([
      yt ? fetch(`transcripts/${yt.id}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null,
      isLesson ? loadData('audiobooks.js', 'AUDIOBOOKS').then(async (AB) => { cid = AB && AB.lessons[u.id]; if (!cid) return; A = AB.courses[cid]; if (A.pageImages) bk = await loadBookText(cid); }) : null,
    ]).then(([t]) => { tr = t && t.length ? t : null; if (!tr && !bk) { open.title = 'لا تفريغ ولا نص كتاب لهذا الدرس بعد'; } });
    const show = (on) => { box.hidden = !on; open.setAttribute('aria-expanded', String(on)); if (on) { q.focus(); q.select(); } };
    open.onclick = () => show(box.hidden); $('#lsClose').onclick = () => { show(false); open.focus(); };
    q.onkeydown = (e) => { if (e.key === 'Escape') { show(false); open.focus(); } };
    const L = () => (A && A.lessons[u.id]) || null;
    const inLesson = (pg) => { const x = L(); return x && (x.from == null || pg >= x.from) && (x.to == null || pg <= x.to); };
    const lessonOfPage = (pg) => A && Object.entries(A.lessons).find(([, x]) => (x.from == null || pg >= x.from) && (x.to == null || pg <= x.to));
    let timer = 0;
    q.oninput = () => { clearTimeout(timer); timer = setTimeout(run, 150); };
    async function run() {
      await ready; const nq = normAr(q.value.trim());
      if (nq.length < 2) { outEl.innerHTML = tr || bk ? '' : '<p class="muted small">لا يوجد لهذا الدرس تفريغ ولا نص كتاب للبحث فيه بعد.</p>'; return; }
      const qw = new Set(nq.split(/\s+/));
      const mark = (line) => line.split(/(\s+)/).map((w) => (qw.has(normAr(w)) ? `<mark>${esc(w)}</mark>` : esc(w))).join('');
      const trHits = tr ? tr.map((x, i) => [x, i]).filter(([x]) => normAr(x.text).includes(nq)).slice(0, 60) : [];
      const here = [], other = [];
      if (bk) for (const [pg, d] of Object.entries(bk.pages)) {
        d.lines.forEach((line, i) => { if (!normAr(line).includes(nq)) return; const n = Number(pg); const h = { pg: n, i, line, t: d.t[i], ref: d.v && d.v[i] };
          if (inLesson(n)) here.push(h); else if (other.length < 30) { const les = lessonOfPage(n); if (les) other.push({ ...h, lid: les[0] }); } });
      }
      const sec = (title, n, body) => (n ? `<h3 class="ls-h">${title} <span class="muted small num">(${nf(n)})</span></h3><div class="list">${body}</div>` : '');
      const bookRow = (h, lid) => `<a class="li bsearch" href="#/lesson/${lid}" data-ls-book='${esc(JSON.stringify({ lid, part: h.t && h.t[0], t: h.t && h.t[1] }))}'><span class="chip num">صـ ${arNum(h.pg)}</span><div><div class="bs-line${h.ref ? ' ab-verse' : ''}">${mark(h.line)}${h.ref ? ` <small class="ab-ref">${esc(h.ref)}</small>` : ''}</div></div><span aria-hidden="true">🎧</span></a>`;
      const html1 = sec('في تفريغ المحاضرة', trHits.length, trHits.map(([x, i]) => `<a class="li trsnip" href="#" data-ls-tr="${i}"><span class="num trt">${clock(x.start)}</span><div>${mark(x.text)}</div></a>`).join(''))
        + sec('في نص الكتاب — مقرر هذا الدرس', here.length, here.slice(0, 60).map((h) => bookRow(h, u.id)).join(''))
        + sec(`في بقية الكتاب${A ? ' — ' + esc(A.book) : ''}`, other.length, other.map((h) => bookRow(h, h.lid)).join(''));
      outEl.innerHTML = html1 || `<p class="muted small">لا نتائج لـ«${esc(q.value.trim())}» في هذا الدرس.${tr || bk ? '' : ' (لا تفريغ ولا نص كتاب له بعد)'} جرّب <a href="#/search/${encodeURIComponent(q.value.trim())}">البحث في الموقع كله</a>.</p>`;
    }
    outEl.addEventListener('click', (e) => {
      const t = e.target.closest('[data-ls-tr]');
      if (t) { e.preventDefault(); showTab('transcript'); const p = $(`#trLines p[data-i="${t.dataset.lsTr}"]`); if (p) { $('#trq') && ($('#trq').value = '', $('#trq').oninput({ target: $('#trq') })); p.click(); p.scrollIntoView({ block: 'center' }); p.classList.add('flash'); setTimeout(() => p.classList.remove('flash'), 1600); } return; }
      const b = e.target.closest('[data-ls-book]'); if (!b) return;
      try { sessionStorage.setItem('binaa-ab-go', b.dataset.lsBook); } catch {}
      if (JSON.parse(b.dataset.lsBook).lid === u.id) { e.preventDefault(); showTab('lesson'); sessionStorage.setItem('binaa-ls-ab', '1'); route(); }
    });
    if (sessionStorage.getItem('binaa-ls-ab')) { sessionStorage.removeItem('binaa-ls-ab'); const tryScroll = (n) => { const ab = $('#ab'); if (ab) ab.scrollIntoView({ block: 'start', behavior: 'smooth' }); else if (n) setTimeout(() => tryScroll(n - 1), 250); }; tryScroll(12); }
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    const o = $('#lsOpen'); if (!o) return; e.preventDefault(); e.stopImmediatePropagation(); if ($('#lsBox').hidden) o.click(); else $('#lsQ').focus();
  }, true);
  { const lessonS = views.lesson, majlisS = views.majlis;
    const wrap = (fn, find) => (id) => { const out = fn(id); if (!Array.isArray(out)) return out; const [h, after] = out; return [h, () => { const r = after && after(); const u = find(id); if (u) mountLessonSearch(u); return r; }]; };
    views.lesson = wrap(lessonS, (id) => C.lessons[id]); views.majlis = wrap(majlisS, (id) => majlisById[id]);
  }
  // ---- a day's post can hold two things (a book + another course's lecture). The generator files each in its own
  // course (curriculum.js lessons[].splitFrom = the lesson it was posted under). Whoever had finished that lesson
  // has done this one too — once (item.sf), so un-ticking it later sticks.
  const splitLessons = lessons.filter((l) => l.splitFrom);
  const SPLIT_AT = Date.parse('2026-11-26T00:00:00Z');  // the split shipped then: later ticks are for that lesson alone
  function inheritSplits() {
    for (const l of splitLessons) { const it = item(l.id); if (it.sf || it.done) continue; const src = item(l.splitFrom); if (src.done && (src.doneAt || 0) < SPLIT_AT) setItem(l.id, { done: true, doneAt: src.doneAt || Date.now(), sf: 1 }, { quiet: true }); }
  }
  { const lessonT = views.lesson;
    views.lesson = (id) => { const out = lessonT(id); if (!Array.isArray(out)) return out; const [h, after] = out; return [h, () => {
      const r = after && after(); const l = C.lessons[id]; const head = $('#main .study-head'); if (!l || !head) return r;
      // what else this day's post asks for — so a second task is never mistaken for part of this one
      const d = dayOfLesson[id]; const others = d ? d.lessons.filter((x) => x !== id).map((x) => C.lessons[x]).filter(Boolean) : [];
      if (others.length && !$('#main .daymates')) {
        const anchor = $('#main .daywords') || head;
        anchor.insertAdjacentHTML('afterend', `<div class="daymates" role="note"><span>📅 في مقرر هذا اليوم أيضًا:</span> ${others.map((o) => `<a href="#/lesson/${o.id}" class="dm-link">${isDone(o.id) ? '✓ ' : ''}${esc(courseById[o.course].title)}${o.portion ? ' — ' + esc(o.portion) : ''} ←</a>`).join(' ')}</div>`);
      }
      // material posted with no label under this lesson: named, apart from the lesson itself
      if (l.extras && l.extras.length && !$('#main .extras')) {
        const box = $('#player'); if (box) box.insertAdjacentHTML('beforeend', `<div class="card section extras"><h3>📎 مرفق مع مقرر هذا اليوم</h3>
          <p class="muted small">نُشر مع الدرس في القناة دون عنوان؛ وليس جزءًا من مقرر هذا الدرس نفسه.</p>
          <ul>${l.extras.map((x) => `<li><a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.title || (x.type === 'youtube' ? 'مقطع مرئي' : 'ملف'))}</a> <span class="muted small">(${x.type === 'youtube' ? 'YouTube' : x.type === 'drive' ? 'ملف على Google Drive' : 'رابط'})</span></li>`).join('')}</ul></div>`);
      }
      return r; }]; };
  }
  const presence = () => { if (document.visibilityState === 'visible' && link.key && sync.mode === 'server') fetch('api/presence', { method: 'POST', headers: keyHeader(), credentials: 'same-origin' }).catch(() => {}); };
  setInterval(presence, 120e3); document.addEventListener('visibilitychange', presence);

  // ---- feedback to the developer, and the developer's inbox (#/inbox, needs the ADMIN_KEY set on the server)
  const FB_KINDS = [['suggestion', 'اقتراح'], ['bug', 'مشكلة في الموقع'], ['question', 'سؤال'], ['thanks', 'شكر'], ['other', 'أخرى']];
  views.feedback = () => [html`<h1>راسل المطوّر</h1>
    <div class="card section"><p class="muted">اقتراح، أو خلل في الموقع، أو فكرة تعين على الدراسة. تصل الرسالة إلى مطوّر الموقع وحده.</p>
      <p class="muted small">لا نحفظ مع رسالتك اسمك ولا رابطك ولا عنوانك على الإنترنت. إن أردت ردًّا فاكتب وسيلة تواصل بنفسك (اختياري).</p>
      <div class="field"><label for="fbKind">نوع الرسالة</label><select id="fbKind">${FB_KINDS.map(([k, t]) => `<option value="${k}">${t}</option>`)}</select></div>
      <div class="field"><label for="fbText">رسالتك</label><textarea id="fbText" class="notes" maxlength="3000" placeholder="اكتب هنا…"></textarea></div>
      <div class="field"><label for="fbContact">وسيلة للرد (اختياري)</label><input id="fbContact" maxlength="200" placeholder="بريد أو معرّف تيليجرام — اتركه فارغًا إن لم ترد ردًّا"></div>
      <button class="btn primary" id="fbSend">إرسال</button> <span class="muted small" id="fbMsg" role="status"></span></div>`, () => {
    const from = sessionStorage.getItem('fbFrom') || '';
    $('#fbSend').onclick = async () => {
      const text = $('#fbText').value.trim(); if (text.length < 3) return toast('اكتب رسالتك أولًا');
      $('#fbSend').disabled = true;
      try {
        const r = await fetch('api/feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ kind: $('#fbKind').value, text, contact: $('#fbContact').value.trim(), page: from }) });
        if (r.status === 201) { $('#fbText').value = ''; $('#fbMsg').textContent = 'وصلت رسالتك، جزاك الله خيرًا.'; toast('أُرسلت الرسالة'); }
        else $('#fbMsg').textContent = r.status === 429 ? 'أرسلت رسائل كثيرة؛ حاول بعد ساعة.' : 'تعذّر الإرسال الآن. حاول لاحقًا.';
      } catch { $('#fbMsg').textContent = 'لا اتصال بالخادم الآن.'; }
      $('#fbSend').disabled = false;
    };
  }];
  window.addEventListener('hashchange', (e) => { if (/#\/feedback$/.test(location.hash) && e.oldURL) sessionStorage.setItem('fbFrom', (new URL(e.oldURL).hash || '').replace(/#k=.*/, '').slice(0, 120)); });
  views.inbox = () => [html`<h1>صندوق الرسائل <span class="muted small">(للمطوّر)</span></h1><div id="inboxBody" class="card section"></div>`, () => {
    const body = $('#inboxBody');
    const ask = (msg) => { body.innerHTML = `<p class="muted">${msg || 'أدخل مفتاح المطوّر (ADMIN_KEY في إعدادات الخادم). يُحفظ لهذه الجلسة فقط.'}</p>
      <div class="row"><input type="password" id="admKey" autocomplete="off" style="flex:1"><button class="btn primary" id="admGo">فتح</button></div>`;
      $('#admGo').onclick = () => { sessionStorage.setItem('admKey', $('#admKey').value); load(); }; };
    const load = async () => {
      const k = sessionStorage.getItem('admKey'); if (!k) return ask();
      const r = await fetch('api/feedback', { headers: { 'x-admin-key': k }, credentials: 'same-origin' }).catch(() => null);
      if (!r || !r.ok) { sessionStorage.removeItem('admKey'); return ask('المفتاح غير صحيح، أو لم يُضبط ADMIN_KEY على الخادم.'); }
      const { items } = await r.json(); const kind = Object.fromEntries(FB_KINDS);
      body.innerHTML = items.length ? `<p class="muted small">${nf(items.length)} رسالة</p>` + items.map((x) => `<div class="fb-item"><div class="row spread"><span class="chip">${esc(kind[x.kind] || x.kind)}</span><span class="muted small num">${esc(x.at.replace('T', ' '))}${x.page ? ' · ' + esc(x.page) : ''}</span></div>
          <p class="reading" style="white-space:pre-wrap">${esc(x.text)}</p>${x.contact ? `<p class="small">للرد: <b>${esc(x.contact)}</b></p>` : ''}<button class="btn small ghost" data-fbdel="${esc(x.id)}">حذف</button></div>`).join('') : '<p class="muted">لا رسائل بعد.</p>';
      body.querySelectorAll('[data-fbdel]').forEach((b) => (b.onclick = async () => { if (!confirm('حذف هذه الرسالة؟')) return; await fetch(`api/feedback?id=${encodeURIComponent(b.dataset.fbdel)}`, { method: 'DELETE', headers: { 'x-admin-key': k } }); load(); }));
    };
    load();
  }];

  // ---- calendar (cohort feed to subscribe to; my own plan as a file) and offline use, in the settings page
  function icsFile(events, name) {
    const esc2 = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
    const d8 = (iso) => iso.replace(/-/g, ''); const nextD = (iso) => { const x = toDate(iso); x.setDate(x.getDate() + 1); return localISO(x); };
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//binaa-manhaji//ar', 'X-WR-CALNAME:' + esc2(name)];
    for (const e of events) lines.push('BEGIN:VEVENT', `UID:${e.uid}@binaa-manhaji-plan`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${d8(e.date)}`, `DTEND;VALUE=DATE:${d8(nextD(e.date))}`, 'SUMMARY:' + esc2(e.title), ...(e.desc ? ['DESCRIPTION:' + esc2(e.desc)] : []), 'END:VEVENT');
    lines.push('END:VCALENDAR');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/calendar' })); a.download = 'binaa-my-plan.ics'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  function calendarCard() {
    const feed = srv.cal ? location.origin + srv.cal : '';
    return `<div class="card section" id="remCard"><h2>🔔 التذكير اليومي</h2><div id="remBody" class="muted">جارٍ التحميل…</div></div>
      <div class="card section"><h2>التقويم</h2>
      ${feed ? `<p class="muted">اشترك في مواعيد الدفعة (الدروس والمجالس والاختبارات) فتظهر في تقويم هاتفك وتتحدّث وحدها.</p>
        <div class="row"><a class="btn" href="${esc(feed.replace(/^https?:/, 'webcal:'))}">📅 أضفه إلى تقويم الهاتف</a><button class="btn" data-copy="${esc(feed)}">نسخ رابط الاشتراك</button></div>
        <p class="muted small">الرابط لا يحمل شيئًا من بياناتك؛ هو مواعيد الدفعة فقط، فلا بأس بمشاركته مع زملائك في البرنامج.</p>` : '<p class="muted">اشتراك التقويم متاح حين يعمل الموقع عبر الخادم.</p>'}
      <details class="small"><summary class="muted">بديل دون خادم: ملف بمواعيد خطتي</summary>
      <div class="row"><button class="btn small" data-myics ${PL ? '' : 'disabled'}>⬇ مواعيد خطتي (ملف تقويم)</button></div>
      <p class="muted small">${PL ? 'ملف يُنشأ على جهازك ولا يُرسل إلى أحد، لكنه لا يتحدّث وحده: نزّله مجددًا إذا غيّرت خطتك. الاشتراك أعلاه أفضل.' : 'أنشئ خطتك من «مساري» أولًا.'}</p></details></div>`;
  }
  function offlineCard() {
    const ok = 'serviceWorker' in navigator && location.protocol.startsWith('http');
    return `<div class="card section"><h2>دون اتصال</h2>
      <p class="muted">${ok ? 'يعمل الموقع دون إنترنت بعد فتحه مرة: الدروس والإثراء والملاحظات، وما فتحته من ملفات. يُحفظ تقدّمك على الجهاز ويُزامَن حين يعود الاتصال. المحاضرات المرئية تحتاج إلى الإنترنت.' : 'العمل دون اتصال غير متاح في هذا المتصفح.'}</p>
      ${ok ? `<div class="row"><button class="btn" data-offline>⬇ احفظ تفريغات المحاضرات للقراءة دون اتصال</button><span class="muted small" id="offMsg" role="status"></span></div>
        <p class="muted small">لتثبيته كتطبيق: من قائمة المتصفح اختر «إضافة إلى الشاشة الرئيسية».</p>` : ''}</div>`;
  }
  const settingsV3 = views.settings;
  views.settings = () => {
    const out = settingsV3(); const [h, after] = Array.isArray(out) ? out : [out, null];
    const extra = calendarCard() + offlineCard() + `<div class="card section"><h2>راسل المطوّر</h2><p class="muted">اقتراح أو خلل أو فكرة؟ <a class="btn small" href="#/feedback">اكتب رسالة ←</a></p><p class="muted small">ما نحفظه عنك وما لا نحفظه: <a href="#/privacy">الخصوصية والأمانة</a>.</p></div>`;
    const i = h.lastIndexOf('<div class="card section"><h2>منطقة الخطر');
    return [i >= 0 ? h.slice(0, i) + extra + h.slice(i) : h + extra, after];
  };
  document.addEventListener('click', (e) => {
    const cp = e.target.closest('[data-copy]');
    if (cp) { navigator.clipboard?.writeText(cp.dataset.copy).then(() => toast('نُسخ الرابط'), () => prompt('انسخ الرابط:', cp.dataset.copy)); return; }
    if (e.target.closest('[data-myics]') && PL) {
      const ev = lessons.filter((l) => PL.at[l.id]).map((l) => ({ uid: l.id, date: PL.at[l.id], title: courseById[l.course].title, desc: (l.portion || '') + '\n' + location.origin + location.pathname + '#/lesson/' + l.id }));
      return icsFile(ev, 'خطتي — البناء المنهجي');
    }
    if (e.target.closest('[data-offline]') && navigator.serviceWorker?.controller) {
      const urls = Object.keys(unitsByVideo()).map((v) => `transcripts/${v}.json`);
      $('#offMsg').textContent = 'جارٍ الحفظ…';
      navigator.serviceWorker.controller.postMessage({ type: 'precache', urls });
    } else if (e.target.closest('[data-offline]')) toast('أعد تحميل الصفحة مرة ثم حاول');
  });
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', (e) => {
      const m = e.data || {}; const el = $('#offMsg');
      if (m.type === 'precache' && el) el.textContent = m.done >= m.total ? `حُفظ ${nf(m.ok)} تفريغًا للقراءة دون اتصال ✓` : `جارٍ الحفظ… ${nf(m.done)} / ${nf(m.total)}`;
    });
  }

  // ---- daily reminders (server.js «reminders»): my study days → a calendar I subscribe to, and/or a notification
  // on this device at the time I choose. Only the days (date, course titles, portions) and the time go to the server.
  const REM = 'binaa-rem';  // per device: {time, cal, push, endpoint, h}
  const remPrefs = () => { try { return JSON.parse(localStorage.getItem(REM) || 'null') || {}; } catch { return {}; } };
  const setRemPrefs = (p) => { try { localStorage.setItem(REM, JSON.stringify(p)); } catch {} };
  const tzName = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Riyadh'; } catch { return 'Asia/Riyadh'; } };
  function remDays() {  // the days I am meant to study, from my plan (or the cohort's calendar), lessons not yet done
    const today = localISO(); const from = (() => { const d = toDate(today); d.setDate(d.getDate() - 1); return localISO(d); })();
    const to = (() => { const d = toDate(today); d.setDate(d.getDate() + 120); return localISO(d); })();
    const by = {};
    if (PL) { for (const l of lessons) { const d = PL.at[l.id]; if (!d || d < from || d > to || isDone(l.id)) continue; (by[d] ||= []).push(l); } }
    else {  // no plan of my own: one lesson a day from where I stopped (gentle and steady), cohort order
      const q = lessons.filter((l) => !isDone(l.id)); const d = toDate(today);
      for (let i = 0; i < Math.min(q.length, 120); i++) { by[localISO(d)] = [q[i]]; d.setDate(d.getDate() + 1); }
    }
    return Object.keys(by).sort().map((d) => {
      const ls = by[d]; const names = [...new Set(ls.map((l) => courseById[l.course].title))];
      return { d, t: `📖 ${ls.length > 1 ? 'دروس' : 'درس'} اليوم: ${names.join('، ')}`, b: ls.map((l) => `${courseById[l.course].title}${l.portion ? ' — ' + l.portion : ''}`).join('\n'), u: `#/lesson/${ls[0].id}` };
    });
  }
  const remPushable = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && location.protocol === 'https:' || location.hostname === 'localhost';
  const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const b64u = (s) => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };
  async function remPut(extra = {}) {
    const p = remPrefs();
    const body = { time: p.time || '20:00', tz: tzName(), on: { cal: !!p.cal, push: !!p.push }, days: remDays(), ...extra };
    const r = await fetch('api/reminders', { method: 'PUT', headers: { 'content-type': 'application/json', ...keyHeader() }, body: JSON.stringify(body), credentials: 'same-origin' });
    if (!r.ok) throw new Error('reminders ' + r.status);
    const out = await r.json(); setRemPrefs({ ...remPrefs(), h: remHash(body), feed: out.feed || '' }); return out;
  }
  const remHash = (b) => { const s = JSON.stringify([b.time, b.tz, b.on, b.days]); let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return String(h); };
  let remTimer = 0;
  function remSyncSoon() {  // keep the server's copy of my days current (after any change of plan or progress)
    const p = remPrefs(); if (!(p.cal || p.push) || !link.key || !srv.reminders) return;
    clearTimeout(remTimer); remTimer = setTimeout(() => {
      const b = { time: p.time || '20:00', tz: tzName(), on: { cal: !!p.cal, push: !!p.push }, days: remDays() };
      if (remHash(b) !== remPrefs().h) remPut().catch(() => {});
    }, 4000);
  }
  async function mountReminders() {
    const box = $('#remBody'); if (!box) return;
    if (!srv.reminders || !link.key) { box.innerHTML = `<p class="muted">${srv.reminders ? 'يعمل التذكير مع رابطك الخاص: أنشئه من أعلى الإعدادات أولًا.' : 'التذكير متاح حين يعمل الموقع عبر الخادم برابط خاص.'}</p>`; return; }
    let info = null; try { const r = await fetch('api/reminders', { headers: keyHeader(), credentials: 'same-origin' }); info = r.ok ? await r.json() : null; } catch {}
    const p = { ...remPrefs() };
    if (info && info.rec) { p.time = info.rec.time; p.cal = info.rec.on.cal; if (!info.rec.on.push) p.push = false; }
    else if (info) { p.cal = false; p.push = false; }
    p.feed = info && info.feed || ''; setRemPrefs(p);
    const perm = 'Notification' in window ? Notification.permission : 'unsupported';
    const feedUrl = p.feed ? location.origin + p.feed : '';
    const next = remDays().find((d) => d.d >= localISO());
    box.classList.remove('muted');
    box.innerHTML = `<p class="muted">اختر وقتًا يناسبك، فيصلك كل يوم دراسة ما عليك ${PL ? 'من خطتك («مساري»)' : 'بوتيرة درس واحد كل يوم من حيث وصلت (لوتيرة أخرى أنشئ <a href="#/plan">«مساري»</a>)'}. ${PL ? 'أيام الراحة في خطتك بلا تذكير، و' : 'و'}الدرس الذي أنجزته يُحذف من التذكير وحده.</p>
      <div class="row"><label for="remTime">وقت التذكير</label><input type="time" id="remTime" value="${esc(p.time || '20:00')}" step="300"><span class="muted small">بتوقيت جهازك (${esc(tzName())})</span></div>
      ${next ? `<p class="small">القادم: <b>${esc(gShort(next.d))}</b> — ${esc(next.t.replace(/^📖 /, ''))}</p>` : '<p class="small muted">لا دروس قادمة في خطتك الآن.</p>'}
      <div class="rem-opt"><h3>📅 في تقويم هاتفي <span class="muted small">(الأوثق، ويعمل على كل الأجهزة)</span></h3>
        ${p.cal && feedUrl ? `<div class="row"><a class="btn primary" href="${esc(feedUrl.replace(/^https?:/, 'webcal:'))}">أضفه إلى تقويم الهاتف</a><button class="btn" data-copy="${esc(feedUrl)}">نسخ الرابط</button><button class="btn ghost small" id="remCalOff">إيقاف</button></div>
          <p class="muted small">يتحدّث وحده كلما غيّرت خطتك أو أنجزت درسًا (يجلب التقويم التحديث كل بضع ساعات). الرابط خاص بك: لا تشاركه. <button class="linkbtn" id="remCalNew">رابط جديد</button> يُبطل القديم.</p>
          <p class="muted small">في تقويم Google: الاشتراك من الحاسوب (إضافة تقويم ← من رابط)، ولا يحترم Google منبّه الملف، فاضبط تنبيه هذا التقويم من إعداداته.</p>`
        : `<div class="row"><button class="btn primary" id="remCalOn">اشترك في تقويم خطتي</button></div>`}</div>
      <div class="rem-opt"><h3>🔔 تنبيه على هذا الجهاز</h3>
        ${!remPushable() ? '<p class="muted small">هذا المتصفح لا يدعم التنبيهات. استعمل التقويم أعلاه.</p>'
        : isIOS() && !standalone() ? '<p class="small">على iPhone/iPad تعمل التنبيهات من التطبيق المثبّت فقط (iOS 16.4 فأحدث): من زر المشاركة اختر «إضافة إلى الشاشة الرئيسية»، ثم افتح الموقع من أيقونته وعد إلى هنا.</p>'
        : perm === 'denied' ? '<p class="small">التنبيهات محظورة لهذا الموقع في إعدادات المتصفح. اسمح بها من إعدادات الموقع ثم أعد المحاولة، أو استعمل التقويم.</p>'
        : p.push ? `<div class="row"><span class="chip ok">مفعّل على هذا الجهاز ✓</span><button class="btn small" id="remTest">أرسل تنبيهًا تجريبيًا</button><button class="btn ghost small" id="remPushOff">إيقاف على هذا الجهاز</button></div>`
        : `<div class="row"><button class="btn primary" id="remPushOn">فعّل التنبيه اليومي</button></div><p class="muted small">يُطلب إذن المتصفح مرة واحدة. ${isIOS() ? '' : 'لتصلك التنبيهات والمتصفح مغلق، ثبّت الموقع كتطبيق.'}</p>`}</div>
      <p class="muted small" id="remMsg" role="status"></p>`;
    const msg = (t) => { const m = $('#remMsg'); if (m) m.textContent = t; };
    const save = async (patch, extra) => { setRemPrefs({ ...remPrefs(), ...patch }); try { await remPut(extra); mountReminders(); } catch { msg('تعذّر الحفظ، تحقّق من الاتصال وحاول مجددًا.'); } };
    $('#remTime').onchange = (e) => { if (/^\d\d:\d\d$/.test(e.target.value)) { const pp = remPrefs(); setRemPrefs({ ...pp, time: e.target.value }); if (pp.cal || pp.push) remPut().then(() => msg('حُفظ الوقت ✓'), () => msg('تعذّر الحفظ')); else msg('اختر طريقة التذكير أدناه'); } };
    const on = (id, f) => { const el = $('#' + id); if (el) el.onclick = f; };
    on('remCalOn', () => save({ cal: true }));
    on('remCalOff', () => save({ cal: false }));
    on('remCalNew', () => { if (confirm('إنشاء رابط جديد؟ سيتوقف الرابط القديم، فأضف الجديد إلى تقويمك.')) save({}, { newFeed: true }); });
    on('remPushOn', async () => {
      try {
        if ((await Notification.requestPermission()) !== 'granted') return mountReminders();
        const reg = await navigator.serviceWorker.ready;
        const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u(info.vapid) });
        const j = sub.toJSON(); await save({ push: true, endpoint: j.endpoint }, { subscription: { endpoint: j.endpoint, keys: j.keys } });
      } catch (e) { msg('تعذّر تفعيل التنبيه على هذا المتصفح. استعمل التقويم بدلًا منه.'); }
    });
    on('remPushOff', async () => {
      const reg = await navigator.serviceWorker.ready.catch(() => null); const sub = reg && await reg.pushManager.getSubscription();
      const ep = (sub && sub.endpoint) || remPrefs().endpoint; if (sub) await sub.unsubscribe().catch(() => {});
      save({ push: false, endpoint: '' }, { unsubscribe: ep });
    });
    on('remTest', async () => { msg('جارٍ الإرسال…'); const r = await fetch('api/reminders/test', { method: 'POST', headers: keyHeader(), credentials: 'same-origin' }).catch(() => null); msg(r && r.ok ? 'أُرسل ✓ — إن لم يظهر خلال دقيقة فتحقّق من إعدادات التنبيهات في جهازك.' : 'تعذّر الإرسال.'); });
  }
  { const settingsR = views.settings;
    views.settings = () => { const [h, after] = settingsR(); return [h, () => { const r = after && after(); mountReminders(); return r; }]; };
  }

  // ---- about the program (its own words, from its official site) + who made this platform, and how to use it.
  // «الدليل» = how to STUDY (the program's own guidance); #/help = how to use THIS SITE. Keep the two apart.
  const DISCLAIMER = window.ABOUT.disclaimer;
  const PROGRAM_ABOUT = window.ABOUT;  // about.js
  const promoVideo = () => `<div class="promo" data-promo><button type="button" class="promo-play" aria-label="تشغيل الفيديو التعريفي بالبرنامج"><img src="https://i.ytimg.com/vi/${PROGRAM_ABOUT.video}/hqdefault.jpg" alt="" loading="lazy"><span aria-hidden="true">▶</span></button></div>`;
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-promo] .promo-play'); if (!b) return;
    b.parentElement.innerHTML = `<div class="embed"><iframe src="https://www.youtube-nocookie.com/embed/${PROGRAM_ABOUT.video}?autoplay=1&rel=0" title="تعريف بالبرنامج" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen></iframe></div>`;
  });
  const ext = (u, t) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(t)}</a>`;
  function officialLinks() {
    const O = PROGRAM_ABOUT.official || {}; const P = C.program;
    return `<ul class="reading official">${(O.program || []).map(([t, u]) => `<li>${ext(u, t)}</li>`).join('')}</ul>
      ${(O.supervisor || []).length ? `<h3>المشرف: ${esc(P.supervisor)}</h3><ul class="reading official">${O.supervisor.map(([t, u]) => `<li>${ext(u, t)}</li>`).join('')}</ul>` : ''}
      <p class="muted small">روابط تحقّقنا منها من القناة والموقع الرسميين. وللاشتراك في البرنامج وأخباره فالمرجع موقعه وقنواته، لا هذه المنصة.</p>`;
  }
  const sourceCard = () => { const S = window.ABOUT.source; return S ? html`<div class="card section" id="sourceCode"><h2>الشفرة المفتوحة</h2><p class="reading">${esc(S.text)}</p>
    <div class="row"><a class="btn small" href="${esc(S.url)}" target="_blank" rel="noopener">المستودع على GitHub ↗</a></div></div>` : ''; };
  views.privacy = () => html`<h1>الخصوصية والأمانة</h1>
    <p class="muted">كيف تُبنى هذه المنصة: ما نحفظه عنك وما لا نحفظه، وكيف نتعامل مع محتوى البرنامج والمجموعة.</p>
    ${(PROGRAM_ABOUT.practices || []).map(([t, items]) => `<div class="card section"><h2>${esc(t)}</h2><ul class="reading">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>`).join('')}
    ${sourceCard()}
    <div class="card section"><p class="disclaimer small">${DISCLAIMER}</p><div class="row"><a class="btn small" href="#/about">عن البرنامج والمنصة</a><a class="btn small ghost" href="#/feedback">أبلغ عن مشكلة</a></div></div>`;
  views.about = () => { const P = C.program; return html`<div class="logo logo-hero" role="img" aria-label="برنامج البناء المنهجي"></div>
    <h1>عن البرنامج</h1>
    <p class="muted">${esc(P.level)} · ${esc(P.cohort)} · بإشراف ${esc(P.supervisor)}</p>
    <div class="card section"><p class="reading lead">${esc(PROGRAM_ABOUT.intro)}</p>
      <h2>أهداف البرنامج</h2><ul class="reading">${PROGRAM_ABOUT.goals.map((g) => `<li>${esc(g)}</li>`).join('')}</ul>
      <h2>المحاور الرئيسية</h2>${PROGRAM_ABOUT.tracks.map(([t, d]) => `<h3>${esc(t)}</h3><p class="reading">${esc(d)}</p>`).join('')}
      <p class="muted small">من تعريف البرنامج على موقعه الرسمي.</p></div>
    <div class="card section"><h2>الفيديو التعريفي بالبرنامج</h2>${promoVideo()}<p class="muted small">من الموقع الرسمي للبرنامج، يُعرض من YouTube.</p></div>
    <div class="card section"><h2>الروابط الرسمية</h2>${officialLinks()}</div>
    <div class="card section" id="aboutSite"><h2>عن هذه المنصة</h2><p class="disclaimer reading">${DISCLAIMER}</p>
      <ul class="reading small"><li>تُحدَّث من القناة الرسمية بعد كل منشور جديد، فإن وجدت اختلافًا فالمعتمد ما في القناة.</li>
        <li>تقدّمك وملاحظاتك ملك لك: تُحفظ على جهازك وبرابطك الخاص، ولا يطّلع عليها أحد.</li>
        <li>كيف نحفظ خصوصيتك وأمانة المحتوى: <a href="#/privacy">الخصوصية والأمانة</a>.</li>
        ${window.ABOUT.source ? html`<li>الشفرة والمحتوى مفتوحان للتدقيق والاستضافة: <a href="${esc(window.ABOUT.source.url)}" target="_blank" rel="noopener">المستودع على GitHub ↗</a>.</li>` : ''}
        <li>خطأ أو اقتراح؟ <a href="#/feedback">راسل المطوّر</a>.</li></ul></div>
    <div class="row section"><a class="btn primary" href="#/help">🧭 طريقة استخدام المنصة</a><a class="btn" href="#/guide">📘 دليل الدراسة</a><button type="button" class="btn ghost" data-onboard>شاشة الترحيب</button></div>`; };

  views.help = () => html`<h1>استخدام المنصة</h1>
    <p class="card section reading">هذه الصفحة عن <b>استعمال الموقع</b>. أمّا <b>كيف تدرس</b> في البرنامج — المنهجية، والمطلوب في كل مرحلة، وقواعد الاختبار — فهي في <a href="#/guide">📘 دليل الدراسة</a>، منقولة من كلام البرنامج.</p>
    ${[
      ['يومك', `<ul><li><b>اليوم</b> (الصفحة الرئيسية) يعرض مقرر اليوم، وما تأخّر عليك، وما بقي لتُكمله.</li>
        <li>الترتيب: <b>المراحل</b> ← <b>المواد</b> ← <b>الدروس</b>، كما نشرتها القناة الرسمية.</li>
        <li>تأخّرت؟ لا بأس: أنشئ <a href="#/plan">⌁ مساري</a> فتبدأ من حيث أنت بالوتيرة التي تناسبك، ويُعاد توزيع ما بقي.</li></ul>`],
      ['في صفحة الدرس', `<ul><li><b>الدرس</b>: المحاضرة أو الكتاب كما في القناة. وفي دروس القراءة: <b>🎧 الكتاب مسموعًا</b> — «اقرأ واستمع» يتبع السطر المقروء، و«استماع فقط» للطريق.</li>
        <li><b>إثراء</b>: ما يتعلق بالدرس من مجموعة الطلاب بعد مراجعته. <b>التفريغ</b>: نص المحاضرة الآلي، اضغط سطرًا ليبدأ الفيديو منه.</li>
        <li><b>🔍 ابحث في الدرس</b> (أو <span class="kbd">/</span>): في تفريغه ونص كتابه معًا؛ النتيجة تشغّل من موضعها.</li>
        <li><b>ملاحظاتي</b> لفوائدك، و<b>✓ أنهيت</b> حين تُتمّه، و<b>★ للمراجعة</b> لما تريد الرجوع إليه. ضاق وقتك؟ «سجّلته حدًّا أدنى» ثم أكمله لاحقًا.</li></ul>`],
      ['تبقى على الطريق', `<ul><li><b>🔔 التذكير اليومي</b> (<a href="#/settings">الإعدادات</a>): اختر وقتًا فيصلك درس يومك في تقويم هاتفك أو تنبيهًا على جهازك.</li>
        <li><b>رسالة اليوم</b>: دعاء البرنامج وبيت الشعر من منشور كل يوم، أعلى الدرس وفي الرئيسية.</li>
        <li><b>للمراجعة</b> و<b>دفتري</b> يجمعان ما علّمته وما كتبته؛ و<b>المجالس والمراجعات</b> فيها لقاءات البرنامج المباشرة وتسجيلاتها.</li></ul>`],
      ['احفظ تقدّمك', `<ul><li>تقدّمك مربوط بـ<b>رابطك الخاص</b>، وتجده دائمًا في <a href="#/mylink">🔑 رابطي الخاص</a>: انسخه، أو أرسله لبريدك، أو احفظه في ملف، أو امسح رمزه QR بهاتفك. افتحه على أي جهاز آخر ليظهر تقدّمك نفسه. من يملكه يرى تقدّمك، فلا تشاركه.</li>
        <li>جهاز جديد؟ افتح رابطك، أو الصقه في «عندك رابط خاص من قبل؟» في الصفحة نفسها.</li>
        <li>نقطة الحفظ أعلى الصفحة تخبرك أن تقدّمك حُفظ.</li>
        <li><b>ثبّته كتطبيق</b>: من قائمة المتصفح «إضافة إلى الشاشة الرئيسية» — يفتح أسرع ويعمل دون إنترنت بعد أول فتح.</li></ul>`],
      ['انشر المنصة', `<ul><li><b>زكاة العلم نشره</b>: في <a href="#/share">📣 انشر المنصة</a> رسالة جاهزة وأزرار واتساب وتيليجرام وغيرها، ورمز QR تعرضه على من بجوارك.</li>
        <li>وفي رأس كل درس «↗ شارك» يرسل رابط ذلك الدرس وحده.</li></ul>`],
      ['البحث', `<ul><li>🔍 أعلى الصفحة يبحث في الموقع كله: المواد والدروس وملاحظاتك والإثراء وتفريغ المحاضرات ونصوص الكتب المسموعة.</li>
        <li>وفي الدرس: «🔍 ابحث في الدرس» لهذا الدرس وكتابه وحدهما.</li></ul>`],
      ['ما الرسمي وما المُضاف؟', `<ul><li><b>رسمي</b> (كما هو): المقررات، المواعيد، المحاضرات، الملفات والصور، مقاصد المواد، رسالة اليوم.</li>
        <li><b>مُضاف من المنصة</b> ومعلَّم بذلك: «من مشاركات الطلاب» و«من الإشراف» (من مجموعة الطلاب)، والتفريغ «(آلي)»، والكتب «قراءة آلية». ما عدا ذلك من المنصة فهو تنظيم وأدوات، لا محتوى.</li></ul>`],
      ['اختصارات (لوحة المفاتيح)', `<p class="small">في صفحة الدرس: <span class="kbd">/</span> البحث في الدرس · <span class="kbd">n</span> الملاحظات · <span class="kbd">d</span> أنهيت · <span class="kbd">j</span> التالي · <span class="kbd">k</span> السابق · <span class="kbd">f</span> وضع التركيز</p>`],
    ].map(([t, b]) => `<details class="card section help-sec" open><summary><h2>${t}</h2></summary><div class="reading">${b}</div></details>`).join('')}
    <div class="card section"><p class="disclaimer small">${DISCLAIMER}</p><div class="row"><a class="btn small" href="#/about">عن البرنامج والمنصة</a><button type="button" class="btn small ghost" data-onboard>شاشة الترحيب</button><a class="btn small ghost" href="#/privacy">الخصوصية والأمانة</a><a class="btn small ghost" href="#/feedback">راسل المطوّر</a></div></div>`;

  // what's new, once, for students who were here before (per device)
  const NEWS_V = '2026-11-29';
  { const homeN = views.home;
    views.home = () => { const [h, after] = homeN(); return [h, () => {
      const r = after && after(); const ui = BinaaUI.get(); const m = $('#main');
      if (ui.onboarded && ui.news !== NEWS_V && m && !$('.whatsnew', m)) {
        const at = $('.daywords', m) || $('h1', m);
        const box = `<div class="card section whatsnew" role="status"><div class="row spread"><h2>جديد في المنصة</h2><button type="button" class="btn small ghost" data-news-ok aria-label="إخفاء">✕</button></div>
          <ul class="reading small"><li>🔑 <b><a href="#/mylink" data-news-ok>رابطي الخاص</a></b> في القائمة: احفظه بنقرة (بريد، ملف، رمز QR للهاتف)، أو افتح رابطك القديم على جهاز جديد.</li>
          <li>📣 <b><a href="#/share" data-news-ok>انشر المنصة</a></b>: زكاة العلم نشره — رسالة جاهزة ورمز QR، و«↗ شارك» في كل درس.</li>
          <li>🔔 <b>التذكير اليومي</b>: درس يومك في تقويم هاتفك أو تنبيهًا على جهازك — <a href="#/settings" data-news-ok>فعّله من الإعدادات</a>.</li>
          <li>🔍 <b>ابحث في الدرس</b>: في تفريغه ونص كتابه، من رأس كل درس.</li>
          <li>🎧 كتاب «قواعد نبوية» مسموعًا كاملًا، و<b>رسالة اليوم</b> أعلى كل درس.</li>
          <li>🧭 صفحتا <a href="#/help" data-news-ok>استخدام المنصة</a> و<a href="#/about" data-news-ok>عن البرنامج</a>.</li></ul></div>`;
        at ? at.insertAdjacentHTML('afterend', box) : m.insertAdjacentHTML('afterbegin', box);
      }
      return r; }]; };
    document.addEventListener('click', (e) => { if (!e.target.closest('[data-news-ok]')) return; BinaaUI.set({ news: NEWS_V }); $('.whatsnew')?.remove(); });
  }

  const notFound = () => '<div class="card empty">الصفحة غير موجودة. <a href="#/">العودة</a></div>';

  // ---------------------------------------------------------------- router
  function route() {
    cleanup.forEach((f) => { try { f(); } catch {} }); cleanup = [];
    inheritSplits(); PL = computePlan(); remSyncSoon();
    const parts = (location.hash.replace(/^#\/?/, '') || '').split('/');
    const name = parts[0] || 'home';
    const v = views[name] || notFound;
    let out = v(...parts.slice(1));
    let after = null;
    if (Array.isArray(out)) [out, after] = out;
    root.dataset.route = name === 'lesson' || name === 'majlis' ? 'study' : name;
    if (typeof closeThemeMenu === 'function') { closeThemeMenu(); }
    closeReader();
    main.innerHTML = out;
    after && after();
    renderNav();
    setDrawer(false);
    if (!route.keepScroll) window.scrollTo(0, 0);
    route.keepScroll = false;
  }
  window.addEventListener('hashchange', () => (/^#k=/.test(location.hash) ? location.reload() : route()));
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'linkPaste') { e.preventDefault(); $('#linkOpen').click(); } });  // a private link pasted into an open tab

  // ---------------------------------------------------------------- global events
  document.addEventListener('click', (e) => {
    const chk = e.target.closest('[data-done]');
    if (chk) {
      e.preventDefault();
      const v = toggleDone(chk.dataset.done);
      chk.classList.toggle('on', v); chk.closest('.li')?.classList.toggle('is-done', v);
      renderNav();
      if (root.dataset.route !== 'study') { // lists, cards and percentages follow the tick; keep scroll and focus
        const id = chk.dataset.done; route.keepScroll = true; route();
        main.querySelector(`[data-done="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
      }
      return;
    }
    const tab = e.target.closest('[data-tab]');
    if (tab) { sessionStorage.setItem('stageTab', tab.dataset.tab); route.keepScroll = true; route(); return; }
    const qz = e.target.closest('[data-qz]');
    if (qz) { qz.parentElement.querySelectorAll('[data-qz]').forEach((b) => b.classList.toggle('on', b === qz)); return; }
    const ps = e.target.closest('[data-plset]');
    if (ps && planDraft) { const [k, v] = ps.dataset.plset.split(':'); planDraft[k] = v; const el = $('#plFrom'); if (el && k === 'from') el.value = v; $('#plPreview').innerHTML = planPreview(planDraft); return; }
    if (e.target.closest('[data-plsave]') && planDraft) {
      const d = { from: planDraft.from, pace: planDraft.pace, perDay: Number(planDraft.perDay) || 1, target: planDraft.target || '', rest: planDraft.rest };
      setSetting('plan', d); toast('حُفظت خطتك'); location.hash = '#/'; return;
    }
    if (e.target.closest('[data-plclear]')) { setSetting('plan', null); toast('عدت إلى مواعيد الدفعة'); route(); return; }
    if (e.target.closest('[data-replan]') && state.settings.plan) { setSetting('plan', { ...state.settings.plan, from: localISO() }); toast('أُعيدت جدولة ما بقي من اليوم'); route.keepScroll = true; route(); return; }
    const cuw = e.target.closest('[data-cuw]');
    if (cuw) { sessionStorage.setItem('cuW', cuw.dataset.cuw); route.keepScroll = true; route(); return; }
    const eg = e.target.closest('[data-entab-go]');
    if (eg) sessionStorage.setItem('entab', eg.dataset.entabGo);
    const cg = e.target.closest('[data-ctab-go]');
    if (cg) sessionStorage.setItem('ctab', cg.dataset.ctabGo);
    const gto = e.target.closest('[data-gto]');
    if (gto) { e.preventDefault(); $('#' + gto.dataset.gto)?.scrollIntoView({ block: 'start' }); return; }
    const htab = e.target.closest('[data-htab]');
    if (htab) { sessionStorage.setItem('htab', htab.dataset.htab); route.keepScroll = true; route(); return; }
    const hj = e.target.closest('[data-hjump]');
    if (hj) { e.preventDefault(); $('#hifz-' + hj.dataset.hjump)?.scrollIntoView({ block: 'center' }); return; }
    const ctab = e.target.closest('[data-ctab]');
    if (ctab) { showCTab(ctab.dataset.ctab); return; }
    const stab = e.target.closest('[data-stab]');
    if (stab) { showTab(stab.dataset.stab); return; }
    const entab = e.target.closest('[data-entab]');
    if (entab) { sessionStorage.setItem('entab', entab.dataset.entab); route.keepScroll = true; route(); return; }
    const mtab = e.target.closest('[data-mtab]');
    if (mtab) { sessionStorage.setItem('majTab', mtab.dataset.mtab); route.keepScroll = true; route(); return; }
    const img = e.target.closest('[data-img]');
    if (img) { const lb = $('#lightbox'); lb.querySelector('img').src = img.dataset.img; lb.hidden = false; return; }
    if (e.target.closest('#lightbox')) { $('#lightbox').hidden = true; return; }
    if (e.target.id === 'exportMd') return exportMd();
    if (e.target.id === 'exportJson') return download(`binaa-progress-${localISO()}.json`, JSON.stringify(state, null, 1), 'application/json');
    if (e.target.id === 'syncNow') { pull().then(() => toast('تمت المزامنة')); return; }
    if (e.target.closest('[data-link-saved]')) markSaved();
    if (/^link(Create|Show|Hide|Copy|Share|File|Qr|Open|Rotate|Forget|Delete)$/.test(e.target.id)) {
      const b = e.target; b.disabled = true;
      linkAction(b.id).catch(linkErr).finally(() => { b.disabled = false; });
      return;
    }
    if (e.target.closest('[data-savenudge-x]')) { BinaaUI.set({ linkSaveNudge: link.key.slice(-6) }); e.target.closest('.linknudge').remove(); return; }
    if (e.target.closest('[data-shareask-x]')) { BinaaUI.set({ shareAsk: 1 }); const el = $('.shareask'); if (el) el.hidden = true; if (!e.target.closest('a')) return; }
    if (e.target.closest('[data-share-lesson]')) { shareLesson(e.target.closest('[data-share-lesson]').dataset.shareLesson); return; }
    if (e.target.closest('[data-share]')) { sharePlatform(e.target.closest('[data-share]').dataset.share); return; }
    if (e.target.closest('[data-nudge-x]')) { BinaaUI.set({ linkNudge: 'off' }); e.target.closest('.linknudge').remove(); return; }
    if (e.target.id === 'resetAll' && confirm('سيُمسح كل التقدّم والملاحظات من هذا المتصفح. هل أنت متأكد؟')) {
      localStorage.removeItem(KEY); state = emptyState(); route(); toast('تم المسح من هذا الجهاز');
    }
  });
  document.addEventListener('change', (e) => {
    if (e.target.id === 'mad') { setSetting('madhhab', e.target.value); toast('تم الحفظ'); }
    if (e.target.id === 'spd') { setSetting('speed', Number(e.target.value)); toast('تم الحفظ'); }
    if (e.target.id === 'importJson' && e.target.files[0]) {
      e.target.files[0].text().then((t) => { state = mergeState(state, JSON.parse(t)); persist(); push(); route(); toast('تم الاستيراد والدمج'); })
        .catch(() => toast('ملف غير صالح'));
    }
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'nbq') {
      sessionStorage.setItem('nbq', e.target.value);
      clearTimeout(e.target._t); e.target._t = setTimeout(() => { const pos = e.target.selectionStart; route.keepScroll = true; route(); const n = $('#nbq'); n.focus(); n.setSelectionRange(pos, pos); }, 250);
    }
  });
  $('#searchForm').addEventListener('submit', (e) => { e.preventDefault(); const q = $('#searchInput').value.trim(); if (q) location.hash = '#/search/' + encodeURIComponent(q); });

  // ---------------------------------------------------------------- v2: drawer, notes sheet, reader, focus, shortcuts
  const root = document.documentElement;
  const side = $('#side'), backdrop = $('#backdrop'), menuBtn = $('#menuBtn');
  const mobileMq = window.matchMedia('(max-width: 860px)');
  const isMobile = () => mobileMq.matches;
  const focusables = (el) => [...el.querySelectorAll('a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null);
  function syncBackdrop() {
    const open = side.classList.contains('open') || root.classList.contains('sheet-open');
    backdrop.hidden = !open;
    root.classList.toggle('scroll-lock', side.classList.contains('open'));
  }
  function setDrawer(open) {
    const was = side.classList.contains('open');
    side.classList.toggle('open', open);
    menuBtn.setAttribute('aria-expanded', String(open));
    side.inert = isMobile() && !open;
    syncBackdrop();
    if (open && !was) setTimeout(() => (focusables(side)[0] || side).focus(), 30);
    else if (!open && was) menuBtn.focus({ preventScroll: true });
  }
  mobileMq.addEventListener('change', () => setDrawer(false));
  function setSheet(open) {
    if (open && !isMobile()) { $('#notes')?.focus(); return; }
    root.classList.toggle('sheet-open', open);
    syncBackdrop();
    if (open) setTimeout(() => $('#notes')?.focus({ preventScroll: true }), 60);
  }
  function openReader(embed) {
    embed.classList.add('reader-max'); root.classList.add('scroll-lock');
    const b = document.createElement('button');
    b.className = 'btn reader-close'; b.textContent = 'إغلاق ✕'; b.onclick = closeReader; document.body.append(b);
  }
  function closeReader() {
    document.querySelectorAll('.reader-max').forEach((x) => x.classList.remove('reader-max'));
    document.querySelectorAll('.reader-close').forEach((x) => x.remove());
    if (!side.classList.contains('open')) root.classList.remove('scroll-lock');
  }
  function toggleFocus() {
    const p = BinaaUI.set({ focus: !BinaaUI.get().focus });
    toast(p.focus ? 'وضع التركيز: اضغط f لإظهار القائمة' : 'ظهرت القائمة');
  }
  // quick theme menu (top bar on mobile, sidebar on desktop): one tap opens, one tap picks
  const themePop = $('#themePop');
  function openThemeMenu(btn) {
    const cur = BinaaUI.get().theme || 'auto';
    themePop.innerHTML = THEMES.map(([v, l, bg]) => `<button type="button" role="menuitemradio" aria-checked="${cur === v}" data-pick-theme="${v}" class="${cur === v ? 'on' : ''}"><i style="background:${bg}"></i>${l}</button>`).join('')
      + '<a href="#/settings" data-close-theme>الخط وحجم القراءة…</a>';
    const r = btn.getBoundingClientRect();
    themePop.hidden = false;
    const w = themePop.offsetWidth;
    themePop.style.top = Math.round(r.bottom + 6) + 'px';
    themePop.style.left = Math.round(Math.max(8, Math.min(r.right - w, innerWidth - w - 8))) + 'px';
    (themePop.querySelector('.on') || themePop.querySelector('button')).focus();
    btn.setAttribute('aria-expanded', 'true'); themePop._btn = btn;
  }
  function closeThemeMenu() { if (themePop.hidden) return; themePop.hidden = true; themePop._btn?.setAttribute('aria-expanded', 'false'); }
  const topSearch = $('#topSearch');
  function setTopSearch(open) {
    topSearch.hidden = !open; $('#searchBtn').setAttribute('aria-expanded', String(open));
    if (open) setTimeout(() => $('#topSearchInput').focus(), 20);
  }
  $('#searchBtn').addEventListener('click', () => setTopSearch(topSearch.hidden));
  topSearch.addEventListener('submit', (e) => { e.preventDefault(); const q = $('#topSearchInput').value.trim(); if (q) { location.hash = '#/search/' + encodeURIComponent(q); setTopSearch(false); } });
  $('#syncBtn').addEventListener('click', () => toast($('#sync').textContent));
  menuBtn.addEventListener('click', () => setDrawer(!side.classList.contains('open')));
  backdrop.addEventListener('click', () => { setDrawer(false); setSheet(false); });
  $('#focusExit').addEventListener('click', toggleFocus);
  document.addEventListener('click', (e) => {
    const tm = e.target.closest('[data-theme-menu]');
    if (tm) { themePop.hidden ? openThemeMenu(tm) : closeThemeMenu(); return; }
    const pt = e.target.closest('[data-pick-theme]');
    if (pt) {
      BinaaUI.set({ theme: pt.dataset.pickTheme }); closeThemeMenu();
      const card = $('#appearance'); if (card) card.outerHTML = appearanceCard();
      toast('السمة: ' + (THEMES.find((t) => t[0] === pt.dataset.pickTheme) || [])[1]); return;
    }
    if (!e.target.closest('#themePop')) closeThemeMenu(); else if (e.target.closest('[data-close-theme]')) closeThemeMenu();
    if (e.target.closest('[data-more]')) return setDrawer(true);
    if (e.target.closest('[data-sheet-open]')) return setSheet(!root.classList.contains('sheet-open'));
    if (e.target.closest('[data-sheet-close]')) return setSheet(false);
    if (e.target.closest('[data-focus-toggle]')) return toggleFocus();
    const rm = e.target.closest('[data-reader-max]');
    if (rm) { const em = rm.closest('.stack')?.querySelector('.embed.doc'); if (em) openReader(em); return; }
    const ui = e.target.closest('[data-ui]');
    if (ui) {
      const [k, v] = ui.dataset.ui.split(':');
      BinaaUI.set({ [k]: k === 'size' ? Number(v) : v });
      const card = $('#appearance'); if (card) card.outerHTML = appearanceCard();
      $(`[data-ui="${k}:${v}"]`)?.focus();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      $('#lightbox').hidden = true; closeReader(); setSheet(false); closeThemeMenu(); setTopSearch(false); if (side.classList.contains('open')) setDrawer(false);
      return;
    }
    if (e.key === 'Tab' && side.classList.contains('open') && isMobile()) {
      const f = focusables(side); if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      else if (!side.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable]')) return;
    // e.code keeps the shortcuts working on an Arabic keyboard layout
    const k = e.code;
    const study = root.dataset.route === 'study';
    if (k === 'KeyF') { e.preventDefault(); toggleFocus(); }
    else if (!study) return;
    else if (k === 'KeyN') { e.preventDefault(); setSheet(true); }
    else if (k === 'KeyD') { e.preventDefault(); studyActions.done && studyActions.done(); }
    else if (k === 'KeyJ') { const a = main.querySelector('[data-nav-next]'); if (a) location.hash = a.getAttribute('href'); }
    else if (k === 'KeyK') { const a = main.querySelector('[data-nav-prev]'); if (a) location.hash = a.getAttribute('href'); }
  });

  function download(name, text, type) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function exportMd() {
    const entries = Object.entries(state.items).filter(([id, i]) => i.note && unitLabel(id)).sort((a, b) => a[0].localeCompare(b[0]));
    const groups = {};
    entries.forEach(([id, i]) => (groups[unitLabel(id).course] ||= []).push([id, i]));
    let md = `# دفتر البناء المنهجي\n\n_${fmtG.format(new Date())}_\n`;
    for (const [g, list] of Object.entries(groups)) {
      md += `\n## ${g}\n`;
      for (const [id, i] of list) { const u = unitLabel(id); md += `\n### ${u.sub} — ${u.date}${i.review ? ' ★' : ''}\n\n${i.note.trim()}\n`; }
    }
    download(`binaa-notes-${localISO()}.md`, md, 'text/markdown');
  }

  window.addEventListener('beforeunload', () => { cleanup.forEach((f) => { try { f(); } catch {} }); persist(); });

  // ---------------------------------------------------------------- first-run onboarding (per device; re-open from Settings)
  let obStep = 0;
  function obHtml() {
    const P = C.program; const ui = BinaaUI.get();
    const madAudio = C.resources.find((r) => r.kind === 'audio' && r.title.includes('المذهب'));
    const steps = [
      html`<div class="logo logo-hero" role="img" aria-label="برنامج البناء المنهجي"></div>
        <p class="reading">${esc(PROGRAM_ABOUT.intro)}</p>
        <p class="muted small">${esc(P.level)} · ${esc(P.cohort)} · بإشراف ${esc(P.supervisor)} — <a href="#/about" data-ob="about">عن البرنامج والفيديو التعريفي</a> · <a href="${esc(((PROGRAM_ABOUT.official || {}).program || [[0, '']])[0][1])}" target="_blank" rel="noopener">الموقع الرسمي</a></p>
        <p class="disclaimer small">${DISCLAIMER}</p>`,
      html`<h2>كيف تعمل المنصة؟</h2>
        <ol class="reading ob-how"><li><b>اليوم</b>: تفتح فتجد مقرر يومك كما نشرته القناة، وما تأخّر عليك.</li>
          <li><b>الدرس</b>: شاهد أو اقرأ — وفي دروس القراءة تجد الكتاب مسموعًا — ثم اكتب فائدتك في «ملاحظاتي».</li>
          <li><b>✓ أنهيت</b>: علّم الدرس فيُحسب تقدّمك. ضاق وقتك؟ سجّله حدًّا أدنى وأكمله لاحقًا.</li>
          <li><b>تأخّرت؟</b> «مساري» يعيد توزيع ما بقي على وتيرتك، دون أن يضيع شيء.</li>
          <li><b>🔍</b> ابحث في الموقع كله، أو داخل الدرس في تفريغه ونص كتابه.</li></ol>
        <p class="muted small">الأسبوع ستة أيام دراسة ثم يوم «استدراك وراحة». وكيف تدرس — المنهجية وقواعد الاختبار — في «دليل الدراسة».</p>`,
      html`<h2>مذهبك في الفقه</h2><p class="reading">دروس الفقه مقسّمة على المذاهب الأربعة. اختر مذهبك ليظهر مساره ومصادره تلقائيًا، ويمكنك تغييره لاحقًا من الإعدادات.</p>
        <div class="ob-mads">${C.program.madhahib.map((m) => `<button type="button" class="btn ${state.settings.madhhab === m ? 'primary' : ''}" data-obmad="${m}">${m}</button>`).join('')}</div>
        ${madAudio ? `<div class="section"><div class="media-h">🎧 ${esc(madAudio.title)}</div><audio controls preload="none" src="${esc(encodeURI(madAudio.src))}"></audio></div>` : ''}`,
      html`<h2>متى تبدأ؟</h2><p class="reading">ترتيب المقررات هو ترتيب القناة دائمًا؛ اختر المواعيد التي تناسبك. يمكنك تعديلها لاحقًا من «مساري».</p>
        <div class="ob-plans">${[
          ['none', 'مع الدفعة', 'أتبع مواعيد القناة الرسمية كما هي.'],
          ['today', 'من اليوم بإيقاع الدفعة', 'أبدأ من أول المقرر اليوم، بمقرر يوم في كل يوم دراسي.'],
          ['fast', 'مسار سريع', 'أبدأ اليوم بدرسين في كل يوم دراسي.'],
        ].map(([k, t, d]) => { const p = state.settings.plan; const on = k === 'none' ? !p : p && (k === 'fast' ? p.pace === 'perday' : p.pace === 'cohort'); return `<button type="button" class="card ob-plan${on ? ' on' : ''}" data-obplan="${k}"><b>${t}</b><span class="muted small">${d}</span></button>`; }).join('')}</div>
        <p class="muted small">تريد تاريخ نهاية محددًا أو أيام راحة أخرى؟ ستجدها في «مساري».</p>`,
      html`<h2>اجعلها عادة</h2>
        <ul class="reading small"><li>🔔 <b>التذكير اليومي</b>: اختر وقتًا فيصلك درس يومك (في تقويم هاتفك أو تنبيهًا). الزر أدناه يأخذك إليه.</li>
          <li>🔑 <b>رابطك الخاص</b> هو مفتاح تقدّمك: احفظه من «رابطي الخاص» في القائمة (نسخ، بريد، ملف، أو رمز QR للهاتف) وافتحه على أجهزتك الأخرى.</li>
          <li>📱 ثبّت الموقع على شاشتك الرئيسية ليفتح كالتطبيق ويعمل دون إنترنت.</li></ul>
        <h3>المظهر</h3><p class="muted small">يُحفظ على هذا الجهاز، ويُغيَّر متى شئت من زر ◐.</p>
        <div class="swatches">${THEMES.map(([v, l, bg]) => `<button type="button" class="swatch${(ui.theme || 'auto') === v ? ' on' : ''}" data-obtheme="${v}"><i style="background:${bg}"></i><span>${l}</span></button>`).join('')}</div>
        <div class="field section"><label>حجم خط القراءة</label><div class="seg">${[[0, 'أ'], [1, 'أ+'], [2, 'أ++'], [3, 'أ+++']].map(([v, l]) => `<button type="button" data-obsize="${v}" class="${(ui.size | 0) === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>
        <div class="preview reading">نموذج: تظهر الملاحظات ونصوص الدروس بهذا الحجم.</div>`,
    ];
    return `<div class="ob-card card" role="dialog" aria-modal="true" aria-label="مرحبًا"><div class="ob-dots">${steps.map((_, i) => `<i class="${i === obStep ? 'on' : ''}"></i>`).join('')}</div>
      ${steps[obStep]}
      <div class="row spread section"><button type="button" class="btn ghost" data-ob="skip">تخطَّ</button>
        <span class="row">${obStep ? '<button type="button" class="btn" data-ob="prev">→ السابق</button>' : ''}
        ${obStep < steps.length - 1 ? '<button type="button" class="btn primary" data-ob="next">التالي ←</button>' : '<button type="button" class="btn" data-ob="remind">🔔 فعّل التذكير</button><button type="button" class="btn primary" data-ob="done">ابدأ الدراسة</button>'}</span></div></div>`;
  }
  function openOnboarding(step = 0) {
    obStep = step; let el = $('#onboard');
    if (!el) { el = document.createElement('div'); el.id = 'onboard'; el.className = 'onboard'; document.body.append(el); }
    el.innerHTML = obHtml(); root.classList.add('scroll-lock');
    setTimeout(() => el.querySelector('[data-ob="next"], [data-ob="done"]')?.focus(), 30);
  }
  function closeOnboarding() { $('#onboard')?.remove(); root.classList.remove('scroll-lock'); BinaaUI.set({ onboarded: true }); }
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-onboard]')) return openOnboarding(0);
    if (!e.target.closest('#onboard')) return;
    const ob = e.target.closest('[data-ob]'), m = e.target.closest('[data-obmad]'), t = e.target.closest('[data-obtheme]'), z = e.target.closest('[data-obsize]');
    const op = e.target.closest('[data-obplan]');
    if (op) { const k = op.dataset.obplan; const t = localISO(); setSetting('plan', k === 'none' ? null : k === 'fast' ? { from: t, pace: 'perday', perDay: 2, target: '', rest: [OFFICIAL_REST] } : { from: t, pace: 'cohort', perDay: 1, target: '', rest: [OFFICIAL_REST] }); }
    else if (m) { setSetting('madhhab', m.dataset.obmad); }
    else if (t) BinaaUI.set({ theme: t.dataset.obtheme });
    else if (z) BinaaUI.set({ size: Number(z.dataset.obsize) });
    else if (ob) {
      const a = ob.dataset.ob;
      if (a === 'skip' || a === 'done') { closeOnboarding(); BinaaUI.set({ news: NEWS_V }); route(); return; }
      if (a === 'about' || a === 'remind') { e.preventDefault(); closeOnboarding(); BinaaUI.set({ news: NEWS_V }); location.hash = a === 'about' ? '#/about' : '#/settings';
        if (a === 'remind') setTimeout(() => $('#remCard')?.scrollIntoView({ block: 'start' }), 600); return; }
      obStep += a === 'next' ? 1 : -1;
    } else return;
    $('#onboard').innerHTML = obHtml();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#onboard')) { closeOnboarding(); route(); } });

  // ---------------------------------------------------------------- boot
  renderSync(); route(); pull();
  // lesson lists mark the lessons that have the book read aloud (the manifest is small; loaded once, after first paint)
  setTimeout(() => loadData('audiobooks.js', 'AUDIOBOOKS').then((AB) => AB && document.querySelectorAll('.icons[data-lid]').forEach((el) => {
    if (AB.lessons[el.dataset.lid] && !el.querySelector('[data-abi]') && !el.querySelector('[title="صوتية"]')) el.insertAdjacentHTML('afterbegin', '<span title="الكتاب مسموعًا" data-abi>🎧</span>');
  })), 600);
  if (!BinaaUI.get().onboarded && !Object.keys(state.items).length && !state.settings.madhhab) openOnboarding(0);
})();
