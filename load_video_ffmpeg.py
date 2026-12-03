# -*- coding: utf-8 -*-
"""
ComfyUI-VideoFrameMark 「加载视频（FFmpeg）」+「批次管理（视频）」节点
================================================================================
独立实现的进阶视频加载节点：

  - 功能：上传/选择视频文件 → 可选强制帧率、自定义宽高、帧数读取上限、
    跳过前X帧、间隔采样，并按目标生成模型的技术要求做尺寸对齐与帧数对齐（格式）
  - 输出：图像 IMAGE / 潜空间 LATENT（接入 vae 时）/ 遮罩 MASK / 音频 AUDIO / 视频信息
  - 解码：PyAV（FFmpeg 库的 Python 绑定，ComfyUI 自带依赖），无子进程、零新增依赖
  - 批次管理：配合「批次管理（视频）」节点把长视频按「每批帧数」分批。
    每轮队列只解码当前批次的帧段：先按帧时间换算出本批首帧的时间戳，
    用 PyAV seek 直达最近的前置关键帧，再顺序解码拾取本批帧；取完一批后
    自动把当前工作流重新入队（续批序号 +1）加载下一批，直到整个序列取完。

实现说明（原创性声明）
--------------------------------------------------------------------------------
本模块为原创代码：未复制、翻译或改写任何第三方插件（含 ComfyUI-VideoHelperSuite）
的源码。涉及的外部事实仅有：
  1. ComfyUI 公开接口（NODE_CLASS_MAPPINGS 注册、PromptServer 队列元组格式、
     comfy.utils.common_upscale / ProgressBar、VAE 的 downscale_ratio 属性）；
  2. 各生成模型公开的技术约束（建议帧率、宽高对齐步长、帧数整除要求），
     详见 FORMAT_SPECS 注释；
  3. FFmpeg 像素格式命名中含 alpha 通道的通用命名（yuva/rgba/bgra 等）。

采样语义（本文档化的自有定义）
--------------------------------------------------------------------------------
把视频视为恒定帧率（CFR）的源帧序列 0..N-1：
  1. 强制帧率 R>0：先重采样到输出时间线，输出帧 j 取源帧 floor(j*fps源/R)。
     降采样时丢帧；升采样时相邻输出帧映射到同一源帧，复用上一帧（不重复解码）。
  2. 跳过前X帧 S：丢弃输出时间线的前 S 个输出帧。
  3. 间隔 n：在剩余输出序列中每隔 n 取 1（即仅保留 j 满足 (j-S) % n == 0）。
  4. 帧数读取上限 C>0：加载序列最多取前 C 个输出帧。
  5. 批次管理把最终加载序列按「每批帧数」切成分批，批 k 为 [k*每批, (k+1)*每批)。
"""

import math
import os
import uuid
import logging

import numpy as np
import torch

import folder_paths
import av  # PyAV：ComfyUI 自带依赖

try:
    from comfy.utils import ProgressBar, common_upscale
except Exception:  # noqa  - 极旧版本兜底
    ProgressBar = None
    common_upscale = None

try:
    from server import PromptServer
except Exception:  # noqa  - 非 ComfyUI 运行环境（单元测试等）
    PromptServer = None

from .nodes import NO_VIDEO_PLACEHOLDER

# 与 ComfyUI 前端一致的整数安全上限（JS Number.MAX_SAFE_INTEGER）
SAFE_MAX = 2 ** 53 - 1
MAX_DIM = 8192

# 批次管理器 / 加载器的注册类型名（重排队时用于在提示词中定位节点）
_LOADER_TYPE = "VideoFrameMark_LoadVideoFFmpeg"

# 源像素格式含 alpha 通道的命名特征（FFmpeg 像素格式通用命名）
_ALPHA_PIX_HINTS = ("yuva", "rgba", "bgra", "gbra", "argb", "abgr")


