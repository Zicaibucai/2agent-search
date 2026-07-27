export type TaskStatus = "queued" | "planning" | "searching" | "extracting" | "verifying" | "analyzing" | "awaiting_review" | "completed" | "failed";
export type VerificationStatus = "pending" | "supported" | "partial" | "contradicted" | "insufficient" | "unverifiable";

export interface ResearchTask {
  id: string;
  question: string;
  entities: string[];
  dateFrom?: string;
  dateTo?: string;
  eventTypes: string[];
  demo?: boolean;
  status: TaskStatus;
  progress: number;
  summary: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SourceDocument {
  id: string;
  taskId: string;
  title: string;
  url: string;
  domain: string;
  publishedAt?: string;
  retrievedAt: string;
  sourceTier: "A" | "B" | "C" | "D";
  sourceType: string;
  snippet: string;
  content: string;
  contentHash: string;
  fetchStatus: "fetched" | "snippet_only" | "failed";
}

export interface Claim {
  id: string;
  taskId: string;
  eventTitle: string;
  subject: string;
  text: string;
  claimType: "fact" | "inference" | "prediction" | "recommendation";
  occurredAt?: string;
  evidence: Array<{ sourceId: string; quote: string }>;
  verificationStatus: VerificationStatus;
  verificationScore: number;
  verifierReason: string;
  businessImpact: "low" | "medium" | "high" | "critical";
  humanDecision?: "accepted" | "rejected" | "corrected";
  humanNote?: string;
  correctedText?: string;
}

export interface Conclusion {
  id: string;
  taskId: string;
  category: string;
  entityName: string;
  keyDynamic: string;
  occurredAt?: string;
  impact: string;
  score: number;
  text: string;
  claimIds: string[];
  sourceIds: string[];
  humanEdited?: boolean;
}

export interface TaskEvent {
  id: string;
  taskId: string;
  stage: TaskStatus;
  message: string;
  createdAt: string;
  details?: Record<string, unknown>;
}

export interface TaskBundle {
  task: ResearchTask;
  sources: SourceDocument[];
  claims: Claim[];
  conclusions: Conclusion[];
  events: TaskEvent[];
  runtime: { demo: boolean; search: string; planner: string; extractor: string; analysis: string; verifier: string };
}

export interface Health {
  ok: boolean;
  mode: "live" | "demo";
  providers: { bocha: boolean; deepseek: boolean; dashscope: boolean };
}
