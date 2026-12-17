/* KBSearch — offline Chinese search core shared by browser (window.KBSearch) and Node (module.exports). */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.KBSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  var VERSION = 1;
  var PARTIAL_THRESHOLD = 0.6;
  var DEFAULT_LIMIT = 30;
  var HAN_RE = /\p{Script=Han}/u;
  var WORD_RE = /[\p{L}\p{N}]/u;
  var PUNCT_RE = /[\s\p{P}\p{S}]+/gu;

  var TYPE_LABELS = {
    concept: '概念',
    mechanism: '机制',
    model: '模型',
    method: '方法',
    comparison: '辨析',
    application: '应用',
    extension: '拓展',
    overview: '章概览'
  };

  var FIELD_ORDER = ['title', 'term', 'aliases', 'chapterTitle', 'sectionTitle', 'oneLiner', 'column', 'bodyText'];
  var FIELD_WEIGHTS = {
    title: 8,
    term: 9,
    aliases: 6,
    chapterTitle: 3,
    sectionTitle: 4,
    oneLiner: 3,
    column: 1.5,
    bodyText: 1
  };

  /* Only single-character function words and a few question words are dropped.
     Content characters such as 不/无/有 are kept. */
  var FILLER_WORDS = new Set([
    '的', '地', '得', '了', '和', '与', '及', '或', '在', '是', '中', '对', '为', '等', '之', '其',
    '并', '而', '也', '都', '就', '把', '被', '让', '从', '到', '可', '以', '有', '这', '那', '里',
    '上', '下', '时', '会', '能', '要', '请', '将', '使', '于', '由', '向', '跟', '同', '则', '即',
    '什么', '怎么', '如何', '为什么', '哪些', '哪个', '是否', '可以', '以及', '或者', '因为', '所以',
    '但是', '如果', '那么', '通过', '关于', '对于', '进行', '我们', '你们', '它们', '一个', '一种', '这个', '那个'
  ]);

  function normalize(input) {
    if (input === null || input === undefined) return '';
    return String(input).normalize('NFKC').toLowerCase();
  }

  function charKind(ch) {
    if (HAN_RE.test(ch)) return 'han';
    if (WORD_RE.test(ch)) return 'alnum';
    return 'other';
  }

  function toCodePoints(str) {
    return Array.from(String(str));
  }

  /* Index tokens: Han adjacent bigrams (b:) and contiguous letter/number words (w:). */
  function tokenize(text) {
    var s = normalize(text);
    var out = [];
    var mode = '';
    var buf = '';
    function flush() {
      if (!buf) return;
      if (mode === 'han') {
        var cps = toCodePoints(buf);
        for (var i = 0; i < cps.length - 1; i++) out.push('b:' + cps[i] + cps[i + 1]);
      } else if (mode === 'alnum') {
        out.push('w:' + buf);
      }
      buf = '';
    }
    for (var i = 0; i < s.length;) {
      var cp = s.codePointAt(i);
      var ch = String.fromCodePoint(cp);
      var kind = charKind(ch);
      if (kind === 'han' || kind === 'alnum') {
        if (kind !== mode) { flush(); mode = kind; }
        buf += ch;
      } else {
        flush(); mode = '';
      }
      i += ch.length;
    }
    flush();
    return out;
  }

  function splitRuns(normalized) {
    var runs = [];
    var mode = '';
    var buf = '';
    function flush() {
      if (buf) runs.push({ kind: mode, text: buf });
      buf = '';
      mode = '';
    }
    for (var i = 0; i < normalized.length;) {
      var cp = normalized.codePointAt(i);
      var ch = String.fromCodePoint(cp);
      var kind = charKind(ch);
      if (kind === 'han' || kind === 'alnum') {
        if (kind !== mode) flush();
        mode = kind; buf += ch;
      } else {
        flush();
      }
      i += ch.length;
    }
    flush();
    return runs;
  }

  function segmentHan(text) {
    if (typeof Intl !== 'undefined' && Intl && typeof Intl.Segmenter === 'function') {
      try {
        var seg = new Intl.Segmenter('zh-CN', { granularity: 'word' });
        var parts = [];
        var iter = seg.segment(text);
        for (var item of iter) {
          if (item && item.segment) parts.push(item.segment);
        }
        if (parts.length) return parts;
      } catch (err) { /* fall through */ }
    }
    return [text];
  }

  /* Query analysis: NFKC/lowercase -> runs -> Intl.Segmenter words -> bigram units.
     Single Han characters become char units checked by scanning field text. */
  function analyzeQuery(query) {
    var raw = query === null || query === undefined ? '' : String(query);
    var normalized = normalize(raw).trim();
    if (!normalized) {
      return { raw: raw, normalized: '', phrase: '', units: [], pieces: [], terms: [], chars: [], empty: true, stopwordFallback: false };
    }
    var runs = splitRuns(normalized);
    var allPieces = [];
    runs.forEach(function (run) {
      if (run.kind === 'alnum') {
        allPieces.push({ kind: 'alnum', text: run.text });
      } else {
        segmentHan(run.text).forEach(function (w) {
          if (w) allPieces.push({ kind: 'han', text: w });
        });
      }
    });
    var filtered = allPieces.filter(function (p) { return !(p.kind === 'han' && FILLER_WORDS.has(p.text)); });
    var stopwordFallback = false;
    if (!filtered.length) { filtered = allPieces; stopwordFallback = true; }

    var pieces = [];
    var units = [];
    var seen = Object.create(null);
    function addUnit(unit) {
      if (seen[unit.key]) return;
      seen[unit.key] = true;
      units.push(unit);
    }
    filtered.forEach(function (p) {
      pieces.push({ kind: p.kind, text: p.text });
      if (p.kind === 'alnum') {
        addUnit({ kind: 'word', key: 'w:' + p.text, text: p.text });
      } else {
        var cps = toCodePoints(p.text);
        if (cps.length === 1) {
          addUnit({ kind: 'char', key: 'c:' + cps[0], text: cps[0] });
        } else {
          for (var i = 0; i < cps.length - 1; i++) {
            var pair = cps[i] + cps[i + 1];
            addUnit({ kind: 'bigram', key: 'b:' + pair, text: pair });
          }
        }
      }
    });
    var phrase = normalized.replace(PUNCT_RE, '');
    return {
      raw: raw,
      normalized: normalized,
      phrase: phrase,
      units: units,
      pieces: pieces,
      terms: units.filter(function (u) { return u.kind !== 'char'; }),
      chars: units.filter(function (u) { return u.kind === 'char'; }),
      empty: units.length === 0,
      stopwordFallback: stopwordFallback
    };
  }

  function fieldValue(doc, field) {
    var v = doc ? doc[field] : '';
    if (field === 'aliases') return Array.isArray(v) ? v.map(function (x) { return String(x); }).join(' ') : (v || '');
    return v === null || v === undefined ? '' : String(v);
  }

  function prepareFields(doc) {
    var norm = {};
    var tokens = {};
    var compact = {};
    FIELD_ORDER.forEach(function (field) {
      var n = normalize(fieldValue(doc, field));
      norm[field] = n;
      tokens[field] = new Set(tokenize(n));
      compact[field] = n.replace(PUNCT_RE, '');
    });
    return { norm: norm, tokens: tokens, compact: compact };
  }

  function buildPostings(docs) {
    var postings = Object.create(null);
    docs.forEach(function (doc, idx) {
      var fields = prepareFields(doc);
      FIELD_ORDER.forEach(function (field) {
        fields.tokens[field].forEach(function (key) {
          var arr = postings[key];
          if (!arr) { arr = []; postings[key] = arr; }
          if (arr[arr.length - 1] !== idx) arr.push(idx);
        });
      });
    });
    return postings;
  }

  function bestWeightForUnit(info, unit) {
    var best = 0;
    for (var i = 0; i < FIELD_ORDER.length; i++) {
      var field = FIELD_ORDER[i];
      var w = FIELD_WEIGHTS[field];
      if (!w || w <= best) continue;
      var hit;
      if (unit.kind === 'char') hit = info.norm[field].indexOf(unit.text) !== -1;
      else hit = info.tokens[field].has(unit.key);
      if (hit) best = w;
    }
    return best;
  }

  function phraseHit(info, phrase) {
    if (!phrase || phrase.length < 2) return false;
    for (var i = 0; i < FIELD_ORDER.length; i++) {
      var field = FIELD_ORDER[i];
      if (FIELD_WEIGHTS[field] && info.compact[field].indexOf(phrase) !== -1) return true;
    }
    return false;
  }

  function createSearchIndex(input, options) {
    var snapshot = null;
    var docs;
    var postings;
    if (Array.isArray(input)) {
      docs = input.map(function (d) { return Object.assign({}, d); });
      postings = buildPostings(docs);
    } else if (input && Array.isArray(input.docs) && input.postings && typeof input.postings === 'object') {
      snapshot = input;
      docs = input.docs;
      postings = input.postings;
    } else {
      throw new TypeError('createSearchIndex expects a docs array or a serialized index');
    }
    var infos = docs.map(prepareFields);
    var N = docs.length;
    var charDfCache = Object.create(null);
    var tokenDfCache = Object.create(null);

    function tokenDf(key) {
      if (tokenDfCache[key] === undefined) tokenDfCache[key] = Object.prototype.hasOwnProperty.call(postings, key) && Array.isArray(postings[key]) ? postings[key].length : 0;
      return tokenDfCache[key];
    }
    function charDf(ch) {
      if (charDfCache[ch] === undefined) {
        var n = 0;
        for (var i = 0; i < N; i++) {
          var info = infos[i];
          for (var f = 0; f < FIELD_ORDER.length; f++) {
            var field = FIELD_ORDER[f];
            if (FIELD_WEIGHTS[field] && info.norm[field].indexOf(ch) !== -1) { n++; break; }
          }
        }
        charDfCache[ch] = n;
      }
      return charDfCache[ch];
    }
    function idfOf(unit) {
      var df = unit.kind === 'char' ? charDf(unit.text) : tokenDf(unit.key);
      return Math.log(1 + N / Math.max(1, df));
    }

    function evaluate(docIdx, analysis, unitIdfs) {
      var info = infos[docIdx];
      var matchedWeight = 0;
      var totalWeight = 0;
      var matched = 0;
      var score = 0;
      for (var i = 0; i < analysis.units.length; i++) {
        var unit = analysis.units[i];
        var w = bestWeightForUnit(info, unit);
        totalWeight += unitIdfs[i];
        if (w > 0) {
          matched++;
          matchedWeight += unitIdfs[i];
          score += unitIdfs[i] * w;
        }
      }
      if (matched && phraseHit(info, analysis.phrase)) score += totalWeight * 1.6;
      return {
        matched: matched,
        full: matched === analysis.units.length,
        matchedWeight: matchedWeight,
        totalWeight: totalWeight,
        coverage: totalWeight > 0 ? matchedWeight / totalWeight : 0,
        score: score
      };
    }

    function runSearch(query, opts) {
      opts = opts || {};
      var analysis = analyzeQuery(query);
      var rawLimit = opts.limit === undefined || opts.limit === null ? DEFAULT_LIMIT : opts.limit;
      var chapter = opts.chapter === undefined || opts.chapter === null || opts.chapter === 'all' ? '' : String(opts.chapter);
      var type = opts.type === undefined || opts.type === null || opts.type === 'all' ? '' : String(opts.type);
      var base = {
        query: analysis.raw,
        normalized: analysis.normalized,
        terms: analysis.units.map(function (u) { return u.key; }),
        partial: false,
        total: 0,
        shown: 0,
        limit: rawLimit === Infinity ? Infinity : Math.max(0, Math.floor(Number(rawLimit) || 0)),
        results: [],
        emptyQuery: analysis.empty,
        stopwordFallback: analysis.stopwordFallback
      };
      if (analysis.empty) return base;

      var allowed = [];
      for (var i = 0; i < N; i++) {
        var doc = docs[i];
        if (chapter && doc.chapterId !== chapter) continue;
        if (type && doc.type !== type) continue;
        allowed.push(i);
      }
      var unitIdfs = analysis.units.map(idfOf);
      var matchedAll = [];
      var partial = false;

      if (allowed.length) {
        var terms = analysis.terms;
        var strictCandidates;
        if (terms.length) {
          var lists = [];
          var missing = false;
          for (var t = 0; t < terms.length; t++) {
            var list = postings[terms[t].key];
            if (!list || !list.length) { missing = true; break; }
            lists.push(list);
          }
          strictCandidates = [];
          if (!missing) {
            var allowedSet = new Set(allowed);
            var order = lists.map(function (l, idx) { return idx; }).sort(function (a, b) { return lists[a].length - lists[b].length; });
            var smallest = lists[order[0]];
            var otherSets = [];
            for (var oi = 1; oi < order.length; oi++) otherSets.push(new Set(lists[order[oi]]));
            for (var si = 0; si < smallest.length; si++) {
              var d = smallest[si];
              if (!allowedSet.has(d)) continue;
              var ok = true;
              for (var os = 0; os < otherSets.length; os++) if (!otherSets[os].has(d)) { ok = false; break; }
              if (ok) strictCandidates.push(d);
            }
          }
        } else {
          strictCandidates = allowed.slice();
        }
        strictCandidates.sort(function (a, b) { return a - b; });
        for (var ci = 0; ci < strictCandidates.length; ci++) {
          var di = strictCandidates[ci];
          var ev = evaluate(di, analysis, unitIdfs);
          if (!ev.full) continue;
          matchedAll.push({ docIndex: di, score: ev.score, coverage: 1 });
        }
        if (!matchedAll.length) {
          partial = true;
          for (var ai = 0; ai < allowed.length; ai++) {
            var d2 = allowed[ai];
            var ev2 = evaluate(d2, analysis, unitIdfs);
            if (ev2.matched > 0 && ev2.coverage + 1e-9 >= PARTIAL_THRESHOLD) {
              matchedAll.push({ docIndex: d2, score: ev2.score, coverage: ev2.coverage });
            }
          }
          if (!matchedAll.length) partial = false;
        }
      }

      matchedAll.sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score;
        return a.docIndex - b.docIndex;
      });
      var total = matchedAll.length;
      var lim = rawLimit === Infinity ? total : Math.max(0, Math.floor(Number(rawLimit) || 0));
      if (lim > total) lim = total;
      var shown = matchedAll.slice(0, lim).map(function (m) {
        var out = Object.assign({}, docs[m.docIndex]);
        out.score = Math.round(m.score * 1000) / 1000;
        out.coverage = Math.round(m.coverage * 1000) / 1000;
        out.partial = partial;
        return out;
      });
      return Object.assign(base, { partial: partial, total: total, shown: shown.length, limit: rawLimit === Infinity ? Infinity : lim, results: shown });
    }

    return {
      version: VERSION,
      docs: docs,
      postings: postings,
      size: N,
      search: runSearch
    };
  }

  function toSnapshot(index) {
    return { version: VERSION, docs: index.docs, postings: index.postings };
  }

  /* ---------- snippet + highlight helpers (all operate on plain text) ---------- */

  function foldWithMap(text) {
    var s = String(text === null || text === undefined ? '' : text);
    var folded = '';
    var starts = [];
    var ends = [];
    for (var i = 0; i < s.length;) {
      var cp = s.codePointAt(i);
      var ch = String.fromCodePoint(cp);
      var len = ch.length;
      var f = ch.normalize('NFKC').toLowerCase();
      for (var k = 0; k < f.length; k++) { starts.push(i); ends.push(i + len); }
      folded += f;
      i += len;
    }
    return { folded: folded, starts: starts, ends: ends };
  }

  function uniqueStrings(arr) {
    var seen = Object.create(null);
    var out = [];
    arr.forEach(function (s) { if (s && !seen[s]) { seen[s] = true; out.push(s); } });
    return out;
  }

  function isLowSurrogate(code) { return code >= 0xDC00 && code <= 0xDFFF; }

  function makeSnippet(text, queryOrAnalysis, options) {
    var src = String(text === null || text === undefined ? '' : text);
    var opts = options || {};
    var maxLength = Math.max(20, Math.floor(Number(opts.maxLength) || 96));
    if (!src) return { text: '', prefix: '', suffix: '', ranges: [] };
    var analysis = typeof queryOrAnalysis === 'string' ? analyzeQuery(queryOrAnalysis) : queryOrAnalysis;
    var units = analysis && Array.isArray(analysis.units) ? analysis.units : [];
    var primary = uniqueStrings(units.map(function (u) { return u.text; }));
    var pieces = analysis && Array.isArray(analysis.pieces) ? uniqueStrings(analysis.pieces.map(function (p) { return p.text; })) : [];
    var whole = foldWithMap(src);
    var needles = primary.filter(function (t) { return whole.folded.indexOf(t) !== -1; });
    if (!needles.length) needles = pieces.filter(function (t) { return whole.folded.indexOf(t) !== -1; });
    if (!needles.length) needles = primary;

    var matchPos = -1;
    var matchLen = 0;
    needles.forEach(function (t) {
      var p = whole.folded.indexOf(t);
      if (p === -1) return;
      if (matchPos === -1 || p < matchPos || (p === matchPos && t.length > matchLen)) {
        matchPos = p; matchLen = t.length;
      }
    });
    var start = 0;
    var end = Math.min(src.length, maxLength);
    if (matchPos !== -1) {
      var matchStart = whole.starts[matchPos];
      var matchEnd = whole.ends[matchPos + matchLen - 1];
      var lead = Math.floor(maxLength * 0.34);
      start = Math.max(0, matchStart - lead);
      end = Math.min(src.length, start + maxLength);
      if (end - start < maxLength) start = Math.max(0, end - maxLength);
      if (start > matchStart) start = matchStart;
      if (end < matchEnd) end = Math.min(src.length, matchEnd);
      if (end - start > maxLength) end = Math.min(src.length, start + maxLength);
    }
    if (start > 0 && isLowSurrogate(src.charCodeAt(start))) start--;
    if (end < src.length && isLowSurrogate(src.charCodeAt(end))) end++;
    if (end <= start) end = Math.min(src.length, start + maxLength);
    var snippet = src.slice(start, end);
    var prefix = start > 0 ? '…' : '';
    var suffix = end < src.length ? '…' : '';
    var local = foldWithMap(snippet);
    var rawRanges = [];
    needles.forEach(function (t) {
      if (!t) return;
      var from = 0;
      while (from <= local.folded.length - t.length) {
        var p = local.folded.indexOf(t, from);
        if (p === -1) break;
        var a = local.starts[p];
        var b = local.ends[p + t.length - 1];
        if (typeof a === 'number' && typeof b === 'number' && b > a) rawRanges.push([a, b]);
        from = p + Math.max(1, t.length);
      }
    });
    rawRanges.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
    var ranges = [];
    rawRanges.forEach(function (r) {
      var last = ranges[ranges.length - 1];
      if (last && r[0] <= last[1]) { if (r[1] > last[1]) last[1] = r[1]; }
      else ranges.push([r[0], r[1]]);
    });
    return { text: snippet, prefix: prefix, suffix: suffix, ranges: ranges };
  }

  return {
    version: VERSION,
    PARTIAL_THRESHOLD: PARTIAL_THRESHOLD,
    DEFAULT_LIMIT: DEFAULT_LIMIT,
    TYPE_LABELS: TYPE_LABELS,
    FIELD_ORDER: FIELD_ORDER,
    FIELD_WEIGHTS: FIELD_WEIGHTS,
    FILLER_WORDS: FILLER_WORDS,
    normalize: normalize,
    tokenize: tokenize,
    analyzeQuery: analyzeQuery,
    createSearchIndex: createSearchIndex,
    toSnapshot: toSnapshot,
    makeSnippet: makeSnippet
  };
});
