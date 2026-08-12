#!/usr/bin/env python3

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from prepare_public_data import (
    build_time_respecting_eligibility,
    round_robin_by_repo,
    select_time_respecting_sources,
    trajectory_id_from_path,
)


class PreparePublicDataTest(unittest.TestCase):
    def test_accepts_flat_supported_trajectory_formats_only(self) -> None:
        self.assertEqual(trajectory_id_from_path("run/trajs/org__repo-1.traj"), "org__repo-1")
        self.assertEqual(trajectory_id_from_path("run/trajs/org__repo-2.json"), "org__repo-2")
        self.assertIsNone(trajectory_id_from_path("run/trajs/org__repo-3"))

    def test_prefers_resolved_history_within_each_repository(self) -> None:
        rows = [
            {"instance_id": "a__repo-1", "repo": "a/repo"},
            {"instance_id": "a__repo-2", "repo": "a/repo"},
            {"instance_id": "b__repo-1", "repo": "b/repo"},
            {"instance_id": "b__repo-2", "repo": "b/repo"},
        ]
        selected = round_robin_by_repo(
            rows,
            seed=7,
            count=2,
            preferred_ids={"a__repo-2", "b__repo-1"},
        )
        self.assertEqual(
            {row["instance_id"] for row in selected},
            {"a__repo-2", "b__repo-1"},
        )

    def test_temporal_eligibility_requires_earlier_issue_and_commit_ancestry(self) -> None:
        sources = [
            {
                "instance_id": "a__repo-old",
                "repo": "a/repo",
                "base_commit": "old",
                "created_at": "2020-01-01T00:00:00Z",
            },
            {
                "instance_id": "a__repo-future",
                "repo": "a/repo",
                "base_commit": "future",
                "created_at": "2022-01-01T00:00:00Z",
            },
        ]
        targets = [{
            "instance_id": "a__repo-target",
            "repo": "a/repo",
            "base_commit": "target",
            "created_at": "2021-01-01T00:00:00Z",
        }]

        eligibility = build_time_respecting_eligibility(
            sources,
            targets,
            Path("unused"),
            ancestor_predicate=lambda _repo, ancestor, _target: ancestor == "old",
        )

        self.assertEqual(eligibility["a__repo-old"], ["a__repo-target"])
        self.assertEqual(eligibility["a__repo-future"], [])

    def test_temporal_selection_covers_targets_before_balanced_fill(self) -> None:
        rows = [
            {"instance_id": "a__repo-wide", "repo": "a/repo"},
            {"instance_id": "a__repo-one", "repo": "a/repo"},
            {"instance_id": "b__repo-one", "repo": "b/repo"},
        ]
        eligibility = {
            "a__repo-wide": ["target-1", "target-2"],
            "a__repo-one": ["target-1"],
            "b__repo-one": ["target-3"],
        }

        selected = select_time_respecting_sources(rows, eligibility, seed=7, count=2)

        self.assertEqual(
            {row["instance_id"] for row in selected},
            {"a__repo-wide", "b__repo-one"},
        )


if __name__ == "__main__":
    unittest.main()
