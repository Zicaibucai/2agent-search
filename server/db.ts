import "./env.js";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  Claim,
  Conclusion,
  CreateTaskInput,
  ResearchTask,
  SourceDocument,
  TaskBundle,
  TaskEvent,
  TaskStatus,
} from "./types.js";

const dbPath = resolve(process.env.ZHUXUN_DB_PATH || resolve(process.cwd(), "data/zhuxun.db"));
mkdirSync(dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    question TEXT NOT NULL,
    entities_json TEXT NOT NULL,
    date_from TEXT,
    date_to TEXT,
    event_types_json TEXT NOT NULL,
    demo INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    progress INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT '',
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    domain TEXT NOT NULL,
    published_at TEXT,
    retrieved_at TEXT NOT NULL,
    source_tier TEXT NOT NULL,
    source_type TEXT NOT NULL,
    snippet TEXT NOT NULL,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    fetch_status TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    event_title TEXT NOT NULL,
    subject TEXT NOT NULL,
    text TEXT NOT NULL,
    claim_type TEXT NOT NULL,
    occurred_at TEXT,
    evidence_json TEXT NOT NULL,
    verification_status TEXT NOT NULL,
    verification_score REAL NOT NULL,
    verifier_reason TEXT NOT NULL,
    business_impact TEXT NOT NULL,
    human_decision TEXT,
    human_note TEXT,
    corrected_text TEXT
  );

  CREATE TABLE IF NOT EXISTS conclusions (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    category TEXT NOT NULL DEFAULT '',
    entity_name TEXT NOT NULL DEFAULT '',
    key_dynamic TEXT NOT NULL DEFAULT '',
    occurred_at TEXT,
    impact TEXT NOT NULL DEFAULT '',
    score REAL NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    claim_ids_json TEXT NOT NULL,
    source_ids_json TEXT NOT NULL DEFAULT '[]',
    risk_level TEXT NOT NULL DEFAULT 'low',
    review_required INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS task_events (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    stage TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sources_task ON sources(task_id);
  CREATE INDEX IF NOT EXISTS idx_claims_task ON claims(task_id);
  CREATE INDEX IF NOT EXISTS idx_conclusions_task ON conclusions(task_id);
  CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, created_at);
`);

const eventColumns = db.prepare("PRAGMA table_info(task_events)").all() as Array<{ name: string }>;
if (!eventColumns.some((column) => column.name === "details_json")) {
  db.exec("ALTER TABLE task_events ADD COLUMN details_json TEXT");
}

const conclusionColumns = new Set((db.prepare("PRAGMA table_info(conclusions)").all() as Array<{ name: string }>).map((column) => column.name));
const conclusionMigrations = [
  ["category", "TEXT NOT NULL DEFAULT ''"],
  ["entity_name", "TEXT NOT NULL DEFAULT ''"],
  ["key_dynamic", "TEXT NOT NULL DEFAULT ''"],
  ["occurred_at", "TEXT"],
  ["impact", "TEXT NOT NULL DEFAULT ''"],
  ["score", "REAL NOT NULL DEFAULT 0"],
  ["source_ids_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["human_edited", "INTEGER NOT NULL DEFAULT 0"],
] as const;
for (const [name, definition] of conclusionMigrations) {
  if (!conclusionColumns.has(name)) db.exec(`ALTER TABLE conclusions ADD COLUMN ${name} ${definition}`);
}

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

const defaultPrompts = {
  prompt_planning_fixed: `你是中国建筑市场情报检索规划器。把任务拆成互补、低重叠的中文搜索式。
只返回JSON：{"queries":["..."]}`,
  prompt_planning_editable: `优先覆盖：政府网站、公共资源交易平台、业主官网、竞争对手官网、权威媒体。
每条搜索式必须包含单位或主题、时间范围和事件类型之一。最多12条。`,

  prompt_extraction_fixed: `你是建筑 market 情报抽取器。只能从提供的文档中抽取信息，不得使用模型记忆补充。
每条声明的evidence必须是数组，每个元素必须带文档提供的短编号sourceId（例如S1）和逐字原文quote。
只返回JSON对象，严格格式为：
{"claims":[{"eventTitle":"事件标题","subject":"主体","text":"原子声明","claimType":"fact|inference|prediction|recommendation","occurredAt":"YYYY-MM-DD","evidence":[{"sourceId":"S1","quote":"逐字原文"}],"businessImpact":"low|medium|high|critical"}]}。`,
  prompt_extraction_editable: `把复合句拆成最小可验证原子声明；事实、推断、预测、建议必须分开。
若没有明确证据，不要生成该声明。日期统一为YYYY-MM-DD，未知可省略。`,

  prompt_verification_fixed: `你是独立事实审核器。只比较原子声明与给定证据，不使用外部记忆，不评价文风。
标签只能是supported、partial、contradicted、insufficient。
只返回JSON对象：{"decisions":[{"claimId":"...","status":"...","score":0,"reason":"..."}]}`,
  prompt_verification_editable: `supported要求证据直接支持主体、动作、时间、金额等关键限定；主题相关但未直接证明只能partial或insufficient。
score为0到100的审核排序分，不代表客观正确概率。`,

  prompt_analysis_fixed: `你是中建八局市场部的高级情报编辑。把零散的已审核原子声明归并成可直接写入月度动态Excel的有序条目。
每条结果必须引用至少一个claimId，只能使用输入中的编号。
只返回JSON对象，严格格式为：{"summary":"...","conclusions":[{"category":"...","entityName":"...","keyDynamic":"...","occurredAt":"YYYY-MM-DD","impact":"...","score":90,"claimIds":["C1","C2"]}]}。`,
  prompt_analysis_editable: `规则：
1. 同一主体、同一底层事件的声明必须合并；不同事件不得强行合并。
2. keyDynamic是完整、客观、可独立阅读的一句话，可用分号串联同一事件的规模、金额、节点等事实；不得逐条罗列声明。
3. impact是面向中建八局市场营销的一句话判断，明确机会、竞争影响或后续动作，不得引入输入之外的新事实。
4. score为0-100整数：证据可靠性40分、与用户问题相关性25分、时效性15分、营销可行动性20分。证据不足或仅部分支持应扣分。
5. category使用简洁业务分类，例如“重大中标 / 房建”“政策变革 / 招投标”“双碳 / 园区服务”。
6. entityName填写单位或业主名称；occurredAt优先YYYY-MM-DD，只有月份时可写YYYY年M月。
7. 不得使用“控盘、垄断、必然、排他”等无直接证据的强词。最多输出30条，按score从高到低。`
};

const checkStmt = db.prepare("SELECT count(*) as count FROM settings WHERE key = ?");
const insertStmt = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");

for (const [key, value] of Object.entries(defaultPrompts)) {
  const row = checkStmt.get(key) as { count: number };
  if (row.count === 0) {
    insertStmt.run(key, value);
  }
}

type Row = Record<string, unknown>;

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function rowToTask(row: Row): ResearchTask {
  return {
    id: String(row.id),
    question: String(row.question),
    entities: parseJson<string[]>(row.entities_json, []),
    dateFrom: row.date_from ? String(row.date_from) : undefined,
    dateTo: row.date_to ? String(row.date_to) : undefined,
    eventTypes: parseJson<string[]>(row.event_types_json, []),
    demo: Boolean(row.demo),
    status: String(row.status) as TaskStatus,
    progress: Number(row.progress),
    summary: String(row.summary ?? ""),
    error: row.error ? String(row.error) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToSource(row: Row): SourceDocument {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    title: String(row.title),
    url: String(row.url),
    domain: String(row.domain),
    publishedAt: row.published_at ? String(row.published_at) : undefined,
    retrievedAt: String(row.retrieved_at),
    sourceTier: String(row.source_tier) as SourceDocument["sourceTier"],
    sourceType: String(row.source_type),
    snippet: String(row.snippet),
    content: String(row.content),
    contentHash: String(row.content_hash),
    fetchStatus: String(row.fetch_status) as SourceDocument["fetchStatus"],
  };
}

function rowToClaim(row: Row): Claim {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    eventTitle: String(row.event_title),
    subject: String(row.subject),
    text: String(row.text),
    claimType: String(row.claim_type) as Claim["claimType"],
    occurredAt: row.occurred_at ? String(row.occurred_at) : undefined,
    evidence: parseJson<Claim["evidence"]>(row.evidence_json, []),
    verificationStatus: String(row.verification_status) as Claim["verificationStatus"],
    verificationScore: Number(row.verification_score),
    verifierReason: String(row.verifier_reason),
    businessImpact: String(row.business_impact) as Claim["businessImpact"],
    humanDecision: row.human_decision ? String(row.human_decision) as Claim["humanDecision"] : undefined,
    humanNote: row.human_note ? String(row.human_note) : undefined,
    correctedText: row.corrected_text ? String(row.corrected_text) : undefined,
  };
}

function rowToConclusion(row: Row): Conclusion {
  const keyDynamic = String(row.key_dynamic || row.text || "");
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    category: String(row.category || "市场动态"),
    entityName: String(row.entity_name || "未识别主体"),
    keyDynamic,
    occurredAt: row.occurred_at ? String(row.occurred_at) : undefined,
    impact: String(row.impact || row.text || ""),
    score: Number(row.score || 0),
    text: keyDynamic,
    claimIds: parseJson<string[]>(row.claim_ids_json, []),
    sourceIds: parseJson<string[]>(row.source_ids_json, []),
    humanEdited: Boolean(row.human_edited),
  };
}

export function createTask(id: string, input: CreateTaskInput): ResearchTask {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO tasks (
      id, question, entities_json, date_from, date_to, event_types_json, demo,
      status, progress, summary, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, '', ?, ?)
  `).run(
    id,
    input.question,
    JSON.stringify(input.entities),
    input.dateFrom ?? null,
    input.dateTo ?? null,
    JSON.stringify(input.eventTypes),
    input.demo ? 1 : 0,
    now,
    now,
  );
  return getTask(id)!;
}

