/**
 * ComfyUI-VideoFrameMark 前端扩展
 * 「加载视频（FFmpeg）」节点：
 *  - 挂载精简版帧级播放器（records:false）：拖动进度条 / 播放暂停 /
 *    拖动时实时显示秒数与当前帧号 / 总帧数（复用 player.js，无记录帧面板）
 *  - 「格式」切换时按后端元数据联动宽度/高度步长与参数 tooltip
 *  - 「潜空间」输出槽：未接 vae 时隐藏防误连，接入后自动显示（不断开已有连线）
 * 「批次管理（视频）」节点：显示批次进度（下一轮将加载的批次序号）
 */
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { VideoFramePlayer } from "./player.js";
import {
  NO_VIDEO_PLACEHOLDER,
  parseFileValue,
  hideWidget,
  guardNativeVideoPreview,
  ensureVideoValue,
  syncAllPreviews,
} from "./common.js";

const LOADER_TYPE = "VideoFrameMark_LoadVideoFFmpeg";
const SPLITTER_TYPE = "VideoFrameMark_BatchManager";
const LATENT_SLOT = 1; // 「潜空间」输出槽固定在 1 号位

// 版本标记：DevTools 控制台出现这行 = 浏览器加载的是本文件的新版本（排查模块缓存用）
console.info("[VideoFrameMark] 加载视频（FFmpeg）前端脚本 build-11（区间标记坐标系修正 + 同步预览菜单 + 合法值步进）");

// 未加载视频时 ↺ 的回落目标（0/1 = 不干预），与后端 INPUT_TYPES 默认值一致
const RESET_DEFAULTS = {
  "强制帧率": 0,
  "自定义宽度": 0,
  "自定义高度": 0,
  "帧数读取上限": 0,
  "跳过前X帧": 0,
  "间隔": 1,
};
// 视频就绪时，↺ 直接填入原视频的实际参数（帧率/宽/高）；
// 「帧数读取上限」单独在 resetTarget 里按"当前最多可加载帧数"计算
const VIDEO_TARGET_KINDS = {
  "强制帧率": "fps",
  "自定义宽度": "width",
  "自定义高度": "height",
};
// 「帧数读取上限」的声明上限（与后端 SAFE_MAX 无关：无视频信息时 max 用它占位，
// 有视频信息后会收紧为"当前参数下最多可加载的帧数"）
const LIMIT_HARD_MAX = 2 ** 53 - 1;
// 需要显示「原视频参数」标注的控件（标注内容来自 /videoframemark/info 探测结果）
const ANNO_KINDS = {
  "强制帧率": "fps",
  "自定义宽度": "width",
  "自定义高度": "height",
  "帧数读取上限": "limit",
};

/**
 * ↺ 的目标值 = 该控件「跟随视频」时的取值：
 *   强制帧率 → 原帧率；宽/高 → 原宽高；
 *   帧数读取上限 → 当前参数下最多可加载的帧数（随强制帧率/间隔/跳过/格式实时变化，
 *                  例：60fps 1476 帧强制 24 → 591），无视频信息时回落到 0。
 */
function resetTarget(widget, nodeRef) {
  const name = widget.name;
  if (name === "帧数读取上限") {
    const m = maxLoadableFrames(nodeRef);
    return m > 0 ? m : 0;
  }
  const info = nodeRef?._vfmSrcInfo;
  const kind = VIDEO_TARGET_KINDS[name];
  if (info && kind) {
    const v = Number(info[kind]);
    if (Number.isFinite(v) && v > 0) return Math.round(v);
  }
  return RESET_DEFAULTS[name];
}

/**
 * 参数变化后同步「帧数读取上限」（视频就绪时调用，返回是否修改了控件的值）。
 *
 * 该控件有两种状态：
 *   - 自动（默认 / 点过 ↺ / 值恰好等于最大帧数）：值 = 当前参数下最多可加载的帧数，
 *     随 强制帧率/间隔/跳过/格式 实时跟随。例：60fps 1476 帧 强制 24 → 显示 591；
 *     再改 30 → 显示 738。
 *   - 手动：用户填过一个小于最大值的数（如 294）。之后参数变化时保留，
 *     仅当超过新的最大帧数时钳位到最大合法值。
 * "自动"的判定不依赖运行时标记（工作流重开后标记会丢）：值为 0 或恰好等于当前
 * 最大帧数，就视同自动——因为自动模式的值本来就是最大帧数。
 *
 * 同时把控件的 max 收紧为当前最大帧数——箭头/滚轮/拖动都拉不超（第 2 点）。
 */
function syncLimitWidget(node, hint = true) {
  const fl = node.widgets?.find((w) => w.name === "帧数读取上限");
  if (!fl) return false;
  const m = maxLoadableFrames(node);
  fl.options.max = m > 0 ? m : LIMIT_HARD_MAX;
  if (m <= 0) return false;
  const cur = Number(fl.value) || 0;

  // 值恰好等于最大帧数 → 无论之前是自动还是手动，都登记为"自动值"：
  // 这样工作流重开（标记丢失）后，自动写入的 591 仍能在参数变化时跟随
  if (cur === m) {
    node._vfmLimitLastMax = m;
    return false;
  }
  if (cur === 0 || cur === node._vfmLimitLastMax) {
    // 自动模式：值 = 最大可加载帧数（已满足格式整除）
    node._vfmLimitLastMax = m;
    fl.value = m;
    if (hint && cur > 0) {
      node._vfmPlayer?.showHint(`当前参数下共 ${m} 帧，帧数读取上限已跟随调整为 ${m}`);
    }
    return true;
  }
  // 手动模式：只在越界时钳位（先落到 max，再由 snap 取不超过它的最大合法值）
  if (cur <= m) return false;
  fl.value = m;
  snapFrameLimit(node, fl, m, null, true);
  node._vfmLimitLastMax = Number(fl.value);
  if (hint) {
    node._vfmPlayer?.showHint(`当前参数下最多可加载 ${m} 帧，帧数读取上限已调整为 ${fl.value}`);
  }
  return true;
}

