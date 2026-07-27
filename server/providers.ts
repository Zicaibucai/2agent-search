import "./env.js";
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import * as cheerio from "cheerio";
import type { Claim, Conclusion, CreateTaskInput, SourceDocument } from "./types.js";
import { getSetting, getCombinedPrompt, getHistoricalContext } from "./db.js";
import { isEvidenceQuoteInSource } from "./logic.js";

const DEEPSEEK_BASE_URL = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com";
const DASHSCOPE_BASE_URL = process.env.DASHSCOPE_BASE_URL || "https://dashscope.aliyuncs.com/compatible-mode/v1";
const BOCHA_BASE_URL = process.env.BOCHA_BASE_URL || "https://api.bochaai.com/v1";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

class NonRetryableProviderError extends Error {}

const providerQueues = new Map<string, Promise<void>>();
const providerLastRun = new Map<string, number>();

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function scheduled<T>(key: string, minimumGapMs: number, work: () => Promise<T>): Promise<T> {
  const previous = providerQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  providerQueues.set(key, previous.catch(() => undefined).then(() => turn));
  await previous.catch(() => undefined);
  const remaining = minimumGapMs - (Date.now() - (providerLastRun.get(key) ?? 0));
  if (remaining > 0) await wait(remaining);
  try {
    providerLastRun.set(key, Date.now());
    return await work();
  } finally {
    release();
  }
}

function retryDelay(attempt: number, retryAfter?: string | null): number {
  const headerSeconds = retryAfter ? Number(retryAfter) : NaN;
  if (Number.isFinite(headerSeconds)) return Math.max(500, headerSeconds * 1_000);
  return Math.min(12_000, 700 * 2 ** attempt) + Math.floor(Math.random() * 350);
}

function stripCodeFence(value: string): string {
  return value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
}

export function parseModelJson<T>(value: string): T {
  const cleaned = stripCodeFence(value);
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = Math.min(...[cleaned.indexOf("{"), cleaned.indexOf("[")].filter((index) => index >= 0));
    const objectEnd = cleaned.lastIndexOf("}");
    const arrayEnd = cleaned.lastIndexOf("]");
    const end = Math.max(objectEnd, arrayEnd);
    if (Number.isFinite(start) && start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as T;
    }
    throw new Error("模型没有返回可解析的JSON");
  }
}

async function chatCompletion(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  options: Record<string, unknown> = {},
): Promise<string> {
  return scheduled(`chat:${baseUrl}`, 350, async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages, response_format: { type: "json_object" }, stream: false, ...options }),
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok) {
          const detail = await response.text();
          const error = new Error(`模型调用失败 ${response.status}: ${detail.slice(0, 500)}`);
          if ((response.status === 429 || response.status >= 500) && attempt < 3) {
            lastError = error;
            await wait(retryDelay(attempt, response.headers.get("retry-after")));
            continue;
          }
          throw new NonRetryableProviderError(error.message);
        }
        const data = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
        const content = data.choices?.[0]?.message?.content;
        if (!content) throw new Error("模型返回内容为空");
        return content;
      } catch (error) {
        if (error instanceof NonRetryableProviderError) throw error;
        lastError = error;
        if (attempt >= 3) break;
        await wait(retryDelay(attempt));
      }
    }
    throw lastError instanceof Error ? lastError : new Error("模型调用重试失败");
  });
}

export async function deepSeekJson<T>(
  model: string,
  system: string,
  payload: unknown,
): Promise<T> {
  const apiKey = getSetting("key_deepseek") || process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("缺少 DEEPSEEK_API_KEY");
  const content = await chatCompletion(DEEPSEEK_BASE_URL, apiKey, model, [
    { role: "system", content: system },
    { role: "user", content: JSON.stringify(payload) },
  ]);
  return parseModelJson<T>(content);
}

export async function qwenJson<T>(system: string, payload: unknown): Promise<T> {
  const apiKey = getSetting("key_dashscope") || process.env.DASHSCOPE_API_KEY;
  if (!apiKey) throw new Error("缺少 DASHSCOPE_API_KEY");
  const model = process.env.VERIFIER_MODEL || "qwen3.7-plus";
  const content = await chatCompletion(DASHSCOPE_BASE_URL, apiKey, model, [
    { role: "system", content: system },
    { role: "user", content: JSON.stringify(payload) },
  ], { enable_thinking: false, max_tokens: 4_000 });
  return parseModelJson<T>(content);
}