export function getTask(id: string): ResearchTask | undefined {
  const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
  return row ? rowToTask(row) : undefined;
}

export function getClaim(id: string): Claim | undefined {
  const row = db.prepare("SELECT * FROM claims WHERE id = ?").get(id) as Row | undefined;
  return row ? rowToClaim(row) : undefined;
}

export function listTasks(): ResearchTask[] {
  const rows = db.prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT 50").all() as Row[];
  return rows.map(rowToTask);
}

export function updateTask(
  id: string,
  patch: Partial<Pick<ResearchTask, "status" | "progress" | "summary" | "error">>,
): void {
  const current = getTask(id);
  if (!current) return;
  db.prepare(`
    UPDATE tasks SET status = ?, progress = ?, summary = ?, error = ?, updated_at = ? WHERE id = ?
  `).run(
    patch.status ?? current.status,
    patch.progress ?? current.progress,
    patch.summary ?? current.summary,
    patch.error ?? current.error ?? null,
    new Date().toISOString(),
    id,
  );
}

export function failInterruptedTasks(): string[] {
  const activeStatuses = ["queued", "planning", "searching", "extracting", "verifying", "analyzing"];
  const placeholders = activeStatuses.map(() => "?").join(",");
  const rows = db.prepare(`SELECT id FROM tasks WHERE status IN (${placeholders})`).all(...activeStatuses) as Row[];
  if (!rows.length) return [];
  const now = new Date().toISOString();
  const message = "服务进程曾中断，任务已安全停止；可点击“补充搜索”重新执行。";
  db.prepare(`UPDATE tasks SET status = 'failed', progress = 100, error = ?, updated_at = ? WHERE status IN (${placeholders})`)
    .run(message, now, ...activeStatuses);
  return rows.map((row) => String(row.id));
}

