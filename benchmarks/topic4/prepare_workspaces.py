#!/usr/bin/env python3
"""Create isolated repository checkouts for each Topic 4 evaluation mode."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
from pathlib import Path
from typing import Any


DEFAULT_MODES = (
    "no_assets",
    "routing_only",
    "repository_full_context",
    "full_context",
    "minimal_context",
    "qwen_top3",
    "qwen_top6",
    "runtime_context",
    "ablation",
    "oracle",
)


def run(*args: str, cwd: Path | None = None) -> str:
    completed = subprocess.run(
        args,
        cwd=cwd,
        check=True,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    return completed.stdout.strip()


def safe_id(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "_", value)


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def ensure_mirror(repo: str, cache_root: Path, fetch: bool) -> Path:
    mirror = cache_root / f"{safe_id(repo)}.git"
    if not mirror.exists():
        mirror.parent.mkdir(parents=True, exist_ok=True)
        run("git", "clone", "--mirror", f"https://github.com/{repo}.git", str(mirror))
    elif fetch:
        run("git", "fetch", "--all", "--prune", cwd=mirror)
    return mirror


def ensure_workspace(mirror: Path, workspace: Path, base_commit: str) -> str:
    if workspace.exists():
        if not (workspace / ".git").exists():
            raise RuntimeError(f"existing path is not a git workspace: {workspace}")
        head = run("git", "rev-parse", "HEAD", cwd=workspace)
        dirty = run("git", "status", "--porcelain", cwd=workspace)
        if head != base_commit:
            raise RuntimeError(f"workspace HEAD mismatch: {workspace} has {head}, expected {base_commit}")
        if dirty:
            raise RuntimeError(f"workspace contains changes; use a new root instead of overwriting it: {workspace}")
        return "reused"

    workspace.parent.mkdir(parents=True, exist_ok=True)
    run("git", "clone", "--shared", "--no-checkout", str(mirror), str(workspace))
    run("git", "checkout", "--detach", base_commit, cwd=workspace)
    return "created"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--tasks", type=Path, required=True)
    parser.add_argument("--workspace-root", type=Path, required=True)
    parser.add_argument("--cache-root", type=Path)
    parser.add_argument("--modes", default=",".join(DEFAULT_MODES))
    parser.add_argument("--limit", type=int)
    parser.add_argument("--fetch", action="store_true")
    args = parser.parse_args()

    workspace_root = args.workspace_root.resolve()
    cache_root = (args.cache_root or workspace_root / "_repo_cache").resolve()
    modes = tuple(mode.strip() for mode in args.modes.split(",") if mode.strip())
    invalid = set(modes) - set(DEFAULT_MODES)
    if invalid:
        raise ValueError(f"unsupported modes: {sorted(invalid)}")

    tasks = read_jsonl(args.tasks.resolve())
    if args.limit is not None:
        tasks = tasks[: max(0, args.limit)]
    records: list[dict[str, str]] = []
    mirrors: dict[str, Path] = {}
    for task in tasks:
        repo = str(task["repo"])
        mirror = mirrors.get(repo)
        if mirror is None:
            mirror = ensure_mirror(repo, cache_root, args.fetch)
            mirrors[repo] = mirror
        for mode in modes:
            workspace = workspace_root / mode / safe_id(str(task["instance_id"]))
            status = ensure_workspace(mirror, workspace, str(task["base_commit"]))
            records.append({
                "instance_id": str(task["instance_id"]),
                "mode": mode,
                "workspace": str(workspace),
                "status": status,
            })

    manifest = {
        "tasks": len(tasks),
        "modes": list(modes),
        "workspaces": len(records),
        "cache_root": str(cache_root),
        "records": records,
    }
    workspace_root.mkdir(parents=True, exist_ok=True)
    (workspace_root / "workspace-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(json.dumps({key: value for key, value in manifest.items() if key != "records"}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