# =====================================================================
# 格式表：各生成模型对输入视频的公开技术约束
# =====================================================================
# 字段说明（自命名）：
#   fps_hint    —— 模型训练/推荐的输入帧率（0/缺省 = 不建议强制）
#   size_step   —— 宽高需对齐的步长（通常等于该模型 VAE 的空间下采样倍数）
#   size_hint_w/h —— 该模型常用的推荐分辨率（仅作 tooltip 建议）
#   frames_div / frames_remain —— 帧数整除要求：加载帧数 % frames_div == frames_remain
#     （源于模型潜空间的时间维压缩结构，如因果卷积要求 4k+1 帧）
FORMAT_SPECS = {
    "无": {},
    "AnimateDiff": {"fps_hint": 8, "size_step": 8,
                    "size_hint_w": 512, "size_hint_h": 512},
    "Mochi":       {"fps_hint": 24, "size_step": 16,
                    "size_hint_w": 848, "size_hint_h": 480,
                    "frames_div": 6, "frames_remain": 1},
    "LTXV":        {"fps_hint": 24, "size_step": 32,
                    "size_hint_w": 768, "size_hint_h": 512,
                    "frames_div": 8, "frames_remain": 1},
    "Hunyuan":     {"fps_hint": 24, "size_step": 16,
                    "size_hint_w": 848, "size_hint_h": 480,
                    "frames_div": 4, "frames_remain": 1},
    "Cosmos":      {"fps_hint": 24, "size_step": 16,
                    "size_hint_w": 1280, "size_hint_h": 704,
                    "frames_div": 8, "frames_remain": 1},
    "Wan":         {"fps_hint": 16, "size_step": 8,
                    "size_hint_w": 832, "size_hint_h": 480,
                    "frames_div": 4, "frames_remain": 1},
    "H3":          {"fps_hint": 24, "size_step": 32,
                    "size_hint_w": 1344, "size_hint_h": 768,
                    "frames_div": 17, "frames_remain": 5},
}


def get_format_combo():
    """「格式」输入的 combo 定义：值列表 + 每项的技术约束元数据（供前端读取提示）。"""
    names = list(FORMAT_SPECS.keys())
    return (names, {"default": "无", "specs": FORMAT_SPECS})


# =====================================================================
# 采样计划：输出序列 → 源帧号的纯函数计算
# =====================================================================

def _source_frame_of_output(j, fps_src, rate):
    """输出时间线第 j 帧对应的源帧号（降采样丢帧；升采样相邻输出复用同一源帧）。"""
    if rate and rate > 0 and fps_src and fps_src > 0:
        return int(j * fps_src / rate)
    return int(j)


def _loaded_sequence_count(total_src, fps_src, rate, skip, every, limit):
    """按采样语义计算「加载序列」的总输出帧数。

    输出帧 j 合法要求其源帧 s(j) <= total_src-1；跳过前 skip 个输出后，
    每隔 every 取 1；limit>0 时再截到前 limit 个。
    """
    if rate and rate > 0 and fps_src and fps_src > 0:
        # s(j) = floor(j*fps_src/rate) <= N-1  =>  j < N*rate/fps_src
        j_max = math.ceil(total_src * rate / fps_src) - 1
    else:
        j_max = total_src - 1
    if j_max < skip:
        return 0
    count = (j_max - skip) // max(1, every) + 1
    if limit and limit > 0:
        count = min(count, int(limit))
    return max(0, count)


def _chunk_bounds(seq_len, frames_per_batch, chunk_idx):
    """批 k 对应加载序列区间 [k*每批, (k+1)*每批)；无批次（每批<=0）时为整段。"""
    if frames_per_batch and frames_per_batch > 0:
        start = chunk_idx * frames_per_batch
        if start >= seq_len:
            return None, None
        return start, min(start + frames_per_batch, seq_len)
    return 0, seq_len


def _target_size(src_w, src_h, custom_w, custom_h, align):
    """目标宽高：单边为 0 时按源宽高比补另一边；结果取整到 align 的倍数（至少 align）。"""
    w, h = float(src_w), float(src_h)
    if custom_w == 0 and custom_h == 0:
        pass
    elif custom_h == 0:
        w = custom_w
        h = w * src_h / max(1, src_w)
    elif custom_w == 0:
        h = custom_h
        w = h * src_w / max(1, src_h)
    else:
        w, h = custom_w, custom_h
    align = max(1, int(align))
    # 常规四舍五入（+0.5 截断），避免 round() 对 .5 的银行家舍入
    out_w = max(align, int(w / align + 0.5) * align)
    out_h = max(align, int(h / align + 0.5) * align)
    return out_w, out_h


