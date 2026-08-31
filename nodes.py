# -*- coding: utf-8 -*-
"""
ComfyUI-VideoFrameMark 后端节点
================================
增强版「加载视频」节点：
  - 融合 加载视频 + 获取视频元素：输出 VIDEO / 图像 / 音频 / 帧率 / 位深度 / 总帧数
  - 可选输入：视频 VIDEO / 图像 IMAGE / 音频 AUDIO —— 上游生成结果可直接传入处理
      · 接入「视频」：直接使用该视频（忽略文件选择）
      · 接入「图像」：图像批次按 fps 组成视频，可再叠加「音频」
      · 接入「音频」：替换当前视频音轨
  - 记录帧（帧标记）：按帧号抽取画面，提供汇总批次输出 + 每条记录独立输出
  - /videoframemark/info 路由：供前端获取 fps / 总帧数 / 位深度等元数据

适配 ComfyUI v0.33.3（经典 NODE_CLASS_MAPPINGS 注册方式，该版本仍完整支持）。
"""

import os
import json
import re
import glob
import uuid
from fractions import Fraction

import torch

import folder_paths

# ---- comfy_api 视频类型：优先 comfy_api.latest（v0.33.x），逐级回退兼容旧版 ----
VideoFromFile = None
VideoFromComponents = None
VideoComponents = None
_import_errors = []
try:
    from comfy_api.latest import InputImpl as _InputImpl, Types as _Types
    VideoFromFile = _InputImpl.VideoFromFile
    VideoFromComponents = _InputImpl.VideoFromComponents
    VideoComponents = _Types.VideoComponents
except Exception as e:  # noqa
    _import_errors.append("comfy_api.latest: %s" % e)
    for _mod, _attr in (
        ("comfy_api.input_impl", "VideoFromFile"),
        ("comfy_api.input_impl.video_types", "VideoFromFile"),
        ("comfy_api.input.video_types", "VideoFromFile"),
    ):
        try:
            _m = __import__(_mod, fromlist=[_attr])
            VideoFromFile = getattr(_m, _attr)
            break
        except Exception as ee:  # noqa
            _import_errors.append("%s: %s" % (_mod, ee))

if VideoFromFile is None:
    raise ImportError(
        "无法导入 VideoFromFile，请升级 ComfyUI。错误详情：%s" % "; ".join(_import_errors)
    )

if VideoComponents is None or VideoFromComponents is None:
    try:
        from comfy_api.util import VideoComponents  # 更老版本路径
    except Exception:
        try:
            from comfy_api.latest._util import VideoComponents
        except Exception:
            # 兜底：本地定义同构 dataclass（fields: images, audio, frame_rate）
            from dataclasses import dataclass
            from typing import Optional as _Optional

            @dataclass
            class VideoComponents:  # type: ignore
                images: object
                audio: _Optional[object]
                frame_rate: Fraction
    if VideoFromComponents is None:
        for _mod in ("comfy_api.input_impl", "comfy_api.input_impl.video_types"):
            try:
                VideoFromComponents = getattr(__import__(_mod, fromlist=["VideoFromComponents"]),
                                              "VideoFromComponents")
                break
            except Exception:
                continue

VIDEO_EXTENSIONS = (".mp4", ".webm", ".mkv", ".mov", ".avi", ".m4v", ".wmv", ".flv")

# input 目录没有任何视频文件时，组合框唯一的占位选项：
# 保证「video」控件始终有可序列化的有效值，否则上游接入视频但未上传文件时，
# 服务端校验会因 required 输入缺失 / 值为 None 而报错（即使该输入实际不会被用到）。
NO_VIDEO_PLACEHOLDER = "（未上传视频：请接入上游输入，或上传视频文件）"
NO_VIDEO_HINT = "未提供视频：请在节点上上传/选择视频文件，或接入上游「视频/图像」输入"


# =====================================================================
# 纯函数（不依赖 ComfyUI 运行时，方便单元测试）
# =====================================================================

