/**
 * content.js 的端到端 DOM 测试，需要 jsdom：
 *   npm i -D jsdom && node --test test/content.dom.test.mjs
 * 没装 jsdom 时自动跳过。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

let JSDOM = null;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  /* 未安装 */
}

const ROOT = path.join(import.meta.dirname, '..');
const CONTENT = fs.readFileSync(path.join(ROOT, 'src/content.js'), 'utf8');
const SAMPLE = fs.readFileSync(path.join(ROOT, 'demo/sample.html'), 'utf8');

const BASE_SETTINGS = {
  sourceLang: 'en',
  targetLang: 'zh-Hans',
  displayStyle: 'border',
  showButton: true,
  buttonPosition: 'bottom-right',
  preserveInline: true,
  concurrency: 2,
  batchChars: 1500,
  batchSize: 4,
  minTextLength: 2,
  autoTranslateNew: false,
  autoTranslateHosts: [],
};

/** 在 jsdom 里装载 content.js，并用假的 chrome.runtime 替换消息通道 */
function boot(html, settings, url = 'https://example.com/a') {
  const dom = new JSDOM(html, { url, pretendToBeVisual: true, runScripts: 'outside-only' });
  const w = dom.window;
  const ctx = { requests: [], listeners: [] };
  w.chrome = {
    runtime: {
      lastError: null,
      sendMessage(msg, cb) {
        let res = { ok: true };
        if (msg.type === 'bt:init') {
          res = {
            ok: true,
            settings: { ...BASE_SETTINGS, ...settings },
            languages: [
              { code: 'auto', name: '自动检测' },
              { code: 'en', name: '英语' },
              { code: 'zh-Hans', name: '简体中文' },
            ],
          };
        } else if (msg.type === 'bt:translate') {
          ctx.requests.push(msg.items);
          res = { ok: true, translations: msg.items.map((t) => '【译】' + t) };
        }
        Promise.resolve().then(() => cb && cb(res));
      },
      onMessage: { addListener: (f) => ctx.listeners.push(f) },
    },
    storage: { onChanged: { addListener() {} } },
  };
  w.eval(CONTENT);
  ctx.window = w;
  ctx.send = (msg) => new Promise((r) => ctx.listeners[0](msg, {}, r));
  ctx.count = () => w.document.querySelectorAll('.bt-translation').length;
  return ctx;
}

const tick = (ms = 120) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/<\/?k\d+>/g, '');

test('对照翻译：逐段插入译文、跳过代码块与非英文段落', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = boot(SAMPLE, {});
  await tick();
  await ctx.send({ type: 'bt:translate' });
  await tick(300);

  const doc = ctx.window.document;
  const spans = [...doc.querySelectorAll('.bt-translation')];
  assert.ok(spans.length >= 15, '应翻译十几个段落，实际 ' + spans.length);

  // 译文紧跟在原文元素内部，形成上下对照
  const h1 = doc.querySelector('h1');
  assert.equal(h1.lastElementChild.className, 'bt-translation');
  assert.equal(h1.lastElementChild.textContent, '【译】A Short Note on Reading Machines');

  // 代码块不翻译
  assert.equal(doc.querySelectorAll('pre .bt-translation').length, 0);

  // 纯数字段落与中文段落不翻译
  const texts = ctx.requests.flat().map(strip);
  assert.ok(!texts.some((t) => t.includes('12345')));
  assert.ok(!texts.some((t) => t.includes('这一段本来就是中文')));

  // 含行内 <code> 的段落应作为一个整体送翻，而不是被切成两半
  const whole = texts.find((t) => t.startsWith('This page exists only'));
  assert.ok(whole && whole.includes('code_identifiers'), '行内代码应保留在同一段里');

  // 分批：每批不超过 batchSize
  assert.ok(ctx.requests.every((b) => b.length <= 4));

  // 悬浮按钮存在，并挂在 Shadow DOM 里
  const host = doc.getElementById('bilingual-translate-root');
  assert.ok(host && host.shadowRoot.querySelector('.fab'));
  assert.equal(doc.documentElement.className, 'bt-style-border');
});

test('<br> 分隔的多行段落：原文有几行，译文就有几行', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = boot(SAMPLE, {});
  await tick();
  await ctx.send({ type: 'bt:translate' });
  await tick(300);

  const notice = ctx.window.document.querySelector('p.notice');
  const item = ctx.requests.flat().find((t) => t.startsWith('Discussions:'));
  assert.ok(item, '多行注解段落应被提取');
  assert.equal(item.split('\n').length, 3, '<br> 应转成换行：' + JSON.stringify(item));
  assert.ok(strip(item).includes('Translations: Arabic, French, Japanese'));

  const span = notice.querySelector('.bt-translation');
  assert.equal(span.querySelectorAll('br').length, 2, '译文应渲染出对应的 <br>');
  assert.equal(span.textContent.includes('【译】Discussions:'), true);
});