export async function planSearchQueries(input: CreateTaskInput): Promise<string[]> {
  const model = process.env.PLANNER_MODEL || "deepseek-v4-flash";
  const basePrompt = getCombinedPrompt("prompt_planning");
  const historyText = getHistoricalContext();
  const dateConstraints = input.dateFrom && input.dateTo
    ? `\n\n【重要检索时间约束】：本次任务的时间约束范围是 ${input.dateFrom} 到 ${input.dateTo}。生成的检索式必须高度关联此日期区间（例如在搜索词中添加该日期或年份），不要检索此前（如上半年或更早）的旧数据。`
    : "";
  const prompt = `${basePrompt}${dateConstraints}\n\n${historyText}`;
  const result = await deepSeekJson<{ queries: string[] }>(model, prompt, input);
  const queries = Array.isArray(result.queries) ? result.queries : [];
  return [...new Set(queries.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))].slice(0, 12);
}

export interface CriticResult {
  score: number;
  gaps: string;
  queries: string[];
}

export async function evaluateAdversarialCritic(
  question: string,
  queriesUsed: string[],
  claims: Claim[],
  conclusions: Conclusion[],
): Promise<CriticResult> {
  const model = process.env.ANALYSIS_MODEL || "deepseek-v4-pro";
  const criticPrompt = `你是中建八局市场部的高级建筑情报对抗评估专家（Adversarial Critic）。
你的目标是客观、严苛地审查当前生成的研究报告，找出与用户原始问题之间的差距，识别信息盲区、未验证的猜测或冲突。

请评估：
1. 用户的核心关注点（特定的建筑单位、时间区间、特定的事件类型）是否在当前结论中得到了充分解答？
2. 当前获取的证据中，是否有遗漏的重大中标、资质变动、处罚、招投标等关键事实？
3. 如果需要查漏补缺，最关键的、目前尚未检索覆盖的具体搜索式有哪些？

请只返回JSON对象，严格格式为：
{"score": 85, "gaps": "未找到上海建工在6月份关于临港新片区的中标记录...", "queries": ["上海建工 临港 中标 2026-06"]}
若质量完全达标或没有补充检索的必要，queries数组应为空。`;

  const payload = {
    originalQuestion: question,
    queriesUsed,
    extractedClaimsSummary: claims.map(c => `- ${c.subject} (${c.occurredAt || "未知"}): ${c.text} [状态: ${c.verificationStatus}]`),
    currentConclusionsDraft: conclusions.map(c => `- ${c.entityName} / ${c.category}: ${c.keyDynamic} (评分: ${c.score})\n  影响: ${c.impact}`),
  };

  try {
    const result = await deepSeekJson<CriticResult>(model, criticPrompt, payload);
    return {
      score: Math.max(0, Math.min(100, Math.round(Number(result.score) || 0))),
      gaps: typeof result.gaps === "string" ? result.gaps : "未提供具体差距说明。",
      queries: Array.isArray(result.queries)
        ? [...new Set(result.queries.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))].slice(0, 8)
        : [],
    };
  } catch (err) {
    console.error("Adversarial critic failed:", err);
    return {
      score: 80,
      gaps: "评估器调用失败，跳过补充检索。",
      queries: [],
    };
  }
}

export async function searchBocha(query: string): Promise<SearchResult[]> {
  const apiKey = getSetting("key_bocha") || process.env.BOCHA_API_KEY;
  if (!apiKey) throw new Error("缺少 BOCHA_API_KEY");
  const data = await scheduled("bocha", 450, async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const response = await fetch(`${BOCHA_BASE_URL.replace(/\/$/, "")}/web-search`, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ query, freshness: "noLimit", summary: false, count: 10 }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
          const detail = await response.text();
          const error = new Error(`博查搜索失败 ${response.status}: ${detail.slice(0, 400)}`);
          if ((response.status === 429 || response.status >= 500) && attempt < 3) {
            lastError = error; await wait(retryDelay(attempt, response.headers.get("retry-after"))); continue;
          }
          throw new NonRetryableProviderError(error.message);
        }
        return await response.json() as Record<string, unknown>;
      } catch (error) {
        if (error instanceof NonRetryableProviderError) throw error;
        lastError = error;
        if (attempt >= 3) break;
        await wait(retryDelay(attempt));
      }
    }
    throw lastError instanceof Error ? lastError : new Error("博查搜索重试失败");
  });
  const root = (data.data ?? data) as Record<string, unknown>;
  const webPages = (root.webPages ?? root.webpages ?? {}) as Record<string, unknown>;
  const raw = (webPages.value ?? root.results ?? []) as Array<Record<string, unknown>>;
  return raw
    .map((item) => ({
      title: String(item.name ?? item.title ?? "未命名来源"),
      url: String(item.url ?? ""),
      snippet: String(item.snippet ?? item.summary ?? ""),
      publishedAt: item.datePublished || item.dateLastCrawled
        ? String(item.datePublished ?? item.dateLastCrawled)
        : undefined,
    }))
    .filter((item) => /^https?:\/\//.test(item.url));
}