let _styled = false;
function injectLocalStyle() {
  if (_styled) return;
  _styled = true;
  const s = document.createElement("style");
  s.textContent = `
    .vfm-batch-box { font-size:12px; color:#9fd3ff; background:#1c1c1c;
      border:1px solid #555; border-radius:5px; padding:4px 8px; white-space:nowrap; }
  `;
  document.head.appendChild(s);
}

/** 数值格式化：整数不带小数点，小数保留至多 3 位（与前端数字控件的显示规则一致） */
function fmtNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  let s = n.toFixed(3);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s;
}

/** 按 ctx 当前字体把文本裁到 maxW 以内（超出加省略号） */
function clipText(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(t + "…").width > maxW) t = t.slice(0, -1);
  return t + "…";
}

// —— 标准数字控件行的布局度量（与内置数字控件一致；自定义 draw 负责整行绘制）——
// 前端分发规则：widget.draw 存在时，核心完全跳过内置渲染（连胶囊背景都不画），
// 因此这里的复刻要覆盖整行。度量取自内置控件：margin=15、箭头 6/10、
// 名称左缘=margin*2+5、数值右缘=width-50（区域右端 x+totalWidth）。
const ROW_M = { margin: 15, arrowMargin: 6, arrowWidth: 10, labelX: 35, valueRightPad: 50 };

function litegraphColors() {
  const L = window.LiteGraph || {};
  return {
    bg: L.WIDGET_BGCOLOR || "#222",
    outline: L.WIDGET_OUTLINE_COLOR || "#888",
    text: L.WIDGET_TEXT_COLOR || "#ddd",
    secondary: L.WIDGET_SECONDARY_TEXT_COLOR || "#999",
    disabled: L.WIDGET_DISABLED_TEXT_COLOR || "#555",
  };
}

/**
 * 给数字控件叠加「原视频参数」标注与「↺ 恢复默认」按钮。
 * - draw：复刻内置数字行（胶囊背景 / 左右箭头 / 名称 / 数值），再追加灰字标注
 *   与 ↺ 字形；若控件本来自带 draw（未来版本），则退化为"原绘制 + 标注"。
 * - mouse：在 ↺ 字形附近划出点击分区，命中即把值恢复为默认值并消费事件
 *   （不透传给数值拖动 / 中央弹窗）。
 * 标注数据来自节点上的 _vfmSrcInfo（loadVideo 成功后写入）与 _vfmFmtSpec（格式切换时写入）。
 */
function enhanceNumberWidget(widget, kind) {
  if (!widget || widget._vfmEnhanced) return;
  widget._vfmEnhanced = true;

  const origDraw = typeof widget.draw === "function" ? widget.draw : null;
  widget.draw = function (ctx, nodeRef, widgetWidth, y, h, lowQuality) {
    if (origDraw) {
      // 控件自带绘制：原样调用后仅叠加标注层
      origDraw.apply(this, arguments);
      try { drawExtras(ctx, this, nodeRef, widgetWidth, y, h, kind); } catch (e) { /* 忽略 */ }
      return;
    }
    try {
      drawStandardNumberRow(ctx, this, widgetWidth, y, h, !!lowQuality);
      drawExtras(ctx, this, nodeRef, widgetWidth, y, h, kind);
    } catch (e) {
      // 复刻绘制失败时兜底画一条胶囊底，避免行完全空白
      try {
        ctx.fillStyle = litegraphColors().bg;
        ctx.beginPath();
        ctx.roundRect(ROW_M.margin, y, widgetWidth - ROW_M.margin * 2, h, [h * 0.5]);
        ctx.fill();
      } catch (e2) { /* 忽略 */ }
    }
  };

  // 命中分区（由 drawExtras 在绘制时记录）
  // —— 新前端（实测 1.59）的点击分发：processWidgetClick 先调 widget.onPointerDown，
  //    返回 true 即整次点击被消费，不会再把 onClick/onDrag 挂到指针流程上（也就不会
  //    触发箭头加减 / 中央弹窗 / 拖动改值）。↺ 的拦截必须走这里，widget.mouse 在
  //    数字控件上只会在 pointerup 的兜底回调里被调用，拦截不到点击。
  widget.onPointerDown = (pointer, nodeRef, canvas) => {
    const zone = widget._vfmResetZone;
    if (!zone) return false;
    const x = (canvas?.graph_mouse?.[0] ?? 0) - (nodeRef?.pos?.[0] ?? 0);
    if (x < zone[0] || x > zone[1]) return false;
    const target = resetTarget(widget, nodeRef);
    if (target != null && Number(widget.value) !== target) {
      widget.value = target;
      if (widget.name === "帧数读取上限") nodeRef._vfmLimitLastMax = target; // ↺ = 回到自动跟随
      widget.callback?.(target);
      nodeRef?.graph?.setDirtyCanvas?.(true, true);
    }
    return true; // 消费本次点击
  };

  // 旧前端的兜底路径：点击仍经 widget.mouse（现版本中仅 pointerup 兜底回调会经过这里）
  if (typeof widget.mouse === "function") {
    const origMouse = widget.mouse;
    widget.mouse = function (event, pos, nodeRef) {
      if (Array.isArray(pos) && this._vfmResetZone
          && (event?.type === "pointerdown" || event?.type === "pointerup")) {
        const [x1, x2] = this._vfmResetZone;
        if (pos[0] >= x1 && pos[0] <= x2) {
          if (event.type === "pointerdown") {
            const target = resetTarget(this, nodeRef);
            if (target != null && Number(this.value) !== target) {
              this.value = target;
              this.callback?.(target);
              nodeRef?.graph?.setDirtyCanvas?.(true, true);
            }
          }
          return true; // ↺ 分区内的事件全部消费（down+up），不进入数值拖动/中央弹窗
        }
      }
      return origMouse?.apply(this, arguments);
    };
  }
}

