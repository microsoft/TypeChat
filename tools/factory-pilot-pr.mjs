// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

export const ownerLogin = "robgruen";
const oid = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const passing = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const failed = new Set(["ACTION_REQUIRED", "CANCELLED", "FAILURE", "STALE", "STARTUP_FAILURE", "TIMED_OUT"]);
const pending = new Set(["IN_PROGRESS", "PENDING", "QUEUED", "REQUESTED", "WAITING"]);
const unsupportedCheckRules = new Set([
    "CODE_COVERAGE", "CODE_QUALITY", "CODE_SCANNING", "LICENSE_COMPLIANCE_SCANNING", "MERGE_QUEUE",
    "REQUIRED_DEPLOYMENTS", "REQUIRED_WORKFLOW_STATUS_CHECKS", "UNKNOWN", "WORKFLOWS",
]);

const rollupFields = `commit { oid }
    contexts(first: 100) {
        pageInfo { hasNextPage }
        nodes {
            __typename
            ... on CheckRun { name status conclusion checkSuite { app { databaseId } } }
            ... on StatusContext { context state }
        }
    }`;

export const pullFields = `isDraft author { login } headRefOid baseRefOid mergeable mergeStateStatus reviewDecision
    latestOpinionatedReviews(first: 50, writersOnly: true) {
        pageInfo { hasNextPage }
        nodes { author { login } state commit { oid } }
    }
    reviewRequests(first: 50) {
        pageInfo { hasNextPage }
        nodes { requestedReviewer { __typename ... on User { login } } }
    }
    baseRef {
        target { oid }
        branchProtectionRule { requiresStatusChecks requiredStatusChecks { context app { databaseId } } }
        rules(first: 50) {
            pageInfo { hasNextPage }
            nodes {
                type
                parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context integrationId } } }
            }
        }
    }
    statusCheckRollup { ${rollupFields} }
    potentialMergeCommit {
        oid parents(first: 2) { nodes { oid } pageInfo { hasNextPage } }
        statusCheckRollup { ${rollupFields} }
    }`;

class EvidenceError extends Error {}

function completeNodes(connection, reason) {
    if (!Array.isArray(connection?.nodes) || connection.pageInfo?.hasNextPage !== false) {
        throw new EvidenceError(reason);
    }
    return connection.nodes;
}

function readOwnerReview(connection, headSha) {
    const reviews = completeNodes(connection, "Owner review evidence is unavailable or incomplete.");
    let ownerReview;
    for (const review of reviews) {
        if (typeof review?.author?.login !== "string" ||
            !["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"].includes(review.state)) {
            throw new EvidenceError("Invalid review metadata.");
        }
        if (review.author.login.toLowerCase() !== ownerLogin) continue;
        if (ownerReview) throw new EvidenceError("Conflicting latest reviews for the owner.");
        ownerReview = review;
    }
    if (ownerReview?.state !== "APPROVED") return { state: "missing", changesRequested: ownerReview?.state === "CHANGES_REQUESTED" };
    if (!oid(ownerReview.commit?.oid)) throw new EvidenceError("Owner approval has no verified commit.");
    return { state: ownerReview.commit.oid === headSha ? "current" : "stale", changesRequested: false };
}

function ownerHasOpenRequest(connection) {
    const requests = completeNodes(connection, "Open review request evidence is unavailable or incomplete.");
    let requested = false;
    for (const request of requests) {
        const reviewer = request?.requestedReviewer;
        if (reviewer?.__typename === "User" && typeof reviewer.login === "string" && reviewer.login) {
            if (reviewer.login.toLowerCase() === ownerLogin) requested = true;
        } else if (!["Bot", "EnterpriseTeam", "Mannequin", "Team"].includes(reviewer?.__typename)) {
            throw new EvidenceError("An open review request has an unverified reviewer.");
        }
    }
    return requested;
}

function namedChecks(baseRef) {
    const rules = completeNodes(baseRef?.rules, "Active base-branch rule evidence is unavailable or incomplete.");
    const requirements = [];
    function addChecks(checks, appOf) {
        if (!Array.isArray(checks) || checks.length === 0) throw new EvidenceError("Required check policy has no named checks.");
        for (const check of checks) {
            const app = appOf(check);
            if (typeof check?.context !== "string" || !check.context.trim() ||
                (app !== null && (!Number.isSafeInteger(app) || app < 1))) {
                throw new EvidenceError("Required check policy has invalid context or app metadata.");
            }
            requirements.push({ name: check.context, app });
        }
    }

    for (const rule of rules) {
        if (typeof rule?.type !== "string" || !rule.type) throw new EvidenceError("Invalid active rule metadata.");
        if (unsupportedCheckRules.has(rule.type)) throw new EvidenceError("The base branch has a check policy the pilot cannot verify.");
        if (rule.type === "REQUIRED_STATUS_CHECKS") {
            addChecks(rule.parameters?.requiredStatusChecks, check => check?.integrationId);
        }
    }
    const protection = baseRef.branchProtectionRule;
    if (protection !== null) {
        if (typeof protection?.requiresStatusChecks !== "boolean") {
            throw new EvidenceError("Classic branch protection evidence is unavailable.");
        }
        if (protection.requiresStatusChecks) {
            addChecks(protection.requiredStatusChecks, check => check?.app === null ? null : check?.app?.databaseId);
        }
    }
    if (!requirements.length) throw new EvidenceError("No named required checks could be verified for the base branch.");
    return requirements;
}

