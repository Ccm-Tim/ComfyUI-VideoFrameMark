/**
 * VideoFramePlayer —— 纯 UI 视频帧级播放器组件
 * 不依赖 ComfyUI 前端框架，可独立实例化与测试。
 *
 * 功能：
 *  - 帧级播放条：显示「帧 X / 共 N 帧 · 秒数」，拖动滑块按帧定位
 *  - 指定帧起播：输入帧数，跳转（暂停）或从该帧开始播放
 *  - 记录帧：右上角按钮记录当前帧，下方生成记录行（缩略图 + 帧数可改 + 删除）
 *  - 点击缩略图跳转到对应帧（暂停不播放）
 */

const VFM_CSS = `
.vfm-container { display:flex; flex-direction:column; gap:6px; width:100%; height:100%;
  overflow:hidden; font-size:12px; color:#ddd; box-sizing:border-box; }
.vfm-container * { box-sizing:border-box; }
.vfm-video-wrap { position:relative; width:100%; flex:none; background:#000; border-radius:6px; overflow:hidden; }
.vfm-video { display:block; width:100%; max-height:300px; object-fit:contain; background:#000; }
.vfm-record-btn { position:absolute; top:6px; right:6px; z-index:5;
  background:rgba(20,20,20,.78); color:#ffd54f; border:1px solid #666; border-radius:5px;
  padding:3px 8px; font-size:12px; cursor:pointer; line-height:1.4; white-space:nowrap; }
.vfm-record-btn:hover { background:rgba(60,60,60,.9); border-color:#ffd54f; }
.vfm-frame-badge { position:absolute; top:6px; left:6px; z-index:5;
  background:rgba(20,20,20,.78); color:#9fd3ff; border:1px solid #555; border-radius:5px;
  padding:3px 8px; font-size:12px; pointer-events:none; white-space:nowrap; }
.vfm-controls { display:flex; align-items:center; gap:6px; }
.vfm-btn { background:#2a2a2a; color:#ddd; border:1px solid #555; border-radius:5px;
  padding:3px 10px; font-size:12px; cursor:pointer; white-space:nowrap; }
.vfm-btn:hover { background:#3a3a3a; border-color:#888; }
.vfm-slider { flex:1; min-width:60px; accent-color:#4f9ff5; cursor:pointer; }
.vfm-label { color:#9fd3ff; white-space:nowrap; font-variant-numeric:tabular-nums; }
.vfm-refresh-btn { margin-left:auto; }
.vfm-seek-row { display:flex; align-items:center; gap:6px; }
.vfm-num-input { width:76px; background:#1c1c1c; color:#eee; border:1px solid #555;
  border-radius:5px; padding:3px 6px; font-size:12px; }
.vfm-list-head { color:#aaa; border-top:1px solid #444; padding-top:5px; margin-top:2px; flex:none; }
.vfm-list { display:flex; flex-direction:column; gap:4px; flex:1 1 auto; min-height:30px; overflow-y:auto; }
.vfm-row { display:flex; align-items:center; gap:6px; background:#222;
  border:1px solid #3d3d3d; border-radius:6px; padding:4px; min-height:64px; flex:none; }
.vfm-thumb { width:96px; height:54px; object-fit:contain; background:#000; border-radius:4px;
  cursor:pointer; border:1px solid #555; flex:none; }
.vfm-thumb:hover { border-color:#4f9ff5; }
.vfm-row-info { display:flex; align-items:center; gap:4px; flex:1; min-width:0; }
.vfm-row-total { color:#888; white-space:nowrap; }
.vfm-del { background:transparent; color:#f0716a; border:1px solid #6a3a3a; border-radius:5px;
  padding:2px 8px; cursor:pointer; font-size:12px; flex:none; }
.vfm-del:hover { background:#4a2222; }
.vfm-empty { color:#666; padding:4px 2px; }
`;

let _vfmStyleInjected = false;
function injectStyle() {
  if (_vfmStyleInjected) return;
  _vfmStyleInjected = true;
  const style = document.createElement("style");
  style.textContent = VFM_CSS;
  document.head.appendChild(style);
}

export class VideoFramePlayer {
  /**
   * @param {HTMLElement} container 挂载点
   * @param {object} opts { onChange?: (frames:number[]) => void }
   */
  constructor(container, opts = {}) {
    injectStyle();
    this.opts = opts;
    this.fps = 0;
    this.totalFrames = 0;
    this.videoAspect = 0;      // 高/宽，用于外层计算控件高度
    this.entries = [];        // [{ frame:number, thumb:string|null }]
    this._dragging = false;
    this._wasPlaying = false;
    this._hiddenVideo = null; // 用于改帧后重新截取缩略图，不打扰主播放器
    this._capCache = new Map(); // 截帧结果缓存："src#frame" → dataURL|null
    this._pendingSeek = null; // 拖动滑块时节流的待 seek 帧
    this._seekRaf = 0;
    this._labelRaf = 0;
    this._build(container);
  }

