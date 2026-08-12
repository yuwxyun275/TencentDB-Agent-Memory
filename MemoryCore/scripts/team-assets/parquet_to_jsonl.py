#!/usr/bin/env python3
"""Streaming Parquet -> JSONL helper for pinned SWE-bench source snapshots."""

from __future__ import annotations

import argparse
import json

import pyarrow.parquet as parquet


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    rows = 0
    file = parquet.ParquetFile(args.input)
    with open(args.output, "w", encoding="utf-8") as output:
        for batch in file.iter_batches(batch_size=256):
            for row in batch.to_pylist():
                output.write(json.dumps(row, ensure_ascii=False, default=str) + "\n")
                rows += 1
    print(json.dumps({"input": args.input, "output": args.output, "rows": rows}))


if __name__ == "__main__":
    main()