test('模型吐回 <item> 包裹标签时页面上不显示标签', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = boot('<body><p>Wrapped output should be cleaned up.</p></body>', {});
  await tick();
  const w = ctx.window;
  const orig = w.chrome.runtime.sendMessage;
  w.chrome.runtime.sendMessage = (msg, cb) => {
    if (msg.type === 'bt:translate') {
      return void Promise.resolve().then(() =>
        cb({ ok: true, translations: ['<item id="3">包裹标签应被清掉</item>'] })
      );
    }
    return orig(msg, cb);
  };
  await ctx.send({ type: 'bt:translate' });
  await tick(200);
  assert.equal(w.document.querySelector('.bt-translation').textContent, '包裹标签应被清掉');
});

test('译文里的超链接会还原成真正的 <a>（保留 href 与 class）', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const html =
    '<body><p>See the <a href="https://example.com/doc" class="hn-link" target="_blank" id="l1">official guide</a> and <code>npm test</code> for details.</p></body>';
  const ctx = boot(html, {});
  await tick();
  await ctx.send({ type: 'bt:translate' });
  await tick(200);

  // 送给模型的文本里带编号标记
  const sent = ctx.requests.flat()[0];
  assert.match(sent, /<k0>official guide<\/k0>/);
  assert.match(sent, /<k1>npm test<\/k1>/);

  const span = ctx.window.document.querySelector('.bt-translation');
  const a = span.querySelector('a');
  assert.ok(a, '译文中应有真正的超链接');
  assert.equal(a.getAttribute('href'), 'https://example.com/doc');
  assert.equal(a.className, 'hn-link', '原有 class 保留，高亮样式才一致');
  assert.equal(a.getAttribute('target'), '_blank');
  assert.equal(a.hasAttribute('id'), false, '克隆元素不应复制 id');
  assert.equal(a.textContent, 'official guide');
  assert.ok(span.querySelector('code'), '行内代码同样还原');
  assert.ok(!span.textContent.includes('<k'), '页面上不应出现标记：' + span.textContent);
});

test('模型丢掉标记时退化为纯文本，不残留 <kN>', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = boot('<body><p>Read the <a href="https://example.com">manual</a> first.</p></body>', {});
  await tick();
  const w = ctx.window;
  const orig = w.chrome.runtime.sendMessage;
  w.chrome.runtime.sendMessage = (msg, cb) => {
    if (msg.type === 'bt:translate') {
      // 模型只还回一半标记
      return void Promise.resolve().then(() => cb({ ok: true, translations: ['先读<k0>手册</k0 。'] }));
    }
    return orig(msg, cb);
  };
  await ctx.send({ type: 'bt:translate' });
  await tick(200);
  const span = w.document.querySelector('.bt-translation');
  assert.equal(span.querySelector('a'), null);
  assert.equal(span.textContent, '先读手册 。');
});

test('MathJax 公式作为整体保留在段落里，译文里原样克隆', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  // MathJax 3 CHTML：字形由 CSS ::before 生成，只有 assistive MML 里有文本
  const mjx = (ch, display = '') =>
    `<mjx-container class="MathJax" jax="CHTML"${display}><mjx-math class="MJX-TEX"><mjx-mi class="mjx-i"><mjx-c class="mjx-c1D443 TEX-I"></mjx-c></mjx-mi></mjx-math>` +
    `<mjx-assistive-mml unselectable="on"><math xmlns="http://www.w3.org/1998/Math/MathML"><mi>${ch}</mi></math></mjx-assistive-mml></mjx-container>`;
  const html =
    `<body><ul><li>${mjx('P')} is the number of parameters in the transformer model</li></ul>` +
    `<p>The basic equation is:</p><p>${mjx('C', ' display="true"')}</p></body>`;
  const ctx = boot(html, {});
  await tick();
  await ctx.send({ type: 'bt:translate' });
  await tick(200);

  const sent = ctx.requests.flat();
  assert.ok(sent.includes('<k0>P</k0> is the number of parameters in the transformer model'), JSON.stringify(sent));
  const doc = ctx.window.document;
  const li = doc.querySelector('li');
  assert.equal(li.querySelector('[data-bt-run]'), null, '公式不应把段落拆开');
  const span = li.querySelector('.bt-translation');
  const clone = span.querySelector('mjx-container');
  assert.ok(clone && clone.querySelector('mjx-c.mjx-c1D443'), '译文里应有完整的公式克隆');
  // 独立成行的公式不翻译
  assert.equal(doc.querySelectorAll('p .bt-translation').length, 1);
});