# =====================================================================
# PyAV 解码
# =====================================================================

def _probe_source(path):
    """单次打开容器完成探测：返回 (fps, 总帧数, 宽, 高, 时长, 是否含alpha)。"""
    with av.open(path) as container:
        streams = container.streams.video
        if not streams:
            raise RuntimeError("文件中没有视频流：%s" % path)
        stream = streams[0]
        fps = 0.0
        for cand in (getattr(stream, "average_rate", None),
                     getattr(stream, "guessed_rate", None),
                     getattr(stream, "base_rate", None)):
            try:
                if cand and float(cand) > 0:
                    fps = float(cand)
                    break
            except (TypeError, ValueError):
                continue
        cc = stream.codec_context
        w = int(cc.width or 0)
        h = int(cc.height or 0)
        pix = (cc.pix_fmt or "").lower()
        alpha = any(tag in pix for tag in _ALPHA_PIX_HINTS)
        duration = 0.0
        try:
            if stream.duration and stream.time_base:
                duration = float(stream.duration * stream.time_base)
        except (TypeError, ValueError):
            duration = 0.0
        if duration <= 0 and container.duration:
            duration = container.duration / 1e6
        total = 0
        try:
            total = int(stream.frames or 0)
        except (TypeError, ValueError):
            total = 0
        if total <= 0 and fps > 0 and duration > 0:
            total = int(round(duration * fps))
        if w <= 0 or h <= 0:
            # 尺寸缺失时解码首帧兜底
            for frame in container.decode(stream):
                w, h = int(frame.width), int(frame.height)
                break
        return fps, total, w, h, duration, alpha


def _frame_to_tensor(frame, want_alpha):
    """解码帧 → float32 (H,W,3|4) 张量，取值 0..1。"""
    arr = frame.reformat(format="rgba" if want_alpha else "rgb24").to_ndarray()
    return torch.from_numpy(np.ascontiguousarray(arr)).to(torch.float32).div_(255.0)


def _decode_output_range(path, src_indices, fps_src, alpha, pbar_label=""):
    """解码指定的源帧号列表（单调不减，允许重复 = 升采样复用），返回帧张量列表。

    实现要点：
      - 先按首个源帧的时间戳 seek 到最近的前置关键帧，再顺序解码；
      - 用 frame.time 反推源帧号（CFR 假设：第 i 帧时间 ≈ i/fps）；
      - 源帧号缺失（VFR/坏帧）时用当前帧顶替目标帧，保证批次帧数完整。
    """
    frames = []
    if not src_indices:
        return frames
    container = av.open(path)
    try:
        stream = container.streams.video[0]
        first = int(src_indices[0])
        if first > 0:
            tb = float(stream.time_base) if stream.time_base else 1.0
            container.seek(int(first / fps_src / tb), stream=stream, backward=True)
        pbar = ProgressBar(len(src_indices)) if ProgressBar is not None else None
        buf = None
        need_i = 0
        done = 0
        for frame in container.decode(stream):
            t = frame.time
            if t is None:
                continue
            idx = int(round(t * fps_src))
            if idx < src_indices[need_i]:
                continue  # 关键帧先行阶段，还没到目标
            buf = _frame_to_tensor(frame, alpha)
            while need_i < len(src_indices) and src_indices[need_i] <= idx:
                frames.append(buf)  # 重复项复用同一张量，stack 时各自复制
                need_i += 1
                done += 1
                if pbar is not None:
                    pbar.update_absolute(done, len(src_indices))
            if need_i >= len(src_indices):
                break
        return frames
    finally:
        container.close()


# =====================================================================
# VAE 批量编码 / 音频抽取
# =====================================================================

