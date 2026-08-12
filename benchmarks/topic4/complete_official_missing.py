#!/usr/bin/env python3
"""Complete missing SWE-bench reports with explicit amd64 image pulls.

Docker Desktop on arm64 may pull the wrong platform when the Docker SDK does
not pass a platform. This runner pulls small batches from the official registry,
tags them for SWE-bench, evaluates every mode that still lacks a report, and
persists progress after each batch.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any


MODELS = {
    "no_assets": "codebuddy-deepseek-v4-flash-no_assets",
    "repository_full_context": "codebuddy-deepseek-v4-flash-repository_full_context",
    "full_context": "codebuddy-deepseek-v4-flash-full_context",
    "minimal_context": "codebuddy-deepseek-v4-flash-minimal_context",
}


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def run(command: list[str], *, cwd: Path, log: Path, attempts: int = 1) -> None:
    log.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(1, attempts + 1):
        with log.open("a", encoding="utf-8") as stream:
            stream.write(f"\n$ {' '.join(command)}\n")
            stream.flush()
            result = subprocess.run(command, cwd=cwd, stdout=stream, stderr=subprocess.STDOUT)
        if result.returncode == 0:
            return
        if attempt == attempts:
            raise RuntimeError(f"command failed after {attempts} attempts: {' '.join(command)}")
        time.sleep(min(30, attempt * 10))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audit", required=True, type=Path)
    parser.add_argument("--predictions-root", required=True, type=Path)
    parser.add_argument("--report-dir", required=True, type=Path)
    parser.add_argument("--python", required=True, type=Path)
    parser.add_argument("--run-suffix", required=True)
    parser.add_argument("--batch-size", type=int, default=2)
    parser.add_argument("--pull-workers", type=int, default=2)
    parser.add_argument("--harness-workers", type=int, default=2)
    parser.add_argument("--timeout", type=int, default=1800)
    parser.add_argument("--cleanup-images", action="store_true")
    args = parser.parse_args()

    audit = json.loads(args.audit.read_text(encoding="utf-8"))
    images = {row["instance_id"]: row["image"] for row in audit["remote_checks"]}
    empty_ids: dict[str, set[str]] = {}
    for mode in MODELS:
        predictions = load_jsonl(args.predictions_root / mode / "predictions.jsonl")
        empty_ids[mode] = {row["instance_id"] for row in predictions if not row.get("model_patch")}

    def report_path(mode: str, instance_id: str) -> Path:
        run_id = f"topic4-frozen50-{mode.replace('_', '-')}-{args.run_suffix}"
        return args.report_dir / "logs" / "run_evaluation" / run_id / MODELS[mode] / instance_id / "report.json"

    def pending_modes(instance_id: str) -> list[str]:
        return [
            mode for mode in MODELS
            if instance_id not in empty_ids[mode] and not report_path(mode, instance_id).exists()
        ]

    pending = sorted(instance_id for instance_id in images if pending_modes(instance_id))
    state_path = args.report_dir / "harness-batch-state.json"
    state: dict[str, Any] = {
        "schema_version": "topic4-harness-batch-v1",
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "initial_pending": pending,
        "completed_batches": [],
    }
    state_path.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")

    def pull(instance_id: str, batch_number: int) -> None:
        expected = images[instance_id]
        direct = f"registry-1.docker.io/{expected}"
        log = args.report_dir / "harness-logs" / "batches" / f"batch-{batch_number:02d}-{instance_id}-pull.log"
        inspect = subprocess.run(
            ["docker", "image", "inspect", expected],
            cwd=args.report_dir,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if inspect.returncode != 0:
            run(
                ["docker", "pull", "--platform=linux/amd64", direct],
                cwd=args.report_dir,
                log=log,
                attempts=3,
            )
            run(["docker", "tag", direct, expected], cwd=args.report_dir, log=log)

    batches = [pending[index:index + args.batch_size] for index in range(0, len(pending), args.batch_size)]
    for batch_number, batch in enumerate(batches, start=1):
        print(f"batch {batch_number}/{len(batches)} pull: {', '.join(batch)}", flush=True)
        with ThreadPoolExecutor(max_workers=args.pull_workers) as pool:
            futures = {pool.submit(pull, instance_id, batch_number): instance_id for instance_id in batch}
            for future in as_completed(futures):
                future.result()

        for mode in MODELS:
            instance_ids = [instance_id for instance_id in batch if mode in pending_modes(instance_id)]
            if not instance_ids:
                continue
            run_id = f"topic4-frozen50-{mode.replace('_', '-')}-{args.run_suffix}"
            log = args.report_dir / "harness-logs" / "batches" / f"batch-{batch_number:02d}-{mode}.log"
            print(f"batch {batch_number}/{len(batches)} mode={mode}: {', '.join(instance_ids)}", flush=True)
            run(
                [
                    str(args.python), "-m", "swebench.harness.run_evaluation",
                    "-d", "SWE-bench/SWE-bench_Verified", "-s", "test",
                    "-p", str(args.predictions_root / mode / "predictions.jsonl"),
                    "-i", *instance_ids,
                    "--max_workers", str(min(args.harness_workers, len(instance_ids))),
                    "--timeout", str(args.timeout),
                    "--cache_level", "env",
                    "--namespace", "swebench",
                    "-id", run_id,
                ],
                cwd=args.report_dir,
                log=log,
            )
            missing_reports = [instance_id for instance_id in instance_ids if not report_path(mode, instance_id).exists()]
            if missing_reports:
                raise RuntimeError(f"missing reports after harness run: {mode}: {missing_reports}")

        if args.cleanup_images:
            for instance_id in batch:
                expected = images[instance_id]
                direct = f"registry-1.docker.io/{expected}"
                subprocess.run(
                    ["docker", "image", "rm", expected, direct],
                    cwd=args.report_dir,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )

        state["completed_batches"].append({"batch": batch_number, "instance_ids": batch})
        state["remaining"] = sorted(instance_id for instance_id in images if pending_modes(instance_id))
        state_path.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")

    remaining = sorted(instance_id for instance_id in images if pending_modes(instance_id))
    state["remaining"] = remaining
    state["completed_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    state_path.write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    if remaining:
        raise RuntimeError(f"reports still missing: {remaining}")
    print("all missing reports completed", flush=True)


if __name__ == "__main__":
    main()