test('模型把 <kN> 改写成自造标签名时，按未用编号还原超链接', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = boot(
    '<body><p>Training uses <strong>mixed-precision</strong>, see <a href="https://nb.org/x">this notebook by tunib-ai</a>. Use <b>&lt;div&gt;</b> or the <span>&lt;em&gt;</span> tag.</p></body>',
    {}
  );
  await tick();
  const w = ctx.window;
  const orig = w.chrome.runtime.sendMessage;
  w.chrome.runtime.sendMessage = (msg, cb) => {
    if (msg.type === 'bt:translate') {
      const out = '训练使用<k0>混合精度</k0>，参见<tunib-ai>tunib-ai 的这个 notebook</tunib-ai>。用 <k2><div></k2> 或 <em> 标签。<foo>多余</foo>';
      return void Promise.resolve().then(() => cb({ ok: true, translations: [out] }));
    }
    return orig(msg, cb);
  };
  await ctx.send({ type: 'bt:translate' });
  await tick(200);
  const span = w.document.querySelector('.bt-translation');
  const a = span.querySelector('a');
  assert.ok(a, '应还原成超链接');
  assert.equal(a.getAttribute('href'), 'https://nb.org/x');
  assert.equal(a.textContent, 'tunib-ai 的这个 notebook');
  assert.equal(span.textContent, '训练使用混合精度，参见tunib-ai 的这个 notebook。用 <div> 或 <em> 标签。多余');
});

test('开闭标签名不一致、或标记丢失时，超链接仍能还原到正确的元素', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const html =
    '<body><p>Training uses <strong>mixed-precision</strong> such as <a href="https://amp.x">AMP</a>, see <a href="https://nb.org/x">this notebook by tunib-ai</a>.</p></body>';
  const cases = [
    '参见<k2>tunib-ai 的这个 notebook</tunib-ai>。',
    '参见<tunib-ai>tunib-ai 的这个 notebook</k2>。',
    // 其余标记全丢了，只剩自造标签：按标签名匹配到原文含 "tunib-ai" 的链接，而不是第一个 <strong>
    '参见<tunib-ai>tunib-ai 的这个 notebook</tunib-ai>。',
  ];
  for (const out of cases) {
    const ctx = boot(html, {});
    await tick();
    const w = ctx.window;
    const orig = w.chrome.runtime.sendMessage;
    w.chrome.runtime.sendMessage = (msg, cb) =>
      msg.type === 'bt:translate'
        ? void Promise.resolve().then(() => cb({ ok: true, translations: [out] }))
        : orig(msg, cb);
    await ctx.send({ type: 'bt:translate' });
    await tick(200);
    const span = w.document.querySelector('.bt-translation');
    assert.equal(span.innerHTML, '参见<a href="https://nb.org/x">tunib-ai 的这个 notebook</a>。', out);
  }
});

test('关闭 preserveInline 后不再发送标记', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = boot(
    '<body><p>See the <a href="https://example.com/doc">official guide</a> for details.</p></body>',
    { preserveInline: false }
  );
  await tick();
  await ctx.send({ type: 'bt:translate' });
  await tick(200);
  assert.equal(ctx.requests.flat()[0], 'See the official guide for details.');
  assert.equal(ctx.window.document.querySelector('.bt-translation a'), null);
});

test('译文字体风格跟随原文（小字注释不会被渲染成正文）', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const html =
    '<body><p id="note" style="font-size:16px">' +
    '<span style="font-size:12px;color:rgb(102,102,102);opacity:0.7">Discussions: ' +
    '<a href="https://example.com" style="color:rgb(0,0,255)">Hacker News</a> and more</span></p>' +
    '<p id="body" style="font-size:16px">An ordinary body paragraph that needs no style fixing.</p></body>';
  const ctx = boot(html, {});
  await tick();
  await ctx.send({ type: 'bt:translate' });
  await tick(200);

  const note = ctx.window.document.querySelector('#note .bt-translation');
  assert.equal(parseFloat(note.style.fontSize), 0.75, '应按比例继承注释的字号');
  assert.match(note.style.fontSize, /em$/, '用 em 保持响应式');
  assert.equal(note.style.color, 'rgb(102, 102, 102)', '应继承注释的颜色而不是正文黑色');
  assert.equal(note.style.opacity, '0.7');

  // 链接自身的颜色不应被当成整段的风格来源
  assert.notEqual(note.style.color, 'rgb(0, 0, 255)');

  // 普通正文段落不加任何内联样式，继续由页面 CSS 决定
  const body = ctx.window.document.querySelector('#body .bt-translation');
  assert.equal(body.getAttribute('style'), null);
});

