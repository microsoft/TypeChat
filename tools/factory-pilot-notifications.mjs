// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { ownerLogin } from "./factory-pilot-pr.mjs";

const digestSignals = new Set(["needs-owner-decision", "draft-response"]);
const kinds = new Set(["issue", "pull_request", "discussion"]);
const outcome = value => value === "confirmed" || value === "uncertain";
const sha = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const thread = item => kinds.has(item?.kind) && Number.isSafeInteger(item.number) && item.number > 0;
const threadKey = ({ kind, number }) => `${kind}:${number}`;
const signalKey = item => `${threadKey(item)}:${item.disposition}`;
const reviewKey = ({ number, headSha }) => `review:${number}:${headSha}`;

function isDay(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateHistory(history, day) {
    if (!isDay(day)) throw new TypeError("An explicit UTC digest date is required.");
    if (!Array.isArray(history?.reviewAttempts) || history.reviewAttempts.some(attempt =>
        !Number.isSafeInteger(attempt?.number) || attempt.number < 1 || !sha(attempt.headSha) || !outcome(attempt.outcome))) {
        throw new TypeError("Review delivery history is unavailable or invalid.");
    }
    if (!Array.isArray(history.digestReceipts) || history.digestReceipts.some(receipt =>
        !thread(receipt) || !digestSignals.has(receipt.disposition))) {
        throw new TypeError("Digest receipt history is unavailable or invalid.");
    }
    if (history.lastDigest !== null &&
        (!isDay(history.lastDigest?.day) || !outcome(history.lastDigest?.outcome) || history.lastDigest.day > day)) {
        throw new TypeError("The previous digest attempt is invalid or newer than this scan.");
    }
    if (history.scanAlertOutcome !== null && !outcome(history.scanAlertOutcome)) {
        throw new TypeError("Scan alert delivery history is unavailable or invalid.");
    }
}

// Plans intents only. The caller must supply real receipts before replaying a delivery.
export function planMaintainerNotifications(report, history, day) {
    validateHistory(history, day);
    if (!Array.isArray(report?.errors) || !Array.isArray(report.items) ||
        report.status !== (report.errors.length ? "incomplete" : report.items.length ? "attention" : "quiet")) {
        throw new TypeError("The maintainer report is unavailable or inconsistent.");
    }
    const plan = {
        reviewRequests: [], digest: null, scanAlert: null, holds: [],
        retainedDigestReceipts: history.digestReceipts, scanRecovered: false,
    };
    const uncertainPulls = new Set(history.reviewAttempts.filter(attempt => attempt.outcome === "uncertain").map(attempt => attempt.number));
    if (history.lastDigest?.outcome === "uncertain") plan.holds.push({ type: "digest", reason: "Reconcile the previous digest delivery." });
    if (history.scanAlertOutcome === "uncertain") plan.holds.push({ type: "scan-alert", reason: "Reconcile the previous scan alert delivery." });
    for (const number of uncertainPulls) {
        plan.holds.push({ type: "review", number, reason: "Reconcile the previous review request." });
    }
    if (report.status === "incomplete") {
        if (history.scanAlertOutcome === null) plan.scanAlert = { errors: report.errors };
        return plan;
    }
    plan.scanRecovered = history.scanAlertOutcome === "confirmed";

    const attemptedReviews = new Set(history.reviewAttempts.map(reviewKey));
    const seen = new Set();
    const digestItems = [];
    for (const item of report.items) {
        if (!thread(item) || seen.has(threadKey(item))) throw new TypeError("Invalid or duplicate maintainer report item.");
        seen.add(threadKey(item));
        if (item.disposition === "ready-for-owner-approval") {
            if (item.kind !== "pull_request" || !sha(item.headSha) || typeof item.ownerReviewRequested !== "boolean") {
                throw new TypeError("Current-head review request evidence is required.");
            }
            if (!uncertainPulls.has(item.number) && !item.ownerReviewRequested && !attemptedReviews.has(reviewKey(item))) {
                plan.reviewRequests.push({
                    id: reviewKey(item), reviewer: ownerLogin, number: item.number, headSha: item.headSha,
                    url: item.url, reason: item.reason,
                });
            }
        } else if (digestSignals.has(item.disposition)) {
            digestItems.push(item);
        } else if (item.kind !== "pull_request" || item.disposition !== "checks-blocked") {
            throw new TypeError("Unexpected maintainer report disposition.");
        }
    }

    const activeSignals = new Set(digestItems.map(signalKey));
    // A confirmed signal can alert again if it clears in a complete scan and reappears later.
    plan.retainedDigestReceipts = history.digestReceipts.filter(receipt => activeSignals.has(signalKey(receipt)));
    if (history.lastDigest?.day !== day && history.lastDigest?.outcome !== "uncertain") {
        const notified = new Set(plan.retainedDigestReceipts.map(signalKey));
        const entries = digestItems.filter(item => !notified.has(signalKey(item)));
        if (entries.length) plan.digest = { id: `digest:${day}`, day, entries };
    }
    return plan;
}
