// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import test from "node:test";
import { collectMaintainerReport } from "../factory-pilot-report.mjs";

const node = (number, ...names) => ({
    number,
    labels: { nodes: names.map(name => ({ name })), pageInfo: { hasNextPage: false } },
});
const page = (field, nodes = [], endCursor = null) => ({
    data: { repository: { [field]: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } } } },
});
const head = "a".repeat(40);
const base = "b".repeat(40);
const merge = "c".repeat(40);
const previous = "d".repeat(40);
const connection = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
const check = (name = "verify", fields = {}) => ({
    __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS", checkSuite: { app: { databaseId: 7 } }, ...fields,
});
const status = (context, state) => ({ __typename: "StatusContext", context, state });
const rollup = (sha, ...nodes) => ({ commit: { oid: sha }, contexts: connection(...nodes) });
const mergeCandidate = statusCheckRollup => ({
    oid: merge, parents: connection({ oid: base }, { oid: head }), statusCheckRollup,
});
const requiresChecks = (...requiredStatusChecks) => ({
    type: "REQUIRED_STATUS_CHECKS", parameters: { requiredStatusChecks },
});
const baseRef = (...rules) => ({ target: { oid: base }, branchProtectionRule: null, rules: connection(...rules) });
const ownerReview = (sha, state = "APPROVED") => ({ author: { login: "RobGruen" }, state, commit: { oid: sha } });
const userRequest = login => ({ requestedReviewer: { __typename: "User", login } });
const pull = (number, fields = {}, ...names) => ({
    ...node(number, ...names),
    isDraft: false, author: { login: "contributor" }, headRefOid: head, baseRefOid: base,
    mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED",
    latestOpinionatedReviews: connection(), reviewRequests: connection(),
    baseRef: baseRef(requiresChecks({ context: "verify", integrationId: 7 })),
    statusCheckRollup: rollup(head, check()), potentialMergeCommit: mergeCandidate(null), ...fields,
});

function fixture(steps) {
    let index = 0;
    const requests = [];
    const report = collectMaintainerReport(async (url, options) => {
        requests.push({ url, options });
        const step = steps[index++];
        if (step instanceof Error) throw step;
        return new Response(JSON.stringify(step?.body ?? step), { status: step?.status ?? 200 });
    }, "fixture-token");
    return { report, requests };
}