test('恢复原文后 DOM 与原始页面完全一致', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = boot(SAMPLE, {});
  await tick();
  const original = new JSDOM(SAMPLE).window.document.body.innerHTML.trim();

  await ctx.send({ type: 'bt:translate' });
  await tick(300);
  assert.ok(ctx.count() > 0);

  await ctx.send({ type: 'bt:restore' });
  await tick(60);
  assert.equal(ctx.count(), 0);
  assert.equal(ctx.window.document.querySelectorAll('[data-bt-done]').length, 0);
  assert.equal(ctx.window.document.body.innerHTML.trim(), original);
});

test('右键选中文字：单独翻译选中的段落、标记为不翻译', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const body =
    '<p id="a">First paragraph text here.</p><p id="b">Second paragraph text here.</p>' +
    '<p id="c">Third paragraph text here.</p>' +
    '<div id="d">Lead inline text in a div.<p id="n">Nested block paragraph.</p></div>';
  const ctx = boot(`<body>${body}</body>`, {});
  await tick();
  const doc = ctx.window.document;
  const has = (id) => !!doc.querySelector(`#${id} > .bt-translation`);
  const lead = () => doc.getElementById('d').firstChild;
  /** 模拟鼠标选区；endAtNext 模拟三击选中整段时终点落在下一段开头 */
  const select = (startNode, startOff, endNode, endOff) => {
    const r = doc.createRange();
    r.setStart(startNode, startOff);
    r.setEnd(endNode, endOff);
    const sel = ctx.window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  };
  const text = (id) => doc.getElementById(id).firstChild;

  // 只选中第二段里的几个字 → 只翻译第二段
  select(text('b'), 3, text('b'), 12);
  await ctx.send({ type: 'bt:selTranslate' });
  await tick(200);
  assert.deepEqual(['a', 'b', 'c', 'n'].map(has), [false, true, false, false]);

  // 整页翻译补齐其余段落
  await ctx.send({ type: 'bt:restore' });
  await ctx.send({ type: 'bt:translate' });
  await tick(300);
  assert.deepEqual(['a', 'b', 'c', 'n'].map(has), [true, true, true, true]);
  assert.ok(doc.querySelector('#d > [data-bt-run] > .bt-translation'));

  // 从第一段选到第二段，终点落在第三段开头 → 第一、二段去掉译文，第三段不受影响
  select(text('a'), 0, text('c'), 0);
  await ctx.send({ type: 'bt:selSkip' });
  assert.deepEqual(['a', 'b', 'c'].map(has), [false, false, true]);
  // 行内片段也能标记，包装被还原
  const leadText = doc.querySelector('#d > [data-bt-run]').firstChild;
  select(leadText, 0, leadText, 4);
  await ctx.send({ type: 'bt:selSkip' });
  assert.equal(doc.querySelector('#d > [data-bt-run]'), null);
  assert.equal(lead().nodeValue, 'Lead inline text in a div.');

  // 再次整页翻译时跳过被标记的段落
  await ctx.send({ type: 'bt:restore' });
  ctx.requests.length = 0;
  await ctx.send({ type: 'bt:translate' });
  await tick(300);
  assert.deepEqual(['a', 'b', 'c', 'n'].map(has), [false, false, true, true]);
  assert.equal(doc.querySelector('#d > [data-bt-run]'), null);
  assert.ok(!ctx.requests.flat().some((s) => s.startsWith('First') || s.startsWith('Lead')));

  // 对标记过的段落选“翻译选中的段落”可以取消标记
  select(text('a'), 0, text('a'), 5);
  await ctx.send({ type: 'bt:selTranslate' });
  await tick(200);
  assert.ok(has('a'));

  await ctx.send({ type: 'bt:restore' });
  assert.equal(doc.body.innerHTML.replace(/<div id="bilingual-translate-root"[\s\S]*$/, ''), body);
});

