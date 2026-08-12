#!/usr/bin/env python3
"""Build missing SWE-bench instance images with the official Dockerfiles.

The public ``swebench`` image namespace occasionally lacks an instance image.
This helper keeps the official environment image and test specification, but
builds the missing instance layer locally under the exact tag expected by the
Harness so the same evaluation run can be resumed without re-running completed
tasks.
"""

from __future__ import annotations

import argparse

import docker

from swebench.harness.docker_build import build_instance_image
from swebench.harness.test_spec.test_spec import make_test_spec
from swebench.harness.utils import load_swebench_dataset


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", default="SWE-bench/SWE-bench_Verified")
    parser.add_argument("--split", default="test")
    parser.add_argument("--namespace", default="swebench")
    parser.add_argument("--instance-id", action="append", required=True)
    args = parser.parse_args()

    wanted = set(args.instance_id)
    rows = load_swebench_dataset(args.dataset, args.split, sorted(wanted))
    found = {str(row["instance_id"]) for row in rows}
    missing = sorted(wanted - found)
    if missing:
        parser.error(f"instance IDs absent from dataset: {', '.join(missing)}")

    client = docker.from_env()
    for row in rows:
        spec = make_test_spec(row, namespace=args.namespace)
        try:
            client.images.get(spec.instance_image_key)
            print(f"already present: {spec.instance_image_key}")
            continue
        except docker.errors.ImageNotFound:
            pass

        try:
            client.images.get(spec.env_image_key)
        except docker.errors.ImageNotFound:
            print(f"pulling environment image: {spec.env_image_key}")
            client.images.pull(spec.env_image_key)

        print(f"building missing instance image: {spec.instance_image_key}")
        build_instance_image(spec, client, logger=None, nocache=False)


if __name__ == "__main__":
    main()