  // ---------------------------------------------------------------- DOM
  _build(container) {
    container.classList.add("vfm-container");
    container.innerHTML = `
      <div class="vfm-video-wrap">
        <video class="vfm-video" preload="auto" playsinline></video>
        <button class="vfm-record-btn" title="记录当前画面所在帧（未加载视频时按「跳转至帧」输入框的帧数添加）">◉ 记录帧</button>
        <div class="vfm-frame-badge">帧 - / - · -</div>
      </div>
      <div class="vfm-controls">
        <button class="vfm-btn vfm-play">▶ 播放</button>
        <input type="range" class="vfm-slider" min="0" max="0" step="1" value="0">
      </div>
      <div class="vfm-controls">
        <span class="vfm-label">未加载视频也可添加记录帧；加载后可按帧拖动播放</span>
        <button class="vfm-btn vfm-refresh-btn" title="在 output 目录中找最近生成的视频，复制到 input 并加载到本节点（与手动上传效果相同）">⟳ 最新输出</button>
      </div>
      <div class="vfm-seek-row">
        <span>跳转至帧</span>
        <input type="number" class="vfm-num-input vfm-seek-input" min="0" step="1" value="0">
        <button class="vfm-btn vfm-seek-btn">定位</button>
        <button class="vfm-btn vfm-seek-play-btn">从该帧播放</button>
      </div>
      <div class="vfm-list-head">记录帧列表（点击缩略图跳转，可改帧数 / 删除）</div>
      <div class="vfm-list"><div class="vfm-empty">暂无记录帧</div></div>
    `;
    const $ = (sel) => container.querySelector(sel);
    this.video = $(".vfm-video");
    this.recordBtn = $(".vfm-record-btn");
    this.badge = $(".vfm-frame-badge");
    this.playBtn = $(".vfm-play");
    this.slider = $(".vfm-slider");
    this.label = $(".vfm-label");
    this.refreshBtn = $(".vfm-refresh-btn");
    this.seekInput = $(".vfm-seek-input");
    this.seekBtn = $(".vfm-seek-btn");
    this.seekPlayBtn = $(".vfm-seek-play-btn");
    this.listEl = $(".vfm-list");

    // 播放 / 暂停
    this.playBtn.addEventListener("click", () => {
      if (this.video.paused) this.video.play(); else this.video.pause();
    });
    this.video.addEventListener("play", () => { this.playBtn.textContent = "⏸ 暂停"; });
    this.video.addEventListener("pause", () => { this.playBtn.textContent = "▶ 播放"; });
    this.video.addEventListener("ended", () => { this.playBtn.textContent = "▶ 播放"; });
    this.video.addEventListener("click", () => {
      if (this.video.paused) this.video.play(); else this.video.pause();
    });

    // 帧级滑块：拖动时实时定位（rAF 节流，避免解码风暴），拖完恢复原播放状态
    this.slider.addEventListener("pointerdown", (e) => {
      this._dragging = true;
      this._wasPlaying = !this.video.paused;
      this.video.pause();
      // 指针捕获：保证在滑块外松手也能收到 pointerup，_dragging 不卡死
      try { this.slider.setPointerCapture(e.pointerId); } catch (_) { /* 忽略 */ }
    });
    this.slider.addEventListener("input", () => {
      const f = parseInt(this.slider.value, 10);
      if (!Number.isNaN(f)) this._queueSeek(f);
      this._updateLabel();
    });
    const endDrag = () => {
      if (!this._dragging) return;
      this._dragging = false;
      // 松手时确保落到最终帧（拖动中的节流 seek 可能还没执行到最后位置）
      if (this._pendingSeek != null) {
        this._seekTimeOnly(this._pendingSeek);
        this._pendingSeek = null;
      }
      this._updateLabel();
      if (this._wasPlaying) this.video.play();
    };
    this.slider.addEventListener("pointerup", endDrag);
    this.slider.addEventListener("change", endDrag);
    this.slider.addEventListener("pointercancel", endDrag);

    // 视频出错/卸载时清空待 seek，终止可能空转的 rAF 链
    this.video.addEventListener("error", () => this._clearPendingSeek());
    this.video.addEventListener("emptied", () => this._clearPendingSeek());

    // timeupdate 频率高，用 rAF 合并更新，避免每帧强制写 DOM
    this.video.addEventListener("timeupdate", () => {
      if (this._labelRaf) return;
      this._labelRaf = requestAnimationFrame(() => {
        this._labelRaf = 0;
        if (!this._dragging) {
          this.slider.value = String(this.currentFrame());
        }
        this._updateLabel();
      });
    });
    this.video.addEventListener("seeked", () => this._updateLabel());
    this.video.addEventListener("loadedmetadata", () => {
      // 元数据可用时校正宽高比（info 缺失时的兜底）
      if (this.video.videoWidth && this.video.videoHeight) {
        const a = this.video.videoHeight / this.video.videoWidth;
        if (Math.abs(a - this.videoAspect) > 1e-3) {
          this.videoAspect = a;
          this.opts.onResize?.();
        }
      }
      this._updateLabel();
    });

    // 指定帧跳转 / 起播
    this.seekBtn.addEventListener("click", () => {
      this.seekToFrame(parseInt(this.seekInput.value, 10) || 0, false);
    });
    this.seekPlayBtn.addEventListener("click", () => {
      this.seekToFrame(parseInt(this.seekInput.value, 10) || 0, true);
    });

    // 记录帧
    this.recordBtn.addEventListener("click", () => this.recordCurrentFrame());

    // 「⟳ 最新输出」：导入 output 最新视频（具体逻辑由扩展层 onRefresh 实现）
    this.refreshBtn.addEventListener("click", async () => {
      if (this._refreshing) return;
      this._refreshing = true;
      const old = this.refreshBtn.textContent;
      this.refreshBtn.textContent = "⟳ 导入中…";
      this.refreshBtn.disabled = true;
      try {
        await this.opts.onRefresh?.();
      } finally {
        this._refreshing = false;
        this.refreshBtn.textContent = old;
        this.refreshBtn.disabled = false;
      }
    });
  }

