import { randomUUID } from "node:crypto";
import {
  addEvent,
  clearRunData,
  getBundle,
  getTask,
  insertClaims,
  insertSources,
  replaceConclusions,
  updateTask,
  getCombinedPrompt,
  getHumanEditedConclusions,
  hasLiveProviderKeys,
} from "./db.js";
import {
  deepSeekJson,
  extractClaims,
  fetchSource,
  planSearchQueries,
  qwenJson,
  searchBocha,
  type SearchResult,
  evaluateAdversarialCritic,
} from "./providers.js";
import type {
  Claim,
  Conclusion,
  CreateTaskInput,
  SourceDocument,
  TaskStatus,
} from "./types.js";
import {
  claimRequiresHumanReview,
  isClaimEligibleForAnalysis,
  isEvidenceQuoteInSource,
  normalizeVerificationStatus,
} from "./logic.js";

function emit(taskId: string, stage: TaskStatus, progress: number, message: string, details?: Record<string, unknown>): void {
  updateTask(taskId, { status: stage, progress });
  addEvent({ id: randomUUID(), taskId, stage, message, createdAt: new Date().toISOString(), details });
}

async function runLimited<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  async function consume(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await worker(items[index]) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, consume));
  return results;
}

function uniqueSearchResults(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  return results.filter((result) => {
    const normalized = result.url.replace(/[#?].*$/, "").replace(/\/$/, "");
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function claimKey(claim: Pick<Claim, "text" | "subject">): string {
  return `${claim.subject}|${claim.text}`.replace(/[\s，。；：、,.!?！？:;()（）]/g, "").toLowerCase();
}

function mergeIncrementalClaims(existing: Claim[], incoming: Claim[]): Claim[] {
  const existingByKey = new Map(existing.map((claim) => [claimKey(claim), claim]));
  return incoming.map((claim) => {
    const previous = existingByKey.get(claimKey(claim));
    if (!previous) return claim;
    const evidence = [...previous.evidence, ...claim.evidence].filter((item, index, all) =>
      all.findIndex((other) => other.sourceId === item.sourceId && other.quote === item.quote) === index,
    );
    return {
      ...claim,
      id: previous.id,
      evidence,
      verificationStatus: previous.verificationStatus,
      verificationScore: previous.verificationScore,
      verifierReason: previous.verifierReason,
      humanDecision: previous.humanDecision,
      humanNote: previous.humanNote,
      correctedText: previous.correctedText,
    };
  });
}

function enforceEvidenceIntegrity(claim: Claim, sourceMap: Map<string, SourceDocument>): Claim {
  const evidence = claim.evidence.filter((item) => {
    const source = sourceMap.get(item.sourceId);
    return Boolean(source && isEvidenceQuoteInSource(item.quote, source));
  });
  if (evidence.length === claim.evidence.length) return claim;
  if (!evidence.length && claim.claimType !== "prediction" && claim.claimType !== "recommendation") {
    return {
      ...claim,
      evidence,
      verificationStatus: "insufficient",
      verificationScore: 0,
      verifierReason: "绑定引文无法在归档原文中逐字定位，已被证据完整性门禁拦截。",
    };
  }
  return { ...claim, evidence };
}

async function verifyClaims(
  claims: Claim[],
  sources: SourceDocument[],
  input: CreateTaskInput,
  onBatchComplete?: (completed: number, total: number) => void,
): Promise<Claim[]> {
  const sourceMap = new Map(sources.map((source) => [source.id, source]));
  const validatedClaims = claims.map((claim) => enforceEvidenceIntegrity(claim, sourceMap));
  const fixed = new Map<string, Claim>();
  const candidates: Claim[] = [];

  for (const claim of validatedClaims) {
    if (claim.claimType === "prediction" || claim.claimType === "recommendation") {
      fixed.set(claim.id, {
        ...claim,
        verificationStatus: "unverifiable",
        verificationScore: 35,
        verifierReason: "预测或建议不能作为已发生事实核验，需人工判断业务合理性。",
      });
    } else if (!claim.evidence.length) {
      fixed.set(claim.id, {
        ...claim,
        verificationStatus: "insufficient",
        verificationScore: 0,
        verifierReason: "没有绑定原文证据。",
      });
    } else {
      candidates.push(claim);
    }
  }

  const chunks: Claim[][] = [];
  for (let index = 0; index < candidates.length; index += 8) chunks.push(candidates.slice(index, index + 8));

  let completed = 0;
  const promises = chunks.map(async (chunk) => {
    try {
      const payload = chunk.map((claim) => ({
        claimId: claim.id,
        claimType: claim.claimType,
        claim: claim.text,
        evidence: claim.evidence.map((item) => {
          const source = sourceMap.get(item.sourceId);
          return {
            sourceId: item.sourceId,
            sourceTitle: source?.title,
            sourceTier: source?.sourceTier,
            sourceUrl: source?.url,
            quote: item.quote,
          };
        }),
      }));
      const basePrompt = getCombinedPrompt("prompt_verification");
      const dateConstraints = input.dateFrom && input.dateTo
        ? `\n\n【最优先级核验指令 - 时间合规审核】：\n1. 当前任务限定的具体事实发生日期范围是 ${input.dateFrom} 到 ${input.dateTo}。\n2. 凡是原子声明中涉及“上半年”、“季度”、“1-6月”、“累计”、“报告期内”、“合计”等累积性宏观统计、财报汇总，而非在此日期区间内当天发生的分立具体事件，必须将 status 判定为 contradicted，score 设为 0，并在 reason 中写明“属于历史累积性财报或汇总数据，不符合当天动态时间限制”。`
        : "";
      const prompt = `${basePrompt}${dateConstraints}`;
      const result = await qwenJson<{
        decisions: Array<{
          claimId: string;
          status: Claim["verificationStatus"];
          score: number;
          reason: string;
        }>;
      }>(
        prompt,
        { items: payload },
      );
      const returnedDecisions = Array.isArray(result.decisions) ? result.decisions : [];
      const decisions = new Map(returnedDecisions
        .filter((item) => item && typeof item.claimId === "string")
        .map((item) => [item.claimId, item]));

      const batchDecisions: Array<{ claimId: string; claim: Claim }> = [];
      for (const claim of chunk) {
        const decision = decisions.get(claim.id);
        const normalizedStatus = normalizeVerificationStatus(decision?.status);
        const acceptedStatus = normalizedStatus === "pending" || normalizedStatus === "unverifiable"
          ? "insufficient"
          : normalizedStatus;
        batchDecisions.push({
          claimId: claim.id,
          claim: decision ? {
            ...claim,
            verificationStatus: acceptedStatus,
            verificationScore: Math.max(0, Math.min(100, Number(decision.score) || 0)),
            verifierReason: typeof decision.reason === "string" && decision.reason.trim()
              ? decision.reason.trim()
              : "审核模型未提供判断理由。",
          } : {
            ...claim,
            verificationStatus: "insufficient",
            verificationScore: 0,
            verifierReason: "审核模型未返回该声明的判断。",
          },
        });
      }
      return batchDecisions;
    } finally {
      completed += 1;
      onBatchComplete?.(completed, chunks.length);
    }
  });

  const results = await Promise.all(promises);
  const flatResults = results.flat();
  for (const item of flatResults) {
    fixed.set(item.claimId, item.claim);
  }

  return validatedClaims.map((claim) => fixed.get(claim.id) ?? claim);
}

async function analyze(taskId: string, input: CreateTaskInput, claims: Claim[]): Promise<{ summary: string; conclusions: Conclusion[] }> {
  const sourceMap = new Map((getBundle(taskId)?.sources || []).map((source) => [source.id, source]));
  const integrityChecked = claims.map((claim) => enforceEvidenceIntegrity(claim, sourceMap));
  insertClaims(integrityChecked);
  const eligible = integrityChecked.filter((claim) => isClaimEligibleForAnalysis(claim, input));
  if (!eligible.length) {
    return { summary: "当前时间范围内的有效证据不足，系统没有生成市场结论。", conclusions: [] };
  }

  const model = process.env.ANALYSIS_MODEL || "deepseek-v4-pro";
  const keyToClaim = new Map(eligible.map((claim, index) => [`C${index + 1}`, claim]));

  // Load current task's human edits
  const currentTaskEdits = getHumanEditedConclusions(taskId);
  let editContextText = "";
  if (currentTaskEdits.length > 0) {
    editContextText += "\n### 用户此前对本任务生成的结论进行了以下手动改动（在重新归并时，如果对应证据依然支持，请尽量予以保留、对齐并作为优先参考依据，不要无故推翻）：\n";
    for (const edit of currentTaskEdits) {
      editContextText += `- 【要求保留/参考表述】主体: "${edit.entityName}" | 分类: "${edit.category}"\n`;
      editContextText += `  - 关键动态: "${edit.keyDynamic}"\n`;
      editContextText += `  - 业务影响: "${edit.impact}"\n`;
    }
  }

  // Load history edits (excluding current task to avoid duplication)
  const allHistoryEdits = getHumanEditedConclusions();
  const otherHistoryEdits = allHistoryEdits.filter(edit => edit.taskId !== taskId);
  let historyEditsText = "";
  if (otherHistoryEdits.length > 0) {
    historyEditsText += "\n### 历史上的“人类改写示范”（这是最终用户偏好和润色过的表达风格，请模仿其结构、用词与专业度）：\n";
    for (const edit of otherHistoryEdits.slice(0, 5)) {
      historyEditsText += `- 【范例】\n`;
      historyEditsText += `  * 原始字段 -> 修改为更精准的表达:\n`;
      historyEditsText += `    - 关键动态: "${edit.keyDynamic}"\n`;
      historyEditsText += `    - 业务影响: "${edit.impact}"\n`;
    }
  }

  const basePrompt = getCombinedPrompt("prompt_analysis");
  const dateConstraints = input.dateFrom && input.dateTo
    ? `\n\n【最优先级终审指令 - 时间合规归并】：\n1. 最终生成的每一个归并市场动态结论，其陈述的具体事实发生时间，必须严格处于 ${input.dateFrom} 至 ${input.dateTo} 之间。\n2. 绝对不能包含任何关于“上半年”、“1-6月”、“季度”、“年报/半年报”、“累计总量”、“合计”等非当天具体发生的事实动态。如果在输入中看到了这类累积数据，请彻底予以过滤和忽略，不要写入任何总结或结论中！`
    : "";
  const prompt = `${basePrompt}\n${editContextText}\n${historyEditsText}${dateConstraints}`;

  const result = await deepSeekJson<{
    summary: string;
    conclusions: Array<{
      category: string;
      entityName: string;
      keyDynamic: string;
      occurredAt?: string;
      impact: string;
      score: number;
      claimIds: string[];
      claim_ids?: string[];
    }>;
  }>(
    model,
    prompt,
    {
      task: input,
      claims: [...keyToClaim].map(([claimId, claim]) => ({
        claimId,
        text: claim.correctedText || claim.text,
        eventTitle: claim.eventTitle,
        subject: claim.subject,
        occurredAt: claim.occurredAt,
        type: claim.claimType,
        status: claim.verificationStatus,
        verificationScore: claim.verificationScore,
        impact: claim.businessImpact,
        sourceIds: [...new Set(claim.evidence.map((evidence) => evidence.sourceId))],
      })),
    },
  );

  const allowed = new Map(eligible.map((claim) => [claim.id, claim]));
  const returnedConclusions = Array.isArray(result.conclusions) ? result.conclusions : [];
  const conclusions = returnedConclusions
    .filter((item) => item && typeof item.keyDynamic === "string" && typeof item.impact === "string" && (Array.isArray(item.claimIds) || Array.isArray(item.claim_ids)))
    .map((item) => ({
      ...item,
      claimIds: [...new Set(item.claimIds || item.claim_ids || [])]
        .map((key) => keyToClaim.get(key)?.id || key)
        .filter((id) => allowed.has(id)),
    }))
    .filter((item) => item.claimIds.length > 0)
    .map((item) => {
      const cited = item.claimIds.map((id) => allowed.get(id)!);
      return {
        id: randomUUID(),
        taskId,
        category: String(item.category || cited[0]?.eventTitle || "市场动态"),
        entityName: String(item.entityName || cited[0]?.subject || "未识别主体"),
        keyDynamic: item.keyDynamic.trim(),
        occurredAt: item.occurredAt || cited.find((claim) => claim.occurredAt)?.occurredAt,
        impact: item.impact.trim(),
        score: Math.max(0, Math.min(100, Math.round(Number(item.score) || 0))),
        text: item.keyDynamic.trim(),
        claimIds: item.claimIds,
        sourceIds: [...new Set(cited.flatMap((claim) => claim.evidence.map((evidence) => evidence.sourceId)))],
      } satisfies Conclusion;
    })
    .filter((item) => item.keyDynamic && item.impact)
    .sort((a, b) => b.score - a.score);
  return {
    summary: typeof result.summary === "string" ? result.summary : "已完成证据约束分析。",
    conclusions,
  };
}

function demoData(taskId: string, dateFrom?: string): { sources: SourceDocument[]; claims: Claim[]; summary: string; conclusions: Conclusion[] } {
  const now = new Date().toISOString();
  // 结论日期跟随任务的起始日期，避免与用户选择的时间范围矛盾。
  const base = dateFrom && !Number.isNaN(Date.parse(`${dateFrom}T00:00:00Z`)) ? new Date(`${dateFrom}T00:00:00Z`) : new Date();
  const demoDate1 = base.toISOString().slice(0, 10);
  const demoDate2 = new Date(base.getTime() + 3 * 86_400_000).toISOString().slice(0, 10);
  const sources: SourceDocument[] = [
    {
      id: `${taskId}-s1`, taskId, title: "工程建设领域营商环境行动方案解读",
      url: "https://zjw.sh.gov.cn/", domain: "zjw.sh.gov.cn", retrievedAt: now,
      sourceTier: "A", sourceType: "政府/监管", fetchStatus: "fetched",
      snippet: "提出异常低价识别、暗标评审和智慧清标等措施。",
      content: "相关行动方案提出推广异常低价识别和处置，扩大暗标评审，推进智慧清标。",
      contentHash: "demo-1",
    },
    {
      id: `${taskId}-s2`, taskId, title: "临港绿色低碳园区实践",
      url: "https://www.shlingang.com/", domain: "shlingang.com", retrievedAt: now,
      sourceTier: "B", sourceType: "业主官网", fetchStatus: "fetched",
      snippet: "临港展示绿色低碳园区建设与运营实践。",
      content: "临港集团在碳博会展示绿色低碳园区建设与运营成果。",
      contentHash: "demo-2",
    },
    {
      id: `${taskId}-s3`, taskId, title: "第三方中标信息汇总",
      url: "https://example.com/bid-summary", domain: "example.com", retrievedAt: now,
      sourceTier: "D", sourceType: "聚合信息", fetchStatus: "snippet_only",
      snippet: "某教育项目中标候选人信息。",
      content: "某教育项目第一中标候选人为本地施工企业。",
      contentHash: "demo-3",
    },
  ];
  const claims: Claim[] = [
    {
      id: `${taskId}-c1`, taskId, eventTitle: "招投标规则变化", subject: "上海市住建委",
      text: "相关行动方案提出推广异常低价识别和处置。", claimType: "fact",
      evidence: [{ sourceId: `${taskId}-s1`, quote: "推广异常低价识别和处置" }],
      verificationStatus: "supported", verificationScore: 96,
      verifierReason: "原文直接支持主体和措施。", businessImpact: "high",
    },
    {
      id: `${taskId}-c2`, taskId, eventTitle: "招投标规则变化", subject: "上海建筑市场",
      text: "上海所有项目将不再采用低价中标。", claimType: "inference",
      evidence: [{ sourceId: `${taskId}-s1`, quote: "推广异常低价识别和处置" }],
      verificationStatus: "contradicted", verificationScore: 12,
      verifierReason: "证据仅说明识别异常低价，不能推出所有项目取消低价中标。", businessImpact: "critical",
    },
    {
      id: `${taskId}-c3`, taskId, eventTitle: "绿色园区", subject: "临港集团",
      text: "临港集团展示了绿色低碳园区建设与运营成果。", claimType: "fact",
      evidence: [{ sourceId: `${taskId}-s2`, quote: "展示绿色低碳园区建设与运营成果" }],
      verificationStatus: "supported", verificationScore: 94,
      verifierReason: "业主官网原文直接支持。", businessImpact: "medium",
    },
    {
      id: `${taskId}-c4`, taskId, eventTitle: "教育项目中标", subject: "本地施工企业",
      text: "本地施工企业通过报价差异实现了项目控盘。", claimType: "inference",
      evidence: [{ sourceId: `${taskId}-s3`, quote: "第一中标候选人为本地施工企业" }],
      verificationStatus: "insufficient", verificationScore: 8,
      verifierReason: "中标候选人信息不能证明控盘，且来源为单一聚合信息。", businessImpact: "critical",
    },
  ];
  const conclusions: Conclusion[] = [
    {
      id: `${taskId}-r1`, taskId,
      category: "政策变革 / 招投标", entityName: "上海市住建委",
      keyDynamic: "上海工程建设领域营商环境行动方案提出推广异常低价识别、暗标评审和智慧清标。",
      occurredAt: demoDate1, impact: "上海招投标正从单纯拼低价转向合理报价与履约约束，报价测算和技术标合规检查应前置。",
      score: 94, text: "上海工程建设领域营商环境行动方案提出推广异常低价识别、暗标评审和智慧清标。",
      claimIds: [`${taskId}-c1`], sourceIds: [`${taskId}-s1`],
    },
    {
      id: `${taskId}-r2`, taskId,
      category: "双碳 / 园区服务", entityName: "临港集团",
      keyDynamic: "临港集团展示零碳园区建设成果，并持续强化绿色低碳园区运营能力。",
      occurredAt: demoDate2, impact: "绿色园区方案可能成为后续招采的重要偏好，应强化低碳建造、能耗监测和绿色运维能力。",
      score: 88, text: "临港集团展示零碳园区建设成果，并持续强化绿色低碳园区运营能力。",
      claimIds: [`${taskId}-c3`], sourceIds: [`${taskId}-s2`],
    },
  ];
  return {
    sources,
    claims,
    summary: "已发现招投标监管与绿色园区两类有效信号；两条强推断因缺少直接证据被拦截。",
    conclusions,
  };
}

export async function runPipeline(taskId: string): Promise<void> {
  const task = getTask(taskId);
  if (!task) return;
  const input: CreateTaskInput = {
    question: task.question,
    entities: task.entities,
    dateFrom: task.dateFrom,
    dateTo: task.dateTo,
    eventTypes: task.eventTypes,
    demo: task.demo,
  };
  const demo = Boolean(task.demo || !hasLiveProviderKeys());
  const existingBundle = getBundle(taskId);

  try {
    updateTask(taskId, { error: "" });
    if (demo) {
      clearRunData(taskId);
      emit(taskId, "planning", 12, "演示模式：生成结构化检索计划", {
        kind: "search_plan",
        queries: task.entities.length > 0
          ? task.entities.flatMap((entity) => task.eventTypes.map((eventType) => `${entity} ${eventType} ${task.dateFrom || "近期"}`)).slice(0, 8)
          : [task.question],
        constraints: { entities: task.entities, eventTypes: task.eventTypes, dateFrom: task.dateFrom, dateTo: task.dateTo },
      });
      const data = demoData(taskId, task.dateFrom);
      data.claims = mergeIncrementalClaims(existingBundle?.claims || [], data.claims);
      insertSources(data.sources);
      emit(taskId, "searching", 35, "演示模式：读取政府、业主与聚合来源", {
        kind: "source_archive",
        sources: data.sources.map((source) => ({ title: source.title, url: source.url, domain: source.domain, tier: source.sourceTier, fetchStatus: source.fetchStatus })),
      });
      insertClaims(data.claims);
      emit(taskId, "extracting", 58, "将文档拆解为原子声明", {
        kind: "claims_extracted",
        claims: data.claims.map((claim) => ({ id: claim.id, text: claim.text, type: claim.claimType, evidenceCount: claim.evidence.length })),
      });
      emit(taskId, "verifying", 76, "独立审核器完成证据判定", {
        kind: "verification_results",
        decisions: data.claims.map((claim) => ({ id: claim.id, status: claim.verificationStatus, score: claim.verificationScore, reason: claim.verifierReason })),
      });
      replaceConclusions(taskId, data.conclusions);
      emit(taskId, "analyzing", 92, "将已审核声明归并为可交付市场动态", {
        kind: "analysis_output", summary: data.summary,
        conclusions: data.conclusions.map((item) => ({ id: item.id, keyDynamic: item.keyDynamic, impact: item.impact, score: item.score, claimIds: item.claimIds })),
      });
      const finalStatus: TaskStatus = data.claims.some(claimRequiresHumanReview) ? "awaiting_review" : "completed";
      updateTask(taskId, { status: finalStatus, progress: 100, summary: data.summary });
      addEvent({
        id: randomUUID(), taskId, stage: finalStatus,
        message: finalStatus === "awaiting_review" ? "高风险或低置信声明等待人工复核" : "市场动态已完成复核，可导出",
        createdAt: new Date().toISOString(),
      });
      return;
    }

    emit(taskId, "planning", 8, `${process.env.PLANNER_MODEL || "deepseek-v4-flash"} 正在拆分检索任务`);
    const initialQueries = await planSearchQueries(input);
    if (!initialQueries.length) throw new Error("未生成有效搜索式");
    
    const queriesUsed = [...initialQueries];
    emit(taskId, "planning", 12, `已生成 ${initialQueries.length} 条检索式`, {
      kind: "search_plan", queries: initialQueries,
      constraints: { entities: input.entities, eventTypes: input.eventTypes, dateFrom: input.dateFrom, dateTo: input.dateTo },
    });

    let currentQueriesToRun = [...initialQueries];
    let allSources: SourceDocument[] = [];
    let allClaims: Claim[] = [];
    
    const MAX_ROUNDS = 2;
    let finalSummary = "";
    let finalConclusions: Conclusion[] = [];

    for (let round = 1; round <= MAX_ROUNDS; round++) {
      const secondRound = round > 1;
      if (secondRound) {
        emit(taskId, "searching", 43, `对抗评估发现盲区，正在发起第 ${round} 轮补充检索`);
      }

      emit(taskId, "searching", secondRound ? 43 : 18, `博查正在执行 ${currentQueriesToRun.length} 条检索式 (第 ${round} 轮)`);
      const searchRuns = await runLimited(currentQueriesToRun, 4, searchBocha);
      const searchResults = uniqueSearchResults(searchRuns.flatMap((result) => result.status === "fulfilled" ? result.value : [])).slice(0, 30);
      
      if (searchResults.length > 0) {
        emit(taskId, "searching", secondRound ? 44 : 28, `博查返回 ${searchResults.length} 条去重结果 (第 ${round} 轮)`, {
          kind: "search_results",
          results: searchResults.map((result) => ({ title: result.title, url: result.url, snippet: result.snippet, publishedAt: result.publishedAt })),
        });

        emit(taskId, "searching", secondRound ? 45 : 35, `正在抓取 ${searchResults.length} 个原始网页`);
        const fetchRuns = await runLimited(searchResults, 5, (result) => fetchSource(taskId, result));
        const fetchedSources = fetchRuns.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
        
        if (fetchedSources.length > 0) {
          const existingByUrl = new Map((existingBundle?.sources || []).concat(allSources).map((source) => [source.url.replace(/[#?].*$/, "").replace(/\/$/, ""), source]));
          const sources = fetchedSources.map((source) => {
            const previous = existingByUrl.get(source.url.replace(/[#?].*$/, "").replace(/\/$/, ""));
            return previous ? { ...source, id: previous.id } : source;
          });
          insertSources(sources);
          allSources = allSources.concat(sources);
          
          emit(taskId, "searching", secondRound ? 48 : 42, `增量归档 ${sources.length} 个网页正文或摘要`, {
            kind: "source_archive",
            sources: sources.map((source) => ({ id: source.id, title: source.title, url: source.url, domain: source.domain, tier: source.sourceTier, fetchStatus: source.fetchStatus, contentHash: source.contentHash })),
          });

          emit(taskId, "extracting", secondRound ? 64 : 52, `${process.env.EXTRACTOR_MODEL || "deepseek-v4-flash"} 正在抽取原子声明与证据片段`);
          const extracted = mergeIncrementalClaims(
            (existingBundle?.claims || []).concat(allClaims),
            await extractClaims(taskId, input, sources, (completed, total) => {
              const progress = secondRound ? Math.min(68, 64 + Math.round((completed / total) * 4)) : Math.min(61, 52 + Math.round((completed / total) * 9));
              emit(taskId, "extracting", progress, `正在从正文中提取原子声明 (${completed}/${total})`);
            }),
          );

          if (extracted.length > 0) {
            insertClaims(extracted);
            emit(taskId, "extracting", secondRound ? 68 : 62, `抽取 ${extracted.length} 条原子声明`, {
              kind: "claims_extracted",
              claims: extracted.map((claim) => ({ id: claim.id, text: claim.text, type: claim.claimType, subject: claim.subject, evidenceCount: claim.evidence.length, evidence: claim.evidence })),
            });

            emit(taskId, "verifying", secondRound ? 70 : 70, `${process.env.VERIFIER_MODEL || "qwen3.7-plus"} 正在审核 ${extracted.length} 条声明`);
            const verified = await verifyClaims(extracted, getBundle(taskId)?.sources || allSources, input, (completed, total) => {
              const progress = Math.min(81, 70 + Math.round((completed / total) * 11));
              emit(taskId, "verifying", progress, `Qwen 正在核验证据活性 (${completed}/${total})`);
            });
            insertClaims(verified);
            allClaims = allClaims.concat(verified);
            emit(taskId, "verifying", 82, `独立审核完成 ${verified.length} 条逐句判断`, {
              kind: "verification_results",
              decisions: verified.map((claim) => ({ id: claim.id, status: claim.verificationStatus, score: claim.verificationScore, reason: claim.verifierReason })),
            });
          }
        }
      }

      const finalEligibleClaims = getBundle(taskId)?.claims || allClaims;
      if (finalEligibleClaims.length === 0) {
        throw new Error("未能获取任何可验证的研究证据");
      }

      emit(taskId, "analyzing", 83, `${process.env.ANALYSIS_MODEL || "deepseek-v4-pro"} 正在归并同类声明并生成市场动态`);
      const analysis = await analyze(taskId, input, finalEligibleClaims);
      finalSummary = analysis.summary;
      finalConclusions = analysis.conclusions;

      emit(taskId, "analyzing", 84, `启动对抗审核专家 (Critic) 对第 ${round} 轮结论进行评估...`);
      const criticResult = await evaluateAdversarialCritic(input.question, queriesUsed, finalEligibleClaims, finalConclusions);
      
      emit(taskId, "analyzing", 85, `对抗评估第 ${round} 轮完成 | 得分: ${criticResult.score} / 100`, {
        kind: "critic_evaluation",
        score: criticResult.score,
        gaps: criticResult.gaps,
        queries: criticResult.queries,
      });

      if (criticResult.score >= 90 || criticResult.queries.length === 0 || round === MAX_ROUNDS) {
        if (round === MAX_ROUNDS && criticResult.score < 90) {
          emit(taskId, "analyzing", 86, `对抗评估结束，虽未达到最佳评分，但已完成最大搜寻深度。最终得分: ${criticResult.score} 分`);
        } else {
          emit(taskId, "analyzing", 86, `对抗评估通过！得分: ${criticResult.score} 分。证据链已满足要求。`);
        }
        break;
      }

      const newQueries = criticResult.queries.filter(q => q && q.trim().length > 2 && !queriesUsed.includes(q.trim()));
      if (newQueries.length === 0) {
        emit(taskId, "analyzing", 86, `对抗评估：虽然需要改善，但未生成全新搜索式。`);
        break;
      }

      queriesUsed.push(...newQueries);
      currentQueriesToRun = newQueries;
      emit(taskId, "searching", 42, `已生成 ${newQueries.length} 条补充检索式`, {
        kind: "search_plan",
        queries: queriesUsed,
        supplementalQueries: newQueries,
        constraints: { entities: input.entities, eventTypes: input.eventTypes, dateFrom: input.dateFrom, dateTo: input.dateTo },
      });
    }

    replaceConclusions(taskId, finalConclusions);
    emit(taskId, "analyzing", 98, `归并生成 ${finalConclusions.length} 条市场动态并完成评分排序`, {
      kind: "analysis_output", summary: finalSummary,
      conclusions: finalConclusions.map((item) => ({ id: item.id, keyDynamic: item.keyDynamic, impact: item.impact, score: item.score, claimIds: item.claimIds })),
    });
    const completedClaims = getBundle(taskId)?.claims || allClaims;
    const finalStatus: TaskStatus = completedClaims.some(claimRequiresHumanReview) ? "awaiting_review" : "completed";
    updateTask(taskId, { status: finalStatus, progress: 100, summary: finalSummary });
    addEvent({
      id: randomUUID(), taskId, stage: finalStatus,
      message: finalStatus === "awaiting_review"
        ? "归并已完成，高风险或低置信声明等待人工复核"
        : "市场动态已完成复核，可删除不需要的条目后导出",
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "未知错误";
    updateTask(taskId, { status: "failed", progress: 100, error: message });
    addEvent({ id: randomUUID(), taskId, stage: "failed", message, createdAt: new Date().toISOString() });
  }
}

export async function regenerateAnalysis(taskId: string): Promise<void> {
  const bundle = getBundle(taskId);
  if (!bundle) throw new Error("任务不存在");
  const input: CreateTaskInput = {
    question: bundle.task.question,
    entities: bundle.task.entities,
    dateFrom: bundle.task.dateFrom,
    dateTo: bundle.task.dateTo,
    eventTypes: bundle.task.eventTypes,
    demo: bundle.task.demo,
  };
  const demo = bundle.runtime.demo;
  updateTask(taskId, { error: "" });
  emit(taskId, "analyzing", 88, "根据当前证据重新归并并评分市场动态");
  if (demo) {
    const data = demoData(taskId, bundle.task.dateFrom);
    const eligibleIds = new Set(bundle.claims.filter((claim) => isClaimEligibleForAnalysis(claim, input)).map((claim) => claim.id));
    const conclusions = data.conclusions.filter((item) => item.claimIds.every((id) => eligibleIds.has(id)));
    replaceConclusions(taskId, conclusions);
    const finalStatus: TaskStatus = bundle.claims.some(claimRequiresHumanReview) ? "awaiting_review" : "completed";
    updateTask(taskId, { status: finalStatus, progress: 100, summary: data.summary });
    return;
  }
  const analysis = await analyze(taskId, input, bundle.claims);
  replaceConclusions(taskId, analysis.conclusions);
  emit(taskId, "analyzing", 95, `重新归并生成 ${analysis.conclusions.length} 条市场动态`, {
    kind: "analysis_output", summary: analysis.summary,
    conclusions: analysis.conclusions.map((item) => ({ id: item.id, keyDynamic: item.keyDynamic, impact: item.impact, score: item.score, claimIds: item.claimIds })),
  });
  const refreshedClaims = getBundle(taskId)?.claims || bundle.claims;
  const finalStatus: TaskStatus = refreshedClaims.some(claimRequiresHumanReview) ? "awaiting_review" : "completed";
  updateTask(taskId, { status: finalStatus, progress: 100, summary: analysis.summary });
  addEvent({
    id: randomUUID(), taskId, stage: finalStatus,
    message: finalStatus === "awaiting_review" ? "结论已更新，仍有声明等待人工复核" : "人工复核已完成，结论已重新归并",
    createdAt: new Date().toISOString(),
  });
}
