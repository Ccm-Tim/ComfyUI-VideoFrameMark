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
      this._vfmFresh = false; // 从工作流数据恢复的节点，尺寸以保存的为准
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
      node._vfmFresh = true; // 新建节点；随后若被 configure（从工作流恢复）会置回 false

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
      let domWidget = null; // 在下方创建；前面的闭包要用

      const widgetHeight = (width) => {
        const w = Math.max(0, (Number(width) || node.size?.[0] || 430) - SIDE_PAD);
        const aspect = player.videoAspect || 0;
        const vh = aspect > 0 ? Math.min(VIDEO_MAX_H, w * aspect) : VIDEO_MAX_H;
        const rows = player.entries.length;
        const listH = rows > 0 ? Math.min(rows, 6) * ROW_H - 4 : LIST_MIN_H;
        return Math.ceil(vh + FIXED_H + listH);
      };

      // 节点高度估算 = 插口区 + 播放器控件 + 底部余量（用于初始尺寸；新布局引擎下的贴合高度见 snugNodeH）
      const desiredNodeH = () => {
        const slots = Math.max(BASE_INPUT_SLOTS, node.outputs?.length || 0);
        return slots * SLOT_H + 102 + widgetHeight(node.size[0]) + 12;
      };

      // ---- 新版前端（实测 ComfyUI 前端 1.59.6）----
      // 控件带 computeLayoutSize、不带 computeSize 时，布局引擎把节点的剩余空间分给控件：
      //   控件高度 = minHeight + 剩余空间。
      // 所以这里只声明"内容至少需要多高"（getMinHeight）：节点被拉高时多出来的空间全给播放器，
      // 记录帧列表（flex:1）随之变高。旧写法 domWidget.computeSize = ... 在新版里会让控件变成
      // 固定高度、不参与剩余空间分配，拉高节点只会在底部留白。
      const usesLayoutEngine = () => !!domWidget
        && typeof domWidget.computeLayoutSize === "function"
        && typeof domWidget.computeSize !== "function";

      // 内容实际需要的高度（新布局引擎下用它）。直接量 DOM：各区块的真实高度 + 列表前 MAX_ROWS 行的真实高度
      // + 容器间距。公式是按旧版前端手工校准的，换一版字号 / 行高变了就会偏，行数一多列表被截断。
      // 列表高度按"行"累加而不是读列表自身的 scrollHeight：节点被拉高后列表会被拉伸，读它会越量越大。
      // 量不到（元素还没挂到页面上）时退回公式。结果按 宽度 / 视频宽高比 / 行数 缓存，内容变了才重量。
      const MAX_ROWS = 6;
      const GAP = 6;        // 容器内各区块的间距（.vfm-container 的 gap）
      const ROW_GAP = 4;    // 记录行之间的间距（.vfm-list 的 gap）
      let measured = null;
      const contentHeight = () => {
        const width = node.size?.[0] || 430;
        const aspect = player.videoAspect || 0;
        const rows = player.entries.length;
        const thumbs = player.entries.reduce((s, e) => s + (e.thumb ? 1 : 0), 0); // 缩略图是异步补抓的，到位后重量一次
        if (measured && measured.width === width && measured.aspect === aspect && measured.rows === rows && measured.thumbs === thumbs) {
          return measured.h;
        }
        let h = 0;
        try {
          const kids = [...container.children];
          const list = player.listEl;
          const shown = Math.min(rows, MAX_ROWS);
          if (container.isConnected && list && kids.length && list.children.length === rows
              && (shown === 0 || [...list.children].slice(0, shown).every((k) => k.offsetHeight > 0))) {
            let content = 0;
            for (const k of kids) {
              if (k !== list) {
                content += k.offsetHeight;
                continue;
              }
              // 空列表：提示行的高度，至少 LIST_MIN_H
              content += shown === 0 ? Math.max(LIST_MIN_H, list.children[0]?.offsetHeight || 0)
                : [...list.children].slice(0, shown).reduce((s, k) => s + k.offsetHeight, 0) + (shown - 1) * ROW_GAP;
            }
            content += (kids.length - 1) * GAP;
            if (content > 0) h = Math.ceil(content);
          }
        } catch (e) { /* 量不到就用公式 */ }
        if (!h) h = widgetHeight(width);
        measured = { width, aspect, rows, thumbs, h };
        return h;
      };
      // 控件高度 = 内容高度 + 上下各 10 的边距 + 4 的取整余量：DOM 元素高 = 控件高 − 2×margin(10)。
      // 视频高度带小数（宽度 × 宽高比），不留余量列表底部会被截掉 1~2 像素。
      const contentMinH = () => contentHeight() + 24;
      // 刚好容纳内容（没有剩余空间）时的节点高度 = 控件顶边 + 控件最小高度；
      // 控件还没排过版（y 未知）时退回公式估算
      const snugNodeH = () => (domWidget && domWidget.y > 0 ? domWidget.y + contentMinH() : desiredNodeH());

      // ---- 用户拉高过的节点要保住高度 ----
      // 之后记录帧增删时不再把节点缩回去，多出来的空间留给列表。
      // 只认"用户拖角缩放"（那时 canvas.resizing_node === 本节点）；布局引擎自动撑高、本插件自己回缩都不算。
      // 这个意图写进节点属性 PIN_PROP（随工作流一起保存），重新打开工作流时直接读，不靠估算：
      // 加载初期控件还没排版、节点尺寸还在动画、缩略图没到位，任何"比估算高度高就算拉过"的判断都会误判。
      const PIN_PROP = "vfm_user_height";
      let userPinnedH = null;

      // ---- 收口检查：把 refit 来不及处理的残余空隙补掉 ----
      // refit 在记录变化的那一刻同步执行，那时输出插口刚增删、控件还没重新排版（控件顶边 y 要等
      // 下一次排版才更新），按当时的 y 算出的贴合高度会差整数个插口行高——删一条记录后底部残留约 20px。
      // tighten 在排版稳定后用最新的位置再贴一次。只在两种情况下收缩：新建且没被用户拉过的节点
      // （始终贴合内容）；本轮输出插口减少过，或残留不超过一个插口行高（避免和排版互相拉扯）。
      // 用户拉高过的（userPinnedH 有值）一律不动。返回是否实际收缩了。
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
      // 排版发生在画布重绘时，而本插件的改动（输出插口增删）会触发重绘，所以收口检查在改动后
      // 延续约 600ms、每 60ms 查一次；期间新的改动会让旧的一轮检查作废。挂在节点绘制钩子上不可靠：
      // 其他扩展会直接覆盖 onDrawForeground（实测被徽章扩展覆盖），收口就再也不执行了。
      let tightenSeq = 0;
      const tightenSoon = () => {
        if (!usesLayoutEngine()) return;
        const seq = ++tightenSeq;
        for (let i = 1; i <= 10; i++) {
          setTimeout(() => { if (seq === tightenSeq) tighten(); }, i * 60);
        }
      };

      // 第一次 refit 一定晚于 configure（所有触发源都是异步的或用户操作），所以那时属性和尺寸都已恢复
      let pinnedInited = false;
      const refitSize = () => {
        if (usesLayoutEngine()) {
          if (!pinnedInited) {
            pinnedInited = true;
            const saved = Number(node.properties?.[PIN_PROP]);
            // 从工作流恢复的节点带着用户保存的高度 → 沿用（新建节点没有这个属性 → 自动贴合）
            if (Number.isFinite(saved) && saved > 0 && node.size[1] >= saved - 2) userPinnedH = node.size[1];
          }
          const target = snugNodeH();
          if (target >= node.size[1]) return; // 需要更多空间：布局引擎下一帧自动撑高
          // 节点仍不低于用户拖出来的高度 → 保留用户的高度；否则贴合内容
          const keep = userPinnedH != null && node.size[1] >= userPinnedH - 2;
          node.setSize([node.size[0], keep ? Math.max(target, userPinnedH) : target]);
          node.graph?.setDirtyCanvas?.(true, true);
          return;
        }
        // 旧版前端：控件高度固定，按控件底边到节点底边的空隙判断是否回缩。
        // 布局"只增不减"：内容变高时下一帧自动撑高；内容变矮（删记录/换矮视频/输出插口减少）时，
        // 若节点底部没有用户预留的额外空间（slack 很小），同步回缩，避免留下大片空白。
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
        onChange(frames) {
          if (recWidget) {
            recWidget.value = JSON.stringify(frames.map((f) => ({ frame: f })));
          }
          syncRecordOutputs(node, frames);
          refitSize();
          tightenSoon();
          node.graph?.setDirtyCanvas?.(true, true);
        },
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
          if (!usesLayoutEngine() || app.canvas?.resizing_node !== node) return;
          if (node.size[1] >= snugNodeH() + 2) {
            // 拉得比贴合高度高：记下这个高度，并写进节点属性随工作流保存
            userPinnedH = node.size[1];
            node.properties[PIN_PROP] = node.size[1];
          } else {
            // 拖回贴合高度以内（更矮会被布局引擎顶回）：恢复自动贴合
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
          tightenSoon();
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
