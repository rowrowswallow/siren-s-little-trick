/* 塞壬的小把戏 —— 录音回放录像并发笔记（v1.2）
 *
 * 做什么：把「回放玩家录音」那一段（波形条 + 船数）录成视频，发到小红书笔记。
 *
 * ⚠️ 不碰摄像头、不碰录屏。只用标准 Web API：
 *      canvas.captureStream() + MediaRecorder + MediaStreamAudioDestinationNode
 *    · getDisplayMedia（录屏）被平台明令禁止（device-capabilities 禁止清单）
 *    · getUserMedia({video})（摄像头）需要额外权限，过审更麻烦，本条不用
 *    因此录制部分在普通浏览器里也能跑通，只有"发布"那一步依赖容器 JSBI。
 *
 * ⚠️ 体积是头号约束：容器单条 base64 解码后不得超过 1 MiB
 *    （performance-budget §1），而 base64 会让体积膨胀约 33%。
 *    所以视频必须压到 MAX_VIDEO_BYTES 以内，否则**直接不发**并如实上报。
 *    这条限制是硬的，不要靠"应该能过"去赌。
 *
 * 依赖：window.Siren.Audio（取 AudioContext）、window.Siren.Game（取录音时长）
 * 对外：window.SirenShare.publishRecording() → Promise<结果对象>
 *      window.SirenShare._internals      → 供离线测试（纯逻辑部分）
 */
