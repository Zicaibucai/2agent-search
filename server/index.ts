import "./env.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import * as XLSX from "xlsx";
import { z } from "zod";
import {
  addEvent,
  createTask,
  deleteConclusion,
  failInterruptedTasks,
  getBundle,
  getClaim,
  getSetting,
  hasLiveProviderKeys,
  listTasks,
  setSetting,
  updateClaimReview,
  updateConclusion,
  updateTask,
} from "./db.js";
import { regenerateAnalysis, runPipeline } from "./pipeline.js";
import { randomUUID } from "node:crypto";
import { claimRequiresHumanReview } from "./logic.js";

const app = express();
const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || "127.0.0.1";
app.use(express.json({ limit: "2mb" }));

// ZHUXUN_AUTH_TOKEN 用于保护写接口和敏感数据；绑到非回环地址时必须设置。
const authToken = process.env.ZHUXUN_AUTH_TOKEN;
if (!authToken && host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
  console.warn("⚠️  服务绑定了非回环地址但未设置 ZHUXUN_AUTH_TOKEN，所有接口（含任务数据与设置）将对外无防护开放。");
}
app.use("/api", (req, res, next) => {
  if (!authToken) return next();
  if (req.path === "/health") return next();
  const header = req.headers.authorization;
  if (header === `Bearer ${authToken}`) return next();
  res.status(401).json({ error: "未授权：缺少有效的访问令牌" });
});

const runningTasks = new Map<string, Promise<void>>();

function startTaskRun(taskId: string, work: () => Promise<void>): boolean {
  if (runningTasks.has(taskId)) return false;
  const run = Promise.resolve()
    .then(work)
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "任务执行失败";
      updateTask(taskId, { status: "failed", progress: 100, error: message });
      addEvent({ id: randomUUID(), taskId, stage: "failed", message, createdAt: new Date().toISOString() });
      console.error(error);
    })
    .finally(() => runningTasks.delete(taskId));
  runningTasks.set(taskId, run);
  return true;
}

function wrapSpreadsheetText(value: string, width = 26): string {
  const result: string[] = [];
  for (let start = 0; start < value.length; start += width) result.push(value.slice(start, start + width));
  return result.join("\n");
}

// SheetJS 社区版不写入单元格样式，因此只做结构层面的排版：列宽、筛选、冻结首行、行高。
function createStyledSheet(
  rows: Array<Record<string, string | number>>,
  headers: string[],
  widths: number[],
) {
  const sheet = XLSX.utils.json_to_sheet(rows, { header: headers });
  sheet["!cols"] = widths.map((wch) => ({ wch }));
  const lastColumn = XLSX.utils.encode_col(Math.max(0, headers.length - 1));
  sheet["!autofilter"] = { ref: `A1:${lastColumn}${Math.max(1, rows.length + 1)}` };
  sheet["!freeze"] = { xSplit: 0, ySplit: 1 };
  sheet["!rows"] = [{ hpt: 28 }, ...rows.map(() => ({ hpt: 58 }))];
  return sheet;
}

const dateSchema = z.preprocess(
  (value) => value === "" ? undefined : value,
  z.string().refine((value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, "日期格式必须为有效的 YYYY-MM-DD").optional(),
);

const taskSchema = z.object({
  question: z.string().trim().min(4).max(1000),
  entities: z.array(z.string().trim().min(1)).max(50).default([]),
  dateFrom: dateSchema,
  dateTo: dateSchema,
  eventTypes: z.array(z.string().trim().min(1)).max(20).default([]),
  demo: z.boolean().optional(),
}).superRefine((value, context) => {
  if (value.dateFrom && value.dateTo && value.dateFrom > value.dateTo) {
    context.addIssue({ code: "custom", path: ["dateTo"], message: "结束日期不能早于开始日期" });
  }
});

app.get("/api/health", (_req, res) => {
  const hasBocha = Boolean(getSetting("key_bocha") || process.env.BOCHA_API_KEY);
  const hasDeepseek = Boolean(getSetting("key_deepseek") || process.env.DEEPSEEK_API_KEY);
  const hasDashscope = Boolean(getSetting("key_dashscope") || process.env.DASHSCOPE_API_KEY);
  res.json({
    ok: true,
    mode: hasLiveProviderKeys() ? "live" : "demo",
    providers: {
      bocha: hasBocha,
      deepseek: hasDeepseek,
      dashscope: hasDashscope,
    },
  });
});

app.get("/api/tasks", (_req, res) => {
  res.json({ tasks: listTasks() });
});

app.post("/api/tasks", (req, res) => {
  const parsed = taskSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || "任务参数不完整", details: parsed.error.flatten() });
    return;
  }
  const task = createTask(randomUUID(), parsed.data);
  addEvent({ id: randomUUID(), taskId: task.id, stage: "queued", message: "任务已进入研究队列", createdAt: new Date().toISOString() });
  startTaskRun(task.id, () => runPipeline(task.id));
  res.status(202).json({ task });
});