/** 复刻内置数字控件行：胶囊背景 + 左右箭头 + 名称（左）+ 数值（右，右缘 width-50） */
function drawStandardNumberRow(ctx, widget, width, y, h, lowQuality) {
  const c = litegraphColors();
  const { margin, arrowMargin, arrowWidth, labelX, valueRightPad } = ROW_M;
  const showText = !lowQuality;
  const value = Number(widget.value);
  // 与内置控件一致：退出时恢复进入时的 ctx 状态（核心在分发前种下了默认底色/描边）
  const seed = { fillStyle: ctx.fillStyle, strokeStyle: ctx.strokeStyle, textAlign: ctx.textAlign };

  // 胶囊背景（低画质时直角矩形，与内置 drawWidgetShape 一致）
  ctx.fillStyle = c.bg;
  ctx.beginPath();
  if (showText) ctx.roundRect(margin, y, width - margin * 2, h, [h * 0.5]);
  else ctx.rect(margin, y, width - margin * 2, h);
  ctx.fill();
  if (showText) {
    ctx.strokeStyle = c.outline;
    ctx.stroke();
  }
  if (!showText) return;

  // 左右箭头（按 min/max 灰显不可用方向）
  const tip = margin + arrowMargin;
  const inner = tip + arrowWidth;
  const min = widget.options?.min;
  const max = widget.options?.max;
  const canDec = min == null || value > Number(min);
  const canInc = max == null || value < Number(max);
  ctx.fillStyle = canDec ? c.text : c.disabled;
  ctx.beginPath();
  ctx.moveTo(inner, y + 5);
  ctx.lineTo(tip, y + h * 0.5);
  ctx.lineTo(inner, y + h - 5);
  ctx.fill();
  ctx.fillStyle = canInc ? c.text : c.disabled;
  ctx.beginPath();
  ctx.moveTo(width - inner, y + 5);
  ctx.lineTo(width - tip, y + h * 0.5);
  ctx.lineTo(width - inner, y + h - 5);
  ctx.fill();

  // 名称（左，灰）+ 数值（右缘 width-50，亮）
  const valStr = fmtNum(widget.value);
  const valueRight = width - ROW_M.valueRightPad;
  let label = widget.label ?? widget.name ?? "";
  const maxLabelW = Math.max(0, valueRight - 25 - labelX);
  ctx.textAlign = "left";
  if (ctx.measureText(label).width > maxLabelW) label = clipText(ctx, label, maxLabelW);
  ctx.fillStyle = c.secondary;
  ctx.fillText(label, labelX, y + h * 0.7);
  ctx.textAlign = "right";
  ctx.fillStyle = c.text;
  ctx.fillText(valStr, valueRight, y + h * 0.7);

  ctx.fillStyle = seed.fillStyle;
  ctx.strokeStyle = seed.strokeStyle;
  ctx.textAlign = seed.textAlign;
}

/**
 * 各控件的「标注 + 是否显示 ↺」（视频未就绪时均不显示）。
 *   强制帧率 / 宽 / 高 —— 标注「原 …」；值 ≠ 原视频参数时显示 ↺
 *   帧数读取上限       —— 标注「最多 N 帧」（当前参数下最多可加载帧数）；值 ≠ N 时显示 ↺
 *   跳过前X帧 / 间隔   —— 无标注；值 ≠ 默认（0 / 1）时显示 ↺
 * 值已等于目标值（即"跟随视频/默认"）时标注和 ↺ 都隐藏。
 */
function annotationFor(widget, nodeRef, kind) {
  const info = nodeRef?._vfmSrcInfo;
  const value = Number(widget.value);
  if (!info) {
    if (kind) return { ann: "", showReset: false };
    const d = RESET_DEFAULTS[widget.name];
    return { ann: "", showReset: d != null && value !== d };
  }
  if (kind === "limit") {
    const m = maxLoadableFrames(nodeRef);
    if (m <= 0) return { ann: "", showReset: false };
    // 值已等于最大帧数（全量加载）：数值栏本身就是答案，标注与 ↺ 都隐藏——
    // 与其他控件"填回原值 → 提示消失"的规则一致。手动改小后才显示「最多 N 帧」作参照
    if (value === m) return { ann: "", showReset: false };
    return { ann: `最多 ${m} 帧`, showReset: true };
  }
  const target = resetTarget(widget, nodeRef);
  if (target != null && value === target) return { ann: "", showReset: false };
  if (kind === "fps") return { ann: `原 ${fmtNum(info.fps)} fps`, showReset: true };
  const step = Number(nodeRef._vfmFmtSpec?.size_step) || 1;
  const tail = step > 1 ? `（${step}的倍数）` : "";
  if (kind === "width") return { ann: `原 ${info.width}px${tail}`, showReset: true };
  if (kind === "height") return { ann: `原 ${info.height}px${tail}`, showReset: true };
  const d = RESET_DEFAULTS[widget.name];
  return { ann: "", showReset: d != null && value !== d };
}

