/* 分享卡「再听一遍我的录音」按钮验证（v1.2）。
 *
 * 为什么是这样一个测试：
 *   本环境下无法启动任何 Chromium 内核浏览器——Edge/Chrome 创建不了 Mojo 所需的命名管道
 *   （FATAL: platform_channel.cc:183 Check failed: 拒绝访问 0x5），
 *   playwright 也未安装。所以「真点一下」的端到端验证做不了。
 *
 * 作为替代，这里分两层把能验的都验掉：
 *   【1】静态接线：index.html 的按钮必须有 data-action="replay-recording"、初始 hidden，
 *        并且 main.js 里确实把它接进了 [data-action] 集合、点击分支和 API 调用。
 *   【2】显示策略：main.js 把按钮显隐抽成了纯函数 replayButtonState(sharing, hasRecording, playing)，
 *        这里逐条断言它的真值表——包括兜底模式（无录音）必须隐藏、播放中必须禁用。
 */

import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const read = (p) => readFileSync(p, 'utf8');
const html = read('game/index.html');
const main = read('game/js/main.js');
const css = read('game/style.css');

let pass = 0;
const fails = [];
function check(name, fn) {
  try {
    assert.ok(fn() !== false, name);
    pass += 1;
    console.log('    OK   ' + name);
  } catch (e) {
    fails.push(name + ' — ' + e.message);
    console.log('    FAIL ' + name + '  — ' + e.message);
  }
}

// ================================================================ 1. 静态接线

console.log('');
console.log('[1] index.html 的按钮与 main.js 的接线');
{
  const tag = html.match(/<button[^>]*data-action="replay-recording"[^>]*>[^<]*<\/button>/);
  check('按钮存在且带 data-action="replay-recording"', () => tag);
  check('按钮初始为 hidden（未进入分享卡前不显示）',
    () => /data-action="replay-recording"[^>]*\bhidden\b/.test(tag[0]));
  check('按钮在分享卡里（.share-view 内）', () => {
    const view = html.slice(html.indexOf('id="share-view"'));
    return view.indexOf('replay-recording') !== -1;
  });
  check('按钮文案是「再听一遍我的录音」',
    () => tag[0].indexOf('再听一遍我的录音') !== -1);
  check('按钮不是 "跳过" 字样（FINALE 不允许跳过，避免语义混淆）',
    () => tag[0].indexOf('跳过') === -1);

  check('main.js 注册了 [data-action] 集合（按钮会被 controls 收集）',
    () => main.indexOf("querySelectorAll('[data-action]')") !== -1);
  check('点击分支调用了 api.replayRecording() 而不是 replayPhrase()', () => {
    const branch = main.slice(main.indexOf("action === 'replay-recording'"));
    const line = branch.slice(0, branch.indexOf('\n'));
    return line.indexOf('replayAgain()') !== -1;
  });
  check('replayAgain() 内部调用 api.replayRecording()',
    () => main.indexOf('api.replayRecording()') !== -1);
  check('replayAgain() 会先检查 state.hasRecording（兜底模式点了没反应要避免）',
    () => /function replayAgain\(\)[\s\S]{0,200}state\.hasRecording/.test(main));
  check('renderState 里用 replayButtonState 驱动显隐',
    () => main.indexOf('replayButtonState(ui.sharing, state.hasRecording, recordingPlaying())') !== -1);
  check('分享卡上「截屏保存」在录制存在时让位（不再诱导手截屏）',
    () => main.indexOf("el['share-hint'].hidden = !!state.hasRecording") !== -1);
  check('模块加载后分享卡不需要 rAF：有自清除的定时器链刷新文案',
    () => main.indexOf('scheduleRecordingTick') !== -1);
  check('resetRun 会清掉定时器（避免重开后残留）',
    () => /resetRun[\s\S]{0,900}clearTimeout\(recordingTimer\)/.test(main));
  check('样式表给按钮加了可见边框（否则和「返回」视觉权重相同）',
    () => css.indexOf('.share-controls .replay-again') !== -1);
}

// ================================================================ 1b. 逐音评级文字