  /** 在信息行短暂显示提示文字，随后自动恢复常规帧信息 */
  showHint(text, ms = 2500) {
    this.label.textContent = text;
    clearTimeout(this._hintTimer);
    this._hintTimer = setTimeout(() => this._updateLabel(), ms);
  }

  // ---------------------------------------------------------------- 视频加载
  /**
   * @param {string} url 视频地址
   * @param {object} info { fps, total_frames, width, height, duration, bit_depth }
   */
  async setVideo(url, info) {
    this.fps = Number(info?.fps) || 0;
    this.totalFrames = Number(info?.total_frames) || 0;
    const w = Number(info?.width) || 0, h = Number(info?.height) || 0;
    if (w && h) this.videoAspect = h / w;
    this._capCache.clear(); // 换视频后旧截帧缓存失效
    this._clearPendingSeek(); // 换视频时终止旧视频上可能卡住的 seek 链
    this.video.src = url;
    this.slider.max = String(Math.max(0, this.totalFrames - 1));
    this.slider.value = "0";
    this.seekInput.max = String(Math.max(0, this.totalFrames - 1));
    // 已有记录帧按新视频结算：超出总帧数的记录回退钳位到最大帧（写回），
    // 未超出的保持帧数；全部记录按新视频重新截取缩略图
    if (this.entries.length) {
      let changed = false;
      this.entries.forEach((e) => {
        const f = this.clampFrame(e.frame);
        if (f !== e.frame) { e.frame = f; changed = true; }
      });
      this._renderList();
      this._refreshThumbs();
      if (changed) this._notify(); // 钳位写回同步到 recorded_frames JSON 与输出插口标签
    }
    this._updateLabel();
  }

  // ---------------------------------------------------------------- 帧定位
  clampFrame(frame) {
    const f = Math.max(0, Math.round(Number(frame) || 0));
    return this.totalFrames > 0 ? Math.min(f, this.totalFrames - 1) : f;
  }

  currentFrame() {
    if (!this.fps) return 0;
    // 帧 N 覆盖时间区间 [N/fps, (N+1)/fps)，用 floor 与 seek 中点策略保持一致
    return this.clampFrame(Math.floor(this.video.currentTime * this.fps + 1e-4));
  }

  /** 仅改 currentTime（不改变播放状态）；取帧中点规避边界浮点误差 */
  _seekTimeOnly(frame) {
    if (!this.fps) return;
    const f = this.clampFrame(frame);
    const duration = this.video.duration || Infinity;
    this.video.currentTime = Math.min((f + 0.5) / this.fps, Math.max(0, duration - 1e-4));
  }