app.get("/api/tasks/:id", (req, res) => {
  const bundle = getBundle(req.params.id);
  if (!bundle) {
    res.status(404).json({ error: "任务不存在" });
    return;
  }
  res.json(bundle);
});

app.post("/api/tasks/:id/regenerate", async (req, res, next) => {
  try {
    const mode = req.body?.mode === "research" ? "research" : "rewrite";
    if (!getBundle(req.params.id)) {
      res.status(404).json({ error: "任务不存在" });
      return;
    }
    const started = startTaskRun(
      req.params.id,
      mode === "research" ? () => runPipeline(req.params.id) : () => regenerateAnalysis(req.params.id),
    );
    if (!started) {
      res.status(409).json({ error: "该任务正在执行，请等待当前运行结束" });
      return;
    }
    res.status(202).json({ ok: true, mode });
  } catch (error) {
    next(error);
  }
});

const claimReviewSchema = z.object({
  decision: z.enum(["accepted", "rejected", "corrected"]),
  note: z.string().trim().max(2000).optional(),
  correctedText: z.string().trim().max(1000).optional(),
}).superRefine((value, context) => {
  if (value.decision === "corrected" && !value.correctedText) {
    context.addIssue({ code: "custom", path: ["correctedText"], message: "选择修正时必须填写修正后的声明" });
  }
});

app.post("/api/tasks/:id/review", (req, res) => {
  const schema = z.object({
    decisions: z.array(z.object({ claimId: z.string().min(1) }).extend(claimReviewSchema.shape)).min(1).max(200),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "复核参数不正确", details: parsed.error.flatten() });
    return;
  }
  if (runningTasks.has(req.params.id)) {
    res.status(409).json({ error: "任务正在执行，暂时不能提交人工复核" });
    return;
  }
  for (const { claimId, decision, note, correctedText } of parsed.data.decisions) {
    const current = getClaim(claimId);
    if (!current || current.taskId !== req.params.id) {
      res.status(404).json({ error: `声明不存在或不属于该任务：${claimId.slice(0, 8)}` });
      return;
    }
    updateClaimReview(claimId, decision, note, decision === "corrected" ? correctedText : undefined);
  }
  startTaskRun(req.params.id, () => regenerateAnalysis(req.params.id));
  res.status(202).json({ ok: true, reviewed: parsed.data.decisions.length, taskId: req.params.id });
});

app.patch("/api/claims/:id/review", (req, res) => {
  const parsed = claimReviewSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || "复核参数不正确" });
    return;
  }
  const current = getClaim(req.params.id);
  if (!current) {
    res.status(404).json({ error: "声明不存在" });
    return;
  }
  if (runningTasks.has(current.taskId)) {
    res.status(409).json({ error: "任务正在执行，暂时不能提交人工复核" });
    return;
  }
  const claim = updateClaimReview(
    current.id,
    parsed.data.decision,
    parsed.data.note,
    parsed.data.decision === "corrected" ? parsed.data.correctedText : undefined,
  );
  if (!claim) {
    res.status(404).json({ error: "声明不存在" });
    return;
  }
  startTaskRun(claim.taskId, () => regenerateAnalysis(claim.taskId));
  res.status(202).json({ claim, taskId: claim.taskId });
});