/** 行内容之上追加：灰色标注 + 可恢复时的「↺」字形（并记录点击分区） */
function drawExtras(ctx, widget, nodeRef, width, y, h, kind) {
  const { ann, showReset } = annotationFor(widget, nodeRef, kind);
  const valW = ctx.measureText(fmtNum(widget.value)).width;
  const annoRight = width - ROW_M.valueRightPad - valW - 10; // 标注右边缘：值左侧留 10px
  widget._vfmResetZone = null;
  if (!ann && !showReset) return;

  ctx.save();
  ctx.textAlign = "right";
  ctx.fillStyle = litegraphColors().secondary;
  let annoW = 0;
  if (ann) {
    let text = ann;
    annoW = ctx.measureText(text).width;
    if (annoRight - annoW < 96) { // 名称区至少留 96px，标注放不下时截断
      text = clipText(ctx, text, Math.max(20, annoRight - 96));
      annoW = ctx.measureText(text).width;
    }
    ctx.fillText(text, annoRight, y + h * 0.7);
  }
  if (showReset) {
    const gx = annoRight - (annoW ? annoW + 6 : 0); // ↺ 右边缘：标注左侧（无标注则贴数值）
    ctx.fillText("↺", gx, y + h * 0.7);
    widget._vfmResetZone = [gx - 14, gx + 4];
  }
  ctx.restore();
}

/**
 * 「帧数读取上限」在整除格式下的箭头步进：从 v 沿 dir（+1/-1）移动到
 * 相邻的合法值（合法值序列 = k×div+remain，即 H3 的 5,22,39,…）。
 * v 本身合法 → 相邻合法值（±div）；v 不合法 → 方向上最近的合法值。
 * 越过上限时钳到 max（maxLoadableFrames 的结果本身已是合法值），低于最小合法值时钳到 remain。
 */
function stepLegalValue(v, dir, div, remain, max) {
  v = Number(v) || 0;
  const kf = (v - remain) / div;
  let k;
  if (Number.isInteger(kf)) k = Math.round(kf) + (dir >= 0 ? 1 : -1);
  else k = dir >= 0 ? Math.ceil(kf) : Math.floor(kf);
  k = Math.max(0, k);
  let out = k * div + remain;
  if (max > 0 && out > max) out = max;
  return out;
}

/**
 * 按当前格式对齐「帧数读取上限」到模型要求的整除关系（如 H3：帧数 ≡ 5 (mod 17)）。
 * - force=true：无条件对齐（切格式 / 工作流恢复时）；
 * - force=false：仅对"跳变式"输入生效（手动输入 / 粘贴 / 一键填入），箭头、滚轮、
 *   拖动这类 ±step 的增量步进不干预，避免微调被吸附卡住。
 * 对齐取最近合法值（同距取较大值，如 288 → 294），并在播放器提示行说明。
 */
function snapFrameLimit(node, widget, v, prev, force) {
  const spec = node?._vfmFmtSpec;
  const div = Number(spec?.frames_div) || 0;
  v = Number(v);
  if (!div || !(v > 0)) return v;
  const remain = Number(spec?.frames_remain ?? 0);
  if (v % div === remain) return v;
  const step = Number(widget?.options?.step) || 1;
  if (!force && prev != null && Math.abs(v - prev) <= step * 1.5) return v;
  const k = Math.round((v - remain) / div);
  let snapped = k * div + remain;
  if (snapped < remain) snapped = remain;
  if (snapped !== v) {
    widget.value = snapped;
    node._vfmPlayer?.showHint(
      `「${spec.name}」要求帧数 ≡ ${remain} (mod ${div})，已自动对齐：${v} → ${snapped}`);
  }
  return snapped;
}

/**
 * 当前参数下「最多可加载多少帧」= 不设上限时的输出帧数（含格式整除截断）。
 * 随 强制帧率 / 跳过前X帧 / 间隔 / 格式 实时变化，例：原片 1476 帧 @60fps
 * 强制 24 → 591；再选 H3（≡5 mod 17）→ 583。无视频信息时返回 0。
 */
function maxLoadableFrames(node) {
  const info = node?._vfmSrcInfo;
  if (!info || !(Number(info.fps) > 0) || !(Number(info.total_frames) > 0)) return 0;
  const w = (n) => Number(node.widgets?.find((x) => x.name === n)?.value) || 0;
  const rate = Math.max(0, w("强制帧率"));
  const every = Math.max(1, w("间隔") || 1);
  const skip = Math.max(0, w("跳过前X帧"));
  const fpsSrc = Number(info.fps);
  const totalSrc = Number(info.total_frames);
  const jMax = rate > 0 ? Math.ceil(totalSrc * rate / fpsSrc) - 1 : totalSrc - 1;
  let count = jMax >= skip ? Math.floor((jMax - skip) / every) + 1 : 0;
  const spec = node._vfmFmtSpec;
  if (spec?.frames_div && count >= Number(spec.frames_remain)) {
    const d = Number(spec.frames_div), m = Number(spec.frames_remain);
    count = Math.floor((count - m) / d) * d + m;
  }
  return Math.max(0, count);
}

/**
 * 计算执行输出计划（与后端采样计划一致）：
 *   count   —— 实际加载的输出帧数（含上限/间隔/格式整除）
 *   fpsOut  —— 输出帧率
 *   text    —— 输出换算说明；未做任何重采样/跳过/抽帧/截取（输出=原片全量）时为 null
 * 例：原片60fps 1476帧、强制24、上限294 → count=294, fpsOut=24，
 *     text=「输出 294帧 @24fps·12.25s（源帧0~734）」
 */