def bit_depth_from_pix_fmt(pix_fmt):
    """从 ffmpeg 像素格式字符串推断位深度，如 yuv420p->8, yuv420p10le->10。"""
    if not pix_fmt:
        return 8
    fmt = pix_fmt.lower()
    m = re.search(r"p(\d+)(le|be)?$", fmt)      # yuv420p10le / yuv444p16be ...
    if m:
        return int(m.group(1))
    m = re.search(r"(gray|ya|gbrp?|rgb[a]?)(\d+)(le|be)?$", fmt)
    if m:
        bits = int(m.group(2))
        return max(8, bits // max(1, len(m.group(1)) // 2)) if bits > 16 else 8
    return 8


def probe_video_info(video_path):
    """读取视频元数据：fps / 总帧数 / 位深度 / 宽高 / 时长 / 是否含音频。仅读元数据，不解码帧。"""
    import av  # PyAV，ComfyUI 自带依赖

    info = {
        "fps": 0.0, "total_frames": 0, "bit_depth": 8,
        "width": 0, "height": 0, "duration": 0.0, "has_audio": False,
    }
    with av.open(video_path, mode="r") as container:
        if container.streams.audio:
            info["has_audio"] = True
        if not container.streams.video:
            return info
        stream = container.streams.video[0]

        rate = stream.average_rate or stream.guessed_rate or stream.base_rate
        fps = float(rate) if rate else 0.0
        info["fps"] = fps
        info["width"] = int(stream.codec_context.width or 0)
        info["height"] = int(stream.codec_context.height or 0)
        info["bit_depth"] = bit_depth_from_pix_fmt(getattr(stream.codec_context, "pix_fmt", None))

        duration = 0.0
        if stream.duration is not None and stream.time_base is not None:
            duration = float(stream.duration * stream.time_base)
        elif container.duration:
            duration = float(container.duration) / 1_000_000.0
        info["duration"] = duration

        frames = int(stream.frames or 0)
        if frames <= 0 and fps > 0 and duration > 0:
            frames = int(round(duration * fps))
        info["total_frames"] = frames
    return info


def extract_frames_tensor(video_path, frame_indices):
    """
    按帧号（0 起）从视频文件抽取画面，返回 (N, H, W, 3) float32 [0,1] 张量。
    frame_indices 可含重复项与乱序，输出顺序与输入一一对应；越界帧号自动忽略。
    """
    import av

    with av.open(video_path, mode="r") as container:
        stream = container.streams.video[0]
        height = int(stream.codec_context.height or 0)
        width = int(stream.codec_context.width or 0)

        if not frame_indices:
            return torch.zeros((0, height, width, 3), dtype=torch.float32)

        wanted = {}
        for idx in frame_indices:
            if isinstance(idx, int) and idx >= 0:
                wanted[idx] = None  # 去重

        decoded = {}
        for i, frame in enumerate(container.decode(stream)):
            if i in wanted and i not in decoded:
                arr = frame.to_ndarray(format="rgb24")
                decoded[i] = torch.from_numpy(arr).float() / 255.0
                if len(decoded) == len(wanted):
                    break

    ordered = [decoded[i] for i in frame_indices if i in decoded]
    if not ordered:
        return torch.zeros((0, height, width, 3), dtype=torch.float32)
    return torch.stack(ordered, dim=0)


def parse_recorded_frames(raw, total_frames=0):
    """解析前端传来的记录帧 JSON（兼容 [1,2,3] 与 [{"frame":1},...] 两种格式）。
    total_frames 已知时，越界帧号钳位到最大帧（与前端「视频变短时记录帧自动回退」一致）。"""
    if not raw:
        return []
    if not isinstance(raw, str):
        raw = str(raw)
    try:
        data = json.loads(raw)
    except Exception:
        return []
    indices = []
    for item in data if isinstance(data, list) else []:
        try:
            idx = int(item.get("frame")) if isinstance(item, dict) else int(item)
        except (TypeError, ValueError):
            continue
        if idx < 0:
            continue
        if total_frames and idx >= total_frames:
            idx = total_frames - 1  # 越界回退到最大帧，而不是丢弃该条记录
        indices.append(idx)
    return indices


def make_video_from_components(images, audio, fps, bit_depth=8):
    """由图像批次（+可选音频）构建视频对象。"""
    comps = VideoComponents(images=images, audio=audio, frame_rate=Fraction(float(fps)).limit_denominator(100000))
    if VideoFromComponents is None:
        raise ImportError("当前 ComfyUI 版本缺少 VideoFromComponents，无法合成视频")
    try:
        return VideoFromComponents(comps, bit_depth=bit_depth)
    except TypeError:
        return VideoFromComponents(comps)


def save_preview_temp(video_obj, prefix="vfm_preview_"):
    """把有效视频保存到 temp 目录供前端预览，返回 ui 消息字段；同时清理历史预览文件。"""
    temp_dir = folder_paths.get_temp_directory()
    for old in glob.glob(os.path.join(temp_dir, prefix + "*.mp4")):
        try:
            os.remove(old)
        except OSError:
            pass
    filename = prefix + uuid.uuid4().hex[:8] + ".mp4"
    video_obj.save_to(os.path.join(temp_dir, filename))
    return [{"filename": filename, "subfolder": "", "type": "temp"}]


# =====================================================================
# 节点定义
# =====================================================================

class _FlexibleReturnTypes(tuple):
    """
    可变长输出类型表：前 7 项为固定基础输出；索引越界时返回 "IMAGE"，
    对应前端按记录帧动态添加的独立图像输出插口。
    （ComfyUI 验证连线类型时用 RETURN_TYPES[插口号] 直接索引，此设计避免越界报错，
    同时 len()/迭代/json 序列化行为保持不变，节点默认仍只显示 7 个基础输出。）
    """
    def __getitem__(self, idx):
        if isinstance(idx, int) and not isinstance(idx, bool) and idx >= len(self):
            return "IMAGE"
        return super().__getitem__(idx)


class LoadVideoFrameMark:
    """加载视频（帧标记）：融合加载视频与获取视频元素，支持上游输入与帧级标记。"""

    @classmethod
    def INPUT_TYPES(cls):
        input_dir = folder_paths.get_input_directory()
        files = []
        try:
            files = folder_paths.filter_files_content_types(os.listdir(input_dir), ["video"])
            files = [f for f in files if os.path.isfile(os.path.join(input_dir, f))]
        except Exception:
            try:
                files = [f for f in os.listdir(input_dir)
                         if os.path.isfile(os.path.join(input_dir, f))
                         and f.lower().endswith(VIDEO_EXTENSIONS)]
            except Exception:
                files = []
        if not files:
            # 目录无视频时给一个占位选项，保证控件值可序列化（配合 VALIDATE_INPUTS 放行上游输入场景）
            files = [NO_VIDEO_PLACEHOLDER]
        return {
            "required": {
                "video": (sorted(files), {"video_upload": True}),
                "start_frame": ("INT", {
                    "default": 0, "min": 0, "max": 0xffffffff,
                    "tooltip": "加载视频后自动定位到该帧（0 起，不自动播放）",
                }),
            },
            "optional": {
                # —— 可选输入插口（节点左上角）：上游生成结果直接传入 ——
                "视频": ("VIDEO", {
                    "tooltip": "可选：接入上游视频，接入后忽略左侧文件选择",
                }),
                "图像": ("IMAGE", {
                    "tooltip": "可选：接入图像批次，按 fps 组成视频（优先级低于「视频」输入）",
                }),
                "音频": ("AUDIO", {
                    "tooltip": "可选：替换当前视频音轨，或为「图像」输入配上音轨",
                }),
                # 前端记录帧面板自动维护此 JSON，请勿手改
                "recorded_frames": ("STRING", {
                    "default": "[]", "multiline": True,
                    "tooltip": "记录帧列表（由节点面板自动维护的 JSON）",
                }),
                "fps": ("FLOAT", {
                    "default": 24.0, "min": 0.01, "max": 240.0, "step": 0.01,
                    "tooltip": "仅「图像」输入时生效：图像批次组成视频的帧率",
                }),
            },
        }

    RETURN_TYPES = _FlexibleReturnTypes(("VIDEO", "IMAGE", "AUDIO", "FLOAT", "INT", "INT", "IMAGE"))
    RETURN_NAMES = ("视频", "图像", "音频", "帧率", "位深度", "总帧数", "记录帧图像")
    FUNCTION = "load_video"
    CATEGORY = "video"
    DESCRIPTION = ("增强版加载视频：支持接入上游视频/图像/音频；输出视频、全部帧图像、音频、"
                   "帧率、位深度、总帧数；节点面板支持按帧拖动播放、指定帧起播、记录帧，"
                   "记录帧既有汇总批次输出，也有每条记录的独立图像输出。")

    def load_video(self, video, start_frame=0, recorded_frames="[]", fps=24.0, **kwargs):
        # 容错：旧版工作流控件值错位时 fps 可能不是数字
        try:
            fps = float(fps)
            if fps <= 0:
                fps = 24.0
        except (TypeError, ValueError):
            fps = 24.0

        video_in = kwargs.get("视频")
        images_in = kwargs.get("图像")
        audio_in = kwargs.get("音频")

        need_preview = False

        if video_in is not None:
            # —— 上游视频输入 ——
            comp = video_in.get_components()
            images = comp.images
            fps_val = float(comp.frame_rate)
            bit_depth = int(video_in.get_bit_depth())
            total_frames = int(images.shape[0])
            audio = audio_in if audio_in is not None else comp.audio
            video_obj = video_in if audio_in is None else make_video_from_components(
                images, audio, comp.frame_rate, bit_depth)
            need_preview = True
        elif images_in is not None:
            # —— 图像批次输入（可配音频）——
            images = images_in
            fps_val = float(fps)
            bit_depth = 8
            total_frames = int(images.shape[0])
            audio = audio_in
            video_obj = make_video_from_components(images, audio, fps_val, bit_depth)
            need_preview = True
        else:
            # —— 文件模式（原有行为）——
            if not video or video == NO_VIDEO_PLACEHOLDER:
                raise ValueError(NO_VIDEO_HINT)
            video_path = folder_paths.get_annotated_filepath(video)
            if not os.path.isfile(video_path):
                raise FileNotFoundError("视频文件不存在: %s" % video)
            video_obj = VideoFromFile(video_path)
            comp = video_obj.get_components()
            images = comp.images
            fps_val = float(comp.frame_rate)
            bit_depth = int(video_obj.get_bit_depth())
            total_frames = int(images.shape[0])
            audio = comp.audio
            if audio_in is not None:
                audio = audio_in
                video_obj = make_video_from_components(images, audio_in, comp.frame_rate, bit_depth)
                need_preview = True

        # —— 记录帧：汇总批次 + 每条记录独立输出 ——
        indices = parse_recorded_frames(recorded_frames, total_frames)
        if indices:
            recorded_batch = images[torch.tensor(indices, dtype=torch.long)]
            singles = [images[i:i + 1] for i in indices]
        else:
            recorded_batch = images[:0]
            singles = []

        # —— 上游输入场景：保存 temp 预览供前端播放器加载 ——
        ui = {}
        if need_preview:
            h, w = int(images.shape[1]), int(images.shape[2])
            ui["vfm_preview"] = save_preview_temp(video_obj)
            ui["vfm_info"] = [{
                "fps": fps_val, "total_frames": total_frames,
                "width": w, "height": h,
                "duration": (total_frames / fps_val) if fps_val else 0.0,
                "bit_depth": bit_depth,
            }]

        result = (video_obj, images, audio, fps_val, bit_depth, total_frames,
                  recorded_batch, *singles)
        return {"ui": ui, "result": result}

    @classmethod
    def IS_CHANGED(cls, video, start_frame=0, recorded_frames="[]", **kwargs):
        try:
            mtime = os.path.getmtime(folder_paths.get_annotated_filepath(video))
        except Exception:
            mtime = -1
        return "%s|%s|%s" % (mtime, start_frame, recorded_frames)

    @classmethod
    def VALIDATE_INPUTS(cls, video, input_types=None, **kwargs):
        # 接入了上游视频/图像时不再校验文件（video 控件值允许是占位项或无效值）。
        # 兼容两种链接传参：旧版把链接作为 [节点id, 插槽] 列表直接传入；
        # 新版（v0.33+）校验阶段链接尚未解析、值为 None，需通过 input_types 判断是否接线。
        linked = input_types if isinstance(input_types, dict) else {}
        upstream = ("视频" in linked or "图像" in linked
                    or isinstance(kwargs.get("视频"), (list, tuple))
                    or isinstance(kwargs.get("图像"), (list, tuple)))
        if upstream:
            return True
        if not video or video == NO_VIDEO_PLACEHOLDER:
            return NO_VIDEO_HINT
        if not folder_paths.exists_annotated_filepath(video):
            return "视频文件无效: %s" % video
        return True


NODE_CLASS_MAPPINGS = {
    "VideoFrameMark_LoadVideo": LoadVideoFrameMark,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "VideoFrameMark_LoadVideo": "加载视频（帧标记）",
}


# =====================================================================
# 前端元数据路由：/videoframemark/info
# =====================================================================

def _resolve_served_file(filename, subfolder, ftype):
    """按 /view 同款规则解析 input/output/temp 下的文件，防路径穿越，返回绝对路径或 None。"""
    base_map = {
        "input": folder_paths.get_input_directory,
        "output": folder_paths.get_output_directory,
        "temp": folder_paths.get_temp_directory,
    }
    getter = base_map.get(ftype or "input")
    if getter is None:
        return None
    base = os.path.abspath(getter())
    path = os.path.abspath(os.path.join(base, subfolder or "", filename or ""))
    if not (path == base or path.startswith(base + os.sep)):
        return None
    return path if os.path.isfile(path) else None


def register_routes():
    from aiohttp import web
    from server import PromptServer

    @PromptServer.instance.routes.get("/videoframemark/info")
    async def videoframemark_info(request):
        filename = request.query.get("filename", "")
        subfolder = request.query.get("subfolder", "")
        ftype = request.query.get("type", "input")
        # 兼容带 "[input]" 标注的值
        m = re.match(r"^(.*)\s*\[(\w+)\]$", filename)
        if m:
            filename, ftype = m.group(1), m.group(2)
        if not filename:
            return web.json_response({"error": "missing filename"}, status=400)
        path = _resolve_served_file(filename, subfolder, ftype)
        if path is None:
            return web.json_response({"error": "file not found"}, status=404)
        try:
            info = probe_video_info(path)
        except Exception as e:  # noqa
            return web.json_response({"error": "probe failed: %s" % e}, status=500)
        info["filename"] = filename
        return web.json_response(info)


try:
    register_routes()
except Exception:
    # 非 ComfyUI 运行环境（如单元测试）下跳过路由注册
    pass
