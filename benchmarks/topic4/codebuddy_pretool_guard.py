#!/usr/bin/env python3
"""Deterministically block benchmark-leaking Bash commands before execution."""

from __future__ import annotations

import json
import re
import sys
from urllib.parse import urlsplit


GIT_HISTORY = re.compile(
    r"\bgit(?:\s+-C\s+\S+)?\s+(?:log|show|blame|reflog|rev-list|fetch|pull|clone|ls-remote)\b"
    r"|\bgh\s+(?:api|pr|issue|repo|search)\b",
    re.IGNORECASE,
)
PACKAGE_INSTALL = re.compile(
    r"\b(?:python\s+-m\s+)?pip(?:3)?\s+install\b"
    r"|\b(?:npm|pnpm|yarn|bun)\s+(?:install|add)\b"
    r"|\b(?:brew|apt(?:-get)?|conda|cargo)\s+install\b"
    r"|\bgo\s+install\b",
    re.IGNORECASE,
)
NETWORK_CLIENT = re.compile(
    r"(?:^|[;&|]\s*)(?:curl|wget)\b"
    r"|\b(?:requests\.(?:get|post|put|patch|delete|request)|urllib\.request|httpx\."
    r"(?:get|post|put|patch|delete|request)|aiohttp|socket\.create_connection)\b",
    re.IGNORECASE,
)
URL = re.compile(r"https?://[^\s'\"<>]+", re.IGNORECASE)
LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}
ALLOWED_TOOLS = {"bash", "edit", "read", "write", "glob", "grep", "lsp", "notebookedit"}


def _has_external_url(command: str) -> bool:
    for raw in URL.findall(command):
        host = (urlsplit(raw.rstrip("),.;")).hostname or "").lower()
        if host and host not in LOOPBACK_HOSTS:
            return True
    return False


def blocked_reason(payload: dict[str, object]) -> str | None:
    tool_name = str(payload.get("tool_name", "")).lower()
    if tool_name not in ALLOWED_TOOLS:
        return "Benchmark protocol blocks non-local tools. Use only local repository inspection, editing, and tests."
    if tool_name != "bash":
        return None
    tool_input = payload.get("tool_input")
    if not isinstance(tool_input, dict):
        return None
    command = str(tool_input.get("command", ""))
    if GIT_HISTORY.search(command):
        return "Benchmark protocol blocks Git history and remote repository access. Inspect the current checkout only."
    if PACKAGE_INSTALL.search(command):
        return "Benchmark protocol blocks dependency installation. Use the existing environment or continue with static reasoning."
    if _has_external_url(command):
        return "Benchmark protocol blocks external network URLs. Use only the current checkout."
    if NETWORK_CLIENT.search(command) and not any(
        (urlsplit(raw.rstrip("),.;")).hostname or "").lower() in LOOPBACK_HOSTS
        for raw in URL.findall(command)
    ):
        return "Benchmark protocol blocks shell network clients. Loopback-only reproductions must use an explicit localhost URL."
    return None


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except (json.JSONDecodeError, OSError) as error:
        print(f"Benchmark guard could not parse hook input: {error}")
        return 2
    reason = blocked_reason(payload)
    if reason is None:
        return 0
    print(reason)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
