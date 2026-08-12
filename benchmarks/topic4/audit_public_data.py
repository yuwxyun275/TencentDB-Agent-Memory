#!/usr/bin/env python3
"""Audit Topic 4 public data and compiled assets for provenance leakage."""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
from collections import Counter
from pathlib import Path
from typing import Any

from prepare_public_data import build_time_respecting_eligibility


ALLOWED_TARGET_FIELDS = {
    "instance_id",
    "repo",
    "base_commit",
    "problem_statement",
    "created_at",
    "version",
    "difficulty",
}
FORBIDDEN_TARGET_FIELDS = {
    "patch",
    "gold_patch",
    "test_patch",
    "hints_text",
    "FAIL_TO_PASS",
    "PASS_TO_PASS",
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    with path.open(encoding="utf-8") as stream:
        for line_number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            row = json.loads(line)
            if not isinstance(row, dict):
                raise ValueError(f"{path}:{line_number} is not a JSON object")
            rows.append(row)
    return rows


def duplicate_ids(rows: list[dict[str, Any]]) -> list[str]:
    counts = Counter(str(row.get("instance_id", "")) for row in rows)
    return sorted(instance_id for instance_id, count in counts.items() if not instance_id or count > 1)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--prepared-root", type=Path, default=Path(__file__).parent / "data" / "prepared")
    parser.add_argument("--asset-db", type=Path)
    parser.add_argument("--repo-cache-root", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    prepared = args.prepared_root.resolve()
    source_file = prepared / "source-trajectories.jsonl"
    dev_file = prepared / "dev-10.jsonl"
    frozen_file = prepared / "frozen-50.jsonl"
    manifest_file = prepared / "manifest.json"
    sources = read_jsonl(source_file)
    dev = read_jsonl(dev_file)
    frozen = read_jsonl(frozen_file)
    targets = dev + frozen
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    trajectory_manifest = manifest.get("sources", {}).get("trajectories", {})
    leakage_controls = manifest.get("leakage_controls", {})
    time_respecting = bool(trajectory_manifest.get("time_respecting"))

    source_ids = {str(row.get("instance_id", "")) for row in sources}
    target_ids = {str(row.get("instance_id", "")) for row in targets}
    source_repositories = Counter(str(row.get("repository", row.get("repo", ""))) for row in sources)
    target_repositories = Counter(str(row.get("repo", "")) for row in targets)
    failures: list[str] = []

    if duplicates := duplicate_ids(sources):
        failures.append(f"duplicate or missing source IDs: {duplicates[:10]}")
    if duplicates := duplicate_ids(targets):
        failures.append(f"duplicate or missing target IDs: {duplicates[:10]}")
    overlap = sorted(source_ids & target_ids)
    if overlap:
        failures.append(f"source/target instance overlap: {overlap[:10]}")
    uncovered = sorted(set(target_repositories) - set(source_repositories))
    if uncovered and not time_respecting:
        failures.append(f"target repositories without source trajectories: {uncovered}")

    unexpected_target_fields = sorted({key for row in targets for key in row} - ALLOWED_TARGET_FIELDS)
    forbidden_present = sorted({key for row in targets for key in row} & FORBIDDEN_TARGET_FIELDS)
    if unexpected_target_fields:
        failures.append(f"unexpected target fields: {unexpected_target_fields}")
    if forbidden_present:
        failures.append(f"forbidden answer fields exported: {forbidden_present}")

    bad_provenance = [
        str(row.get("instance_id", ""))
        for row in sources
        if not row.get("source_dataset") or not row.get("source_revision") or not row.get("source_run")
    ]
    if bad_provenance:
        failures.append(f"source trajectories missing public provenance: {bad_provenance[:10]}")

    declared_sources = trajectory_manifest.get("selected")
    if declared_sources != len(sources):
        failures.append(f"manifest source count {declared_sources!r} != actual {len(sources)}")
    declared_dev = manifest.get("sources", {}).get("tasks", {}).get("dev")
    declared_frozen = manifest.get("sources", {}).get("tasks", {}).get("frozen")
    if declared_dev != len(dev) or declared_frozen != len(frozen):
        failures.append(
            f"manifest target counts dev={declared_dev!r}, frozen={declared_frozen!r} "
            f"!= actual dev={len(dev)}, frozen={len(frozen)}"
        )

    temporal_audit: dict[str, Any] | None = None
    if time_respecting:
        if not args.repo_cache_root:
            failures.append("time-respecting dataset audit requires --repo-cache-root")
        else:
            normalized_sources = [
                {**row, "repo": row.get("repository", row.get("repo"))}
                for row in sources
            ]
            eligibility = build_time_respecting_eligibility(
                normalized_sources,
                targets,
                args.repo_cache_root,
            )
            sources_without_eligible_target = sorted(
                source_id for source_id, target_list in eligibility.items() if not target_list
            )
            if sources_without_eligible_target:
                failures.append(
                    "selected sources without a legal historical target: "
                    f"{sources_without_eligible_target[:10]}"
                )
            manifest_eligibility = trajectory_manifest.get("selected_source_eligibility", {})
            mismatched_eligibility = sorted(
                source_id
                for source_id, target_list in eligibility.items()
                if sorted(manifest_eligibility.get(source_id, [])) != sorted(target_list)
            )
            if mismatched_eligibility:
                failures.append(f"manifest temporal eligibility mismatch: {mismatched_eligibility[:10]}")
            covered_targets = {
                target_id for target_list in eligibility.values() for target_id in target_list
            }
            missing_targets = sorted(target_ids - covered_targets)
            declared_missing = sorted(leakage_controls.get("targets_without_any_historical_source", []))
            if missing_targets != declared_missing:
                failures.append(
                    f"manifest missing-target set differs: declared={declared_missing}, actual={missing_targets}"
                )
            temporal_audit = {
                "selected_sources_checked": len(eligibility),
                "selected_sources_without_eligible_target": sources_without_eligible_target,
                "targets_with_selected_historical_source": len(covered_targets),
                "targets_without_selected_historical_source": missing_targets,
                "manifest_eligibility_mismatches": mismatched_eligibility,
            }

    database_audit: dict[str, Any] | None = None
    if args.asset_db:
        connection = sqlite3.connect(args.asset_db)
        try:
            database_source_ids = {
                str(row[0]).removeprefix("trajectory:")
                for row in connection.execute(
                    "SELECT DISTINCT source_ref FROM meta_assets WHERE source_ref IS NOT NULL"
                )
            }
            unknown_database_sources = sorted(database_source_ids - source_ids)
            database_target_overlap = sorted(database_source_ids & target_ids)
            if unknown_database_sources:
                failures.append(f"asset DB contains undeclared source IDs: {unknown_database_sources[:10]}")
            if database_target_overlap:
                failures.append(f"asset DB contains target-derived sources: {database_target_overlap[:10]}")
            source_evidence_count, missing_source_times, missing_source_commits = connection.execute(
                """
                SELECT
                  COUNT(*),
                  SUM(CASE WHEN json_extract(metadata_json, '$.source_created_at') IS NULL THEN 1 ELSE 0 END),
                  SUM(CASE WHEN observed_version IS NULL OR observed_version = '' THEN 1 ELSE 0 END)
                FROM meta_asset_sources
                """
            ).fetchone()
            if time_respecting and missing_source_times:
                failures.append(f"asset DB source evidence missing timestamps: {missing_source_times}")
            if time_respecting and missing_source_commits:
                failures.append(f"asset DB source evidence missing commits: {missing_source_commits}")
            database_audit = {
                "path": str(args.asset_db.resolve()),
                "asset_source_ids": len(database_source_ids),
                "source_ids_without_assets": len(source_ids - database_source_ids),
                "unknown_source_ids": unknown_database_sources,
                "target_overlap": database_target_overlap,
                "source_evidence_rows": source_evidence_count,
                "source_evidence_missing_timestamp": missing_source_times,
                "source_evidence_missing_commit": missing_source_commits,
            }
        finally:
            connection.close()

    report = {
        "schema_version": "topic4-public-data-audit-v2",
        "passed": not failures,
        "prepared_root": str(prepared),
        "files": {
            "sources": {"rows": len(sources), "sha256": sha256(source_file)},
            "dev": {"rows": len(dev), "sha256": sha256(dev_file)},
            "frozen": {"rows": len(frozen), "sha256": sha256(frozen_file)},
            "manifest": {"sha256": sha256(manifest_file)},
        },
        "source_repository_counts": dict(sorted(source_repositories.items())),
        "target_repository_counts": dict(sorted(target_repositories.items())),
        "source_target_overlap": overlap,
        "unexpected_target_fields": unexpected_target_fields,
        "forbidden_target_fields": forbidden_present,
        "time_respecting": temporal_audit,
        "database": database_audit,
        "failures": failures,
    }
    rendered = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(rendered, encoding="utf-8")
    print(rendered, end="")
    if failures:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
