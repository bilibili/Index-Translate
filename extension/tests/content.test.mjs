// content.js 的 node 级单测（零依赖，用 node:vm + 最小 DOM/chrome stub 加载脚本）。
// 覆盖：TRANSLATE_PAGE 抛错时必须 sendResponse（否则 popup 永远等不到响应）；
//       进度上报失败（popup 已关闭 / sendMessage 同步抛错）不得中断翻译。
//
// 运行（绿）：node extension/tests/content.test.mjs
// 红/绿对照：IT_CONTENT_REF=9cc5ee7 node extension/tests/content.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(here, "..", "..");
const CONTENT_FILE = path.join(here, "..", "content", "content.js");

// 支持指定 ref 加载"修前"版本做红/绿对照（如 IT_CONTENT_REF=9cc5ee7）。
function contentSource() {
  if (process.env.IT_CONTENT_SRC) return fs.readFileSync(process.env.IT_CONTENT_SRC, "utf8");
  if (process.env.IT_CONTENT_REF) {
    return execFileSync("git", ["show", `${process.env.IT_CONTENT_REF}:extension/content/content.js`], {
      cwd: REPO,
      encoding: "utf8",
    });
  }
  return fs.readFileSync(CONTENT_FILE, "utf8");
}

function makeElement(text = "") {
  return {
    tagName: "P",
    isContentEditable: false,
    firstChild: null,
    textContent: text,
    dataset: {},
    classList: { contains: () => false, add() {}, remove() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    insertAdjacentElement() {},
    appendChild() {},
    remove() {},
    cloneNode: () => ({
      innerText: text,
      querySelector: () => null,
      querySelectorAll: () => [],
      getAttribute: () => null,
      replaceWith() {},
    }),
  };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return predicate();
}

// 加载 content.js：createTreeWalker 决定 collectBlocks 的行为，
// sendMessage 决定进度上报是否失败。
function loadContent(opts = {}) {
  const calls = { progress: 0, batches: [] };
  const documentListeners = new Map();
  let listener = null;
  let storageListener = null;
  const win = {
    addEventListener() {},
    getSelection: opts.getSelection || (() => null),
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  };
  const documentStub = {
    addEventListener: (type, handler) => documentListeners.set(type, handler),
    createElement: opts.createElement || (() => makeElement()),
    createTextNode: (text) => ({ textContent: text }),
    querySelectorAll: () => [],
    body: opts.body || {},
    createTreeWalker:
      opts.createTreeWalker ||
      (() => {
        throw new Error("DOM boom");
      }),
  };
  const chrome = {
    storage: {
      sync: { get: async (defaults) => ({ ...defaults, ...(opts.sync || {}) }) },
      onChanged: { addListener: (fn) => { storageListener = fn; } },
    },
    runtime: {
      lastError: null,
      onMessage: { addListener: (fn) => { listener = fn; } },
      // 注意：进度上报刻意"同步抛错"（模拟扩展上下文失效 / 部分实现返回 undefined），
      // 这正是原来 `.catch?.()` 挡不住的情况。
      sendMessage: (message, cb) => {
        if (message.type === "PROGRESS") {
          calls.progress += 1;
          throw new Error("Extension context invalidated");
        }
        calls.batches.push(message.texts);
        if (opts.onBatch) return opts.onBatch(message, cb);
        const translations = opts.translateTexts
          ? opts.translateTexts(message.texts)
          : message.texts.map((t) => `T:${t}`);
        if (cb) cb({ ok: true, translations });
        return undefined;
      },
    },
  };
  const sandbox = {
    window: win,
    document: documentStub,
    chrome,
    console: { log() {}, warn() {}, error() {}, info() {} },
    NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    Promise,
    Object,
    Array,
    JSON,
    Date,
    Math,
    String,
    Number,
    Boolean,
    Error,
    Set,
    Map,
    setTimeout: opts.timers?.setTimeout || setTimeout,
    clearTimeout: opts.timers?.clearTimeout || clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(contentSource(), sandbox, { filename: CONTENT_FILE });
  return { listener, storageListener, calls, sandbox, documentListeners };
}

// Exercise the original mouse/trigger handlers with independently controlled
// responses. The existing page fixtures and all of their defaults stay intact.
async function loadSelectionContent({ autoTranslate = false, timers } = {}) {
  const ui = [];
  const pending = [];
  let selection = null;
  const loaded = loadContent({
    sync: { workMode: "selection", autoTranslate },
    timers,
    getSelection: () => selection,
    body: { append: (...elements) => ui.push(...elements) },
    createElement: () => {
      const element = makeElement();
      element.style = { display: "none" };
      element.offsetWidth = 120;
      element.offsetHeight = 40;
      element.events = new Map();
      element.addEventListener = (type, handler) => element.events.set(type, handler);
      return element;
    },
    onBatch: (message, respond) => {
      pending.push({ texts: Array.from(message.texts), respond });
    },
  });
  loaded.sandbox.window.innerWidth = 800;
  loaded.sandbox.window.innerHeight = 600;
  // Let the original storage.sync initialization enable selection mode.
  await Promise.resolve();

  function select(text) {
    selection = {
      toString: () => text,
      isCollapsed: false,
      getRangeAt: () => ({
        getBoundingClientRect: () => ({ left: 20, top: 20, right: 100, bottom: 40 }),
      }),
    };
    const event = { target: { closest: () => null } };
    loaded.documentListeners.get("mousedown")(event);
    loaded.documentListeners.get("mouseup")(event);
  }

  return {
    ...loaded,
    select,
    get bubble() { return ui[1]; },
    async request(text) {
      select(text);
      // The original mouseup handler reads the selection on its next turn.
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(ui.length, 2, "the original selection UI should be created once");
      assert.equal(ui[0].style.display, "block");
      const completion = ui[0].events.get("click")();
      assert.deepEqual(pending.at(-1).texts, [text]);
      return { ...pending.at(-1), completion };
    },
  };
}

test("TRANSLATE_PAGE：translatePage 抛错时也必须回包错误", async () => {
  const { listener } = loadContent();
  assert.equal(typeof listener, "function", "content.js 应该注册 onMessage 监听");
  let resp;
  const asyncReply = listener({ type: "TRANSLATE_PAGE" }, {}, (r) => { resp = r; });
  assert.equal(asyncReply, true, "异步回包必须返回 true");
  assert.ok(await waitFor(() => resp !== undefined), "sendResponse 从未被调用（popup 会一直转圈）");
  assert.equal(resp.ok, false);
  assert.match(String(resp.error), /DOM boom/);
});

test("TRANSLATE_PAGE：抛错后 translating 复位，可以再次发起", async () => {
  const { listener } = loadContent();
  let first;
  listener({ type: "TRANSLATE_PAGE" }, {}, (r) => { first = r; });
  await waitFor(() => first !== undefined);
  let second;
  listener({ type: "TRANSLATE_PAGE" }, {}, (r) => { second = r; });
  await waitFor(() => second !== undefined);
  assert.notEqual(second.error, "正在翻译中");
});

test("TRANSLATE_PAGE：进度上报同步抛错不中断翻译，结果照常返回", async () => {
  const { listener, calls } = loadContent({
    sync: { workMode: "page", autoTranslate: false, hoverOriginal: true, displayMode: "bilingual" },
    createTreeWalker: () => {
      const el = makeElement("Hello world");
      let yielded = false;
      return {
        nextNode: () => {
          if (yielded) return null;
          yielded = true;
          return el;
        },
      };
    },
  });
  let resp;
  listener({ type: "TRANSLATE_PAGE" }, {}, (r) => { resp = r; });
  assert.ok(await waitFor(() => resp !== undefined), "进度上报抛错后 sendResponse 没有被调用");
  assert.equal(resp.ok, true);
  assert.equal(resp.translated, 1);
  assert.equal(calls.progress, 1, "应该尝试上报过一次进度");
  // 注意：vm 跨 realm 的数组原型不同，用 deepStrictEqual 比较需先转成本 realm 数组
  assert.equal(calls.batches.length, 1);
  assert.deepEqual(Array.from(calls.batches[0]), ["Hello world"]);
});

// Drive the complete message handler, including placeholder extraction and DOM
// insertion. Each inline node can be replaced by a text node in the cloned block.
async function translateInlineBlock(parts, { displayMode = "bilingual", repeatCode = false } = {}) {
  const element = makeElement();
  const inserted = [];
  element.insertAdjacentElement = (position, node) => {
    assert.equal(position, "afterend");
    inserted.push(node);
  };
  element.appendChild = (node) => inserted.push(node);
  element.cloneNode = () => {
    const nodes = parts.map((part) => typeof part === "string" ? { textContent: part } : { ...part });
    for (const node of nodes) {
      node.querySelector = () => null;
      node.getAttribute = (name) => name === "data-tex" && node.math ? node.textContent : null;
      node.replaceWith = (replacement) => {
        nodes[nodes.indexOf(node)] = replacement;
      };
    }
    return {
      get innerText() { return nodes.map((node) => node.textContent).join(""); },
      querySelectorAll: (selector) => nodes.filter((node) => selector === "code, kbd"
        ? node.tagName === "CODE" || node.tagName === "KBD"
        : node.math),
    };
  };

  let yielded = false;
  const { listener, calls } = loadContent({
    sync: { displayMode },
    createTreeWalker: () => ({
      nextNode: () => {
        if (yielded) return null;
        yielded = true;
        return element;
      },
    }),
    translateTexts: (texts) => texts.map((text) => `Translated: ${text}${repeatCode ? " Again: %%CODE_1%%." : ""}`),
  });
  let response;
  assert.equal(listener({ type: "TRANSLATE_PAGE" }, {}, (value) => { response = value; }), true);
  assert.ok(await waitFor(() => response !== undefined), "the public handler should reply");
  assert.equal(response.ok, true);
  assert.equal(response.translated, 1);
  assert.equal(element.dataset.llmTranslated, "1");
  const translation = inserted.find((node) => node.className === "llm-translation"
    || node.className === "llm-translation-text");
  assert.ok(translation, "the translated text should be inserted");
  assert.equal(calls.batches.length, 1);
  return { text: translation.textContent, request: Array.from(calls.batches[0]) };
}

for (const replacement of ["$&", "$`", "$'", "$$"]) {
  test(`TRANSLATE_PAGE preserves literal ${JSON.stringify(replacement)} in inline code`, async () => {
    const code = `text.replace(/x/g, "${replacement}")`;
    const result = await translateInlineBlock([
      "Read ", { tagName: "CODE", textContent: code },
      " with ", { tagName: "SPAN", math: true, textContent: "x + y = z" }, ".",
    ]);
    assert.deepEqual(result.request, ["Read %%CODE_1%% with %%MATH_0%%."]);
    assert.equal(result.text, `Translated: Read ${code} with x + y = z.`);
  });
}

test("TRANSLATE_PAGE restores multiple code, keyboard and formula placeholders independently", async () => {
  const code = 'text.replace(/x/g, "$&")';
  const result = await translateInlineBlock([
    "Read ", { tagName: "CODE", textContent: code },
    " then ", { tagName: "KBD", textContent: "$$" },
    " with ", { tagName: "SPAN", math: true, textContent: "\\sum_{i=1}^n i" }, ".",
  ]);
  assert.deepEqual(result.request, ["Read %%CODE_1%% then %%CODE_2%% with %%MATH_0%%."]);
  assert.equal(result.text, `Translated: Read ${code} then $$ with \\sum_{i=1}^n i.`);
});

test("TRANSLATE_PAGE restores every occurrence of a code placeholder literally", async () => {
  const code = 'text.replace(/x/g, "$&")';
  const result = await translateInlineBlock([
    "Read ", { tagName: "CODE", textContent: code },
    " with ", { tagName: "SPAN", math: true, textContent: "x + y = z" }, ".",
  ], { repeatCode: true });
  assert.equal(result.text, `Translated: Read ${code} with x + y = z. Again: ${code}.`);
});

for (const displayMode of ["bilingual", "replace"]) {
  test(`TRANSLATE_PAGE preserves ordinary code and formulas in ${displayMode} mode`, async () => {
    const result = await translateInlineBlock([
      "Read ", { tagName: "CODE", textContent: 'console.log("world")' },
      " with ", { tagName: "SPAN", math: true, textContent: "\\frac{1}{2}x + y" }, ".",
    ], { displayMode });
    assert.equal(result.text, 'Translated: Read console.log("world") with \\frac{1}{2}x + y.');
  });
}

for (const [name, oldResponse] of [
  ["success", { ok: true, translations: ["translated first selection"] }],
  ["error", { ok: false, error: "first selection failed" }],
]) {
  test(`selection: late ${name} cannot replace the newer selection result`, async () => {
    const content = await loadSelectionContent();
    const first = await content.request("First selected text");
    const second = await content.request("Second selected text");
    second.respond({ ok: true, translations: ["translated second selection"] });
    await second.completion;
    assert.equal(content.bubble.textContent, "translated second selection");

    first.respond(oldResponse);
    await first.completion;
    assert.equal(content.bubble.textContent, "translated second selection");
    assert.equal(content.bubble.className, "llm-select-bubble");
  });
}

test("selection: an older response cannot replace the newer request's loading state", async () => {
  const content = await loadSelectionContent();
  const first = await content.request("First selected text");
  const second = await content.request("Second selected text");
  first.respond({ ok: true, translations: ["translated first selection"] });
  await first.completion;
  const whileSecondPending = content.bubble.textContent;

  second.respond({ ok: true, translations: ["translated second selection"] });
  await second.completion;
  assert.equal(whileSecondPending, "翻译中…");
  assert.equal(content.bubble.textContent, "translated second selection");
});

test("selection: current results and errors display, and a dismissed result stays hidden", async () => {
  const content = await loadSelectionContent();
  const current = await content.request("Current selected text");
  current.respond({ ok: true, translations: ["current translation"] });
  await current.completion;
  assert.equal(content.bubble.textContent, "current translation");
  assert.equal(content.bubble.style.display, "block");

  const dismissed = await content.request("Dismissed selected text");
  content.documentListeners.get("keydown")({ key: "Escape" });
  dismissed.respond({ ok: true, translations: ["dismissed translation"] });
  await dismissed.completion;
  assert.equal(content.bubble.style.display, "none");

  const failed = await content.request("Current failing selection");
  failed.respond({ ok: false, error: "current request failed" });
  await failed.completion;
  assert.equal(content.bubble.textContent, "翻译失败: current request failed");
  assert.equal(content.bubble.className, "llm-select-bubble error");
});

function makeSelectionTimers() {
  const pending = new Map();
  return {
    setTimeout(callback, delay) {
      const timer = Symbol();
      pending.set(timer, { callback, delay });
      return timer;
    },
    clearTimeout(timer) { pending.delete(timer); },
    run(delay) {
      for (const [timer, job] of [...pending]) {
        if (job.delay !== delay || !pending.delete(timer)) continue;
        job.callback();
      }
    },
  };
}

test("selection: automatic translation runs after the delay in selection mode", async () => {
  const timers = makeSelectionTimers();
  const content = await loadSelectionContent({ autoTranslate: true, timers });
  content.select("Selected text");
  timers.run(0);
  assert.equal(content.calls.batches.length, 0);
  timers.run(1000);
  assert.deepEqual(Array.from(content.calls.batches[0]), ["Selected text"]);
  assert.equal(content.bubble.style.display, "block");
});

for (const queuedBeforeSwitch of [false, true]) {
  const phase = queuedBeforeSwitch ? "during the auto delay" : "before deferred mouseup";
  test("selection: switching to page mode " + phase + " prevents automatic translation", async () => {
    const timers = makeSelectionTimers();
    const content = await loadSelectionContent({ autoTranslate: true, timers });
    content.select("Selected text");
    if (queuedBeforeSwitch) timers.run(0);
    content.storageListener({ workMode: { newValue: "page" } }, "sync");
    timers.run(0);
    timers.run(1000);
    assert.equal(content.calls.batches.length, 0);
    assert.notEqual(content.bubble?.style.display, "block");
  });
}
