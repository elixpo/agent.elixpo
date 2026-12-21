"""Cut the Elixpo wordmark out of brand-production's flat PNG into a transparent PNG.

    python scripts/extract_wordmark.py <brand-production>/branding/brand/elixpo_word_mask_text.png

brand-production ships the wordmark on a light dotted background. Ink (red E, black "lixpo",
violet "Built in the Open") is far from white; the dots and lines are near-white grey. Alpha
comes from how far each pixel is from white, so anti-aliased edges stay smooth, and the ink
colour is recovered by un-blending it from white. Writes brand/elixpo-wordmark.png.
"""

from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
FLOOR, CEIL = 48, 120  # distance from white: below FLOOR is background, above CEIL is solid ink


def extract(source: Path) -> Image.Image:
    image = Image.open(source).convert("RGB")
    out = Image.new("RGBA", image.size)
    pixels = []
    for r, g, b in image.get_flattened_data():
        distance = 255 - min(r, g, b)
        alpha = max(0.0, min(1.0, (distance - FLOOR) / (CEIL - FLOOR)))
        if alpha == 0:
            pixels.append((0, 0, 0, 0))
            continue
        # un-blend from white: observed = alpha*ink + (1-alpha)*255
        ink = [max(0, min(255, round((c - (1 - alpha) * 255) / alpha))) for c in (r, g, b)]
        pixels.append((*ink, round(alpha * 255)))
    out.putdata(pixels)
    return out.crop(out.getbbox())


if __name__ == "__main__":
    result = extract(Path(sys.argv[1]))
    target = ROOT / "brand/elixpo-wordmark.png"
    result.save(target, optimize=True)
    print(f"{target} {result.size}")
