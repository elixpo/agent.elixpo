"""CLI used by the weekly draft and manual publish jobs."""

from __future__ import annotations

import argparse
import asyncio
import os
from datetime import date, datetime, timezone
from pathlib import Path

import httpx
from lib.github.api import GITHUB_API, GitHubAPI
from lib.github.discussions import GitHubDiscussions
from rtk import Budget, Router
from rtk.model_audit import fetch_catalog, problems

from agents.news.core import (
    DISCUSSIONS_REPO,
    ORG,
    Edition,
    Highlight,
    collect_highlights,
    draft_edition,
    previous_week,
    publish_edition,
    render_edition,
)


async def prepare_edition(week_start: date, highlights: list[Highlight]) -> Edition:
    if os.environ.get("ELIXPO_POLLINATIONS_API_KEY"):
        router = Router.from_settings("news", budget=Budget("news", limit=8_000), cache=None)
        try:
            models = {role: router.resolve(role)["model"] for role in ("discussions", "safety")}
            try:
                catalog = await asyncio.to_thread(fetch_catalog)
            except (OSError, ValueError):
                catalog = []
            if not problems(models, catalog):
                return await draft_edition(router, week_start, highlights)
            print("Free-tier writing and safety models could not both be verified. Using public PR headlines.")
        finally:
            await router.aclose()
    return render_edition(week_start, highlights, "Highlights from merged pull requests across Elixpo this week.")


async def run(mode: str, directory: Path) -> None:
    async with httpx.AsyncClient(base_url=GITHUB_API, timeout=20) as public:
        if mode == "draft":
            week_start = previous_week(datetime.now(timezone.utc).date())
            highlights = await collect_highlights(public, week_start)
            if not highlights:
                print(f"No qualifying public merges for the week of {week_start}.")
                return
            edition = await prepare_edition(week_start, highlights)
            directory.mkdir(parents=True, exist_ok=True)
            (directory / "edition.md").write_text(edition.preview, encoding="utf-8")
            (directory / "edition.json").write_text(edition.model_dump_json(indent=2), encoding="utf-8")
            return

        edition = Edition.model_validate_json((directory / "edition.json").read_text(encoding="utf-8"))
        if (directory / "edition.md").read_text(encoding="utf-8") != edition.preview:
            raise RuntimeError("The reviewed Markdown does not match the edition payload")
        token = os.environ.get("GITHUB_TOKEN")
        if not token:
            raise RuntimeError("GITHUB_TOKEN is required to publish a Discussion")
        api = GitHubAPI.from_token(token)
        try:
            discussion = await publish_edition(public, GitHubDiscussions(api, ORG, DISCUSSIONS_REPO), edition)
            print(discussion["url"])
        finally:
            await api.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("draft", "publish"))
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    asyncio.run(run(args.mode, args.directory))


if __name__ == "__main__":
    main()
