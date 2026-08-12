#!/usr/bin/env python3
"""Combine CodeBuddy cost records with official SWE-bench outcomes.

The analyzer keeps infrastructure errors distinct from failed patches and emits
both per-mode metrics and paired comparisons against a named baseline.
"""

from __future__ import annotations

import argparse
import datetime as dt
import itertools
import json
import math
import random
import re
import statistics
from dataclasses import dataclass
from pathlib import Path
from typing import Any


OUTCOME_FIELDS = {
    "resolved": "resolved_ids",
    "unresolved": "unresolved_ids",
    "empty_patch": "empty_patch_ids",
    "error": "error_ids",
}


@dataclass(frozen=True)
class ModeInput:
    name: str
    results_path: Path
    report_path: Path


def percentile(values: list[float], percentile_value: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    rank = (len(ordered) - 1) * percentile_value
    lower = math.floor(rank)
    upper = math.ceil(rank)
    if lower == upper:
        return ordered[lower]
    return ordered[lower] + (ordered[upper] - ordered[lower]) * (rank - lower)


def load_jsonl(path: Path) -> dict[str, dict[str, Any]]:
    rows: dict[str, dict[str, Any]] = {}
    with path.open(encoding="utf-8") as stream:
        for line_number, line in enumerate(stream, start=1):
            if not line.strip():
                continue
            row = json.loads(line)
            instance_id = row.get("instance_id")
            if not instance_id:
                raise ValueError(f"{path}:{line_number} has no instance_id")
            if instance_id in rows:
                raise ValueError(f"{path} contains duplicate {instance_id}")
            rows[instance_id] = row
    return rows


def load_outcomes(path: Path) -> tuple[dict[str, str], dict[str, Any]]:
    report = json.loads(path.read_text(encoding="utf-8"))
    outcomes: dict[str, str] = {}
    for outcome, field in OUTCOME_FIELDS.items():
        for instance_id in report.get(field, []):
            if instance_id in outcomes:
                raise ValueError(f"{path} classifies {instance_id} more than once")
            outcomes[instance_id] = outcome
    return outcomes, report


def ratio(numerator: int | float, denominator: int | float) -> float | None:
    return numerator / denominator if denominator else None


def wilson_interval(successes: int, total: int, z: float = 1.959963984540054) -> list[float] | None:
    if total <= 0:
        return None
    observed = successes / total
    denominator = 1 + z * z / total
    center = (observed + z * z / (2 * total)) / denominator
    margin = z * math.sqrt(observed * (1 - observed) / total + z * z / (4 * total * total)) / denominator
    return [max(0.0, center - margin), min(1.0, center + margin)]


def exact_paired_p_value(gained: int, lost: int) -> float:
    """Two-sided exact McNemar/binomial p-value over discordant pairs."""
    discordant = gained + lost
    if discordant == 0:
        return 1.0
    tail = sum(math.comb(discordant, index) for index in range(min(gained, lost) + 1))
    return min(1.0, 2 * tail / (2**discordant))


def bootstrap_mean_delta(
    baseline_rows: dict[str, dict[str, Any]],
    rows: dict[str, dict[str, Any]],
    common: list[str],
    *,
    samples: int = 10_000,
    seed: int = 20260807,
) -> list[float] | None:
    deltas = [
        float(rows[item].get("total_tokens") or 0)
        - float(baseline_rows[item].get("total_tokens") or 0)
        for item in common
    ]
    if not deltas:
        return None
    generator = random.Random(seed)
    count = len(deltas)
    means = sorted(
        sum(deltas[generator.randrange(count)] for _ in range(count)) / count
        for _ in range(samples)
    )
    return [
        float(percentile(means, 0.025) or 0),
        float(percentile(means, 0.975) or 0),
    ]


def numeric(rows: dict[str, dict[str, Any]], field: str) -> list[float]:
    return [float(row[field]) for row in rows.values() if row.get(field) is not None]


def count_assets(rows: dict[str, dict[str, Any]], field: str) -> int:
    return sum(len(row.get(field) or []) for row in rows.values())


def count_values(rows: dict[str, dict[str, Any]], field: str) -> dict[str, int]:
    counts: dict[str, int] = {}
    for row in rows.values():
        value = str(row.get(field) or "unknown")
        counts[value] = counts.get(value, 0) + 1
    return dict(sorted(counts.items()))


PROVIDER_ERROR_PATTERN = re.compile(
    r"429|额度已用尽|余额不足|insufficient (?:balance|credit)|quota (?:exhausted|exceeded)|"
    r"billing|authentication required|invalid api.?key|rate.?limit|overload|\b5\d\d\b|"
    r"ECONN|fetch failed|network|timed?\s*out|timeout",
    re.IGNORECASE,
)


def detect_runner_infrastructure_errors(
    results_path: Path,
    rows: dict[str, dict[str, Any]],
) -> dict[str, str]:
    failures: dict[str, str] = {}
    for instance_id, row in rows.items():
        if row.get("status") in {"infrastructure_error", "runner_failed"}:
            failures[instance_id] = str(row.get("error") or row.get("status"))
            continue
        raw_path = results_path.parent / instance_id / "codebuddy.json"
        if not raw_path.exists():
            continue
        events = json.loads(raw_path.read_text(encoding="utf-8"))
        result = next(
            (event for event in reversed(events) if event.get("type") == "result"),
            None,
        )
        if not result or not result.get("is_error"):
            continue
        message = "\n".join(str(item) for item in result.get("errors") or [])
        if PROVIDER_ERROR_PATTERN.search(message):
            failures[instance_id] = message
    return failures


def load_model_usage(results_path: Path, instance_ids: list[str]) -> dict[str, Any]:
    models: set[str] = set()
    api_key_sources: set[str] = set()
    cache_hit_tokens = 0
    cache_miss_tokens = 0
    output_tokens = 0
    parsed_runs = 0
    started_at: list[str] = []
    completed_at: list[str] = []
    for instance_id in instance_ids:
        raw_path = results_path.parent / instance_id / "codebuddy.json"
        if not raw_path.exists():
            continue
        events = json.loads(raw_path.read_text(encoding="utf-8"))
        if not isinstance(events, list):
            continue
        init = next(
            (event for event in events if event.get("type") == "system" and event.get("subtype") == "init"),
            None,
        )
        result = next((event for event in reversed(events) if event.get("type") == "result"), None)
        if init:
            if init.get("model"):
                models.add(str(init["model"]))
            if init.get("apiKeySource"):
                api_key_sources.add(str(init["apiKeySource"]))
            if init.get("__timestamp"):
                started_at.append(str(init["__timestamp"]))
        if not result:
            continue
        usage = result.get("usage") or {}
        cache_hit_tokens += int(usage.get("cache_read_input_tokens") or 0)
        cache_miss_tokens += int(usage.get("cache_creation_input_tokens") or 0)
        output_tokens += int(usage.get("output_tokens") or 0)
        if result.get("__timestamp"):
            completed_at.append(str(result["__timestamp"]))
        parsed_runs += 1
    first_started_at = min(started_at) if started_at else None
    last_completed_at = max(completed_at) if completed_at else None
    wall_clock_seconds = None
    if first_started_at and last_completed_at:
        start = dt.datetime.fromisoformat(first_started_at.replace("Z", "+00:00"))
        end = dt.datetime.fromisoformat(last_completed_at.replace("Z", "+00:00"))
        wall_clock_seconds = (end - start).total_seconds()
    provider_audit_path = results_path.parent / "provider-audit.json"
    provider_audit = (
        json.loads(provider_audit_path.read_text(encoding="utf-8"))
        if provider_audit_path.exists()
        else None
    )
    return {
        "parsed_runs": parsed_runs,
        "models": sorted(models),
        "api_key_sources": sorted(api_key_sources),
        "api_key_sources_note": (
            "CodeBuddy init metadata is informational only; provider-audit.json is the enforced source of truth."
        ),
        "provider_audit": provider_audit,
        "cache_hit_tokens": cache_hit_tokens,
        "cache_miss_tokens": cache_miss_tokens,
        "output_tokens": output_tokens,
        "first_started_at": first_started_at,
        "last_completed_at": last_completed_at,
        "wall_clock_seconds": wall_clock_seconds,
    }


def summarize_mode(
    mode: ModeInput,
    pricing: dict[str, float] | None = None,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]], dict[str, str]]:
    all_rows = load_jsonl(mode.results_path)
    outcomes, report = load_outcomes(mode.report_path)
    runner_infra = detect_runner_infrastructure_errors(mode.results_path, all_rows)
    official_infra = {instance_id for instance_id, outcome in outcomes.items() if outcome == "error"}
    infrastructure_ids = set(runner_infra) | official_infra
    rows = {instance_id: row for instance_id, row in all_rows.items() if instance_id not in infrastructure_ids}
    clean_outcomes = {
        instance_id: outcome
        for instance_id, outcome in outcomes.items()
        if instance_id in rows and outcome != "error"
    }
    submitted = int(report.get("submitted_instances", len(all_rows)))
    resolved = sum(outcome == "resolved" for outcome in clean_outcomes.values())
    unresolved = sum(outcome == "unresolved" for outcome in clean_outcomes.values())
    empty_patch = sum(outcome == "empty_patch" for outcome in clean_outcomes.values())
    errors = len(infrastructure_ids)
    non_infra = submitted - errors
    harness_completed = resolved + unresolved

    total_tokens = numeric(rows, "total_tokens")
    input_tokens = numeric(rows, "input_tokens")
    output_tokens = numeric(rows, "output_tokens")
    tool_calls = numeric(rows, "tool_calls")
    durations = numeric(rows, "duration_ms")
    asset_context_tokens = [
        float(row.get("asset_context_tokens", row.get("context_tokens", 0)) or 0)
        for row in rows.values()
    ]
    routing_context_tokens = numeric(rows, "routing_context_tokens")
    added_context_tokens = [
        float(row.get("added_context_tokens", 0) or 0)
        if "added_context_tokens" in row
        else float(row.get("context_tokens", 0) or 0) + float(row.get("routing_context_tokens", 0) or 0)
        for row in rows.values()
    ]
    model_usage = load_model_usage(mode.results_path, sorted(rows))
    reranker_input_tokens = sum(
        int((row.get("reranker_usage") or {}).get("inputTokens") or 0)
        for row in rows.values()
    )
    reranker_output_tokens = sum(
        int((row.get("reranker_usage") or {}).get("outputTokens") or 0)
        for row in rows.values()
    )
    model_usage["reranker_input_tokens"] = reranker_input_tokens
    model_usage["reranker_output_tokens"] = reranker_output_tokens
    model_usage["reranker_total_tokens"] = (
        reranker_input_tokens + reranker_output_tokens
    )
    if pricing is not None and model_usage["parsed_runs"]:
        model_usage["pricing_cny_per_million_tokens"] = pricing
        model_usage["estimated_agent_cost_cny"] = (
            model_usage["cache_hit_tokens"] * pricing["cache_hit"]
            + model_usage["cache_miss_tokens"] * pricing["cache_miss"]
            + model_usage["output_tokens"] * pricing["output"]
        ) / 1_000_000
        model_usage["estimated_reranker_cost_cny"] = (
            reranker_input_tokens * pricing["cache_miss"]
            + reranker_output_tokens * pricing["output"]
        ) / 1_000_000
        model_usage["estimated_cost_cny"] = (
            model_usage["estimated_agent_cost_cny"]
            + model_usage["estimated_reranker_cost_cny"]
        )

    summary = {
        "mode": mode.name,
        "task_counts": {
            "submitted": submitted,
            "resolved": resolved,
            "unresolved": unresolved,
            "empty_patch": empty_patch,
            "infrastructure_error": errors,
            "runner_infrastructure_error": len(runner_infra),
            "unknown": max(0, submitted - len(clean_outcomes) - errors),
        },
        "success_rates": {
            "strict_all_submitted": ratio(resolved, submitted),
            "strict_all_submitted_wilson_95_ci": wilson_interval(resolved, submitted),
            "excluding_infrastructure_errors": ratio(resolved, non_infra),
            "among_harness_completed": ratio(resolved, harness_completed),
        },
        "empty_patch_rate": ratio(empty_patch, submitted),
        "cost": {
            "total_tokens": int(sum(total_tokens)),
            "mean_total_tokens": statistics.fmean(total_tokens) if total_tokens else None,
            "median_total_tokens": statistics.median(total_tokens) if total_tokens else None,
            "total_input_tokens": int(sum(input_tokens)),
            "total_output_tokens": int(sum(output_tokens)),
            "mean_tool_calls": statistics.fmean(tool_calls) if tool_calls else None,
            "mean_duration_ms": statistics.fmean(durations) if durations else None,
            "p50_duration_ms": percentile(durations, 0.50),
            "p95_duration_ms": percentile(durations, 0.95),
            # Backward-compatible alias: asset text only.
            "total_context_tokens": int(sum(asset_context_tokens)),
            "mean_context_tokens": statistics.fmean(asset_context_tokens) if asset_context_tokens else None,
            "total_asset_context_tokens": int(sum(asset_context_tokens)),
            "mean_asset_context_tokens": statistics.fmean(asset_context_tokens) if asset_context_tokens else None,
            "total_routing_context_tokens": int(sum(routing_context_tokens)),
            "mean_routing_context_tokens": statistics.fmean(routing_context_tokens) if routing_context_tokens else None,
            "total_added_context_tokens": int(sum(added_context_tokens)),
            "mean_added_context_tokens": statistics.fmean(added_context_tokens) if added_context_tokens else None,
        },
        "asset_evidence": {
            "selected_occurrences": count_assets(rows, "selected_assets"),
            "used_occurrences": count_assets(rows, "used_assets"),
            "tasks_with_selected_assets": sum(bool(row.get("selected_assets")) for row in rows.values()),
            "tasks_with_used_assets": sum(bool(row.get("used_assets")) for row in rows.values()),
        },
        "agent_execution": {
            "result_kinds": count_values(rows, "agent_result_kind"),
            "total_provider_attempts": sum(int(row.get("provider_attempts") or 1) for row in rows.values()),
            "tasks_retried": sum(int(row.get("provider_attempts") or 1) > 1 for row in rows.values()),
            "models": sorted({str(row.get("provider", {}).get("model")) for row in rows.values()}),
            "provider_hosts": sorted({str(row.get("provider", {}).get("host")) for row in rows.values()}),
            "api_key_fingerprints": sorted({
                str(row.get("provider", {}).get("api_key_fingerprint")) for row in rows.values()
            }),
        },
        "model_usage": model_usage,
        "paths": {
            "results": str(mode.results_path),
            "official_report": str(mode.report_path),
        },
        "excluded_infrastructure_ids": sorted(infrastructure_ids),
    }
    return summary, rows, clean_outcomes