test('域名自动翻译 + 动态内容自动翻译 + 隐藏悬浮按钮', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = boot(
    '<body><div id="feed"><p>The quick brown fox jumps over the lazy dog.</p></div></body>',
    { showButton: false, autoTranslateNew: true, autoTranslateHosts: ['news.example.com'], displayStyle: 'card' },
    'https://news.example.com/x'
  );
  await tick(200);
  assert.equal(ctx.count(), 1, '命中自动翻译域名时应自动开始翻译');
  assert.equal(ctx.window.document.getElementById('bilingual-translate-root'), null);
  assert.equal(ctx.window.document.documentElement.className, 'bt-style-card');

  const p = ctx.window.document.createElement('p');
  p.textContent = 'A second sentence arrives later via infinite scroll loading.';
  ctx.window.document.getElementById('feed').appendChild(p);
  await tick(1400);
  assert.equal(p.querySelector('.bt-translation').textContent, '【译】' + p.firstChild.textContent);
  assert.equal(ctx.count(), 2);
});

test('toggle 在翻译与原文之间切换', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = boot('<body><p>Toggle me back and forth, please.</p></body>', {});
  await tick();
  await ctx.send({ type: 'bt:toggle' });
  await tick(200);
  assert.equal(ctx.count(), 1);

  const status = await ctx.send({ type: 'bt:status' });
  assert.equal(status.phase, 'done');
  assert.equal(status.done, 1);

  await ctx.send({ type: 'bt:toggle' });
  await tick(60);
  assert.equal(ctx.count(), 0);
});

test('后端报错时在段落下方显示错误', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = boot('<body><p>This request is going to fail.</p></body>', {});
  await tick();
  // 让 bt:translate 返回失败
  const w = ctx.window;
  const orig = w.chrome.runtime.sendMessage;
  w.chrome.runtime.sendMessage = (msg, cb) => {
    if (msg.type === 'bt:translate') return void Promise.resolve().then(() => cb({ ok: false, error: 'HTTP 401' }));
    return orig(msg, cb);
  };
  await ctx.send({ type: 'bt:translate' });
  await tick(200);
  const span = w.document.querySelector('.bt-translation');
  assert.equal(span.getAttribute('data-bt-state'), 'error');
  assert.match(span.textContent, /401/);
});

test('段落里的未知标签（如 <end of="">）按行内处理，不把一段拆成两段', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  // 摘自 jalammar.github.io/illustrated-transformer：作者写的 <end of sentence> 被解析成了未知元素
  const html =
    '<body><p id="p">The following steps repeat the process until a special <end of="" sentence="">' +
    ' symbol is reached indicating the transformer decoder has completed its output.</end></p>' +
    '<p id="q">Custom inline <my-tag>element text</my-tag> stays together.</p>' +
    '<section id="s">Lead text before a block child.<foo-box style="display:block">Block custom element body.</foo-box></section></body>';
  const ctx = boot(html, {});
  await tick();
  await ctx.send({ type: 'bt:translate' });
  await tick(300);

  const doc = ctx.window.document;
  const p = doc.getElementById('p');
  assert.equal(p.querySelectorAll('.bt-translation').length, 1, '整段只应有一条译文');
  assert.equal(p.lastElementChild.className, 'bt-translation');
  assert.ok(p.lastElementChild.textContent.includes('until a special symbol is reached'));
  assert.equal(doc.getElementById('q').querySelectorAll('.bt-translation').length, 1);

  // 显式设成块级的自定义元素仍然单独成段
  assert.equal(doc.querySelectorAll('#s .bt-translation').length, 2);
});

