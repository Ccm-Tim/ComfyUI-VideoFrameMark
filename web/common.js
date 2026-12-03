/**
 * ComfyUI-VideoFrameMark 前端共享工具
 * 两个节点扩展（videoframemark.js / loadvideo_ffmpeg.js）共用：
 *  - 文件 widget 值解析、控件隐藏/中和、原生视频预览拦截、combo 值兜底
 *  - 同步预览：画布上所有视频预览从头播放
 */
import { app } from "../../scripts/app.js";

// 与后端 nodes.py 的 NO_VIDEO_PLACEHOLDER 保持完全一致（修改需两处同步）。
// 前端用它精确判断「video 控件当前值是占位符」而非真实文件，避免靠文案开头猜测。
export const NO_VIDEO_PLACEHOLDER = "（未上传视频：请接入上游输入，或上传视频文件）";

/** 解析 widget 值，如 "sub/dir/xx.mp4 [input]" → { filename, subfolder, type } */
export function parseFileValue(value) {
  let v = String(value || "");
  let type = "input";
  const m = v.match(/^(.*)\s*\[(\w+)\]$/);
  if (m) {
    v = m[1];
    type = m[2] || "input";
  }
  let subfolder = "";
  const idx = v.lastIndexOf("/");
  if (idx >= 0) {
    subfolder = v.slice(0, idx);
    v = v.slice(idx + 1);
  }
  return { filename: v, subfolder, type };
}

export function hideWidget(widget) {
  if (!widget) return;
  widget.hidden = true;
  widget.computeSize = () => [0, -4];
  if (widget.element) widget.element.style.display = "none";
}

/** 判断是否为前端自动生成的原生视频预览 widget */
export function isNativeVideoWidget(w) {
  return !!w && (w.name === "video-preview" || (w.type === "video" && w.name !== "vfm_player"));
}

/**
 * 彻底中和原生视频预览 widget。
 * 仅设 hidden/computeSize 不够：该 widget 带 computeLayoutSize（竖屏视频会返回
 * 很大的 minHeight），litegraph 布局每帧检查控件总高并"只增不减"地撑高节点，
 * 必须连 computeLayoutSize 一起清零。
 */
export function neutralizeWidget(w) {
  if (!w) return;
  w.hidden = true;
  w.computeSize = () => [0, -4];
  w.computeLayoutSize = () => ({ minHeight: 0, minWidth: 0 });
  if (w.element) w.element.style.display = "none";
}

export function sweepNativeVideoWidgets(node) {
  let found = false;
  node.widgets?.forEach((w) => {
    if (isNativeVideoWidget(w)) { neutralizeWidget(w); found = true; }
  });
  return found;
}

/**
 * 隐藏前端为 video_upload 自动生成的原生预览 widget（名为 video-preview）。
 * 该 widget 在执行完成/视频元数据就绪后才被创建，可能晚于节点创建数秒，
 * 因此包装 addDOMWidget 即时拦截 + 短轮询兜底，双保险。
 */
export function guardNativeVideoPreview(node) {
  // 已存在的立即处理
  sweepNativeVideoWidgets(node);
  // 拦截之后任何时刻创建的原生预览 widget
  if (!node._vfmAddDOMWidgetWrapped) {
    node._vfmAddDOMWidgetWrapped = true;
    const orig = node.addDOMWidget.bind(node);
    node.addDOMWidget = function (name, type, element, options) {
      const w = orig(name, type, element, options);
      if (isNativeVideoWidget(w)) {
        neutralizeWidget(w);
        node.graph?.setDirtyCanvas?.(true, true);
      }
      return w;
    };
  }
  // 兜底：少数路径不经过 addDOMWidget，短轮询补刀
  let attempts = 0;
  const tryHide = () => {
    if (sweepNativeVideoWidgets(node)) {
      node.setSize([node.size[0], node.size[1]]); // 触发重排
      return;
    }
    if (++attempts < 40) setTimeout(tryHide, 150);
  };
  tryHide();
}

/**
 * video combo 值兜底：input 目录无视频时组合框可能无值，序列化丢键会导致
 * 服务端 "Required input is missing: video"；值不在可选列表（如工作流从别处
 * 拷来）时静默改成第一个可选项，消除前端"值无效"的节点红框提示。
 * @param {object} videoWidget video combo 控件
 * @param {boolean} keepValue 为 true 时跳过（刚通过「最新输出」导入的值真实有效）
 */
export function ensureVideoValue(videoWidget, keepValue = false) {
  if (!videoWidget || keepValue) return;
  const vals = typeof videoWidget.options?.values === "function"
    ? videoWidget.options.values() : videoWidget.options?.values;
  const cur = videoWidget.value;
  if (cur == null || (Array.isArray(vals) && vals.length && !vals.includes(cur))) {
    videoWidget.value = (Array.isArray(vals) && vals[0]) ?? "";
  }
}

/**
 * 同步预览：把画布上所有视频预览重置到开头并播放，便于多节点画面对比。
 *  - 本插件每个节点的播放器（node._vfmPlayer）：seek 到帧 0（输出坐标系）并起播；
 *  - 其它插件的预览视频（如 VHS 的 .vhs_preview video）：重置 currentTime 到 0 并起播。
 */
export function syncAllPreviews() {
  let count = 0;
  for (const node of app.graph?._nodes || []) {
    const p = node._vfmPlayer;
    if (p && p.video && p.video.src) {
      try { p.seekToFrame(0, true); count++; } catch (e) { /* 单个失败不影响其它 */ }
    }
  }
  document.querySelectorAll(".vhs_preview video").forEach((v) => {
    try {
      if (!v.src) return;
      v.currentTime = 0;
      const pr = v.play();
      if (pr && pr.catch) pr.catch(() => { /* 自动播放被拦截时静默 */ });
      count++;
    } catch (e) { /* 忽略 */ }
  });
  return count;
}