def _encode_latents(images_nchw, vae):
    """图像 (N,C,H,W) 0..1 → 潜空间 {"samples": (N,Ch,H',W')}。

    攒批编码：单次编码规模约 16×1080p 等效像素量，平衡显存峰值与调用次数。
    """
    n, _, h, w = images_nchw.shape
    per_call = max(1, (1920 * 1080 * 16) // max(1, h * w))
    outs = []
    for i in range(0, n, per_call):
        res = vae.encode(images_nchw[i:i + per_call])
        if isinstance(res, dict):  # 兼容返回 {"samples": ...} 的封装
            res = res.get("samples")
        outs.append(res)
    if not outs:
        raise RuntimeError("VAE 编码结果为空")
    latent = torch.cat(outs, dim=0) if len(outs) > 1 else outs[0]
    return {"samples": latent}


def _audio_frame_to_float(frame):
    """音频帧 → float32 (样本数, 声道数)，取值 -1..1。"""
    arr = frame.to_ndarray()
    fmt = getattr(frame.format, "name", "") or ""
    if arr.ndim == 1:
        arr = arr.reshape(-1, 1)
    elif arr.ndim == 2 and fmt.endswith("p"):
        # planar 布局： (声道, 样本) → (样本, 声道)
        arr = arr.T
    if "s16" in fmt:
        arr = arr / 32768.0
    elif "s32" in fmt:
        arr = arr / 2147483648.0
    elif "s8" in fmt:
        arr = arr / 128.0
    elif "u8" in fmt:
        arr = (arr - 128.0) / 128.0
    return arr.astype(np.float32)


def _load_audio_segment(path, start_sec, duration_sec):
    """解码音轨并截取 [start_sec, start_sec+duration_sec) 片段。

    返回 ComfyUI AUDIO 结构 {"waveform": (1,声道,样本), "sample_rate": int}；
    无音轨/解码失败时返回空波形（不阻塞工作流）。
    """
    empty = {"waveform": torch.zeros((1, 2, 0)), "sample_rate": 0}
    try:
        container = av.open(path)
    except Exception as e:  # noqa
        logging.warning("[VideoFrameMark] 打开音频失败：%s", e)
        return empty
    try:
        if not container.streams.audio:
            return empty
        stream = container.streams.audio[0]
        sr = int(getattr(stream, "sample_rate", 0) or getattr(stream, "rate", 0) or 44100)
        from_idx = max(0, int(round(start_sec * sr)))
        want = max(0, int(round(duration_sec * sr))) if duration_sec and duration_sec > 0 else None

        pieces = []
        got = 0
        pos = 0  # 已扫过的样本数
        for frame in container.decode(stream):
            n = int(getattr(frame, "samples", 0) or 0)
            frame_end = pos + n
            if frame_end <= from_idx:
                pos = frame_end
                continue
            arr = _audio_frame_to_float(frame)
            skip_local = max(0, from_idx - pos)
            if skip_local:
                arr = arr[skip_local:]
            if want is not None:
                arr = arr[: max(0, want - got)]
            if arr.shape[0]:
                pieces.append(arr)
                got += arr.shape[0]
            pos = frame_end
            if want is not None and got >= want:
                break
        if not pieces:
            return empty
        seg = np.concatenate(pieces, axis=0)
        waveform = torch.from_numpy(seg.T.copy()).unsqueeze(0)  # (1,声道,样本)
        return {"waveform": waveform, "sample_rate": sr}
    except Exception as e:  # noqa
        logging.warning("[VideoFrameMark] 音频抽取失败（已跳过音轨）：%s", e)
        return empty
    finally:
        container.close()


# =====================================================================
# 批次续投（仅使用 ComfyUI 公开队列接口）
# =====================================================================

def _queue_next_chunk(loader_uid, plan_uid):
    """把当前正在运行的工作流复制一份重新入队，并将「续批序号」+1。

    - 给加载器节点 +1：下一轮执行直接按新序号加载下一批（同时刷新执行缓存签名）；
    - 给批次管理器节点 +1：让配套的批次进度显示同步更新。
    队列项按索引解包，兼容新旧 ComfyUI 版本的元组长度差异。
    """
    try:
        if PromptServer is None:
            return False
        pq = PromptServer.instance.prompt_queue
        running = pq.currently_running
        if not running:
            return False
        item = next(iter(running.values()))
        prompt = dict(item[2])

        def bump(uid):
            if uid is None:
                return
            node = prompt.get(str(uid))
            if not isinstance(node, dict):
                return
            inputs = dict(node.get("inputs", {}))
            inputs["续批序号"] = int(inputs.get("续批序号", 0) or 0) + 1
            prompt[str(uid)] = dict(node, inputs=inputs)

        bump(loader_uid)
        bump(plan_uid)

        number = -PromptServer.instance.number
        PromptServer.instance.number += 1
        sensitive = item[5] if len(item) > 5 else {}
        pq.put((number, str(uuid.uuid4()), prompt, item[3], item[4], sensitive))
        return True
    except Exception as e:  # noqa
        logging.warning("[VideoFrameMark] 批次续投失败：%s", e)
        return False


class BatchPlan:
    """「批次管理（视频）」输出的配置对象：分批参数 + 管理器节点 id。"""

    def __init__(self, plan_uid, frames_per_batch):
        self.plan_uid = plan_uid
        self.frames_per_batch = int(frames_per_batch)


# =====================================================================
# 节点：批次管理（视频）
# =====================================================================

class VideoBatchSplitter:
    """把长视频按固定帧数分批取用的配置节点。

    与「加载视频（FFmpeg）」的「批次管理」插口配套：每轮队列只解码当前批次的
    帧段（PyAV seek 直达），加载器取完本批后自动重排队加载下一批，直到取完。
    注意：一个批次管理器只应连接一个加载器（多路视频请各配一个批次管理器）。
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "每批帧数": ("INT", {
                    "default": 16, "min": 1, "max": SAFE_MAX, "step": 1,
                    "tooltip": "每轮加载的输出帧数。选择带帧数整除要求的格式时，"
                               "该值需满足对应整除关系，不符会提示建议值。",
                }),
            },
            "hidden": {"prompt": "PROMPT", "unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = ("VFM_BatchManager",)
    RETURN_NAMES = ("批次配置",)
    FUNCTION = "emit_plan"
    CATEGORY = "video"
    DESCRIPTION = ("批次管理（视频）：把长视频按「每批帧数」分批，配合「加载视频（FFmpeg）」"
                   "分轮处理，避免一次性解码长视频导致内存耗尽。")

    def emit_plan(self, 每批帧数, prompt=None, unique_id=None):
        # 一个批次管理器只允许驱动一个加载器，否则各加载器的批次进度会互相踩踏
        if unique_id is not None and isinstance(prompt, dict):
            linked = 0
            for node in prompt.values():
                if not isinstance(node, dict) or node.get("class_type") != _LOADER_TYPE:
                    continue
                link = node.get("inputs", {}).get("批次管理")
                if isinstance(link, (list, tuple)) and len(link) >= 2 and str(link[0]) == str(unique_id):
                    linked += 1
            if linked > 1:
                raise RuntimeError(
                    "一个「批次管理（视频）」只能连接一个「加载视频（FFmpeg）」节点；"
                    "多路视频请为每路各配一个批次管理器。")
        plan = BatchPlan(unique_id, 每批帧数)
        seq = 0
        if unique_id is not None and isinstance(prompt, dict):
            own = prompt.get(str(unique_id))
            if isinstance(own, dict):
                seq = int(own.get("inputs", {}).get("续批序号", 0) or 0)
        # ui：供前端显示批次进度（下一轮将加载第 seq+1 批）
        return {"ui": {"vfm_batch": [{"下一批": seq + 1, "每批帧数": int(每批帧数)}]},
                "result": (plan,)}


# =====================================================================
# 节点：加载视频（FFmpeg）
# =====================================================================

class LoadVideoFFmpeg:
    """进阶视频加载：重采样 / 缩放 / 限帧 / 抽帧 / 模型格式对齐，可接 VAE 输出潜空间。"""

    @classmethod
    def INPUT_TYPES(cls):
        input_dir = folder_paths.get_input_directory()
        files = []
        try:
            for f in os.listdir(input_dir):
                full = os.path.join(input_dir, f)
                if os.path.isfile(full) and os.path.splitext(f)[1].lower() in (
                        ".mp4", ".webm", ".mkv", ".mov", ".avi", ".m4v", ".wmv", ".flv"):
                    files.append(f)
        except OSError:
            files = []
        if not files:
            files = [NO_VIDEO_PLACEHOLDER]
        return {
            "required": {
                "video": (sorted(files), {"video_upload": True}),
                "强制帧率": ("INT", {
                    "default": 0, "min": 0, "max": 240, "step": 1,
                    "tooltip": "0 = 保持原帧率；>0 时重采样到该帧率"
                               "（降采样丢帧，升采样复用上一帧）。",
                }),
                "自定义宽度": ("INT", {
                    "default": 0, "min": 0, "max": MAX_DIM, "step": 1,
                    "tooltip": "0 = 保持原宽度（或由自定义高度按宽高比推算）。"
                               "结果会取整到当前格式要求的对齐步长。",
                }),
                "自定义高度": ("INT", {
                    "default": 0, "min": 0, "max": MAX_DIM, "step": 1,
                    "tooltip": "0 = 保持原高度（或由自定义宽度按宽高比推算）。",
                }),
                "帧数读取上限": ("INT", {
                    "default": 0, "min": 0, "max": SAFE_MAX, "step": 1,
                    "tooltip": "最多加载的输出帧数。0 = 不限制（加载全部）；"
                               "前端会把本项自动设为当前参数下的最大帧数并实时跟随"
                               "（如原片 60fps 强制 24 后为 1476×24/60），可手动改小来只取前 N 帧。"
                               "不得超过当前参数下的最大帧数。",
                }),
                "跳过前X帧": ("INT", {
                    "default": 0, "min": 0, "max": SAFE_MAX, "step": 1,
                    "tooltip": "丢弃输出时间线的前 X 帧（按「强制帧率」之后的帧计）。",
                }),
                "间隔": ("INT", {
                    "default": 1, "min": 1, "max": 4096, "step": 1,
                    "tooltip": "N>1 时在剩余序列中每隔 N 帧取 1 帧（抽稀）。",
                }),
                "格式": get_format_combo(),
                "续批序号": ("INT", {
                    "default": 0, "min": 0, "max": SAFE_MAX, "step": 1,
                    "tooltip": "批次管理自动维护，勿手改。",
                }),
            },
            "optional": {
                "批次管理": ("VFM_BatchManager", {
                    "tooltip": "接入「批次管理（视频）」后按每批帧数分轮加载长视频。",
                }),
                "vae": ("VAE", {
                    "tooltip": "接入后额外输出潜空间（图像输出仍然可用）。",
                }),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = ("IMAGE", "LATENT", "MASK", "AUDIO", "VFM_VIDEOINFO")
    RETURN_NAMES = ("图像", "潜空间", "遮罩", "音频", "视频信息")
    FUNCTION = "load_video"
    CATEGORY = "video"
    DESCRIPTION = ("加载视频（FFmpeg）：基于 PyAV 的进阶加载节点。支持强制帧率、"
                   "自定义宽高（自动对齐模型要求）、帧数读取上限、跳过前X帧、间隔采样；"
                   "可选接入 VAE 输出潜空间（图像口不受影响）；配合「批次管理（视频）」"
                   "可分轮加载长视频。输出遮罩来自视频 alpha 通道（无 alpha 为全零）。")

    IS_CHANGED_DEPS = ("video",)

    @classmethod
    def IS_CHANGED(cls, video, 强制帧率=0, 自定义宽度=0, 自定义高度=0,
                   帧数读取上限=0, 跳过前X帧=0, 间隔=1, 格式="无", **kwargs):
        # 文件变化或解码参数变化时重新执行；「续批序号」刻意排除——
        # 它通过输入值变化触发重执行，进它反而会拖累缓存判断的可读性
        try:
            path = folder_paths.get_annotated_filepath(video)
            mtime = os.path.getmtime(path)
        except OSError:
            mtime = -1
        return "|".join(str(x) for x in (
            mtime, 强制帧率, 自定义宽度, 自定义高度, 帧数读取上限, 跳过前X帧, 间隔, 格式))

    @classmethod
    def VALIDATE_INPUTS(cls, video, 格式=None):
        """提交前只校验取值本身的合法性（文件 / 格式）。

        「帧数读取上限」是否超过当前参数下的最大帧数，需要在执行期结合
        强制帧率/跳过/间隔/格式完整计算——校验阶段拿不到其他参数的值
        （本版本 ComfyUI 在 VALIDATE_INPUTS 阶段不提供 PROMPT），因此该检查
        放在 load_video 执行开头，超限时给出明确的中文报错。
        """
        if 格式 is not None and 格式 not in FORMAT_SPECS:
            return "未知格式：%s" % 格式
        if not video or video == NO_VIDEO_PLACEHOLDER:
            return "未上传视频：请在本节点上传或选择视频文件"
        if not folder_paths.exists_annotated_filepath(video):
            return "视频文件无效：%s" % video
        return True

    def load_video(self, video, 强制帧率=0, 自定义宽度=0, 自定义高度=0,
                   帧数读取上限=0, 跳过前X帧=0, 间隔=1, 格式="无",
                   unique_id=None, **kwargs):
        path = folder_paths.get_annotated_filepath(video)
        if not os.path.isfile(path):
            raise FileNotFoundError("视频文件不存在：%s" % path)

        spec = FORMAT_SPECS.get(格式) or {}
        rate = max(0, int(强制帧率 or 0))
        every = max(1, int(间隔 or 1))
        skip = max(0, int(跳过前X帧 or 0))
        limit = max(0, int(帧数读取上限 or 0))

        plan = kwargs.get("批次管理")
        vae = kwargs.get("vae")
        fpb = int(getattr(plan, "frames_per_batch", 0) or 0)
        plan_uid = getattr(plan, "plan_uid", None)
        chunk_idx = max(0, int(kwargs.get("续批序号", 0) or 0))

        fps_src, total_src, w_src, h_src, _dur, alpha = _probe_source(path)
        if fps_src <= 0:
            fps_src = 24.0  # 元数据异常的兜底值
        if total_src <= 0:
            raise RuntimeError("无法确定视频总帧数：%s" % path)

        # ---- 尺寸：VAE 对齐优先，其次格式步长 ----
        if vae is not None:
            align = int(getattr(vae, "downscale_ratio", 8) or 8)
        elif spec.get("size_step"):
            align = int(spec["size_step"])
        else:
            align = 1
        out_w, out_h = _target_size(w_src, h_src, int(自定义宽度 or 0),
                                    int(自定义高度 or 0), align)

        # ---- 批次大小与格式帧数整除的前置校验 ----
        if fpb > 0 and spec.get("frames_div"):
            div = int(spec["frames_div"])
            mod = int(spec.get("frames_remain", 0))
            if fpb % div != mod:
                err = (fpb - mod) % div
                sug = fpb - err + (div if err > div / 2 else 0)
                raise RuntimeError(
                    "「每批帧数」%d 与格式「%s」的帧数要求不符（帧数需 ≡ %d (mod %d)）。"
                    "建议改为 %d。" % (fpb, 格式, mod, div, sug))

        # ---- 本轮要取的加载序列区间 ----
        seq_len = _loaded_sequence_count(total_src, fps_src, rate, skip, every, limit)
        if seq_len <= 0:
            raise RuntimeError("按当前参数（跳过前X帧=%d、强制帧率=%d）没有可加载的帧。" % (skip, rate))
        # 「帧数读取上限」不得超过当前参数下实际可加载的帧数：前端控件 max 已收紧，
        # 这里是 API 调用 / 旧工作流带入超限值时的兜底——明确报错而非静默按最大帧数加载
        seq_full = _loaded_sequence_count(total_src, fps_src, rate, skip, every, 0)
        if limit > seq_full:
            raise RuntimeError("帧数读取上限 %d 超过当前参数下可加载的最大帧数 %d"
                               "（强制帧率=%d、跳过前X帧=%d、间隔=%d、格式=%s），请调小"
                               % (limit, seq_full, rate, skip, every, 格式))
        m_from, m_to = _chunk_bounds(seq_len, fpb, chunk_idx)
        if m_from is None:
            raise RuntimeError("批次序号越界（第 %d 批，共 %d 批）。" % (chunk_idx + 1, -(-seq_len // max(1, fpb))))

        # ---- 解码本段（源帧号序列） ----
        src_indices = [_source_frame_of_output(skip + m * every, fps_src, rate)
                       for m in range(m_from, m_to)]
        frames = _decode_output_range(path, src_indices, fps_src, alpha)
        if not frames:
            raise RuntimeError("第 %d 批没有解出任何帧（视频元数据与实际内容不符或文件损坏）。"
                               % (chunk_idx + 1))
        images = torch.stack(frames, dim=0)  # (L,H,W,C) float32 0..1
        del frames

        # ---- 尺寸调整：宽高比变化时先中心裁剪到目标比例再缩放 ----
        if common_upscale is not None and (images.shape[2], images.shape[1]) != (out_w, out_h):
            x = images.movedim(-1, 1)  # NHWC → NCHW
            x = common_upscale(x, out_w, out_h, "lanczos", "center")
            images = x.movedim(1, -1).contiguous()
        out_w, out_h = int(images.shape[2]), int(images.shape[1])

        # ---- 格式帧数整除：对本批结果截断到满足要求的最长前缀 ----
        if spec.get("frames_div"):
            div = int(spec["frames_div"])
            mod = int(spec.get("frames_remain", 0))
            L = images.shape[0]
            if L >= mod:
                keep = (L - mod) // div * div + mod
                if keep != L:
                    logging.info("[VideoFrameMark] 格式「%s」帧数对齐：%d → %d", 格式, L, keep)
                    images = images[:keep]

        # ---- 拆 alpha：遮罩 = 1 - alpha（ComfyUI 惯例：1 为遮蔽） ----
        L = images.shape[0]
        if alpha and images.dim() == 4 and images.shape[-1] == 4:
            mask = 1.0 - images[..., 3]
            images = images[..., :3].contiguous()
        else:
            mask = torch.zeros((L, 64, 64), dtype=torch.float32)

        # ---- 潜空间（接入 vae 时） ----
        latent = None
        if vae is not None:
            latent = _encode_latents(images.movedim(-1, 1), vae)

        # ---- 音频：起点按输出时间线的「跳过前X帧」换算 ----
        step_sec = (1.0 / rate if rate > 0 else 1.0 / fps_src) * every
        audio = _load_audio_segment(path, skip * step_sec, L * step_sec)

        # ---- 视频信息（自有嵌套结构） ----
        fps_out = (rate if rate > 0 else fps_src) / every
        info = {
            "源": {
                "帧率": round(fps_src, 6),
                "总帧数": int(total_src),
                "宽度": int(w_src),
                "高度": int(h_src),
                "含透明通道": bool(alpha),
            },
            "输出": {
                "帧率": round(float(fps_out), 6),
                "帧数": int(L),
                "宽度": int(out_w),
                "高度": int(out_h),
                "时长": round(L * step_sec, 6),
                "格式": 格式,
            },
        }
        if fpb > 0:
            total_chunks = -(-seq_len // fpb)
            info["批次"] = {
                "当前批": chunk_idx + 1,
                "总批数": total_chunks,
                "每批帧数": fpb,
                "序列总帧数": int(seq_len),
            }
            logging.info("[VideoFrameMark] 批次 %d/%d：输出帧 %d（序列 %d~%d / 共 %d）",
                         chunk_idx + 1, total_chunks, L, m_from, m_to - 1, seq_len)

        # ---- 取完本批后还有剩余 → 自动续投下一批 ----
        if fpb > 0 and m_to < seq_len:
            ok = _queue_next_chunk(unique_id, plan_uid)
            if not ok:
                logging.warning("[VideoFrameMark] 下一批排队失败，批次链在本批后停止。")

        return {"ui": {}, "result": (images, latent, mask, audio, info)}


# =====================================================================
# 注册
# =====================================================================

NODE_CLASS_MAPPINGS = {
    "VideoFrameMark_LoadVideoFFmpeg": LoadVideoFFmpeg,
    "VideoFrameMark_BatchManager": VideoBatchSplitter,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "VideoFrameMark_LoadVideoFFmpeg": "加载视频（FFmpeg）",
    "VideoFrameMark_BatchManager": "批次管理（视频）",
}