  /**
   * 拖动滑块时的节流 seek：rAF 合并高频 input 事件，
   * 且上一次 seek 未完成（seeking）时跳过，避免大视频解码风暴导致卡顿。
   * 防卡死：seeking 持续超过 2s（视频出错/源被替换导致 seek 永不完成）时
   * 丢弃待 seek 并终止 rAF 链，避免链条无限空转累积拖垮主线程。
   */
  _queueSeek(frame) {
    this._pendingSeek = frame;
    if (this._seekRaf) return;
    let waitStart = 0;
    const step = (ts) => {
      this._seekRaf = 0;
      if (this._pendingSeek == null) return;
      if (this.video.seeking) {
        const now = ts || performance.now();
        if (!waitStart) waitStart = now;
        if (now - waitStart > 2000) {
          this._pendingSeek = null; // seek 卡死，终止链条
          return;
        }
        this._seekRaf = requestAnimationFrame(step);
        return;
      }
      waitStart = 0;
      const f = this._pendingSeek;
      this._pendingSeek = null;
      this._seekTimeOnly(f);
      if (this._pendingSeek != null) this._seekRaf = requestAnimationFrame(step);
    };
    this._seekRaf = requestAnimationFrame(step);
  }

  /** 清空待 seek 并取消 rAF 链（换视频 / 视频出错时调用） */
  _clearPendingSeek() {
    this._pendingSeek = null;
    if (this._seekRaf) {
      cancelAnimationFrame(this._seekRaf);
      this._seekRaf = 0;
    }
  }

  /** 跳转到指定帧；autoplay=true 时从该帧起播，false 时暂停定格 */
  seekToFrame(frame, autoplay = false) {
    const f = this.clampFrame(frame);
    this._seekTimeOnly(f);
    this.slider.value = String(f);
    if (autoplay) this.video.play(); else this.video.pause();
    this._updateLabel();
  }

  _updateLabel() {
    const cur = this.currentFrame();
    const t = this.video.currentTime || 0;
    const total = this.totalFrames || "?";
    this.badge.textContent = `帧 ${cur} / ${total} · ${t.toFixed(2)}s`;
    this.label.textContent = `帧 ${cur} / 共 ${total} 帧 · ${t.toFixed(2)}s` +
      (this.fps ? ` · ${Number(this.fps.toFixed(3))} fps` : "");
  }

  // ---------------------------------------------------------------- 缩略图
  _drawThumb(sourceVideo) {
    const vw = sourceVideo.videoWidth, vh = sourceVideo.videoHeight;
    if (!vw || !vh) return null;
    const canvas = document.createElement("canvas");
    canvas.width = 96;
    canvas.height = Math.max(1, Math.round(96 * vh / vw));
    canvas.getContext("2d").drawImage(sourceVideo, 0, 0, canvas.width, canvas.height);
    try {
      return canvas.toDataURL("image/jpeg", 0.72);
    } catch (e) {
      return null;
    }
  }

  /** 串行队列，避免多个截帧请求复用同一隐藏视频互相干扰；同视频同帧命中缓存直接返回 */
  _captureAt(frame) {
    const f = this.clampFrame(frame);
    const key = `${this.video.src}#${f}`;
    if (this._capCache.has(key)) return Promise.resolve(this._capCache.get(key));
    this._capQueue = (this._capQueue || Promise.resolve())
      .catch(() => {})
      .then(() => this._captureAtNow(f))
      .then((thumb) => {
        if (this._capCache.size > 60) {
          // 有界缓存：淘汰最早的条目
          this._capCache.delete(this._capCache.keys().next().value);
        }
        this._capCache.set(key, thumb);
        return thumb;
      });
    return this._capQueue;
  }

