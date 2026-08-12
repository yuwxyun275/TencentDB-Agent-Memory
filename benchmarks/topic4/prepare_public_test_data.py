#!/usr/bin/env python3
"""Prepare public original SWE-bench test trajectories outside Verified.

The output is an additive source layer for a fixed Verified target set.  It
never exports target patches or test patches, and same-repository use is
guarded by both issue time and commit ancestry.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

from prepare_public_data import (
    VERIFIED_REVISION,
    VERIFIED_URL,
    build_time_respecting_eligibility,
    download,
    read_jsonl,
    read_verified,
    sha256,
)


SWE_BENCH_REVISION = "ac1995e464b07cbd69702e8490a07f6d557b69b5"
EXPERIMENTS_REVISION = "1faa91cade0562ba62b66c1c99e71f7b72d96f13"
DEFAULT_RUN = "20241103_OpenHands-CodeAct-2.1-sonnet-20241022"
S3_BUCKET_URL = "https://swe-bench-submissions.s3.amazonaws.com"
SWE_BENCH_TEST_URL = (
    "https://huggingface.co/datasets/SWE-bench/SWE-bench/resolve/"
    f"{SWE_BENCH_REVISION}/data/test-00000-of-00001.parquet?download=true"
)


def experiments_results_url(run: str) -> str:
    encoded_run = urllib.parse.quote(run, safe="")
    return (
        "https://raw.githubusercontent.com/SWE-bench/experiments/"
        f"{EXPERIMENTS_REVISION}/evaluation/test/{encoded_run}/results/results.json"
    )


def list_s3_trajectories(run: str) -> dict[str, dict[str, Any]]:
    prefix = f"test/{run}/trajs/"
    token: str | None = None
    objects: dict[str, dict[str, Any]] = {}
    namespace = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}
    while True:
        query = {"list-type": "2", "prefix": prefix, "max-keys": "1000"}
        if token:
            query["continuation-token"] = token
        request = urllib.request.Request(
            f"{S3_BUCKET_URL}/?{urllib.parse.urlencode(query)}",
            headers={"User-Agent": "topic4-public-eval/2.0"},
        )
        with urllib.request.urlopen(request, timeout=120) as response:
            root = ET.fromstring(response.read())
        for item in root.findall("s3:Contents", namespace):
            key = item.findtext("s3:Key", namespaces=namespace) or ""
            name = key.rsplit("/", 1)[-1]
            if not name.endswith((".json", ".traj")):
                continue
            instance_id = name.rsplit(".", 1)[0]
            objects[instance_id] = {
                "key": key,
                "size": int(item.findtext("s3:Size", namespaces=namespace) or 0),
                "etag": (item.findtext("s3:ETag", namespaces=namespace) or "").strip('"'),
            }
        if root.findtext("s3:IsTruncated", namespaces=namespace) != "true":
            break
        token = root.findtext("s3:NextContinuationToken", namespaces=namespace)
        if not token:
            raise RuntimeError("S3 listing was truncated without a continuation token")
    return objects


def s3_object_url(key: str) -> str:
    return f"{S3_BUCKET_URL}/{urllib.parse.quote(key, safe='/')}"


def write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as output:
        for row in rows:
            output.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--targets-file", type=Path, required=True)
    parser.add_argument("--repo-cache-root", type=Path, required=True)
    parser.add_argument("--trajectory-run", default=DEFAULT_RUN)
    parser.add_argument("--download-concurrency", type=int, default=32)
    parser.add_argument("--plan-only", action="store_true")
    args = parser.parse_args()

    raw = args.root / "data" / "raw"
    prepared = args.root / "data" / "prepared"
    raw.mkdir(parents=True, exist_ok=True)
    prepared.mkdir(parents=True, exist_ok=True)

    test_file = raw / "swe-bench-test.parquet"
    verified_file = raw / "swe-bench-verified.parquet"
    results_file = raw / f"{args.trajectory_run}-results.json"
    download(SWE_BENCH_TEST_URL, test_file)
    download(VERIFIED_URL, verified_file)
    download(experiments_results_url(args.trajectory_run), results_file)

    all_test = read_verified(test_file)
    verified_ids = {str(row["instance_id"]) for row in read_verified(verified_file)}
    targets = read_jsonl(args.targets_file)
    target_ids = {str(row["instance_id"]) for row in targets}
    if not target_ids <= verified_ids:
        raise RuntimeError("all fixed targets must belong to SWE-bench Verified")

    objects = list_s3_trajectories(args.trajectory_run)
    test_ids = {str(row["instance_id"]) for row in all_test}
    unknown_objects = set(objects) - test_ids
    if unknown_objects:
        raise RuntimeError(f"trajectory objects not in original test: {sorted(unknown_objects)[:5]}")
    source_rows = sorted(
        (
            row for row in all_test
            if str(row["instance_id"]) in objects
            and str(row["instance_id"]) not in verified_ids
            and str(row["instance_id"]) not in target_ids
        ),
        key=lambda row: str(row["instance_id"]),
    )
    source_ids = {str(row["instance_id"]) for row in source_rows}
    if source_ids & verified_ids or source_ids & target_ids:
        raise RuntimeError("leakage guard failed: original-test source overlaps Verified")

    temporal_eligibility = build_time_respecting_eligibility(
        source_rows,
        targets,
        args.repo_cache_root,
    )
    results = json.loads(results_file.read_text(encoding="utf-8"))
    resolved_ids = set(map(str, results.get("resolved", []))) & source_ids
    source_repo_counts = Counter(str(row["repo"]) for row in source_rows)
    plan = {
        "protocol_version": "topic4-original-test-public-v1-plan",
        "trajectory_run": args.trajectory_run,
        "original_test_count": len(all_test),
        "verified_excluded_count": len(verified_ids & test_ids),
        "selected_source_count": len(source_rows),
        "resolved_source_count": len(resolved_ids),
        "selected_source_bytes": sum(objects[source_id]["size"] for source_id in source_ids),
        "source_repository_counts": dict(sorted(source_repo_counts.items())),
        "source_target_instance_overlap": len(source_ids & target_ids),
        "targets_with_same_repo_historical_source": len({
            target_id
            for source_id in source_ids
            for target_id in temporal_eligibility[source_id]
        }),
        "same_repo_time_eligible_source_count": sum(
            1 for source_id in source_ids if temporal_eligibility[source_id]
        ),
    }
    if args.plan_only:
        print(json.dumps(plan, ensure_ascii=False, indent=2))
        return

    source_dir = raw / f"{args.trajectory_run}-trajectories"
    source_dir.mkdir(parents=True, exist_ok=True)

    def fetch(row: dict[str, Any]) -> tuple[str, Path]:
        instance_id = str(row["instance_id"])
        remote = objects[instance_id]
        suffix = Path(str(remote["key"])).suffix
        local = source_dir / f"{instance_id}{suffix}"
        expected_size = int(remote["size"])
        if local.exists() and local.stat().st_size != expected_size:
            local.unlink()
        partial = local.with_suffix(local.suffix + ".partial")
        if partial.exists() and partial.stat().st_size > expected_size:
            partial.unlink()
        download(s3_object_url(str(remote["key"])), local)
        if local.stat().st_size != expected_size:
            raise RuntimeError(f"download size mismatch for {instance_id}")
        return instance_id, local

    local_files: dict[str, Path] = {}
    concurrency = max(1, min(64, args.download_concurrency))
    with ThreadPoolExecutor(max_workers=concurrency) as executor:
        futures = [executor.submit(fetch, row) for row in source_rows]
        for future in as_completed(futures):
            instance_id, local = future.result()
            local_files[instance_id] = local

    trajectory_output = prepared / "source-trajectories.jsonl"
    source_hashes: dict[str, str] = {}
    with trajectory_output.open("w", encoding="utf-8") as output:
        for row in source_rows:
            instance_id = str(row["instance_id"])
            local = local_files[instance_id]
            trajectory = json.loads(local.read_text(encoding="utf-8"))
            if isinstance(trajectory, list):
                trajectory = {"messages": trajectory}
            if not isinstance(trajectory, dict):
                raise RuntimeError(f"unsupported trajectory shape for {instance_id}")
            trajectory.update({
                "instance_id": instance_id,
                "repository": row["repo"],
                "problem_statement": row["problem_statement"],
                "base_commit": row["base_commit"],
                "created_at": row.get("created_at"),
                "version": row.get("version"),
                "resolved": instance_id in resolved_ids,
                "source_dataset": "SWE-bench/SWE-bench+SWE-bench/experiments",
                "source_revision": f"{SWE_BENCH_REVISION}+{EXPERIMENTS_REVISION}",
                "source_split": "test_non_verified",
                "source_run": args.trajectory_run,
            })
            output.write(json.dumps(trajectory, ensure_ascii=False, separators=(",", ":")) + "\n")
            source_hashes[instance_id] = sha256(local)

    write_jsonl(prepared / "frozen-50.jsonl", targets)
    manifest = {
        "protocol_version": "topic4-original-test-public-v1",
        "sources": {
            "trajectories": {
                "dataset": "SWE-bench/SWE-bench+SWE-bench/experiments",
                "dataset_revision": SWE_BENCH_REVISION,
                "experiments_revision": EXPERIMENTS_REVISION,
                "run": args.trajectory_run,
                "selected": len(source_rows),
                "resolved": len(resolved_ids),
                "repositories": sorted(source_repo_counts),
                "repository_counts": dict(sorted(source_repo_counts.items())),
                "selected_source_eligibility": {
                    source_id: temporal_eligibility[source_id]
                    for source_id in sorted(source_ids)
                },
                "file_sha256": source_hashes,
            },
            "tasks": {
                "dataset": "SWE-bench/SWE-bench_Verified",
                "revision": VERIFIED_REVISION,
                "split": "test",
                "frozen": len(targets),
            },
        },
        "leakage_controls": {
            "source_split": "original_test_excluding_all_verified",
            "source_target_instance_overlap": 0,
            "source_verified_instance_overlap": 0,
            "source_issue_must_precede_target_issue": True,
            "source_base_commit_must_be_target_ancestor_for_same_repo": True,
            "target_gold_patch_exported": False,
            "target_test_patch_exported": False,
            "targets_without_same_repo_historical_source": sorted(
                target_ids - {
                    target_id
                    for source_id in source_ids
                    for target_id in temporal_eligibility[source_id]
                }
            ),
        },
        "plan": plan,
    }
    (prepared / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
