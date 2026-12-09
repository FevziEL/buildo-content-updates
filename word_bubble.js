/*
 * Tap-a-word translation bubble (v0.05).
 *
 * Replaces the old flow, where seeing a word's Turkish meaning meant
 * opening a full-screen modal and then finding a translation card at the
 * BOTTOM of it. Now: tap any word in the article, a small bubble opens
 * right at that word with its Turkish meaning. Instant, because the
 * lookup is the bundled offline dictionary (dict_en_tr.js) — no network,
 * so there is no spinner and no failure state to design around.
 *
 * Two implementation notes worth keeping in a rebuild:
 *
 * 1. EVERY word is tappable, but no word is wrapped in a <span>. Wrapping
 *    each word of a 40-paragraph article would mean thousands of extra DOM
 *    nodes, re-created on every reading-level switch. Instead the tap
 *    position is resolved to a word with caretRangeFromPoint() and the
 *    word's boundaries are found by walking the text node. Zero extra DOM,
 *    and it keeps working no matter how the body is re-rendered.
 *    (The existing dotted-underline `.body-word` glossary spans still
 *    exist and still work — they're just a visual hint about which words
 *    are worth learning, not a precondition for tapping.)
 *
 * 2. All app-specific behavior is injected via init() rather than reached
 *    for directly, so this file has no dependency on app.js's internals
 *    (which live inside an IIFE and aren't reachable anyway).
 */