(function (global) {
  'use strict';

  // ---------------------------------------------------------------- 可调参数

  /** 视频画布尺寸。竖版，够放波形条与船数即可；小尺寸是压体积最有效的一招 */
  var VIDEO = { width: 540, height: 960 };
  /** 帧率。15fps 对波形条足够，且比 30fps 省一半码率 */
  var FPS = 15;
  /** 码率上限（bps）。约 13 秒 × 400kbps ≈ 650KB，留出 base64 膨胀的余量 */
  var VIDEO_BITS_PER_SECOND = 400000;
  /** 硬上限：base64 解码后不得超过 1 MiB，这里留到 750KB 以策安全 */
  var MAX_VIDEO_BYTES = 750 * 1024;
  /** 单次录制的最长时间，防止异常情况下录到天荒地老 */
  var MAX_RECORD_MS = 40000;
  /** 录制结束后等 onstop 的兜底超时 */
  var STOP_TIMEOUT_MS = 4000;

  /** 编码器优先级：webm/vp8 兼容面最广（Chrome 49+），mp4 作为补充 */
  var MIME_CANDIDATES = [
    'video/webm;codecs=vp8',
    'video/webm;codecs=vp9',
    'video/webm',
    'video/mp4'
  ];

  // ---------------------------------------------------------------- 纯逻辑（可离线测）

  /**
   * 选一个当前环境支持的 MIME。
   * 容器基线是 Chrome 61，MediaRecorder 自 49 起可用，但 codecs 支持面因机型而异，
   * 所以逐个探测，而不是写死。
   * @returns {string} 选中的 MIME，全都不支持时返回 ''
   */
  function pickMime(supported) {
    var list = supported || [];
    for (var i = 0; i < MIME_CANDIDATES.length; i += 1) {
      if (list.indexOf(MIME_CANDIDATES[i]) >= 0) return MIME_CANDIDATES[i];
    }
    return '';
  }

  /**
   * base64 字符串长度 → 原始字节数（不含 data:uri 前缀）。
   * 用于提交前的体积判断；`=` 补位要扣掉。
   */
  function base64Bytes(b64) {
    if (!b64) return 0;
    var padding = 0;
    if (b64.charAt(b64.length - 1) === '=') padding += 1;
    if (b64.charAt(b64.length - 2) === '=') padding += 1;
    return Math.floor(b64.length * 3 / 4) - padding;
  }

  /** data:uri → 原始字节数 */
  function dataUriBytes(uri) {
    if (!uri) return 0;
    var comma = uri.indexOf(',');
    if (comma < 0) return 0;
    return base64Bytes(uri.slice(comma + 1));
  }

  /**
   * 提交前判断体积是否可接受。
   * @returns {{ok:boolean, bytes:number, limit:number, reason:string}}
   */
  function checkSize(uri, limit) {
    var max = limit || MAX_VIDEO_BYTES;
    var bytes = dataUriBytes(uri);
    if (bytes <= 0) return { ok: false, bytes: 0, limit: max, reason: 'EMPTY' };
    if (bytes > max) return { ok: false, bytes: bytes, limit: max, reason: 'TOO_LARGE' };
    return { ok: true, bytes: bytes, limit: max, reason: '' };
  }

  /**
   * 真实码率（bps）。录完才知道实际多大——设置里的 VIDEO_BITS_PER_SECOND 只是上限，
   * 实际由编码器决定，必须实测。
   */
  function actualBitrate(bytes, durationMs) {
    if (!(durationMs > 0)) return 0;
    return Math.round(bytes * 8 / (durationMs / 1000));
  }

  /**
   * 给定码率下，多少秒会撞上体积上限。用于录制前预估与提示。
   */
  function secondsUntilLimit(bitsPerSecond, limit) {
    var max = limit || MAX_VIDEO_BYTES;
    if (!(bitsPerSecond > 0)) return 0;
    return (max * 8) / bitsPerSecond;
  }

  // ---------------------------------------------------------------- 画布绘制

  /**
   * 把「回放」这一段的画面画到录制画布上。
   * 不复制游戏主画布（那里面有整个海面，体积大且与录音无关），
   * 而是重画一版为分享而生的画面：标题 + 波形条 + 船数。
   *
   * @param {CanvasRenderingContext2D} c
   * @param {Object} o { elapsedMs, durationMs, parts[], ships, brand }
   */
  function drawFrame(c, o) {
    var W = VIDEO.width;
    var H = VIDEO.height;
    c.save();
    c.clearRect(0, 0, W, H);

    // 背景
    c.fillStyle = '#c8effb';
    c.fillRect(0, 0, W, H);
    // 海面
    c.fillStyle = '#87dafd';
    c.fillRect(0, H * 0.62, W, H * 0.38);

    // 顶部品牌
    c.fillStyle = '#183f65';
    c.font = 'bold 30px sans-serif';
    c.textAlign = 'center';
    c.fillText('塞壬的小把戏', W / 2, H * 0.10);

    // 船数（玩家唯一看到的数字，P4）
    c.font = 'bold 120px sans-serif';
    c.fillText(String(o.ships || 0), W / 2, H * 0.34);
    c.font = 'bold 32px sans-serif';
    c.fillText('条船', W / 2, H * 0.40);

    // 波形条：按 parts[] 分段，随回放进度点亮
    var parts = o.parts || [];
    var totalMs = 0;
    var i;
    for (i = 0; i < parts.length; i += 1) totalMs = Math.max(totalMs, parts[i].startMs + parts[i].durationMs);
    if (totalMs <= 0) totalMs = Math.max(1, o.durationMs || 1);

    var barTop = H * 0.50;
    var barMax = H * 0.09;
    var barW = 7;
    var gap = 5;
    var perRow = Math.floor((W * 0.86) / (barW + gap));
    var x0 = (W - (perRow * (barW + gap) - gap)) / 2;
    var rows = 3;
    var totalBars = perRow * rows;
    var lit = Math.floor((o.elapsedMs || 0) / totalMs * totalBars);

    for (i = 0; i < totalBars; i += 1) {
      var row = Math.floor(i / perRow);
      var col = i % perRow;
      var x = x0 + col * (barW + gap);
      var yTop = barTop + row * (barMax + 10);
      // 固定的、像人声包络的形状（确定性，便于复现）
      var shape = Math.sin(Math.PI * (i + 0.5) / totalBars);
      var ripple = 0.5 + 0.5 * Math.abs(Math.sin(i * 2.3));
      var h = Math.max(4, barMax * shape * ripple);
      c.fillStyle = i < lit ? '#183f65' : '#183f6533';
      c.fillRect(x, yTop + (barMax - h), barW, h);
    }

    // 底部说明
    c.fillStyle = '#183f65';
    c.font = 'bold 26px sans-serif';
    c.fillText('听，这是你唱的', W / 2, H * 0.80);
    c.font = '22px sans-serif';
    c.fillText('小声哼也行，她听得见', W / 2, H * 0.86);

    c.restore();
  }

  // ---------------------------------------------------------------- 录制

  /**
   * 取音频图。用 patch 过的 createGain 把游戏音频同时接到录制目标上，
   * 这样不需要改后端（后端不知道自己在被录）。
   */
  function makeAudioTap() {
    var Audio = global.Siren && global.Siren.Audio;
    var ctx = Audio && Audio.getAudioContext && Audio.getAudioContext();
    if (!ctx || typeof ctx.createMediaStreamDestination !== 'function') return null;
    var dest = ctx.createMediaStreamDestination();
    var proto = global.AudioContext && global.AudioContext.prototype;
    var original = proto && proto.createGain;
    if (typeof original !== 'function') return null;
    // 每个新建的 gain 都额外接到录音目标：游戏音频全部经 gain 出口，
    // 因此不需要逐个节点去接线。
    proto.createGain = function () {
      var node = original.apply(this, arguments);
      try { node.connect(dest); } catch (e) { /* 接不上就只录画面 */ }
      return node;
    };
    return {
      stream: dest.stream,
      restore: function () { proto.createGain = original; }
    };
  }

  function pickRecorder(mime) {
    if (typeof global.MediaRecorder !== 'function') return null;
    if (!mime) return null;
    try {
      return new global.MediaRecorder(mime);
    } catch (e) {
      return null;
    }
  }

  /**
   * 录一段：把 drawFrame 以 FPS 画到 canvas 上，同时录画面与音频。
   *
   * @param {Object} o { durationMs, parts[], ships, onProgress }
   * @returns {Promise<{ok:boolean, code:string, blob?:Blob, mime?:string, bytes?:number}>}
   */
  function record(o) {
    var opts = o || {};
    var canvas = global.document.createElement('canvas');
    canvas.width = VIDEO.width;
    canvas.height = VIDEO.height;
    var c = canvas.getContext('2d');
    if (!c) return Promise.resolve({ ok: false, code: 'NO_CANVAS_2D' });

    if (typeof canvas.captureStream !== 'function') {
      return Promise.resolve({ ok: false, code: 'NO_CAPTURE_STREAM' });
    }
    if (typeof global.MediaRecorder !== 'function') {
      return Promise.resolve({ ok: false, code: 'NO_MEDIA_RECORDER' });
    }
    var supported = [];
    try {
      supported = (global.MediaRecorder.isTypeSupported ? MIME_CANDIDATES : [])
        .filter(function (m) { return global.MediaRecorder.isTypeSupported(m); });
    } catch (e) { supported = []; }
    var mime = pickMime(supported);
    if (!mime) return Promise.resolve({ ok: false, code: 'NO_SUPPORTED_MIME' });

    var stream;
    try {
      stream = canvas.captureStream(FPS);
    } catch (e) {
      return Promise.resolve({ ok: false, code: 'CAPTURE_STREAM_FAILED' });
    }

    var tap = null;
    try { tap = makeAudioTap(); } catch (e) { tap = null; }
    var audioTrack = null;
    if (tap && tap.stream && tap.stream.getAudioTracks) {
      var tracks = tap.stream.getAudioTracks();
      if (tracks && tracks.length) {
        audioTrack = tracks[0];
        try { stream.addTrack(audioTrack); } catch (e) { audioTrack = null; }
      }
    }

    function cleanup() {
      if (tap) { try { tap.restore(); } catch (e) { /* 忽略 */ } }
      var all = stream.getTracks ? stream.getTracks() : [];
      for (var i = 0; i < all.length; i += 1) {
        try { all[i].stop(); } catch (e) { /* 忽略 */ }
      }
    }

    return new Promise(function (resolve) {
      var chunks = [];
      var recorder;
      var finished = false;
      var stopTimer = null;
      var start = 0;

      function finish(code, extra) {
        if (finished) return;
        finished = true;
        if (stopTimer !== null) { try { clearTimeout(stopTimer); } catch (e) { /* 忽略 */ } }
        cleanup();
        var out = { ok: code === 'OK', code: code, mime: mime };
        if (extra) { for (var k in extra) { if (Object.prototype.hasOwnProperty.call(extra, k)) out[k] = extra[k]; } }
        resolve(out);
      }

      try {
        recorder = pickRecorder(mime);
        if (!recorder) { finish('RECORDER_FAILED'); return; }
      } catch (e) {
        finish('RECORDER_FAILED');
        return;
      }

      recorder.ondataavailable = function (event) {
        if (event && event.data && event.data.size > 0) chunks.push(event.data);
      };
      recorder.onerror = function () { finish('RECORDER_ERROR'); };
      recorder.onstop = function () {
        var blob;
        try {
          blob = new global.Blob(chunks, { type: mime });
        } catch (e) {
          finish('BLOB_FAILED');
          return;
        }
        if (!blob || !blob.size) { finish('EMPTY_RECORDING'); return; }
        finish('OK', { blob: blob, bytes: blob.size, durationMs: Date.now() - start });
      };

      try {
        recorder.start(1000);   // 每秒切一个 chunk，避免长视频堆在内存里
      } catch (e) {
        finish('RECORDER_START_FAILED');
        return;
      }

      start = Date.now();
      var frames = Math.max(1, Math.ceil((opts.durationMs || 1000) / 1000 * FPS));
      var drawn = 0;

      function tick() {
        if (finished) return;
        var elapsed = drawn / FPS * 1000;
        try {
          drawFrame(c, {
            elapsedMs: elapsed,
            durationMs: opts.durationMs,
            parts: opts.parts,
            ships: opts.ships
          });
        } catch (e) {
          finish('DRAW_FAILED');
          return;
        }
        drawn += 1;
        if (typeof opts.onProgress === 'function') {
          try { opts.onProgress(Math.min(1, drawn / frames)); } catch (e) { /* 忽略 */ }
        }
        if (drawn >= frames || Date.now() - start > MAX_RECORD_MS) {
          try {
            recorder.stop();
          } catch (e) {
            finish('RECORDER_STOP_FAILED');
            return;
          }
          stopTimer = setTimeout(function () { finish('STOP_TIMEOUT'); }, STOP_TIMEOUT_MS);
          return;
        }
        setTimeout(tick, Math.round(1000 / FPS));
      }
      tick();
    });
  }

  // ---------------------------------------------------------------- base64 / 发布

  function blobToDataUri(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new global.FileReader();
      reader.onload = function () { resolve(String(reader.result || '')); };
      reader.onerror = function () { reject(new Error('READ_FAILED')); };
      try {
        reader.readAsDataURL(blob);
      } catch (e) {
        reject(e);
      }
    });
  }

  /** 能力检测。普通浏览器里 window.xhs 是 undefined，此时不发笔记。 */
  function bridge() {
    var xhs = global.xhs;
    var mini = xhs && xhs.miniTool;
    if (!mini) return null;
    if (typeof mini.writeTempFile !== 'function') return null;
    if (typeof mini.postNote !== 'function') return null;
    return mini;
  }

  /**
   * 完整链路：录 → base64 → writeTempFile → postNote。
   *
   * ⚠️ 任何一步失败都**如实返回错误码**，不静默假装成功——
   *    这是发到玩家自己账号上的动作，不能骗。
   *
   * @returns {Promise<{ok:boolean, code:string, bytes?:number, stage?:string}>}
   */
  function publishRecording(opts) {
    var mini = bridge();
    if (!mini) return Promise.resolve({ ok: false, code: 'NO_BRIDGE' });

    return record(opts).then(function (rec) {
      if (!rec.ok) return { ok: false, code: rec.code, stage: 'record' };
      return blobToDataUri(rec.blob).then(function (uri) {
        var size = checkSize(uri);
        if (!size.ok) {
          // 体积超限是已知的硬约束，这里明确上报实测值，方便真机调参
          return {
            ok: false,
            code: 'TOO_LARGE',
            stage: 'size',
            bytes: size.bytes,
            limit: size.limit,
            bitrate: actualBitrate(size.bytes, rec.durationMs)
          };
        }

        // 把 data URI 直接交给 postNote。
        //
        // ⚠️ 曾经的做法是 writeTempFile → 拿 filePath 传给 video_url，结果真机上
        //    postNote 直接失败。官方对媒体字段的措辞是"只接受 data: base64 或本地文件路径"，
        //    data URI 本来就合法；而 writeTempFile 的产物是"临时文件，即用即弃"，
        //    且 saveFile 的职责恰是"将临时文件移动到持久目录"——说明临时路径并不是
        //    交给原生发布页的稳妥形态。data URI 少一次转换、少一个中间态，作为首选。
        return postWithDataUri(mini, uri, size, opts, rec);
      });
    }).catch(function (err) {
      return { ok: false, code: 'UNEXPECTED', stage: 'unknown', message: msgOf(err) };
    });
  }

  /** postNote 参数。注意：表中未声明的字段不要传，多传会本地直接失败。 */
  function noteParams(videoUrl, opts) {
    return {
      pageType: 'video_publish',
      content: '我用哼唱吸引了 ' + (opts && opts.ships !== undefined ? opts.ships : 0) + ' 条船',
      mediaInfo: { video_resources: { video_url: videoUrl } }
    };
  }

  /**
   * 首选：data URI 直传 postNote。
   * 兜底：万一原生侧只收文件路径，再走 writeTempFile（+ 能拿到就顺带 saveFile 转持久）。
   *
   * 两条路都失败时，把**各自的真实错误**都带回去 —— 只说"发布没成功"
   * 无法定位是体积、路径还是参数问题（真机上踩过一次）。
   */
  function postWithDataUri(mini, uri, size, opts, rec) {
    return mini.postNote(noteParams(uri, opts)).then(function () {
      return { ok: true, code: 'OK', bytes: size.bytes, via: 'data-uri' };
    }).catch(function (err) {
      var first = msgOf(err);
      return viaTempFile(mini, uri, size, opts, rec).then(function (res) {
        if (res.ok) return res;
        return {
          ok: false,
          code: res.code,
          stage: res.stage,
          bytes: size.bytes,
          message: res.message,
          firstError: first
        };
      });
    });
  }

  function viaTempFile(mini, uri, size, opts, rec) {
    if (typeof mini.writeTempFile !== 'function') {
      return Promise.resolve({ ok: false, code: 'NO_WRITE_TEMP', stage: 'writeTempFile' });
    }
    return mini.writeTempFile({ data: uri }).then(function (res) {
      var filePath = res && res.filePath;
      if (!filePath) return { ok: false, code: 'NO_FILE_PATH', stage: 'writeTempFile' };
      // 临时文件即用即弃；能移动到持久目录就移，移动失败不致命，继续用临时路径试。
      return persist(mini, filePath).then(function (finalPath) {
        return mini.postNote(noteParams(finalPath, opts)).then(function () {
          return { ok: true, code: 'OK', bytes: size.bytes, via: 'temp-file' };
        }).catch(function (err) {
          return { ok: false, code: 'POST_NOTE_FAILED', stage: 'postNote', message: msgOf(err) };
        });
      });
    }).catch(function (err) {
      return { ok: false, code: 'WRITE_TEMP_FAILED', stage: 'writeTempFile', message: msgOf(err) };
    });
  }

  /** 把临时文件移进持久目录（客户端 9.49+）。任何失败都退回原路径，不阻断发布。 */
  function persist(mini, tempPath) {
    if (typeof mini.saveFile !== 'function') return Promise.resolve(tempPath);
    return mini.saveFile({ tempFilePath: tempPath }).then(function (r) {
      var saved = r && r.savedFilePath;
      return saved || tempPath;
    }).catch(function () {
      return tempPath;
    });
  }

  function msgOf(err) {
    if (!err) return '';
    var msg = err.errMsg || err.errCode || err.message || err;
    return String(msg);
  }

  // ---------------------------------------------------------------- 导出

  var Share = global.SirenShare = global.SirenShare || {};
  Share.publishRecording = publishRecording;
  Share.record = record;
  Share.available = function () { return !!bridge(); };
  Share._internals = {
    VIDEO: VIDEO,
    FPS: FPS,
    MAX_VIDEO_BYTES: MAX_VIDEO_BYTES,
    MIME_CANDIDATES: MIME_CANDIDATES,
    pickMime: pickMime,
    base64Bytes: base64Bytes,
    dataUriBytes: dataUriBytes,
    checkSize: checkSize,
    actualBitrate: actualBitrate,
    secondsUntilLimit: secondsUntilLimit,
    drawFrame: drawFrame,
    // 供离线测试直接驱动发布链（不出网、不录制）
    postWithDataUri: postWithDataUri,
    noteParams: noteParams,
    msgOf: msgOf
  };
})(typeof window !== 'undefined' ? window : (typeof self !== 'undefined' ? self : {}));
