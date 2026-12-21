from agents.news.compose import Compositor, Lettering
from PIL import Image


def _blank() -> Image.Image:
    return Image.new("RGB", (1920, 1080), (120, 170, 120))


def test_compose_draws_every_slot():
    out = Compositor().compose(_blank(), Lettering("A doctor for Elixpoo", "Loops stop early",
                                                   ["PR #86 · merged", "thanks @koustavx08"], "agent.elixpo.com"))
    assert out.size == (1920, 1080)
    background = (120, 170, 120)
    for x, y in [(960, 90),     # title
                 (130, 470),    # note 1
                 (1790, 470),   # note 2
                 (200, 980),    # wordmark
                 (1760, 1000)]: # url
        assert out.getpixel((x, y)) != background, (x, y)
    assert out.getpixel((960, 600)) == background  # Lumi's area stays untouched


def test_branding_only_still_adds_wordmark_and_url():
    out = Compositor().compose(_blank(), Lettering())
    assert out.getpixel((960, 90)) == (120, 170, 120)
    assert out.getpixel((200, 980)) != (120, 170, 120)


def test_scales_with_image_size():
    out = Compositor().compose(Image.new("RGB", (1080, 608), "white"), Lettering("Hello"))
    assert out.size == (1080, 608)


def test_limits():
    compositor = Compositor()
    assert compositor.check(Lettering("x" * 33, "y" * 61, ["a", "b", "c"])) == [
        "title over 32 chars", "subtitle over 60 chars", "more than 2 notes"]
    assert compositor.check(Lettering("ok", notes=["n" * 29])) == ["note over 28 chars: '" + "n" * 29 + "'"]