function computeOutputPlan(node) {
  const info = node._vfmSrcInfo;
  if (!info || !(Number(info.fps) > 0) || !(Number(info.total_frames) > 0)) return null;
  const w = (n) => Number(node.widgets?.find((x) => x.name === n)?.value) || 0;
  const rate = Math.max(0, w("强制帧率"));
  const every = Math.max(1, w("间隔") || 1);
  const skip = Math.max(0, w("跳过前X帧"));
  const limit = Math.max(0, w("帧数读取上限"));
  const fpsSrc = Number(info.fps);
  const maxCount = maxLoadableFrames(node); // 不设上限时的输出帧数（已含格式整除）
  let count = limit > 0 ? Math.min(maxCount, limit) : maxCount;
  if (count <= 0) return null;
  const fpsOut = (rate > 0 ? rate : fpsSrc) / every;
  const R = rate > 0 ? rate : fpsSrc; // 采样基准：重采样用强制帧率，否则原帧率
  // "确实做了处理"：重采样 / 跳过 / 抽帧，或上限真的截掉了帧
  const truncated = limit > 0 && count < maxCount;
  const active = rate > 0 || every > 1 || skip > 0 || truncated;
  let text = null;
  if (active) {
    const firstSrc = Math.min(info.total_frames - 1, Math.floor(skip * fpsSrc / R));
    const lastSrc = Math.min(info.total_frames - 1,
      Math.floor((skip + (count - 1) * every) * fpsSrc / R));
    text = `输出 ${count}帧 @${fmtNum(fpsOut)}fps·${(count / fpsOut).toFixed(2)}s（源帧${firstSrc}~${lastSrc}）`;
  }
  return { count, fpsOut, text,
    map: { R, skip, every, fpsSrc } };
}

function refreshOutputInfo(node) {
  const p = node._vfmPlayer;
  if (!p) return;
  syncLimitWidget(node); // 参数变了：自动模式下让「帧数读取上限」跟随，并收紧 max
  const plan = computeOutputPlan(node);
  p.extraInfo = plan ? plan.text : null;
  if (plan) {
    // 预览时间线跟随输出坐标系：帧号/滑块/区间按输出帧数与输出帧率显示；
    // map 携带 skip/every，输出帧 k 定位到源帧 floor((skip+k*every)*fpsSrc/R)
    p.setTimeline({ fps: plan.fpsOut, total: plan.count, map: plan.map });
  } else {
    const info = node._vfmSrcInfo;
    if (info && Number(info.fps) > 0) {
      p.setTimeline({ fps: Number(info.fps), total: Number(info.total_frames), map: null });
    }
  }
  p._updateLabel?.();
}

/** 「格式」元数据 → 控件联动：步长与 tooltip 提示（仅影响提示与步进，不强制取值） */
function applyFormatSpec(node, name, spec) {
  // 无格式 / 切回「无」时清掉旧格式的约束，避免残留生效
  node._vfmFmtSpec = spec && typeof spec === "object" ? { name, ...spec } : null;
  if (!node._vfmFmtSpec) { refreshOutputInfo(node); return; }
  const w = (n) => node.widgets?.find((x) => x.name === n);
  const sizeTip = spec.size_step
    ? `${name}：宽高需为 ${spec.size_step} 的倍数（执行时自动取整）`
      + (spec.size_hint_w ? `；推荐分辨率 ${spec.size_hint_w}×${spec.size_hint_h}` : "")
    : "";
  const cw = w("自定义宽度");
  const ch = w("自定义高度");
  if (cw) {
    cw.options.step = spec.size_step || 1;
    cw.options.tooltip = sizeTip || "0 = 保持原宽度（或由自定义高度按宽高比推算）";
  }
  if (ch) {
    ch.options.step = spec.size_step || 1;
    ch.options.tooltip = sizeTip || "0 = 保持原高度（或由自定义宽度按宽高比推算）";
  }
  const fr = w("强制帧率");
  if (fr) {
    fr.options.tooltip = spec.fps_hint
      ? `0 = 保持原帧率；「${name}」推荐 ${spec.fps_hint} fps`
      : "0 = 保持原帧率；>0 时重采样到该帧率（降采样丢帧，升采样复用上一帧）";
  }
  const fl = w("帧数读取上限");
  if (fl) {
    fl.options.tooltip = spec.frames_div
      ? `0 = 不限制（= 当前参数下的最大帧数）；「${name}」要求帧数 ≡ ${spec.frames_remain} (mod ${spec.frames_div})：输入不符自动填入最近合法值，箭头/滚轮/拖动按合法值步进（±${spec.frames_div}）`
      : "0 = 不限制（= 当前参数下的最大帧数）；>0 时最多加载前 N 个输出帧";
    // 切格式后立即把当前值对齐到新格式的合法值
    snapFrameLimit(node, fl, Number(fl.value), null, true);
  }
  refreshOutputInfo(node);
}

