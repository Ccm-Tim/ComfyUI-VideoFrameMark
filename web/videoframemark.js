/**
 * ComfyUI-VideoFrameMark 前端扩展
 * 为「加载视频（帧标记）」节点挂载帧级播放器与记录帧面板：
 *  - 隐藏前端自动生成的原生视频预览模块（与本节点播放器重复）
 *  - 记录帧列表每条记录对应一个独立的图像输出插口（可单独拉线预览/保存）
 *  - 上游输入（视频/图像/音频）执行后自动加载 temp 预览
 */
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { VideoFramePlayer } from "./player.js";

const NODE_TYPE = "VideoFrameMark_LoadVideo";
const BASE_OUTPUT_COUNT = 7; // 视频/图像/音频/帧率/位深度/总帧数/记录帧图像
// 与后端 nodes.py 的 NO_VIDEO_PLACEHOLDER 保持完全一致（修改需两处同步）。
// 前端用它精确判断「video 控件当前值是占位符」而非真实文件，避免靠文案开头猜测。
const NO_VIDEO_PLACEHOLDER = "（未上传视频：请接入上游输入，或上传视频文件）";

/** 解析 widget 值，如 "sub/dir/xx.mp4 [input]" → { filename, subfolder, type } */
function parseFileValue(value) {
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

function hideWidget(widget) {
  if (!widget) return;
  widget.hidden = true;
  widget.computeSize = () => [0, -4];
  if (widget.element) widget.element.style.display = "none";
}

/** 判断是否为前端自动生成的原生视频预览 widget */
function isNativeVideoWidget(w) {
  return !!w && (w.name === "video-preview" || (w.type === "video" && w.name !== "vfm_player"));
}

/**
 * 彻底中和原生视频预览 widget。
 * 仅设 hidden/computeSize 不够：该 widget 带 computeLayoutSize（竖屏视频会返回
 * 很大的 minHeight），litegraph 布局每帧检查控件总高并"只增不减"地撑高节点，
 * 必须连 computeLayoutSize 一起清零。
 */
function neutralizeWidget(w) {
  if (!w) return;
  w.hidden = true;
  w.computeSize = () => [0, -4];
  w.computeLayoutSize = () => ({ minHeight: 0, minWidth: 0 });
  if (w.element) w.element.style.display = "none";
}

function sweepNativeVideoWidgets(node) {
  let found = false;
  node.widgets?.forEach((w) => {
    if (isNativeVideoWidget(w)) { neutralizeWidget(w); found = true; }
  });
  return found;
}

/**
 * 隐藏前端为 video_upload 自动生成的原生预览 widget（v0.33.3 中名为 video-preview）。
 * 该 widget 在执行完成/视频元数据就绪后才被创建，可能晚于节点创建数秒，
 * 因此包装 addDOMWidget 即时拦截 + 短轮询兜底，双保险。
 */
function guardNativeVideoPreview(node) {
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
 * 同步记录帧独立输出插口（BASE_OUTPUT_COUNT 之后，每个记录帧一个 IMAGE 输出）。
 * 采用前后缀 diff：删除中间段时仅断开被删行的连线，其余连线随插口平移保持有效。
 */
function syncRecordOutputs(node, frames) {
  // 工作流恢复场景：动态输出已由序列化还原（含连线），数量一致则直接认领，避免重复添加
  if (node._vfmOutFrames === undefined && node.outputs.length > BASE_OUTPUT_COUNT) {
    if (node.outputs.length - BASE_OUTPUT_COUNT === frames.length) {
      node._vfmOutFrames = [...frames];
      frames.forEach((f, i) => {
        const out = node.outputs[BASE_OUTPUT_COUNT + i];
        if (out) out.name = `记录帧${i + 1}·帧${f}`;
      });
      return;
    }
    while (node.outputs.length > BASE_OUTPUT_COUNT) {
      node.removeOutput(node.outputs.length - 1);
    }
  }
  const cur = node._vfmOutFrames || [];
  if (cur.length === frames.length) {
    if (cur.every((f, i) => f === frames[i])) return;
    // 数量不变 = 仅修改帧号 → 只更新标签，不动插口与连线
    frames.forEach((f, i) => {
      const out = node.outputs[BASE_OUTPUT_COUNT + i];
      if (out) out.name = `记录帧${i + 1}·帧${f}`;
    });
    node._vfmOutFrames = [...frames];
    node.graph?.setDirtyCanvas?.(true, true);
    return;
  }
  // 数量变化 = 增删记录：前后缀 diff，仅断开被删行的连线，其余随插口平移保持有效
  let pre = 0;
  while (pre < cur.length && pre < frames.length && cur[pre] === frames[pre]) pre++;
  let suf = 0;
  while (suf < cur.length - pre && suf < frames.length - pre
         && cur[cur.length - 1 - suf] === frames[frames.length - 1 - suf]) suf++;

  const removed = cur.length - pre - suf;
  const added = frames.length - pre - suf;
  for (let i = 0; i < removed; i++) node.removeOutput(BASE_OUTPUT_COUNT + pre);
  for (let i = 0; i < added; i++) {
    node.addOutput(`记录帧${pre + i + 1}·帧${frames[pre + i]}`, "IMAGE");
  }
  // 序号可能整体平移，统一刷新标签（不改连线，连线按 slot 索引跟随）
  frames.forEach((f, i) => {
    const out = node.outputs[BASE_OUTPUT_COUNT + i];
    if (out) out.name = `记录帧${i + 1}·帧${f}`;
  });
  node._vfmOutFrames = [...frames];
  node.graph?.setDirtyCanvas?.(true, true);
}

app.registerExtension({
  name: "VideoFrameMark.LoadVideo",

  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== NODE_TYPE) return;

    // ---- 旧版工作流迁移：修正 widgets_values 错位 ----
    // 前端自动添加的 upload / video-preview 控件会随工作流序列化（值为 "image"、"" 等），
    // 旧版保存的数组按位置读入新版控件列表时会把这些值错灌进 fps 等控件。
    // 目标布局: [video, start_frame, recorded_frames, fps, ...其余原样]
    const origConfigure = nodeType.prototype.configure;
    nodeType.prototype.configure = function (info) {
      const wv = info?.widgets_values;
      if (Array.isArray(wv) && wv.length >= 2) {
        const isRecJson = (v) => typeof v === "string" && v.trim().startsWith("[");
        const isNum = (v) => typeof v === "number" && Number.isFinite(v);
        const looksRight =
          typeof wv[0] === "string" && !isRecJson(wv[0]) && isNum(wv[1])
          && (wv.length < 3 || isRecJson(wv[2]))
          && (wv.length < 4 || isNum(wv[3]) || wv[3] === undefined);
        if (!looksRight) {
          const video = wv.find((v) => typeof v === "string" && !isRecJson(v) && v !== "image" && v !== "") ?? "";
          const start = isNum(wv[1]) ? wv[1] : 0;
          const rec = wv.find(isRecJson) ?? "[]";
          const fps = wv.find((v, i) => i >= 2 && isNum(v) && v > 0 && v <= 1000) ?? 24;
          info.widgets_values = [video, start, rec, fps];
        }
      }
      const r = origConfigure?.apply(this, arguments);
      // 恢复后 video 值兜底（见 onNodeCreated 中 ensureVideoValue 的说明）
      const vw = this.widgets?.find((w) => w.name === "video");
      if (vw) {
        const vals = typeof vw.options?.values === "function" ? vw.options.values() : vw.options?.values;
        const cur = vw.value;
        if (cur == null || (Array.isArray(vals) && vals.length && !vals.includes(cur))) {
          vw.value = (Array.isArray(vals) && vals[0]) ?? "";
        }
      }
      return r;
    };

    // ---- 上游输入执行后：加载 temp 预览 ----
    const origOnExecuted = nodeType.prototype.onExecuted;
    nodeType.prototype.onExecuted = function (message) {
      origOnExecuted?.apply(this, arguments);
      const prev = message?.vfm_preview?.[0];
      if (!prev || !this._vfmPlayer) return;
      const params = new URLSearchParams({
        filename: prev.filename,
        subfolder: prev.subfolder || "",
        type: prev.type || "temp",
      });
      const info = message?.vfm_info?.[0] || {};
      this._vfmPlayer.setVideo(api.apiURL(`/view?${params.toString()}`), info);
      this._vfmRefit?.();
    };

    const origOnNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = origOnNodeCreated?.apply(this, arguments);
      const node = this;

      const videoWidget = node.widgets?.find((w) => w.name === "video");
      const startWidget = node.widgets?.find((w) => w.name === "start_frame");
      const recWidget = node.widgets?.find((w) => w.name === "recorded_frames");
      if (!videoWidget) return r;

      // 记录帧 JSON 由面板自动维护，对用户隐藏（仍会随工作流序列化）
      hideWidget(recWidget);
      // 拦截并隐藏前端自动生成的原生视频预览模块（与本节点播放器重复）
      guardNativeVideoPreview(node);

      // ---- 播放器 DOM 组件与节点高度管理 ----
      // 高度公式按真实渲染测量校准（容器 gap 6、记录行 68/行、视频区按宽高比封顶 300），
      // 避免"预留高度 > 实际渲染高度"在节点底部留出空白。
      const VIDEO_MAX_H = 300;
      const ROW_H = 68;      // 记录行 64 + 行距 4
      const FIXED_H = 122;   // 播放条+信息行+跳转行+列表头+容器间距（实测校准）
      const LIST_MIN_H = 30; // 空列表提示行
      const SIDE_PAD = 20;   // DOM widget 左右内边距（实测：节点宽430 → 内容宽410）
      const SLOT_H = 20;     // 每个输出插口占的纵向空间（实测）
      const BASE_INPUT_SLOTS = 3; // 视频/图像/音频输入插口

      const container = document.createElement("div");

      const widgetHeight = (width) => {
        const w = Math.max(0, (Number(width) || node.size?.[0] || 430) - SIDE_PAD);
        const aspect = player.videoAspect || 0;
        const vh = aspect > 0 ? Math.min(VIDEO_MAX_H, w * aspect) : VIDEO_MAX_H;
        const rows = player.entries.length;
        const listH = rows > 0 ? Math.min(rows, 6) * ROW_H - 4 : LIST_MIN_H;
        return Math.ceil(vh + FIXED_H + listH);
      };

      // 节点期望总高 = 插口区 + 播放器控件 + 底部余量（与 litegraph 布局实测一致）
      const desiredNodeH = () => {
        const slots = Math.max(BASE_INPUT_SLOTS, node.outputs?.length || 0);
        return slots * SLOT_H + 102 + widgetHeight(node.size[0]) + 12;
      };

      // litegraph 布局"只增不减"：内容变高时下一帧自动撑高，无需干预；
      // 内容变矮（删记录/换矮视频/输出插口减少）时，若节点底部没有用户预留的
      // 额外空间（slack 很小），同步回缩，避免留下大片空白。
      const refitSize = () => {
        const target = desiredNodeH();
        if (target >= node.size[1]) return; // 长高交给布局循环
        const w0 = node.widgets?.find((x) => x.name === "vfm_player");
        const slack = w0 ? node.size[1] - ((w0.y || 0) + (w0.computedHeight || 0)) : 0;
        if (slack >= -4 && slack < 40) {
          node.setSize([node.size[0], target]);
          node.graph?.setDirtyCanvas?.(true, true);
        }
      };

      const player = new VideoFramePlayer(container, {
        onChange(frames) {
          if (recWidget) {
            recWidget.value = JSON.stringify(frames.map((f) => ({ frame: f })));
          }
          syncRecordOutputs(node, frames);
          refitSize();
          node.graph?.setDirtyCanvas?.(true, true);
        },
        onResize() {
          refitSize(); // 视频宽高比就绪/变化
        },
        onRefresh: () => importLatestOutput(),
      });
      node._vfmPlayer = player;

      const domWidget = node.addDOMWidget("vfm_player", "vfm-player", container, {
        serialize: false,
        hideOnZoom: false,
      });
      domWidget.computeSize = (width) => [width, widgetHeight(width)];
      node._vfmRefit = refitSize;

      // ---- 加载视频与元数据（文件模式） ----
      // 记录帧恢复与视频解耦：即使没上传视频（上游输入场景），保存的记录帧也要恢复成记录行
      let restored = false;
      const restoreEntries = () => {
        if (restored) return;
        restored = true;
        let saved = [];
        try { saved = JSON.parse(recWidget?.value || "[]"); } catch (e) { /* 忽略 */ }
        if (Array.isArray(saved) && saved.length) {
          player.setEntries(saved);
          syncRecordOutputs(node, player.getFrames());
          refitSize();
        }
      };

      let loadSeq = 0;
      async function loadVideo() {
        const seq = ++loadSeq;
        const { filename, subfolder, type } = parseFileValue(videoWidget.value);
        if (!filename || filename === NO_VIDEO_PLACEHOLDER) { restoreEntries(); return; }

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
          // 元数据接口不可用时降级：仅播放，不启用帧功能
          player.setVideo(url, { fps: 0, total_frames: 0 });
          restoreEntries();
          return;
        }
        player.setVideo(url, info);
        restoreEntries(); // 在 setVideo 之后恢复，钳位与缩略图按新视频结算

        // 起始帧定位（不自动播放）
        const start = parseInt(startWidget?.value, 10);
        if (Number.isFinite(start) && start > 0) player.seekToFrame(start, false);

        refitSize(); // 视频宽高比 / 记录数可能变化，校正节点高度
        node.setSize([node.size[0], node.size[1]]); // 触发重绘
      }

      const origCb = videoWidget.callback;
      videoWidget.callback = function () {
        origCb?.apply(this, arguments);
        loadVideo();
      };

      // ---- 「⟳ 最新输出」：把 output 目录最近生成的视频导入本节点 ----
      // 后端把文件复制到 input 并返回元数据；之后与手动上传行为完全一致，
      // 记录帧帧号与执行结果不会错位。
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
        // 文件名加入 combo 可选列表（数组时），消除前端“值不在列表”红框
        const vals = videoWidget.options?.values;
        if (Array.isArray(vals) && !vals.includes(data.filename)) {
          vals.push(data.filename);
          vals.sort();
        }
        videoWidget._vfmKeepValue = true; // 豁免 ensureVideoValue 的兜底覆盖
        videoWidget.value = data.filename;
        loadVideo();
        player.showHint(`已导入：${data.source || data.filename}`);
      }

      // 起始帧 widget 改动时联动定位
      if (startWidget) {
        const origStartCb = startWidget.callback;
        startWidget.callback = function () {
          origStartCb?.apply(this, arguments);
          const f = parseInt(startWidget.value, 10);
          if (Number.isFinite(f)) player.seekToFrame(f, false);
        };
      }

      // 上传/拖入视频后 combo 值更新有延迟，稍作等待再加载
      setTimeout(loadVideo, 100);

      // 给 video 控件值兜底：input 目录无视频时组合框可能无值，序列化丢键会导致
      // 服务端 "Required input is missing: video"（即使已接入上游输入）；
      // 值不在可选列表（如工作流从别处拷来）时静默改成第一个可选项，
      // 消除前端"值无效"的节点红框提示。
      const ensureVideoValue = () => {
        if (videoWidget._vfmKeepValue) return; // 刚导入的 output 视频真实存在于 input，保留
        const vals = typeof videoWidget.options?.values === "function"
          ? videoWidget.options.values() : videoWidget.options?.values;
        const cur = videoWidget.value;
        if (cur == null || (Array.isArray(vals) && vals.length && !vals.includes(cur))) {
          videoWidget.value = (Array.isArray(vals) && vals[0]) ?? "";
        }
      };
      ensureVideoValue();
      setTimeout(ensureVideoValue, 500);

      // 给一个合适的初始尺寸（高度按内容公式计算，避免初始即留白）
      const initH = desiredNodeH();
      if (node.size[0] < 430 || node.size[1] < initH) {
        node.setSize([Math.max(node.size[0], 430), Math.max(node.size[1], initH)]);
      }

      return r;
    };
  },
});