(function (global) {
  "use strict";

  var deps = {
    translate: function () { return null; },
    // v0.15.1 optional hooks: phrase(words, idx) -> {phrase, tr} | null
    // (offline phrase containing the tapped word); translateOnline(text) ->
    // Promise<string|null> (network fallback / sentence translation).
    phrase: function () { return null; },
    translateOnline: null,
    onSave: function () {},
    onDetail: function () {},
    onListen: function () {},
    isSaved: function () { return false; }
  };
  var bubbleEl = null;
  var currentWord = null;
  var currentCtx = null;   // { words, idx, sentence } around the tapped word
  var onlineState = null;  // { word, status: "loading"|"done"|"fail", tr }
  var sentenceState = null; // { status, tr, sentence }

  function tr(key, fallback) {
    var t = global.I18N && global.I18N.t;
    var v = t ? t(key) : null;
    return v && v !== key ? v : fallback;
  }

  function injectStyles() {
    if (document.getElementById("word-bubble-styles")) return;
    var css = document.createElement("style");
    css.id = "word-bubble-styles";
    // v0.15 redesign: rounded card, soft shadow (was a sharp-edged box).
    css.textContent = [
      "#word-bubble{position:fixed;z-index:80;max-width:min(320px,calc(100vw - 24px));",
      "background:var(--color-card,var(--color-surface));border:1px solid var(--color-line,var(--color-divider));",
      "border-radius:var(--radius-md,12px);box-shadow:var(--shadow-lg);padding:12px 14px;display:none;}",
      "#word-bubble.on{display:block;}",
      "#word-bubble .wb-head{display:flex;align-items:baseline;gap:8px;margin-bottom:4px;}",
      "#word-bubble .wb-word{font-family:var(--font-heading);font-weight:700;font-size:16px;overflow-wrap:anywhere;}",
      "#word-bubble .wb-tr{font-size:15px;line-height:1.4;overflow-wrap:anywhere;}",
      "#word-bubble .wb-miss{font-size:12.5px;opacity:.6;font-style:italic;}",
      "#word-bubble .wb-src{font-size:10.5px;opacity:.5;margin-left:4px;font-style:normal;}",
      "#word-bubble .wb-phrase{margin-top:8px;padding:7px 9px;border-radius:8px;font-size:13px;line-height:1.35;",
      "background:color-mix(in srgb,var(--color-accent) 10%,transparent);}",
      "#word-bubble .wb-phrase b{font-weight:600;}",
      "#word-bubble .wb-sent{margin-top:8px;padding-top:8px;border-top:1px solid var(--color-line,var(--color-divider));",
      "font-size:13.5px;line-height:1.45;}",
      "#word-bubble .wb-actions{display:flex;gap:6px;margin-top:10px;flex-wrap:wrap;}",
      "#word-bubble .wb-btn{font-size:12px;padding:6px 10px;border:1px solid var(--color-line,var(--color-divider));",
      "border-radius:999px;cursor:pointer;user-select:none;white-space:nowrap;}",
      "#word-bubble .wb-btn:active{background:color-mix(in srgb,var(--color-text) 8%,transparent);}",
      "#word-bubble .wb-btn.on{background:var(--color-accent);color:#fff;border-color:var(--color-accent);}",
      "#word-bubble .wb-arrow{position:absolute;width:10px;height:10px;background:var(--color-card,var(--color-surface));",
      "border-left:1px solid var(--color-line,var(--color-divider));border-top:1px solid var(--color-line,var(--color-divider));",
      "transform:rotate(45deg);}",
      "#word-bubble.below .wb-arrow{top:-6px;}",
      "#word-bubble.above .wb-arrow{bottom:-6px;transform:rotate(225deg);}"
    ].join("");
    document.head.appendChild(css);
  }

  function ensureBubble() {
    if (bubbleEl) return bubbleEl;
    injectStyles();
    bubbleEl = document.createElement("div");
    bubbleEl.id = "word-bubble";
    document.body.appendChild(bubbleEl);
    // Taps inside the bubble must not bubble up to the document handler
    // that closes it.
    bubbleEl.addEventListener("click", function (e) { e.stopPropagation(); });
    return bubbleEl;
  }

  var WORD_CHAR = /[A-Za-zÀ-ɏ'’-]/;

  // Resolves a screen point to the word under it, plus that word's screen
  // rectangle (used to place the bubble). Returns null when the tap didn't
  // land on real word text.
  function wordAtPoint(x, y) {
    var range = null;
    if (document.caretRangeFromPoint) {
      range = document.caretRangeFromPoint(x, y);
    } else if (document.caretPositionFromPoint) {
      var pos = document.caretPositionFromPoint(x, y);
      if (pos) {
        range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
      }
    }
    if (!range || !range.startContainer || range.startContainer.nodeType !== 3) return null;

    var node = range.startContainer;
    var text = node.textContent || "";
    var i = Math.min(range.startOffset, text.length);
    // A tap landing just past the end of a word should still select that
    // word, so step back one when sitting on a non-word char.
    if (i > 0 && !WORD_CHAR.test(text.charAt(i))) i--;
    if (!WORD_CHAR.test(text.charAt(i))) return null;

    var start = i, end = i;
    while (start > 0 && WORD_CHAR.test(text.charAt(start - 1))) start--;
    while (end < text.length && WORD_CHAR.test(text.charAt(end))) end++;
    var word = text.slice(start, end).replace(/^['’-]+|['’-]+$/g, "");
    if (!word || !/[A-Za-z]/.test(word)) return null;

    var wordRange = document.createRange();
    wordRange.setStart(node, start);
    wordRange.setEnd(node, end);
    var rect = wordRange.getBoundingClientRect();
    wordRange.detach && wordRange.detach();
    return { word: word, rect: rect, ctx: contextFor(node, start) };
  }

  // The words and the sentence around the tap. Glossary <span>s split a
  // paragraph into several text nodes, so offsets are measured against the
  // enclosing sentence/paragraph element's full text, not the bare node.
  function contextFor(node, startInNode) {
    try {
      var block = node.parentElement && node.parentElement.closest(".tts-sentence, p, .sentence, .stage-sentence, div");
      if (!block) return null;
      var pre = document.createRange();
      pre.setStart(block, 0);
      pre.setEnd(node, startInNode);
      var offset = pre.toString().length;
      var full = block.textContent || "";
      // sentence = text between the nearest sentence ends around the tap
      var sStart = 0, sEnd = full.length, m, re = /[.!?](?=\s|$)/g;
      while ((m = re.exec(full))) {
        if (m.index < offset) sStart = m.index + 1;
        else { sEnd = m.index + 1; break; }
      }
      var sentence = full.slice(sStart, sEnd).trim();
      var before = full.slice(sStart, offset).trim();
      var words = sentence.split(/\s+/).filter(Boolean);
      var idx = before ? before.split(/\s+/).filter(Boolean).length : 0;
      if (idx >= words.length) idx = words.length - 1;
      return { words: words, idx: idx, sentence: sentence };
    } catch (e) { return null; }
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function render(word) {
    var el = ensureBubble();
    var t = deps.translate(word);
    var saved = deps.isSaved(word);
    var ph = currentCtx ? deps.phrase(currentCtx.words, currentCtx.idx) : null;
    var main;
    if (t) {
      main = '<div class="wb-tr">' + escapeHtml(t) + "</div>";
    } else if (onlineState && onlineState.word === word && onlineState.status === "done") {
      main = '<div class="wb-tr">' + escapeHtml(onlineState.tr) +
        '<span class="wb-src">' + escapeHtml(tr("bubble.online", "çevrimiçi")) + "</span></div>";
    } else if (onlineState && onlineState.word === word && onlineState.status === "loading") {
      main = '<div class="wb-miss">' + escapeHtml(tr("bubble.searching", "Çevrimiçi aranıyor…")) + "</div>";
    } else {
      main = '<div class="wb-miss">' + escapeHtml(tr("bubble.notFound", "Bu kelime offline sözlükte yok.")) + "</div>";
    }
    var phraseHtml = ph
      ? '<div class="wb-phrase"><b>' + escapeHtml(ph.phrase) + "</b> → " + escapeHtml(ph.tr) + "</div>"
      : "";
    var sentHtml = "";
    if (sentenceState) {
      sentHtml = '<div class="wb-sent">' + (sentenceState.status === "loading"
        ? '<span class="wb-miss">' + escapeHtml(tr("bubble.translating", "Çevriliyor…")) + "</span>"
        : escapeHtml(sentenceState.tr) + (sentenceState.rough
          ? '<span class="wb-src">' + escapeHtml(tr("bubble.rough", "kelime kelime, yaklaşık")) + "</span>"
          : '<span class="wb-src">' + escapeHtml(tr("bubble.online", "çevrimiçi")) + "</span>")) + "</div>";
    }
    var canSentence = currentCtx && currentCtx.words.length > 2 && !sentenceState;
    el.innerHTML =
      '<div class="wb-arrow"></div>' +
      '<div class="wb-head"><span class="wb-word">' + escapeHtml(word) + "</span></div>" +
      main + phraseHtml + sentHtml +
      '<div class="wb-actions">' +
        '<span class="wb-btn" data-wb="listen">🔊 ' + escapeHtml(tr("bubble.listen", "Dinle")) + "</span>" +
        '<span class="wb-btn' + (saved ? " on" : "") + '" data-wb="save">' +
          escapeHtml(saved ? "★ " + tr("bubble.saved", "Kaydedildi") : "☆ " + tr("bubble.save", "Kaydet")) + "</span>" +
        (canSentence ? '<span class="wb-btn" data-wb="sentence">' + escapeHtml(tr("bubble.sentence", "Cümleyi çevir")) + "</span>" : "") +
        '<span class="wb-btn" data-wb="detail">' + escapeHtml(tr("bubble.detail", "Detay")) + " →</span>" +
      "</div>";
    return el;
  }

  // Network fallback for a word the offline dictionary doesn't know.
  function maybeLookupOnline(word) {
    if (deps.translate(word) || !deps.translateOnline) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    onlineState = { word: word, status: "loading" };
    deps.translateOnline(word).then(function (res) {
      if (currentWord !== word) return;
      onlineState = res ? { word: word, status: "done", tr: res } : { word: word, status: "fail" };
      refresh();
    }, function () {
      if (currentWord !== word) return;
      onlineState = { word: word, status: "fail" };
      refresh();
    });
  }

  // Sentence translation: online when possible, otherwise the rough offline
  // word-by-word rendering (clearly labelled as approximate).
  function translateSentence() {
    if (!currentCtx) return;
    var word = currentWord, sentence = currentCtx.sentence;
    var rough = function () {
      var r = deps.translate(sentence);
      sentenceState = { status: "done", tr: r || "—", rough: true };
      refresh();
    };
    var online = deps.translateOnline && !(typeof navigator !== "undefined" && navigator.onLine === false);
    if (!online) { rough(); return; }
    sentenceState = { status: "loading" };
    refresh();
    deps.translateOnline(sentence).then(function (res) {
      if (currentWord !== word) return;
      if (res) { sentenceState = { status: "done", tr: res, rough: false }; refresh(); }
      else rough();
    }, function () { if (currentWord === word) rough(); });
  }

  // Places the bubble above the word when there's room, otherwise below,
  // and clamps horizontally so it never runs off screen. The arrow is then
  // positioned to keep pointing at the word even after clamping.
  function position(el, rect) {
    el.classList.add("on");
    el.style.left = "0px";
    el.style.top = "0px";
    var bw = el.offsetWidth, bh = el.offsetHeight;
    var margin = 8, gap = 10;
    var vw = window.innerWidth, vh = window.innerHeight;

    var wordCenter = rect.left + rect.width / 2;
    var left = Math.round(wordCenter - bw / 2);
    left = Math.max(margin, Math.min(left, vw - bw - margin));

    var above = rect.top - gap - bh >= margin;
    var top = above ? Math.round(rect.top - gap - bh) : Math.round(rect.bottom + gap);
    if (!above && top + bh > vh - margin) top = Math.max(margin, vh - bh - margin);

    el.classList.toggle("above", above);
    el.classList.toggle("below", !above);
    el.style.left = left + "px";
    el.style.top = top + "px";

    var arrow = el.querySelector(".wb-arrow");
    if (arrow) {
      var arrowLeft = Math.max(10, Math.min(wordCenter - left - 4.5, bw - 19));
      arrow.style.left = arrowLeft + "px";
    }
  }

  function show(word, rect, ctx) {
    currentWord = word;
    currentCtx = ctx || null;
    onlineState = null;
    sentenceState = null;
    maybeLookupOnline(word);
    var el = render(word);
    position(el, rect);
  }

  function hide() {
    currentWord = null;
    if (bubbleEl) bubbleEl.classList.remove("on");
  }

  // Re-renders in place (same word, same position) so the Save button can
  // flip to its saved state without the bubble jumping or closing.
  function refresh() {
    if (!currentWord || !bubbleEl || !bubbleEl.classList.contains("on")) return;
    var before = bubbleEl.getBoundingClientRect();
    var wasAbove = bubbleEl.classList.contains("above");
    render(currentWord);   // keeps inline left/top; only the content changes
    bubbleEl.classList.add("on");
    bubbleEl.classList.toggle("above", wasAbove);
    bubbleEl.classList.toggle("below", !wasAbove);
    var h = bubbleEl.offsetHeight, margin = 8;
    // An "above" bubble grows upward (its bottom edge stays by the word);
    // a "below" bubble grows downward. Either way it is clamped on screen.
    var top = wasAbove ? before.bottom - h : before.top;
    top = Math.max(margin, Math.min(top, window.innerHeight - h - margin));
    bubbleEl.style.top = Math.round(top) + "px";
  }

  function init(options) {
    Object.keys(options || {}).forEach(function (k) {
      if (typeof options[k] === "function") deps[k] = options[k];
    });
    ensureBubble();

    ensureBubble().addEventListener("click", function (e) {
      var btn = e.target.closest("[data-wb]");
      if (!btn || !currentWord) return;
      var action = btn.getAttribute("data-wb");
      if (action === "listen") deps.onListen(currentWord);
      else if (action === "save") { deps.onSave(currentWord); refresh(); }
      else if (action === "sentence") translateSentence();
      else if (action === "detail") { var w = currentWord; hide(); deps.onDetail(w); }
    });

    // Any tap outside closes it; scrolling closes it too, since the bubble
    // is fixed-position and would otherwise drift away from its word.
    // This listener runs in the CAPTURE phase (so it beats the article
    // body's own handler), which means it also sees clicks on the bubble's
    // own buttons — those must be excluded, or hide() would fire before
    // the button's action and the Save button would just close the bubble.
    document.addEventListener("click", function (e) {
      if (bubbleEl && bubbleEl.contains(e.target)) return;
      hide();
    }, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
  }

  // Wires up a container (the article body) so tapping any word in it
  // opens the bubble. Safe to call repeatedly on the same element.
  function attachTo(container) {
    if (!container || container.__wbAttached) return;
    container.__wbAttached = true;
    container.addEventListener("click", function (e) {
      var hit = wordAtPoint(e.clientX, e.clientY);
      if (!hit) { hide(); return; }
      e.stopPropagation(); // don't let the document-level closer fire
      show(hit.word, hit.rect, hit.ctx);
    });
  }

  global.WordBubble = {
    init: init, attachTo: attachTo, hide: hide,
    _wordAtPoint: wordAtPoint // exposed for tests
  };
})(window);