def build_task_matrix(
    mode_rows: dict[str, dict[str, dict[str, Any]]],
    mode_outcomes: dict[str, dict[str, str]],
) -> list[dict[str, Any]]:
    instance_ids = sorted(set().union(*(set(rows) for rows in mode_rows.values())))
    matrix: list[dict[str, Any]] = []
    for instance_id in instance_ids:
        modes: dict[str, Any] = {}
        for mode, rows in mode_rows.items():
            row = rows.get(instance_id)
            if row is None:
                modes[mode] = {"outcome": "infrastructure_error"}
                continue
            modes[mode] = {
                "outcome": mode_outcomes[mode].get(instance_id, "unknown"),
                "total_tokens": int(row.get("total_tokens") or 0),
                "input_tokens": int(row.get("input_tokens") or 0),
                "output_tokens": int(row.get("output_tokens") or 0),
                "context_tokens": int(row.get("context_tokens") or 0),
                "asset_context_tokens": int(row.get("asset_context_tokens", row.get("context_tokens", 0)) or 0),
                "routing_context_tokens": int(row.get("routing_context_tokens") or 0),
                "added_context_tokens": int(row.get("added_context_tokens") or 0),
                "tool_calls": int(row.get("tool_calls") or 0),
                "duration_ms": int(row.get("duration_ms") or 0),
                "agent_result_kind": row.get("agent_result_kind"),
                "selected_assets": row.get("selected_assets") or [],
                "cited_assets": row.get("cited_assets") or [],
                "used_assets": row.get("used_assets") or [],
                "changed_paths": row.get("changed_paths") or [],
                "prompt_paths": row.get("prompt_paths") or [],
            }
        matrix.append({"instance_id": instance_id, "modes": modes})
    return matrix


