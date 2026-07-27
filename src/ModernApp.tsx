import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity, AlertTriangle, ArrowLeft, ArrowRight, Bot, Building2, CalendarDays,
  Check, CheckCircle2, ChevronDown, ChevronRight, CircleDot, Clock3, Download,
  ExternalLink, FileSearch, FileText, Globe2, History, Layers3, Link2, ListFilter,
  Menu, Network, PanelLeftClose, Play, RefreshCw, RotateCcw, Search, Send,
  ShieldCheck, Sparkles, Sliders, Workflow, X, XCircle, Lock, Edit, Clock,
} from "lucide-react";
import { api } from "./lib/api";
import type { Claim, Conclusion, Health, ResearchTask, SourceDocument, TaskBundle, TaskStatus, VerificationStatus } from "./lib/types";

type Stage = "planning" | "searching" | "extracting" | "verifying" | "analyzing";
type Detail = { type: "source"; item: SourceDocument } | { type: "claim"; item: Claim } | { type: "conclusion"; item: Conclusion } | { type: "query"; text: string } | { type: "sourceList" } | { type: "claimList" } | null;

const eventOptions = ["重大中标", "业主动态", "政策监管", "土地出让", "产业项目", "投融资", "绿色低碳"];
const stageMeta: Array<{ key: Stage; label: string; short: string; icon: React.ReactNode }> = [
  { key: "planning", label: "理解问题与拆分任务", short: "规划", icon: <ListFilter size={17} /> },
  { key: "searching", label: "全网搜索与读取原文", short: "搜索", icon: <Globe2 size={17} /> },
  { key: "extracting", label: "抽取可验证声明", short: "抽取", icon: <FileSearch size={17} /> },
  { key: "verifying", label: "逐句独立证据核验", short: "核验", icon: <ShieldCheck size={17} /> },
  { key: "analyzing", label: "归并、评分与结果输出", short: "结果", icon: <Network size={17} /> },
];

const statusLabel: Record<TaskStatus, string> = {
  queued: "准备中", planning: "正在规划", searching: "正在搜索", extracting: "正在抽取",
  verifying: "正在核验", analyzing: "正在归并评分", awaiting_review: "待人工复核", completed: "已完成", failed: "执行失败",
};
const verificationLabel: Record<VerificationStatus, string> = {
  pending: "待审核", supported: "证据支持", partial: "部分支持", contradicted: "存在矛盾",
  insufficient: "证据不足", unverifiable: "不可验证",
};