test('Distill 的 <d-math>/<d-cite>（Shadow DOM 渲染）留在段落里，译文里克隆；<d-code> 不翻译', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  // 摘自 nanotron-ultrascale-playbook：<d-math> 的 TeX 源码在 light DOM，KaTeX 渲染在 Shadow DOM
  const html =
    '<body><p id="a">The <strong><em>batch size</em></strong> (<d-math>bs</d-math>) is one of the important hyperparameters for model training.</p>' +
    '<p id="b">The <d-math>bs</d-math> (in samples) can be computed from the sequence length (<d-math>seq</d-math>) as follows:</p>' +
    '<d-math block id="m">bst=bs *seq</d-math>' +
    '<p id="c">See the paper on large batch training<d-cite bibtex-key="mc2018" style="display:inline-block"></d-cite>, or section 4.2.</p>' +
    '<d-code block language="python" style="display:block">def register_backward_hook(self, hook):\n    return hook</d-code></body>';
  const ctx = boot(html, {});
  const w = ctx.window;
  w.eval(`
    class Rendered extends HTMLElement {
      constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<span class="out"></span>'; }
      connectedCallback() { this.shadowRoot.querySelector('.out').textContent = '[' + this.textContent + ']'; }
    }
    customElements.define('d-math', class extends Rendered {});
    customElements.define('d-cite', class extends Rendered {});
    customElements.define('d-code', class extends Rendered {});
  `);
  await tick();
  await ctx.send({ type: 'bt:translate' });
  await tick(300);

  const sent = ctx.requests.flat();
  assert.ok(sent.some((s) => /\(<k\d>bs<\/k\d>\) is one of/.test(s)), JSON.stringify(sent));
  assert.ok(sent.some((s) => /\(<k\d>seq<\/k\d>\) as follows:$/.test(s)), JSON.stringify(sent));
  assert.ok(!sent.some((s) => s.includes('register_backward_hook')), '<d-code> 不应送翻');
  assert.ok(!sent.some((s) => s.includes('bst=bs')), '块级公式不应送翻');

  const doc = w.document;
  for (const id of ['a', 'b', 'c']) {
    const p = doc.getElementById(id);
    assert.equal(p.querySelector('[data-bt-run]'), null, `#${id} 不应被拆开`);
    assert.equal(p.querySelectorAll('.bt-translation').length, 1, `#${id} 只应有一条译文`);
  }
  const tb = doc.querySelector('#b .bt-translation');
  const maths = tb.querySelectorAll('d-math');
  assert.deepEqual([...maths].map((m) => m.textContent), ['bs', 'seq']);
  assert.equal(maths[1].shadowRoot.textContent, '[seq]', '克隆的公式应由组件重新渲染');
  assert.ok(doc.querySelector('#c .bt-translation d-cite[bibtex-key="mc2018"]'));
  assert.equal(doc.getElementById('m').querySelector('.bt-translation'), null);
  assert.equal(doc.querySelector('d-code .bt-translation'), null);
});

test('其他公式写法：MathJax 2 的 <script>、Wikipedia 的 <link>、MediaWiki 图片公式、公式图片', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const tail = ' be the input value here.';
  const html =
    // MathJax 2：渲染结果后面紧跟 <script type="math/tex">，旧逻辑会在这里把段落拆开
    `<body><p id="mj2">Let <span class="MathJax"><span class="math"><span class="mi">x</span></span></span><script type="math/tex">x</script>${tail}</p>` +
    // Wikipedia {{math}} 模板前的 <link rel="mw-deduplicated-inline-style">
    '<p id="wk">In the case of <link rel="mw-deduplicated-inline-style" href="mw-data:x"><span class="texhtml"><i>K</i> = 1</span>, the sole component is 1.</p>' +
    // 旧版 MediaWiki：隐藏的 MathML + SVG 回退图片
    `<p id="mwe">Let <span class="mwe-math-element"><span class="mwe-math-mathml-inline" style="display:none"><math><mi>x</mi></math></span>` +
    `<img class="mwe-math-fallback-image-inline" alt="{\\displaystyle x}" src="https://wikimedia.org/api/rest_v1/media/math/render/svg/1"></span>${tail}</p>` +
    `<dl><dd id="mweb"><span class="mwe-math-element"><img class="mwe-math-fallback-image-display" alt="{\\displaystyle \\sigma (z)_i}" src="x.svg"></span></dd></dl>` +
    // 公式图片：WordPress.com、知乎
    `<p id="wp">Let <img class="latex" src="https://s0.wp.com/latex.php?latex=x" alt="x">${tail}</p>` +
    `<p id="zh">Let <img eeimg="1" src="https://www.zhihu.com/equation?tex=y" alt="y">${tail}</p>` +
    '<p id="only" style="text-align:center"><img class="latex" src="https://s0.wp.com/latex.php?latex=s" alt="\\sum_{i=1}^n x_i"></p>' +
    // 普通图片仍然不进译文
    `<p id="pic">Let <img src="photo.jpg" alt="a cat">${tail}</p></body>`;
  const ctx = boot(html, {});
  await tick();
  await ctx.send({ type: 'bt:translate' });
  await tick(300);

  const sent = ctx.requests.flat();
  const doc = ctx.window.document;
  for (const id of ['mj2', 'wk', 'mwe', 'wp', 'zh', 'pic']) {
    const p = doc.getElementById(id);
    assert.equal(p.querySelector('[data-bt-run]'), null, `#${id} 不应被拆开`);
    assert.equal(p.querySelectorAll('.bt-translation').length, 1, `#${id} 只应有一条译文`);
  }
  assert.ok(sent.includes('Let <k0>x</k0> be the input value here.'), JSON.stringify(sent));
  assert.ok(sent.includes('Let <k0>{\\displaystyle x}</k0> be the input value here.'), JSON.stringify(sent));
  assert.ok(sent.includes('Let <k0>y</k0> be the input value here.'), JSON.stringify(sent));
  assert.ok(sent.includes('Let be the input value here.'), '普通图片不当作公式');

  assert.ok(doc.querySelector('#mj2 .bt-translation span.MathJax'));
  assert.equal(doc.querySelector('#mj2 .bt-translation script'), null, '<script> 不进译文');
  assert.ok(doc.querySelector('#mwe .bt-translation .mwe-math-element img'));
  assert.ok(doc.querySelector('#wp .bt-translation img.latex'));
  assert.ok(doc.querySelector('#zh .bt-translation img[eeimg]'));
  // 只有一个公式的段落、独立成行的公式不翻译
  assert.equal(doc.querySelector('#only .bt-translation'), null);
  assert.equal(doc.querySelector('#mweb .bt-translation'), null);
});

