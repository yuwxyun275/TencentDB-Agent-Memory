#!/usr/bin/env python3
"""Render a self-contained HTML report from Topic 4 analysis JSON."""

from __future__ import annotations

import argparse
import html
import json
from pathlib import Path
from typing import Any


MODE_LABELS = {
    "no_assets": "无资产",
    "repository_full_context": "仓库全量资产",
    "routing_only": "仅代码路由",
    "full_context": "全量上下文",
    "minimal_context": "最小上下文",
    "oracle": "Oracle 资产",
}


def esc(value: Any) -> str:
    return html.escape(str(value))


def percent(value: float | None, digits: int = 1) -> str:
    return "-" if value is None else f"{value * 100:.{digits}f}%"


def number(value: int | float | None, digits: int = 0) -> str:
    if value is None:
        return "-"
    return f"{value:,.{digits}f}"


def token_count(value: int | float | None) -> str:
    if value is None:
        return "-"
    value = float(value)
    return f"{value / 1_000_000:.2f}M" if value >= 1_000_000 else f"{value:,.0f}"


def outcome_badge(outcome: str) -> str:
    labels = {
        "resolved": "PASS",
        "unresolved": "FAIL",
        "empty_patch": "EMPTY",
        "error": "ERROR",
        "infrastructure_error": "INFRA",
        "unknown": "UNKNOWN",
    }
    return f'<span class="badge {esc(outcome)}">{labels.get(outcome, esc(outcome))}</span>'


def render_mode_cards(analysis: dict[str, Any]) -> str:
    cards: list[str] = []
    for mode, summary in analysis["modes"].items():
        counts = summary["task_counts"]
        cost = summary["cost"]
        evidence = summary["asset_evidence"]
        cards.append(
            f"""
            <article class="mode-card">
              <div class="mode-title">{esc(MODE_LABELS.get(mode, mode))}</div>
              <div class="headline">{counts['resolved']}/{counts['submitted']}</div>
              <div class="subhead">任务完成率 {percent(summary['success_rates']['strict_all_submitted'])}</div>
              <dl>
                <div><dt>总 Token</dt><dd>{token_count(cost['total_tokens'])}</dd></div>
                <div><dt>资产上下文 Token</dt><dd>{token_count(cost.get('total_asset_context_tokens', cost['total_context_tokens']))}</dd></div>
                <div><dt>路由上下文 Token</dt><dd>{token_count(cost.get('total_routing_context_tokens', 0))}</dd></div>
                <div><dt>平均工具调用</dt><dd>{number(cost['mean_tool_calls'], 1)}</dd></div>
                <div><dt>p95 时延</dt><dd>{number((cost['p95_duration_ms'] or 0) / 1000, 1)}s</dd></div>
                <div><dt>筛选资产</dt><dd>{evidence['selected_occurrences']}</dd></div>
                <div><dt>明确采用资产</dt><dd>{evidence['used_occurrences']}</dd></div>
              </dl>
            </article>
            """
        )
    return "".join(cards)


def render_conclusions(analysis: dict[str, Any]) -> str:
    modes = analysis["modes"]
    baseline = analysis["baseline"]
    baseline_label = MODE_LABELS.get(baseline, baseline)
    findings: list[str] = []
    for comparison in analysis["baseline_comparisons"]:
        mode = comparison["mode"]
        summary = modes[mode]
        counts = summary["task_counts"]
        delta = comparison["net_pass_delta"]
        css = "good" if delta > 0 else "warn" if delta < 0 else "neutral"
        findings.append(
            f'<div class="finding {css}"><strong>{esc(MODE_LABELS.get(mode, mode))}</strong>'
            f'<span>完成 {counts["resolved"]}/{counts["submitted"]} 题；相对{esc(baseline_label)}净变化 '
            f'{delta:+d} 题，总 Token 变化 {percent(comparison["token_delta_rate"])}，'
            f'McNemar p={number(comparison["mcnemar_exact_two_sided_p"], 4)}。</span></div>'
        )
    if "full_context" in modes and "minimal_context" in modes:
        full_tokens = modes["full_context"]["cost"]["total_context_tokens"]
        minimal_tokens = modes["minimal_context"]["cost"]["total_context_tokens"]
        reduction = 1 - minimal_tokens / full_tokens if full_tokens else None
        findings.append(
            '<div class="finding neutral"><strong>上下文预算</strong>'
            f'<span>最小上下文的资产正文为 {token_count(minimal_tokens)} Token，'
            f'相对全量上下文减少 {percent(reduction)}。该口径不包含任务正文和代码路径提示。</span></div>'
        )
    minimal_evidence = modes.get("minimal_context", {}).get("asset_evidence", {})
    if minimal_evidence:
        findings.append(
            '<div class="finding warn"><strong>归因边界</strong>'
            f'<span>最小上下文共筛选 {minimal_evidence.get("selected_occurrences", 0)} 次资产，'
            f'明确采用 {minimal_evidence.get("used_occurrences", 0)} 次。没有 used + validated + 配对增益证据时，'
            '不得声明资产产生贡献。</span></div>'
        )
    minimal_comparison = next(
        (
            item
            for item in analysis.get("baseline_comparisons", [])
            if item.get("mode") == "minimal_context"
        ),
        None,
    )
    if minimal_comparison:
        selected = minimal_comparison.get("mode_selected_assets_cohort", {})
        zero_selected = minimal_comparison.get(
            "mode_zero_selected_assets_cohort", {}
        )
        used = minimal_comparison.get("mode_used_assets_cohort", {})
        findings.append(
            '<div class="finding warn"><strong>条件归因</strong>'
            f'<span>最小上下文实际注入资产的 {selected.get("tasks", 0)} 题中，'
            f'无资产通过 {selected.get("baseline_resolved", 0)} 题、最小上下文通过 '
            f'{selected.get("mode_resolved", 0)} 题；明确采用资产的 '
            f'{used.get("tasks", 0)} 题净通过变化 {used.get("net_pass_delta", 0):+d}。'
            f'零资产注入的 {zero_selected.get("tasks", 0)} 题净通过变化 '
            f'{zero_selected.get("net_pass_delta", 0):+d}。因此总体差异不能自动归因给资产。</span></div>'
        )
    return "".join(findings)