  _captureAtNow(frame) {
    return new Promise((resolve) => {
      if (!this.video.src || !this.fps) return resolve(null);
      if (!this._hiddenVideo) {
        this._hiddenVideo = document.createElement("video");
        this._hiddenVideo.muted = true;
        this._hiddenVideo.preload = "auto";
        this._hiddenVideo.playsInline = true;
      }
      const hv = this._hiddenVideo;
      let settled = false;
      const finish = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        hv.removeEventListener("seeked", onSeeked);
        hv.removeEventListener("error", onError);
        resolve(v);
      };
      const timer = setTimeout(() => finish(null), 3000);
      const onSeeked = () => {
        const grab = () => finish(this._drawThumb(hv));
        // 隐藏（未挂载）视频的 rVFC 可能不会触发，必须带超时兜底
        if (hv.requestVideoFrameCallback) hv.requestVideoFrameCallback(grab);
        setTimeout(grab, 100);
      };
      const onError = () => finish(null);
      hv.addEventListener("seeked", onSeeked);
      hv.addEventListener("error", onError);
      const target = (this.clampFrame(frame) + 0.5) / this.fps;
      if (hv.dataset.vfmSrc !== this.video.src) {
        hv.dataset.vfmSrc = this.video.src;
        hv.src = this.video.src;
      }
      // currentTime 相同时浏览器不会触发 seeked，需直接截取
      if (hv.readyState >= 2 && Math.abs(hv.currentTime - target) < 1e-6) {
        onSeeked();
      } else {
        hv.currentTime = target;
      }
    });
  }

  // ---------------------------------------------------------------- 记录帧
  /**
   * 记录帧。有视频时记录当前画面帧并截取缩略图；
   * 无视频时也允许添加：帧数取「跳转至帧」输入框的值，缩略图留空（待视频就绪后自动补抓）。
   */
  recordCurrentFrame() {
    const hasVideo = !!this.video.src && this.totalFrames > 0;
    const frame = hasVideo
      ? this.currentFrame()
      : Math.max(0, parseInt(this.seekInput.value, 10) || 0);
    const thumb = hasVideo ? this._drawThumb(this.video) : null;
    this.entries.push({ frame, thumb });
    this._renderList();
    this._notify();
  }

  /** 为所有缺缩略图的记录补抓画面（无视频时 _captureAt 直接返回 null，安全） */
  _refreshThumbs() {
    this.entries.forEach((entry, i) => {
      this._captureAt(entry.frame).then((thumb) => {
        if (this.entries[i] === entry && thumb) {
          entry.thumb = thumb;
          const img = this.listEl.querySelectorAll(".vfm-thumb")[i];
          if (img) img.src = thumb;
        }
      });
    });
  }

  /** 恢复记录帧（如从工作流读取）。无视频也能建立记录行；有视频则补抓缩略图 */
  setEntries(frames) {
    let changed = false;
    this.entries = (frames || [])
      .map((v) => (typeof v === "object" && v !== null ? v.frame : v))
      .filter((v) => Number.isFinite(Number(v)))
      .map((v) => {
        const f = this.clampFrame(Number(v));
        if (f !== Number(v)) changed = true;
        return { frame: f, thumb: null };
      });
    this._renderList();
    this._refreshThumbs();
    if (changed) this._notify(); // 钳位写回
  }

  getFrames() {
    return this.entries.map((e) => e.frame);
  }

  _notify() {
    this.opts.onChange?.(this.getFrames());
  }

  _renderList() {
    if (!this.entries.length) {
      this.listEl.innerHTML = `<div class="vfm-empty">暂无记录帧</div>`;
      return;
    }
    this.listEl.innerHTML = "";
    this.entries.forEach((entry, i) => {
      const row = document.createElement("div");
      row.className = "vfm-row";

      const img = document.createElement("img");
      img.className = "vfm-thumb";
      img.title = "点击跳转到该帧（暂停）";
      if (entry.thumb) img.src = entry.thumb;
      img.addEventListener("click", () => this.seekToFrame(entry.frame, false));

      const info = document.createElement("div");
      info.className = "vfm-row-info";
      const label = document.createElement("span");
      label.textContent = "帧";
      const input = document.createElement("input");
      input.type = "number";
      input.className = "vfm-num-input vfm-frame-input";
      input.min = "0";
      if (this.totalFrames > 0) input.max = String(this.totalFrames - 1); // 无视频时不设上限，任意填写
      input.step = "1";
      input.value = String(entry.frame);
      input.addEventListener("change", () => {
        const f = this.clampFrame(parseInt(input.value, 10) || 0);
        input.value = String(f);
        if (f === entry.frame) return;
        entry.frame = f;
        this._captureAt(f).then((thumb) => {
          if (thumb) { entry.thumb = thumb; img.src = thumb; }
        });
        this._notify();
      });
      const total = document.createElement("span");
      total.className = "vfm-row-total";
      total.textContent = this.totalFrames > 0 ? `/ ${this.totalFrames - 1}` : "/ ?";
      info.append(label, input, total);

      const del = document.createElement("button");
      del.className = "vfm-del";
      del.textContent = "✕";
      del.title = "删除该记录帧";
      del.addEventListener("click", () => {
        this.entries.splice(i, 1);
        this._renderList();
        this._notify();
      });

      row.append(img, info, del);
      this.listEl.appendChild(row);
    });
  }
}
