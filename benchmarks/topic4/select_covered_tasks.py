#!/usr/bin/env python3
"""Select leakage-controlled tasks that have plausible historical asset coverage."""

from __future__ import annotations

import argparse
import json
import math
import random
import re
import sqlite3
from collections import Counter
from pathlib import Path
from typing import Any

import pyarrow.parquet as pq


TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{2,}|\d{3,}")
STOP_WORDS = {
    "about", "after", "also", "and", "are", "because", "before", "being", "but", "can", "change",
    "code", "could", "current", "does", "error", "expected", "feature", "fix", "for", "from", "have",
    "into", "issue", "more", "not", "only", "other", "problem", "project", "python", "return", "should",
    "test", "tests", "that", "the", "their", "there", "these", "this", "using", "version", "when", "which",
    "with", "would",
}


def tokens(text: str) -> set[str]:
    return {
        token.lower().strip("._-")
        for token in TOKEN_RE.findall(text)
        if token.lower().strip("._-") not in STOP_WORDS
    }


def has_concrete_plan(text: str) -> bool:
    core = text[:2400]
    patterns = (
        r"\b(?:i|we)\s+(?:propose|suggest|recommend)\b",
        r"\bproposed\s+(?:solution|fix|change|implementation)\b",
        r"\b(?:change|replace|augment|rewrite)\s+.{0,160}\s+(?:with|to|by)\b",
        r"(?:建议|方案是|改为|替换为|修改为).{0,120}(?:代码|条件|调用|实现|方法)?",
    )
    return any(re.search(pattern, core, re.IGNORECASE | re.DOTALL) for pattern in patterns)


def source_instance(source_ref: str) -> str | None:
    return source_ref.removeprefix("trajectory:") if source_ref.startswith("trajectory:") else None


def source_repo(instance_id: str) -> str:
    return instance_id.rsplit("-", 1)[0].replace("__", "/", 1)


def load_asset_documents(db_path: Path) -> list[dict[str, str]]:
    connection = sqlite3.connect(db_path)
    try:
        rows = connection.execute(
            """
            SELECT a.asset_id, a.source_ref, a.name, r.claim, r.asset_kind,
                   r.evidence_state, r.applicability_json
            FROM meta_assets a
            JOIN meta_asset_revisions r ON r.asset_id = a.asset_id
            WHERE r.revision = (
              SELECT MAX(r2.revision) FROM meta_asset_revisions r2 WHERE r2.asset_id = a.asset_id
            )
              AND a.source_ref LIKE 'trajectory:%'
              AND a.status NOT IN ('deprecated', 'archived', 'failed')
              AND r.evidence_state IN (
                'source_verified', 'test_validated', 'reviewed', 'authoritative'
              )
            """
        ).fetchall()
    finally:
        connection.close()
    documents: list[dict[str, str]] = []
    for asset_id, ref, name, claim, kind, evidence_state, applicability in rows:
        instance_id = source_instance(str(ref))
        if instance_id:
            documents.append({
                "asset_id": str(asset_id),
                "source_instance": instance_id,
                "kind": str(kind),
                "evidence_state": str(evidence_state),
                "text": f"{kind}\n{name}\n{claim}\n{applicability}",
            })
    return documents


def cosine(left: Counter[str], right: Counter[str]) -> float:
    dot = sum(value * right.get(token, 0.0) for token, value in left.items())
    left_norm = math.sqrt(sum(value * value for value in left.values()))
    right_norm = math.sqrt(sum(value * value for value in right.values()))
    return dot / (left_norm * right_norm) if left_norm and right_norm else 0.0


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--verified", type=Path, required=True)
    parser.add_argument("--db", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--count", type=int, default=10)
    parser.add_argument("--seed", type=int, default=20260808)
    parser.add_argument("--min-score", type=float, default=0.12)
    args = parser.parse_args()

    asset_documents = load_asset_documents(args.db)
    source_ids = {document["source_instance"] for document in asset_documents}
    asset_tokens = {
        document["asset_id"]: tokens(document["text"])
        for document in asset_documents
    }
    document_frequency = Counter(
        token
        for document in asset_tokens.values()
        for token in document
    )
    document_count = max(1, len(asset_tokens))

    def vector(values: set[str]) -> Counter[str]:
        return Counter({
            token: math.log((document_count + 1) / (document_frequency.get(token, 0) + 1)) + 1
            for token in values
        })

    asset_vectors = {asset_id: vector(values) for asset_id, values in asset_tokens.items()}
    candidates: list[tuple[float, dict[str, Any], str, list[str]]] = []
    for row in pq.read_table(args.verified).to_pylist():
        instance_id = str(row["instance_id"])
        problem = str(row["problem_statement"])
        repo = str(row["repo"])
        if instance_id in source_ids or has_concrete_plan(problem):
            continue
        query_tokens = tokens(problem)
        query_vector = vector(query_tokens)
        best: tuple[float, dict[str, str], list[str]] | None = None
        for document in asset_documents:
            historical_id = document["source_instance"]
            if source_repo(historical_id) != repo:
                continue
            historical_tokens = asset_tokens[document["asset_id"]]
            shared = sorted(query_tokens & historical_tokens)
            if len(shared) < 2:
                continue
            score = cosine(query_vector, asset_vectors[document["asset_id"]])
            rare_shared = [token for token in shared if document_frequency[token] <= max(1, document_count // 10)]
            score += min(0.12, len(rare_shared) * 0.02)
            if document["evidence_state"] == "test_validated":
                score += 0.03
            if best is None or score > best[0]:
                best = (score, document, rare_shared[:12])
        if best and best[0] >= args.min_score:
            matched_asset = best[1]
            task = {
                "instance_id": instance_id,
                "repo": repo,
                "base_commit": row["base_commit"],
                "problem_statement": problem,
                "version": row.get("version"),
                "coverage_source_instance": matched_asset["source_instance"],
                "coverage_asset_id": matched_asset["asset_id"],
                "coverage_asset_kind": matched_asset["kind"],
                "coverage_evidence_state": matched_asset["evidence_state"],
                "coverage_score": round(best[0], 6),
                "coverage_terms": best[2],
            }
            candidates.append((best[0], task, matched_asset["source_instance"], best[2]))

    random.Random(args.seed).shuffle(candidates)
    candidates.sort(key=lambda item: item[0], reverse=True)
    selected: list[dict[str, Any]] = []
    source_usage: Counter[str] = Counter()
    for _, task, historical_id, _ in candidates:
        if source_usage[historical_id] >= 2:
            continue
        selected.append(task)
        source_usage[historical_id] += 1
        if len(selected) >= args.count:
            break
    if len(selected) < args.count:
        raise RuntimeError(f"only {len(selected)} covered tasks met score {args.min_score}")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8") as stream:
        for task in selected:
            stream.write(json.dumps(task, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(json.dumps({
        "selected": len(selected),
        "source_trajectory_overlap": len({task["instance_id"] for task in selected} & source_ids),
        "gold_patch_used": False,
        "test_patch_used": False,
        "output": str(args.output),
        "tasks": [
            {
                "instance_id": task["instance_id"],
                "source": task["coverage_source_instance"],
                "asset_id": task["coverage_asset_id"],
                "asset_kind": task["coverage_asset_kind"],
                "evidence_state": task["coverage_evidence_state"],
                "score": task["coverage_score"],
                "terms": task["coverage_terms"],
            }
            for task in selected
        ],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