export function isPrivateIp(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".local")) return true;
  if (!isIP(hostname)) return false;
  return /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1$|fc|fd|fe80)/i.test(hostname);
}

// 手动跟随重定向，每一跳都重新校验协议与目标地址，防止 302 跳到内网。
const MAX_REDIRECTS = 5;

async function fetchChecked(url: string, init: RequestInit, redirectCount = 0): Promise<Response> {
  const target = new URL(url);
  if (!/^https?:$/.test(target.protocol) || isPrivateIp(target.hostname)) {
    throw new Error(`拒绝抓取不安全地址: ${url}`);
  }
  const response = await fetch(target, { ...init, redirect: "manual" });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error(`重定向缺少目标地址: ${url}`);
    if (redirectCount >= MAX_REDIRECTS) throw new Error(`重定向次数超过上限: ${url}`);
    return fetchChecked(new URL(location, target).toString(), init, redirectCount + 1);
  }
  return response;
}

function sourceTier(domain: string): SourceDocument["sourceTier"] {
  if (domain.endsWith(".gov.cn") || domain.includes("ggzy") || domain.includes("zjw.")) return "A";
  if (domain.includes("cscec.com") || domain.includes("shlingang.com") || domain.includes("sse.com.cn")) return "B";
  if (domain.includes("jfdaily.com") || domain.includes("cnstock.com") || domain.includes("people.com.cn") || domain.includes("xinhuanet.com")) return "C";
  return "D";
}

function cleanHtml(html: string): string {
  const $ = cheerio.load(html);
  $("script,style,noscript,svg,nav,footer,header,form,aside").remove();
  const text = $("main,article").first().text() || $("body").text();
  return text.replace(/\s+/g, " ").trim().slice(0, 120_000);
}

export async function fetchSource(taskId: string, result: SearchResult): Promise<SourceDocument> {
  const url = new URL(result.url);

  let content = "";
  let status: SourceDocument["fetchStatus"] = "failed";
  try {
    const response = await fetchChecked(result.url, {
      headers: {
        "User-Agent": "ZhuxunResearchBot/0.1 (+internal-market-research)",
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
      },
      signal: AbortSignal.timeout(20_000),
    });
    const contentType = response.headers.get("content-type") || "";
    if (response.ok && (contentType.includes("text/html") || contentType.includes("text/plain"))) {
      const raw = await response.text();
      content = contentType.includes("text/html") ? cleanHtml(raw) : raw.replace(/\s+/g, " ").slice(0, 120_000);
      status = content.length > 100 ? "fetched" : "snippet_only";
    }
  } catch {
    status = "failed";
  }

  if (!content) {
    content = result.snippet;
    status = result.snippet ? "snippet_only" : "failed";
  }

  const domain = url.hostname.replace(/^www\./, "");
  return {
    id: randomUUID(),
    taskId,
    title: result.title,
    url: result.url,
    domain,
    publishedAt: result.publishedAt,
    retrievedAt: new Date().toISOString(),
    sourceTier: sourceTier(domain),
    sourceType: domain.endsWith(".gov.cn") ? "政府/监管" : "网页",
    snippet: result.snippet,
    content,
    contentHash: createHash("sha256").update(content).digest("hex"),
    fetchStatus: status,
  };
}