test('arXiv 脚注：隐藏或浮动到旁边的脚注内容不并进正文，编号以 <sup> 保留', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  // LaTeXML 的脚注结构：编号 + 正文（宽屏浮动成旁注，窄屏 display:none、悬停才弹出）
  const note = (id) =>
    `<span id="${id}" class="ltx_note ltx_role_footnote"><sup class="ltx_note_mark">3</sup>` +
    '<span class="ltx_note_outer"><span class="ltx_note_content"><sup class="ltx_note_mark">3</sup>' +
    '<span class="ltx_tag ltx_tag_note">3</span>The tensor parallel group is the group of accelerators.</span></span></span>';
  const html =
    '<head><style>.ltx_tag_note{display:none} #narrow .ltx_note_outer{display:none} #wide .ltx_note_outer{float:right}</style></head>' +
    `<body><p id="narrow">Activations are divided across the tensor parallel group${note('n1')}. Assuming more.</p>` +
    `<p id="wide">Activations are divided across the tensor parallel group${note('n2')}. Assuming more.</p>` +
    '<p id="cap"><span style="float:left">T</span>his paragraph starts with a drop cap.</p></body>';
  const ctx = boot(html, {});
  await tick();
  await ctx.send({ type: 'bt:translate' });
  await tick(300);

  const sent = ctx.requests.flat();
  const main = 'Activations are divided across the tensor parallel group<k0>3</k0>. Assuming more.';
  assert.equal(sent.filter((t) => t === main).length, 2, JSON.stringify(sent));
  // 宽屏旁注单独翻译一次，译文放在旁注里；窄屏隐藏的脚注不送翻
  const notes = sent.filter((t) => t.includes('group of accelerators'));
  assert.deepEqual(notes, ['<k0>3</k0>The tensor parallel group is the group of accelerators.']);
  const doc = ctx.window.document;
  assert.ok(doc.querySelector('#n2 .ltx_note_outer > .bt-translation'));
  assert.equal(doc.querySelector('#n1 .bt-translation'), null);
  // 正文译文里的脚注编号是真正的 <sup>
  assert.equal(doc.querySelector('#narrow > .bt-translation sup').textContent, '3');
  // 首字下沉这类单字母浮动元素仍属于正文
  assert.ok(sent.includes('This paragraph starts with a drop cap.'), JSON.stringify(sent));
});

/**
 * 顶层页面 + 一个 iframe，各自装载 content.js；
 * 用一个假的 background 按 frameId 转发消息（广播、进度上报、加入翻译）。
 */
