/* 结算页两个录音按钮 + 逐音评级文字 + 录画布发笔记（v1.2）。
 *
 * 覆盖三块：
 *   【1】 结算页「再听一遍我的录音」：位置（在 #result-view，**不在分享卡上**）与接线
 *   【1b】逐音评级文字（Perfect / Great / Good / Miss）
 *   【2】 显示策略真值表（纯函数）
 *   【3】 录画布发笔记：平台红线、MIME 探测、base64 体积换算、体积闸门
 *
 * 为什么是这样一个测试：
 *   本环境下无法启动任何 Chromium 内核浏览器——Edge/Chrome 创建不了 Mojo 所需的命名管道
 *   （FATAL: platform_channel.cc:183 Check failed: 拒绝访问 0x5），
 *   playwright 也未安装。所以「真点一下」的端到端验证做不了。
 *
 * 作为替代：静态接线 + 纯策略真值表 + 纯数值闸门，三层把能验的都验掉。
 * 渲染与实听仍需真机人工验证。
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
/**
 * 断言。**支持返回 Promise**——异步断言必须被 await，否则会"假通过"
 * （Promise 永远是真值，同步写法看不出失败，正是本项目反复踩到的那类坑）。
 */
async function check(name, fn) {
  try {
    const value = await fn();
    assert.ok(value !== false, '断言返回了 false');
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
  await check('按钮存在且带 data-action="replay-recording"', () => tag);
  await check('按钮初始为 hidden（未到结算页前不显示）',
    () => /data-action="replay-recording"[^>]*\bhidden\b/.test(tag[0]));
  // ⭐ 用户明确指出过一次：这两个录音按钮属于**结算页**（"你吸引了 N 条船"），不属于分享卡。
  await check('⭐ 按钮在结算页 #result-view 内', () => {
    const start = html.indexOf('id="result-view"');
    const end = html.indexOf('</section>', start);
    return html.slice(start, end).indexOf('replay-recording') !== -1;
  });
  await check('⭐ 按钮不在分享卡上（分享卡只留截屏保存 / 返回）', () => {
    const start = html.indexOf('id="share-view"');
    const end = html.indexOf('</section>', start);
    const card = html.slice(start, end);
    return card.indexOf('replay-recording') === -1 && card.indexOf('publish-note') === -1;
  });
  await check('两个录音按钮同处一行 .result-audio', () => {
    return /<div class="result-audio">[\s\S]*?replay-recording[\s\S]*?<\/div>/.test(html) &&
      /<div class="result-audio">[\s\S]*?publish-note[\s\S]*?<\/div>/.test(html);
  });
  await check('按钮文案是「再听一遍我的录音」',
    () => tag[0].indexOf('再听一遍我的录音') !== -1);
  await check('按钮不是 "跳过" 字样（FINALE 不允许跳过，避免语义混淆）',
    () => tag[0].indexOf('跳过') === -1);

  await check('main.js 注册了 [data-action] 集合（按钮会被 controls 收集）',
    () => main.indexOf("querySelectorAll('[data-action]')") !== -1);
  await check('点击分支调用了 api.replayRecording() 而不是 replayPhrase()', () => {
    const branch = main.slice(main.indexOf("action === 'replay-recording'"));
    const line = branch.slice(0, branch.indexOf('\n'));
    return line.indexOf('replayAgain()') !== -1;
  });
  await check('replayAgain() 内部调用 api.replayRecording()',
    () => main.indexOf('api.replayRecording()') !== -1);
  await check('replayAgain() 会先检查 state.hasRecording（兜底模式点了没反应要避免）',
    () => /function replayAgain\(\)[\s\S]{0,200}state\.hasRecording/.test(main));
  await check('renderState 用结算页可见性（result）驱动显隐，不是分享卡开关',
    () => main.indexOf('replayButtonState(onResultPage, state.hasRecording, recordingPlaying())') !== -1 &&
      main.indexOf('var onResultPage = result;') !== -1);
  await check('模块加载后结算页不需要 rAF：有自清除的定时器链刷新文案',
    () => main.indexOf('scheduleRecordingTick') !== -1);
  await check('resetRun 会清掉定时器（避免重开后残留）',
    () => /resetRun[\s\S]{0,900}clearTimeout\(recordingTimer\)/.test(main));
  await check('样式表把这两个按钮的规则挂在 .result-audio 下',
    () => css.indexOf('.result-audio .replay-again') !== -1 &&
      css.indexOf('.result-audio .publish-note') !== -1);
  await check('样式表不再把录音按钮的规则挂在 .share-controls 下',
    () => css.indexOf('.share-controls .replay-again') === -1 &&
      css.indexOf('.share-controls .publish-note') === -1);
}

// ================================================================ 1b. 逐音评级文字

console.log('');
console.log('[1b] attempt:note 的评级文字（用户明确要求）');
{
  await check('main.js 有 TIER_TEXT 映射四个档位', () => {
    const m = main.indexOf('var TIER_TEXT');
    if (m === -1) return false;
    const seg = main.slice(m, m + 220);
    return ['perfect', 'great', 'good', 'miss'].every((t) => seg.indexOf(t + ":") !== -1);
  });
  await check('每个音符节点都带 .tier-label 子元素', () => {
    return /createElement\('span'\)[\s\S]{0,400}className = 'tier-label'/.test(main);
  });
  await check('onNote 里把文字写进 .tier-label', () => {
    return /function onNote[\s\S]{0,900}querySelector\('\.tier-label'\)/.test(main);
  });
  await check('新乐句开始时清空上一句的文字（不残留旧评级）', () => {
    return /attemptStart[\s\S]{0,600}tier-label[\s\S]{0,120}textContent = ''/.test(main);
  });
  await check('CSS 定义了 .tier-label 与浮动动画', () => {
    return css.indexOf('.tier-label {') !== -1 &&
      css.indexOf('.tier-label.show') !== -1 &&
      css.indexOf('@keyframes tier-float') !== -1;
  });
  // 文字放在音符下方而不是上方：上方已有装饰杆，且 dock 会裁掉溢出
  await check('文字定位在音符下方（top: calc(100% + …)），不会被 dock 裁掉',
    () => /\.tier-label \{[^}]*top: calc\(100% \+/.test(css));
  // 宽度：7 个音时屏幕上只隔约 25px，全大写会横向压到邻居
  await check('用首字母大写而不是全大写（避免 7 音时横向重叠）', () => {
    const m = main.indexOf('var TIER_TEXT');
    const seg = main.slice(m, m + 220);
    return seg.indexOf('PERFECT') === -1 && seg.indexOf("perfect: 'Perfect'") !== -1;
  });
  // 不能被误当成诊断文案：全仓库不得出现指向性话术
  await check('没有引入指向性诊断文案（第 N 个音 / 跑调 / 大声一点）', () => {
    const banned = ['第', '跑调', '大声一点', '别害羞'];
    const seg = main.slice(main.indexOf('var TIER_TEXT'), main.indexOf('var TIER_TEXT') + 400);
    return !banned.some((w) => seg.indexOf(w) !== -1);
  });
}

// ================================================================ 3. 录像发笔记

console.log('');
console.log('[3] 录画布发笔记（share-video.js）');
{
  const shareSrc = read('game/js/share-video.js');
  const htmlSrc = html;
  /**
   * 去掉注释后再扫描。
   * ⚠️ 必须剥注释：这些文件的注释里**正面写着**"不用 getDisplayMedia，因为平台禁止"，
   *    直接扫源码会把那行解释当成违规（第一版就是这么误报的）。
   *    selfcheck 的【7】同样先剥注释再扫，理由一致。
   */
  const stripComments = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
  const shareCode = stripComments(shareSrc);

  await check('index.html 引入了 share-video.js', () => htmlSrc.indexOf('js/share-video.js') !== -1);
  await check('share-video.js 在 main.js 之前加载（main 要用 window.SirenShare）', () => {
    return htmlSrc.indexOf('js/share-video.js') < htmlSrc.indexOf('js/main.js');
  });

  // 平台红线：不得出现录屏 API；也不得请求摄像头
  await check('⭐ 不使用 getDisplayMedia（平台明令禁止录屏）',
    () => shareCode.indexOf('getDisplayMedia') === -1);
  await check('⭐ 不请求摄像头（video 约束 / facingMode 都不出现）',
    () => shareCode.indexOf('facingMode') === -1 && !/video\s*:\s*(true|\{)/.test(shareCode));
  await check('不请求任何麦克风（录音来自已经拿到的音频图，不重新 getUserMedia）',
    () => shareCode.indexOf('getUserMedia') === -1);
  await check('只用标准 Web API 录画布', () => {
    return shareCode.indexOf('captureStream') !== -1 &&
      shareSrc.indexOf('MediaRecorder') !== -1 &&
      shareSrc.indexOf('createMediaStreamDestination') !== -1;
  });

  // 加载模块（window 桩里没有 Siren，模块必须能安全加载）
  const sandbox = { console };
  sandbox.window = sandbox;
  // 注意：不要提供 xhs —— 普通浏览器里就是没有
  sandbox.MediaRecorder = function () {};
  sandbox.MediaRecorder.isTypeSupported = () => false;
  vm.createContext(sandbox);
  vm.runInContext(shareSrc, sandbox, { filename: 'share-video.js' });

  const S = sandbox.window.SirenShare;
  await check('模块加载后挂上 window.SirenShare', () => !!S && typeof S.publishRecording === 'function');
  await check('暴露 _internals 供离线测', () => !!S._internals);

  const I = S._internals;

  // ---- MIME 选择：容器基线 Chrome 61，codecs 支持面因机型而异，必须逐个探测
  await check('按优先级挑 vp8（兼容面最广）',
    () => I.pickMime(['video/webm;codecs=vp9', 'video/webm;codecs=vp8']) === 'video/webm;codecs=vp8');
  await check('不支持 vp8 时退到 vp9', () => I.pickMime(['video/webm;codecs=vp9']) === 'video/webm;codecs=vp9');
  await check('都不支持时返回空串（由调用方判 NO_SUPPORTED_MIME）',
    () => I.pickMime([]) === '' && I.pickMime(undefined) === '');

  // ---- base64 体积换算：这是整套方案的硬约束（单条 base64 解码后 ≤1 MiB）
  await check('base64 长度 → 字节数（含 = 补位）', () => {
    // 'AAAA' (4 字符, 无补位) → 3 字节
    return I.base64Bytes('AAAA') === 3 &&
      I.base64Bytes('AAA=') === 2 &&
      I.base64Bytes('AA==') === 1 &&
      I.base64Bytes('') === 0;
  });
  await check('data:uri 体积按解码后字节算，不是字符串长度', () => {
    const uri = 'data:video/webm;base64,' + 'A'.repeat(4000);
    return I.dataUriBytes(uri) === 3000;
  });
  await check('畸形 data:uri（没有逗号）算 0，不抛异常', () => I.dataUriBytes('data:video/webm') === 0);

  // ---- 体积闸门
  await check('恰好等于上限 → 放行', () => {
    const b64 = 'A'.repeat(Math.ceil(I.MAX_VIDEO_BYTES / 3) * 4);
    const r = I.checkSize('data:video/webm;base64,' + b64);
    return r.ok === true && r.bytes >= I.MAX_VIDEO_BYTES;
  });
  await check('⭐ 超过上限 → 拦下并给出 TOO_LARGE（不靠"应该能过"去赌）', () => {
    const b64 = 'A'.repeat(Math.ceil(I.MAX_VIDEO_BYTES * 1.2 / 3) * 4);
    const r = I.checkSize('data:video/webm;base64,' + b64);
    return r.ok === false && r.reason === 'TOO_LARGE' && r.bytes > r.limit;
  });
  await check('空内容 → EMPTY', () => I.checkSize('data:video/webm;base64,') === undefined ? false : I.checkSize('').reason === 'EMPTY');
  await check('上限不超过容器硬限（单条 base64 解码 ≤1 MiB）',
    () => I.MAX_VIDEO_BYTES <= 1024 * 1024);

  // ---- 码率与时长换算：真机调参就看这两个数
  await check('实测码率 = 字节×8 / 秒数', () => I.actualBitrate(100000, 20000) === 40000);
  await check('时长为 0 时码率算 0，不产生 Infinity', () => I.actualBitrate(1000, 0) === 0);
  await check('给定码率下的可用时长', () => {
    const secs = I.secondsUntilLimit(400000);
    return secs > 10 && secs < 20;   // 400kbps + 750KB ≈ 15.4s
  });
  await check('目标码率 × 目标时长不超过体积上限（设计自洽）', () => {
    const est = I.secondsUntilLimit(400000);
    return est >= 13;   // 实测一局回放约 13.4s
  });

  // ---- 无 bridge 时必须如实返回 NO_BRIDGE，而不是假装成功
  await check('⭐ 普通浏览器（无 window.xhs）→ NO_BRIDGE，不静默假装成功',
    () => S.available() === false);
  await check('publishRecording 在无 bridge 时返回 NO_BRIDGE', () => {
    let out = null;
    S.publishRecording({ durationMs: 1000 }).then((r) => { out = r; });
    return new Promise((resolve) => setTimeout(() => resolve(out && out.ok === false && out.code === 'NO_BRIDGE'), 0));
  });
}

// ================================================================ 3b. 发布链行为（桩驱动）

console.log('');
console.log('[3b] 发布链：data URI 优先 + 失败回退 + 错误可见（真机缺陷的回归钉）');
{
  // 真机反馈「把录音发笔记显示发布没成功」，而当时的实现无从判断挂在哪一步。
  // 这里用桩把整条链跑一遍，确保：① 首选 data URI；② 失败会回退到临时文件；
  // ③ 两条都挂时把各自的真实错误都带回去。
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.MediaRecorder = function () {};
  sandbox.MediaRecorder.isTypeSupported = () => false;
  vm.createContext(sandbox);
  vm.runInContext(read('game/js/share-video.js'), sandbox, { filename: 'share-video.js' });
  const I = sandbox.window.SirenShare._internals;

  const DATA_URI = 'data:video/webm;base64,' + 'A'.repeat(4000);
  const size = { ok: true, bytes: 3000, limit: I.MAX_VIDEO_BYTES };
  const rec = { durationMs: 13000 };

  /** 造一个 miniTool 桩，记录调用顺序。 */
  const mkMini = (behavior) => {
    const calls = [];
    const mini = {
      calls,
      postNote(p) {
        calls.push({ api: 'postNote', url: p.mediaInfo.video_resources.video_url });
        return behavior.postNote(p, calls.length);
      },
    };
    if (behavior.writeTempFile) {
      mini.writeTempFile = (p) => { calls.push({ api: 'writeTempFile' }); return behavior.writeTempFile(p); };
    }
    if (behavior.saveFile) {
      mini.saveFile = (p) => { calls.push({ api: 'saveFile', temp: p.tempFilePath }); return behavior.saveFile(p); };
    }
    return mini;
  };

  await check('⭐ 首选 data URI 直传 postNote（不先 writeTempFile）', async () => {
    const mini = mkMini({ postNote: () => Promise.resolve({ errMsg: 'postNote:ok' }) });
    const r = await I.postWithDataUri(mini, DATA_URI, size, { ships: 42 }, rec);
    return r.ok === true && r.via === 'data-uri' &&
      mini.calls.length === 1 && mini.calls[0].api === 'postNote' &&
      mini.calls[0].url === DATA_URI;
  });

  await check('postNote 参数符合在线文档 §3.3（pageType + mediaInfo.video_resources）', () => {
    const p = I.noteParams('data:video/webm;base64,AA', { ships: 7 });
    return p.pageType === 'video_publish' &&
      p.mediaInfo && p.mediaInfo.video_resources &&
      p.mediaInfo.video_resources.video_url === 'data:video/webm;base64,AA' &&
      p.content.indexOf('7') !== -1;
  });
  await check('只传声明过的字段（多传会本地直接失败）', () => {
    const p = I.noteParams('X', { ships: 1 });
    const allowed = ['pageType', 'content', 'mediaInfo'];
    const extra = Object.keys(p).filter((k) => allowed.indexOf(k) === -1);
    if (extra.length) console.log('        多传字段：' + extra.join(','));
    return extra.length === 0;
  });

  await check('⭐ data URI 失败 → 回退 writeTempFile 再 postNote', async () => {
    let n = 0;
    const mini = mkMini({
      postNote: () => { n += 1; return n === 1 ? Promise.reject({ errMsg: 'postNote:fail data-uri' }) : Promise.resolve({}); },
      writeTempFile: () => Promise.resolve({ filePath: '/tmp/x.webm' }),
    });
    const r = await I.postWithDataUri(mini, DATA_URI, size, { ships: 1 }, rec);
    const order = mini.calls.map((c) => c.api).join(' → ');
    if (order !== 'postNote → writeTempFile → postNote') console.log('        实际顺序：' + order);
    return r.ok === true && r.via === 'temp-file' && order === 'postNote → writeTempFile → postNote';
  });

  await check('回退路径会在可用时先 saveFile 转持久路径', async () => {
    let n = 0;
    const mini = mkMini({
      postNote: () => { n += 1; return n === 1 ? Promise.reject({ errMsg: 'x' }) : Promise.resolve({}); },
      writeTempFile: () => Promise.resolve({ filePath: '/tmp/x.webm' }),
      saveFile: () => Promise.resolve({ savedFilePath: '/data/x.webm' }),
    });
    const r = await I.postWithDataUri(mini, DATA_URI, size, { ships: 1 }, rec);
    const order = mini.calls.map((c) => c.api).join(' → ');
    const lastUrl = mini.calls[mini.calls.length - 1].url;
    return r.ok === true && order.indexOf('saveFile') !== -1 && lastUrl === '/data/x.webm';
  });

  await check('saveFile 失败不阻断发布（退回临时路径继续试）', async () => {
    let n = 0;
    const mini = mkMini({
      postNote: () => { n += 1; return n === 1 ? Promise.reject({ errMsg: 'x' }) : Promise.resolve({}); },
      writeTempFile: () => Promise.resolve({ filePath: '/tmp/x.webm' }),
      saveFile: () => Promise.reject({ errMsg: 'saveFile:fail' }),
    });
    const r = await I.postWithDataUri(mini, DATA_URI, size, { ships: 1 }, rec);
    const lastUrl = mini.calls[mini.calls.length - 1].url;
    return r.ok === true && lastUrl === '/tmp/x.webm';
  });

  await check('⭐ 两条路都失败时，两种真实错误都带回去（不然无法定位）', async () => {
    const mini = mkMini({
      postNote: () => Promise.reject({ errMsg: 'postNote:fail 体积超限' }),
      writeTempFile: () => Promise.resolve({ filePath: '/tmp/x.webm' }),
    });
    const r = await I.postWithDataUri(mini, DATA_URI, size, { ships: 1 }, rec);
    return r.ok === false && r.code === 'POST_NOTE_FAILED' &&
      String(r.message).indexOf('体积超限') !== -1 &&
      String(r.firstError).indexOf('体积超限') !== -1 && r.bytes === 3000;
  });

  await check('writeTempFile 抛错时错误码是 WRITE_TEMP_FAILED', async () => {
    const mini = mkMini({
      postNote: () => Promise.reject({ errMsg: 'x' }),
      writeTempFile: () => Promise.reject({ errMsg: 'writeTempFile:fail' }),
    });
    const r = await I.postWithDataUri(mini, DATA_URI, size, { ships: 1 }, rec);
    return r.ok === false && r.code === 'WRITE_TEMP_FAILED' && r.stage === 'writeTempFile';
  });

  await check('msgOf 优先取 errMsg，其次 errCode，最后 message', () => {
    return I.msgOf({ errMsg: 'A', message: 'B' }) === 'A' &&
      I.msgOf({ errCode: 9001, message: 'B' }) === '9001' &&
      I.msgOf({ message: 'C' }) === 'C';
  });
}

// ================================================================ 2. 显示策略真值表

/**
 * 在无浏览器环境里加载 game/js/main.js，只为了拿到它导出的策略函数。
 *
 * main.js 开头检查 window.Siren，缺失时直接 return，所以先备一个最小 api 桩，
 * 保证函数定义与末尾的导出能执行到。启动路径（renderState / resize / loadImage）
 * 注定会在这种桩里抛错，与策略函数无关，由调用方吞掉。
 */
function makeMainSandbox() {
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
  // 但那与策略函数无关——策略函数与导出都发生在启动之前。
  // 所以这里明确吞掉启动异常，只要求策略函数可用。
  try {
    vm.runInContext(main, sandbox, { filename: 'main.js' });
  } catch (e) {
    console.log('    （已忽略 main.js 启动路径的异常，与策略无关：' + e.constructor.name + '）');
  }
  return sandbox;
}

console.log('');
console.log('[2] replayButtonState 真值表（纯策略，无需浏览器）');
{
  const api = makeMainSandbox().window.__sirenShareReplay;
  await check('main.js 暴露了 replayButtonState 供策略测试', () => !!api && typeof api.replayButtonState === 'function');

  const state = api.replayButtonState;

  // 正常路径：结算页 + 有录音 + 未播放 → 显示且可点
  await check('结算页 + 有录音 + 未播放 → 显示、可点、文案正常', () => {
    const r = state(true, true, false);
    return r.shown === true && r.usable === true && r.label === '再听一遍我的录音';
  });
  // 播放中 → 仍显示但禁用，文案改为正在播放
  await check('播放中 → 仍显示但禁用，文案变「正在播放…」', () => {
    const r = state(true, true, true);
    return r.shown === true && r.usable === false && r.label === '正在播放…';
  });
  // ⭐ 兜底模式：没有录音 → 必须隐藏（这是 hasRecording 存在的理由）
  await check('⭐ 兜底模式（无录音）→ 隐藏（前端不能自己推断）', () => {
    const r = state(true, false, false);
    return r.shown === false && r.usable === false;
  });
  // 不在结算页 → 隐藏
  await check('不在结算页 → 隐藏', () => state(false, true, false).shown === false);
  await check('不在结算页 + 无录音 → 隐藏', () => state(false, false, false).shown === false);
  // 边界：绝不出现「显示但不可用且不在播放」的死按钮
  await check('不存在「显示了却点不动」的死按钮（非播放态一律可用）', () => {
    return [[true, true], [true, false], [false, true], [false, false]].every(([onResult, has]) => {
      const r = state(onResult, has, false);
      return r.shown === false || r.usable === true;
    });
  });
}

// ================================================================ 2b. 发布按钮策略

console.log('');
console.log('[2b] publishButtonState 真值表（结算页「把录音发布笔记」）');
{
  // 复用上一节搭好的 sandbox：__sirenShareReplay 上同时导出了 publishButtonState
  const sandbox = makeMainSandbox();
  const api = sandbox.window.__sirenShareReplay;
  await check('main.js 暴露了 publishButtonState 供策略测试',
    () => !!api && typeof api.publishButtonState === 'function');

  const pub = api.publishButtonState;

  await check('结算页 + 有录音 + 可录制 → 显示、可点', () => {
    const r = pub(true, true, true, '');
    return r.shown === true && r.usable === true && r.label === '把录音发布笔记';
  });
  // ⭐ 用户明确要求：按钮上不要"（需在小红书里打开）"这类括号补充说明。
  //    这里断言的是**函数真正返回的文案**，不是扫源码——注释里会提到那个写法（防回归），
  //    扫源码会被自己的注释误伤（这个坑本项目踩过三次）。
  await check('⭐ 按钮文案不含括号补充说明（需在小红书里打开）', () => {
    const labels = ['', 'recording', 'uploading', 'done', 'failed']
      .map((p) => pub(true, true, true, p).label);
    return labels.every((l) => l.indexOf('（') === -1 && l.indexOf('(') === -1);
  });
  await check('⭐ 任何输入组合下文案都不会冒出环境提示', () => {
    const out = [];
    for (const onResult of [true, false]) {
      for (const has of [true, false]) {
        for (const can of [true, false]) {
          for (const p of ['', 'recording', 'uploading', 'done', 'failed']) {
            out.push(pub(onResult, has, can, p).label);
          }
        }
      }
    }
    // 只允许这五种文案
    const allowed = ['把录音发布笔记', '正在录制…', '正在发布…', '已发布'];
    return out.every((l) => allowed.indexOf(l) !== -1);
  });
  await check('文案就是「把录音发布笔记」，不随环境变化', () => {
    return pub(true, true, true, '').label === '把录音发布笔记' &&
      pub(true, true, true, 'failed').label === '把录音发布笔记';
  });
  await check('录制中 → 显示但禁用，文案「正在录制…」', () => {
    const r = pub(true, true, true, 'recording');
    return r.shown === true && r.usable === false && r.label === '正在录制…';
  });
  await check('发布中 → 显示但禁用，文案「正在发布…」', () => {
    const r = pub(true, true, true, 'uploading');
    return r.shown === true && r.usable === false && r.label === '正在发布…';
  });
  await check('已发布 → 禁用，文案「已发布」（防重复提交）', () => {
    const r = pub(true, true, true, 'done');
    return r.shown === true && r.usable === false && r.label === '已发布';
  });
  await check('失败 → 回到可点（允许重试）', () => {
    const r = pub(true, true, true, 'failed');
    return r.shown === true && r.usable === true;
  });
  await check('⭐ 兜底模式（无录音）→ 隐藏', () => pub(true, false, true, '').shown === false);
  await check('设备不支持录制 → 隐藏（宁可不显示，也不给一个必然失败的按钮）',
    () => pub(true, true, false, '').shown === false);
  await check('不在结算页 → 隐藏', () => pub(false, true, true, '').shown === false);
  await check('不存在「显示了却点不动」的死按钮（非进行中一律可用）', () => {
    return ['', 'failed'].every((p) => {
      const r = pub(true, true, true, p);
      return r.shown === false || r.usable === true;
    });
  });
}

// ================================================================ 2c. 不许静默失败

console.log('');
console.log('[2c] 点击后不许「没反应」（真实缺陷的回归钉）');
{
  const api = makeMainSandbox().window.__sirenShareReplay;

  // 背景：第一版 publishNote 里有三个裸 `return`，玩家点了按钮什么都不会发生——
  // 既没有提示也不知道是坏了还是在忙。用户反馈就是「点把录音发笔记没反应」。
  const body = (() => {
    const s = main.indexOf('function publishNote');
    const e = main.indexOf('function scheduleRecordingTick');
    return main.slice(s, e > s ? e : s + 4000);
  })();

  /**
   * 收集所有"没有先给玩家交代"的裸 return。
   *
   * ⚠️ 必须同时覆盖两种写法，否则会漏检：
   *    · 独占一行：`      return;`           ← 本代码风格
   *    · 与 if 同行：`if (!x) return;`
   *    第一版正则只匹配前者，注入后一种写法时判定完全不报——断言形同虚设。
   */
  function unannouncedReturns() {
    const lines = body.split(String.fromCharCode(10));
    const offenders = [];
    lines.forEach((l, i) => {
      // 该行是否包含一个"值无关"的 return（return 或 return;），且不是 return xxx;
      if (!/\breturn\s*;?\s*$/.test(l)) return;
      if (/\breturn\s+[^\s;]/.test(l)) return;   // return xxx; 不是裸 return
      const recent = lines.slice(Math.max(0, i - 4), i).join(' ');
      if (recent.indexOf('publishFailed(') === -1) {
        offenders.push('L' + (i + 1) + ': ' + l.trim());
      }
    });
    return offenders;
  }

  await check('⭐ publishNote 里每个裸 return 前面都必须先给玩家交代（publishFailed）',
    () => {
      const offenders = unannouncedReturns();
      if (offenders.length) console.log('        未交代的分支：' + offenders.join(' | '));
      return offenders.length === 0;
    });
  // ⚠️ 这条断言必须"能失败"。第一版写成「body 里同时出现过 return; 和 publishFailed(」——
  //    两者本来就有，注入一个裸 return 也照样通过，属于空转断言。
  //    现在改为直接数**没有交代的 return 条数**，注入后必然 > 0。
  await check('⭐ 无交代的裸 return 数量必须为 0（注入一个就会红）',
    () => unannouncedReturns().length === 0);
  await check('这条断言本身有效：能识别出人造的静默 return', () => {
    // 自检：拿人造代码喂给同一条判定逻辑，必须报出问题、且不能误报正确写法。
    // ⚠️ 两点都踩过：
    //   1. 用真换行拼字符串——写成 '\n' 在源文件里是**字面反斜杠+n**，split 不出来。
    //   2. 只匹配独占一行的 return → `if (x) return;` 这种单行写法完全漏检。
    const NL = String.fromCharCode(10);
    const judge = (src) => {
      const lines = src.split(NL);
      return lines.filter((l, i) => {
        if (!/\breturn\s*;?\s*$/.test(l)) return false;
        if (/\breturn\s+[^\s;]/.test(l)) return false;
        const recent = lines.slice(Math.max(0, i - 4), i).join(' ');
        return recent.indexOf('publishFailed(') === -1;
      }).length;
    };
    const inline = ['function publishNote() {', '    if (!lastReplay) return;', '}'].join(NL);
    const alone = ['function publishNote() {', '    if (!lastReplay) {', '      return;', '    }', '}'].join(NL);
    const good = ['function publishNote() {', '    if (!lastReplay) {',
      "      publishFailed('NOT_READY');", '      return;', '    }', '}'].join(NL);
    const valued = ['function publishNote() {', '    if (!lastReplay) return false;', '}'].join(NL);
    return judge(inline) === 1 && judge(alone) === 1 && judge(good) === 0 && judge(valued) === 0;
  });
  await check('publishFailed 会同时写界面文案 + console.warn（便于真机排查）', () => {
    return /function publishFailed\(code\)[\s\S]{0,600}console\.warn/.test(main);
  });
  await check('失败原因常驻显示（不只靠 3.3 秒的 toast）', () => {
    return main.indexOf("el['publish-msg']") !== -1 &&
      html.indexOf('id="publish-msg"') !== -1 &&
      css.indexOf('.result-audio-msg') !== -1;
  });
  await check('失败文案覆盖所有已知中止码', () => {
    const fn = api.publishFailureText;
    const codes = ['TOO_LARGE', 'NO_BRIDGE', 'NOT_READY', 'NO_MODULE', 'BUSY',
      'NO_SUPPORTED_MIME', 'NO_CAPTURE_STREAM', 'NO_MEDIA_RECORDER', 'UNEXPECTED'];
    return codes.every((c) => {
      const t = fn({ code: c });
      return typeof t === 'string' && t.length > 0;
    });
  });
  await check('失败文案里不含诊断话术（不评价演唱）', () => {
    const fn = api.publishFailureText;
    const banned = ['跑调', '音准', '节奏分', '唱得'];
    const all = ['TOO_LARGE', 'NO_BRIDGE', 'NOT_READY', 'NO_MODULE', 'BUSY', 'UNEXPECTED']
      .map((c) => fn({ code: c })).join(' ');
    return !banned.some((w) => all.indexOf(w) !== -1);
  });
  // ⭐ 真机反馈「发布没成功」时，必须能看出挂在哪一步、平台原话是什么
  await check('⭐ 失败文案带上技术码与平台原始 errMsg（真机截图即可定位）', () => {
    const t = api.publishFailureText({ code: 'POST_NOTE_FAILED', message: 'postNote:fail 体积超限' });
    return t.indexOf('postNote:fail') !== -1 && t.indexOf('POST_NOTE_FAILED') !== -1;
  });
  await check('不同失败原因给出不同文案（不再是一句话糊到底）', () => {
    const fn = api.publishFailureText;
    const set = new Set([
      fn({ code: 'TOO_LARGE' }),
      fn({ code: 'WRITE_TEMP_FAILED', message: 'a' }),
      fn({ code: 'POST_NOTE_FAILED', message: 'b' }),
      fn({ code: 'NO_BRIDGE' }),
    ]);
    return set.size === 4;
  });
  await check('detail 会被截断，不会撑破界面', () => {
    const t = api.publishFailureText({ code: 'X', message: 'z'.repeat(500) });
    return t.length < 120;
  });
}

// ================================================================ 4. 1.7.0 合规回归钉

console.log('');
console.log('[4] 1.7.0 规范回归钉');
{
  // 来源：minitool-zip-builder 1.7.0 的 cross-platform-h5.md §3/§6。
  // ⚠️ PC 模拟器不产生真实 env()，而是注入 --safe-area-inset-* 变量模拟安全区；
  //    只写 env() 的后果是模拟器上安全区完全不生效（PC 预览贴边），
  //    而模拟器正是提审前必须过的第一道验证环境。
  // 解析出所有规则块（跳过注释），供下面的断言做真正的结构判定。
  // ⚠️ 不能只做字符串包含判断：把变量**注释掉**之后字符串仍然存在，
  //    断言会照样通过（第一版就是这么空转的）。
  const cssRules = (() => {
    const noComment = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const out = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(noComment))) out.push({ sel: m[1].trim(), body: m[2] });
    return out;
  })();
  const rootVars = (() => {
    const root = cssRules.filter((r) => r.sel === ':root');
    return root.map((r) => r.body).join(';');
  })();
  /** 该属性是否在生效规则里被声明过（只看未注释的规则块） */
  const declared = (prop) => cssRules.some((r) => new RegExp('(?:^|[;{]\\s*)' + prop + '\\s*:').test(r.body));

  const vars = ['top', 'bottom', 'left', 'right'];
  await check('⭐ :root 真的声明了四个 --safe-area-inset-*（不是只出现在注释里）', () => {
    return vars.every((v) => new RegExp('--safe-area-inset-' + v + '\\s*:').test(rootVars));
  });
  await check('⭐ 每个 env(safe-area-*) 都包在 var(--safe-area-inset-*, …) 里', () => {
    const uses = cssRules.reduce((n, r) => n + (r.body.match(/env\(safe-area/g) || []).length, 0);
    const wrapped = cssRules.reduce((n, r) => n + (r.body.match(/var\(--safe-area-inset/g) || []).length, 0);
    if (uses !== wrapped) console.log('        env( ' + uses + ' 次 vs var(--safe-area-inset ' + wrapped + ' 次');
    return uses > 0 && uses === wrapped;
  });
  await check('安全区写法配合 viewport-fit=cover', () => html.indexOf('viewport-fit=cover') !== -1);
  await check('⭐ 含 max()/clamp() 的安全区声明都保留了旧值在前的兜底（Chrome 61 可解析）', () => {
    // 对每条含 safe-area 的声明，要求同一规则里此前有一条同属性的、不含 max()/clamp() 的声明
    const offenders = [];
    for (const r of cssRules) {
      const decls = r.body.split(';').map((s) => s.trim()).filter(Boolean);
      decls.forEach((d, i) => {
        if (d.indexOf('safe-area') === -1) return;
        if (!/\b(?:max|min|clamp)\(/.test(d)) return;
        const prop = d.slice(0, d.indexOf(':')).trim();
        const hasPlainBefore = decls.slice(0, i).some((p) =>
          p.slice(0, p.indexOf(':')).trim() === prop && !/\b(?:max|min|clamp)\(/.test(p));
        if (!hasPlainBefore) offenders.push(r.sel.slice(0, 40) + ' { ' + d.slice(0, 60) + ' }');
      });
    }
    if (offenders.length) console.log('        缺兜底：' + offenders.join(' | '));
    return offenders.length === 0;
  });
  await check('JS 不超出 ES2017（1.7.0 基线仍是 Chrome 61）', () => {
    const all = main + read('game/js/share-video.js') + read('game/js/core/index.js');
    const code = all
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
    return code.indexOf('?.') === -1 && code.indexOf('??') === -1 && code.indexOf('globalThis') === -1;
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
console.log('结算页录音按钮 / 评级文字 / 录像发笔记 / 1.7.0 合规 验证通过');
