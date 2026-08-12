import type { AssetEvalRunEntity } from "../metadata/types.js";
import type { AssetLifecycleSummary, TeamAssetReceipt } from "./receipt.js";

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 }).format(value);
}

function modeLabel(mode: AssetEvalRunEntity["mode"]): string {
  return ({
    no_assets: "无团队资产",
    routing_only: "仅代码路由",
    full_context: "全量上下文",
    minimal_context: "最小上下文",
    ablation: "关键资产消融",
    oracle: "人工 Oracle",
  } as const)[mode];
}

export function renderTeamAssetHtmlReport(
  runs: AssetEvalRunEntity[],
  receipt?: TeamAssetReceipt,
  lifecycleSummary: AssetLifecycleSummary | undefined = receipt?.summary,
): string {
  const modeOrder: AssetEvalRunEntity["mode"][] = [
    "no_assets",
    "routing_only",
    "full_context",
    "minimal_context",
    "ablation",
    "oracle",
  ];
  const modes = [...new Set(runs.map((run) => run.mode))]
    .sort((left, right) => modeOrder.indexOf(left) - modeOrder.indexOf(right));
  const summaries = modes.map((mode) => {
    const items = runs.filter((run) => run.mode === mode);
    const validated = items.filter((run) => run.task_success != null);
    const success = validated.filter((run) => run.task_success === true).length;
    return {
      mode,
      count: items.length,
      validated: validated.length,
      successRate: validated.length ? success / validated.length : null,
      tokens: items.reduce((sum, run) => sum + run.total_tokens, 0),
      averageTokens: items.length ? items.reduce((sum, run) => sum + run.total_tokens, 0) / items.length : 0,
      averageDuration: items.length ? items.reduce((sum, run) => sum + (run.duration_ms ?? 0), 0) / items.length : 0,
      averageTools: items.length ? items.reduce((sum, run) => sum + run.tool_calls, 0) / items.length : 0,
    };
  });
  const maxTokens = Math.max(1, ...summaries.map((summary) => summary.averageTokens));
  const lifecycle = lifecycleSummary ? [
    ["召回", lifecycleSummary.recalled],
    ["筛选", lifecycleSummary.selected],
    ["注入", lifecycleSummary.injected],
    ["采用", lifecycleSummary.used],
    ["验证", lifecycleSummary.validated],
    ["贡献", lifecycleSummary.contributed],
    ["纠正", lifecycleSummary.corrected],
  ] : [];
  const detailAssets = receipt?.assets.filter((asset) => asset.state !== "recalled") ?? [];
  const generatedAt = new Date().toLocaleString("zh-CN", { hour12: false });

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>团队资产评测回执</title>
<style>
:root{color-scheme:light;--ink:#17211d;--muted:#65716b;--line:#dbe2de;--paper:#f6f8f7;--green:#177a58;--amber:#b56a11;--red:#b43e3e;--white:#fff}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:14px/1.55 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;letter-spacing:0}
header{background:#17211d;color:white;padding:30px clamp(20px,5vw,72px) 26px}header h1{font-size:28px;line-height:1.2;margin:0 0 8px;font-weight:680}header p{margin:0;color:#bed0c7}.wrap{max-width:1180px;margin:auto;padding:28px 24px 56px}
.band{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border:1px solid var(--line);background:var(--white);border-radius:6px;margin-bottom:28px}.metric{padding:18px 20px;border-right:1px solid var(--line)}.metric:last-child{border:0}.metric b{display:block;font-size:24px}.metric span{color:var(--muted)}
h2{font-size:18px;margin:30px 0 12px}.table{width:100%;min-width:820px;border-collapse:collapse;background:var(--white);border:1px solid var(--line)}th,td{text-align:left;padding:12px 14px;border-bottom:1px solid var(--line)}th{font-size:12px;text-transform:uppercase;color:var(--muted);background:#eef2f0}.bar{height:8px;background:#e8eeeb;width:160px}.bar i{display:block;height:100%;background:var(--green)}.pending{color:var(--amber)}.good{color:var(--green)}
.flow{display:grid;grid-template-columns:repeat(7,minmax(72px,1fr));gap:1px;border:1px solid var(--line);background:var(--line)}.step{background:var(--white);padding:14px 10px;text-align:center}.step b{display:block;font-size:21px}.step span{color:var(--muted)}
details{background:var(--white);border-bottom:1px solid var(--line)}details:first-of-type{border-top:1px solid var(--line)}summary{cursor:pointer;padding:13px 15px;display:flex;justify-content:space-between;gap:20px}.detail{padding:0 15px 15px;color:var(--muted)}.detail strong{color:var(--ink)}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow-wrap:anywhere}.footer{color:var(--muted);margin-top:30px;font-size:12px}
@media(max-width:760px){.band{grid-template-columns:1fr 1fr}.metric:nth-child(2){border-right:0}.metric:nth-child(-n+2){border-bottom:1px solid var(--line)}.flow{grid-template-columns:1fr}.table-wrap{overflow:auto}header h1{font-size:24px}}
</style>
</head>
<body>
<header><h1>团队资产评测回执</h1><p>从资产来源到任务结果的可审计证据链</p></header>
<main class="wrap">
<section class="band">
  <div class="metric"><b>${runs.length}</b><span>评测运行</span></div>
  <div class="metric"><b>${summaries.filter((item) => item.validated > 0).length}</b><span>已验证模式</span></div>
  <div class="metric"><b>${formatNumber(runs.reduce((sum, run) => sum + run.total_tokens, 0))}</b><span>总 Token</span></div>
  <div class="metric"><b>${lifecycleSummary?.contributed ?? 0}</b><span>已证明贡献资产</span></div>
</section>

<h2>上下文策略对照</h2>
<div class="table-wrap"><table class="table"><thead><tr><th>策略</th><th>任务通过率</th><th>平均 Token</th><th>Token 相对量</th><th>平均时延</th><th>平均工具调用</th></tr></thead><tbody>
${summaries.map((item) => `<tr><td><strong>${escapeHtml(modeLabel(item.mode))}</strong><br><span>${item.count} 次运行</span></td><td class="${item.successRate == null ? "pending" : "good"}">${item.successRate == null ? "待官方验证" : `${formatNumber(item.successRate * 100)}% (${item.validated})`}</td><td>${formatNumber(item.averageTokens)}</td><td><div class="bar"><i style="width:${Math.max(1, item.averageTokens / maxTokens * 100)}%"></i></div></td><td>${formatNumber(item.averageDuration / 1000)}s</td><td>${formatNumber(item.averageTools)}</td></tr>`).join("\n")}
</tbody></table></div>

${lifecycleSummary ? `<h2>资产使用漏斗：${receipt ? `任务 ${escapeHtml(receipt.taskId)}` : "全部评测任务"}</h2><section class="flow">${lifecycle.map(([label, count]) => `<div class="step"><b>${count}</b><span>${label}</span></div>`).join("")}</section>` : ""}
${receipt ? `<h2>筛选后资产证据（${detailAssets.length} 项）</h2><section>${detailAssets.map((asset) => `<details><summary><strong>${escapeHtml(asset.name)}</strong><span>${escapeHtml(asset.state)}</span></summary><div class="detail"><strong>来源</strong><br>${asset.sources.map((source) => `<code>${escapeHtml(source)}</code>`).join("<br>") || "未记录"}<br><br><strong>影响位置</strong><br>${asset.usedAt.map(escapeHtml).join("<br>") || "仅作为候选或背景"}<br><br><strong>验证</strong><br>${asset.validations.map(escapeHtml).join("<br>") || "待验证"}</div></details>`).join("")}</section>` : ""}
<p class="footer">生成时间：${escapeHtml(generatedAt)}。contributed 仅表示存在正向反事实证据，不等同于被召回或被注入。</p>
</main>
</body>
</html>`;
}
