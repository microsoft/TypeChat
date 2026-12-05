// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { planMaintainerNotifications } from "./factory-pilot-notifications.mjs";

const day = "2026-12-05";
const entries = [
    { kind: "pull_request", number: 900001, disposition: "ready-for-owner-approval",
        reason: "Required checks passed and GitHub requests a review.", headSha: "a".repeat(40),
        ownerReviewRequested: false, url: "https://github.com/microsoft/TypeChat/pull/900001" },
    { kind: "discussion", number: 900002, disposition: "needs-owner-decision",
        reason: "Owner decision requested", url: "https://github.com/microsoft/TypeChat/discussions/900002" },
    { kind: "issue", number: 900003, disposition: "draft-response",
        reason: "Response requested (no draft generated)", url: "https://github.com/microsoft/TypeChat/issues/900003" },
];
const report = { status: "attention", items: entries, errors: [] };
const history = { reviewAttempts: [], digestReceipts: [], lastDigest: null, scanAlertOutcome: null };
const plan = planMaintainerNotifications(report, history, day);
const confirmed = {
    ...history,
    reviewAttempts: plan.reviewRequests.map(({ number, headSha }) => ({ number, headSha, outcome: "confirmed" })),
    digestReceipts: plan.digest.entries,
    lastDigest: { day, outcome: "confirmed" },
};
const repeated = planMaintainerNotifications(report, confirmed, day);
const incomplete = planMaintainerNotifications({
    ...report, status: "incomplete", errors: [{ kind: "discussion", reason: "Synthetic API failure" }],
}, history, day);

console.log("## TypeChat notification dry run\n\nSynthetic examples only. No notification sent.\n");
for (const { reviewer, number, reason } of plan.reviewRequests) {
    console.log(`- Would request a GitHub review from \`${reviewer}\` on fixture PR #${number}: ${reason}`);
}
console.log("\n**Would email one private digest:**\n");
for (const { kind, number, reason } of plan.digest.entries) console.log(`- Fixture ${kind} #${number}: ${reason}`);
console.log(`\n**Replay after simulated delivery:** ${repeated.reviewRequests.length} review requests, ${Number(Boolean(repeated.digest))} digests.`);
console.log(`\n**Incomplete scan:** ${Number(Boolean(incomplete.scanAlert))} separate scan alert, ${incomplete.reviewRequests.length} review requests, ${Number(Boolean(incomplete.digest))} digests.`);
