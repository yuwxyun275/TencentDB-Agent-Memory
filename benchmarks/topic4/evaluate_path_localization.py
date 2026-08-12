#!/usr/bin/env python3
"""Score repository path hints without exposing gold patches to the agent."""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

import pandas as pd


def patch_paths(patch: str) -> list[str]:
    return list(dict.fromkeys(
        match.group(2)
        for match in re.finditer(r"^diff --git a/(.+?) b/(.+?)$", patch, re.MULTILINE)
    ))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--diagnostic", required=True, type=Path)
    parser.add_argument("--dataset-parquet", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()

    rows = json.loads(args.diagnostic.read_text(encoding="utf-8"))["rows"]
    dataset = pd.read_parquet(args.dataset_parquet).set_index("instance_id")
    cutoffs = (1, 3, 5, 8)
    hits = {cutoff: 0 for cutoff in cutoffs}
    prompt_hits = 0
    details = []
    for row in rows:
        instance_id = row["instance_id"]
        gold = patch_paths(str(dataset.loc[instance_id, "patch"]))
        predicted = row["paths"]
        prompt_paths = row["promptPaths"]
        rank = min((predicted.index(item) + 1 for item in gold if item in predicted), default=None)
        for cutoff in cutoffs:
            hits[cutoff] += int(any(item in predicted[:cutoff] for item in gold))
        prompt_hit = any(item in prompt_paths for item in gold)
        prompt_hits += int(prompt_hit)
        details.append({
            "instance_id": instance_id,
            "gold_paths": gold,
            "rank": rank,
            "prompt_paths": prompt_paths,
            "prompt_hit": prompt_hit,
        })
    count = len(rows)
    report = {
        "protocol": "gold patches are used only by this offline scorer and are never exported to CodeBuddy",
        "tasks": count,
        "file_recall": {f"@{cutoff}": hits[cutoff] / max(1, count) for cutoff in cutoffs},
        "prompt_recall": prompt_hits / max(1, count),
        "abstained_tasks": sum(not row["promptPaths"] for row in rows),
        "details": details,
    }
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({key: value for key, value in report.items() if key != "details"}, indent=2))


if __name__ == "__main__":
    main()