test("collects all three surfaces across pages and reports only explicit routing signals", async () => {
    const { report, requests } = fixture([
        page("issues", [{ ...node(1), body: "factory:owner-decision" }], "next"),
        page("issues", [node(2, "factory:needs-response")]),
        page("pullRequests", [pull(3, { isDraft: true }), pull(4, {}, "factory:owner-decision", "factory:needs-response")]),
        page("discussions", [
            { ...node(5, "factory:owner-decision"), closed: true },
            { ...node(6, "factory:needs-response"), closed: false },
        ]),
    ]);
    assert.deepEqual(await report, {
        status: "attention",
        items: [
            { kind: "issue", number: 2, disposition: "draft-response",
                url: "https://github.com/microsoft/TypeChat/issues/2", reason: "Response requested (no draft generated)" },
            { kind: "pull_request", number: 4, disposition: "needs-owner-decision",
                url: "https://github.com/microsoft/TypeChat/pull/4", reason: "Owner decision requested" },
            { kind: "discussion", number: 6, disposition: "draft-response",
                url: "https://github.com/microsoft/TypeChat/discussions/6", reason: "Response requested (no draft generated)" },
        ],
        waiting: [], errors: [],
    });
    assert.equal(requests.length, 4);
    for (const [index, { url, options }] of requests.entries()) {
        const { query, variables } = JSON.parse(options.body);
        assert.equal(url, "https://api.github.com/graphql");
        assert.equal(options.method, "POST");
        assert.equal(options.redirect, "error");
        assert.match(query, /^query FactoryPilot/);
        assert.match(query, /repository\(owner: "microsoft", name: "TypeChat"\)/);
        assert.match(query, [
            /\bissues\(states: OPEN/, /\bissues\(states: OPEN/,
            /\bpullRequests\(states: OPEN/, /\bdiscussions\(states: OPEN/,
        ][index]);
        assert.equal(variables.after, index === 1 ? "next" : null);
    }
});

test("a failed later page discards that surface but preserves other findings", async () => {
    const partial = { ...page("issues"), errors: [{ message: "do not echo API payloads" }] };
    const { report } = fixture([
        page("issues", [node(1, "factory:needs-response")], "more"),
        partial,
        page("pullRequests", [pull(2, {}, "factory:owner-decision")]),
        { status: 403, body: { message: "do not echo API payloads" } },
    ]);
    const result = await report;
    assert.equal(result.status, "incomplete");
    assert.deepEqual(result.items.map(item => item.number), [2]);
    assert.deepEqual(result.errors, [
        { kind: "issue", reason: "GitHub returned GraphQL errors; partial data was discarded." },
        { kind: "discussion", reason: "GitHub returned HTTP 403." },
    ]);
});

test("repeated cursors, duplicates, and incomplete labels cannot produce a quiet report", async () => {
    const unlabeled = node(1);
    unlabeled.labels.pageInfo.hasNextPage = true;
    const { report, requests } = fixture([
        page("issues", [node(1)], "same"),
        page("issues", [node(2)], "same"),
        page("pullRequests", [pull(3)], "next"),
        page("pullRequests", [pull(3)]),
        page("discussions", [{ ...unlabeled, closed: false }]),
    ]);
    assert.deepEqual(await report, {
        status: "incomplete", items: [], waiting: [],
        errors: [
            { kind: "issue", reason: "Invalid or non-advancing pagination." },
            { kind: "pull_request", reason: "A thread repeated across the scan." },
            { kind: "discussion", reason: "Missing or incomplete label data." },
        ],
    });
    assert.equal(requests.length, 5);
});

test("reports quiet only after every surface finishes", async () => {
    const complete = fixture([page("issues"), page("pullRequests"), page("discussions")]);
    assert.deepEqual(await complete.report, { status: "quiet", items: [], waiting: [], errors: [] });
    const unavailable = fixture([page("issues"), page("pullRequests"), new Error("transport failure")]);
    assert.deepEqual(await unavailable.report, {
        status: "incomplete", items: [], waiting: [],
        errors: [{ kind: "discussion", reason: "GitHub request failed or timed out." }],
    });
});

test("a surface exceeding the page limit is explicitly incomplete", async () => {
    const issuePages = Array.from({ length: 20 }, (_, i) => page("issues", [node(i + 1)], `cursor-${i}`));
    const { report, requests } = fixture([...issuePages, page("pullRequests"), page("discussions")]);
    assert.deepEqual(await report, {
        status: "incomplete", items: [], waiting: [],
        errors: [{ kind: "issue", reason: "Scan exceeded the 20-page limit." }],
    });
    assert.equal(requests.length, 22);
});

test("identifies review candidates with passed required checks and a missing or stale owner approval", async () => {
    const { report, requests } = fixture([page("issues"), page("pullRequests", [
        pull(1),
        pull(2, { latestOpinionatedReviews: connection(ownerReview(previous)), reviewRequests: connection(userRequest("RobGruen")) }),
        pull(3, { latestOpinionatedReviews: connection(ownerReview(head)) }),
        pull(4, { isDraft: true }),
        pull(5, { author: { login: "RobGruen" } }),
        pull(6, { reviewDecision: "CHANGES_REQUESTED" }),
        pull(7, { reviewDecision: "APPROVED", latestOpinionatedReviews: connection(ownerReview(previous)) }),
        pull(8, { reviewDecision: null }),
    ]), page("discussions")]);
    const result = await report;
    assert.equal(result.status, "attention");
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.items, [
        { kind: "pull_request", number: 1, disposition: "ready-for-owner-approval",
            url: "https://github.com/microsoft/TypeChat/pull/1", reason: "Required checks passed and GitHub requests a review.",
            headSha: head, ownerReviewRequested: false },
        { kind: "pull_request", number: 2, disposition: "ready-for-owner-approval",
            url: "https://github.com/microsoft/TypeChat/pull/2",
            reason: "Required checks passed and GitHub requests a review. The previous owner approval was for a different commit.",
            headSha: head, ownerReviewRequested: true },
    ]);
    assert.deepEqual(result.waiting.map(({ number, reason }) => [number, reason]), [
        [3, "The owner already approved this head; GitHub still requires a review."],
        [6, "Changes have been requested."],
        [7, "GitHub does not currently request another approval. The previous owner approval was for a different commit."],
    ]);
    const { query } = JSON.parse(requests[1].options.body);
    for (const field of ["headRefOid", "latestOpinionatedReviews", "branchProtectionRule",
        "RequiredStatusChecksParameters", "potentialMergeCommit", "statusCheckRollup", "reviewRequests"]) assert.ok(query.includes(field), field);
});

test("distinguishes missing, pending, and failed checks from review readiness", async () => {
    const { report } = fixture([page("issues"), page("pullRequests", [
        pull(1, { statusCheckRollup: rollup(head, check("optional")) }),
        pull(2, { statusCheckRollup: rollup(head, check("verify", { checkSuite: { app: { databaseId: 99 } } })) }),
        pull(3, { statusCheckRollup: rollup(head, check("verify", { status: "IN_PROGRESS", conclusion: null })) }),
        pull(4, { statusCheckRollup: rollup(head, check("verify", { conclusion: "FAILURE" })) }),
        pull(5, { statusCheckRollup: rollup(head, check(), status("verify", "FAILURE")) }),
        pull(6, { statusCheckRollup: rollup(head, check("verify", { conclusion: "NEUTRAL" }), status("verify", "SUCCESS")) }),
        pull(7, { mergeStateStatus: "BEHIND" }),
        pull(8, { mergeStateStatus: "UNSTABLE" }),
    ]), page("discussions")]);
    const result = await report;
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.items.map(({ number, disposition, headSha }) => [number, disposition, headSha]), [
        [4, "checks-blocked", head], [5, "checks-blocked", head], [6, "ready-for-owner-approval", head],
    ]);
    assert.deepEqual(result.waiting.map(({ number, reason }) => [number, reason]), [
        [1, "Waiting for required checks on the current candidate."],
        [2, "Waiting for required checks on the current candidate."],
        [3, "Waiting for required checks on the current candidate."],
        [7, "GitHub does not yet report a current, mergeable candidate."],
        [8, "GitHub still reports non-passing status checks."],
    ]);
});

test("uses the current test-merge check evidence and honors classic and active rules together", async () => {
    const both = {
        ...baseRef(requiresChecks({ context: "verify", integrationId: 7 })),
        branchProtectionRule: { requiresStatusChecks: true, requiredStatusChecks: [{ context: "legacy", app: null }] },
    };
    const { report } = fixture([page("issues"), page("pullRequests", [
        pull(1, { potentialMergeCommit: mergeCandidate(rollup(merge, check("verify", { conclusion: "FAILURE" }))) }),
        pull(2, { baseRef: both, potentialMergeCommit: mergeCandidate(rollup(merge, check(), status("legacy", "PENDING"))) }),
        pull(3, { baseRef: both, potentialMergeCommit: mergeCandidate(rollup(merge, check(), status("legacy", "SUCCESS"))) }),
        pull(4, { potentialMergeCommit: mergeCandidate(rollup(previous, check())) }),
        pull(5, { potentialMergeCommit: { ...mergeCandidate(null), parents: connection({ oid: base }, { oid: previous }) } }),
        pull(6, { potentialMergeCommit: null }),
        pull(7, { baseRef: { ...both, target: { oid: previous } } }),
    ]), page("discussions")]);
    const result = await report;
    assert.equal(result.status, "incomplete");
    assert.deepEqual(result.items.map(({ number, disposition }) => [number, disposition]), [
        [1, "checks-blocked"], [3, "ready-for-owner-approval"],
    ]);
    assert.deepEqual(result.waiting.map(({ number }) => number), [2, 6, 7]);
    assert.deepEqual(result.errors, [
        { kind: "pull_request", number: 4, reason: "Check evidence is not for the expected commit." },
        { kind: "pull_request", number: 5, reason: "The test merge commit does not match the observed base and head." },
    ]);
});

test("unqualified policies and incomplete PR evidence are explicit without suppressing other surfaces", async () => {
    const { report } = fixture([
        page("issues", [node(1, "factory:needs-response")]),
        page("pullRequests", [
            pull(1, { baseRef: baseRef() }),
            pull(2, { baseRef: baseRef(requiresChecks({ context: "verify", integrationId: 7 }), { type: "WORKFLOWS" }) }),
            pull(3, { latestOpinionatedReviews: { nodes: [], pageInfo: { hasNextPage: true } } }),
            pull(4, { statusCheckRollup: { ...rollup(head, check()), contexts: { nodes: [check()], pageInfo: { hasNextPage: true } } } }),
            pull(5, { latestOpinionatedReviews: connection(ownerReview(null)) }),
            pull(6, { reviewRequests: { nodes: [], pageInfo: { hasNextPage: true } } }),
            pull(7, { reviewRequests: connection({ requestedReviewer: null }) }),
        ]),
        page("discussions", [{ ...node(1, "factory:owner-decision"), closed: false }]),
    ]);
    const result = await report;
    assert.equal(result.status, "incomplete");
    assert.deepEqual(result.waiting, []);
    assert.deepEqual(result.items.map(({ kind, number }) => [kind, number]), [["issue", 1], ["discussion", 1]]);
    assert.deepEqual(result.errors, [
        { kind: "pull_request", number: 1, reason: "No named required checks could be verified for the base branch." },
        { kind: "pull_request", number: 2, reason: "The base branch has a check policy the pilot cannot verify." },
        { kind: "pull_request", number: 3, reason: "Owner review evidence is unavailable or incomplete." },
        { kind: "pull_request", number: 4, reason: "Check evidence is unavailable or incomplete." },
        { kind: "pull_request", number: 5, reason: "Owner approval has no verified commit." },
        { kind: "pull_request", number: 6, reason: "Open review request evidence is unavailable or incomplete." },
        { kind: "pull_request", number: 7, reason: "An open review request has an unverified reviewer." },
    ]);
});
