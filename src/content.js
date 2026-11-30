/**
 * Content Script：页面常驻入口 + 段落提取 + 对照渲染
 * 不直接接触 API Key，所有模型请求都通过 background 代理。
 */
(() => {
  if (window.__BT_LOADED__) return;
  window.__BT_LOADED__ = true;

  const ROOT_ID = 'bilingual-translate-root';
  const DONE_ATTR = 'data-bt-done';

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE',
    'PRE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'SVG', 'CANVAS', 'VIDEO',
    'AUDIO', 'IFRAME', 'OBJECT', 'EMBED', 'MATH', 'MAP',
  ]);

  // 行内元素：保留在段落文本里一起翻译（代码片段由提示词要求模型原样保留）
  const INLINE_TAGS = new Set([
    'A', 'SPAN', 'EM', 'STRONG', 'B', 'I', 'U', 'S', 'DEL', 'INS', 'SMALL', 'BIG',
    'SUB', 'SUP', 'MARK', 'ABBR', 'ACRONYM', 'CITE', 'Q', 'TIME', 'BR', 'WBR',
    'IMG', 'LABEL', 'FONT', 'BDI', 'BDO', 'DFN', 'RUBY', 'RT', 'RP', 'NOBR',
    'CODE', 'KBD', 'SAMP', 'VAR', 'TT',
  ]);

  // 译文里需要还原成真正元素的行内标签（主要是超链接，保证对照阅读时高亮一致）
  // SUP/SUB：脚注编号、上下标，否则 "group<sup>3</sup>" 会被渲染成 "组3"
  const KEEP_TAGS = new Set(['A', 'CODE', 'STRONG', 'B', 'EM', 'I', 'MARK', 'KBD', 'ABBR', 'SUP', 'SUB']);
  const MAX_KEEPS = 32;

  const LETTER_RE = /\p{L}/u;
  const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
  const LATIN_RE = /[A-Za-z\u00c0-\u024f]/u;
  const HTML_NS = 'http://www.w3.org/1999/xhtml';

  // 顶层框架负责悬浮按钮、汇总进度并把指令转发给 iframe；iframe 里只翻译自己的 DOM
  const IS_TOP = (() => {
    try {
      return window.top === window;
    } catch {
      return false;
    }
  })();
  // 太小的 iframe（广告、按钮、验证码）不翻译
  const MIN_FRAME_W = 400;
  const MIN_FRAME_H = 200;

  const state = {
    frames: new Map(), // 仅顶层使用：frameId → 子框架上报的进度
    settings: null,
    phase: 'idle', // idle | running | done
    total: 0,
    done: 0,
    failed: 0,
    abort: null,
    runWrappers: [],
    observer: null,
    lastError: '',
    // 用户右键标记为“不翻译”的段落（元素，或行内片段的第一个节点）；只在本次打开页面期间有效
    skipped: new Set(),
  };

  /* ---------------------------------------------------------------- 工具 */

  const send = (msg) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          resolve(err ? { ok: false, error: err.message } : res || { ok: false, error: '无响应' });
        });
      } catch (e) {
        resolve({ ok: false, error: e.message });
      }
    });

  function ratio(text, re) {
    let letters = 0;
    let hit = 0;
    for (const ch of text) {
      if (!LETTER_RE.test(ch)) continue;
      letters++;
      if (re.test(ch)) hit++;
    }
    return letters ? hit / letters : 0;
  }

  function shouldTranslateText(text) {
    const t = text.trim();
    const { minTextLength, sourceLang, targetLang } = state.settings;
    if (t.length < Math.max(1, minTextLength)) return false;
    if (!LETTER_RE.test(t)) return false;
    if (/^[\s\p{P}\p{S}\d]+$/u.test(t)) return false;
    // 已经是目标语言则跳过（简繁互转除外）
    const zh2zh = sourceLang.startsWith('zh') && targetLang.startsWith('zh');
    if (targetLang.startsWith('zh') && !zh2zh && ratio(t, HAN_RE) > 0.6) return false;
    if (sourceLang === 'en' && ratio(t, LATIN_RE) < 0.5) return false;
    return true;
  }

  function isHidden(el) {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
    const cs = getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden';
  }

  /**
   * 段落内部不参与正文排版的部分：
   * - 'hidden'：display:none（悬停才弹出的脚注、只给屏幕阅读器的文本等），不送翻
   * - 'detached'：浮动或绝对定位、且不止一个词的内容（arXiv/LaTeXML 的旁注脚注、行内弹出框），
   *   不并进所在段落，单独作为一段翻译。首字下沉这类单个字母的浮动元素仍算正文。
   */
  function flowOf(el) {
    let cs;
    try {
      cs = getComputedStyle(el);
    } catch {
      return '';
    }
    if (cs.display === 'none') return 'hidden';
    const float = cs.cssFloat || cs.float;
    const outOfFlow = (float && float !== 'none') || cs.position === 'absolute' || cs.position === 'fixed';
    if (outOfFlow && /\S\s+\S/.test(el.textContent || '')) return 'detached';
    return '';
  }

  function isOurs(el) {
    return (
      el.id === ROOT_ID ||
      (el.classList && el.classList.contains('bt-translation')) ||
      el.hasAttribute('data-bt-el')
    );
  }

  /**
   * 数学公式的根元素（MathJax 3 的 <mjx-container>、MathJax 2、KaTeX、原生 MathML、
   * Distill 的 <d-math>）。这类元素的字形多由 CSS 或 Shadow DOM 生成，文本拿不到；
   * 整体当作一个不可拆的行内元素，译文里原样克隆过去。
   */
  function isMathRoot(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = el.tagName.toUpperCase();
    if (tag === 'MJX-CONTAINER' || tag === 'MATH' || tag === 'D-MATH') return true;
    if (tag === 'IMG') return isFormulaImage(el);
    const cl = el.classList;
    return !!cl && (cl.contains('katex') || cl.contains('MathJax') ||
      cl.contains('MathJax_CHTML') || cl.contains('MathJax_SVG') ||
      cl.contains('mwe-math-element')); // MediaWiki：隐藏的 MathML + SVG 图片
  }

  // 公式图片：WordPress.com（img.latex）、CodeCogs、知乎（eeimg）、Wikimedia 渲染服务等
  const FORMULA_SRC_RE = /latex\.php|codecogs\.com|[?&]tex=|\/math\/render\/|mathtex|\/equation\b/i;

  function isFormulaImage(img) {
    if (img.hasAttribute('eeimg')) return true;
    const cl = img.classList;
    if (cl.contains('latex') || cl.contains('tex') || cl.contains('math') ||
      cl.contains('mwe-math-fallback-image-inline')) return true;
    return FORMULA_SRC_RE.test(img.getAttribute('src') || '');
  }

  /** 独占一行的公式（$$…$$、<d-math block>），不并入段落 */
  function isBlockMath(el) {
    if (el.classList && (el.classList.contains('katex-display') || el.classList.contains('MathJax_Display'))) return true;
    if (!isMathRoot(el)) return false;
    const tag = el.tagName.toUpperCase();
    if (tag === 'D-MATH') return el.hasAttribute('block');
    if (el.classList.contains('mwe-math-element')) {
      return el.classList.contains('mwe-math-element-block') ||
        !!el.querySelector('.mwe-math-fallback-image-display, .mwe-math-mathml-display');
    }
    const d = el.getAttribute('display');
    return d === 'true' || d === 'block';
  }

  /** 不渲染的元素（MathJax 2 留在段落里的 <script type="math/tex">、Wikipedia 的 <link> 等）不应把段落拆开 */
  const NON_RENDERED_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META']);

  /**
   * 自带 Shadow DOM 且没有 <slot> 的自定义元素（Distill 的 <d-cite>、<d-code> 等）：
   * 页面上显示的内容全部来自 Shadow DOM，light DOM 里的文本根本不显示。
   * 这类元素内部不翻译（往里插译文还会被组件当成自己的内容重新渲染）。
   */
  function isOpaqueComponent(el) {
    if (!el.tagName.includes('-')) return false;
    const root = el.shadowRoot;
    return !!root && !root.querySelector('slot');
  }

  /** 行内显示的公式或封闭组件：整体当作一个不可拆的行内元素，译文里克隆过去 */
  function isAtomicInline(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (isMathRoot(el)) return !isBlockMath(el);
    if (!isOpaqueComponent(el)) return false;
    try {
      return getComputedStyle(el).display.startsWith('inline');
    } catch {
      return false;
    }
  }

  /** 公式的可读文本（优先 TeX 源码），只用来给模型提供上下文；渲染时直接克隆原元素 */
  function mathText(el) {
    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
    if (el.tagName.toUpperCase() === 'IMG') return clean(el.getAttribute('alt') || el.getAttribute('title'));
    const tex = el.querySelector('annotation[encoding="application/x-tex"]');
    if (tex) return clean(tex.textContent);
    const alt = el.querySelector('img[alt]'); // MediaWiki 回退图片的 alt 是 TeX
    if (alt && clean(alt.getAttribute('alt'))) return clean(alt.getAttribute('alt'));
    const mml = el.tagName.toUpperCase() === 'MATH' ? el : el.querySelector('math');
    return clean((mml || el).textContent);
  }

  function isInline(node) {
    if (node.nodeType === Node.TEXT_NODE) return true;
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    if (isBlockMath(node)) return false;
    if (isAtomicInline(node)) return true;
    if (NON_RENDERED_TAGS.has(node.tagName.toUpperCase())) return true;
    if (INLINE_TAGS.has(node.tagName.toUpperCase())) return true;
    return isInlineCustom(node);
  }

  /**
   * 非标准元素（浏览器不认识的标签、自定义元素）默认是 display:inline。
   * 常见于正文里直接写了尖括号文本，比如 "a special <end of sentence> symbol"
   * 会被解析成 <end of="" sentence="">，把后半段包起来；按块级处理就会把一段拆成两段。
   * 只要它实际渲染为行内、且内部没有块级子元素，就当作行内元素。
   */
  function isInlineCustom(el) {
    const isUnknown =
      el.tagName.includes('-') ||
      (typeof HTMLUnknownElement !== 'undefined' && el instanceof HTMLUnknownElement);
    if (!isUnknown || el.shadowRoot) return false; // 带 Shadow DOM 的组件保持原有处理方式
    let display;
    try {
      display = getComputedStyle(el).display;
    } catch {
      return false;
    }
    if (display !== 'inline') return false;
    return Array.from(el.children).every(isInline);
  }

  /* -------------------------------------------------------- 段落收集 */

  function collectTargets(root, { ignoreSkip = false } = {}) {
    const out = [];
    visit(root);
    return out;

    function visit(el) {
      if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
      if (isMathRoot(el) || isBlockMath(el) || isOpaqueComponent(el)) return;
      if (el.namespaceURI && el.namespaceURI !== HTML_NS) return; // SVG / MathML 等
      if (SKIP_TAGS.has(el.tagName.toUpperCase()) || isOurs(el)) return;
      if (el.hasAttribute(DONE_ATTR)) return;
      if (!ignoreSkip && state.skipped.has(el)) return;
      if (el.isContentEditable) return;
      if (isHidden(el)) return;

      const children = Array.from(el.childNodes);
      const hasBlockChild = children.some(
        (n) => n.nodeType === Node.ELEMENT_NODE && !isInline(n)
      );
      if (!hasBlockChild) {
        const { text, keeps, detached } = buildText(children);
        if (shouldTranslateText(proseOf(text, keeps))) out.push({ el, text, keeps });
        detached.forEach(visit);
        return;
      }

      // 混合节点：先把夹在块级子元素之间的行内片段打包
      let run = [];
      const flush = () => {
        if (!run.length) return;
        if (!ignoreSkip && state.skipped.has(run[0])) {
          run = [];
          return;
        }
        const { text, keeps, detached } = buildText(run);
        if (text.length >= 12 && shouldTranslateText(proseOf(text, keeps))) {
          const wrapper = document.createElement('span');
          wrapper.setAttribute('data-bt-run', '1');
          run[0].parentNode.insertBefore(wrapper, run[0]);
          run.forEach((n) => wrapper.appendChild(n));
          state.runWrappers.push(wrapper);
          out.push({ el: wrapper, text, keeps });
        }
        run = [];
        detached.forEach(visit);
      };
      for (const node of children) {
        if (isInline(node)) {
          if (node.nodeType !== Node.ELEMENT_NODE || !isOurs(node)) run.push(node);
        } else {
          flush();
          if (node.nodeType === Node.ELEMENT_NODE) visit(node);
        }
      }
      flush();
    }
  }

  /**
   * 提取待翻译文本：
   * - <br> 变成真正的换行（文本节点内部的换行只是 HTML 排版，折叠成空格）
   * - 超链接等行内元素包成 <kN>…</kN> 标记，译文里按标记还原成真正的元素
   * - 被跳过的标签（script/pre 等）、display:none 的内容丢弃
   * - 浮动 / 绝对定位的旁注不并入本段，放进 detached 由调用方单独翻译
   * 返回 { text, keeps, detached }，keeps[N] 是第 N 个标记对应的原始元素。
   */
  function buildText(nodes) {
    const keeps = [];
    const detached = [];
    const preserve = state.settings.preserveInline !== false;
    let s = '';
    for (const n of nodes) s += walk(n, false);
    return { text: normalize(s), keeps, detached };

    function walk(node, insideKeep) {
      if (node.nodeType === Node.TEXT_NODE) return (node.nodeValue || '').replace(/\s+/g, ' ');
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      const tag = node.tagName.toUpperCase();
      if (tag === 'BR') return '\n';
      if (SKIP_TAGS.has(tag) && !isAtomicInline(node)) return '';
      const flow = flowOf(node);
      if (flow === 'hidden') return '';
      if (flow === 'detached') {
        detached.push(node);
        return '';
      }
      if (isAtomicInline(node)) {
        const tex = mathText(node) || '*';
        if (!preserve || insideKeep || keeps.length >= MAX_KEEPS) return tex;
        const idx = keeps.length;
        keeps.push(node);
        return `<k${idx}>${tex}</k${idx}>`;
      }
      if (SKIP_TAGS.has(tag) || isOurs(node)) return '';

      const isKeep =
        preserve && !insideKeep && KEEP_TAGS.has(tag) && keeps.length < MAX_KEEPS;
      let inner = '';
      for (const child of node.childNodes) inner += walk(child, insideKeep || isKeep);
      if (isKeep && inner.trim()) {
        const idx = keeps.length;
        keeps.push(node);
        return `<k${idx}>${inner}</k${idx}>`;
      }
      return inner;
    }
  }

  /** 去掉 <kN> 标记；容忍模型写成 <k0 或 </k0 这类缺角的形式 */
  function stripMarkers(text) {
    return text.replace(/<\/?k\d+>?/g, '');
  }

  /**
   * 用来判断“要不要翻译”的正文：去掉公式等整体克隆的元素，
   * 只有一个公式（比如居中的公式图片）的段落不送翻。
   */
  function proseOf(text, keeps) {
    const s = text.replace(/<k(\d+)>[\s\S]*?<\/k\1>/g, (all, i) =>
      isAtomicInline(keeps[Number(i)]) ? ' ' : all
    );
    return stripMarkers(s);
  }

  /** 折叠行内空白，保留换行结构 */
  function normalize(text) {
    return text
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /* ------------------------------------------------------------ 渲染 */

  /**
   * 找出原文字体风格的来源元素：按字符数统计每个文本容器（忽略 <a>/<code> 等
   * 行内标记元素），取占比最大的那个。用于让译文和原文字号/颜色保持一致。
   */
  function styleSourceFor(el) {
    const counts = new Map();
    (function walk(node) {
      for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          const len = (child.nodeValue || '').trim().length;
          if (!len) continue;
          let p = child.parentElement;
          while (p && p !== el && KEEP_TAGS.has(p.tagName.toUpperCase())) p = p.parentElement;
          if (!p) p = el;
          counts.set(p, (counts.get(p) || 0) + len);
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          const tag = child.tagName.toUpperCase();
          if (isOurs(child) || SKIP_TAGS.has(tag) || isMathRoot(child) || isOpaqueComponent(child)) continue;
          if (flowOf(child)) continue; // 隐藏内容、旁注不代表本段的字体风格
          walk(child);
        }
      }
    })(el);

    let best = el;
    let bestLen = 0;
    for (const [node, len] of counts) {
      if (len > bestLen) {
        best = node;
        bestLen = len;
      }
    }
    return best;
  }

  /** 把原文的字号、颜色、透明度等照搬到译文上（注释类小字不会被渲染成正文） */
  function matchStyle(span, el) {
    const src = styleSourceFor(el);
    if (!src || src === el) return;
    let base;
    let from;
    try {
      base = getComputedStyle(el);
      from = getComputedStyle(src);
    } catch {
      return;
    }
    // 计算值在浏览器里一定是 px；拿不到 px 就不动字号
    const px = (v) => (/px\s*$/.test(v || '') ? parseFloat(v) : NaN);
    const baseSize = px(base.fontSize);
    const srcSize = px(from.fontSize);
    if (baseSize > 0 && srcSize > 0) {
      const ratio = srcSize / baseSize;
      if (Math.abs(ratio - 1) > 0.02) span.style.fontSize = ratio.toFixed(3) + 'em';
    }
    if (from.color && from.color !== base.color) span.style.color = from.color;
    if (from.fontWeight !== base.fontWeight) span.style.fontWeight = from.fontWeight;
    if (from.fontStyle !== base.fontStyle) span.style.fontStyle = from.fontStyle;
    if (from.fontFamily !== base.fontFamily) span.style.fontFamily = from.fontFamily;
    const op = parseFloat(from.opacity);
    if (op >= 0.1 && op < 1) span.style.opacity = from.opacity;
  }

  function placeholder(el) {
    const span = document.createElement('span');
    span.className = 'bt-translation';
    span.setAttribute('data-bt-el', '1');
    span.setAttribute('data-bt-state', 'loading');
    span.setAttribute('dir', 'auto');
    span.textContent = '翻译中…';
    matchStyle(span, el);
    el.setAttribute(DONE_ATTR, '1');
    el.appendChild(span);
    return span;
  }

  function fill(span, text, keeps, source) {
    span.setAttribute('data-bt-state', 'ok');
    span.textContent = '';
    keeps = keeps || [];
    // 模型偶尔会把 <k2> 改写成 <tunib-ai> 这种自造标签名（甚至只改开标签或闭标签）；
    // 记下没出现过的编号，按顺序补位
    const used = new Set();
    for (const m of text.matchAll(/<\/?k(\d+)>/g)) used.add(Number(m[1]));
    const ctx = {
      keeps,
      spare: keeps.map((_, i) => i).filter((i) => !used.has(i)),
      source: source || '',
    };
    text.split('\n').forEach((line, i) => {
      if (i) span.appendChild(document.createElement('br'));
      appendRich(span, line, ctx);
    });
  }

  /** 原文里本来就有的尖括号文本（比如讲 HTML 的文章里的 "<div>"）不当成标记 */
  function inSource(ctx, name) {
    return ctx.source.includes('<' + name + '>') || ctx.source.includes('</' + name + '>');
  }

  /** 去掉所有标记：<kN> 以及原文里没有的、模型自造的标签 */
  function stripTags(s, ctx) {
    return stripMarkers(
      s.replace(/<\/?([A-Za-z][\w.-]*)>/g, (all, name) => (inSource(ctx, name) ? all : ''))
    );
  }

  /**
   * 把 <kN>…</kN> 还原成克隆的原始元素（保留 href/class，因此高亮与原文一致）。
   * 开标签和闭标签按出现顺序配对，不要求同名：模型写成 <k2>…</tunib-ai>
   * 或 <tunib-ai>…</k2> 也能还原。编号优先取开标签，其次闭标签，最后用未出现过的编号。
   */
  function appendRich(parent, line, ctx) {
    const kNum = (name) => (/^k\d+$/.test(name) ? Number(name.slice(1)) : -1);
    const tagRe = /<(\/?)([A-Za-z][\w.-]*)>/g;
    let last = 0; // 尚未输出的文本起点
    let open = null; // { name, start, end }
    let m;
    const plain = (s) => {
      const t = stripTags(s, ctx);
      if (t) parent.appendChild(document.createTextNode(t));
    };
    while ((m = tagRe.exec(line)) !== null) {
      const closing = m[1] === '/';
      const name = m[2];
      if (kNum(name) < 0 && inSource(ctx, name)) continue; // 原文自带的字面量标签
      if (!closing) {
        if (!open) open = { name, start: m.index, end: tagRe.lastIndex };
        continue; // 嵌套的开标签当作内容，渲染时去掉
      }
      if (!open) continue; // 孤立的闭标签，渲染时去掉
      let idx = kNum(open.name);
      if (!ctx.keeps[idx]) idx = kNum(name);
      if (!ctx.keeps[idx] && ctx.spare.length) idx = takeSpare(ctx, open.name, name);
      if (open.start > last) plain(line.slice(last, open.start));
      renderKeep(parent, ctx, idx, line.slice(open.end, m.index));
      last = tagRe.lastIndex;
      open = null;
    }
    if (last < line.length) plain(line.slice(last));
  }

  /** 为自造标签挑一个未用编号：优先选原文含该标签名的元素（<tunib-ai> → "…by tunib-ai"），否则按顺序 */
  function takeSpare(ctx, ...names) {
    const words = names.map((n) => n.toLowerCase()).filter((n) => !/^k\d+$/.test(n));
    let pos = ctx.spare.findIndex((i) => {
      const t = (ctx.keeps[i].textContent || '').toLowerCase();
      return words.some((w) => t.includes(w));
    });
    if (pos < 0) pos = 0;
    return ctx.spare.splice(pos, 1)[0];
  }

  function renderKeep(parent, ctx, idx, raw) {
    const src = ctx.keeps[idx];
    const inner = stripTags(raw, ctx);
    if (src && isAtomicInline(src)) {
      // 公式 / 封闭组件整体克隆，忽略模型返回的内容（自定义元素插入后会自行重新渲染）
      const clone = src.cloneNode(true);
      clone.removeAttribute('id');
      clone.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
      parent.appendChild(clone);
    } else if (src && inner) {
      const clone = src.cloneNode(false);
      clone.removeAttribute('id');
      clone.textContent = inner;
      parent.appendChild(clone);
    } else if (inner) {
      parent.appendChild(document.createTextNode(inner));
    }
  }

  /** 兜底清理：模型偶尔会把输入的包裹标签一起吐回来 */
  function sanitize(text) {
    let s = String(text || '').replace(/\r/g, '');
    for (let i = 0; i < 2; i++) {
      s = s
        .replace(/^\s*<(?:item|t)\s+id=["']?\d+["']?\s*>/i, '')
        .replace(/<\/(?:item|t)>\s*$/i, '');
    }
    // 少数模型会把文本重新转义成 HTML 实体
    s = s
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/gi, '&');
    return normalize(s);
  }

  function failPlaceholder(span, message) {
    span.setAttribute('data-bt-state', 'error');
    span.textContent = '⚠ 翻译失败：' + message;
    span.title = message;
  }

  function restore() {
    document.querySelectorAll('.bt-translation').forEach((n) => n.remove());
    document.querySelectorAll('[' + DONE_ATTR + ']').forEach((n) => n.removeAttribute(DONE_ATTR));
    for (const w of state.runWrappers) {
      if (!w.parentNode) continue;
      while (w.firstChild) w.parentNode.insertBefore(w.firstChild, w);
      w.remove();
    }
    state.runWrappers = [];
    stopObserver();
    state.phase = 'idle';
    state.total = state.done = state.failed = 0;
    state.lastError = '';
    if (IS_TOP) {
      state.frames.clear();
      broadcast({ type: 'bt:frameRestore' });
    }
    notify();
  }

  /* ---------------------------------------------------- 选中段落 */

  /** 选区和元素是否有实际重叠的文字（三击选中一段时，选区终点常落在下一段开头，不算） */
  function overlaps(range, node) {
    try {
      const r = document.createRange();
      r.selectNodeContents(node);
      if (r.comparePoint(range.endContainer, range.endOffset) < 0) return false;
      if (r.comparePoint(range.startContainer, range.startOffset) > 0) return false;
      if (r.comparePoint(range.startContainer, range.startOffset) === 0) r.setStart(range.startContainer, range.startOffset);
      if (r.comparePoint(range.endContainer, range.endOffset) === 0) r.setEnd(range.endContainer, range.endOffset);
      return r.toString().trim() !== '';
    } catch {
      return false;
    }
  }

  function selectionRange() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    return sel.getRangeAt(0);
  }

  /** 选区所在的块级容器：从公共祖先往上走出行内元素和译文 */
  function selectionRoot(range) {
    let n = range.commonAncestorContainer;
    if (n.nodeType !== Node.ELEMENT_NODE) n = n.parentElement;
    const tr = n && n.closest('.bt-translation');
    if (tr) n = tr.parentElement;
    while (n && n !== document.body && n.parentElement && (isInline(n) || n.hasAttribute('data-bt-run'))) {
      n = n.parentElement;
    }
    return n;
  }

  /** 已插入译文（或正在翻译、翻译失败）且和选区重叠的段落 */
  function translatedHosts(range) {
    return Array.from(document.querySelectorAll('[' + DONE_ATTR + ']')).filter((h) => overlaps(range, h));
  }

  function removeTranslation(host) {
    for (const c of Array.from(host.children)) {
      if (c.classList.contains('bt-translation')) c.remove();
    }
    host.removeAttribute(DONE_ATTR);
  }

  /** 把一个行内片段包装还原回原来的节点 */
  function unwrapRun(w) {
    if (w.parentNode) {
      while (w.firstChild) w.parentNode.insertBefore(w.firstChild, w);
      w.remove();
    }
    state.runWrappers = state.runWrappers.filter((x) => x !== w);
  }

  /** 收集选区覆盖到的未翻译段落；没被选中的行内片段包装立即还原 */
  function selectedTargets(range, opts) {
    const root = selectionRoot(range);
    if (!root) return [];
    const all = collectTargets(root, opts);
    const picked = [];
    for (const t of all) {
      if (overlaps(range, t.el)) picked.push(t);
      else if (t.el.hasAttribute('data-bt-run')) unwrapRun(t.el);
    }
    return picked;
  }

  /** 右键“翻译选中的段落”：已标记为不翻译的也会重新翻译；翻译失败的会重试 */
  async function translateSelection() {
    const range = selectionRange();
    if (!range) return 0;
    await loadSettings();
    for (const h of translatedHosts(range)) {
      if (h.querySelector(':scope > .bt-translation[data-bt-state="error"]')) removeTranslation(h);
    }
    const targets = selectedTargets(range, { ignoreSkip: true });
    for (const t of targets) {
      state.skipped.delete(t.el);
      if (t.el.firstChild) state.skipped.delete(t.el.firstChild);
    }
    if (!targets.length) return 0;
    const wasIdle = state.phase === 'idle';
    if (wasIdle) {
      state.phase = 'running';
      state.total = state.done = state.failed = 0;
      state.lastError = '';
    }
    await translateTargets(targets);
    if (wasIdle && state.phase === 'running') state.phase = 'done';
    notify();
    return targets.length;
  }

  /** 右键“选中的段落不翻译”：去掉已有译文，本页之后的整页翻译也会跳过这些段落 */
  async function skipSelection() {
    const range = selectionRange();
    if (!range) return 0;
    await loadSettings();
    let count = 0;
    for (const h of translatedHosts(range)) {
      removeTranslation(h);
      if (h.hasAttribute('data-bt-run')) {
        state.skipped.add(h.firstChild);
        unwrapRun(h);
      } else {
        state.skipped.add(h);
      }
      count++;
    }
    for (const t of selectedTargets(range)) {
      if (t.el.hasAttribute('data-bt-run')) {
        state.skipped.add(t.el.firstChild);
        unwrapRun(t.el);
      } else {
        state.skipped.add(t.el);
      }
      count++;
    }
    notify();
    return count;
  }

  /* ---------------------------------------------------------- 批处理 */

  function makeBatches(targets) {
    const { batchChars, batchSize } = state.settings;
    const batches = [];
    let cur = [];
    let chars = 0;
    for (const t of targets) {
      if (cur.length && (chars + t.text.length > batchChars || cur.length >= batchSize)) {
        batches.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(t);
      chars += t.text.length;
    }
    if (cur.length) batches.push(cur);

    // 让当前视口附近的内容优先翻译
    const idx = batches.findIndex((b) => {
      const r = b[0].el.getBoundingClientRect();
      return r.bottom > 0;
    });
    if (idx > 0) return batches.slice(idx).concat(batches.slice(0, idx));
    return batches;
  }

  async function runPool(jobs, limit) {
    let i = 0;
    const workers = new Array(Math.max(1, Math.min(limit, jobs.length))).fill(0).map(async () => {
      while (i < jobs.length) {
        if (state.abort && state.abort.aborted) return;
        const job = jobs[i++];
        await job();
      }
    });
    await Promise.all(workers);
  }

  async function translateTargets(targets) {
    if (!targets.length) return;
    const batches = makeBatches(targets);
    state.total += targets.length;
    notify();

    const jobs = batches.map((batch) => async () => {
      const spans = batch.map(({ el }) => placeholder(el));
      const res = await send({
        type: 'bt:translate',
        items: batch.map((b) => b.text),
        sourceLang: state.settings.sourceLang,
        targetLang: state.settings.targetLang,
      });
      if (state.abort && state.abort.aborted) return;
      if (res.ok) {
        res.translations.forEach((t, k) => {
          const text = sanitize(t);
          if (!text || text === batch[k].text) {
            spans[k].remove();
            batch[k].el.removeAttribute(DONE_ATTR);
          } else {
            fill(spans[k], text, batch[k].keeps, batch[k].text);
          }
        });
        state.done += batch.length;
      } else {
        state.failed += batch.length;
        state.lastError = res.error || '未知错误';
        spans.forEach((s) => failPlaceholder(s, state.lastError));
      }
      notify();
    });

    await runPool(jobs, state.settings.concurrency);
  }

  async function translatePage(langs) {
    if (state.phase === 'running') return;
    await loadSettings();
    if (langs) {
      if (langs.sourceLang) state.settings.sourceLang = langs.sourceLang;
      if (langs.targetLang) state.settings.targetLang = langs.targetLang;
    }
    state.abort = { aborted: false };
    state.phase = 'running';
    state.total = state.done = state.failed = 0;
    state.lastError = '';
    if (IS_TOP) {
      state.frames.clear();
      broadcast({ type: 'bt:frameTranslate', payload: currentLangs() });
    }
    notify();

    const targets = document.body ? collectTargets(document.body) : [];
    if (targets.length) await translateTargets(targets);
    if (state.abort.aborted) return;
    state.phase = 'done';
    notify();
    if (state.settings.autoTranslateNew) startObserver();
  }

  function currentLangs() {
    return { sourceLang: state.settings.sourceLang, targetLang: state.settings.targetLang };
  }

  /* ------------------------------------------------- 多框架协作 */

  /** 顶层 → 所有 iframe（经 background 转发） */
  function broadcast(message) {
    send({ type: 'bt:broadcast', message });
  }

  /** 状态变化：顶层刷新界面，iframe 把进度报给顶层 */
  function notify() {
    if (IS_TOP) {
      ui.update();
      return;
    }
    send({
      type: 'bt:frameProgress',
      progress: {
        phase: state.phase,
        total: state.total,
        done: state.done,
        failed: state.failed,
        error: state.lastError,
      },
    });
  }

  /** 顶层自身 + 各 iframe 的合计进度 */
  function aggregate() {
    const agg = {
      phase: state.phase,
      total: state.total,
      done: state.done,
      failed: state.failed,
      error: state.lastError,
    };
    for (const f of state.frames.values()) {
      agg.total += f.total || 0;
      agg.done += f.done || 0;
      agg.failed += f.failed || 0;
      if (!agg.error && f.error) agg.error = f.error;
      if (f.phase === 'running') agg.phase = 'running';
      else if (f.phase === 'done' && agg.phase === 'idle') agg.phase = 'done';
    }
    return agg;
  }

  function frameBigEnough() {
    return window.innerWidth >= MIN_FRAME_W && window.innerHeight >= MIN_FRAME_H;
  }

  /** 中断进行中的翻译，清掉尚未返回的占位 */
  function abortRun() {
    if (state.abort) state.abort.aborted = true;
    document.querySelectorAll('.bt-translation[data-bt-state="loading"]').forEach((s) => {
      const host = s.parentElement;
      s.remove();
      if (host) host.removeAttribute(DONE_ATTR);
    });
    if (state.phase === 'running') state.phase = state.done ? 'done' : 'idle';
  }

  /* ------------------------------------------------- 动态内容监听 */

  function startObserver() {
    // 空白 iframe、还没生成 <body> 的文档里 document.body 是 null
    const root = document.body || document.documentElement;
    if (state.observer || !root) return;
    let timer = null;
    const pending = new Set();
    state.observer = new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.addedNodes) {
          if (n.nodeType !== Node.ELEMENT_NODE) continue;
          if (isOurs(n) || SKIP_TAGS.has(n.tagName.toUpperCase())) continue;
          // 译文里还原出来的超链接等克隆元素不参与翻译
          if (n.closest && n.closest('.bt-translation')) continue;
          pending.add(n);
        }
      }
      if (!pending.size) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const nodes = Array.from(pending).filter((n) => n.isConnected);
        pending.clear();
        if (state.phase !== 'done' || !nodes.length) return;
        const targets = [];
        for (const n of nodes) targets.push(...collectTargets(n));
        if (targets.length) {
          state.phase = 'running';
          notify();
          await translateTargets(targets);
          state.phase = 'done';
          notify();
        }
      }, 900);
    });
    state.observer.observe(root, { childList: true, subtree: true });
  }

  function stopObserver() {
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
  }

  /* -------------------------------------------------------------- UI */

  const PANEL_CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  .wrap { position: fixed; z-index: 2147483600; display: flex; align-items: flex-end; gap: 8px; }
  .wrap[data-pos="bottom-right"] { right: 20px; bottom: 20px; flex-direction: row-reverse; }
  .wrap[data-pos="bottom-left"]  { left: 20px;  bottom: 20px; }
  .wrap[data-pos="top-right"]    { right: 20px; top: 20px; flex-direction: row-reverse; align-items: flex-start; }
  .wrap[data-pos="top-left"]     { left: 20px;  top: 20px; align-items: flex-start; }

  .fab { width: 44px; height: 44px; border-radius: 50%; border: none; cursor: pointer;
         background: #2f6fed; color: #fff; font-size: 16px; font-weight: 600; line-height: 1;
         box-shadow: 0 4px 14px rgba(0,0,0,.28); transition: transform .15s, background .15s;
         display: flex; align-items: center; justify-content: center; opacity: .92; }
  .fab:hover { transform: scale(1.06); opacity: 1; }
  .fab[data-phase="running"] { background: #c88914; }
  .fab[data-phase="done"] { background: #1f9254; }
  .fab .pct { font-size: 11px; font-weight: 700; }

  .panel { width: 250px; background: #fff; color: #1f2328; border-radius: 12px; padding: 12px;
           box-shadow: 0 8px 30px rgba(0,0,0,.22); font-size: 13px; display: none; }
  .panel.open { display: block; }
  .title { font-weight: 700; font-size: 13px; margin-bottom: 10px; display:flex; justify-content:space-between; align-items:center; }
  .title a { color:#2f6fed; text-decoration:none; font-weight:500; font-size:12px; cursor:pointer; }
  .row { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
  .row label { width: 48px; color: #656d76; flex: none; }
  select { flex: 1; padding: 4px 6px; border: 1px solid #d0d7de; border-radius: 6px; background: #fff;
           color: inherit; font-size: 12px; max-width: 100%; }
  .btns { display: flex; gap: 6px; margin-top: 10px; }
  button.act { flex: 1; padding: 6px 8px; border-radius: 6px; border: 1px solid #d0d7de; background: #f6f8fa;
               cursor: pointer; font-size: 12px; color: #1f2328; }
  button.act.primary { background: #2f6fed; border-color: #2f6fed; color: #fff; }
  button.act:hover { filter: brightness(.96); }
  .status { margin-top: 8px; font-size: 11px; color: #656d76; line-height: 1.5; word-break: break-word; max-height: 76px; overflow: auto; }
  .status.err { color: #cf222e; }
  @media (prefers-color-scheme: dark) {
    .panel { background: #22272e; color: #cdd9e5; box-shadow: 0 8px 30px rgba(0,0,0,.5); }
    select, button.act { background: #2d333b; border-color: #444c56; color: #cdd9e5; }
    button.act.primary { background: #2f6fed; border-color: #2f6fed; color:#fff; }
    .row label, .status { color: #8b949e; }
  }`;

  const ui = {
    host: null,
    shadow: null,
    els: {},

    mount() {
      if (this.host || !document.body) return;
      const host = document.createElement('div');
      host.id = ROOT_ID;
      host.setAttribute('data-bt-el', '1');
      const shadow = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = PANEL_CSS;
      shadow.appendChild(style);

      const wrap = document.createElement('div');
      wrap.className = 'wrap';
      wrap.setAttribute('data-pos', state.settings.buttonPosition);
      wrap.innerHTML = `
        <button class="fab" title="对照翻译（Alt+T）">译</button>
        <div class="panel">
          <div class="title"><span>对照翻译</span><a class="settings">设置</a></div>
          <div class="row"><label>原文</label><select class="src"></select></div>
          <div class="row"><label>译文</label><select class="tgt"></select></div>
          <div class="btns">
            <button class="act primary go">翻译本页</button>
            <button class="act back">恢复原文</button>
          </div>
          <div class="status"></div>
        </div>`;
      shadow.appendChild(wrap);
      document.documentElement.appendChild(host);

      this.host = host;
      this.shadow = shadow;
      this.els = {
        wrap,
        fab: shadow.querySelector('.fab'),
        panel: shadow.querySelector('.panel'),
        src: shadow.querySelector('.src'),
        tgt: shadow.querySelector('.tgt'),
        go: shadow.querySelector('.go'),
        back: shadow.querySelector('.back'),
        status: shadow.querySelector('.status'),
        settings: shadow.querySelector('.settings'),
      };

      fillLangSelects(this.els.src, this.els.tgt);

      let hideTimer = null;
      const open = () => {
        clearTimeout(hideTimer);
        this.els.panel.classList.add('open');
      };
      const close = () => {
        hideTimer = setTimeout(() => this.els.panel.classList.remove('open'), 350);
      };
      wrap.addEventListener('mouseenter', open);
      wrap.addEventListener('mouseleave', close);

      this.els.fab.addEventListener('click', () => toggle());
      this.els.go.addEventListener('click', () => {
        restoreIfNeeded();
        translatePage();
      });
      this.els.back.addEventListener('click', () => restore());
      this.els.settings.addEventListener('click', () => send({ type: 'bt:openOptions' }));

      const onLangChange = async () => {
        state.settings.sourceLang = this.els.src.value;
        state.settings.targetLang = this.els.tgt.value;
        await send({
          type: 'bt:saveSettings',
          patch: { sourceLang: this.els.src.value, targetLang: this.els.tgt.value },
        });
      };
      this.els.src.addEventListener('change', onLangChange);
      this.els.tgt.addEventListener('change', onLangChange);

      this.update();
    },

    unmount() {
      if (this.host) {
        this.host.remove();
        this.host = null;
      }
    },

    update() {
      if (!this.host) return;
      const { phase, total, done, failed, error } = aggregate();
      const fab = this.els.fab;
      fab.setAttribute('data-phase', phase);
      this.els.wrap.setAttribute('data-pos', state.settings.buttonPosition);
      if (phase === 'running') {
        const pct = total ? Math.floor(((done + failed) / total) * 100) : 0;
        fab.innerHTML = `<span class="pct">${pct}%</span>`;
        fab.title = `翻译中 ${done + failed}/${total}`;
      } else if (phase === 'done') {
        fab.textContent = '原';
        fab.title = '点击恢复原文（Alt+T）';
      } else {
        fab.textContent = '译';
        fab.title = '点击翻译本页（Alt+T）';
      }
      this.els.src.value = state.settings.sourceLang;
      this.els.tgt.value = state.settings.targetLang;

      let msg = '';
      if (phase === 'running') msg = `已完成 ${done + failed}/${total} 段`;
      else if (phase === 'done' && !total) msg = '页面上没有找到需要翻译的文字';
      else if (phase === 'done') msg = `共 ${total} 段，成功 ${done} 段${failed ? `，失败 ${failed} 段` : ''}`;
      if (error) msg += (msg ? '\n' : '') + error;
      this.els.status.textContent = msg;
      this.els.status.classList.toggle('err', Boolean(error));
    },
  };

  function fillLangSelects(srcSel, tgtSel) {
    const langs = state.languages || [];
    srcSel.innerHTML = '';
    tgtSel.innerHTML = '';
    for (const l of langs) {
      const o = document.createElement('option');
      o.value = l.code;
      o.textContent = l.name;
      srcSel.appendChild(o);
      if (l.code !== 'auto') {
        const o2 = o.cloneNode(true);
        tgtSel.appendChild(o2);
      }
    }
    srcSel.value = state.settings.sourceLang;
    tgtSel.value = state.settings.targetLang;
  }

  function restoreIfNeeded() {
    if (aggregate().phase !== 'idle') restore();
  }

  function toggle() {
    const phase = aggregate().phase;
    if (phase === 'running') {
      abortRun();
      broadcast({ type: 'bt:frameAbort' });
      for (const f of state.frames.values()) {
        if (f.phase === 'running') f.phase = f.done ? 'done' : 'idle';
      }
      state.lastError = '已取消';
      ui.update();
      return;
    }
    if (phase === 'done') restore();
    else translatePage();
  }

  /* ------------------------------------------------------------ 启动 */

  async function loadSettings() {
    const res = await send({ type: 'bt:init' });
    if (res.ok) {
      state.settings = res.settings;
      state.languages = res.languages;
    } else if (!state.settings) {
      throw new Error(res.error);
    }
    return state.settings;
  }

  // iframe 只接收顶层转发的 bt:frame* 指令；顶层接收弹窗/后台指令和 iframe 的上报
  const SUB_FRAME_MSGS = new Set(['bt:frameTranslate', 'bt:frameRestore', 'bt:frameAbort']);

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;
    // 右键选中文字的指令由 background 直接发给选区所在的框架
    if (msg.type === 'bt:selTranslate' || msg.type === 'bt:selSkip') {
      const run = msg.type === 'bt:selTranslate' ? translateSelection : skipSelection;
      run().then(
        (count) => sendResponse({ ok: true, count }),
        (e) => sendResponse({ ok: false, error: e.message })
      );
      return true;
    }
    if (IS_TOP === SUB_FRAME_MSGS.has(msg.type)) return false;
    (async () => {
      if (!state.settings) {
        try {
          await loadSettings();
        } catch (e) {
          sendResponse({ ok: false, error: e.message });
          return;
        }
      }
      if (!IS_TOP) {
        handleFrameCommand(msg);
        sendResponse({ ok: true });
        return;
      }
      switch (msg.type) {
        case 'bt:ping':
          sendResponse({ ok: true });
          break;
        case 'bt:toggle':
          toggle();
          sendResponse({ ok: true, phase: aggregate().phase });
          break;
        case 'bt:translate':
          if (msg.payload) {
            if (msg.payload.sourceLang) state.settings.sourceLang = msg.payload.sourceLang;
            if (msg.payload.targetLang) state.settings.targetLang = msg.payload.targetLang;
          }
          restoreIfNeeded();
          translatePage(msg.payload);
          sendResponse({ ok: true });
          break;
        case 'bt:restore':
          restore();
          sendResponse({ ok: true });
          break;
        case 'bt:status':
          sendResponse({ ok: true, ...aggregate() });
          break;
        case 'bt:frameProgress':
          // 顶层已恢复原文时，忽略 iframe 迟到的上报
          if (state.phase !== 'idle' && msg.frameId) {
            state.frames.set(msg.frameId, msg.progress || {});
            ui.update();
          }
          sendResponse({ ok: true });
          break;
        case 'bt:frameJoin':
          // 翻译开始后才加载出来的 iframe：告诉它要不要跟着翻译
          sendResponse({ ok: true, active: state.phase !== 'idle', langs: currentLangs() });
          break;
        default:
          sendResponse({ ok: false, error: 'unknown' });
      }
    })();
    return true;
  });

  function handleFrameCommand(msg) {
    switch (msg.type) {
      case 'bt:frameTranslate':
        if (!frameBigEnough()) return;
        if (state.phase !== 'idle') restore();
        translatePage(msg.payload);
        break;
      case 'bt:frameRestore':
        if (state.phase !== 'idle') restore();
        break;
      case 'bt:frameAbort':
        abortRun();
        notify();
        break;
    }
  }

  function applyDisplayStyle() {
    const root = document.documentElement;
    root.classList.remove('bt-style-border', 'bt-style-plain', 'bt-style-dashed', 'bt-style-card');
    root.classList.add('bt-style-' + (state.settings.displayStyle || 'border'));
  }

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'sync' || !changes.settings) return;
    await loadSettings();
    applyDisplayStyle();
    if (!IS_TOP) return;
    if (state.settings.showButton) ui.mount();
    else ui.unmount();
    ui.update();
  });

  (async () => {
    try {
      await loadSettings();
    } catch (e) {
      console.warn('[对照翻译] 初始化失败：', e.message);
      return;
    }
    applyDisplayStyle();
    if (!IS_TOP) {
      // 顶层已经在翻译（或已翻译完）时，新加载的 iframe 直接跟上
      const res = await send({ type: 'bt:frameJoin' });
      const top = res && res.result;
      if (top && top.active && frameBigEnough()) translatePage(top.langs);
      return;
    }
    if (state.settings.showButton) ui.mount();

    const hosts = state.settings.autoTranslateHosts || [];
    if (hosts.some((h) => h && location.hostname.endsWith(h))) {
      translatePage();
    }
  })();
})();