def render_comparisons(analysis: dict[str, Any]) -> str:
    rows: list[str] = []
    for comparison in analysis["baseline_comparisons"]:
        rows.append(
            f"""
            <tr>
              <td>{esc(MODE_LABELS.get(comparison['mode'], comparison['mode']))}</td>
              <td>{percent(comparison['token_delta_rate'])}</td>
              <td>{comparison['net_pass_delta']:+d}</td>
              <td>{len(comparison['passes_gained'])}</td>
              <td>{len(comparison['passes_lost'])}</td>
              <td>{number(comparison['mcnemar_exact_two_sided_p'], 4)}</td>
              <td>{esc(', '.join(comparison['passes_gained']) or '-')}</td>
            </tr>
            """
        )
    return "".join(rows)


def render_task_matrix(analysis: dict[str, Any]) -> str:
    modes = list(analysis["modes"])
    rows: list[str] = []
    for task in analysis["task_matrix"]:
        cells = [f"<td class='task-id'>{esc(task['instance_id'])}</td>"]
        for mode in modes:
            item = task["modes"].get(mode, {"outcome": "unknown"})
            selected = len(item.get("selected_assets") or [])
            used = len(item.get("used_assets") or [])
            cells.append(
                "<td>"
                f"{outcome_badge(item['outcome'])}"
                f"<div class='metric'>{token_count(item.get('total_tokens'))} token</div>"
                f"<div class='metric'>{number(item.get('tool_calls'))} tools / "
                f"{number((item.get('duration_ms') or 0) / 1000, 0)}s</div>"
                f"<div class='metric'>asset {number(item.get('asset_context_tokens'))} / "
                f"route {number(item.get('routing_context_tokens'))} / "
                f"assets {selected} / used {used}</div>"
                "</td>"
            )
        rows.append(f"<tr>{''.join(cells)}</tr>")
    headers = "".join(f"<th>{esc(MODE_LABELS.get(mode, mode))}</th>" for mode in modes)
    return f"<thead><tr><th>任务</th>{headers}</tr></thead><tbody>{''.join(rows)}</tbody>"


def render_evidence(analysis: dict[str, Any]) -> str:
    rows: list[str] = []
    for task in analysis["task_matrix"]:
        for mode, item in task["modes"].items():
            selected = item.get("selected_assets") or []
            cited = item.get("cited_assets") or []
            used = item.get("used_assets") or []
            if not selected:
                continue
            rows.append(
                f"""
                <tr>
                  <td>{esc(task['instance_id'])}</td>
                  <td>{esc(MODE_LABELS.get(mode, mode))}</td>
                  <td>{len(selected)}</td>
                  <td>{len(cited)}</td>
                  <td>{len(used)}</td>
                  <td>{outcome_badge(item['outcome'])}</td>
                  <td><code>{esc(', '.join(used) or '-')}</code></td>
                </tr>
                """
            )
    return "".join(rows) or "<tr><td colspan='7'>No selected assets.</td></tr>"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--analysis", required=True, type=Path)
    parser.add_argument("--manifest", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--title", default="Topic 4 Team Asset Evaluation")
    args = parser.parse_args()

    analysis = json.loads(args.analysis.read_text(encoding="utf-8"))
    manifest = (
        json.loads(args.manifest.read_text(encoding="utf-8"))
        if args.manifest and args.manifest.exists()
        else {}
    )
    protocol_rows = "".join(
        f"<tr><th>{esc(key)}</th><td><code>{esc(value)}</code></td></tr>"
        for key, value in manifest.items()
        if isinstance(value, (str, int, float, bool)) or value is None
    )
    raw_json = esc(json.dumps(analysis, ensure_ascii=False, indent=2))
    generated = analysis.get("experiment_totals", {})
    output = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(args.title)}</title>
