#!/usr/bin/env python3
"""Generate the lightweight animated flow used by the GitHub README."""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


WIDTH = 1200
HEIGHT = 360
FRAMES = 60
OUTPUT_DIR = Path(__file__).resolve().parents[2] / "assets" / "images"

BACKGROUND = (6, 10, 17)
PANEL = (13, 21, 32)
PANEL_ACTIVE = (19, 34, 49)
BORDER = (52, 72, 91)
TEXT = (239, 246, 255)
MUTED = (133, 155, 177)
CYAN = (30, 211, 255)
GREEN = (52, 211, 153)
CORAL = (251, 113, 133)
AMBER = (251, 191, 36)


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    candidates = [
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc" if bold else "/System/Library/Fonts/STHeiti Light.ttc",
        "/System/Library/Fonts/SFNS.ttf",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf" if bold else "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for candidate in candidates:
        try:
            return ImageFont.truetype(candidate, size=size)
        except OSError:
            continue
    return ImageFont.load_default()


TITLE_FONT = font(22, bold=True)
BODY_FONT = font(14)
CAPTION_FONT = font(13, bold=True)

NODES_EN = [
    ("CAPTURE", "Sessions · Diffs · Tests", CYAN),
    ("GOVERN", "Provenance · Versions", GREEN),
    ("RETRIEVE", "Filter · Rank · Abstain", AMBER),
    ("ASSEMBLE", "Token-budgeted Context", CORAL),
    ("CODEBUDDY", "Decide · Edit · Verify", CYAN),
]
NODES_CN = [
    ("采集证据", "Session · Diff · Test", CYAN),
    ("治理资产", "来源 · 权限 · 版本", GREEN),
    ("检索决策", "过滤 · 重排 · 弃权", AMBER),
    ("编排上下文", "Token 预算约束", CORAL),
    ("CODEBUDDY", "决策 · 修改 · 验证", CYAN),
]
NODE_W = 190
NODE_H = 86
NODE_Y = 112
NODE_X = [32, 272, 512, 752, 978]


def interpolate(a: tuple[float, float], b: tuple[float, float], t: float) -> tuple[float, float]:
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)


def path_point(points: list[tuple[float, float]], t: float) -> tuple[float, float]:
    lengths = [math.dist(a, b) for a, b in zip(points, points[1:])]
    total = sum(lengths)
    target = (t % 1.0) * total
    traversed = 0.0
    for index, length in enumerate(lengths):
        if target <= traversed + length:
            local = (target - traversed) / max(length, 1.0)
            return interpolate(points[index], points[index + 1], local)
        traversed += length
    return points[-1]


def draw_arrow(draw: ImageDraw.ImageDraw, start: tuple[int, int], end: tuple[int, int], color: tuple[int, int, int]) -> None:
    draw.line([start, end], fill=color, width=2)
    angle = math.atan2(end[1] - start[1], end[0] - start[0])
    size = 8
    left = (end[0] - size * math.cos(angle - 0.6), end[1] - size * math.sin(angle - 0.6))
    right = (end[0] - size * math.cos(angle + 0.6), end[1] - size * math.sin(angle + 0.6))
    draw.polygon([end, left, right], fill=color)


def glow_dot(image: Image.Image, position: tuple[float, float], color: tuple[int, int, int], radius: int = 5) -> None:
    x, y = position
    overlay = Image.new("RGBA", image.size, (0, 0, 0, 0))
    glow = ImageDraw.Draw(overlay)
    for extra, alpha in ((11, 20), (7, 45), (3, 100)):
        glow.ellipse((x - radius - extra, y - radius - extra, x + radius + extra, y + radius + extra), fill=(*color, alpha))
    glow.ellipse((x - radius, y - radius, x + radius, y + radius), fill=(*color, 255))
    image.alpha_composite(overlay)