def compare_modes(
    baseline_name: str,
    baseline_rows: dict[str, dict[str, Any]],
    baseline_outcomes: dict[str, str],
    mode_name: str,
    rows: dict[str, dict[str, Any]],
    outcomes: dict[str, str],
    attribution_baseline: bool = False,
) -> dict[str, Any]:
    common = sorted(set(baseline_rows) & set(rows))
    base_tokens = sum(int(baseline_rows[item].get("total_tokens") or 0) for item in common)
    mode_tokens = sum(int(rows[item].get("total_tokens") or 0) for item in common)
    gained = [
        item
        for item in common
        if baseline_outcomes.get(item) != "resolved" and outcomes.get(item) == "resolved"
    ]
    lost = [
        item
        for item in common
        if baseline_outcomes.get(item) == "resolved" and outcomes.get(item) != "resolved"
    ]
    retained = [
        item
        for item in common
        if baseline_outcomes.get(item) == "resolved" and outcomes.get(item) == "resolved"
    ]
    used_on_gained = [item for item in gained if rows[item].get("used_assets")]
    contributed = used_on_gained if attribution_baseline else []
    delta = mode_tokens - base_tokens
    gained_count = len(gained)
    lost_count = len(lost)

    def cohort_summary(field: str, *, present: bool) -> dict[str, Any]:
        cohort = [
            item
            for item in common
            if bool(rows[item].get(field)) is present
        ]
        cohort_gained = [
            item
            for item in cohort
            if baseline_outcomes.get(item) != "resolved"
            and outcomes.get(item) == "resolved"
        ]
        cohort_lost = [
            item
            for item in cohort
            if baseline_outcomes.get(item) == "resolved"
            and outcomes.get(item) != "resolved"
        ]
        return {
            "tasks": len(cohort),
            "baseline_resolved": sum(
                baseline_outcomes.get(item) == "resolved" for item in cohort
            ),
            "mode_resolved": sum(
                outcomes.get(item) == "resolved" for item in cohort
            ),
            "passes_gained": cohort_gained,
            "passes_lost": cohort_lost,
            "net_pass_delta": len(cohort_gained) - len(cohort_lost),
        }

    return {
        "baseline": baseline_name,
        "mode": mode_name,
        "paired_tasks": len(common),
        "token_delta": delta,
        "token_delta_rate": ratio(delta, base_tokens),
        "mean_token_delta_per_task": ratio(delta, len(common)),
        "mean_token_delta_bootstrap_95_ci": bootstrap_mean_delta(
            baseline_rows, rows, common
        ),
        "passes_gained": gained,
        "passes_lost": lost,
        "passes_retained": retained,
        "net_pass_delta": gained_count - lost_count,
        "success_rate_delta": ratio(gained_count - lost_count, len(common)),
        "discordant_tasks": gained_count + lost_count,
        "mcnemar_exact_two_sided_p": exact_paired_p_value(gained_count, lost_count),
        "used_on_gained_tasks": used_on_gained,
        "contributed_tasks": contributed,
        "mode_selected_assets_cohort": cohort_summary(
            "selected_assets", present=True
        ),
        "mode_zero_selected_assets_cohort": cohort_summary(
            "selected_assets", present=False
        ),
        "mode_used_assets_cohort": cohort_summary("used_assets", present=True),
        "attribution_note": (
            "contributed is emitted only against the no-assets baseline and requires "
            "a gained pass plus at least one explicitly cited used asset"
        ),
    }


