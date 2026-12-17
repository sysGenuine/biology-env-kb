/* Search page controller — classic script, no modules, no fetch, no innerHTML with query/content. */
(function () {
  'use strict';

  var KBSearch = window.KBSearch;
  var payload = window.__BIO_KB_SEARCH__;
  var searchForm = document.getElementById('search-form');
  var input = document.getElementById('search-q');
  var chapterSelect = document.getElementById('search-chapter');
  var typeSelect = document.getElementById('search-type');
  var resultsEl = document.getElementById('search-results');
  var statusEl = document.getElementById('search-status');
  var bannerEl = document.getElementById('search-banner');
  var errorEl = document.getElementById('search-error');
  var emptyEl = document.getElementById('search-empty');
  var noresultEl = document.getElementById('search-noresult');
  var noresultText = document.getElementById('search-noresult-text');
  var noresultSuggestions = document.getElementById('search-noresult-suggestions');
  var moreBtn = document.getElementById('search-more');
  var moreNote = document.getElementById('search-more-note');

  var TYPE_LABELS = { concept: '概念', mechanism: '机制', model: '模型', method: '方法', comparison: '辨析', application: '应用', extension: '拓展', overview: '章概览' };
  var PARTIAL_TEXT = '未找到完全匹配，以下为部分相关。';

  var state = { q: '', chapter: '', type: '', showAll: false };
  var index = null;
  var initialized = false;
  var composing = false;
  var debounceTimer = null;

  function trimQ(v) { return String(v === null || v === undefined ? '' : v).trim(); }
  function hasOption(select, value) {
    if (!select || !value) return false;
    for (var i = 0; i < select.options.length; i++) if (select.options[i].value === value) return true;
    return false;
  }
  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function allQInputs() { return Array.prototype.slice.call(document.querySelectorAll('input[name="q"]')); }
  function syncInputs() {
    allQInputs().forEach(function (el) { if (el !== document.activeElement || el === input) el.value = state.q; });
    if (input && input.value !== state.q) input.value = state.q;
    if (chapterSelect) chapterSelect.value = state.chapter;
    if (typeSelect) typeSelect.value = state.type;
  }
  function setStatus(text) { if (statusEl) statusEl.textContent = text || ''; }
  function showOnly(which) {
    if (emptyEl) emptyEl.hidden = which !== 'empty';
    if (noresultEl) noresultEl.hidden = which !== 'noresult';
    if (errorEl) errorEl.hidden = which !== 'error';
    if (resultsEl && which !== 'results') resultsEl.replaceChildren();
    if (moreBtn) moreBtn.hidden = true;
    if (moreNote) moreNote.hidden = true;
    if (bannerEl) bannerEl.hidden = true;
  }

  function buildQueryString() {
    var p = new URLSearchParams();
    var q = trimQ(state.q);
    if (q) p.set('q', q);
    if (state.chapter) p.set('chapter', state.chapter);
    if (state.type) p.set('type', state.type);
    return p.toString();
  }
  function buildRelativeUrl() {
    var qs = buildQueryString();
    return 'search.html' + (qs ? '?' + qs : '');
  }
  function canUseHistory() {
    return window.location.protocol === 'http:' || window.location.protocol === 'https:';
  }
  function syncUrl() {
    if (!canUseHistory()) return false;
    try { window.history.replaceState(null, '', buildRelativeUrl()); return true; }
    catch (err) { return false; }
  }

  function readUrl() {
    var params;
    try { params = new URLSearchParams(window.location.search); }
    catch (err) { params = null; }
    if (!params) return;
    var q = trimQ(params.get('q') || '');
    var ch = params.get('chapter') || '';
    var ty = params.get('type') || '';
    state.q = q;
    state.chapter = hasOption(chapterSelect, ch) ? ch : '';
    state.type = hasOption(typeSelect, ty) ? ty : '';
  }

  function appendHighlighted(container, snippet) {
    container.replaceChildren();
    if (snippet.prefix) container.appendChild(document.createTextNode(snippet.prefix));
    var text = snippet.text || '';
    var ranges = snippet.ranges || [];
    var pos = 0;
    for (var i = 0; i < ranges.length; i++) {
      var a = Math.max(pos, ranges[i][0]);
      var b = Math.min(text.length, ranges[i][1]);
      if (b <= a) continue;
      if (a > pos) container.appendChild(document.createTextNode(text.slice(pos, a)));
      var mark = document.createElement('mark');
      mark.textContent = text.slice(a, b);
      container.appendChild(mark);
      pos = b;
    }
    if (pos < text.length) container.appendChild(document.createTextNode(text.slice(pos)));
    if (snippet.suffix) container.appendChild(document.createTextNode(snippet.suffix));
  }

  function renderSuggestionButtons(container, suggestions) {
    if (!container) return;
    container.replaceChildren();
    var list = (suggestions || []).slice(0, 6);
    list.forEach(function (t) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip search-suggestion';
      b.setAttribute('data-query', t);
      b.textContent = t;
      container.appendChild(b);
    });
  }

  function renderResults(res, analysis, q) {
    showOnly('results');
    resultsEl.hidden = false;
    if (bannerEl) {
      if (res.partial) {
        bannerEl.textContent = PARTIAL_TEXT;
        bannerEl.hidden = false;
      } else bannerEl.hidden = true;
    }
    var shown = res.results.length;
    if (res.partial) setStatus(res.total + ' 条部分相关结果' + (shown < res.total ? '，显示前 ' + shown + ' 条' : ''));
    else setStatus('找到 ' + res.total + ' 条结果' + (shown < res.total ? '，显示前 ' + shown + ' 条' : ''));

    var frag = document.createDocumentFragment();
    res.results.forEach(function (doc) {
      var li = make('li', 'result' + (doc.type === 'overview' ? ' result--overview' : ''));
      var head = make('div', 'result-head');
      head.appendChild(make('span', 'badge badge--type type-' + String(doc.type || '').replace(/[^a-z]/g, ''), TYPE_LABELS[doc.type] || doc.type || ''));
      head.appendChild(make('span', 'result-kind', doc.type === 'overview' ? 'CHAPTER NOTE' : 'KNOWLEDGE CARD'));
      li.appendChild(head);

      var title = make('h3', 'result-title');
      var link = make('a', null, doc.title);
      link.setAttribute('href', doc.href);
      title.appendChild(link);
      li.appendChild(title);

      var meta = make('p', 'result-meta');
      meta.appendChild(make('span', 'result-chapter', doc.chapterTitle || ''));
      meta.appendChild(make('span', 'meta-sep', '›'));
      meta.appendChild(make('span', 'result-section', doc.sectionTitle || ''));
      if (doc.pageLabel) {
        meta.appendChild(make('span', 'meta-dot', '·'));
        meta.appendChild(make('span', 'result-page', doc.pageLabel));
      }
      if (doc.column) {
        meta.appendChild(make('span', 'result-column', doc.column));
      }
      li.appendChild(meta);

      var snippetEl = make('p', 'result-snippet');
      var source = doc.bodyText || doc.oneLiner || '';
      var snip = KBSearch.makeSnippet(source, analysis, { maxLength: 108 });
      appendHighlighted(snippetEl, snip);
      li.appendChild(snippetEl);
      frag.appendChild(li);
    });
    resultsEl.replaceChildren(frag);
    var truncated = shown < res.total;
    if (moreBtn) {
      moreBtn.hidden = !truncated;
      if (truncated) moreBtn.textContent = '显示全部 ' + res.total + ' 条结果';
    }
    if (moreNote) {
      moreNote.hidden = !truncated;
      if (truncated) moreNote.textContent = '先显示最相关的 ' + shown + ' 条；点击按钮展开全部结果。';
    }
  }

  function renderNoResult(q, res) {
    showOnly('noresult');
    resultsEl.hidden = true;
    var filterBits = [];
    if (state.chapter && chapterSelect) filterBits.push(chapterSelect.options[chapterSelect.selectedIndex] ? chapterSelect.options[chapterSelect.selectedIndex].text : state.chapter);
    if (state.type && typeSelect) filterBits.push(typeSelect.options[typeSelect.selectedIndex] ? typeSelect.options[typeSelect.selectedIndex].text : state.type);
    var text = '没有找到与“' + q + '”完全匹配或足够相关的内容';
    if (filterBits.length) text += '（当前筛选：' + filterBits.join(' / ') + '）';
    text += '。';
    if (noresultText) noresultText.textContent = text;
    renderSuggestionButtons(noresultSuggestions, payload.suggestions || []);
    setStatus('没有找到匹配结果');
    if (bannerEl) bannerEl.hidden = true;
  }

  function clearNoResult() {
    if (noresultEl) noresultEl.hidden = true;
  }

  function executeSearch() {
    if (!initialized) return;
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    var q = trimQ(state.q);
    if (!q) {
      showOnly('empty');
      if (resultsEl) resultsEl.hidden = true;
      setStatus('');
      syncUrl();
      return;
    }
    var res = index.search(q, { chapter: state.chapter, type: state.type, limit: state.showAll ? Infinity : 30 });
    var analysis = KBSearch.analyzeQuery(q);
    if (!res.total) {
      renderNoResult(q, res);
      syncUrl();
      return;
    }
    renderResults(res, analysis, q);
    syncUrl();
  }

  function scheduleSearch() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () { debounceTimer = null; executeSearch(); }, 150);
  }

  function readStateFromForm() {
    state.q = input ? input.value : '';
    state.chapter = chapterSelect ? chapterSelect.value : '';
    state.type = typeSelect ? typeSelect.value : '';
    state.showAll = false;
  }

  function submitFrom(form) {
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    var qInput = form.querySelector('input[name="q"]');
    if (qInput && qInput !== input) {
      state.q = qInput.value;
      if (input) input.value = state.q;
    } else {
      state.q = input ? input.value : state.q;
    }
    if (form === searchForm) {
      state.chapter = chapterSelect ? chapterSelect.value : '';
      state.type = typeSelect ? typeSelect.value : '';
    }
    state.showAll = false;
    syncHeaderInputs();
    if (canUseHistory()) {
      executeSearch();
    } else {
      var target = buildRelativeUrl();
      window.location.href = target;
    }
  }
  function syncHeaderInputs() {
    allQInputs().forEach(function (el) { if (el !== input) el.value = state.q; });
  }

  function showUnavailable() {
    if (emptyEl) emptyEl.hidden = true;
    if (noresultEl) noresultEl.hidden = true;
    if (resultsEl) resultsEl.replaceChildren();
    if (moreBtn) moreBtn.hidden = true;
    if (moreNote) moreNote.hidden = true;
    if (bannerEl) bannerEl.hidden = true;
    if (errorEl) errorEl.hidden = false;
    setStatus('检索暂不可用');
  }

  function init() {
    if (!input || !resultsEl || !searchForm) return;
    if (!KBSearch || typeof KBSearch.createSearchIndex !== 'function' || !payload || !Array.isArray(payload.docs)) {
      showUnavailable();
      return;
    }
    try {
      index = KBSearch.createSearchIndex(payload);
    } catch (err) {
      showUnavailable();
      return;
    }
    initialized = true;
    readUrl();
    if (input) input.maxLength = 80;
    syncInputs();

    input.addEventListener('compositionstart', function () { composing = true; if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; } });
    input.addEventListener('compositionend', function () { composing = false; state.q = input.value; state.showAll = false; scheduleSearch(); });
    input.addEventListener('input', function () {
      if (composing) return;
      state.q = input.value;
      state.showAll = false;
      if (debounceTimer) clearTimeout(debounceTimer);
      scheduleSearch();
    });
    input.addEventListener('search', function () {
      if (composing) return;
      state.q = input.value;
      state.showAll = false;
      scheduleSearch();
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && input.value) {
        input.value = '';
        state.q = '';
        state.showAll = false;
        if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
        executeSearch();
      }
    });
    if (chapterSelect) chapterSelect.addEventListener('change', function () {
      state.chapter = chapterSelect.value; state.showAll = false; executeSearch();
    });
    if (typeSelect) typeSelect.addEventListener('change', function () {
      state.type = typeSelect.value; state.showAll = false; executeSearch();
    });
    if (moreBtn) moreBtn.addEventListener('click', function () {
      state.showAll = true;
      executeSearch();
    });
    var forms = Array.prototype.slice.call(document.querySelectorAll('form[role="search"]'));
    forms.forEach(function (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        submitFrom(form);
      });
    });
    document.addEventListener('click', function (e) {
      var target = e.target;
      var btn = target && target.closest ? target.closest('[data-query]') : null;
      if (!btn) return;
      var q = btn.getAttribute('data-query') || '';
      state.q = q; state.showAll = false;
      if (input) input.value = q;
      syncHeaderInputs();
      executeSearch();
      if (input) input.focus();
    });
    window.addEventListener('popstate', function () {
      readUrl();
      syncInputs();
      state.showAll = false;
      executeSearch();
    });

    if (trimQ(state.q)) executeSearch();
    else {
      showOnly('empty');
      if (resultsEl) resultsEl.hidden = true;
      setStatus('');
      syncUrl();
    }
    document.documentElement.classList.add('search-ready');
  }

  init();
})();