app.delete("/api/conclusions/:id", (req, res) => {
  if (!deleteConclusion(req.params.id)) {
    res.status(404).json({ error: "结论不存在" });
    return;
  }
  res.json({ ok: true });
});

app.patch("/api/conclusions/:id", (req, res) => {
  const schema = z.object({
    keyDynamic: z.string().trim().min(1, "动态内容不能为空"),
    impact: z.string().trim().min(1, "业务影响不能为空"),
  });
  const parseResult = schema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(400).json({ error: parseResult.error.issues[0].message });
    return;
  }
  try {
    updateConclusion(req.params.id, parseResult.data);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "更新失败" });
  }
});

app.get("/api/settings", (_req, res) => {
  const bochaKey = getSetting("key_bocha") || process.env.BOCHA_API_KEY || "";
  const deepseekKey = getSetting("key_deepseek") || process.env.DEEPSEEK_API_KEY || "";
  const dashscopeKey = getSetting("key_dashscope") || process.env.DASHSCOPE_API_KEY || "";

  res.json({
    apiKeys: {
      bocha: bochaKey ? "******" : "",
      deepseek: deepseekKey ? "******" : "",
      dashscope: dashscopeKey ? "******" : "",
    },
    prompts: {
      prompt_planning: {
        fixed: getSetting("prompt_planning_fixed") || `你是中国建筑市场情报检索规划器。把任务拆成互补、低重叠的中文搜索式。\n只返回JSON：{"queries":["..."]}`,
        editable: getSetting("prompt_planning_editable") || `优先覆盖：政府网站、公共资源交易平台、业主官网、竞争对手官网、权威媒体。\n每条搜索式必须包含单位或主题、时间范围和事件类型之一。最多12条。`
      },
      prompt_extraction: {
        fixed: getSetting("prompt_extraction_fixed") || `你是建筑 market 情报抽取器。只能从提供的文档中抽取信息，不得使用模型记忆补充。\n每条声明的evidence必须是数组，每个元素必须带文档提供的短编号sourceId（例如S1）和逐字原文quote。\n只返回JSON对象，严格格式为：\n{"claims":[{"eventTitle":"事件标题","subject":"主体","text":"原子声明","claimType":"fact|inference|prediction|recommendation","occurredAt":"YYYY-MM-DD","evidence":[{"sourceId":"S1","quote":"逐字原文"}],"businessImpact":"low|medium|high|critical"}]}。`,
        editable: getSetting("prompt_extraction_editable") || `把复合句拆成最小可验证原子声明；事实、推断、预测、建议必须分开。\n若没有明确证据，不要生成该声明。日期统一为YYYY-MM-DD，未知可省略。`
      },
      prompt_verification: {
        fixed: getSetting("prompt_verification_fixed") || `你是独立事实审核器。只比较原子声明与给定证据，不使用外部记忆，不评价文风。\n标签只能是supported、partial、contradicted、insufficient。\n只返回JSON对象：{"decisions":[{"claimId":"...","status":"...","score":0,"reason":"..."}]}`,
        editable: getSetting("prompt_verification_editable") || `supported要求证据直接支持主体、动作、时间、金额等关键限定；主题相关但未直接证明只能partial或insufficient。\nscore为0到100的审核排序分，不代表客观正确概率。`
      },
      prompt_analysis: {
        fixed: getSetting("prompt_analysis_fixed") || `你是中建八局市场部的高级情报编辑。把零散的已审核原子声明归并成可直接写入月度动态Excel的有序条目。\n每条结果必须引用至少一个claimId，只能使用输入中的编号。\n只返回JSON对象，严格格式为：{"summary":"...","conclusions":[{"category":"...","entityName":"...","keyDynamic":"...","occurredAt":"YYYY-MM-DD","impact":"...","score":90,"claimIds":["C1","C2"]}]}。`,
        editable: getSetting("prompt_analysis_editable") || `规则：\n1. 同一主体、同一底层事件的声明必须合并；不同事件不得强行合并。\n2. keyDynamic是完整、客观、可独立阅读的一句话，可用分号串联同一事件的规模、金额、节点等事实；不得逐条罗列声明。\n3. impact是面向中建八局市场营销的一句话判断，明确机会、竞争影响或后续动作，不得引入输入之外的新事实。\n4. score为0-100整数：证据可靠性40分、与用户问题相关性25分、时效性15分、营销可行动性20分。证据不足或仅部分支持应扣分。\n5. category使用简洁业务分类，例如“重大中标 / 房建”“政策变革 / 招投标”“双碳 / 园区服务”。\n6. entityName填写单位或业主名称；occurredAt优先YYYY-MM-DD，只有月份时可写YYYY年M月。\n7. 不得使用“控盘、垄断、必然、排他”等无直接证据的强词。最多输出30条，按score从高到低。`
      }
    },
  });
});

