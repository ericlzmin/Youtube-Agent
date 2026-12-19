/* YouTube Agent web demo.
   Replays recorded agent runs step by step. Opened from a local server with
   ?live=http://localhost:8000 it streams a real run from the local backend instead.
   No dependencies and no build step. */
(function () {
  'use strict';

  var TARGET_MS = 6000; // a whole replay lasts about this long, scaled from real timings
  var MIN_STEP = 320;
  var MAX_STEP = 1500;
  var GAP = 110;

  var params = new URLSearchParams(location.search);
  var motion = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  var narrow = window.matchMedia ? window.matchMedia('(max-width: 900px)') : { matches: false };
  var LIVE = parseLive(params.get('live'));

  var S = {
    lang: initLang(),
    index: [],
    cache: {},
    run: null,
    k: 0,          // steps finished
    running: -1,   // index of the step in progress
    playing: false,
    token: 0,      // bumped to cancel a replay or a live run
    cardSig: '',
    animatedGen: -1,
    gradeShown: 0,
    liveStart: 0,
    liveTimer: 0
  };
  var els = {};

  /* ---------- helpers ---------- */

  function $(sel) { return document.querySelector(sel); }
  function each(sel, fn) { Array.prototype.forEach.call(document.querySelectorAll(sel), fn); }
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      });
    }
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, kid) {
    if (kid === null || kid === undefined || kid === false) return;
    if (Array.isArray(kid)) { kid.forEach(function (k) { add(el, k); }); return; }
    el.appendChild(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function t(key, vars) { return window.I18N.t(S.lang, key, vars); }
  function fmtSec(ms) { return (ms / 1000).toFixed(1) + 's'; }
  function fmt1(n) { return (Math.round(n * 10) / 10).toFixed(1); }

  /* ---------- language ---------- */

  function initLang() {
    var q = params.get('lang');
    if (q === 'zh' || q === 'en') return q;
    try { if (localStorage.getItem('yta.lang') === 'en') return 'en'; } catch (e) { /* storage blocked */ }
    return 'zh';
  }

  function setLang(lang) {
    if (lang === S.lang) return;
    S.lang = lang;
    try { localStorage.setItem('yta.lang', lang); } catch (e) { /* storage blocked */ }
    if (params.has('lang')) { params.set('lang', lang); syncURL(); }
    applyStatic();
    renderChips();
    renderQuestion();
    renderFoot();
    rebuildTrail();
    renderCard(true);
    renderMeta();
    updateButtons();
  }

  function applyStatic() {
    document.documentElement.lang = S.lang === 'zh' ? 'zh-CN' : 'en';
    document.title = t('doc.title');
    each('[data-i18n]', function (el) { el.textContent = t(el.getAttribute('data-i18n')); });
    each('[data-i18n-attr]', function (el) {
      el.getAttribute('data-i18n-attr').split(';').forEach(function (pair) {
        var p = pair.split(':');
        if (p.length === 2) el.setAttribute(p[0], t(p[1]));
      });
    });
    each('[data-lang-block]', function (el) { el.hidden = el.getAttribute('data-lang-block') !== S.lang; });
    each('[data-lang]', function (el) { el.setAttribute('aria-pressed', String(el.getAttribute('data-lang') === S.lang)); });
    els.how.setAttribute('aria-labelledby', S.lang === 'zh' ? 'howTitleZh' : 'howTitleEn');
    els.input.placeholder = LIVE ? t('ask.live', { host: hostOf(LIVE) }) : t('ask.static');
  }

  function syncURL() {
    var qs = params.toString();
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
  }

  /* ---------- run data ---------- */

  function getJSON(url) {
    return fetch(url, { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  // Derive rounds, attempts and final check results from the raw steps.
  function prepare(run) {
    var round = 0, genInRound = 0, kept = 0, rewrites = 0, regens = 0;
    var fin = { kept: null, total: null, grounded: null, useful: null };
    run.steps = run.steps || [];
    run.videos = run.videos || [];
    run.cited = run.cited || [];
    run.steps.forEach(function (s) {
      if (s.type === 'search' || s.type === 'retrieve_live') {
        round++; genInRound = 0; fin.grounded = null; fin.useful = null;
      }
      if (!round) round = 1;
      s._round = round;
      if (s.type === 'grade' && s.results) {
        kept = s.results.filter(function (r) { return r.keep; }).length;
        s._kept = kept; s._total = s.results.length;
        fin.kept = kept; fin.total = s.results.length;
      }
      if (s.type === 'generate') {
        genInRound++; s._attempt = genInRound; s._kept = kept;
        if (genInRound > 1) regens++;
      }
      if (s.type === 'grounded' && typeof s.pass === 'boolean') fin.grounded = s.pass;
      if (s.type === 'useful' && typeof s.pass === 'boolean') fin.useful = s.pass;
      if (s.type === 'rewrite') rewrites++;
    });
    run._rounds = Math.max(round, 1);
    run._rewrites = rewrites;
    run._regens = regens;
    run._final = fin;
    run._total = run.total_ms || run.steps.reduce(function (a, s) { return a + (s.ms || 0); }, 0);
    return run;
  }

  function lastGen(run) {
    for (var i = run.steps.length - 1; i >= 0; i--) if (run.steps[i].type === 'generate') return i;
    return -1;
  }
  function finalText(run) {
    if (run.answer) return run.answer;
    var g = lastGen(run);
    return g >= 0 ? (run.steps[g].text || '') : '';
  }
  function outcomeOf(run) {
    if (run.outcome) return run.outcome;
    if (run._final.useful === true) return (run._rewrites || run._regens) ? 'passed_after_retry' : 'passed';
    return 'retry_limit';
  }
  function verdictClass(run) {
    var o = outcomeOf(run);
    return o === 'passed' ? 'ok' : o === 'passed_after_retry' ? 'mid' : 'low';
  }

  /* ---------- chips, question, footer ---------- */

  function renderChips() {
    els.chips.textContent = '';
    S.index.forEach(function (item) {
      var label = (item.label && (item.label[S.lang] || item.label.zh)) || item.id;
      els.chips.appendChild(h('button', { type: 'button', class: 'chip', 'data-id': item.id, 'aria-pressed': 'false' }, label));
    });
    markChips();
  }
  function markChips() {
    each('.chip', function (c) {
      var on = !!(S.run && !S.run.live && S.run.id === c.getAttribute('data-id'));
      c.setAttribute('aria-pressed', String(on));
    });
  }

  function provenance(run) {
    if (run.live) return t('p.live');
    if (run.sample) return t('p.sample');
    return run.recorded_at ? t('p.real', { date: run.recorded_at }) : '';
  }

  function renderQuestion() {
    var run = S.run;
    if (!run) { els.qMeta.textContent = ''; els.question.hidden = true; els.qZh.hidden = true; return; }
    els.qMeta.textContent = [t('scene.' + (run.scene || 'live')), provenance(run)].filter(Boolean).join(' · ');
    els.question.textContent = run.question || '';
    els.question.hidden = !run.question;
    var zh = S.lang === 'zh' && run.question_zh ? run.question_zh : '';
    els.qZh.textContent = zh;
    els.qZh.hidden = !zh;
  }

  function renderFoot() {
    var run = S.run, foot = els.foot;
    foot.textContent = '';
    if (run && !run.live) {
      foot.appendChild(h('span', {
        text: run.sample ? t('foot.sample') : t('foot.real', { date: run.recorded_at || '', model: run.model ? t('foot.model', { m: run.model }) : '' })
      }));
      foot.appendChild(h('span', { text: t('foot.speed') }));
    } else if (LIVE) {
      foot.appendChild(h('span', { text: t('foot.live', { host: hostOf(LIVE) }) }));
    }
    foot.appendChild(h('button', { type: 'button', class: 'link small', 'data-open': 'about', text: t('foot.about') }));
  }

  /* ---------- replay ---------- */

  function selectRun(id, autoplay, fromUser) {
    var item = null;
    S.index.forEach(function (r) { if (r.id === id) item = r; });
    if (!item) item = S.index[0];
    if (!item) return Promise.resolve();
    var cached = S.cache[item.id];
    var load = cached ? Promise.resolve(cached) : getJSON('data/runs/' + item.file).then(function (data) {
      data.scene = data.scene || item.scene;
      return (S.cache[item.id] = prepare(data));
    });
    return load.then(function (run) {
      if (fromUser && params.get('run') !== item.id) { params.set('run', item.id); syncURL(); }
      play(run, !autoplay || motion.matches);
    }).catch(function () { showError(t('c.loadError')); });
  }

  async function play(run, instant) {
    var token = ++S.token;
    clearInterval(S.liveTimer);
    S.run = run; S.k = 0; S.running = -1; S.cardSig = ''; S.animatedGen = -1;
    markChips(); renderQuestion(); renderFoot(); clearTrail();

    if (instant || !run.steps.length) {
      S.k = run.steps.length; S.playing = false; S.animatedGen = lastGen(run);
      rebuildTrail(); renderCard(true); renderMeta(); updateButtons();
      return;
    }

    S.playing = true;
    updateButtons(); renderCard(true); renderMeta();
    var scale = Math.min(1, TARGET_MS / Math.max(run._total, 1));
    for (var i = 0; i < run.steps.length; i++) {
      var s = run.steps[i];
      S.running = i; S.gradeShown = 0;
      appendRow(i, 'run', true); renderCard(); renderMeta();
      var d = clamp((s.ms || 600) * scale, MIN_STEP, MAX_STEP);
      if (s.type === 'grade') await animateGrade(i, d, token); else await sleep(d);
      if (token !== S.token) return;
      S.k = i + 1; S.running = -1;
      replaceRow(i); renderCard(); renderMeta();
      await sleep(GAP);
      if (token !== S.token) return;
    }
    S.playing = false;
    updateButtons(); renderCard(); renderMeta();
  }

  function skip() {
    if (!S.run || !S.playing || S.run.live) return;
    S.token++;
    S.k = S.run.steps.length; S.running = -1; S.playing = false;
    rebuildTrail(); renderCard(); renderMeta(); updateButtons();
  }

  function updateButtons() {
    var b = els.replay;
    if (!S.run || S.run._error || !S.run.steps.length || (S.run.live && S.playing)) b.hidden = true;
    else { b.hidden = false; b.textContent = S.playing ? t('btn.skip') : t('btn.replay'); }
    var open = !els.panel.classList.contains('collapsed');
    els.toggle.textContent = open ? t('trail.hide') : t('trail.show');
    els.toggle.setAttribute('aria-expanded', String(open));
    els.card.setAttribute('aria-busy', String(S.playing));
    if (LIVE) {
      var busy = !!(S.playing && S.run && S.run.live);
      els.input.disabled = busy;
      els.send.disabled = busy;
    }
  }

  /* ---------- research trail ---------- */

  function clearTrail() { els.trail.textContent = ''; }

  function rebuildTrail() {
    clearTrail();
    if (!S.run) return;
    for (var i = 0; i < S.k; i++) appendRow(i, statusOf(i), false);
    if (S.running >= 0) appendRow(S.running, 'run', false);
  }

  function appendRow(i, status, animate) {
    var s = S.run.steps[i];
    if (s._round > 1 && (s.type === 'search' || s.type === 'retrieve_live')) {
      els.trail.appendChild(h('li', { class: 'round' + (animate ? '' : ' still') }, t('round', { r: s._round })));
    }
    var li = rowEl(i, status);
    if (!animate) li.classList.add('still');
    els.trail.appendChild(li);
    if (animate) keepInView();
  }

  function replaceRow(i) {
    var old = els.trail.querySelector('.step[data-i="' + i + '"]');
    var li = rowEl(i, statusOf(i));
    li.classList.add('still');
    if (old) old.parentNode.replaceChild(li, old); else els.trail.appendChild(li);
  }

  function keepInView() {
    var c = els.trail;
    if (c.scrollHeight > c.clientHeight + 4) c.scrollTop = c.scrollHeight;
  }

  function statusOf(i) {
    var s = S.run.steps[i];
    if (s.type === 'stop') return 'stop';
    if ((s.type === 'grounded' || s.type === 'useful') && s.pass === false) return 'fail';
    if (s.type === 'grade' && s._total && !s._kept) return 'fail';
    return 'ok';
  }

  function stepTitle(s) {
    return s.type === 'generate' && s._attempt > 1 ? t('s.regenerate') : t('s.' + s.type);
  }

  function stepDetail(s, status) {
    if (status === 'run') return s.type === 'grade' ? '' : t('r.' + s.type);
    switch (s.type) {
      case 'search': return t('d.search', { n: s.count });
      case 'retrieve': return t('d.retrieve', { n: s.count });
      case 'retrieve_live': return t('d.retrieve_live', { n: s.count });
      case 'grade': return s._kept ? t('d.grade', { k: s._kept, d: s._total - s._kept }) : t('d.gradeNone');
      case 'generate': return s._attempt > 1 ? t('d.regenerate', { a: s._attempt }) : t('d.generate', { k: s._kept });
      case 'grounded': return t(s.pass ? 'd.groundedOk' : 'd.groundedNo');
      case 'useful': return t(s.pass ? 'd.usefulOk' : 'd.usefulNo');
      case 'stop': return t('d.stop', { n: S.run._rewrites });
      default: return '';
    }
  }

  function rowEl(i, status) {
    var s = S.run.steps[i];
    var body = h('div', { class: 's-body' }, h('span', { class: 's-title', text: stepTitle(s) }));
    var detail = stepDetail(s, status);
    if (detail) body.appendChild(h('span', { class: 's-detail', text: detail }));
    if (s.type === 'grade' && s.results && s.results.length) {
      body.appendChild(gradeEl(s, status === 'run' ? S.gradeShown : s.results.length));
    }
    if (s.type === 'rewrite' && status !== 'run' && s.to) {
      body.appendChild(h('span', { class: 'rw', lang: 'en' }, h('s', { text: s.from || '' }), h('span', { text: '→ ' + s.to })));
    }
    if (s.type === 'useful' && status !== 'run' && s.feedback) {
      body.appendChild(h('q', { class: 's-quote', lang: 'en', text: s.feedback }));
    }
    var time = '';
    if (status !== 'run' && s.type !== 'stop') time = typeof s.ms === 'number' ? fmtSec(s.ms) : '—';
    return h('li', { class: 'step ' + status, 'data-i': i },
      h('span', { class: 'sdot', 'aria-hidden': 'true' }),
      body,
      h('span', { class: 's-time', text: time }));
  }

  function gradeEl(s, shown) {
    var grid = h('div', { class: 'grid' });
    for (var j = 0; j < shown && j < s.results.length; j++) grid.appendChild(squareEl(s, j));
    var cap = h('span', { class: 'grid-cap', text: capText(s, shown) });
    return h('div', { class: 'grade' }, grid, cap);
  }
  function capText(s, shown) {
    return shown < s.results.length ? t('d.gradeRun', { i: shown, n: s.results.length }) : t('grid.legend');
  }
  function squareEl(s, j) {
    var r = s.results[j];
    var titles = (r.videos || []).map(function (vi) { var v = S.run.videos[vi]; return v ? v.title : ''; }).filter(Boolean);
    var label = t('grid.cap', {
      i: j + 1,
      state: t(r.keep ? 'grid.keep' : 'grid.drop'),
      titles: titles.length ? titles.join(t('grid.sep')) : t('grid.none')
    });
    return h('button', { type: 'button', class: 'sq' + (r.keep ? '' : ' no'), 'aria-label': label, 'data-cap': label });
  }

  async function animateGrade(i, dur, token) {
    var s = S.run.steps[i];
    var n = s.results ? s.results.length : 0;
    if (!n) { await sleep(dur); return; }
    var per = dur / n;
    for (var j = 0; j < n; j++) {
      await sleep(per);
      if (token !== S.token) return;
      S.gradeShown = j + 1;
      var row = els.trail.querySelector('.step[data-i="' + i + '"]');
      if (!row) continue;
      var grid = row.querySelector('.grid'), cap = row.querySelector('.grid-cap');
      if (grid) grid.appendChild(squareEl(s, j));
      if (cap) cap.textContent = t('d.gradeRun', { i: j + 1, n: n });
    }
  }

  function onSquare(e, entering) {
    var sq = e.target.closest ? e.target.closest('.sq') : null;
    if (!sq) return;
    var row = sq.closest('.step');
    var cap = row && row.querySelector('.grid-cap');
    if (!cap) return;
    if (entering) { cap.textContent = sq.getAttribute('data-cap'); return; }
    var i = +row.getAttribute('data-i');
    var s = S.run && S.run.steps[i];
    if (s) cap.textContent = capText(s, row.classList.contains('run') ? S.gradeShown : s.results.length);
  }

  /* ---------- answer card ---------- */

  function cardView() {
    var run = S.run;
    if (!run) return { kind: 'welcome' };
    if (run._error) return { kind: 'error', msg: run._error };
    var n = run.steps.length;
    if (!S.playing && S.k >= n) return n ? { kind: 'final' } : { kind: run.live ? 'welcome' : 'empty' };

    // between two replayed steps, keep describing the step that comes next
    var cur = S.running >= 0 ? run.steps[S.running] : (!run.live && S.k < n ? run.steps[S.k] : null);
    var label = cur ? t('r.' + cur.type) : t('r.start');
    var g = -1;
    for (var i = S.k - 1; i >= 0; i--) if (run.steps[i].type === 'generate') { g = i; break; }
    if (g < 0) return { kind: 'work', label: label };

    var failed = null, newRound = false, stopped = false;
    var upto = S.running >= 0 ? S.running : S.k - 1;
    for (var j = g + 1; j <= upto; j++) {
      var s = run.steps[j];
      if (j < S.k && !failed && (s.type === 'grounded' || s.type === 'useful') && s.pass === false) failed = s.type;
      if (s.type === 'search' || s.type === 'retrieve_live') newRound = true;
      if (s.type === 'stop') stopped = true;
    }
    if (stopped) return { kind: 'stale', gen: g, reason: 'r.stop' };
    if (failed === 'useful' && newRound) return { kind: 'work', label: label, note: true };
    if (failed) return { kind: 'stale', gen: g, reason: failed === 'grounded' ? 'c.staleGround' : 'c.staleUseful' };
    return { kind: 'draft', gen: g };
  }

  function renderCard(force) {
    var v = cardView();
    var sig = [v.kind, v.gen, v.reason, v.note ? 1 : 0, v.msg || '', S.lang].join('|');
    if (!force && sig === S.cardSig) {
      var lab = els.card.querySelector('.work-label');
      if (lab && v.label) lab.textContent = v.label;
      return;
    }
    S.cardSig = sig;
    var card = els.card;
    card.textContent = '';

    if (v.kind === 'welcome') { card.appendChild(h('p', { class: 'welcome', text: t('c.welcome') })); return; }
    if (v.kind === 'empty') { card.appendChild(h('p', { class: 'welcome', text: t('c.empty') })); return; }
    if (v.kind === 'error') { card.appendChild(h('div', { class: 'notice' }, h('p', { text: v.msg }))); return; }
    if (v.kind === 'work') {
      if (v.note) card.appendChild(h('p', { class: 'note', text: t('c.prevFailed') }));
      card.appendChild(h('div', { class: 'working' },
        h('span', { class: 'pulse', 'aria-hidden': 'true' }),
        h('span', { class: 'work-label', text: v.label })));
      ['92%', '84%', '58%'].forEach(function (w) {
        card.appendChild(h('div', { class: 'skel', style: '--w:' + w, 'aria-hidden': 'true' }));
      });
      return;
    }

    var run = S.run;
    if (v.kind === 'draft' || v.kind === 'stale') {
      card.appendChild(h('span', { class: 'tag' + (v.kind === 'stale' ? ' warn' : ''), text: v.kind === 'stale' ? t(v.reason) : t('c.draft') }));
      card.appendChild(answerEl(run.steps[v.gen].text || '', { final: false, gen: v.gen, stale: v.kind === 'stale' }));
      return;
    }

    var text = finalText(run);
    if (outcomeOf(run) === 'retry_limit') {
      card.appendChild(h('div', { class: 'notice' },
        h('strong', { text: t('c.lowTitle') }),
        h('p', { text: t('c.lowBody', { n: run._rewrites }) })));
    }
    if (!text) { card.appendChild(h('p', { class: 'welcome', text: t('c.empty') })); return; }
    card.appendChild(answerEl(text, { final: true, gen: lastGen(run) }));
    var src = sourcesEl(run);
    if (src) card.appendChild(src);
    card.appendChild(verdictEl(run));
  }

  function answerEl(md, o) {
    var ctx = citeCtx(o.final);
    var animate = o.gen !== S.animatedGen && !motion.matches;
    var el = h('div', { class: 'answer' + (o.final ? '' : ' is-draft') + (o.stale ? ' is-stale' : '') + (animate ? ' reveal' : ''), lang: 'en' });
    renderMarkdown(md, ctx).forEach(function (node, i) {
      if (animate) node.style.animationDelay = (i * 90) + 'ms';
      el.appendChild(node);
    });
    if (o.final) linkTitles(el, ctx);
    S.animatedGen = o.gen;
    return el;
  }

  function sourcesEl(run) {
    if (!run.cited.length) return null;
    var list = h('ol', { class: 'src-list' });
    run.cited.forEach(function (vi, j) {
      var v = run.videos[vi];
      if (!v) return;
      var n = j + 1;
      var title = v.url && !run.sample
        ? h('a', { class: 'src-t', href: v.url, target: '_blank', rel: 'noopener noreferrer', lang: 'en', title: t('c.open') }, v.title)
        : h('span', { class: 'src-t', lang: 'en' }, v.title);
      list.appendChild(h('li', { class: 'src', id: 'src-' + n, 'data-n': n },
        h('span', { class: 'src-n', text: String(n) }),
        title,
        h('span', { class: 'src-m', text: videoMeta(v) })));
    });
    return h('section', { class: 'sources' },
      h('h3', { text: t(run.cited_mode === 'context' ? 'c.sourcesCtx' : 'c.sources') }),
      list);
  }

  function verdictEl(run) {
    var f = run._final, cls = verdictClass(run);
    var reason = cls === 'ok' ? t('v.allPass')
      : cls === 'mid' ? (run._rewrites ? t('v.afterRewrite', { n: run._rewrites }) : t('v.afterRegen', { n: run._regens }))
      : t('v.retryLimit', { n: run._rewrites });
    var checks = h('ul', { class: 'checks' });
    if (f.total) checks.appendChild(h('li', { class: f.kept ? 'pass' : 'fail', text: t('chk.rel', { k: f.kept, n: f.total }) }));
    if (f.grounded !== null) checks.appendChild(h('li', { class: f.grounded ? 'pass' : 'fail', text: t('chk.grounded') }));
    if (f.useful !== null) checks.appendChild(h('li', { class: f.useful ? 'pass' : 'fail', text: t('chk.useful') }));
    return h('div', { class: 'verdict ' + cls },
      h('span', { class: 'v-label' }, h('span', { class: 'v-dot', 'aria-hidden': 'true' }), t(cls === 'ok' ? 'v.high' : cls === 'mid' ? 'v.mid' : 'v.low')),
      h('span', { class: 'v-reason', text: reason }),
      checks);
  }

  function compact(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '';
    try { return new Intl.NumberFormat(S.lang === 'zh' ? 'zh-CN' : 'en', { notation: 'compact', maximumFractionDigits: 1 }).format(n); }
    catch (e) { return String(n); }
  }
  function fmtMonth(iso) {
    if (!iso) return '';
    var d = new Date(iso.length === 10 ? iso + 'T00:00:00Z' : iso);
    if (isNaN(d.getTime())) return '';
    try { return new Intl.DateTimeFormat(S.lang === 'zh' ? 'zh-CN' : 'en', { year: 'numeric', month: 'short', timeZone: 'UTC' }).format(d); }
    catch (e) { return iso.slice(0, 7); }
  }
  function videoMeta(v) {
    return [
      v.channel,
      typeof v.views === 'number' ? t('c.views', { v: compact(v.views) }) : '',
      typeof v.likes === 'number' ? t('c.likes', { l: compact(v.likes) }) : '',
      fmtMonth(v.published)
    ].filter(Boolean).join(' · ');
  }

  function setHighlight(n, on) {
    each('.cite[data-n="' + n + '"]', function (b) { b.classList.toggle('hl', on); });
    each('.src[data-n="' + n + '"]', function (r) { r.classList.toggle('hl', on); });
  }
  function onCite(e, on) {
    var x = e.target.closest ? e.target.closest('.cite, .src') : null;
    if (x) setHighlight(x.getAttribute('data-n'), on);
  }

  /* ---------- safe markdown (builds DOM nodes, never HTML strings) ---------- */

  var RE_LIST = /^\s*(?:[-*+•]|\d{1,2}[.)])\s+/;
  var RE_HEAD = /^\s{0,3}#{1,6}\s+/;
  var RE_FENCE = /^\s*```/;
  var RE_INLINE = /(`[^`\n]+`)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\s][^*\n]*?)\*|\[(\d{1,2})\]|(https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?])/g;

  function renderMarkdown(md, ctx) {
    var lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
    var out = [], i = 0, inFence = false;
    // a citation marker hugs the word before it, so it never wraps onto a line of its own
    lines = lines.map(function (l) {
      if (RE_FENCE.test(l)) inFence = !inFence;
      return inFence ? l : l.replace(/[ \t]+(\[\d{1,2}\])(?!\()/g, '$1');
    });
    while (i < lines.length) {
      var line = lines[i];
      if (RE_FENCE.test(line)) {
        var code = [];
        i++;
        while (i < lines.length && !RE_FENCE.test(lines[i])) code.push(lines[i++]);
        i++;
        out.push(h('pre', null, h('code', { text: code.join('\n') })));
        continue;
      }
      if (!line.trim()) { i++; continue; }
      if (RE_HEAD.test(line)) {
        out.push(h('h4', null, inline(line.replace(RE_HEAD, '').replace(/\s#+\s*$/, ''), ctx)));
        i++;
        continue;
      }
      if (RE_LIST.test(line)) {
        var list = h(/^\s*\d/.test(line) ? 'ol' : 'ul');
        while (i < lines.length && RE_LIST.test(lines[i])) {
          var li = h('li', null, inline(lines[i].replace(RE_LIST, ''), ctx));
          i++;
          while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !RE_LIST.test(lines[i])) {
            add(li, [' ', inline(lines[i].trim(), ctx)]);
            i++;
          }
          list.appendChild(li);
        }
        out.push(list);
        continue;
      }
      var buf = [line.trim()];
      i++;
      while (i < lines.length && lines[i].trim() && !RE_FENCE.test(lines[i]) && !RE_HEAD.test(lines[i]) && !RE_LIST.test(lines[i])) {
        buf.push(lines[i++].trim());
      }
      out.push(h('p', null, inline(buf.join(' '), ctx)));
    }
    return out;
  }

  function inline(text, ctx) {
    var nodes = [], last = 0, m;
    var re = new RegExp(RE_INLINE.source, 'g');
    while ((m = re.exec(text))) {
      if (m.index > last) nodes.push(document.createTextNode(text.slice(last, m.index)));
      if (m[1]) nodes.push(h('code', { text: m[1].slice(1, -1) }));
      else if (m[2]) nodes = nodes.concat(linkNodes(m[2], m[3], ctx));
      else if (m[4] || m[5]) nodes.push(h('strong', null, inline(m[4] || m[5], ctx)));
      else if (m[6]) nodes.push(h('em', null, inline(m[6], ctx)));
      else if (m[7]) nodes.push(citeNode(parseInt(m[7], 10), ctx));
      else if (m[8]) nodes = nodes.concat(urlNodes(m[8], ctx));
      last = re.lastIndex;
    }
    if (last < text.length) nodes.push(document.createTextNode(text.slice(last)));
    return nodes;
  }

  function ytId(url) {
    var m = /(?:youtube\.com\/watch\?(?:[^#\s]*&)?v=|youtu\.be\/|youtube\.com\/shorts\/)([\w-]{11})/.exec(url);
    return m ? m[1] : null;
  }
  function citeCtx(final) {
    var run = S.run, map = {};
    run.cited.forEach(function (vi, j) { var v = run.videos[vi]; if (v && v.id) map[v.id] = j + 1; });
    return { final: final, max: run.cited.length, idToN: map, used: {} };
  }
  function citeNode(n, ctx) {
    if (!ctx.final || !n || n > ctx.max) return h('sup', { class: 'cite-ghost', text: String(n) });
    ctx.used[n] = true;
    // a link, not a button: buttons are atomic inlines and could wrap away from the word they cite
    return h('sup', null, h('a', { class: 'cite', href: '#src-' + n, 'data-n': n, 'aria-label': t('c.cite', { n: n }) }, String(n)));
  }
  function linkNodes(label, url, ctx) {
    var id = ytId(url), n = id ? ctx.idToN[id] : 0;
    var inner = inline(label, ctx);
    if (ctx.final && n) return inner.concat([citeNode(n, ctx)]);
    return [h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, inner)];
  }
  function urlNodes(url, ctx) {
    var id = ytId(url), n = id ? ctx.idToN[id] : 0;
    if (ctx.final && n) return [citeNode(n, ctx)];
    var shown = url.replace(/^https?:\/\/(www\.)?/, '');
    if (shown.length > 42) shown = shown.slice(0, 40) + '…';
    return [h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: shown })];
  }

  // Add a citation after the first plain-text mention of each cited title that has none yet.
  function linkTitles(root, ctx) {
    var run = S.run;
    run.cited.forEach(function (vi, j) {
      var n = j + 1;
      if (ctx.used[n]) return;
      var v = run.videos[vi];
      var title = v && v.title ? v.title.trim() : '';
      if (title.length < 12) return;
      var needle = title.toLowerCase();
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: function (node) {
          return node.parentNode.closest('code, pre, a, button, sup') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
        }
      });
      var node;
      while ((node = walker.nextNode())) {
        var at = node.data.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        var rest = node.splitText(at + title.length);
        rest.parentNode.insertBefore(citeNode(n, ctx), rest);
        break;
      }
    });
  }

  /* ---------- progress and status ---------- */

  function renderMeta() {
    var run = S.run, prog = els.prog, bar = prog.firstElementChild;
    if (!run || run._error) {
      els.meta.textContent = t('meta.idle');
      bar.style.width = '0';
      prog.className = 'prog';
      return;
    }
    var n = run.steps.length;
    if (run.live && S.playing) {
      els.meta.textContent = t('meta.live', { s: fmt1((Date.now() - S.liveStart) / 1000) });
      prog.className = 'prog indet';
      return;
    }
    // "retry limit reached" is a verdict, not a step the agent took
    var shown = run.steps.filter(function (s) { return s.type !== 'stop'; }).length;
    if (S.playing) els.meta.textContent = t('meta.playing', { i: Math.min((S.running >= 0 ? S.running : S.k) + 1, shown), n: shown });
    else els.meta.textContent = t('meta.done', { n: shown, s: fmt1(run._total / 1000) }) + (run._rounds > 1 ? t('meta.rounds', { r: run._rounds }) : '');
    bar.style.width = (n ? (S.k / n) * 100 : 0).toFixed(1) + '%';
    prog.className = 'prog ' + (S.playing ? 'run' : verdictClass(run));
  }

  function showError(msg) {
    S.run = null;
    S.cardSig = '';
    els.card.textContent = '';
    els.card.appendChild(h('div', { class: 'notice' }, h('p', { text: msg })));
  }

  /* ---------- live mode ---------- */

  function parseLive(v) {
    if (!v) return null;
    try {
      var u = new URL(v);
      if (!/^https?:$/.test(u.protocol)) return null;
      if (['localhost', '127.0.0.1', '[::1]'].indexOf(u.hostname) < 0) return null; // only a local backend
      return u.origin;
    } catch (e) { return null; }
  }
  function hostOf(origin) { return origin.replace(/^https?:\/\//, ''); }

  function decodeEntities(s) {
    if (s.indexOf('&') < 0) return s;
    var doc = new DOMParser().parseFromString('<!doctype html><body>' + s, 'text/html');
    return doc.body.textContent || s;
  }

  // The backend packs each video into text like "Author: …\nVideo URL: …\nTitle: …".
  function parseVideos(text) {
    var s = String(text || '').replace(/\\n/g, '\n');
    var re = /Author: (.*)\nVideo URL: (\S+)\nTitle: (.*)\n[\s\S]*?Views: (\d+)\nLikes: (\d+)\nComments: (\d+)\nPublished: ([\dT:\-Z]+)/g;
    var out = [], m;
    while ((m = re.exec(s))) {
      var id = ytId(m[2]);
      if (!id) continue;
      out.push({
        id: id, url: 'https://www.youtube.com/watch?v=' + id,
        title: decodeEntities(m[3].trim()), channel: decodeEntities(m[1].trim()),
        views: +m[4], likes: +m[5], comments: +m[6], published: m[7].slice(0, 10)
      });
    }
    return out;
  }
  function docText(d) {
    if (!d) return '';
    if (typeof d === 'string') return d;
    if (typeof d.page_content === 'string') return d.page_content;
    if (d.kwargs && typeof d.kwargs.page_content === 'string') return d.kwargs.page_content;
    return '';
  }
  function parseSSE(raw) {
    var ev = { event: 'message', data: '' }, data = [];
    raw.split('\n').forEach(function (line) {
      if (!line || line.charAt(0) === ':') return;
      var i = line.indexOf(':');
      var field = i < 0 ? line : line.slice(0, i);
      var val = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
      if (field === 'event') ev.event = val;
      else if (field === 'data') data.push(val);
    });
    ev.data = data.join('\n');
    return ev;
  }

  function citedFor(run) {
    var text = finalText(run).toLowerCase(), hits = [];
    run.videos.forEach(function (v, vi) {
      var at = -1;
      [v.id, v.title && v.title.length >= 12 ? v.title : null].forEach(function (needle) {
        if (!needle) return;
        var p = text.indexOf(needle.toLowerCase());
        if (p >= 0 && (at < 0 || p < at)) at = p;
      });
      if (at >= 0) hits.push([at, vi]);
    });
    if (hits.length) {
      run.cited_mode = 'explicit';
      return hits.sort(function (a, b) { return a[0] - b[0]; }).map(function (x) { return x[1]; });
    }
    var grade = null, ids = [];
    for (var i = run.steps.length - 1; i >= 0 && !grade; i--) if (run.steps[i].type === 'grade') grade = run.steps[i];
    if (grade && grade.results) {
      grade.results.forEach(function (r) {
        if (r.keep) (r.videos || []).forEach(function (vi) { if (ids.indexOf(vi) < 0) ids.push(vi); });
      });
    }
    run.cited_mode = 'context';
    return ids.slice(0, 5);
  }

  async function askLive(question) {
    var token = ++S.token;
    var run = prepare({ id: 'live', live: true, scene: 'live', question: question, steps: [], videos: [], cited: [] });
    S.run = run; S.k = 0; S.running = -1; S.cardSig = ''; S.animatedGen = -1; S.playing = true;
    S.liveStart = Date.now();
    markChips(); renderQuestion(); renderFoot(); clearTrail(); updateButtons();
    clearInterval(S.liveTimer);
    S.liveTimer = setInterval(function () { if (token === S.token) renderMeta(); }, 250);

    var mark = Date.now(), passages = [], seen = {};
    function cur() { return S.running >= 0 ? run.steps[S.running].type : null; }
    function start(type) {
      run.steps.push({ type: type });
      prepare(run);
      S.running = run.steps.length - 1;
      appendRow(S.running, 'run', true);
      renderCard(); renderMeta();
    }
    // timed=false when a step's own duration can't be told apart from its neighbours'
    function finish(fields, timed) {
      var i = S.running, now = Date.now();
      Object.assign(run.steps[i], fields);
      if (timed !== false) run.steps[i].ms = now - mark;
      mark = now;
      prepare(run);
      S.k = i + 1; S.running = -1;
      replaceRow(i); renderCard(); renderMeta();
    }
    function addVideos(texts) {
      texts.forEach(function (txt) {
        parseVideos(txt).forEach(function (v) {
          if (seen[v.id] === undefined) { seen[v.id] = run.videos.length; run.videos.push(v); }
        });
      });
    }
    function refs(txt) {
      var ids = [], re = /watch\?v=([\w-]{11})/g, m;
      while ((m = re.exec(txt))) {
        var vi = seen[m[1]];
        if (vi !== undefined && ids.indexOf(vi) < 0) ids.push(vi);
      }
      return ids;
    }
    function lastInput() {
      for (var i = run.steps.length - 1; i >= 0; i--) if (run.steps[i].type === 'rewrite' && run.steps[i].to) return run.steps[i].to;
      return question;
    }
    function onChunk(chunk) {
      var node = Object.keys(chunk || {})[0];
      var val = (chunk && chunk[node]) || {};
      if (node === 'retrieve') {
        passages = (val.documents || []).map(docText);
        addVideos(passages);
        if (cur() !== 'retrieve_live') start('retrieve_live');
        finish({ count: passages.length });
        start('grade');
      } else if (node === 'grade_documents') {
        var kept = (val.documents || []).map(docText);
        var results = passages.map(function (p) { return { keep: kept.indexOf(p) >= 0, videos: refs(p) }; });
        if (cur() !== 'grade') start('grade');
        finish({ results: results });
        start(kept.length ? 'generate' : 'rewrite');
      } else if (node === 'generate') {
        if (cur() === 'grounded') {
          finish({ pass: false }, false);
          start('generate');
          finish({ text: String(val.generation || '') }, false);
        } else {
          if (cur() !== 'generate') start('generate');
          finish({ text: String(val.generation || '') });
        }
        start('grounded');
      } else if (node === 'transform_query') {
        var from = lastInput();
        if (cur() === 'grounded') {
          finish({ pass: true }, false);
          start('useful'); finish({ pass: false }, false);
          start('rewrite'); finish({ from: from, to: String(val.input || '') }, false);
        } else {
          if (cur() !== 'rewrite') start('rewrite');
          finish({ from: from, to: String(val.input || '') });
        }
        start('retrieve_live');
      }
    }

    try {
      start('retrieve_live');
      var res = await fetch(LIVE + '/youtube_agent_chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ input: { input: question }, config: {}, kwargs: {} })
      });
      if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
      var reader = res.body.getReader(), dec = new TextDecoder(), buf = '';
      for (;;) {
        var r = await reader.read();
        if (token !== S.token) { try { reader.cancel(); } catch (e) { /* already closed */ } return; }
        if (r.done) break;
        buf += dec.decode(r.value, { stream: true });
        var tail = '';
        if (buf.slice(-1) === '\r') { tail = '\r'; buf = buf.slice(0, -1); }
        buf = buf.replace(/\r\n?/g, '\n');
        var cut;
        while ((cut = buf.indexOf('\n\n')) >= 0) {
          var ev = parseSSE(buf.slice(0, cut));
          buf = buf.slice(cut + 2);
          if (ev.event === 'error') throw new Error(ev.data || 'stream error');
          if (ev.event === 'data' && ev.data) onChunk(JSON.parse(ev.data));
        }
        buf += tail;
      }
      if (token !== S.token) return;
      if (cur() === 'grounded') {
        finish({ pass: true }, false);
        start('useful'); finish({ pass: true }, false);
      }
      if (S.running >= 0) { run.steps.splice(S.running, 1); S.running = -1; prepare(run); }
      run.total_ms = Date.now() - S.liveStart;
      run.cited = citedFor(run);
      prepare(run);
    } catch (err) {
      if (token !== S.token) return;
      if (S.running >= 0) { run.steps.splice(S.running, 1); S.running = -1; prepare(run); }
      run._error = t('c.liveError');
    }
    clearInterval(S.liveTimer);
    if (token !== S.token) return;
    S.playing = false;
    S.k = run.steps.length;
    S.animatedGen = -1;
    rebuildTrail(); renderCard(true); renderMeta(); updateButtons();
  }

  /* ---------- how it works ---------- */

  function openHow(section) {
    var d = els.how;
    if (typeof d.showModal === 'function') { if (!d.open) d.showModal(); }
    else d.setAttribute('open', '');
    var scroller = d.querySelector('.how-in');
    var target = section ? d.querySelector('[data-lang-block="' + S.lang + '"] [data-sec="' + section + '"]') : null;
    scroller.scrollTop = target ? Math.max(0, target.offsetTop - 20) : 0;
  }
  function closeHow() {
    var d = els.how;
    if (typeof d.close === 'function') d.close(); else d.removeAttribute('open');
  }

  /* ---------- start ---------- */

  function bind() {
    each('[data-lang]', function (b) {
      b.addEventListener('click', function () { setLang(b.getAttribute('data-lang')); });
    });
    els.chips.addEventListener('click', function (e) {
      var c = e.target.closest('.chip');
      if (c) selectRun(c.getAttribute('data-id'), true, true);
    });
    els.replay.addEventListener('click', function () {
      if (!S.run) return;
      if (S.playing) skip(); else play(S.run, false);
    });
    els.toggle.addEventListener('click', function () {
      els.panel.classList.toggle('collapsed');
      updateButtons();
    });
    $('#howBtn').addEventListener('click', function () { openHow(); });
    els.foot.addEventListener('click', function (e) { if (e.target.closest('[data-open]')) openHow('about'); });
    els.how.addEventListener('click', function (e) {
      if (e.target === els.how || e.target.closest('[data-close]')) closeHow();
    });
    els.form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!LIVE) return;
      var q = els.input.value.trim();
      if (!q || (S.playing && S.run && S.run.live)) return;
      els.input.value = '';
      askLive(q);
    });
    els.card.addEventListener('mouseover', function (e) { onCite(e, true); });
    els.card.addEventListener('mouseout', function (e) { onCite(e, false); });
    els.card.addEventListener('focusin', function (e) { onCite(e, true); });
    els.card.addEventListener('focusout', function (e) { onCite(e, false); });
    els.card.addEventListener('click', function (e) {
      var c = e.target.closest('.cite');
      if (!c) return;
      e.preventDefault();
      var row = els.card.querySelector('.src[data-n="' + c.getAttribute('data-n') + '"]');
      if (!row) return;
      row.scrollIntoView({ block: 'nearest', behavior: motion.matches ? 'auto' : 'smooth' });
      row.classList.add('hl');
      setTimeout(function () { row.classList.remove('hl'); }, 1200);
    });
    els.trail.addEventListener('mouseover', function (e) { onSquare(e, true); });
    els.trail.addEventListener('mouseout', function (e) { onSquare(e, false); });
    els.trail.addEventListener('focusin', function (e) { onSquare(e, true); });
    els.trail.addEventListener('focusout', function (e) { onSquare(e, false); });
    els.trail.addEventListener('click', function (e) { onSquare(e, true); }); // touch screens: tap a square
  }

  function init() {
    els.card = $('#card'); els.trail = $('#trail'); els.meta = $('#meta'); els.prog = $('#prog');
    els.chips = $('#chips'); els.question = $('#question'); els.qZh = $('#qZh'); els.qMeta = $('#qMeta');
    els.foot = $('#foot'); els.replay = $('#replayBtn'); els.toggle = $('#panelToggle'); els.panel = $('#panel');
    els.how = $('#how'); els.form = $('#askForm'); els.input = $('#askInput'); els.send = $('#sendBtn');

    if (narrow.matches) els.panel.classList.add('collapsed');
    applyStatic();
    bind();
    if (LIVE) { els.input.disabled = false; els.send.disabled = false; }
    renderCard(true); renderMeta(); renderFoot(); updateButtons();

    getJSON('data/runs/index.json').then(function (idx) {
      S.index = (idx && idx.runs) || [];
      renderChips();
      if (LIVE && !params.get('run')) return null; // live mode starts with an empty question box
      return selectRun(params.get('run') || (S.index[0] && S.index[0].id), true, false);
    }).catch(function () { showError(t('c.loadError')); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