app.registerExtension({
  name: "VideoFrameMark.LoadVideoFFmpeg",

  beforeRegisterNodeDef(nodeType, nodeData) {
    // ================================================================
    // 加载视频（FFmpeg）
    // ================================================================
    if (nodeData.name === LOADER_TYPE) {
      // 从工作流恢复的节点，尺寸以保存的为准（见 onNodeCreated 中 _vfmFresh / PIN_PROP）；
      // 恢复完成后按当前格式对齐「帧数读取上限」（格式切换/工作流携带非法值都会被吸附）
      const origConfigure = nodeType.prototype.configure;
      nodeType.prototype.configure = function (info) {
        const r = origConfigure?.apply(this, arguments);
        this._vfmFresh = false;
        const lw = this.widgets?.find((w) => w.name === "帧数读取上限");
        if (lw) snapFrameLimit(this, lw, Number(lw.value), null, true);
        refreshOutputInfo(this);
        return r;
      };

      // 右键菜单：本节点从头播放 / 同步预览（所有视频从头播放，含 VHS 预览）
      const origMenu = nodeType.prototype.getExtraMenuOptions;
      nodeType.prototype.getExtraMenuOptions = function (node, options) {
        const r = origMenu?.apply(this, arguments);
        options.push({
          content: "▶ 从头播放（本节点预览）",
          callback: () => {
            const p = this._vfmPlayer;
            if (p && p.video && p.video.src) p.seekToFrame(0, true);
          },
        });
        options.push({
          content: "⏱ 同步预览（所有视频从头播放）",
          callback: () => {
            const n = syncAllPreviews();
            if (!n) this._vfmPlayer?.showHint("画布上没有正在预览的视频");
          },
        });
        return r;
      };

      const origOnNodeCreated = nodeType.prototype.onNodeCreated;
      nodeType.prototype.onNodeCreated = function () {
        const r = origOnNodeCreated?.apply(this, arguments);
        const node = this;

        const videoWidget = node.widgets?.find((w) => w.name === "video");
        if (!videoWidget) return r;

        // 「续批序号」由批次管理自动维护，对用户隐藏（仍随工作流序列化）
        hideWidget(node.widgets?.find((w) => w.name === "续批序号"));
        // 拦截并隐藏前端自动生成的原生视频预览模块（与本节点播放器重复）
        guardNativeVideoPreview(node);

        // 数值控件叠加「原视频参数」标注与「↺ 恢复默认」按钮
        for (const [name, kind] of Object.entries(ANNO_KINDS)) {
          enhanceNumberWidget(node.widgets?.find((w) => w.name === name), kind);
        }
        for (const name of Object.keys(RESET_DEFAULTS)) {
          enhanceNumberWidget(node.widgets?.find((w) => w.name === name), null);
        }

        // 「帧数读取上限」值变更：
        //   超过当前最大帧数 → 钳到最大（弹窗输入/粘贴可能绕过控件的 max）；
        //   有整除格式时：
        //     箭头/滚轮/拖动（±step 增量）→ 沿方向步进到相邻合法值（H3 即 ±17）；
        //     手动输入等跳变式改动 → 吸附到最近合法值。
        const limitWidget = node.widgets?.find((w) => w.name === "帧数读取上限");
        if (limitWidget) {
          const origLimitCb = limitWidget.callback;
          let prevVal = Number(limitWidget.value);
          limitWidget.callback = (v, ...rest) => {
            let val = Number(v) || 0;
            const m = maxLoadableFrames(node);
            if (m > 0 && val > m) {
              val = m;
              node._vfmPlayer?.showHint(`当前参数下最多可加载 ${m} 帧，已调整为 ${val}`);
            }
            const spec = node._vfmFmtSpec;
            const div = Number(spec?.frames_div) || 0;
            const remain = Number(spec?.frames_remain ?? 0);
            const step = Number(limitWidget.options?.step) || 1;
            const dir = prevVal != null ? Math.sign(val - prevVal) : 0;
            const incremental = prevVal != null && Math.abs(val - prevVal) <= step * 1.5;
            let snapped = val;
            if (div && val > 0) {
              if (incremental && dir !== 0) {
                snapped = stepLegalValue(prevVal, dir, div, remain, m);
              } else {
                snapped = snapFrameLimit(node, limitWidget, val, prevVal, false);
              }
            }
            prevVal = snapped;
            if (snapped !== val) limitWidget.value = snapped;
            // 用户主动改了这个控件：值等于最大帧数则回到自动跟随，否则进入手动模式
            node._vfmLimitLastMax = snapped === m ? m : null;
            node.graph?.setDirtyCanvas?.(true, true);
            refreshOutputInfo(node);
            return origLimitCb?.call(limitWidget, snapped, ...rest);
          };
        }

        // 其余数值控件 / 格式变化 → 刷新输出换算显示
        const recalcInfo = () => refreshOutputInfo(node);
        for (const n of ["强制帧率", "自定义宽度", "自定义高度", "跳过前X帧", "间隔"]) {
          const ww = node.widgets?.find((x) => x.name === n);
          if (ww && !ww._vfmInfoWrapped) {
            ww._vfmInfoWrapped = true;
            const oc = ww.callback;
            ww.callback = (v, ...rest) => {
              const r = oc?.call(ww, v, ...rest);
              recalcInfo();
              return r;
            };
          }
        }
        node._vfmRecalcInfo = recalcInfo;

        // 「潜空间」输出槽默认隐藏（未接 vae 时该输出恒为空，隐藏防误连）
        const latentOut = node.outputs?.[LATENT_SLOT];
        if (latentOut) latentOut.hidden = true;
        // 工作流加载路径可能不触发连接事件，延迟校正一次
        setTimeout(() => {
          const vaeIdx = node.inputs?.findIndex((i) => i?.name === "vae");
          if (vaeIdx >= 0 && node.inputs[vaeIdx].link != null && latentOut) {
            latentOut.hidden = false;
            node.graph?.setDirtyCanvas?.(true, true);
          }
        }, 200);

        // ---- 播放器 DOM 组件与节点高度管理（与 videoframemark.js v1.1.4 同款布局适配） ----
        // 新版前端布局引擎：控件带 computeLayoutSize、不带 computeSize 时，布局引擎把节点
        // 剩余空间分给控件（控件高度 = minHeight + 剩余空间）。因此这里只声明"内容至少需要
        // 多高"（getMinHeight），拉高节点的多余空间由视频区吸收（CSS .vfm-simple 的 flex:1）。
        // 旧写法 computeSize 固定高度会让拉高只在底部留白。
        node._vfmFresh = true; // 新建节点；被 configure（从工作流恢复）会置回 false
        const VIDEO_MAX_H = 300;
        const FIXED_H = 134; // 播放条 + 信息行 + 起始帧行 + 结束帧行 + 容器间距（公式估算用）
        const SIDE_PAD = 20;
        const SLOT_H = 20;

        const container = document.createElement("div");
        let domWidget = null; // 在下方创建；前面的闭包要用

        // 公式估算：视频区按宽度 × 宽高比、封顶 300 + 固定行。精简模式没有记录列表，
        // 内容高度没有"行数"这个变化维度，公式足够准。视频区是拉伸吸收区，不参与
        // 最小高度声明，因此不会出现"拉高后量出来的内容高度越来越大"的反馈回路。
        const widgetHeight = (width) => {
          const w = Math.max(0, (Number(width) || node.size?.[0] || 430) - SIDE_PAD);
          const aspect = player.videoAspect || 0;
          const vh = aspect > 0 ? Math.min(VIDEO_MAX_H, w * aspect) : VIDEO_MAX_H;
          return Math.ceil(vh + FIXED_H);
        };
        // 控件最小高度 = 内容高度 + 上下各 10 的边距 + 4 的取整余量（视频高度带小数）
        const contentMinH = () => widgetHeight(node.size?.[0] || 430) + 24;

        const desiredNodeH = () => {
          const slots = Math.max(node.outputs?.length || 0, node.inputs?.length || 0);
          return slots * SLOT_H + 102 + widgetHeight(node.size[0]) + 12;
        };

        const usesLayoutEngine = () => !!domWidget
          && typeof domWidget.computeLayoutSize === "function"
          && typeof domWidget.computeSize !== "function";

        // 刚好容纳内容（没有剩余空间）时的节点高度；控件未排版（y 未知）时退回公式估算
        const snugNodeH = () => (domWidget && domWidget.y > 0 ? domWidget.y + contentMinH() : desiredNodeH());

        // ---- 用户拉高过的节点要保住高度（属性随工作流保存，与记录帧节点同名同语义） ----
        const PIN_PROP = "vfm_user_height";
        let userPinnedH = null;
        let pinnedInited = false;

        // ---- 收口检查：把 refit 来不及处理的残余空隙补掉（模式与记录帧节点一致） ----
        // 排版稳定后用最新控件位置再贴一次；只收缩新建未被用户拉过的节点或空隙很小的情形。
        let lastOutLen = node.outputs.length;
        const tighten = () => {
          if (!usesLayoutEngine() || !(domWidget?.y > 0) || userPinnedH != null) return false;
          const removedOutputs = node.outputs.length < lastOutLen;
          lastOutLen = node.outputs.length;
          const target = snugNodeH();
          const slack = node.size[1] - target;
          if (slack > 0.5 && (node._vfmFresh || removedOutputs || slack <= SLOT_H + 4)) {
            node.setSize([node.size[0], target]);
            node.graph?.setDirtyCanvas?.(true, true);
            return true;
          }
          return false;
        };
        let tightenSeq = 0;
        const tightenSoon = () => {
          if (!usesLayoutEngine()) return;
          const seq = ++tightenSeq;
          for (let i = 1; i <= 10; i++) {
            setTimeout(() => { if (seq === tightenSeq) tighten(); }, i * 60);
          }
        };

        // 第一次 refit 一定晚于 configure（触发源都是异步的或用户操作），属性和尺寸已恢复
        const refitSize = () => {
          if (usesLayoutEngine()) {
            if (!pinnedInited) {
              pinnedInited = true;
              const saved = Number(node.properties?.[PIN_PROP]);
              // 工作流带着用户保存的高度 → 沿用（新建节点无此属性 → 自动贴合）
              if (Number.isFinite(saved) && saved > 0 && node.size[1] >= saved - 2) userPinnedH = node.size[1];
            }
            const target = snugNodeH();
            if (target >= node.size[1]) return; // 需要更多空间：布局引擎下一帧自动撑高
            const keep = userPinnedH != null && node.size[1] >= userPinnedH - 2;
            node.setSize([node.size[0], keep ? Math.max(target, userPinnedH) : target]);
            node.graph?.setDirtyCanvas?.(true, true);
            return;
          }
          // 旧版前端：控件高度固定，按控件底边到节点底边的空隙判断是否回缩
          const target = desiredNodeH();
          if (target >= node.size[1]) return;
          const w0 = node.widgets?.find((x) => x.name === "vfm_player");
          const slack = w0 ? node.size[1] - ((w0.y || 0) + (w0.computedHeight || 0)) : 0;
          if (slack >= -4 && slack < 40) {
            node.setSize([node.size[0], target]);
            node.graph?.setDirtyCanvas?.(true, true);
          }
        };

        const player = new VideoFramePlayer(container, {
          records: false,
          onResize() {
            refitSize(); // 视频宽高比就绪/变化
            tightenSoon();
          },
          onRefresh: () => importLatestOutput(),
        });
        node._vfmPlayer = player;

        domWidget = node.addDOMWidget("vfm_player", "vfm-player", container, {
          serialize: false,
          hideOnZoom: false,
          getMinHeight: () => contentMinH(),
          afterResize: () => {
            // 只认"用户拖角缩放"（canvas.resizing_node === 本节点）；布局自动撑高不算
            if (!usesLayoutEngine() || app.canvas?.resizing_node !== node) return;
            if (node.size[1] >= snugNodeH() + 2) {
              // 拉得比贴合高度高：记下并随工作流保存
              userPinnedH = node.size[1];
              node.properties[PIN_PROP] = node.size[1];
            } else {
              // 拖回贴合高度以内：恢复自动贴合
              userPinnedH = null;
              if (PIN_PROP in node.properties) delete node.properties[PIN_PROP];
            }
          },
        });
        if (!usesLayoutEngine()) {
          // 旧版前端：沿用固定高度写法
          domWidget.computeSize = (width) => [width, widgetHeight(width)];
        }
        node._vfmRefit = refitSize;
        node._vfmTighten = tighten;

        // ---- 「格式」联动 ----
        const fmtWidget = node.widgets?.find((w) => w.name === "格式");
        const fmtSpecs = nodeData?.input?.required?.["格式"]?.[1]?.specs
          || nodeData?.input?.optional?.["格式"]?.[1]?.specs || {};
        if (fmtWidget) {
          const origFmtCb = fmtWidget.callback;
          fmtWidget.callback = function (value) {
            origFmtCb?.apply(this, arguments);
            applyFormatSpec(node, value, fmtSpecs[value]);
          };
          applyFormatSpec(node, fmtWidget.value, fmtSpecs[fmtWidget.value]);
        }

        // ---- 加载视频与元数据（文件模式，复用 /videoframemark/info 路由） ----
        let loadSeq = 0;
        async function loadVideo() {
          const seq = ++loadSeq;
          const { filename, subfolder, type } = parseFileValue(videoWidget.value);
          if (!filename || filename === NO_VIDEO_PLACEHOLDER) {
            node._vfmSrcInfo = null; // 清空数值标注的「原视频参数」
            player.showHint("请上传或选择视频文件");
            return;
          }

          const params = new URLSearchParams({ filename, subfolder, type });
          const url = api.apiURL(`/view?${params.toString()}`);

          let info = null;
          try {
            const res = await api.fetchApi(`/videoframemark/info?${params.toString()}`);
            if (res.ok) info = await res.json();
          } catch (e) {
            console.warn("[VideoFrameMark] 获取视频信息失败：", e);
          }
          if (seq !== loadSeq) return; // 期间又切换了视频，丢弃本次结果

          if (!info || info.error) {
            // 元数据接口不可用时降级：仅播放，不显示帧信息与「原参数」标注
            node._vfmSrcInfo = null;
            player.setVideo(url, { fps: 0, total_frames: 0 });
            return;
          }
          node._vfmSrcInfo = info; // 数值控件标注的数据源（原 fps / 总帧数 / 宽高）
          player.setVideo(url, info); // 先按原片初始化时间线
          refreshOutputInfo(node);    // 再按当前参数重标定为输出坐标系
          refitSize(); // 视频宽高比可能变化，校正节点高度
          tightenSoon();
          node.setSize([node.size[0], node.size[1]]); // 触发重绘
        }

        const origVideoCb = videoWidget.callback;
        videoWidget.callback = function () {
          origVideoCb?.apply(this, arguments);
          loadVideo();
        };

        // ---- 「⟳ 最新输出」：把 output 目录最近生成的视频导入本节点 ----
        async function importLatestOutput() {
          let data = null;
          try {
            const res = await api.fetchApi("/videoframemark/import_latest_output", { method: "POST" });
            if (res.ok) data = await res.json();
          } catch (e) {
            console.warn("[VideoFrameMark] 导入最新输出视频失败：", e);
          }
          if (!data || data.error) {
            player.showHint(data?.error ? `导入失败：${data.error}` : "output 目录暂无视频");
            return;
          }
          const vals = videoWidget.options?.values;
          if (Array.isArray(vals) && !vals.includes(data.filename)) {
            vals.push(data.filename);
            vals.sort();
          }
          videoWidget._vfmKeepValue = true; // 豁免 combo 值兜底的覆盖
          videoWidget.value = data.filename;
          loadVideo();
          player.showHint(`已导入：${data.source || data.filename}`);
        }

        // 上传/拖入视频后 combo 值更新有延迟，稍作等待再加载
        setTimeout(loadVideo, 100);

        // video combo 值兜底（共享实现见 common.js）
        ensureVideoValue(videoWidget, !!videoWidget._vfmKeepValue);
        setTimeout(() => ensureVideoValue(videoWidget, !!videoWidget._vfmKeepValue), 500);

        // 初始尺寸
        const initH = desiredNodeH();
        if (node.size[0] < 430 || node.size[1] < initH) {
          node.setSize([Math.max(node.size[0], 430), Math.max(node.size[1], initH)]);
        }

        return r;
      };

      // ---- vae 连接变化 → 显示/隐藏「潜空间」输出槽 ----
      const origOnConnectionsChange = nodeType.prototype.onConnectionsChange;
      nodeType.prototype.onConnectionsChange = function (side, slot, isCon, linkInfo, io) {
        origOnConnectionsChange?.apply(this, arguments);
        if (side !== LiteGraph.INPUT) return;
        const vaeIdx = this.inputs?.findIndex((i) => i?.name === "vae");
        if (vaeIdx < 0 || slot !== vaeIdx) return;
        const latentOut = this.outputs?.[LATENT_SLOT];
        if (!latentOut) return;
        if (isCon) {
          latentOut.hidden = false;
        } else if (!latentOut.hidden) {
          // 断开 vae 时收起潜空间口；若其上还有连线则一并断开（输出已恒为空）
          if (latentOut.links?.length) this.disconnectOutput(LATENT_SLOT);
          latentOut.hidden = true;
        }
        this.graph?.setDirtyCanvas?.(true, true);
      };
    }

    // ================================================================
    // 批次管理（视频）
    // ================================================================
    else if (nodeData.name === SPLITTER_TYPE) {
      injectLocalStyle();
      const origOnNodeCreated = nodeType.prototype.onNodeCreated;
      nodeType.prototype.onNodeCreated = function () {
        const r = origOnNodeCreated?.apply(this, arguments);
        const node = this;
        // 批次进度显示（后端每轮执行后经 onExecuted 更新）
        const box = document.createElement("div");
        box.className = "vfm-batch-box";
        box.textContent = "待执行：将加载第 1 批";
        const w = node.addDOMWidget("vfm_batch_info", "vfm-batch-info", box, {
          serialize: false,
          hideOnZoom: false,
        });
        w.computeSize = (width) => [width, 26];
        node._vfmBatchBox = box;
        return r;
      };

      const origOnExecuted = nodeType.prototype.onExecuted;
      nodeType.prototype.onExecuted = function (message) {
        origOnExecuted?.apply(this, arguments);
        const info = message?.vfm_batch?.[0];
        if (info && this._vfmBatchBox) {
          this._vfmBatchBox.textContent =
            `下一轮加载：第 ${info["下一批"]} 批（每批 ${info["每批帧数"]} 帧）`;
        }
      };
    }
  },
});