const settingsSchema = z.object({
  apiKeys: z.object({
    bocha: z.string().trim(),
    deepseek: z.string().trim(),
    dashscope: z.string().trim(),
  }),
  prompts: z.object({
    prompt_planning_editable: z.string().trim().optional(),
    prompt_extraction_editable: z.string().trim().optional(),
    prompt_verification_editable: z.string().trim().optional(),
    prompt_analysis_editable: z.string().trim().optional(),
  }),
});

app.post("/api/settings", (req, res) => {
  const parsed = settingsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "参数不正确", details: parsed.error.flatten() });
    return;
  }
  const { apiKeys, prompts } = parsed.data;

  if (apiKeys.bocha !== "******") {
    setSetting("key_bocha", apiKeys.bocha);
  }
  if (apiKeys.deepseek !== "******") {
    setSetting("key_deepseek", apiKeys.deepseek);
  }
  if (apiKeys.dashscope !== "******") {
    setSetting("key_dashscope", apiKeys.dashscope);
  }

  if (typeof prompts.prompt_planning_editable === "string") {
    setSetting("prompt_planning_editable", prompts.prompt_planning_editable);
  }
  if (typeof prompts.prompt_extraction_editable === "string") {
    setSetting("prompt_extraction_editable", prompts.prompt_extraction_editable);
  }
  if (typeof prompts.prompt_verification_editable === "string") {
    setSetting("prompt_verification_editable", prompts.prompt_verification_editable);
  }
  if (typeof prompts.prompt_analysis_editable === "string") {
    setSetting("prompt_analysis_editable", prompts.prompt_analysis_editable);
  }

  res.json({ ok: true });
});

