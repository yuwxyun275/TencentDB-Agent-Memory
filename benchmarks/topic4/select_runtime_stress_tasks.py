#!/usr/bin/env python3
"""Build a leakage-controlled development set with historical asset coverage.

The selector deliberately reads only task metadata and problem statements from
SWE-bench. Gold patches, test patches, and expected test names are never loaded.
The resulting set is a development stress test for the runtime asset mechanism,
not a replacement for the frozen generalization set.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sqlite3
import subprocess
from collections import Counter
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

import pyarrow.parquet as pq


ALLOWED_TASK_COLUMNS = (
    "repo",
    "instance_id",
    "base_commit",
    "problem_statement",
    "created_at",
    "version",
    "difficulty",
)
ACTIONABLE_KINDS = {
    "historical_solution",
    "failure_pattern",
    "code_knowledge",
    "test_strategy",
    "project_convention",
}
SOLUTION_KINDS = {"historical_solution", "failure_pattern", "code_knowledge"}
STRONG_EVIDENCE = {"test_validated", "reviewed", "authoritative"}
GENERIC_SYMBOLS = {
    "__init__",
    "add_arguments",
    "execute",
    "get",
    "handle",
    "none",
    "set",
    "sum",
}
STOP_WORDS = {
    "about", "after", "also", "and", "are", "argument", "behavior", "before", "being", "but",
    "can", "change", "class", "code", "could", "current", "description", "different", "does", "error",
    "expected", "feature", "fix", "for", "from", "function", "generated", "has", "have", "implementation",
    "including", "into", "issue", "make", "method", "more", "not", "only", "other", "problem", "project",
    "python", "reproduce", "reproduction", "return", "returned", "returning", "should", "test", "tests", "that",
    "the", "their", "there", "these", "this", "used", "using", "value", "values", "version", "versions", "was",
    "were", "when", "which", "with", "would",
}
TOKEN_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{2,}")
PATH_RE = re.compile(
    r"(?<![\w./-])(?:[\w.-]+/)+[\w.-]+\.(?:py|rst|txt|md|js|ts|tsx|json|yaml|yml)(?![\w./-])",
)


@dataclass(frozen=True)
class AssetDocument:
    asset_id: str
    source_instance: str
    source_commit: str
    source_created_at: str
    repository: str
    kind: str
    evidence_state: str
    name: str
    claim: str
    paths: tuple[str, ...]
    symbols: tuple[str, ...]
    text: str


def parse_time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def lexical_tokens(text: str) -> set[str]:
    return {
        token.lower().strip("._-")
        for token in TOKEN_RE.findall(text)
        if len(token.strip("._-")) >= 4 and token.lower().strip("._-") not in STOP_WORDS
    }


def task_paths(text: str) -> set[str]:
    return set(PATH_RE.findall(text))


def task_symbols(text: str) -> set[str]:
    symbols = set(re.findall(r"`([A-Za-z_][A-Za-z0-9_.]{2,})`", text))
    symbols.update(re.findall(r"\b([A-Za-z_][A-Za-z0-9_]{2,})\s*\(", text))
    return {symbol.lower() for symbol in symbols}


def has_embedded_solution(text: str) -> bool:
    patterns = (
        r"\bwe should\b",
        r"\bshould (?:add|change|replace|remove)\b",
        r"\bthe fix is\b",
        r"\bproposed (?:fix|solution)\b",
        r"\bwould (?:it )?make sense to add\b",
        r"(?:应该|改为|替换为|修复是)",
    )
    return any(re.search(pattern, text, re.IGNORECASE) for pattern in patterns)


def source_instance(source_ref: str) -> str | None:
    return source_ref.removeprefix("trajectory:") if source_ref.startswith("trajectory:") else None


def load_assets(db_path: Path) -> list[AssetDocument]:
    connection = sqlite3.connect(db_path)
    try:
        rows = connection.execute(
            """
            SELECT a.asset_id, a.source_ref, a.name, r.asset_kind, r.claim,
                   r.applicability_json, r.evidence_state, r.metadata_json,
                   s.observed_version, s.metadata_json
            FROM meta_assets a
            JOIN meta_asset_revisions r ON r.asset_id = a.asset_id
            JOIN meta_asset_sources s ON s.asset_id = a.asset_id
            WHERE r.revision = (
              SELECT MAX(r2.revision) FROM meta_asset_revisions r2 WHERE r2.asset_id = a.asset_id
            )
              AND a.status NOT IN ('deprecated', 'archived', 'failed')
              AND a.source_ref LIKE 'trajectory:%'
            ORDER BY a.asset_id, s.source_id
            """
        ).fetchall()
    finally:
        connection.close()

    documents: list[AssetDocument] = []
    seen: set[str] = set()
    for asset_id, ref, name, kind, claim, raw_app, evidence, raw_metadata, commit, raw_source_metadata in rows:
        if str(asset_id) in seen or str(kind) not in ACTIONABLE_KINDS:
            continue
        if str(kind) in SOLUTION_KINDS and str(evidence) not in STRONG_EVIDENCE:
            continue
        instance_id = source_instance(str(ref))
        if not instance_id or not commit:
            continue
        applicability = json.loads(raw_app or "{}")
        metadata = json.loads(raw_metadata or "{}")
        source_metadata = json.loads(raw_source_metadata or "{}")
        playbook = metadata.get("playbook") or {}
        repositories = applicability.get("repositories") or []
        source_created_at = source_metadata.get("source_created_at")
        if len(repositories) != 1 or not source_created_at:
            continue
        paths = tuple(dict.fromkeys([
            *(applicability.get("paths") or []),
            *(playbook.get("targetPaths") or []),
        ]))
        symbols = tuple(dict.fromkeys(playbook.get("targetSymbols") or []))
        text = "\n".join([
            str(name),
            str(claim),
            json.dumps(applicability, ensure_ascii=False),
            json.dumps(playbook, ensure_ascii=False),
        ])
        documents.append(AssetDocument(
            asset_id=str(asset_id),
            source_instance=instance_id,
            source_commit=str(commit),
            source_created_at=str(source_created_at),
            repository=str(repositories[0]),
            kind=str(kind),
            evidence_state=str(evidence),
            name=str(name),
            claim=str(claim),
            paths=paths,
            symbols=symbols,
            text=text,
        ))
        seen.add(str(asset_id))
    return documents


def build_idf(documents: Iterable[AssetDocument]) -> tuple[Counter[str], int]:
    document_frequency: Counter[str] = Counter()
    count = 0
    for document in documents:
        count += 1
        document_frequency.update(lexical_tokens(document.text))
    return document_frequency, max(1, count)


def idf(token: str, document_frequency: Counter[str], document_count: int) -> float:
    return math.log((document_count + 1) / (document_frequency.get(token, 0) + 1)) + 1


def score_pair(
    task: dict[str, Any],
    asset: AssetDocument,
    document_frequency: Counter[str],
    document_count: int,
) -> dict[str, Any] | None:
    problem = str(task["problem_statement"])
    query_tokens = lexical_tokens(problem)
    asset_tokens = lexical_tokens(asset.text)
    shared = query_tokens & asset_tokens
    distinctive = sorted(
        shared,
        key=lambda token: (-idf(token, document_frequency, document_count), token),
    )
    target_path_values = task_paths(problem)
    target_basenames = {value.rsplit("/", 1)[-1] for value in target_path_values}
    asset_basenames = {value.rsplit("/", 1)[-1] for value in asset.paths}
    exact_paths = sorted(target_path_values & set(asset.paths))
    basename_matches = sorted(target_basenames & asset_basenames)
    observed_symbols = task_symbols(problem)
    asset_symbols = {value.lower() for value in asset.symbols}
    asset_short_symbols = {value.rsplit(".", 1)[-1] for value in asset_symbols}
    symbol_matches = sorted(
        (observed_symbols & (asset_symbols | asset_short_symbols)) - GENERIC_SYMBOLS,
    )
    distinctive_score = sum(idf(token, document_frequency, document_count) for token in distinctive[:8])
    title_overlap = lexical_tokens(asset.name) & query_tokens

    # Stress tasks need a concrete mechanism bridge. Repository identity and
    # generic words alone are insufficient evidence of reusable history.
    concrete_bridge = bool(exact_paths or basename_matches or symbol_matches)
    if not concrete_bridge and len(distinctive) < 4:
        return None
    if concrete_bridge and len(distinctive) < 2:
        return None

    score = (
        10.0 * len(symbol_matches)
        + 9.0 * len(exact_paths)
        + 6.0 * len(basename_matches)
        + 1.5 * len(title_overlap)
        + distinctive_score
    )
    return {
        "score": score,
        "shared_terms": distinctive[:12],
        "title_terms": sorted(title_overlap),
        "path_matches": exact_paths,
        "basename_matches": basename_matches,
        "symbol_matches": symbol_matches,
    }


def mirror_path(repo_cache: Path, repository: str) -> Path:
    return repo_cache / f"{repository.replace('/', '_')}.git"


def is_ancestor(repo_cache: Path, repository: str, source_commit: str, target_commit: str) -> bool:
    mirror = mirror_path(repo_cache, repository)
    if not mirror.exists():
        raise FileNotFoundError(f"repository mirror is missing: {mirror}")
    completed = subprocess.run(
        ["git", "merge-base", "--is-ancestor", source_commit, target_commit],
        cwd=mirror,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return completed.returncode == 0


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--verified", type=Path, required=True)
    parser.add_argument("--db", type=Path, required=True)
    parser.add_argument("--sources", type=Path, required=True)
    parser.add_argument("--exclude", type=Path, action="append", default=[])
    parser.add_argument("--repo-cache", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--audit-output", type=Path)
    parser.add_argument("--count", type=int, default=8)
    parser.add_argument("--max-per-repo", type=int, default=5)
    args = parser.parse_args()

    source_ids = {row["instance_id"] for row in read_jsonl(args.sources)}
    excluded_ids = set(source_ids)
    for path in args.exclude:
        excluded_ids.update(row["instance_id"] for row in read_jsonl(path))

    assets = [asset for asset in load_assets(args.db) if asset.source_instance in source_ids]
    document_frequency, document_count = build_idf(assets)
    tasks = pq.read_table(args.verified, columns=list(ALLOWED_TASK_COLUMNS)).to_pylist()
    candidates: list[tuple[float, dict[str, Any], AssetDocument, dict[str, Any]]] = []
    ancestry_cache: dict[tuple[str, str, str], bool] = {}
    for task in tasks:
        if task["instance_id"] in excluded_ids or has_embedded_solution(str(task["problem_statement"])):
            continue
        target_time = parse_time(str(task["created_at"]))
        for asset in assets:
            if asset.repository != task["repo"] or parse_time(asset.source_created_at) >= target_time:
                continue
            detail = score_pair(task, asset, document_frequency, document_count)
            if not detail:
                continue
            key = (asset.repository, asset.source_commit, str(task["base_commit"]))
            ancestor = ancestry_cache.get(key)
            if ancestor is None:
                ancestor = is_ancestor(args.repo_cache, *key)
                ancestry_cache[key] = ancestor
            if not ancestor:
                continue
            candidates.append((float(detail["score"]), task, asset, detail))

    candidates.sort(key=lambda item: (-item[0], str(item[1]["instance_id"]), item[2].asset_id))
    selected: list[dict[str, Any]] = []
    selected_ids: set[str] = set()
    repo_counts: Counter[str] = Counter()
    for score, task, asset, detail in candidates:
        instance_id = str(task["instance_id"])
        repository = str(task["repo"])
        if instance_id in selected_ids or repo_counts[repository] >= args.max_per_repo:
            continue
        selected_ids.add(instance_id)
        repo_counts[repository] += 1
        selected.append({
            **{column: task.get(column) for column in ALLOWED_TASK_COLUMNS},
            "coverage_source_instance": asset.source_instance,
            "coverage_source_commit": asset.source_commit,
            "coverage_source_created_at": asset.source_created_at,
            "coverage_asset_id": asset.asset_id,
            "coverage_asset_kind": asset.kind,
            "coverage_evidence_state": asset.evidence_state,
            "coverage_score": round(score, 6),
            "coverage_reasons": detail,
        })
        if len(selected) >= args.count:
            break

    if len(selected) < args.count:
        raise RuntimeError(f"only {len(selected)} eligible stress tasks were found")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8") as stream:
        for task in selected:
            stream.write(json.dumps(task, ensure_ascii=False, separators=(",", ":")) + "\n")
    audit_path = args.audit_output or args.output.with_suffix(".audit.json")
    audit = {
        "protocol_version": "topic4-runtime-stress-v1",
        "purpose": "development stress set; not a frozen benchmark result",
        "selected": len(selected),
        "source_count": len(source_ids),
        "excluded_target_count": len(excluded_ids - source_ids),
        "allowed_task_columns": list(ALLOWED_TASK_COLUMNS),
        "forbidden_target_fields_loaded": [],
        "gold_patch_used": False,
        "test_patch_used": False,
        "time_gate": True,
        "commit_ancestry_gate": True,
        "tasks": [{
            "instance_id": task["instance_id"],
            "asset_id": task["coverage_asset_id"],
            "source_instance": task["coverage_source_instance"],
            "score": task["coverage_score"],
            "reasons": task["coverage_reasons"],
        } for task in selected],
    }
    audit_path.write_text(json.dumps(audit, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({**audit, "output": str(args.output), "audit_output": str(audit_path)}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