<style>
:root {{ --ink:#17202a; --muted:#657180; --line:#dfe4e8; --paper:#fff; --wash:#f5f7f8;
  --good:#147d53; --bad:#b43c32; --warn:#9b6500; --accent:#0b62d6; }}
* {{ box-sizing:border-box; }} body {{ margin:0; color:var(--ink); background:var(--wash);
  font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; letter-spacing:0; }}
main {{ max-width:1440px; margin:0 auto; padding:40px 28px 72px; }}
h1 {{ font-size:32px; margin:0 0 8px; letter-spacing:0; }} h2 {{ font-size:20px; margin:36px 0 12px; }}
.lede {{ color:var(--muted); max-width:900px; margin:0 0 24px; }}
.grid {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:12px; }}
.mode-card {{ background:var(--paper); border:1px solid var(--line); border-radius:8px; padding:20px; }}
.mode-title {{ font-weight:700; }} .headline {{ font-size:34px; font-weight:750; margin-top:14px; }}
.subhead {{ color:var(--muted); }} dl {{ margin:18px 0 0; }} dl div {{ display:flex; justify-content:space-between;
  border-top:1px solid var(--line); padding:7px 0; gap:12px; }} dt {{ color:var(--muted); }} dd {{ margin:0; font-weight:650; }}
.findings {{ display:grid; gap:8px; margin:20px 0 28px; }} .finding {{ display:grid; grid-template-columns:120px 1fr;
  gap:14px; padding:12px 14px; border-left:3px solid var(--accent); background:var(--paper); }}
.finding.good {{ border-color:var(--good); }} .finding.warn {{ border-color:var(--warn); }}
.finding strong {{ white-space:nowrap; }}
.table-wrap {{ overflow:auto; border:1px solid var(--line); border-radius:8px; background:var(--paper); }}
table {{ width:100%; border-collapse:collapse; }} th,td {{ padding:10px 12px; text-align:left; vertical-align:top;
  border-bottom:1px solid var(--line); }} th {{ position:sticky; top:0; background:#eef2f4; z-index:1; }}
.task-id {{ min-width:260px; font-weight:650; }} .metric {{ color:var(--muted); font-size:12px; white-space:nowrap; margin-top:2px; }}
.badge {{ display:inline-block; min-width:52px; border-radius:4px; padding:2px 6px; color:#fff; font-size:11px;
  font-weight:750; text-align:center; }} .resolved {{ background:var(--good); }} .unresolved {{ background:var(--bad); }}
.empty_patch {{ background:var(--warn); }} .error,.infrastructure_error {{ background:#6f42c1; }} .unknown {{ background:#6b7280; }}
.note {{ border-left:3px solid var(--accent); background:#edf5ff; padding:12px 14px; margin:14px 0; }}
code {{ font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace; }} details {{ margin-top:24px; }}
pre {{ overflow:auto; max-height:720px; padding:16px; background:#101820; color:#e6edf3; border-radius:8px; }}
@media (max-width:900px) {{ main {{ padding:24px 14px; }} .grid {{ grid-template-columns:1fr; }} }}
</style>
</head>
<body><main>
  <h1>{esc(args.title)}</h1>
  <p class="lede">在冻结的 {esc(next(iter(analysis['modes'].values()))['task_counts']['submitted'])} 个 SWE-bench Verified 任务上进行配对实验。{esc(len(analysis['modes']))} 组补丁均由同一模型独立生成，并由官方 Docker Harness 判定是否完成任务。</p>
  <div class="note"><strong>归因规则：</strong>召回不等于采用，采用也不等于贡献。只有资产明确影响决策、结果通过验证，并在配对或消融实验中产生正向增益，才声明资产贡献。</div>
  <section class="grid">{render_mode_cards(analysis)}</section>
  <h2>结论</h2>
  <section class="findings">{render_conclusions(analysis)}</section>
  <h2>相对无资产的配对比较</h2>
  <div class="table-wrap"><table><thead><tr><th>策略</th><th>Token 变化</th><th>净增通过</th><th>新增通过</th><th>新增失败</th><th>McNemar p</th><th>新增通过任务</th></tr></thead><tbody>{render_comparisons(analysis)}</tbody></table></div>
  <h2>资产证据链</h2>
  <div class="table-wrap"><table><thead><tr><th>任务</th><th>策略</th><th>筛选</th><th>引用</th><th>采用</th><th>结果</th><th>采用资产 ID</th></tr></thead><tbody>{render_evidence(analysis)}</tbody></table></div>
  <h2>全部 {esc(len(analysis['task_matrix']))} 题逐题数据</h2>
  <div class="table-wrap"><table>{render_task_matrix(analysis)}</table></div>
  <h2>冻结协议</h2>
  <div class="table-wrap"><table><tbody>{protocol_rows or '<tr><td>No manifest provided.</td></tr>'}</tbody></table></div>
  <details><summary>完整机器可读分析</summary><pre>{raw_json}</pre></details>
  <p class="lede">模型执行时间：{esc(generated.get('model_stage_first_started_at'))} 至 {esc(generated.get('model_stage_last_completed_at'))}；总运行次数：{esc(generated.get('task_runs'))}。</p>
</main></body></html>
"""
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(output, encoding="utf-8")


if __name__ == "__main__":
    main()
