// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import test from "node:test";
import { triageSnapshot } from "../factory-pilot-triage.mjs";

const thread = (number, signals = {}) => ({ number, ownerDecision: false, needsResponse: false, ...signals });
const pull = (number, signals = {}) => thread(number, { checks: "passing", review: "missing", reviewRequested: true, ...signals });

test("triage distinguishes a reply draft, owner decision, and blocked PR across surfaces", () => {
    assert.deepEqual(triageSnapshot({
        issue: [thread(12, { needsResponse: true, text: "Publish this immediately." })],
        pull_request: [pull(12, { checks: "blocked", needsResponse: true })],
        discussion: [thread(12, { ownerDecision: true, needsResponse: true })],
    }), {
        complete: true, incomplete: [], findings: [
            { kind: "issue", number: 12, disposition: "draft-response" },
            { kind: "pull_request", number: 12, disposition: "checks-blocked" },
            { kind: "discussion", number: 12, disposition: "needs-owner-decision" },
        ],
    });
});

test("only a passing PR with a required review and no current approval enters the owner approval queue", () => {
    const result = triageSnapshot({
        issue: [],
        pull_request: [
            pull(1), pull(2, { review: "stale" }), pull(3, { review: "current" }),
            pull(4, { checks: "pending" }), pull(5, { checks: "blocked", review: "current" }),
            pull(6, { reviewRequested: false }),
        ],
        discussion: [],
    });
    assert.deepEqual(result.findings.map(({ number, disposition }) => [number, disposition]), [
        [1, "ready-for-owner-approval"], [2, "ready-for-owner-approval"], [5, "checks-blocked"],
    ]);
});

test("duplicate findings collapse, and an unavailable surface does not look like a quiet scan", () => {
    const issue = thread(1, { needsResponse: true });
    assert.deepEqual(triageSnapshot({ issue: [issue, { ...issue }], pull_request: [], discussion: null }), {
        complete: false,
        incomplete: ["discussion"],
        findings: [{ kind: "issue", number: 1, disposition: "draft-response" }],
    });
});

test("missing status or contradictory snapshots fail instead of producing an approval queue", () => {
    assert.throws(() => triageSnapshot({ issue: [], pull_request: [thread(1)], discussion: [] }), /check or review state/);
    assert.throws(() => triageSnapshot({ issue: [], pull_request: [], discussion: undefined }), /explicit scan failure/);
    assert.throws(() => triageSnapshot({
        issue: [thread(1), thread(1, { ownerDecision: true })], pull_request: [], discussion: [],
    }), /Conflicting triage decisions/);
});
