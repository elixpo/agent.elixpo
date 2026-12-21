from __future__ import annotations

from datetime import date
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from agents.news import __main__ as cli
from agents.news.core import (
    Highlight,
    collect_highlights,
    draft_edition,
    edition_marker,
    previous_week,
    publish_edition,
    render_edition,
)
from lib.github.discussions import DiscussionCategory, GitHubDiscussions
from lib.publication import UnsafePublication
from rtk import Router
from rtk.models import FunctionCall, Message, ToolCall

WEEK = date(2024, 12, 16)
HIGHLIGHT = Highlight(repository="project", number=13, title="feat: add image captions")


def _response(message: Message) -> SimpleNamespace:
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _merge(repo: str, number: int, title: str, *, day: int = 22, bot: bool = False) -> dict:
    return {
        "repository_url": f"https://api.github.com/repos/elixpo/{repo}",
        "number": number,
        "title": title,
        "body": "The news collector must never send PR bodies to a model.",
        "pull_request": {"merged_at": f"2024-12-{day:02d}T23:59:00Z"},
        "user": {"type": "Bot" if bot else "User"},
        "labels": [],
    }


def test_edition_is_for_the_previous_complete_utc_week() -> None:
    assert previous_week(date(2024, 12, 23)) == WEEK
    assert previous_week(date(2024, 12, 29)) == WEEK


async def test_collect_ranks_public_org_merges_and_limits_each_repo() -> None:
    items = [
        _merge("project", 3, "feat: third feature"),
        _merge("project", 4, "fix: unreleased bug", day=23),
        _merge("project", 5, "release: project v2", day=17),
        _merge("project", 2, "feat: second feature"),
        _merge("private", 9, "release: confidential"),
        _merge("other", 5, "fix: mobile captions"),
        _merge("other", 6, "fix: automated update", bot=True),
        _merge("other", 7, "chore: housekeeping"),
    ]

    def response(request: httpx.Request) -> httpx.Response:
        assert "Authorization" not in request.headers
        if request.url.path == "/search/issues":
            assert request.url.params["q"] == "org:elixpo is:pr is:public is:merged merged:2024-12-16..2024-12-22"
            return httpx.Response(200, json={"incomplete_results": False, "items": items})
        name = request.url.path.rsplit("/", 1)[-1]
        return httpx.Response(200, json={
            "private": False, "visibility": "internal" if name == "private" else "public", "full_name": f"elixpo/{name}"
        })

    async with httpx.AsyncClient(base_url="https://api.github.com", transport=httpx.MockTransport(response)) as public:
        selected = await collect_highlights(public, WEEK)

    assert {(item.repository, item.number) for item in selected} == {("project", 5), ("project", 3), ("other", 5)}
    assert selected[0].number == 5
    assert "body" not in selected[0].model_dump()


@pytest.mark.parametrize("verdict", ["SAFE", "UNSAFE", "This is not safe"])
async def test_model_copy_requires_an_explicit_safety_verdict(verdict: str) -> None:
    router = AsyncMock(spec=Router)
    router.call.side_effect = [
        _response(Message(role="assistant", tool_calls=[ToolCall(id="1", function=FunctionCall(
            name="submit_news_copy", arguments='{"summary":"The project added image captions."}'
        ))])),
        _response(Message(role="assistant", content=verdict)),
    ]
    if verdict == "SAFE":
        edition = await draft_edition(router, WEEK, [HIGHLIGHT])
        approved_text = f"{edition.title}\n\n{edition.body}"
        assert router.call.await_args.args[1][-1].content == approved_text
        assert HIGHLIGHT.url in edition.preview
    else:
        with pytest.raises(UnsafePublication):
            await draft_edition(router, WEEK, [HIGHLIGHT])
    assert [call.args[0] for call in router.call.await_args_list] == ["discussions", "safety"]


async def test_paid_safety_model_uses_a_deterministic_draft(monkeypatch) -> None:
    router = AsyncMock(spec=Router)
    router.resolve.side_effect = lambda role: {"model": role}
    monkeypatch.setattr(cli.Router, "from_settings", lambda *args, **kwargs: router)
    monkeypatch.setenv("ELIXPO_POLLINATIONS_API_KEY", "test")
    monkeypatch.setattr(cli, "fetch_catalog", lambda: [
        {"name": "discussions", "paid_only": False}, {"name": "safety", "paid_only": True},
    ])
    edition = await cli.prepare_edition(WEEK, [HIGHLIGHT])
    assert "add image captions" in edition.body
    router.call.assert_not_awaited()


@pytest.mark.parametrize("visibility", ["public", "private"])
async def test_publication_rechecks_visibility_and_reuses_the_weekly_discussion(visibility: str) -> None:
    edition = render_edition(WEEK, [HIGHLIGHT], "Image captions are available.")
    discussions = AsyncMock(spec=GitHubDiscussions)
    discussions.category.return_value = DiscussionCategory("ann", "Announcements", "announcements")
    discussions.find_in_category_since.side_effect = [None, {"url": "https://github.com/elixpo/elixpo/discussions/1"}]
    discussions.create.return_value = {"url": "https://github.com/elixpo/elixpo/discussions/1"}

    def response(request: httpx.Request) -> httpx.Response:
        repo = request.url.path.rsplit("/", 1)[-1]
        if repo == "project" and visibility == "private":
            return httpx.Response(404)
        return httpx.Response(200, json={"private": False, "visibility": "public", "full_name": f"elixpo/{repo}"})

    async with httpx.AsyncClient(base_url="https://api.github.com", transport=httpx.MockTransport(response)) as public:
        if visibility == "private":
            with pytest.raises(RuntimeError, match="no longer public"):
                await publish_edition(public, discussions, edition)
            discussions.create.assert_not_awaited()
        else:
            assert await publish_edition(public, discussions, edition) == discussions.create.return_value
            assert await publish_edition(public, discussions, edition) == discussions.create.return_value
            discussions.find_in_category_since.assert_awaited_with("ann", edition_marker(WEEK), date(2024, 12, 23))
            discussions.create.assert_awaited_once_with("ann", edition.title, edition.body, retry=False)