def make_frame(frame: int, nodes: list[tuple[str, str, tuple[int, int, int]]], strings: dict[str, str]) -> Image.Image:
    image = Image.new("RGBA", (WIDTH, HEIGHT), (*BACKGROUND, 255))
    draw = ImageDraw.Draw(image)
    draw.text((32, 25), strings["title"], font=TITLE_FONT, fill=TEXT)
    draw.text((32, 58), strings["subtitle"], font=BODY_FONT, fill=MUTED)

    phase = frame / FRAMES
    active = min(int(phase * len(nodes)), len(nodes) - 1)
    for index in range(len(nodes) - 1):
        start = (NODE_X[index] + NODE_W, NODE_Y + NODE_H // 2)
        end = (NODE_X[index + 1] - 12, NODE_Y + NODE_H // 2)
        draw_arrow(draw, start, end, BORDER)

    for index, ((title, subtitle, accent), x) in enumerate(zip(nodes, NODE_X)):
        is_active = index == active
        draw.rounded_rectangle(
            (x, NODE_Y, x + NODE_W, NODE_Y + NODE_H),
            radius=10,
            fill=PANEL_ACTIVE if is_active else PANEL,
            outline=accent if is_active else BORDER,
            width=3 if is_active else 1,
        )
        draw.rounded_rectangle((x + 12, NODE_Y + 14, x + 20, NODE_Y + NODE_H - 14), radius=4, fill=accent)
        draw.text((x + 32, NODE_Y + 17), title, font=CAPTION_FONT, fill=TEXT)
        draw.text((x + 32, NODE_Y + 48), subtitle, font=BODY_FONT, fill=MUTED)

    forward_path: list[tuple[float, float]] = []
    for index in range(len(nodes) - 1):
        forward_path.extend(
            [
                (NODE_X[index] + NODE_W, NODE_Y + NODE_H / 2),
                (NODE_X[index + 1] - 12, NODE_Y + NODE_H / 2),
            ]
        )
    for offset, color in ((0.0, CYAN), (0.21, GREEN), (0.42, AMBER)):
        glow_dot(image, path_point(forward_path, phase * 1.45 + offset), color)

    feedback_y = 286
    feedback_points = [
        (NODE_X[-1] + NODE_W / 2, NODE_Y + NODE_H + 8),
        (NODE_X[-1] + NODE_W / 2, feedback_y),
        (NODE_X[1] + NODE_W / 2, feedback_y),
        (NODE_X[1] + NODE_W / 2, NODE_Y + NODE_H + 8),
    ]
    draw.line(feedback_points, fill=(68, 82, 99), width=2, joint="curve")
    draw_arrow(draw, (int(feedback_points[-2][0]), feedback_y), (int(feedback_points[-1][0]), int(feedback_points[-1][1])), (68, 82, 99))
    glow_dot(image, path_point(feedback_points, phase + 0.35), CORAL, radius=4)
    draw.text((534, feedback_y + 15), strings["feedback"], font=BODY_FONT, fill=MUTED)
    draw.text((32, 330), strings["lifecycle"], font=CAPTION_FONT, fill=(174, 192, 211))
    return image.convert("P", palette=Image.Palette.ADAPTIVE, colors=96)


def save_animation(output: Path, nodes: list[tuple[str, str, tuple[int, int, int]]], strings: dict[str, str]) -> None:
    frames = [make_frame(index, nodes, strings) for index in range(FRAMES)]
    frames[0].save(output, save_all=True, append_images=frames[1:], duration=55, loop=0, optimize=True, disposal=2)
    print(output)


def main() -> None:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    save_animation(
        OUTPUT_DIR / "team-memory-flow.gif",
        NODES_EN,
        {
            "title": "ENGINEERING EVIDENCE → MINIMAL SUFFICIENT CONTEXT",
            "subtitle": "A closed loop from historical work to verified coding outcomes",
            "feedback": "TEST OUTCOME · ATTRIBUTION · REVISION",
            "lifecycle": "recalled  →  selected  →  injected  →  used  →  validated  →  contributed",
        },
    )
    save_animation(
        OUTPUT_DIR / "team-memory-flow-cn.gif",
        NODES_CN,
        {
            "title": "工程证据 → 最小充分上下文",
            "subtitle": "从历史开发经验到可验证 Coding 结果的完整闭环",
            "feedback": "测试结果 · 贡献归因 · 资产修订",
            "lifecycle": "召回  →  筛选  →  注入  →  采用  →  验证  →  贡献确认",
        },
    )


if __name__ == "__main__":
    main()