async function bootFrames(topHtml, frameHtml, { frameSize } = {}) {
  const dom = new JSDOM(topHtml, {
    url: 'https://huggingface.co/spaces/x/y',
    pretendToBeVisual: true,
    runScripts: 'outside-only',
  });
  const topWin = dom.window;
  const iframe = topWin.document.createElement('iframe');
  topWin.document.body.appendChild(iframe);
  const frameWin = iframe.contentWindow;
  frameWin.document.body.innerHTML = frameHtml;
  if (frameSize) {
    Object.defineProperty(frameWin, 'innerWidth', { value: frameSize[0] });
    Object.defineProperty(frameWin, 'innerHeight', { value: frameSize[1] });
  }

  const ctx = { requests: [], frames: [] };
  const deliver = (frameId, msg) =>
    new Promise((resolve) => {
      const f = ctx.frames[frameId];
      const handled = f.listeners.some((l) => l(msg, {}, resolve) === true);
      if (!handled) resolve(undefined);
    });

  async function background(msg, frameId) {
    switch (msg.type) {
      case 'bt:init':
        return {
          ok: true,
          settings: { ...BASE_SETTINGS },
          languages: [{ code: 'en', name: '英语' }, { code: 'zh-Hans', name: '简体中文' }],
        };
      case 'bt:translate':
        ctx.requests.push({ frameId, items: msg.items });
        return { ok: true, translations: msg.items.map((t) => '【译】' + t) };
      case 'bt:broadcast':
        assert.equal(frameId, 0);
        ctx.frames.forEach((_, id) => deliver(id, msg.message));
        return { ok: true };
      case 'bt:frameProgress':
      case 'bt:frameJoin':
        assert.notEqual(frameId, 0);
        return { ok: true, result: await deliver(0, { ...msg, frameId }) };
      default:
        return { ok: true };
    }
  }

  for (const [frameId, w] of [topWin, frameWin].entries()) {
    const f = { listeners: [], window: w };
    ctx.frames[frameId] = f;
    w.chrome = {
      runtime: {
        lastError: null,
        sendMessage(msg, cb) {
          Promise.resolve()
            .then(() => background(msg, frameId))
            .then((res) => cb && cb(res));
        },
        onMessage: { addListener: (l) => f.listeners.push(l) },
      },
      storage: { onChanged: { addListener() {} } },
    };
  }
  // 先装载顶层，再装载 iframe（和浏览器里的顺序一致）
  topWin.eval(CONTENT);
  await tick();
  frameWin.eval(CONTENT);
  await tick();
  ctx.top = topWin;
  ctx.frame = frameWin;
  ctx.send = (msg) => deliver(0, msg);
  return ctx;
}

const FRAME_ARTICLE = `<article>
  <p>Training a large language model across thousands of GPUs requires careful parallelism.</p>
  <p>Data parallelism replicates the model and splits the batch across devices.</p>
</article>`;

test('iframe：顶层发起翻译，iframe 翻译自己的正文，进度汇总到顶层', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = await bootFrames('<html><body></body></html>', FRAME_ARTICLE);
  assert.ok(ctx.top.document.getElementById('bilingual-translate-root'), '顶层有悬浮按钮');
  assert.ok(!ctx.frame.document.getElementById('bilingual-translate-root'), 'iframe 里没有悬浮按钮');

  await ctx.send({ type: 'bt:translate' });
  await tick(400);
  assert.ok(ctx.requests.some((r) => r.frameId === 1), 'iframe 发出了翻译请求');
  const spans = ctx.frame.document.querySelectorAll('.bt-translation');
  assert.equal(spans.length, 2);
  assert.match(spans[0].textContent, /^【译】Training/);

  const status = await ctx.send({ type: 'bt:status' });
  assert.equal(status.phase, 'done');
  assert.equal(status.total, 2);
  assert.equal(status.done, 2);

  await ctx.send({ type: 'bt:toggle' }); // 已完成 → 恢复原文
  await tick(200);
  assert.equal(ctx.frame.document.querySelectorAll('.bt-translation').length, 0);
  assert.equal((await ctx.send({ type: 'bt:status' })).phase, 'idle');
});

test('iframe：翻译开始后才加载的 iframe 自动跟上', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const dom = await bootFrames('<html><body><p>Top level paragraph that should be translated too.</p></body></html>', '');
  await dom.send({ type: 'bt:translate' });
  await tick(300);
  // 模拟 iframe 重新加载：新文档、新脚本实例，启动时发 bt:frameJoin
  const f = dom.frames[1];
  f.listeners.length = 0;
  f.window.__BT_LOADED__ = false;
  f.window.document.body.innerHTML = FRAME_ARTICLE;
  f.window.eval(CONTENT);
  await tick(400);
  assert.equal(f.window.document.querySelectorAll('.bt-translation').length, 2);
  assert.equal((await dom.send({ type: 'bt:status' })).total, 3);
});

test('iframe：太小的 iframe（广告等）不翻译', { skip: !JSDOM && '未安装 jsdom' }, async () => {
  const ctx = await bootFrames('<html><body><p>Top level paragraph that should be translated too.</p></body></html>', FRAME_ARTICLE, {
    frameSize: [300, 250],
  });
  await ctx.send({ type: 'bt:translate' });
  await tick(400);
  assert.ok(!ctx.requests.some((r) => r.frameId === 1));
  assert.equal(ctx.frame.document.querySelectorAll('.bt-translation').length, 0);
  assert.equal(ctx.top.document.querySelectorAll('.bt-translation').length, 1);
});