function checkResult(node) {
    if (node?.__typename === "StatusContext" && typeof node.context === "string" && node.context) {
        if (node.state === "SUCCESS") return "passing";
        if (node.state === "EXPECTED" || node.state === "PENDING") return "pending";
        if (node.state === "ERROR" || node.state === "FAILURE") return "blocked";
    }
    if (node?.__typename === "CheckRun" && typeof node.name === "string" && node.name) {
        const app = node.checkSuite?.app;
        if (app === null || (Number.isSafeInteger(app?.databaseId) && app.databaseId > 0)) {
            if (node.status === "COMPLETED" && passing.has(node.conclusion)) return "passing";
            if (node.status === "COMPLETED" && failed.has(node.conclusion)) return "blocked";
            if (pending.has(node.status) && node.conclusion === null) return "pending";
        }
    }
    throw new EvidenceError("Invalid check or commit status metadata.");
}

function assessChecks(pr, requirements) {
    const merge = pr.potentialMergeCommit;
    if (merge === null) return "pending"; // GitHub has not generated the test merge yet.
    const parents = completeNodes(merge?.parents, "Test merge commit evidence is unavailable or incomplete.");
    if (!oid(merge.oid) || parents.length !== 2 ||
        parents[0]?.oid !== pr.baseRefOid || parents[1]?.oid !== pr.headRefOid) {
        throw new EvidenceError("The test merge commit does not match the observed base and head.");
    }
    // When GitHub reports checks on the test merge, do not substitute a green head result.
    const source = merge.statusCheckRollup === null ? pr.statusCheckRollup : merge.statusCheckRollup;
    const expectedOid = merge.statusCheckRollup === null ? pr.headRefOid : merge.oid;
    if (source === null) return "pending";
    if (source?.commit?.oid !== expectedOid) throw new EvidenceError("Check evidence is not for the expected commit.");
    const nodes = completeNodes(source.contexts, "Check evidence is unavailable or incomplete.");
    const results = nodes.map(node => {
        const result = checkResult(node);
        return node.__typename === "StatusContext"
            ? { name: node.context, legacy: true, result }
            : { name: node.name, app: node.checkSuite.app?.databaseId, result };
    });

    let waiting = false;
    for (const requirement of requirements) {
        const matching = results.filter(result => result.name === requirement.name);
        const eligible = matching.filter(result => requirement.app === null || result.app === requirement.app);
        // A same-name GitHub check and legacy commit status must both pass.
        const relevant = requirement.app === null ? eligible : [...eligible, ...matching.filter(result => result.legacy)];
        if (relevant.some(result => result.result === "blocked")) return "blocked";
        if (!eligible.length || relevant.some(result => result.result === "pending")) waiting = true;
    }
    return waiting ? "pending" : "passing";
}

export function assessPullRequest(pr) {
    const idle = { checks: "pending", review: "missing", reviewRequested: false };
    try {
        if (typeof pr.isDraft !== "boolean" || typeof pr.author?.login !== "string") {
            throw new EvidenceError("Pull request author or draft state is unavailable.");
        }
        if (pr.isDraft || pr.author.login.toLowerCase() === ownerLogin) return idle;
        if (!oid(pr.headRefOid) || !oid(pr.baseRefOid) ||
            ![null, "APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(pr.reviewDecision)) {
            throw new EvidenceError("Pull request head, base, or review decision is unavailable.");
        }
        const headSha = pr.headRefOid;
        const review = readOwnerReview(pr.latestOpinionatedReviews, headSha);
        const stale = review.state === "stale" ? " The previous owner approval was for a different commit." : "";
        const wait = reason => ({ ...idle, headSha, waitReason: reason + stale });
        if (review.changesRequested || pr.reviewDecision === "CHANGES_REQUESTED") return wait("Changes have been requested.");
        if (pr.reviewDecision !== "REVIEW_REQUIRED") {
            return stale ? wait("GitHub does not currently request another approval.") : idle;
        }
        if (review.state === "current") return wait("The owner already approved this head; GitHub still requires a review.");
        if (!["MERGEABLE", "CONFLICTING", "UNKNOWN"].includes(pr.mergeable) ||
            !["BEHIND", "BLOCKED", "CLEAN", "DIRTY", "DRAFT", "HAS_HOOKS", "UNKNOWN", "UNSTABLE"].includes(pr.mergeStateStatus)) {
            throw new EvidenceError("Pull request mergeability evidence is unavailable.");
        }
        if (pr.mergeable !== "MERGEABLE" || !["BLOCKED", "CLEAN", "UNSTABLE"].includes(pr.mergeStateStatus)) {
            return wait("GitHub does not yet report a current, mergeable candidate.");
        }
        if (!oid(pr.baseRef?.target?.oid)) throw new EvidenceError("The live base-branch commit is unavailable.");
        if (pr.baseRef.target.oid !== pr.baseRefOid) return wait("The base branch moved during check evaluation.");
        const checks = assessChecks(pr, namedChecks(pr.baseRef));
        if (checks === "pending") return wait("Waiting for required checks on the current candidate.");
        if (checks === "passing" && pr.mergeStateStatus === "UNSTABLE") {
            return wait("GitHub still reports non-passing status checks.");
        }
        return {
            checks, headSha, review: review.state, reviewRequested: true,
            reason: (checks === "blocked" ? "A required check failed." : "Required checks passed and GitHub requests a review.") + stale,
            ...(checks === "passing" && { ownerReviewRequested: ownerHasOpenRequest(pr.reviewRequests) }),
        };
    } catch (error) {
        if (!(error instanceof EvidenceError)) throw error;
        return { ...idle, evidenceError: error.message };
    }
}