export async function extractClaims(
  taskId: string,
  input: CreateTaskInput,
  sources: SourceDocument[],
  onBatchComplete?: (completed: number, total: number) => void,
): Promise<Claim[]> {
  const model = process.env.EXTRACTOR_MODEL || "deepseek-v4-flash";
  type ExtractedClaim = {
    eventTitle?: string;
    subject?: string;
    text: string;
    claimType?: Claim["claimType"];
    occurredAt?: string;
    evidence?: Array<{ sourceId?: string; source_id?: string; quote?: string }> | { sourceId?: string; source_id?: string; quote?: string };
    sourceId?: string;
    quote?: string;
    businessImpact?: Claim["businessImpact"];
  };

  const segments = sources.flatMap((source) => {
    const content = source.content || source.snippet;
    const chunks: Array<{ source: SourceDocument; content: string; part: number; total: number }> = [];
    const chunkSize = 6_000;
    const overlap = 500;
    const total = Math.max(1, Math.ceil(Math.max(0, content.length - overlap) / (chunkSize - overlap)));
    for (let start = 0, part = 1; start < content.length; start += chunkSize - overlap, part += 1) {
      chunks.push({ source, content: content.slice(start, start + chunkSize), part, total });
    }
    return chunks.length ? chunks : [{ source, content: "", part: 1, total: 1 }];
  });

  const batches: Array<typeof segments> = [];
  for (let offset = 0; offset < segments.length; offset += 5) {
    batches.push(segments.slice(offset, offset + 5));
  }

  let completed = 0;
  const promises = batches.map(async (batch) => {
    try {
      const batchKeyToSource = new Map(batch.map((segment, index) => [`S${index + 1}`, segment.source]));
      const documents = batch.map((segment, index) => ({
        sourceId: `S${index + 1}`,
        title: segment.total > 1 ? `${segment.source.title}（第${segment.part}/${segment.total}段）` : segment.source.title,
        url: segment.source.url,
        sourceTier: segment.source.sourceTier,
        content: segment.content,
      }));
      const basePrompt = getCombinedPrompt("prompt_extraction");
      const dateConstraints = input.dateFrom && input.dateTo
        ? `\n\n【最优先级指令 - 强时间约束】：\n1. 必须保证所抽取的所有事件实际发生时间完全在 ${input.dateFrom} 到 ${input.dateTo} 之间。\n2. 严禁抽取累计时间段（如：2026年上半年、1-6月、第一季度、年中、报告期内）的汇总数据、统计数据、财报总结、累计中标额。即使这些数据是今天刚披露/发表的，也绝对不要抽取！\n3. 只提取在该指定日期内当天实际发生的单个分立事件（例如：今天新中标了某工程项目、今天新签署了合作协议、今天召开了某会议等）。任何包含“上半年”、“季度”、“累计”、“报告期内”等字样的汇总事实一律予以忽略！`
        : "";
      const prompt = `${basePrompt}${dateConstraints}`;
      const result = await deepSeekJson<{
        claims: Array<{
          eventTitle: string;
          subject: string;
          text: string;
          claimType: Claim["claimType"];
          occurredAt?: string;
          evidence: Claim["evidence"];
          businessImpact: Claim["businessImpact"];
        }>;
      }>(
        model,
        prompt,
        { task: input, documents },
      );
      const claims = Array.isArray(result.claims) ? result.claims as ExtractedClaim[] : [];
      const batchExtracted: Claim[] = [];
      for (const item of claims) {
        if (!item || typeof item.text !== "string" || !item.text.trim()) continue;
        const rawEvidence = Array.isArray(item.evidence)
          ? item.evidence
          : item.evidence ? [item.evidence] : item.sourceId ? [{ sourceId: item.sourceId, quote: item.quote }] : [];
        const evidence = rawEvidence.flatMap((entry) => {
          const source = batchKeyToSource.get(entry.sourceId || entry.source_id || "");
          return source && typeof entry.quote === "string" && isEvidenceQuoteInSource(entry.quote, source)
            ? [{ sourceId: source.id, quote: entry.quote.trim() }]
            : [];
        });
        batchExtracted.push({
          id: randomUUID(),
          taskId,
          eventTitle: item.eventTitle || "未分类动态",
          subject: item.subject || "未知主体",
          text: item.text.trim(),
          claimType: (["fact", "inference", "prediction", "recommendation"] as const).includes(item.claimType as Claim["claimType"])
            ? item.claimType as Claim["claimType"]
            : "fact",
          occurredAt: item.occurredAt,
          evidence,
          verificationStatus: "pending",
          verificationScore: 0,
          verifierReason: "等待独立审核",
          businessImpact: (["low", "medium", "high", "critical"] as const).includes(item.businessImpact as Claim["businessImpact"])
            ? item.businessImpact as Claim["businessImpact"]
            : "medium",
        });
      }
      return batchExtracted;
    } finally {
      completed += 1;
      onBatchComplete?.(completed, batches.length);
    }
  });

  const results = await Promise.all(promises);
  const extracted = results.flat();

  const seen = new Set<string>();
  return extracted.filter((claim) => {
    const key = claim.text.replace(/\s+/g, "");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 120);
}
