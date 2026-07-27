import type { Claim, CreateTaskInput, SourceDocument, VerificationStatus } from "./types.js";

const cumulativeKeywords = [
  "上半年", "下半年", "1-6月", "1月至6月", "前六个月", "年中报告", "半年度",
  "一季度", "二季度", "三季度", "四季度", "1-3月", "1-9月", "前三季度",
  "年报", "季报", "累计", "总量合计", "报告期内", "半年报", "中期报告", "合计",
];

const validVerificationStatuses = new Set<VerificationStatus>([
  "pending", "supported", "partial", "contradicted", "insufficient", "unverifiable",
]);

export function normalizeEvidenceText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, "").trim();
}

export function isEvidenceQuoteInSource(
  quote: string,
  source: Pick<SourceDocument, "content" | "snippet">,
): boolean {
  const normalizedQuote = normalizeEvidenceText(quote);
  if (normalizedQuote.length < 4) return false;
  const archivedText = normalizeEvidenceText(`${source.content || ""} ${source.snippet || ""}`);
  return archivedText.includes(normalizedQuote);
}

export function normalizeVerificationStatus(value: unknown): VerificationStatus {
  return typeof value === "string" && validVerificationStatuses.has(value as VerificationStatus)
    ? value as VerificationStatus
    : "insufficient";
}

export function claimRequiresHumanReview(claim: Claim): boolean {
  if (claim.humanDecision) return false;
  return (
    claim.verificationStatus !== "supported" ||
    claim.businessImpact === "high" ||
    claim.businessImpact === "critical" ||
    /(控盘|垄断|排他|必然|唯一|全面领先|重大威胁)/.test(claim.text)
  );
}

export function isClaimEligibleForAnalysis(claim: Claim, input: CreateTaskInput): boolean {
  if (claim.humanDecision === "rejected") return false;

  const isStatusOk =
    claim.humanDecision === "accepted" ||
    claim.humanDecision === "corrected" ||
    claim.verificationStatus === "supported" ||
    claim.verificationStatus === "partial";
  if (!isStatusOk) return false;

  if (input.dateFrom && input.dateTo) {
    const from = Date.parse(`${input.dateFrom}T00:00:00Z`);
    const to = Date.parse(`${input.dateTo}T00:00:00Z`);
    if (Number.isFinite(from) && Number.isFinite(to)) {
      const diffDays = Math.ceil(Math.abs(to - from) / 86_400_000);
      const text = `${claim.text} ${claim.eventTitle || ""}`.toLowerCase();
      if (diffDays <= 7 && cumulativeKeywords.some((keyword) => text.includes(keyword))) return false;
    }

    const occurredAt = claim.occurredAt?.trim();
    if (occurredAt && /^\d{4}-\d{2}-\d{2}$/.test(occurredAt)) {
      if (occurredAt < input.dateFrom || occurredAt > input.dateTo) return false;
    }
  }

  return true;
}
