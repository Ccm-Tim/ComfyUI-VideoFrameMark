# -*- coding: utf-8 -*-
"""ComfyUI-VideoFrameMark：增强版加载视频（帧标记）节点"""

import logging

from .nodes import NODE_CLASS_MAPPINGS as _M1, NODE_DISPLAY_NAME_MAPPINGS as _N1

# 「加载视频（FFmpeg）/ 批次管理（视频）」子模块独立加载：
# 即使该模块在特定环境下初始化失败，也不影响原有「加载视频（帧标记）」节点
try:
    from .load_video_ffmpeg import (
        NODE_CLASS_MAPPINGS as _M2,
        NODE_DISPLAY_NAME_MAPPINGS as _N2,
    )
except Exception as _e:  # noqa
    logging.warning("[ComfyUI-VideoFrameMark] 「加载视频（FFmpeg）」模块加载失败：%s", _e)
    _M2, _N2 = {}, {}

NODE_CLASS_MAPPINGS = {**_M1, **_M2}
NODE_DISPLAY_NAME_MAPPINGS = {**_N1, **_N2}

WEB_DIRECTORY = "./web"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
