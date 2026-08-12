import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from analyze_results import (
    bootstrap_mean_delta,
    exact_paired_p_value,
    wilson_interval,
)


class AnalysisStatisticsTest(unittest.TestCase):
    def test_exact_paired_p_value(self) -> None:
        self.assertEqual(exact_paired_p_value(4, 4), 1.0)
        self.assertAlmostEqual(exact_paired_p_value(2, 8), 0.109375)

    def test_wilson_interval_contains_observed_rate(self) -> None:
        interval = wilson_interval(27, 50)
        self.assertIsNotNone(interval)
        assert interval is not None
        self.assertLess(interval[0], 0.54)
        self.assertGreater(interval[1], 0.54)

    def test_bootstrap_is_deterministic(self) -> None:
        baseline = {
            "a": {"total_tokens": 100},
            "b": {"total_tokens": 200},
        }
        candidate = {
            "a": {"total_tokens": 150},
            "b": {"total_tokens": 180},
        }
        first = bootstrap_mean_delta(baseline, candidate, ["a", "b"], samples=100)
        second = bootstrap_mean_delta(baseline, candidate, ["a", "b"], samples=100)
        self.assertEqual(first, second)


if __name__ == "__main__":
    unittest.main()
