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

兼容 ComfyUI v0.33.3 ~ v0.38.2（实测：经典 NODE_CLASS_MAPPINGS 注册方式、
comfy_api.latest 视频类型、RETURN_TYPES 动态索引校验、input_types 校验传参均仍支持）。
"""

import os
import json
import re
import glob
import time
import uuid
import shutil
import logging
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


def find_latest_video(root_dir):
    """在 root_dir（含子目录）中找 mtime 最新的视频文件，返回绝对路径或 None。"""
    best, best_mtime = None, -1.0
    for dirpath, _dirnames, filenames in os.walk(root_dir):
        for name in filenames:
            if name.lower().endswith(VIDEO_EXTENSIONS):
                p = os.path.join(dirpath, name)
                try:
                    m = os.path.getmtime(p)
                except OSError:
                    continue
                if m > best_mtime:
                    best, best_mtime = p, m
    return best


IMPORT_MARK_FILE = ".vfm_imported.json"


def _load_import_mark():
    """读取「本插件导入过的 input 文件名」清单（文件损坏/不存在按空清单处理）。"""
    path = os.path.join(folder_paths.get_input_directory(), IMPORT_MARK_FILE)
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return set(data) if isinstance(data, list) else set()
    except Exception:
        return set()


def _save_import_mark(names):
    path = os.path.join(folder_paths.get_input_directory(), IMPORT_MARK_FILE)
    try:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(sorted(names), f, ensure_ascii=False)
    except OSError:
        pass  # 清单写失败只影响下次的同名判定策略，不影响本次导入


def _find_own_copy(marks, base):
    """在导入清单内找 base 的本插件时间戳副本（原名_数字.ext），返回文件名或 None。

    清单损坏重建后，清单丢失前导入过的素材在新清单中无记录（对应关系断裂），
    若不找回旧副本，该素材每次更新都会另存新副本导致堆积。
    清单内的条目均由本插件写入，按命名规则匹配不会误伤用户文件。
    """
    stem, ext = os.path.splitext(base)
    prefix = stem + "_"
    for name in marks:
        if name.startswith(prefix) and name.endswith(ext):
            mid = name[len(prefix):len(name) - len(ext)] if ext else name[len(prefix):]
            if mid.isdigit():
                return name
    return None


def import_output_video_to_input(src_path):
    """把 output 里的视频复制到 input 根目录（供节点按文件模式加载）。

    同名文件视为同一素材，反复点击不会堆积副本：
      - 同名且同大小 → 已导入过，直接复用（零拷贝）；
      - 同名且是本插件此前导入过的（在导入清单中）→ 视为重新生成的同名新版本，
        原子替换原位更新（先写 .vfm_tmp 再 os.replace，读方 /view 要么旧要么新），
        input 中始终只保留一份；
      - 同名但不在导入清单 → 可能是用户手动上传的同名素材，绝不覆盖；若清单内已有
        该素材的时间戳副本（清单损坏重建后对应关系断裂的场景）则覆盖更新该副本，
        否则加时间戳后缀另存新副本。
    不同文件名（如 ComfyUI 自增序号命名）按新素材正常新增。
    返回 input 目录下的文件名。
    """
    input_dir = folder_paths.get_input_directory()
    base = os.path.basename(src_path)
    dst = os.path.join(input_dir, base)
    marks = {n for n in _load_import_mark()
             if os.path.exists(os.path.join(input_dir, n))}  # 顺手清掉已不存在的记录

    if os.path.exists(dst):
        try:
            if os.path.getsize(dst) == os.path.getsize(src_path):
                # 同名同大小：当前已等效，直接复用。不把该文件纳入导入清单——
                # 若它本是用户手动上传的同名同大小文件，纳入清单会导致其日后
                # 内容变化时被当作「插件导入过的旧版」而覆盖
                return base
        except OSError:
            pass
        if base not in marks:
            own = _find_own_copy(marks, base)
            if own is not None:
                # 清单重建/用户同名场景：复用同素材已有的时间戳副本，覆盖更新不再新建
                base = own
                dst = os.path.join(input_dir, base)
            else:
                stem, ext = os.path.splitext(base)
                base = "%s_%d%s" % (stem, int(time.time()), ext)
                dst = os.path.join(input_dir, base)

    tmp = dst + ".vfm_tmp"
    try:
        shutil.copy2(src_path, tmp)
        os.replace(tmp, dst)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
    marks.add(base)
    _save_import_mark(marks)
    return base


def make_video_from_components(images, audio, fps, bit_depth=8):
    """由图像批次（+可选音频）构建视频对象。"""
    comps = VideoComponents(images=images, audio=audio, frame_rate=Fraction(float(fps)).limit_denominator(100000))
    if VideoFromComponents is None:
        raise ImportError("当前 ComfyUI 版本缺少 VideoFromComponents，无法合成视频")
    try:
        return VideoFromComponents(comps, bit_depth=bit_depth)
    except TypeError:
        return VideoFromComponents(comps)


def save_preview_temp(video_obj, prefix="vfm_preview_", max_age=900, fast=False):
    """把有效视频保存到 temp 目录供前端预览，返回 ui 消息字段。

    - 只清理超过 max_age 秒的历史预览（同一工作流多个本节点实例的预览互不干扰，
      不会出现后执行节点删掉先执行节点正在播放的预览文件的情况）；
    - fast=True（合成视频对象 VideoFromComponents）时传 preset=ultrafast：
      预览编码速度可提升数倍，画质对预览场景足够；文件源对象不传该参数，
      save_to 对文件源默认走流复制（remux，不重编码，本身已很快）。
    """
    temp_dir = folder_paths.get_temp_directory()
    now = time.time()
    for old in glob.glob(os.path.join(temp_dir, prefix + "*.mp4")):
        try:
            if now - os.path.getmtime(old) > max_age:
                os.remove(old)
        except OSError:
            pass
    filename = prefix + uuid.uuid4().hex[:8] + ".mp4"
    if fast:
        video_obj.save_to(os.path.join(temp_dir, filename), preset="ultrafast")
    else:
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
        preview_fast = False  # 合成视频对象编码预览时用 ultrafast 提速；文件源走 remux 无需提速

        if video_in is not None:
            # —— 上游视频输入 ——
            comp = video_in.get_components()
            images = comp.images
            fps_val = float(comp.frame_rate)
            bit_depth = int(video_in.get_bit_depth())
            total_frames = int(images.shape[0])
            audio = audio_in if audio_in is not None else comp.audio
            if audio_in is None:
                video_obj = video_in  # 文件源对象：save_to 走流复制，快
            else:
                video_obj = make_video_from_components(images, audio, comp.frame_rate, bit_depth)
                preview_fast = True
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
            preview_fast = True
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
                preview_fast = True

        # —— 记录帧：汇总批次 + 每条记录独立输出 ——
        indices = parse_recorded_frames(recorded_frames, total_frames)
        if images.shape[0] <= 0:
            # 空批次（上游图像为 0 帧 / 视频解出 0 帧）无帧可取；
            # 前端在无视频时允许记录任意帧号，直接索引空张量会 IndexError
            indices = []
        if indices:
            recorded_batch = images[torch.tensor(indices, dtype=torch.long)]
            singles = [images[i:i + 1] for i in indices]
        else:
            recorded_batch = images[:0]
            singles = []

        # —— 上游输入场景：保存 temp 预览供前端播放器加载 ——
        ui = {}
        if need_preview:
            try:
                h, w = int(images.shape[1]), int(images.shape[2])
                ui["vfm_preview"] = save_preview_temp(video_obj, fast=preview_fast)
                ui["vfm_info"] = [{
                    "fps": fps_val, "total_frames": total_frames,
                    "width": w, "height": h,
                    "duration": (total_frames / fps_val) if fps_val else 0.0,
                    "bit_depth": bit_depth,
                }]
            except Exception as e:  # noqa
                # 预览生成失败不影响节点正常输出，仅前端播放器没有新预览可加载
                logging.warning("[VideoFrameMark] 生成 temp 预览失败（不影响节点输出）: %s", e)
                ui = {}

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
        # input_types 是「已接线输入名 → 上游实际输出类型」的字典（v0.38.2 传参为
        # [dict] 列表包裹、经批量机制展开后仍是 dict，isinstance 判断两种都兼容）。
        linked = input_types if isinstance(input_types, dict) else {}
        # 主动校验连线类型：声明 input_types 后 ComfyUI 会跳过内置类型校验，
        # 接错类型若不在此拦截，会拖到执行期才报错（报错位置离原因很远）
        for name, want in (("视频", "VIDEO"), ("图像", "IMAGE"), ("音频", "AUDIO")):
            got = linked.get(name)
            if got is not None and got != want:
                return "「%s」输入类型不匹配：需要 %s，实际收到 %s" % (name, want, got)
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

    @PromptServer.instance.routes.post("/videoframemark/import_latest_output")
    async def videoframemark_import_latest_output(request):
        """把 output 目录中最近生成的视频复制到 input 并返回文件名与元数据。

        供前端「⟳ 最新输出」按钮调用：导入后节点按文件模式加载，
        记录帧帧号与执行结果完全一致（与手动上传视频行为相同）。
        """
        src = find_latest_video(folder_paths.get_output_directory())
        if src is None:
            return web.json_response({"error": "output 目录中没有视频文件"}, status=404)
        try:
            filename = import_output_video_to_input(src)
            info = probe_video_info(folder_paths.get_annotated_filepath(filename))
        except Exception as e:  # noqa
            return web.json_response({"error": "import failed: %s" % e}, status=500)
        info.update({"filename": filename, "subfolder": "",
                     "source": os.path.basename(src)})
        return web.json_response(info)


try:
    register_routes()
except Exception:
    # 非 ComfyUI 运行环境（如单元测试）下跳过路由注册
    pass