function timeText(value: string) {
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

function stageFromStatus(status: TaskStatus): Stage {
  if (status === "queued" || status === "planning") return "planning";
  if (status === "searching") return "searching";
  if (status === "extracting") return "extracting";
  if (status === "verifying") return "verifying";
  if (status === "analyzing") return "analyzing";
  return "analyzing";
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function claimRequiresReview(claim: Claim): boolean {
  if (claim.humanDecision) return false;
  return claim.verificationStatus !== "supported" ||
    claim.businessImpact === "high" ||
    claim.businessImpact === "critical" ||
    /(控盘|垄断|排他|必然|唯一|全面领先|重大威胁)/.test(claim.text);
}

function StageGraph({ bundle, stage, onSelect, onDelete, deletingId }: { bundle: TaskBundle; stage: Stage; onSelect: (detail: Detail) => void; onDelete: (conclusion: Conclusion) => void; deletingId?: string }) {
  const planEvent = [...bundle.events].reverse().find((event) => event.details?.kind === "search_plan");
  const queries = stringList(planEvent?.details?.queries);
  const sourceMap = useMemo(() => new Map(bundle.sources.map((source) => [source.id, source])), [bundle.sources]);
  const domainCounts = [...bundle.sources.reduce((map, source) => map.set(source.domain, (map.get(source.domain) || 0) + 1), new Map<string, number>())]
    .sort((a, b) => b[1] - a[1]);
  const supported = bundle.claims.filter((claim) => claim.humanDecision !== "rejected" && (
    claim.verificationStatus === "supported" ||
    claim.verificationStatus === "partial" ||
    claim.humanDecision === "accepted" ||
    claim.humanDecision === "corrected"
  ));

  if (stage === "planning") return (
    <div className="graph planning-graph" aria-label="问题拆分为检索任务的关系图">
      <div className="graph-column graph-origin">
        <span className="column-label">用户问题</span>
        <div className="origin-node"><Sparkles size={20} /><p>{bundle.task.question}</p><div>{bundle.task.entities.map((entity) => <span key={entity}>{entity}</span>)}</div></div>
      </div>
      <div className="flow-connector"><span /><ArrowRight size={18} /></div>
      <div className="model-node"><Bot size={22} /><strong>{bundle.runtime.planner}</strong><small>识别主体 · 时间 · 事件 · 来源偏好</small></div>
      <div className="flow-connector"><span /><ArrowRight size={18} /></div>
      <div className="graph-column graph-results">
        <span className="column-label">检索任务 {queries.length || bundle.task.eventTypes.length}</span>
        <div className="query-cloud">{(queries.length ? queries : bundle.task.eventTypes.map((type) => `${bundle.task.entities.join(" / ")} · ${type}`)).slice(0, 10).map((query, index) => <button key={`${query}-${index}`} onClick={() => onSelect({ type: "query", text: query })}><span>Q{index + 1}</span>{query}</button>)}</div>
      </div>
    </div>
  );

  if (stage === "searching") return (
    <div className="graph search-graph" aria-label="搜索服务、网站域名和网页来源关系图">
      <div className="graph-column compact-column"><span className="column-label">检索任务</span><div className="mini-node-list">{(queries.length ? queries : bundle.task.eventTypes).slice(0, 6).map((query, index) => <button key={`${query}-${index}`} onClick={() => onSelect({ type: "query", text: query })}><Search size={13} /><span>{query}</span></button>)}</div></div>
      <div className="flow-connector"><span /><ArrowRight size={18} /></div>
      <div className="model-node search-engine"><Globe2 size={24} /><strong>博查 Web Search</strong><small>搜索 · 去重 · 原文抓取</small><button className="node-total" onClick={() => onSelect({ type: "sourceList" })}>查看全部 {bundle.sources.length} 个来源</button></div>
      <div className="flow-connector"><span /><ArrowRight size={18} /></div>
      <div className="source-map">
        <span className="column-label">全网结果拓扑</span>
        <div className="domain-lanes">{domainCounts.slice(0, 6).map(([domain, count], domainIndex) => <div className="domain-lane" key={domain}><div className="domain-hub"><Globe2 size={13} /><span>{domain}</span><b>{count}</b></div><div className="site-nodes">{bundle.sources.filter((source) => source.domain === domain).slice(0, domainIndex < 2 ? 3 : 2).map((source) => <button key={source.id} onClick={() => onSelect({ type: "source", item: source })}><i className={`tier-dot tier-${source.sourceTier}`} /><span>{source.title}</span></button>)}</div></div>)}</div>
      </div>
    </div>
  );

  if (stage === "extracting") return (
    <div className="graph extraction-graph" aria-label="网页来源经过模型抽取为原子声明的关系图">
      <div className="graph-column compact-column"><span className="column-label">已读取原文</span><div className="mini-node-list">{bundle.sources.slice(0, 7).map((source) => <button key={source.id} onClick={() => onSelect({ type: "source", item: source })}><FileText size={13} /><span>{source.title}</span></button>)}</div><small className="more-count">另有 {Math.max(0, bundle.sources.length - 7)} 个来源</small></div>
      <div className="flow-connector"><span /><ArrowRight size={18} /></div>
      <div className="model-node"><Bot size={22} /><strong>{bundle.runtime.extractor}</strong><small>复合句拆分 · 逐字引用 · 主体识别</small><button className="node-total" onClick={() => onSelect({ type: "claimList" })}>查看全部 {bundle.claims.length} 条声明</button></div>
      <div className="flow-connector"><span /><ArrowRight size={18} /></div>
      <div className="claim-map"><span className="column-label">原子声明</span>{bundle.claims.slice(0, 10).map((claim, index) => <button className="claim-node" key={claim.id} onClick={() => onSelect({ type: "claim", item: claim })}><span>C{index + 1}</span><div><strong>{claim.text}</strong><small>{claim.evidence.length} 段原文 · {claim.claimType}</small></div></button>)}</div>
    </div>
  );

  if (stage === "verifying") {
    const groups: VerificationStatus[] = ["supported", "partial", "contradicted", "insufficient", "unverifiable"];
    return <div className="graph verify-graph" aria-label="声明经过独立审核后分流的关系图">
      <div className="claim-stack"><span className="column-label">待审核声明</span>{bundle.claims.slice(0, 8).map((claim, index) => <button key={claim.id} onClick={() => onSelect({ type: "claim", item: claim })}><span>C{index + 1}</span><p>{claim.text}</p></button>)}</div>
      <div className="flow-connector"><span /><ArrowRight size={18} /></div>
      <div className="model-node verifier-node"><ShieldCheck size={23} /><strong>{bundle.runtime.verifier}</strong><small>只比较声明与证据，不沿用主模型判断</small><button className="node-total" onClick={() => onSelect({ type: "claimList" })}>查看全部 {bundle.claims.length} 条声明</button></div>
      <div className="flow-connector"><span /><ArrowRight size={18} /></div>
      <div className="verdict-lanes">{groups.map((status) => { const items = bundle.claims.filter((claim) => claim.verificationStatus === status); return items.length ? <div className={`verdict-lane verdict-${status}`} key={status}><div><span>{verificationLabel[status]}</span><b>{items.length}</b></div>{items.slice(0, 4).map((claim) => <button key={claim.id} onClick={() => onSelect({ type: "claim", item: claim })}><i style={{ width: `${claim.verificationScore}%` }} /><span>{claim.text}</span><b>{Math.round(claim.verificationScore)}</b></button>)}</div> : null; })}</div>
    </div>;
  }

  return (
    <div className="graph analysis-graph" aria-label="已审核声明经过分析模型形成结论的关系图">
      <div className="supported-pool"><span className="column-label">通过门禁的声明</span>{supported.slice(0, 9).map((claim, index) => <button key={claim.id} onClick={() => onSelect({ type: "claim", item: claim })}><CheckCircle2 size={13} /><span>C{bundle.claims.indexOf(claim) + 1}</span><p>{claim.text}</p></button>)}</div>
      <div className="flow-connector"><span /><ArrowRight size={18} /></div>
      <div className="model-node analysis-node"><Network size={23} /><strong>{bundle.runtime.analysis}</strong><small>只使用审核声明 · 强制引用 ID</small></div>
      <div className="flow-connector"><span /><ArrowRight size={18} /></div>
      <div className="conclusion-map"><span className="column-label">市场动态 · 按评分排序</span>{bundle.conclusions.map((conclusion, index) => <article className="conclusion-card" key={conclusion.id}><button className="conclusion-main" onClick={() => onSelect({ type: "conclusion", item: conclusion })}><span>#{index + 1}</span><div><div className="conclusion-meta"><b>{conclusion.score} 分</b><em>{conclusion.category}</em><small>{conclusion.entityName} · {conclusion.occurredAt || "日期待确认"}</small></div><p>{conclusion.keyDynamic}</p><div className="conclusion-impact">{conclusion.impact}</div><small>合并 {conclusion.claimIds.length} 条声明 · {conclusion.sourceIds.length} 个来源</small></div></button><button className="delete-conclusion" disabled={deletingId === conclusion.id} onClick={() => onDelete(conclusion)} aria-label={`删除结论 ${index + 1}`}>{deletingId === conclusion.id ? <RefreshCw size={15} className="spin" /> : <><X size={14} />删除</>}</button></article>)}</div>
    </div>
  );
}

function DetailDrawer({ detail, bundle, onClose, onClaim, onSource, onUpdateClaim, onQueueReview, queuedReview, onUpdateConclusion }: { detail: NonNullable<Detail>; bundle: TaskBundle; onClose: () => void; onClaim: (claim: Claim) => void; onSource: (source: SourceDocument) => void; onUpdateClaim?: (updated: Claim) => void; onQueueReview?: (claimId: string, review: { decision: "accepted" | "rejected" | "corrected"; note?: string; correctedText?: string }) => void; queuedReview?: { decision: "accepted" | "rejected" | "corrected"; note?: string; correctedText?: string }; onUpdateConclusion?: (updated: Conclusion) => void }) {
  const sourceMap = new Map(bundle.sources.map((source) => [source.id, source]));
  
  const [isEditing, setIsEditing] = useState(false);
  const [editKeyDynamic, setEditKeyDynamic] = useState("");
  const [editImpact, setEditImpact] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [reviewDecision, setReviewDecision] = useState<"accepted" | "rejected" | "corrected">("accepted");
  const [reviewNote, setReviewNote] = useState("");
  const [correctedText, setCorrectedText] = useState("");
  const [reviewSaving, setReviewSaving] = useState(false);

  useEffect(() => {
    setIsEditing(false);
    setSaveError(undefined);
    if (detail.type === "claim") {
      setReviewDecision(detail.item.humanDecision || "accepted");
      setReviewNote(detail.item.humanNote || "");
      setCorrectedText(detail.item.correctedText || detail.item.text);
    }
  }, [detail]);

  const handleStartEdit = () => {
    if (detail.type === "conclusion") {
      setEditKeyDynamic(detail.item.keyDynamic);
      setEditImpact(detail.item.impact);
      setIsEditing(true);
      setSaveError(undefined);
    }
  };

  const handleSave = async () => {
    if (detail.type !== "conclusion" || !onUpdateConclusion) return;
    setIsSaving(true);
    setSaveError(undefined);
    try {
      await api.updateConclusion(detail.item.id, {
        keyDynamic: editKeyDynamic,
        impact: editImpact,
      });
      onUpdateConclusion({
        ...detail.item,
        keyDynamic: editKeyDynamic,
        impact: editImpact,
        humanEdited: true,
      });
      setIsEditing(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "保存修改失败");
    } finally {
      setIsSaving(false);
    }
  };

  const handleReview = async () => {
    if (detail.type !== "claim") return;
    const payload = {
      decision: reviewDecision,
      note: reviewNote || undefined,
      correctedText: reviewDecision === "corrected" ? correctedText : undefined,
    };
    if (onQueueReview) {
      onQueueReview(detail.item.id, payload);
      return;
    }
    if (!onUpdateClaim) return;
    setReviewSaving(true);
    setSaveError(undefined);
    try {
      const result = await api.reviewClaim(detail.item.id, payload);
      onUpdateClaim(result.claim);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "保存人工复核失败");
    } finally {
      setReviewSaving(false);
    }
  };

  return <div className="detail-overlay" onMouseDown={onClose}><aside className="detail-drawer" onMouseDown={(event) => event.stopPropagation()}>
    <div className="drawer-head"><span>{detail.type === "source" ? "SOURCE" : detail.type === "sourceList" ? "ALL SOURCES" : detail.type === "claim" ? "CLAIM" : detail.type === "claimList" ? "ALL CLAIMS" : detail.type === "conclusion" ? "CONCLUSION" : "SEARCH QUERY"}</span><button onClick={onClose}><X size={18} /></button></div>
    {detail.type === "query" && <div className="drawer-content"><div className="drawer-icon"><Search size={22} /></div><h2>检索式</h2><p className="drawer-lead">{detail.text}</p><div className="drawer-note"><Bot size={16} /><p>该检索式由规划模型根据关注单位、时间和事件类型生成，随后交给博查执行。</p></div></div>}
    {detail.type === "sourceList" && <div className="drawer-content"><div className="drawer-icon"><Globe2 size={22} /></div><h2>全部搜索来源</h2><p className="drawer-domain">共 {bundle.sources.length} 个去重网页，点击查看模型读取内容</p><div className="drawer-all-list">{bundle.sources.map((source) => <button key={source.id} onClick={() => onSource(source)}><span className={`tier-dot tier-${source.sourceTier}`} /><div><strong>{source.title}</strong><small>{source.domain} · {source.fetchStatus === "fetched" ? "正文已归档" : "仅摘要"}</small></div><ChevronRight size={14} /></button>)}</div></div>}
    {detail.type === "claimList" && <div className="drawer-content"><div className="drawer-icon"><FileSearch size={22} /></div><h2>全部原子声明</h2><p className="drawer-domain">共 {bundle.claims.length} 条，点击查看证据与审核理由</p><div className="drawer-all-list">{bundle.claims.map((claim) => <button key={claim.id} onClick={() => onClaim(claim)}><ShieldCheck size={14} /><div><strong>{claim.correctedText || claim.text}</strong><small>{verificationLabel[claim.verificationStatus]} · {Math.round(claim.verificationScore)} 分</small></div><ChevronRight size={14} /></button>)}</div></div>}
    {detail.type === "source" && <div className="drawer-content"><div className="drawer-meta"><span className={`tier-badge tier-${detail.item.sourceTier}`}>等级 {detail.item.sourceTier}</span><span>{detail.item.fetchStatus === "fetched" ? "正文已归档" : "仅搜索摘要"}</span></div><h2>{detail.item.title}</h2><p className="drawer-domain">{detail.item.domain} · 抓取于 {timeText(detail.item.retrievedAt)}</p><h3>模型读取内容</h3><div className="source-excerpt">{detail.item.content.slice(0, 1800) || detail.item.snippet}</div><a className="open-source" href={detail.item.url} target="_blank" rel="noreferrer">打开原始网页 <ExternalLink size={14} /></a><div className="hash-line"><span>内容指纹</span><code>{detail.item.contentHash.slice(0, 24)}…</code></div></div>}
    {detail.type === "claim" && <div className="drawer-content">
      <div className="drawer-meta"><span className={`verdict-badge verdict-${detail.item.verificationStatus}`}>{verificationLabel[detail.item.verificationStatus]}</span><strong>{Math.round(detail.item.verificationScore)}<small>/100</small></strong></div>
      <h2>{detail.item.correctedText || detail.item.text}</h2>
      <p className="drawer-domain">{detail.item.eventTitle} · {detail.item.subject} · {detail.item.claimType}</p>
      <div className="drawer-note"><ShieldCheck size={16} /><div><span>Qwen 审核理由</span><p>{detail.item.verifierReason}</p></div></div>
      <h3>绑定原文</h3>
      {detail.item.evidence.length ? detail.item.evidence.map((evidence, index) => { const source = sourceMap.get(evidence.sourceId); return <div className="drawer-evidence" key={`${evidence.sourceId}-${index}`}><blockquote>“{evidence.quote}”</blockquote>{source && <button onClick={() => onSource(source)}><span className={`tier-dot tier-${source.sourceTier}`} />{source.title}</button>}</div>; }) : <div className="drawer-evidence"><blockquote>没有通过原文逐字匹配的证据，该声明不能直接进入结论。</blockquote></div>}
      <h3>人工复核</h3>
      {queuedReview && <div className="human-decision"><Clock size={17} /><div><span>已标记复核，等待统一提交</span><p>{queuedReview.decision === "accepted" ? "接受" : queuedReview.decision === "rejected" ? "驳回" : "修正"} · 提交后才会写入数据库并重新归并</p></div></div>}
      {detail.item.humanDecision && !queuedReview && <div className="human-decision">
        {detail.item.humanDecision === "rejected" ? <XCircle size={17} /> : <CheckCircle2 size={17} />}
        <div><span>{detail.item.humanDecision === "accepted" ? "人工已接受" : detail.item.humanDecision === "rejected" ? "人工已驳回" : "人工已修正"}</span><p>{detail.item.humanNote || "未填写备注"}</p></div>
      </div>}
      <div className="claim-review-panel">
        {saveError && <div className="review-error">{saveError}</div>}
        <div className="review-switch">
          <button className={reviewDecision === "accepted" ? "active" : ""} onClick={() => setReviewDecision("accepted")}>接受</button>
          <button className={reviewDecision === "rejected" ? "active" : ""} onClick={() => setReviewDecision("rejected")}>驳回</button>
          <button className={reviewDecision === "corrected" ? "active" : ""} onClick={() => setReviewDecision("corrected")}>修正</button>
        </div>
        {reviewDecision === "corrected" && <label><span>修正后的声明</span><textarea rows={3} value={correctedText} onChange={(event) => setCorrectedText(event.target.value)} /></label>}
        <label><span>复核备注</span><textarea rows={3} value={reviewNote} onChange={(event) => setReviewNote(event.target.value)} placeholder="填写接受、驳回或修正的依据" /></label>
        <button className="save-review" disabled={reviewSaving || (reviewDecision === "corrected" && !correctedText.trim())} onClick={() => void handleReview()}>{reviewSaving ? <RefreshCw size={14} className="spin" /> : <Check size={14} />}{onQueueReview ? "标记复核，稍后统一提交" : "保存复核并重新归并"}</button>
      </div>
    </div>}
    {detail.type === "conclusion" && <div className="drawer-content">
      <div className="drawer-meta" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <span className="score-badge">AI评分 {detail.item.score}</span>
          <span>{detail.item.category}</span>
          {detail.item.humanEdited && <span className="human-edited-badge">[人工已修改]</span>}
        </div>
        {!isEditing && onUpdateConclusion && (
          <button className="edit-conclusion-btn" onClick={handleStartEdit}>
            <Edit size={12} /> 编辑结论
          </button>
        )}
      </div>

      {isEditing ? (
        <div className="conclusion-edit-form">
          {saveError && <div style={{ color: '#ef4444', fontSize: '12px' }}>{saveError}</div>}
          
          <label>
            <span>关键动态 (Key Dynamic)</span>
            <textarea
              rows={3}
              value={editKeyDynamic}
              onChange={(e) => setEditKeyDynamic(e.target.value)}
            />
          </label>

          <label>
            <span>行业影响与竞争意义 (Impact)</span>
            <textarea
              rows={4}
              value={editImpact}
              onChange={(e) => setEditImpact(e.target.value)}
            />
          </label>

          <div className="conclusion-edit-actions">
            <button className="btn-cancel" disabled={isSaving} onClick={() => setIsEditing(false)}>
              取消
            </button>
            <button className="btn-save" disabled={isSaving} onClick={handleSave}>
              {isSaving ? "正在保存..." : "保存修改"}
            </button>
          </div>
        </div>
      ) : (
        <>
          <h2>{detail.item.keyDynamic}</h2>
          <p className="drawer-domain">{detail.item.entityName} · {detail.item.occurredAt || "日期待确认"}</p>
          <div className="drawer-note conclusion-note">
            <Sparkles size={16} />
            <div>
              <span>行业影响与竞争意义</span>
              <p style={{ whiteSpace: 'pre-wrap' }}>{detail.item.impact}</p>
            </div>
          </div>
        </>
      )}

      <h3>归并依据</h3>
      <div className="drawer-claim-list">{detail.item.claimIds.map((id) => { const claim = bundle.claims.find((item) => item.id === id); return claim ? <button key={id} onClick={() => onClaim(claim)}><ShieldCheck size={15} /><div><p>{claim.correctedText || claim.text}</p><small>{verificationLabel[claim.verificationStatus]} · {Math.round(claim.verificationScore)} 分</small></div><ChevronRight size={14} /></button> : null; })}</div>
      <h3>信息来源</h3>
      <div className="drawer-all-list">{detail.item.sourceIds.map((id) => { const source = sourceMap.get(id); return source ? <button key={id} onClick={() => onSource(source)}><span className={`tier-dot tier-${source.sourceTier}`} /><div><strong>{source.title}</strong><small>{source.domain}</small></div><ChevronRight size={14} /></button> : null; })}</div>
    </div>}
  </aside></div>;
}

export default function ModernApp() {
  const [health, setHealth] = useState<Health | null>(null);
  const [tasks, setTasks] = useState<ResearchTask[]>([]);
  const [bundle, setBundle] = useState<TaskBundle | null>(null);
  const [stage, setStage] = useState<Stage>("planning");
  const [detail, setDetail] = useState<Detail>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [operation, setOperation] = useState<"rewrite" | "research" | "review" | null>(null);
  const [deletingConclusion, setDeletingConclusion] = useState<string>();
  const [exporting, setExporting] = useState(false);
  const [reviewQueue, setReviewQueue] = useState<Map<string, { decision: "accepted" | "rejected" | "corrected"; note?: string; correctedText?: string }>>(new Map());
  const [submittingReviews, setSubmittingReviews] = useState(false);
  const [error, setError] = useState<string>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activeSettingsTab, setActiveSettingsTab] = useState<"api" | "planning" | "extraction" | "verification" | "analysis">("api");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [apiKeys, setApiKeys] = useState({ bocha: "", deepseek: "", dashscope: "" });
  const [prompts, setPrompts] = useState<{
    prompt_planning: { fixed: string; editable: string };
    prompt_extraction: { fixed: string; editable: string };
    prompt_verification: { fixed: string; editable: string };
    prompt_analysis: { fixed: string; editable: string };
  }>({
    prompt_planning: { fixed: "", editable: "" },
    prompt_extraction: { fixed: "", editable: "" },
    prompt_verification: { fixed: "", editable: "" },
    prompt_analysis: { fixed: "", editable: "" },
  });
  const [settingsSaving, setSettingsSaving] = useState(false);

  useEffect(() => {
    if (settingsOpen) {
      setError(undefined);
      api.getSettings()
        .then((res) => {
          setApiKeys(res.apiKeys);
          setPrompts(res.prompts);
        })
        .catch((err: Error) => {
          setError("加载系统设置失败：" + err.message);
        });
    }
  }, [settingsOpen]);

  async function saveSettings() {
    setSettingsSaving(true);
    setError(undefined);
    try {
      await api.updateSettings({
        apiKeys,
        prompts: {
          prompt_planning_editable: prompts.prompt_planning.editable,
          prompt_extraction_editable: prompts.prompt_extraction.editable,
          prompt_verification_editable: prompts.prompt_verification.editable,
          prompt_analysis_editable: prompts.prompt_analysis.editable,
        },
      });
      setSettingsOpen(false);
      const h = await api.health();
      setHealth(h);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存设置失败");
    } finally {
      setSettingsSaving(false);
    }
  }

  const [question, setQuestion] = useState("查找工程建设近期的重大项目、中标与行业政策动态，并分析对中建八局市场营销的影响");
  const [entities, setEntities] = useState("");
  const [dateFrom, setDateFrom] = useState("2026-06-01");
  const [dateTo, setDateTo] = useState("2026-06-30");
  const [events, setEvents] = useState<string[]>([]);

  const refreshTasks = useCallback(async () => setTasks((await api.listTasks()).tasks), []);
  const loadTask = useCallback(async (id: string) => { const next = await api.getTask(id); setBundle(next); setStage(stageFromStatus(next.task.status)); setHistoryOpen(false); }, []);

  useEffect(() => { Promise.all([api.health(), api.listTasks()]).then(([h, t]) => { setHealth(h); setTasks(t.tasks); }).catch((err: Error) => setError(err.message)); }, []);
  useEffect(() => {
    if (!bundle || ["awaiting_review", "completed", "failed"].includes(bundle.task.status)) return;
    const taskId = bundle.task.id;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      let terminal = false;
      try {
        const next = await api.getTask(taskId);
        if (cancelled) return;
        setBundle(next);
        setStage(stageFromStatus(next.task.status));
        terminal = ["awaiting_review", "completed", "failed"].includes(next.task.status);
        if (terminal) setOperation(null);
        await refreshTasks();
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "任务读取失败");
      }
      if (!cancelled && !terminal) timer = window.setTimeout(poll, 1400);
    };
    timer = window.setTimeout(poll, 1400);
    return () => { cancelled = true; if (timer) window.clearTimeout(timer); };
  }, [bundle?.task.id, bundle?.task.status, refreshTasks]);

  useEffect(() => {
    setReviewQueue(new Map());
  }, [bundle?.task.id]);

  async function exportWorkbook() {
    if (!bundle) return;
    setExporting(true); setError(undefined);
    try {
      await api.exportTask(bundle.task.id);
    } catch (err) { setError(err instanceof Error ? err.message : "导出失败"); }
    finally { setExporting(false); }
  }

  async function submitAllReviews() {
    if (!bundle || reviewQueue.size === 0) return;
    setSubmittingReviews(true); setError(undefined);
    try {
      await api.reviewClaimsBatch(bundle.task.id, [...reviewQueue].map(([claimId, item]) => ({ claimId, ...item })));
      setBundle((current) => current ? {
        ...current,
        task: { ...current.task, status: "analyzing", progress: 88 },
        claims: current.claims.map((claim) => {
          const queued = reviewQueue.get(claim.id);
          return queued ? { ...claim, humanDecision: queued.decision, humanNote: queued.note, correctedText: queued.decision === "corrected" ? queued.correctedText : claim.correctedText } : claim;
        }),
      } : current);
      setReviewQueue(new Map());
      setOperation("review");
    } catch (err) { setError(err instanceof Error ? err.message : "批量复核提交失败"); }
    finally { setSubmittingReviews(false); }
  }

  async function submit() {
    setSubmitting(true); setError(undefined);
    try {
      const result = await api.createTask({ question, entities: entities.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean), dateFrom, dateTo, eventTypes: events, demo: false });
      const next = await api.getTask(result.task.id); setBundle(next); setStage("planning"); await refreshTasks();
    } catch (err) { setError(err instanceof Error ? err.message : "创建任务失败"); } finally { setSubmitting(false); }
  }

  async function regenerate(mode: "rewrite" | "research") {
    if (!bundle) return;
    setOperation(mode); setError(undefined);
    try {
      await api.regenerate(bundle.task.id, mode);
      setBundle((current) => current ? { ...current, task: { ...current.task, status: mode === "research" ? "planning" : "analyzing", progress: mode === "research" ? 5 : 82 } } : current);
      setStage(mode === "research" ? "planning" : "analyzing");
    } catch (err) { setOperation(null); setError(err instanceof Error ? err.message : "重新执行失败"); }
  }

  async function removeConclusion(conclusion: Conclusion) {
    if (!bundle || !window.confirm("删除后该条动态将不会导出，确定删除吗？")) return;
    setDeletingConclusion(conclusion.id); setError(undefined);
    try {
      await api.deleteConclusion(conclusion.id);
      setDetail(null);
      setBundle((current) => current ? { ...current, conclusions: current.conclusions.filter((item) => item.id !== conclusion.id) } : current);
    } catch (err) { setError(err instanceof Error ? err.message : "删除结论失败"); }
    finally { setDeletingConclusion(undefined); }
  }

  function handleUpdateConclusion(updated: Conclusion) {
    setBundle((current) => {
      if (!current) return current;
      return {
        ...current,
        conclusions: current.conclusions.map((item) => item.id === updated.id ? updated : item)
      };
    });
    setDetail((current) => {
      if (current && current.type === "conclusion" && current.item.id === updated.id) {
        return { ...current, item: updated };
      }
      return current;
    });
  }

  function handleUpdateClaim(updated: Claim) {
    setOperation("review");
    setBundle((current) => current ? {
      ...current,
      task: { ...current.task, status: "analyzing", progress: 88 },
      claims: current.claims.map((item) => item.id === updated.id ? updated : item),
    } : current);
    setDetail({ type: "claim", item: updated });
  }

  function handleQueueReview(claimId: string, review: { decision: "accepted" | "rejected" | "corrected"; note?: string; correctedText?: string }) {
    setReviewQueue((current) => new Map(current).set(claimId, review));
    setBundle((current) => current ? {
      ...current,
      claims: current.claims.map((claim) => claim.id === claimId
        ? { ...claim, humanDecision: review.decision, humanNote: review.note, correctedText: review.decision === "corrected" ? review.correctedText : claim.correctedText }
        : claim),
    } : current);
    setDetail((current) => {
      if (!current || current.type !== "claim") return current;
      const next = pendingReview.find((claim) => claim.id !== claimId && !reviewQueue.has(claim.id));
      return next ? { type: "claim", item: next } : null;
    });
  }

  const currentStage = stageMeta.find((item) => item.key === stage)!;
  const activeIndex = stageMeta.findIndex((item) => item.key === stageFromStatus(bundle?.task.status || "queued"));
  const stageEvents = bundle?.events.filter((event) => event.stage === stage || (stage === "analyzing" && event.stage === "completed")).slice(-4) || [];
  const pendingReview = bundle?.claims.filter(claimRequiresReview) || [];

  return <div className="modern-app">
    <header className="modern-header">
      <button className="modern-brand" onClick={() => { setBundle(null); setDetail(null); setSettingsOpen(false); setMobileMenuOpen(false); }}><span><Building2 size={19} /></span><strong>中建八局AI探员</strong><em>辅助搜索与审核</em></button>
      <div className="header-status">
        <span className={`live-indicator ${health?.mode}`}><CircleDot size={12} />{health?.mode === "live" ? "实时服务已连接" : "演示模式"}</span>
        <button className="nav-btn-desktop" onClick={() => setHistoryOpen(true)}><History size={16} />研究记录 <b>{tasks.length}</b></button>
        <button className="nav-btn-desktop" onClick={() => setSettingsOpen(true)}><Sliders size={16} />系统设置</button>
        <button className="icon-button mobile-menu-toggle" onClick={() => setMobileMenuOpen(!mobileMenuOpen)}>
          {mobileMenuOpen ? <X size={18} /> : <Menu size={18} />}
        </button>
      </div>
    </header>

    {mobileMenuOpen && (
      <div className="mobile-dropdown-overlay" onClick={() => setMobileMenuOpen(false)}>
        <div className="mobile-dropdown-menu" onClick={(e) => e.stopPropagation()}>
          <button onClick={() => { setHistoryOpen(true); setMobileMenuOpen(false); }}>
            <History size={16} />
            <span>研究记录 ({tasks.length})</span>
          </button>
          <button onClick={() => { setSettingsOpen(true); setMobileMenuOpen(false); }}>
            <Sliders size={16} />
            <span>系统设置</span>
          </button>
        </div>
      </div>
    )}

    {error && <div className="modern-toast"><AlertTriangle size={16} /><span>{error}</span><button onClick={() => setError(undefined)}><X size={15} /></button></div>}

    {settingsOpen ? (
      <main className="settings-view">
        <div className="settings-container">
          <div className="settings-header">
            <button className="settings-back-btn" onClick={() => setSettingsOpen(false)}>
              <ArrowLeft size={16} /> 返回上一页
            </button>
            <div className="settings-title-area">
              <h2>系统配置中心</h2>
              <p>定制各阶段 AI 探员提示词策略与服务连接密钥</p>
            </div>
          </div>
          
          <div className="settings-body">
            <aside className="settings-sidebar">
              <button 
                className={`sidebar-tab-btn ${activeSettingsTab === "api" ? "active" : ""}`}
                onClick={() => setActiveSettingsTab("api")}
              >
                <Sliders size={15} />
                <span>API 连接密钥</span>
              </button>
              <div className="sidebar-divider">各页 AI 提示词</div>
              <button 
                className={`sidebar-tab-btn ${activeSettingsTab === "planning" ? "active" : ""}`}
                onClick={() => setActiveSettingsTab("planning")}
              >
                <ListFilter size={15} />
                <span>规划 AI</span>
              </button>
              <button 
                className={`sidebar-tab-btn ${activeSettingsTab === "extraction" ? "active" : ""}`}
                onClick={() => setActiveSettingsTab("extraction")}
              >
                <FileSearch size={15} />
                <span>抽取 AI</span>
              </button>
              <button 
                className={`sidebar-tab-btn ${activeSettingsTab === "verification" ? "active" : ""}`}
                onClick={() => setActiveSettingsTab("verification")}
              >
                <ShieldCheck size={15} />
                <span>核验 AI</span>
              </button>
              <button 
                className={`sidebar-tab-btn ${activeSettingsTab === "analysis" ? "active" : ""}`}
                onClick={() => setActiveSettingsTab("analysis")}
              >
                <Network size={15} />
                <span>分析 AI</span>
              </button>
            </aside>
            
            <section className="settings-content">
              {activeSettingsTab === "api" && (
                <div className="settings-tab-panel">
                  <div className="panel-header">
                    <h3>API 密钥配置</h3>
                    <p>配置模型与检索 API 连接密钥。如果留空，系统将自动读取服务器本地环境变量中的对应配置。</p>
                  </div>
                  <div className="panel-fields">
                    <div className="settings-field">
                      <label>
                        <span>Bocha API Key (博查检索)</span>
                        <input
                          type="password"
                          placeholder={apiKeys.bocha ? "已配置 (输入新值以修改，留空不更新)" : "未配置，将回退读取环境变量"}
                          value={apiKeys.bocha === "******" ? "" : apiKeys.bocha}
                          onChange={(e) => setApiKeys({ ...apiKeys, bocha: e.target.value })}
                        />
                      </label>
                    </div>
                    <div className="settings-field">
                      <label>
                        <span>DeepSeek API Key (智能分析与规划)</span>
                        <input
                          type="password"
                          placeholder={apiKeys.deepseek ? "已配置 (输入新值以修改，留空不更新)" : "未配置，将回退读取环境变量"}
                          value={apiKeys.deepseek === "******" ? "" : apiKeys.deepseek}
                          onChange={(e) => setApiKeys({ ...apiKeys, deepseek: e.target.value })}
                        />
                      </label>
                    </div>
                    <div className="settings-field">
                      <label>
                        <span>DashScope API Key (Qwen核验)</span>
                        <input
                          type="password"
                          placeholder={apiKeys.dashscope ? "已配置 (输入新值以修改，留空不更新)" : "未配置，将回退读取环境变量"}
                          value={apiKeys.dashscope === "******" ? "" : apiKeys.dashscope}
                          onChange={(e) => setApiKeys({ ...apiKeys, dashscope: e.target.value })}
                        />
                      </label>
                    </div>
                  </div>
                </div>
              )}

              {activeSettingsTab === "planning" && (
                <PromptEditorTab
                  title="规划 AI (Search Planner)"
                  description="在开始研究前，此 AI 负责解析用户输入的研究问题，识别出关注实体、时间范围，并将其拆解为互补、低重叠的中文搜索式。"
                  fixedValue={prompts.prompt_planning.fixed}
                  editableValue={prompts.prompt_planning.editable}
                  onChange={(val) => setPrompts({
                    ...prompts,
                    prompt_planning: { ...prompts.prompt_planning, editable: val }
                  })}
                />
              )}

              {activeSettingsTab === "extraction" && (
                <PromptEditorTab
                  title="抽取 AI (Claims Extractor)"
                  description="在搜索返回后，此 AI 负责阅读网页正文，从中过滤、解析出具体的业务数据、重要事件，并拆分成最小可核验的原子声明。"
                  fixedValue={prompts.prompt_extraction.fixed}
                  editableValue={prompts.prompt_extraction.editable}
                  onChange={(val) => setPrompts({
                    ...prompts,
                    prompt_extraction: { ...prompts.prompt_extraction, editable: val }
                  })}
                />
              )}

              {activeSettingsTab === "verification" && (
                <PromptEditorTab
                  title="核验 AI (Claims Verifier)"
                  description="针对抽取出的原子声明与绑定的网页证据，此 AI 独立对两者进行真实性比对核验，判断证据是否支持声明，排除幻觉。"
                  fixedValue={prompts.prompt_verification.fixed}
                  editableValue={prompts.prompt_verification.editable}
                  onChange={(val) => setPrompts({
                    ...prompts,
                    prompt_verification: { ...prompts.prompt_verification, editable: val }
                  })}
                />
              )}

              {activeSettingsTab === "analysis" && (
                <PromptEditorTab
                  title="分析 AI (Synthesis Editor)"
                  description="汇总并过滤所有已审核的支持性原子声明，将同一底层事件合并、按权重打分降序排列，最终产出符合导出格式的市场结论。"
                  fixedValue={prompts.prompt_analysis.fixed}
                  editableValue={prompts.prompt_analysis.editable}
                  onChange={(val) => setPrompts({
                    ...prompts,
                    prompt_analysis: { ...prompts.prompt_analysis, editable: val }
                  })}
                />
              )}
            </section>
          </div>
          
          <div className="settings-footer">
            <button className="settings-cancel" onClick={() => setSettingsOpen(false)}>取消</button>
            <button className="settings-save finalize-button" disabled={settingsSaving} onClick={saveSettings}>
              {settingsSaving ? "正在保存..." : "保存设置"}
            </button>
          </div>
        </div>
      </main>
    ) : !bundle ? (
      <main className="home-view">
        <div className="ambient ambient-one" /><div className="ambient ambient-two" />
        <section className="hero-copy"><div className="hero-kicker"><Sparkles size={14} /> EVIDENCE-FIRST RESEARCH</div><h1>从一个问题，抵达<br /><span>可验证的市场结论</span></h1><p>ai辅助 自动拆解任务、搜索全网、读取原文并逐句核验。每一步都可查看，每个结论都有证据。 from 张梓轩</p></section>
        <section className="search-composer">
          <textarea value={question} onChange={(event) => setQuestion(event.target.value)} rows={3} aria-label="研究问题" />
          <div className="composer-footer">
            <div className="composer-tools">
              <button onClick={() => setAdvancedOpen(!advancedOpen)} className={advancedOpen ? "active" : ""}>
                <CalendarDays size={15} />时间约束 <ChevronDown size={14} />
              </button>
              <span>{dateFrom || "不限"} 至 {dateTo || "不限"}</span>
            </div>
            <button className="start-research" onClick={() => void submit()} disabled={submitting || question.trim().length < 4}>
              {submitting ? <RefreshCw size={18} className="spin" /> : <Send size={18} />}开始研究
            </button>
          </div>
          {advancedOpen && (
            <div className="advanced-panel">
              <div className="date-pair" style={{ width: '100%' }}>
                <label style={{ flex: 1 }}>
                  <span>开始日期</span>
                  <input type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} />
                </label>
                <label style={{ flex: 1 }}>
                  <span>结束日期</span>
                  <input type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)} />
                </label>
              </div>
            </div>
          )}
        </section>
        <section className="home-promise"><div><Workflow size={17} /><span>过程可视</span></div><i /><div><Globe2 size={17} /><span>原文留档</span></div><i /><div><ShieldCheck size={17} /><span>逐句核验</span></div><i /><div><Layers3 size={17} /><span>AI 归并评分</span></div></section>
        {tasks.length > 0 && <section className="recent-strip"><span>最近研究</span>{tasks.slice(0, 3).map((task) => <button key={task.id} onClick={() => void loadTask(task.id)}><div><strong>{task.question}</strong><small>{timeText(task.createdAt)} · {statusLabel[task.status]}</small></div><ArrowRight size={15} /></button>)}</section>}
      </main>
    ) : (
      <main className="research-view">
        <section className="research-topline">
          <button className="back-home" onClick={() => setBundle(null)}><ArrowLeft size={16} />新研究</button>
          <div className="task-context"><span>研究任务 · {bundle.task.id.slice(0, 6).toUpperCase()}</span><h1>{bundle.task.question}</h1></div>
          <div className="research-actions">
            <span className={`task-state state-${bundle.task.status}`}>{!["awaiting_review", "completed", "failed"].includes(bundle.task.status) && <i />}{statusLabel[bundle.task.status]}</span>
            {pendingReview.length > 0 && <button className="finalize-button" disabled={operation !== null} onClick={() => { setStage("verifying"); setDetail({ type: "claim", item: pendingReview[0] }); }}><ShieldCheck size={15} />人工复核 {pendingReview.length}{reviewQueue.size > 0 ? ` · 已标记 ${reviewQueue.size}` : ""}</button>}
            {reviewQueue.size > 0 && <button className="finalize-button" disabled={submittingReviews || operation !== null} onClick={() => void submitAllReviews()}>{submittingReviews ? <RefreshCw size={15} className="spin" /> : <Check size={15} />}{submittingReviews ? "提交中" : `提交复核 ${reviewQueue.size} 条`}</button>}
            <button disabled={operation !== null} onClick={() => void regenerate("rewrite")}>{operation === "rewrite" ? <RefreshCw size={15} className="spin" /> : <RotateCcw size={15} />}{operation === "rewrite" ? "重写中" : "重新归并"}</button>
            <button disabled={operation !== null} onClick={() => void regenerate("research")}>{operation === "research" ? <RefreshCw size={15} className="spin" /> : <RefreshCw size={15} />}{operation === "research" ? "搜索中" : "补充搜索"}</button>
            {pendingReview.length > 0
              ? <button disabled title="完成全部人工复核后方可导出"><Download size={15} />待复核</button>
              : <button disabled={exporting} onClick={() => void exportWorkbook()}>{exporting ? <RefreshCw size={15} className="spin" /> : <Download size={15} />}{exporting ? "导出中" : "导出 XLSX"}</button>}
          </div>
        </section>

        <div className="research-body">
          <aside className="thought-rail"><div className="thought-title"><Activity size={16} /><div><span>AI 执行思路</span><small>可审计行动记录</small></div></div><div className="thought-feed">{stageEvents.length ? stageEvents.map((event, index) => <div className="thought-item" key={event.id}><span>{index + 1}</span><div><strong>{event.message}</strong><small>{timeText(event.createdAt)}</small></div></div>) : <div className="thought-empty"><Bot size={23} /><p>{stage === "planning" ? "正在理解问题边界，识别需要检索的主体和事件。" : "该阶段的详细行动记录将在执行时显示。"}</p></div>}</div><div className="audit-rule"><ShieldCheck size={15} /><p>这里展示行动计划和模型输出，不展示隐藏思维链。</p></div></aside>

          <section className="focus-area">
              <div className="focus-heading"><div><span className="focus-icon">{currentStage.icon}</span><div><span>当前聚焦 · {currentStage.short}</span><h2>{currentStage.label}</h2></div></div><div className="focus-stats"><span>{stage === "searching" ? `${bundle.sources.length} 个来源` : stage === "extracting" || stage === "verifying" ? `${bundle.claims.length} 条声明` : stage === "analyzing" ? `${bundle.conclusions.length} 条动态` : `${bundle.task.entities.length} 个主体`}</span><small>{stage === "searching" ? bundle.runtime.search : stage === "extracting" ? bundle.runtime.extractor : stage === "verifying" ? bundle.runtime.verifier : stage === "analyzing" ? `${bundle.runtime.analysis} · 评分降序` : bundle.runtime.planner}</small></div></div>
              <div className="graph-shell"><StageGraph bundle={bundle} stage={stage} onSelect={setDetail} onDelete={(conclusion) => void removeConclusion(conclusion)} deletingId={deletingConclusion} />{!["awaiting_review", "completed", "failed"].includes(bundle.task.status) && stage === stageFromStatus(bundle.task.status) && <div className="running-line"><span /><p>{statusLabel[bundle.task.status]} · {bundle.task.progress}%</p></div>}</div>
            {stage === "analyzing" && bundle.task.summary && <button className="summary-focus" onClick={() => setDetail(bundle.conclusions[0] ? { type: "conclusion", item: bundle.conclusions[0] } : null)}><Sparkles size={17} /><div><span>执行摘要</span><p>{bundle.task.summary}</p></div><ChevronRight size={17} /></button>}
          </section>
        </div>

        <nav className="stage-dock" aria-label="研究阶段">{stageMeta.map((item, index) => { const done = index < activeIndex || bundle.task.status === "completed"; const current = index === activeIndex && !["awaiting_review", "completed"].includes(bundle.task.status); return <button key={item.key} className={`${stage === item.key ? "selected" : ""} ${done ? "done" : ""} ${current ? "current" : ""}`} onClick={() => setStage(item.key)}><span>{done ? <Check size={13} /> : item.icon}</span><small>{item.short}</small>{index < stageMeta.length - 1 && <i />}</button>; })}</nav>
      </main>
    )}    {detail && bundle && <DetailDrawer detail={detail} bundle={bundle} onClose={() => setDetail(null)} onClaim={(claim) => setDetail({ type: "claim", item: claim })} onSource={(source) => setDetail({ type: "source", item: source })} onUpdateClaim={handleUpdateClaim} onQueueReview={handleQueueReview} queuedReview={detail.type === "claim" ? reviewQueue.get(detail.item.id) : undefined} onUpdateConclusion={handleUpdateConclusion} />}
  </div>;
}