app.get("/api/tasks/:id/export", (req, res) => {
  const bundle = getBundle(req.params.id);
  if (!bundle) {
    res.status(404).json({ error: "任务不存在" });
    return;
  }
  if (bundle.claims.some(claimRequiresHumanReview)) {
    res.status(409).json({ error: "仍有高风险或低置信声明等待人工复核，完成复核后方可导出" });
    return;
  }
  const workbook = XLSX.utils.book_new();
  const sourceMap = new Map(bundle.sources.map((source) => [source.id, source]));
  const conclusions = [...bundle.conclusions].sort((a, b) => b.score - a.score).map((item, index) => ({
    序号: index + 1,
    动态类别: item.category,
    "单位 / 业主名称": item.entityName,
    关键动态描述: wrapSpreadsheetText(item.keyDynamic),
    日期: item.occurredAt || "",
    行业影响与竞争意义: wrapSpreadsheetText(item.impact),
    AI评分: item.score,
    信息来源链接: item.sourceIds.map((id) => sourceMap.get(id)?.url).filter(Boolean).join("\n"),
  }));
  const conclusionHeaders = ["序号", "动态类别", "单位 / 业主名称", "关键动态描述", "日期", "行业影响与竞争意义", "AI评分", "信息来源链接"];
  XLSX.utils.book_append_sheet(
    workbook,
    createStyledSheet(conclusions, conclusionHeaders, [7, 22, 28, 70, 15, 70, 10, 55]),
    "研究结论",
  );

  const decisionLabels = { accepted: "接受", rejected: "驳回", corrected: "修正" } as const;
  const claims = bundle.claims.map((claim, index) => {
    const evidenceSources = claim.evidence.map((item) => sourceMap.get(item.sourceId)).filter(Boolean);
    return {
      序号: index + 1,
      原子声明: wrapSpreadsheetText(claim.text, 38),
      声明类型: claim.claimType,
      主体: claim.subject,
      发生日期: claim.occurredAt || "",
      业务影响: claim.businessImpact,
      机器判定: claim.verificationStatus,
      机器评分: Math.round(claim.verificationScore),
      核验理由: wrapSpreadsheetText(claim.verifierReason, 42),
      人工判断: claim.humanDecision ? decisionLabels[claim.humanDecision] : "未复核",
      人工备注: wrapSpreadsheetText(claim.humanNote || "", 42),
      修正后声明: wrapSpreadsheetText(claim.correctedText || "", 38),
      证据原文: wrapSpreadsheetText(claim.evidence.map((item) => item.quote).join("\n\n").slice(0, 28_000), 50),
      证据链接: [...new Set(evidenceSources.map((source) => source?.url).filter((url): url is string => Boolean(url)))].join("\n"),
    };
  });
  const claimHeaders = ["序号", "原子声明", "声明类型", "主体", "发生日期", "业务影响", "机器判定", "机器评分", "核验理由", "人工判断", "人工备注", "修正后声明", "证据原文", "证据链接"];
  XLSX.utils.book_append_sheet(
    workbook,
    createStyledSheet(claims, claimHeaders, [7, 55, 12, 24, 14, 12, 14, 10, 55, 12, 45, 55, 70, 55]),
    "逐句审核",
  );

  const sources = bundle.sources.map((source, index) => ({
    序号: index + 1,
    来源标题: source.title,
    来源链接: source.url,
    域名: source.domain,
    来源等级: source.sourceTier,
    来源类型: source.sourceType,
    发布日期: source.publishedAt || "",
    抓取时间: source.retrievedAt,
    抓取状态: source.fetchStatus,
    内容指纹: source.contentHash,
    搜索摘要: wrapSpreadsheetText(source.snippet.slice(0, 8_000), 60),
    归档正文: wrapSpreadsheetText(source.content.slice(0, 28_000), 80),
  }));
  const sourceHeaders = ["序号", "来源标题", "来源链接", "域名", "来源等级", "来源类型", "发布日期", "抓取时间", "抓取状态", "内容指纹", "搜索摘要", "归档正文"];
  XLSX.utils.book_append_sheet(
    workbook,
    createStyledSheet(sources, sourceHeaders, [7, 45, 55, 25, 10, 15, 16, 22, 12, 40, 65, 90]),
    "原始来源",
  );
  const output = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  const filename = `market-intelligence-${bundle.task.id.slice(0, 8)}.xlsx`;
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(output);
});

const dist = resolve(process.cwd(), "dist");
if (existsSync(dist)) {
  app.use(express.static(dist));
  app.use((req, res, next) => {
    if (req.path.startsWith("/api")) return next();
    res.sendFile(resolve(dist, "index.html"));
  });
}

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const message = error instanceof Error ? error.message : "服务器错误";
  console.error(error);
  res.status(500).json({ error: message });
});

for (const taskId of failInterruptedTasks()) {
  addEvent({
    id: randomUUID(), taskId, stage: "failed",
    message: "服务进程曾中断，任务已安全停止；可点击“补充搜索”重新执行。",
    createdAt: new Date().toISOString(),
  });
}

for (const task of listTasks().filter((item) => item.status === "completed" || item.status === "awaiting_review")) {
  const bundle = getBundle(task.id);
  if (!bundle) continue;
  const status = bundle.claims.some(claimRequiresHumanReview) ? "awaiting_review" : "completed";
  if (status === task.status) continue;
  updateTask(task.id, { status, progress: 100 });
  addEvent({
    id: randomUUID(), taskId: task.id, stage: status,
    message: status === "awaiting_review" ? "历史任务已按新规则进入人工复核队列" : "历史任务的人工复核已完成",
    createdAt: new Date().toISOString(),
  });
}

app.listen(port, host, () => {
  console.log(`Zhuxun API listening on http://${host}:${port}`);
});
