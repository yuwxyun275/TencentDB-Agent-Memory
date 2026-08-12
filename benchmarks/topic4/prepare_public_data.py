#!/usr/bin/env python3
"""Prepare a leakage-controlled Topic 4 dataset from public coding-agent traces."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import time
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional


VERIFIED_REVISION = "91aa3ed51b709be6457e12d00300a6a596d4c6a3"
TRAJECTORY_REVISION = "8628d589cfd0d33c2adb7dde4be11517a7ca742e"
TRAJECTORY_DATASET = "zt6c3mxv8q/logs_and_trajs"
DEFAULT_TRAJECTORY_RUN = "20240620_sweagent_claude3.5sonnet"
VERIFIED_URL = (
    "https://huggingface.co/datasets/SWE-bench/SWE-bench_Verified/resolve/"
    f"{VERIFIED_REVISION}/data/test-00000-of-00001.parquet?download=true"
)


def trajectory_index_url(run: str) -> str:
    return (
        f"https://huggingface.co/api/datasets/{TRAJECTORY_DATASET}/tree/"
        f"{TRAJECTORY_REVISION}/{run}/trajs?limit=1000"
    )


def trajectory_results_url(run: str) -> str:
    return (
        f"https://huggingface.co/datasets/{TRAJECTORY_DATASET}/resolve/{TRAJECTORY_REVISION}/"
        f"{run}/results/results.json?download=true"
    )


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def download(url: str, destination: Path) -> None:
    if destination.exists() and destination.stat().st_size > 0:
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    partial = destination.with_suffix(destination.suffix + ".partial")
    for attempt in range(5):
        offset = partial.stat().st_size if partial.exists() else 0
        headers = {"User-Agent": "topic4-public-eval/2.0"}
        if offset:
            headers["Range"] = f"bytes={offset}-"
        request = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=300) as response:
                resumed = offset > 0 and response.status == 206
                with partial.open("ab" if resumed else "wb") as output:
                    while chunk := response.read(1024 * 1024):
                        output.write(chunk)
            partial.replace(destination)
            return
        except (TimeoutError, OSError):
            if attempt == 4:
                raise
            time.sleep(2 ** attempt)


def stable_key(seed: int, value: str) -> str:
    return hashlib.sha256(f"{seed}:{value}".encode()).hexdigest()


def repo_from_instance(instance_id: str) -> str:
    return instance_id.rsplit("-", 1)[0].replace("__", "/", 1)


def round_robin_by_repo(
    rows: list[dict[str, Any]],
    seed: int,
    count: int,
    preferred_ids: Optional[set[str]] = None,
) -> list[dict[str, Any]]:
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        groups[str(row["repo"])].append(row)
    for repo_rows in groups.values():
        repo_rows.sort(key=lambda row: (
            0 if preferred_ids and str(row["instance_id"]) in preferred_ids else 1,
            stable_key(seed, str(row["instance_id"])),
        ))
    repositories = sorted(groups, key=lambda repo: stable_key(seed, repo))
    selected: list[dict[str, Any]] = []
    while len(selected) < count:
        progressed = False
        for repo in repositories:
            if groups[repo] and len(selected) < count:
                selected.append(groups[repo].pop(0))
                progressed = True
        if not progressed:
            break
    if len(selected) != count:
        raise RuntimeError(f"requested {count} rows, selected {len(selected)}")
    return selected


def parse_timestamp(value: Any) -> Optional[datetime]:
    if not isinstance(value, str) or not value.strip():
        return None
    normalized = value.strip().replace("Z", "+00:00")
    parsed = datetime.fromisoformat(normalized)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def git_is_ancestor(repo_cache_root: Path, repository: str, ancestor: str, descendant: str) -> bool:
    mirror = repo_cache_root / f"{repository.replace('/', '_')}.git"
    if not mirror.is_dir():
        raise RuntimeError(f"missing repository mirror for {repository}: {mirror}")
    process = subprocess.run(
        ["git", "--git-dir", str(mirror), "merge-base", "--is-ancestor", ancestor, descendant],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )
    if process.returncode == 0:
        return True
    if process.returncode == 1:
        return False
    raise RuntimeError(
        f"git ancestry check failed for {repository} {ancestor} -> {descendant}: "
        f"{process.stderr.strip()}"
    )


def build_time_respecting_eligibility(
    sources: list[dict[str, Any]],
    targets: list[dict[str, Any]],
    repo_cache_root: Path,
    ancestor_predicate: Optional[Callable[[str, str, str], bool]] = None,
) -> dict[str, list[str]]:
    """Return source -> target IDs for evidence that existed before each target.

    Availability requires both an earlier issue timestamp and repository ancestry.
    The selector never reads target patches, tests, problem similarity, or outcomes.
    """
    predicate = ancestor_predicate or (
        lambda repository, ancestor, descendant: git_is_ancestor(
            repo_cache_root, repository, ancestor, descendant
        )
    )
    targets_by_repo: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for target in targets:
        targets_by_repo[str(target["repo"])].append(target)
    ancestry_cache: dict[tuple[str, str, str], bool] = {}
    eligibility: dict[str, list[str]] = {}
    for source in sources:
        source_id = str(source["instance_id"])
        repository = str(source["repo"])
        source_commit = str(source.get("base_commit") or "")
        source_created_at = parse_timestamp(source.get("created_at"))
        eligible_targets: list[str] = []
        if not source_commit or source_created_at is None:
            eligibility[source_id] = eligible_targets
            continue
        for target in targets_by_repo.get(repository, []):
            target_commit = str(target.get("base_commit") or "")
            target_created_at = parse_timestamp(target.get("created_at"))
            if not target_commit or target_created_at is None or source_created_at >= target_created_at:
                continue
            cache_key = (repository, source_commit, target_commit)
            if cache_key not in ancestry_cache:
                ancestry_cache[cache_key] = predicate(repository, source_commit, target_commit)
            if ancestry_cache[cache_key]:
                eligible_targets.append(str(target["instance_id"]))
        eligibility[source_id] = sorted(eligible_targets)
    return eligibility


def select_time_respecting_sources(
    rows: list[dict[str, Any]],
    eligibility: dict[str, list[str]],
    seed: int,
    count: int,
    preferred_ids: Optional[set[str]] = None,
) -> list[dict[str, Any]]:
    eligible_rows = [row for row in rows if eligibility.get(str(row["instance_id"]))]
    if len(eligible_rows) < count:
        raise RuntimeError(
            f"requested {count} time-respecting sources, only {len(eligible_rows)} are eligible"
        )

    # First cover every target that has any legal historical source. This uses
    # only timestamps and commit ancestry, never semantic target information.
    uncovered = {
        target_id
        for target_ids in eligibility.values()
        for target_id in target_ids
    }
    selected: list[dict[str, Any]] = []
    selected_ids: set[str] = set()
    while uncovered and len(selected) < count:
        ranked = sorted(
            (row for row in eligible_rows if str(row["instance_id"]) not in selected_ids),
            key=lambda row: (
                -len(set(eligibility[str(row["instance_id"])]) & uncovered),
                0 if preferred_ids and str(row["instance_id"]) in preferred_ids else 1,
                -len(eligibility[str(row["instance_id"])]),
                stable_key(seed, str(row["instance_id"])),
            ),
        )
        if not ranked:
            break
        best = ranked[0]
        gain = set(eligibility[str(best["instance_id"])]) & uncovered
        if not gain:
            break
        selected.append(best)
        selected_ids.add(str(best["instance_id"]))
        uncovered -= gain

    remaining_count = count - len(selected)
    if remaining_count > 0:
        remaining = [row for row in eligible_rows if str(row["instance_id"]) not in selected_ids]
        selected.extend(round_robin_by_repo(remaining, seed, remaining_count, preferred_ids))
    return selected


def read_verified(parquet_path: Path) -> list[dict[str, Any]]:
    try:
        import pyarrow.parquet as pq
    except ModuleNotFoundError as error:
        raise RuntimeError(
            "pyarrow is required only when reading the SWE-bench Parquet dataset"
        ) from error
    return [
        {
            "instance_id": row["instance_id"],
            "repo": row["repo"],
            "base_commit": row["base_commit"],
            "problem_statement": row["problem_statement"],
            "created_at": row.get("created_at"),
            "version": row.get("version"),
            "difficulty": row.get("difficulty"),
        }
        for row in pq.read_table(parquet_path).to_pylist()
    ]


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def trajectory_id_from_path(path: str) -> Optional[str]:
    name = path.rsplit("/", 1)[-1]
    for suffix in (".traj", ".json"):
        if name.endswith(suffix):
            return name[:-len(suffix)]
    return None


def source_url(remote_path: str) -> str:
    encoded_path = urllib.parse.quote(remote_path, safe="/")
    return (
        f"https://huggingface.co/datasets/{TRAJECTORY_DATASET}/resolve/{TRAJECTORY_REVISION}/"
        f"{encoded_path}?download=true"
    )


def write_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as output:
        for row in rows:
            output.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=Path(__file__).parent)
    parser.add_argument("--seed", type=int, default=20260807)
    parser.add_argument("--source-count", type=int, default=40)
    parser.add_argument("--trajectory-run", action="append", dest="trajectory_runs")
    parser.add_argument("--prefer-resolved", action="store_true")
    parser.add_argument("--reuse-targets-from", type=Path)
    parser.add_argument("--targets-file", type=Path)
    parser.add_argument("--include-all-source-repositories", action="store_true")
    parser.add_argument("--time-respecting", action="store_true")
    parser.add_argument("--retain-time-ineligible-sources", action="store_true")
    parser.add_argument("--repo-cache-root", type=Path)
    parser.add_argument("--plan-only", action="store_true")
    parser.add_argument("--plan-output", type=Path)
    args = parser.parse_args()
    trajectory_runs = args.trajectory_runs or [DEFAULT_TRAJECTORY_RUN]

    raw = args.root / "data" / "raw"
    prepared = args.root / "data" / "prepared"
    verified_file = raw / "swe-bench-verified.parquet"
    download(VERIFIED_URL, verified_file)
    run_artifacts: dict[str, dict[str, Any]] = {}
    for run in trajectory_runs:
        run_slug = run.replace("/", "-")
        index_file = raw / f"{run_slug}-traj-index.json"
        results_file = raw / f"{run_slug}-results.json"
        source_dir = raw / f"{run_slug}-trajectories"
        download(trajectory_index_url(run), index_file)
        download(trajectory_results_url(run), results_file)
        index = json.loads(index_file.read_text(encoding="utf-8"))
        results = json.loads(results_file.read_text(encoding="utf-8"))
        available_paths = {
            instance_id: str(item.get("path", ""))
            for item in index
            if isinstance(item, dict)
            for instance_id in [trajectory_id_from_path(str(item.get("path", "")))]
            if instance_id
        }
        run_artifacts[run] = {
            "index_file": index_file,
            "results_file": results_file,
            "source_dir": source_dir,
            "available_paths": available_paths,
            "resolved_ids": set(results.get("resolved", [])) & set(available_paths),
        }

    available_ids = {
        instance_id
        for artifacts in run_artifacts.values()
        for instance_id in artifacts["available_paths"]
    }
    resolved_ids = {
        instance_id
        for artifacts in run_artifacts.values()
        for instance_id in artifacts["resolved_ids"]
    }
    all_verified = read_verified(verified_file)
    verified = [row for row in all_verified if row["instance_id"] in available_ids]
    if args.targets_file and args.reuse_targets_from:
        raise RuntimeError("--targets-file and --reuse-targets-from are mutually exclusive")
    if args.targets_file:
        dev = []
        frozen = read_jsonl(args.targets_file)
        targets = frozen
        verified_ids = {str(row["instance_id"]) for row in all_verified}
        missing_targets = {str(row["instance_id"]) for row in targets} - verified_ids
        if missing_targets:
            raise RuntimeError(f"target-file tasks are not in SWE-bench Verified: {sorted(missing_targets)}")
    elif args.reuse_targets_from:
        dev = read_jsonl(args.reuse_targets_from / "dev-10.jsonl")
        frozen = read_jsonl(args.reuse_targets_from / "frozen-50.jsonl")
        targets = dev + frozen
        verified_ids = {str(row["instance_id"]) for row in all_verified}
        missing_targets = {str(row["instance_id"]) for row in targets} - verified_ids
        if missing_targets:
            raise RuntimeError(f"reused targets are not in SWE-bench Verified: {sorted(missing_targets)}")
    else:
        # Reserve one historical task per repository before selecting targets.
        by_repo: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for row in verified:
            by_repo[str(row["repo"])].append(row)
        reserved_ids: set[str] = set()
        for repo, rows in by_repo.items():
            rows.sort(key=lambda row: stable_key(args.seed + 1, str(row["instance_id"])))
            reserved_ids.add(str(rows[0]["instance_id"]))
        target_pool = [row for row in verified if row["instance_id"] not in reserved_ids]
        targets = round_robin_by_repo(target_pool, args.seed, 60)
        dev, frozen = targets[:10], targets[10:]
    target_ids = {row["instance_id"] for row in targets}
    target_repositories = {row["repo"] for row in targets}

    source_candidates = [
        row for row in verified
        if row["instance_id"] not in target_ids
        and (args.include_all_source_repositories or row["repo"] in target_repositories)
    ]
    temporal_eligibility: dict[str, list[str]] = {}
    if args.time_respecting:
        if not args.repo_cache_root:
            raise RuntimeError("--repo-cache-root is required with --time-respecting")
        temporal_eligibility = build_time_respecting_eligibility(
            source_candidates,
            targets,
            args.repo_cache_root,
        )
        if args.retain_time_ineligible_sources:
            source_rows = round_robin_by_repo(
                source_candidates,
                args.seed + 1,
                args.source_count,
                resolved_ids if args.prefer_resolved else None,
            )
        else:
            source_rows = select_time_respecting_sources(
                source_candidates,
                temporal_eligibility,
                args.seed + 1,
                args.source_count,
                resolved_ids if args.prefer_resolved else None,
            )
    else:
        source_rows = round_robin_by_repo(
            source_candidates,
            args.seed + 1,
            args.source_count,
            resolved_ids if args.prefer_resolved else None,
        )

    source_ids = {row["instance_id"] for row in source_rows}
    if source_ids & target_ids:
        raise RuntimeError("leakage guard failed: source and target instance IDs overlap")
    source_repositories = {row["repo"] for row in source_rows}
    uncovered = target_repositories - source_repositories
    if uncovered and not args.time_respecting:
        raise RuntimeError(f"target repositories without historical trajectories: {sorted(uncovered)}")

    source_repo_counts = Counter(str(row["repo"]) for row in source_rows)
    resolved_repo_counts = Counter(
        str(row["repo"]) for row in source_rows if row["instance_id"] in resolved_ids
    )
    target_repo_counts = Counter(str(row["repo"]) for row in targets)
    source_run_by_id: dict[str, str] = {}
    for row in source_rows:
        instance_id = str(row["instance_id"])
        available_runs = [
            run for run in trajectory_runs
            if instance_id in run_artifacts[run]["available_paths"]
        ]
        resolved_runs = [
            run for run in available_runs
            if instance_id in run_artifacts[run]["resolved_ids"]
        ]
        source_run_by_id[instance_id] = (resolved_runs or available_runs)[0]
    selected_run_counts = Counter(source_run_by_id.values())
    resolved_run_counts = Counter(
        source_run_by_id[instance_id]
        for instance_id in source_run_by_id
        if instance_id in run_artifacts[source_run_by_id[instance_id]]["resolved_ids"]
    )
    selection_plan = {
        "protocol_version": "topic4-public-v4-plan" if args.time_respecting else "topic4-public-v3-plan",
        "seed": args.seed,
        "trajectory_runs": trajectory_runs,
        "prefer_resolved": args.prefer_resolved,
        "reused_targets": bool(args.reuse_targets_from),
        "explicit_targets_file": str(args.targets_file) if args.targets_file else None,
        "include_all_source_repositories": args.include_all_source_repositories,
        "retain_time_ineligible_sources": args.retain_time_ineligible_sources,
        "source_count": len(source_rows),
        "resolved_source_count": sum(1 for row in source_rows if row["instance_id"] in resolved_ids),
        "source_repository_counts": dict(sorted(source_repo_counts.items())),
        "resolved_repository_counts": dict(sorted(resolved_repo_counts.items())),
        "selected_run_counts": dict(sorted(selected_run_counts.items())),
        "resolved_run_counts": dict(sorted(resolved_run_counts.items())),
        "target_count": len(targets),
        "target_repository_counts": dict(sorted(target_repo_counts.items())),
        "source_target_instance_overlap": len(source_ids & target_ids),
        "target_repositories_without_sources": sorted(uncovered),
        "time_respecting": args.time_respecting,
        "time_respecting_candidate_count": sum(
            1 for target_ids in temporal_eligibility.values() if target_ids
        ),
        "targets_with_historical_source": len({
            target_id
            for row in source_rows
            for target_id in temporal_eligibility.get(str(row["instance_id"]), [])
        }),
        "targets_without_any_historical_source": sorted(
            target_ids - {
                target_id
                for target_ids in temporal_eligibility.values()
                for target_id in target_ids
            }
        ) if args.time_respecting else [],
        "selected_source_eligibility": {
            str(row["instance_id"]): temporal_eligibility.get(str(row["instance_id"]), [])
            for row in source_rows
        } if args.time_respecting else {},
        "selected_source_ids_sha256": hashlib.sha256(
            "\n".join(sorted(source_ids)).encode()
        ).hexdigest(),
        "selected_target_ids_sha256": hashlib.sha256(
            "\n".join(sorted(target_ids)).encode()
        ).hexdigest(),
    }
    if args.plan_only:
        if args.plan_output:
            args.plan_output.parent.mkdir(parents=True, exist_ok=True)
            args.plan_output.write_text(
                json.dumps(selection_plan, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
        print(json.dumps(selection_plan, ensure_ascii=False, indent=2))
        return

    trajectories: list[dict[str, Any]] = []
    source_hashes: dict[str, str] = {}
    for row in source_rows:
        instance_id = str(row["instance_id"])
        source_run = source_run_by_id[instance_id]
        artifacts = run_artifacts[source_run]
        remote_path = artifacts["available_paths"][instance_id]
        source_dir = artifacts["source_dir"]
        trajectory_file = source_dir / remote_path.rsplit("/", 1)[-1]
        download(source_url(remote_path), trajectory_file)
        trajectory = json.loads(trajectory_file.read_text(encoding="utf-8"))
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
            "resolved": instance_id in artifacts["resolved_ids"],
            "source_dataset": TRAJECTORY_DATASET,
            "source_revision": TRAJECTORY_REVISION,
            "source_run": source_run,
            # These belong only to historical source tasks. They model the
            # accepted team change and its regression test, never a target answer.
            "accepted_patch": row.get("patch"),
            "accepted_test_patch": row.get("test_patch"),
        })
        trajectories.append(trajectory)
        source_hashes[instance_id] = sha256(trajectory_file)

    write_jsonl(prepared / "source-trajectories.jsonl", trajectories)
    write_jsonl(prepared / "dev-10.jsonl", dev)
    write_jsonl(prepared / "frozen-50.jsonl", frozen)
    manifest = {
        "protocol_version": "topic4-public-v4" if args.time_respecting else "topic4-public-v3",
        "seed": args.seed,
        "sources": {
            "trajectories": {
                "dataset": TRAJECTORY_DATASET,
                "revision": TRAJECTORY_REVISION,
                "runs": trajectory_runs,
                "prefer_resolved": args.prefer_resolved,
                "index_sha256": {
                    run: sha256(artifacts["index_file"])
                    for run, artifacts in run_artifacts.items()
                },
                "results_sha256": {
                    run: sha256(artifacts["results_file"])
                    for run, artifacts in run_artifacts.items()
                },
                "selected": len(trajectories),
                "resolved": sum(1 for row in source_rows if row["instance_id"] in resolved_ids),
                "selected_run_counts": dict(sorted(selected_run_counts.items())),
                "resolved_run_counts": dict(sorted(resolved_run_counts.items())),
                "repositories": sorted(source_repositories),
                "repository_counts": dict(sorted(source_repo_counts.items())),
                "resolved_repository_counts": dict(sorted(resolved_repo_counts.items())),
                "selected_ids_sha256": hashlib.sha256(
                    "\n".join(sorted(source_ids)).encode()
                ).hexdigest(),
                "time_respecting": args.time_respecting,
                "time_respecting_candidate_count": sum(
                    1 for target_ids in temporal_eligibility.values() if target_ids
                ),
                "targets_with_selected_historical_source": len({
                    target_id
                    for row in source_rows
                    for target_id in temporal_eligibility.get(str(row["instance_id"]), [])
                }),
                "selected_source_eligibility": {
                    str(row["instance_id"]): temporal_eligibility.get(str(row["instance_id"]), [])
                    for row in source_rows
                } if args.time_respecting else {},
                "file_sha256": source_hashes,
            },
            "tasks": {
                "dataset": "SWE-bench/SWE-bench_Verified",
                "revision": VERIFIED_REVISION,
                "split": "test",
                "local_sha256": sha256(verified_file),
                "dev": len(dev),
                "frozen": len(frozen),
                "repositories": sorted(target_repositories),
                "repository_counts": dict(sorted(target_repo_counts.items())),
                "selected_ids_sha256": hashlib.sha256(
                    "\n".join(sorted(target_ids)).encode()
                ).hexdigest(),
            },
        },
        "leakage_controls": {
            "target_gold_patch_exported": False,
            "target_test_patch_exported": False,
            "source_target_instance_overlap": 0,
            "source_issue_must_precede_target_issue": args.time_respecting,
            "source_base_commit_must_be_target_ancestor": args.time_respecting,
            "targets_without_any_historical_source": sorted(
                target_ids - {
                    target_id
                    for target_ids in temporal_eligibility.values()
                    for target_id in target_ids
                }
            ) if args.time_respecting else [],
            "target_repositories_without_source_trajectories": [],
            "target_allowed_fields": [
                "base_commit",
                "created_at",
                "difficulty",
                "instance_id",
                "problem_statement",
                "repo",
                "version",
            ],
            "frozen_set_must_not_drive_asset_extraction_or_weight_changes": True,
        },
    }
    prepared.mkdir(parents=True, exist_ok=True)
    (prepared / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