function PromptEditorTab({
  title,
  description,
  fixedValue,
  editableValue,
  onChange,
}: {
  title: string;
  description: string;
  fixedValue: string;
  editableValue: string;
  onChange: (val: string) => void;
}) {
  return (
    <div className="settings-tab-panel">
      <div className="panel-header">
        <h3>{title}</h3>
        <p>{description}</p>
      </div>
      <div className="panel-fields">
        <div className="settings-field">
          <label>
            <span className="readonly-label" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Lock size={13} />
              <span>系统内置规则与约束条件 (只读部分 - 保证系统结构化解析，不可修改)</span>
            </span>
            <div className="prompt-fixed-box">
              <pre className="prompt-pre-fixed">{fixedValue}</pre>
            </div>
          </label>
        </div>
        
        <div className="settings-field" style={{ marginTop: '16px' }}>
          <label>
            <span className="editable-label">
              业务分析与指引策略 (可修改部分 - 支持自定义抽取偏好、评估打分规则等)
            </span>
            <textarea
              rows={12}
              className="prompt-editable-textarea"
              placeholder="请输入自定义的 AI 分析策略、行业知识或过滤规则..."
              value={editableValue}
              onChange={(e) => onChange(e.target.value)}
            />
          </label>
        </div>
      </div>
    </div>
  );
}
