// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

const surfaces = ["issue", "pull_request", "discussion"];
const checkStates = ["passing", "pending", "blocked"];
const reviewStates = ["missing", "stale", "current"];

function route(kind, item) {
    if (!item || !Number.isSafeInteger(item.number) || item.number < 1 ||
        typeof item.ownerDecision !== "boolean" || typeof item.needsResponse !== "boolean") {
        throw new Error(`Invalid ${kind} triage record.`);
    }

    if (kind === "pull_request" &&
        (!checkStates.includes(item.checks) || !reviewStates.includes(item.review) || typeof item.reviewRequested !== "boolean")) {
        throw new Error("Missing or invalid pull request check or review state.");
    }

    if (item.ownerDecision) return "needs-owner-decision";
    if (kind === "pull_request" && item.checks === "blocked") return "checks-blocked";
    if (item.needsResponse) return "draft-response";
    if (kind === "pull_request" && item.checks === "passing" && item.reviewRequested && item.review !== "current") {
        return "ready-for-owner-approval";
    }
    return "no-maintainer-action";
}

// Accepts normalized snapshots only. No GitHub data is read or written here.
export function triageSnapshot(snapshot) {
    const incomplete = [];
    const findings = [];
    for (const kind of surfaces) {
        const items = snapshot[kind];
        if (items === null) {
            incomplete.push(kind);
            continue;
        }
        if (!Array.isArray(items)) throw new Error(`Expected a ${kind} list or explicit scan failure.`);

        const decisions = new Map();
        for (const item of items) {
            const disposition = route(kind, item);
            if (decisions.has(item.number) && decisions.get(item.number) !== disposition) {
                throw new Error(`Conflicting triage decisions for ${kind} #${item.number}.`);
            }
            decisions.set(item.number, disposition);
        }
        for (const [number, disposition] of decisions) {
            if (disposition !== "no-maintainer-action") findings.push({ kind, number, disposition });
        }
    }
    return { complete: incomplete.length === 0, incomplete, findings };
}
