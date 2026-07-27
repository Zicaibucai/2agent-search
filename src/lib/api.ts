import type { Claim, Health, ResearchTask, TaskBundle } from "./types";

// 后端设置 ZHUXUN_AUTH_TOKEN 时，把令牌填在这里（生产构建用 VITE_API_TOKEN 环境变量注入）。
const API_TOKEN = import.meta.env.VITE_API_TOKEN || "";

function authHeaders(): Record<string, string> {
  return API_TOKEN ? { Authorization: `Bearer ${API_TOKEN}` } : {};
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...authHeaders(), ...(init?.headers || {}) },
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(data.error || `请求失败：${response.status}`);
  }
  return response.json() as Promise<T>;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export const api = {
  health: () => request<Health>("/api/health"),
  listTasks: () => request<{ tasks: ResearchTask[] }>("/api/tasks"),
  getTask: (id: string) => request<TaskBundle>(`/api/tasks/${id}`),
  createTask: (payload: {
    question: string;
    entities: string[];
    dateFrom?: string;
    dateTo?: string;
    eventTypes: string[];
    demo?: boolean;
  }) => request<{ task: ResearchTask }>("/api/tasks", { method: "POST", body: JSON.stringify(payload) }),
  regenerate: (id: string, mode: "rewrite" | "research") =>
    request<{ ok: boolean }>(`/api/tasks/${id}/regenerate`, { method: "POST", body: JSON.stringify({ mode }) }),
  deleteConclusion: (id: string) => request<{ ok: boolean }>(`/api/conclusions/${id}`, { method: "DELETE" }),
  reviewClaim: (id: string, payload: {
    decision: "accepted" | "rejected" | "corrected";
    note?: string;
    correctedText?: string;
  }) => request<{ claim: Claim; taskId: string }>(`/api/claims/${id}/review`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  }),

  getSettings: () => request<{
    apiKeys: { bocha: string; deepseek: string; dashscope: string };
    prompts: {
      prompt_planning: { fixed: string; editable: string };
      prompt_extraction: { fixed: string; editable: string };
      prompt_verification: { fixed: string; editable: string };
      prompt_analysis: { fixed: string; editable: string };
    };
  }>("/api/settings"),
  updateSettings: (payload: {
    apiKeys: { bocha: string; deepseek: string; dashscope: string };
    prompts: {
      prompt_planning_editable: string;
      prompt_extraction_editable: string;
      prompt_verification_editable: string;
      prompt_analysis_editable: string;
    };
  }) => request<{ ok: boolean }>("/api/settings", { method: "POST", body: JSON.stringify(payload) }),
  updateConclusion: (id: string, payload: { keyDynamic: string; impact: string }) =>
    request<{ ok: boolean }>(`/api/conclusions/${id}`, { method: "PATCH", body: JSON.stringify(payload) }),
  reviewClaimsBatch: (taskId: string, decisions: Array<{
    claimId: string;
    decision: "accepted" | "rejected" | "corrected";
    note?: string;
    correctedText?: string;
  }>) => request<{ ok: boolean; reviewed: number; taskId: string }>(`/api/tasks/${taskId}/review`, {
    method: "POST",
    body: JSON.stringify({ decisions }),
  }),
  exportTask: async (taskId: string) => {
    const response = await fetch(`/api/tasks/${taskId}/export`, { headers: authHeaders() });
    if (!response.ok) {
      const data = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(data.error || `导出失败：${response.status}`);
    }
    const disposition = response.headers.get("Content-Disposition") || "";
    const filename = /filename="([^"]+)"/.exec(disposition)?.[1] || `market-intelligence-${taskId.slice(0, 8)}.xlsx`;
    triggerDownload(await response.blob(), filename);
  },
};
