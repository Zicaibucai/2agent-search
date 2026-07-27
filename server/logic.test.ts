import assert from "node:assert/strict";
import test from "node:test";
import { claimRequiresHumanReview, isClaimEligibleForAnalysis, isEvidenceQuoteInSource, normalizeVerificationStatus } from "./logic.js";
import type { Claim, CreateTaskInput } from "./types.js";

const input: CreateTaskInput = {
  question: "测试市场动态",
  entities: [],
  eventTypes: [],
  dateFrom: "2026-06-01",
  dateTo: "2026-06-30",
};

function claim(patch: Partial<Claim> = {}): Claim {
  return {
    id: "c1",
    taskId: "t1",
    eventTitle: "中标",
    subject: "测试单位",
    text: "测试单位于六月中标某项目。",
    claimType: "fact",
    occurredAt: "2026-06-10",
    evidence: [],
    verificationStatus: "supported",
    verificationScore: 90,
    verifierReason: "证据支持",
    businessImpact: "medium",
    ...patch,
  };
}

test("evidence quote must be a literal archived excerpt after whitespace normalization", () => {
  const source = { content: "测试单位于 6 月 10 日\n中标某项目。", snippet: "" };
  assert.equal(isEvidenceQuoteInSource("6 月 10 日中标某项目", source), true);
  assert.equal(isEvidenceQuoteInSource("测试单位中标另一个项目", source), false);
  assert.equal(isEvidenceQuoteInSource("中标", source), false);
});

test("human rejection overrides a supported machine decision", () => {
  assert.equal(isClaimEligibleForAnalysis(claim({ humanDecision: "rejected" }), input), false);
});

test("accepted or corrected human decisions can admit a machine-rejected claim", () => {
  assert.equal(isClaimEligibleForAnalysis(claim({ verificationStatus: "insufficient", humanDecision: "accepted" }), input), true);
  assert.equal(isClaimEligibleForAnalysis(claim({ verificationStatus: "contradicted", humanDecision: "corrected", correctedText: "修正后的事实" }), input), true);
});

test("review requirement clears only after a human decision", () => {
  const highImpact = claim({ businessImpact: "high" });
  assert.equal(claimRequiresHumanReview(highImpact), true);
  assert.equal(claimRequiresHumanReview({ ...highImpact, humanDecision: "accepted" }), false);
});

test("out-of-range claims are excluded from analysis", () => {
  assert.equal(isClaimEligibleForAnalysis(claim({ occurredAt: "2026-05-31" }), input), false);
});

test("cumulative reports are excluded when the task window is short", () => {
  const shortInput: CreateTaskInput = { ...input, dateFrom: "2026-06-08", dateTo: "2026-06-14" };
  const cumulative = claim({ text: "该单位2026年上半年累计中标额同比增长。" });
  assert.equal(isClaimEligibleForAnalysis(cumulative, shortInput), false);
  const longInput: CreateTaskInput = { ...input, dateFrom: "2026-01-01", dateTo: "2026-06-30" };
  assert.equal(isClaimEligibleForAnalysis(cumulative, longInput), true);
});

test("claims without occurredAt are not excluded by the date filter", () => {
  assert.equal(isClaimEligibleForAnalysis(claim({ occurredAt: undefined }), input), true);
});

test("normalizeVerificationStatus falls back to insufficient for unknown values", () => {
  assert.equal(normalizeVerificationStatus("supported"), "supported");
  assert.equal(normalizeVerificationStatus("garbage"), "insufficient");
  assert.equal(normalizeVerificationStatus(undefined), "insufficient");
  assert.equal(normalizeVerificationStatus(42), "insufficient");
});

test("strong-word claims require human review even when supported", () => {
  assert.equal(claimRequiresHumanReview(claim({ text: "该单位实现了区域市场控盘。" })), true);
  assert.equal(claimRequiresHumanReview(claim({ verificationStatus: "partial" })), true);
  assert.equal(claimRequiresHumanReview(claim({ humanDecision: "rejected" })), false);
});