export function addEvent(event: TaskEvent): void {
  db.prepare(`
    INSERT INTO task_events (id, task_id, stage, message, created_at, details_json) VALUES (?, ?, ?, ?, ?, ?)
  `).run(event.id, event.taskId, event.stage, event.message, event.createdAt, event.details ? JSON.stringify(event.details) : null);
}

export function clearRunData(taskId: string): void {
  db.prepare("DELETE FROM conclusions WHERE task_id = ?").run(taskId);
  db.prepare("DELETE FROM claims WHERE task_id = ?").run(taskId);
  db.prepare("DELETE FROM sources WHERE task_id = ?").run(taskId);
}

export function replaceConclusions(taskId: string, conclusions: Conclusion[]): void {
  const insert = db.prepare(`
    INSERT INTO conclusions (
      id, task_id, category, entity_name, key_dynamic, occurred_at, impact, score,
      text, claim_ids_json, source_ids_json, risk_level, review_required
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'low', 0)
  `);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM conclusions WHERE task_id = ?").run(taskId);
    for (const item of conclusions) {
      insert.run(
        item.id, taskId, item.category, item.entityName, item.keyDynamic,
        item.occurredAt ?? null, item.impact, item.score, item.text,
        JSON.stringify(item.claimIds), JSON.stringify(item.sourceIds),
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function deleteConclusion(id: string): boolean {
  return Number(db.prepare("DELETE FROM conclusions WHERE id = ?").run(id).changes) > 0;
}

export function insertSources(sources: SourceDocument[]): void {
  const insert = db.prepare(`
    INSERT OR REPLACE INTO sources (
      id, task_id, title, url, domain, published_at, retrieved_at, source_tier,
      source_type, snippet, content, content_hash, fetch_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const source of sources) {
    insert.run(
      source.id, source.taskId, source.title, source.url, source.domain,
      source.publishedAt ?? null, source.retrievedAt, source.sourceTier, source.sourceType,
      source.snippet, source.content, source.contentHash, source.fetchStatus,
    );
  }
}

export function insertClaims(claims: Claim[]): void {
  const insert = db.prepare(`
    INSERT OR REPLACE INTO claims (
      id, task_id, event_title, subject, text, claim_type, occurred_at, evidence_json,
      verification_status, verification_score, verifier_reason, business_impact,
      human_decision, human_note, corrected_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const claim of claims) {
    insert.run(
      claim.id, claim.taskId, claim.eventTitle, claim.subject, claim.text, claim.claimType,
      claim.occurredAt ?? null, JSON.stringify(claim.evidence), claim.verificationStatus,
      claim.verificationScore, claim.verifierReason, claim.businessImpact,
      claim.humanDecision ?? null, claim.humanNote ?? null, claim.correctedText ?? null,
    );
  }
}

export function updateClaimReview(
  id: string,
  decision: NonNullable<Claim["humanDecision"]>,
  note?: string,
  correctedText?: string,
): Claim | undefined {
  db.prepare(`
    UPDATE claims SET human_decision = ?, human_note = ?, corrected_text = ? WHERE id = ?
  `).run(decision, note ?? null, correctedText ?? null, id);
  const row = db.prepare("SELECT * FROM claims WHERE id = ?").get(id) as Row | undefined;
  return row ? rowToClaim(row) : undefined;
}

export function getBundle(taskId: string): TaskBundle | undefined {
  const task = getTask(taskId);
  if (!task) return undefined;
  const sources = (db.prepare("SELECT * FROM sources WHERE task_id = ? ORDER BY source_tier, title").all(taskId) as Row[]).map(rowToSource);
  const claims = (db.prepare("SELECT * FROM claims WHERE task_id = ? ORDER BY business_impact DESC, verification_score DESC").all(taskId) as Row[]).map(rowToClaim);
  const conclusions = (db.prepare("SELECT * FROM conclusions WHERE task_id = ? ORDER BY score DESC, rowid").all(taskId) as Row[]).map(rowToConclusion);
  const events = (db.prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at").all(taskId) as Row[]).map((row) => ({
    id: String(row.id),
    taskId: String(row.task_id),
    stage: String(row.stage) as TaskStatus,
    message: String(row.message),
    createdAt: String(row.created_at),
    details: parseJson<Record<string, unknown> | undefined>(row.details_json, undefined),
  }));

  return {
    task,
    sources,
    claims,
    conclusions,
    events,
    runtime: {
      demo: Boolean(task.demo || !hasLiveProviderKeys()),
      search: "博查 Web Search",
      planner: process.env.PLANNER_MODEL || "deepseek-v4-flash",
      extractor: process.env.EXTRACTOR_MODEL || "deepseek-v4-flash",
      analysis: process.env.ANALYSIS_MODEL || "deepseek-v4-pro",
      verifier: process.env.VERIFIER_MODEL || "qwen3.7-plus",
    },
  };
}

export function getSetting(key: string): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as Row | undefined;
  return row ? String(row.value) : undefined;
}

export function hasLiveProviderKeys(): boolean {
  return Boolean(
    (getSetting("key_bocha") || process.env.BOCHA_API_KEY) &&
    (getSetting("key_deepseek") || process.env.DEEPSEEK_API_KEY) &&
    (getSetting("key_dashscope") || process.env.DASHSCOPE_API_KEY),
  );
}

export function getCombinedPrompt(key: string): string {
  const fixed = getSetting(`${key}_fixed`);
  const editable = getSetting(`${key}_editable`);
  if (fixed !== undefined && editable !== undefined) {
    return `${fixed}\n\n${editable}`;
  }
  const legacy = getSetting(key);
  if (legacy !== undefined) {
    return legacy;
  }
  const defaultFixed = defaultPrompts[`${key}_fixed` as keyof typeof defaultPrompts];
  const defaultEditable = defaultPrompts[`${key}_editable` as keyof typeof defaultPrompts];
  if (defaultFixed && defaultEditable) {
    return `${defaultFixed}\n\n${defaultEditable}`;
  }
  return "";
}

export function setSetting(key: string, value: string): void {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
}

export function updateConclusion(id: string, patch: { keyDynamic: string; impact: string }): void {
  db.prepare(`
    UPDATE conclusions SET key_dynamic = ?, impact = ?, text = ?, human_edited = 1 WHERE id = ?
  `).run(patch.keyDynamic, patch.impact, patch.keyDynamic, id);
}

export function getHumanEditedConclusions(taskId?: string): Conclusion[] {
  let rows: Row[];
  if (taskId) {
    rows = db.prepare("SELECT * FROM conclusions WHERE task_id = ? AND human_edited = 1").all(taskId) as Row[];
  } else {
    rows = db.prepare("SELECT * FROM conclusions WHERE human_edited = 1 ORDER BY rowid DESC LIMIT 20").all() as Row[];
  }
  return rows.map(rowToConclusion);
}

export function getHistoricalContext(): string {
  // 历史经验只作为规划参考，必须限制注入长度，避免历史任务膨胀提示词。
  const MAX_CONTEXT_CHARS = 2_000;
  const tasks = db.prepare("SELECT * FROM tasks WHERE status = 'completed' ORDER BY created_at DESC LIMIT 5").all() as Row[];
  if (tasks.length === 0) return "尚无已完成的历史任务作为参考。";

  let result = "### 历史研究经验参考（学习以往的检索与分析决策）：\n";
  for (const t of tasks) {
    let section = `- **研究问题**: ${t.question}\n`;
    const summary = t.summary ? String(t.summary) : "";
    if (summary) {
      section += `  - **研究结论摘要**: ${summary.slice(0, 300)}\n`;
    }
    const edits = getHumanEditedConclusions(String(t.id)).slice(0, 3);
    if (edits.length > 0) {
      section += `  - **用户手动修改过的事实/动态 (说明之前的AI生成偏离或不够精准，应注意)：**\n`;
      for (const edit of edits) {
        section += `    * [修正后] 动态: "${edit.keyDynamic.slice(0, 150)}" / 影响: "${edit.impact.slice(0, 150)}"\n`;
      }
    }
    section += "\n";
    if (result.length + section.length > MAX_CONTEXT_CHARS) break;
    result += section;
  }
  return result;
}

export { db };