def parse_mode(value: str) -> ModeInput:
    try:
        name, paths = value.split("=", 1)
        results_path, report_path = paths.split(",", 1)
    except (ValueError, IndexError) as error:
        raise argparse.ArgumentTypeError(
            "mode must be NAME=RESULTS_JSONL,OFFICIAL_REPORT_JSON"
        ) from error
    if not name or not results_path or not report_path:
        raise argparse.ArgumentTypeError(
            "mode must be NAME=RESULTS_JSONL,OFFICIAL_REPORT_JSON"
        )
    return ModeInput(name=name, results_path=Path(results_path), report_path=Path(report_path))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--mode",
        action="append",
        type=parse_mode,
        required=True,
        help="NAME=RESULTS_JSONL,OFFICIAL_REPORT_JSON; repeat for each mode",
    )
    parser.add_argument("--baseline", default="no_assets")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--cache-hit-price-cny-per-million", type=float)
    parser.add_argument("--cache-miss-price-cny-per-million", type=float)
    parser.add_argument("--output-price-cny-per-million", type=float)
    args = parser.parse_args()

    pricing_values = [
        args.cache_hit_price_cny_per_million,
        args.cache_miss_price_cny_per_million,
        args.output_price_cny_per_million,
    ]
    if any(value is not None for value in pricing_values) and not all(value is not None for value in pricing_values):
        parser.error("all three model pricing options must be provided together")
    pricing = None if pricing_values[0] is None else {
        "cache_hit": float(pricing_values[0]),
        "cache_miss": float(pricing_values[1]),
        "output": float(pricing_values[2]),
    }

    mode_summaries: dict[str, Any] = {}
    mode_rows: dict[str, dict[str, dict[str, Any]]] = {}
    mode_outcomes: dict[str, dict[str, str]] = {}
    for mode in args.mode:
        if mode.name in mode_summaries:
            parser.error(f"duplicate mode: {mode.name}")
        summary, rows, outcomes = summarize_mode(mode, pricing)
        mode_summaries[mode.name] = summary
        mode_rows[mode.name] = rows
        mode_outcomes[mode.name] = outcomes

    if args.baseline not in mode_summaries:
        parser.error(f"baseline mode {args.baseline!r} was not provided")

    comparisons = [
        compare_modes(
            args.baseline,
            mode_rows[args.baseline],
            mode_outcomes[args.baseline],
            name,
            mode_rows[name],
            mode_outcomes[name],
            True,
        )
        for name in mode_summaries
        if name != args.baseline
    ]
    all_pairwise_comparisons = [
        compare_modes(
            reference,
            mode_rows[reference],
            mode_outcomes[reference],
            candidate,
            mode_rows[candidate],
            mode_outcomes[candidate],
            reference == args.baseline,
        )
        for reference, candidate in itertools.combinations(mode_summaries, 2)
    ]
    output = {
        "schema_version": "topic4-eval-analysis-v2",
        "baseline": args.baseline,
        "experiment_totals": {
            "task_runs": sum(summary["task_counts"]["submitted"] for summary in mode_summaries.values()),
            "total_tokens": sum(summary["cost"]["total_tokens"] for summary in mode_summaries.values()),
            "estimated_model_cost_cny": sum(
                summary["model_usage"].get("estimated_cost_cny", 0)
                for summary in mode_summaries.values()
            ) if pricing else None,
            "model_stage_first_started_at": min([
                value for value in (
                    summary["model_usage"].get("first_started_at")
                    for summary in mode_summaries.values()
                ) if value is not None
            ], default=None),
            "model_stage_last_completed_at": max([
                value for value in (
                    summary["model_usage"].get("last_completed_at")
                    for summary in mode_summaries.values()
                ) if value is not None
            ], default=None),
        },
        "modes": mode_summaries,
        "baseline_comparisons": comparisons,
        "all_pairwise_comparisons": all_pairwise_comparisons,
        "task_matrix": build_task_matrix(mode_rows, mode_outcomes),
    }
    rendered = json.dumps(output, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        args.output.write_text(rendered, encoding="utf-8")
    else:
        print(rendered, end="")


if __name__ == "__main__":
    main()