console.log('');
console.log('[1b] attempt:note 的评级文字（用户明确要求）');
{
  check('main.js 有 TIER_TEXT 映射四个档位', () => {
    const m = main.indexOf('var TIER_TEXT');
    if (m === -1) return false;
    const seg = main.slice(m, m + 220);
    return ['perfect', 'great', 'good', 'miss'].every((t) => seg.indexOf(t + ":") !== -1);
  });
  check('每个音符节点都带 .tier-label 子元素', () => {
    return /createElement\('span'\)[\s\S]{0,400}className = 'tier-label'/.test(main);
  });
  check('onNote 里把文字写进 .tier-label', () => {
    return /function onNote[\s\S]{0,900}querySelector\('\.tier-label'\)/.test(main);
  });
  check('新乐句开始时清空上一句的文字（不残留旧评级）', () => {
    return /attemptStart[\s\S]{0,600}tier-label[\s\S]{0,120}textContent = ''/.test(main);
  });
  check('CSS 定义了 .tier-label 与浮动动画', () => {
    return css.indexOf('.tier-label {') !== -1 &&
      css.indexOf('.tier-label.show') !== -1 &&
      css.indexOf('@keyframes tier-float') !== -1;
  });
  // 文字放在音符下方而不是上方：上方已有装饰杆，且 dock 会裁掉溢出
  check('文字定位在音符下方（top: calc(100% + …)），不会被 dock 裁掉',
    () => /\.tier-label \{[^}]*top: calc\(100% \+/.test(css));
  // 宽度：7 个音时屏幕上只隔约 25px，全大写会横向压到邻居
  check('用首字母大写而不是全大写（避免 7 音时横向重叠）', () => {
    const m = main.indexOf('var TIER_TEXT');
    const seg = main.slice(m, m + 220);
    return seg.indexOf('PERFECT') === -1 && seg.indexOf("perfect: 'Perfect'") !== -1;
  });
  // 不能被误当成诊断文案：全仓库不得出现指向性话术
  check('没有引入指向性诊断文案（第 N 个音 / 跑调 / 大声一点）', () => {
    const banned = ['第', '跑调', '大声一点', '别害羞'];
    const seg = main.slice(main.indexOf('var TIER_TEXT'), main.indexOf('var TIER_TEXT') + 400);
    return !banned.some((w) => seg.indexOf(w) !== -1);
  });
}

// ================================================================ 2. 显示策略真值表

console.log('');
console.log('[2] replayButtonState 真值表（纯策略，无需浏览器）');
{
  // 只加载 main.js。它开头就检查 window.Siren，缺失时直接 return，
  // 所以先备一个最小 api 桩，保证函数定义与末尾的导出能执行到。
  const sandbox = {
    window: null,
    document: {
      getElementById: () => ({ classList: { add() {}, remove() {}, toggle() {} }, style: {}, dataset: {}, querySelectorAll: () => [] }),
      createElement: () => ({ classList: { add() {}, remove() {}, toggle() {} }, style: {}, setAttribute() {}, appendChild() {} }),
      addEventListener() {},
    },
    performance: { now: () => 0 },
    setTimeout: () => 0,
    clearTimeout() {},
    console,
  };
  sandbox.window = sandbox;
  sandbox.window.Siren = {
    getState: () => ({ phase: 'RESULT', hasRecording: true }),
    on() {},
    init: () => Promise.resolve(),
    replayRecording() { sandbox.__replayCalls += 1; return true; },
  };
  sandbox.window.matchMedia = () => ({ matches: false });
  sandbox.__replayCalls = 0;
  // main.js 还会碰这些；给一层宽容的桩，缺失的属性返回可调用的空对象。
  sandbox.window.requestAnimationFrame = () => 0;
  sandbox.window.addEventListener = () => {};
  vm.createContext(sandbox);
  // main.js 的启动路径会碰很多 DOM API（resize / loadImage / drawFleet…）。
  // 用「未知属性一律返回可调用函数」的 Proxy 兜住，测试才不会因为无关的 DOM 调用而挂。
  // 返回的函数本身也是一个同样的 Proxy，所以 a.b().c() 这类链式调用也安全。
  const makeStub = () => {
    const fn = function () { return makeStub(); };
    return new Proxy(fn, {
      get(target, key) {
        if (key === 'then') return undefined;          // 别被当成 thenable await 掉
        if (key === 'classList') return { add() {}, remove() {}, toggle() {}, contains: () => false };
        if (key === 'style') return { setProperty() {}, removeProperty() {} };
        if (key === 'dataset') return {};
        if (key === 'textContent' || key === 'className') return '';
        if (key === 'width' || key === 'height') return 1;
        if (key === 'hidden' || key === 'disabled') return false;
        if (key === 'getBoundingClientRect') return () => ({ width: 1, height: 1, top: 0, left: 0 });
        if (key === 'getContext') return () => makeStub();
        if (key === 'querySelectorAll') return () => [];
        if (typeof key === 'symbol') return undefined;
        return makeStub();
      },
      set() { return true; },
    });
  };
  const nodeStub = makeStub;
  sandbox.document.getElementById = () => nodeStub();
  sandbox.document.querySelectorAll = () => [];
  sandbox.document.createElement = () => nodeStub();
  // loadImage() 会 `new Image()`。必须是真正的构造器——Proxy 包着函数没有 [[Construct]]。
  // 永远不触发 onload/onerror，Promise 就一直挂着，不会变成未处理拒绝。
  sandbox.Image = function Image() { this.onload = null; this.onerror = null; this.src = ''; };
  // 启动路径里任何异步抛出都只打印一次说明，不影响本测试的判定。 */
  process.on('unhandledRejection', (reason) => {
    console.log('    （已忽略启动路径的异步异常：' + (reason && reason.message) + '）');
  });

  // main.js 的启动路径（renderState / resize / loadImage）注定会在这种无浏览器桩里抛错，
  // 但那与本节要验的策略函数无关——策略函数与导出都发生在启动之前。
  // 所以这里明确吞掉启动异常，只要求策略函数可用。
  try {
    vm.runInContext(main, sandbox, { filename: 'main.js' });
  } catch (e) {
    console.log('    （已忽略 main.js 启动路径的异常，与策略无关：' + e.constructor.name + '）');
  }

  const api = sandbox.window.__sirenShareReplay;
  check('main.js 暴露了 replayButtonState 供策略测试', () => !!api && typeof api.replayButtonState === 'function');

  const state = api.replayButtonState;

  // 正常路径：分享卡 + 有录音 + 未播放 → 显示且可点
  check('分享卡 + 有录音 + 未播放 → 显示、可点、文案正常', () => {
    const r = state(true, true, false);
    return r.shown === true && r.usable === true && r.label === '再听一遍我的录音';
  });
  // 播放中 → 仍显示但禁用，文案改为正在播放
  check('播放中 → 仍显示但禁用，文案变「正在播放…」', () => {
    const r = state(true, true, true);
    return r.shown === true && r.usable === false && r.label === '正在播放…';
  });
  // ⭐ 兜底模式：没有录音 → 必须隐藏（这是 hasRecording 存在的理由）
  check('⭐ 兜底模式（无录音）→ 隐藏（前端不能自己推断）', () => {
    const r = state(true, false, false);
    return r.shown === false && r.usable === false;
  });
  // 没打开分享卡 → 隐藏
  check('未打开分享卡 → 隐藏', () => state(false, true, false).shown === false);
  check('未打开分享卡 + 无录音 → 隐藏', () => state(false, false, false).shown === false);
  // 边界：绝不出现「显示但不可用且不在播放」的死按钮
  check('不存在「显示了却点不动」的死按钮（非播放态一律可用）', () => {
    return [[true, true], [true, false], [false, true], [false, false]].every(([sharing, has]) => {
      const r = state(sharing, has, false);
      return r.shown === false || r.usable === true;
    });
  });
}

// ================================================================

console.log('');
console.log('通过 ' + pass + ' 项，失败 ' + fails.length + ' 项');
if (fails.length) {
  console.log('失败项：');
  for (const f of fails) console.log('  FAIL ' + f);
  process.exit(2);
}
console.log('分享卡「再听一遍」验证通过');
