from codebuddy_pretool_guard import blocked_reason


def bash(command: str) -> dict[str, object]:
    return {"tool_name": "Bash", "tool_input": {"command": command}}


def test_allows_local_inspection_tests_and_loopback_reproduction() -> None:
    assert blocked_reason(bash("git diff --check && pytest tests/test_auth.py")) is None
    assert blocked_reason(bash("python -c \"requests.get('http://127.0.0.1:8080')\"")) is None


def test_blocks_history_downloads_and_installation() -> None:
    assert blocked_reason(bash("git log --all --oneline")) is not None
    assert blocked_reason(bash("curl https://example.com/future.patch")) is not None
    assert blocked_reason(bash("python -m pip install -e . --no-deps")) is not None


def test_blocks_implicit_network_client_without_literal_loopback_url() -> None:
    assert blocked_reason(bash("python -c \"import requests; requests.get(url)\"")) is not None


def test_ignores_non_bash_tools() -> None:
    payload = {"tool_name": "Grep", "tool_input": {"pattern": "git show"}}
    assert blocked_reason(payload) is None


def test_blocks_tools_outside_the_local_allowlist() -> None:
    assert blocked_reason({"tool_name": "WebSearch", "tool_input": {"query": "future patch"}}) is not None
