// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import test from "node:test";
import { planMaintainerNotifications } from "../factory-pilot-notifications.mjs";

const day = "2026-12-05";
const tomorrow = "2026-12-06";
const head = "a".repeat(40);
const previous = "b".repeat(40);
const routes = { issue: "issues", pull_request: "pull", discussion: "discussions" };
const item = (kind, number, disposition, reason = "Fixture reason") => ({
    kind, number, disposition, reason, url: `https://github.com/microsoft/TypeChat/${routes[kind]}/${number}`,
});
const ready = (number, fields = {}) => ({
    ...item("pull_request", number, "ready-for-owner-approval"), headSha: head, ownerReviewRequested: false, ...fields,
});
const report = (...items) => ({ status: items.length ? "attention" : "quiet", items, errors: [] });
const failed = { status: "incomplete", items: [ready(1)], errors: [{ kind: "discussion", reason: "Scan interrupted." }] };
const history = (fields = {}) => ({
    reviewAttempts: [], digestReceipts: [], lastDigest: null, scanAlertOutcome: null, ...fields,
});

test("plans one direct owner review request and one combined exception digest without treating blocked checks as email", () => {
    const reply = item("issue", 5, "draft-response", "Response requested");
    const decision = item("discussion", 5, "needs-owner-decision", "Owner decision requested");
    const plan = planMaintainerNotifications(report(ready(1), ready(2, { ownerReviewRequested: true }),
        reply, decision, item("pull_request", 3, "checks-blocked")), history(), day);
    assert.deepEqual(plan.reviewRequests, [{
        id: `review:1:${head}`, reviewer: "robgruen", number: 1, headSha: head,
        url: "https://github.com/microsoft/TypeChat/pull/1", reason: "Fixture reason",
    }]);
    assert.deepEqual(plan.digest, { id: `digest:${day}`, day, entries: [reply, decision] });
    assert.equal(plan.scanAlert, null);
});

test("does not re-request a confirmed head but allows a new head when no owner request is open", () => {
    const snapshot = report(ready(1), ready(2), ready(3, { ownerReviewRequested: true }));
    const seen = history({ reviewAttempts: [
        { number: 1, headSha: head, outcome: "confirmed" },
        { number: 2, headSha: previous, outcome: "confirmed" },
        { number: 3, headSha: previous, outcome: "confirmed" },
    ] });
    assert.deepEqual(planMaintainerNotifications(snapshot, seen, tomorrow).reviewRequests.map(({ number }) => number), [2]);
});

test("a confirmed digest stays quiet on replay, waits until the next UTC day for new items, and includes only changed signals", () => {
    const first = item("issue", 1, "draft-response");
    const unchanged = item("discussion", 4, "needs-owner-decision");
    const changed = item("issue", 1, "needs-owner-decision");
    const added = item("discussion", 2, "draft-response");
    const delivered = history({
        lastDigest: { day, outcome: "confirmed" },
        digestReceipts: [first, unchanged],
    });
    assert.equal(planMaintainerNotifications(report(first, unchanged), delivered, tomorrow).digest, null);
    const withChanges = report(changed, unchanged, added);
    assert.equal(planMaintainerNotifications(withChanges, delivered, day).digest, null);
    const next = planMaintainerNotifications(withChanges, delivered, tomorrow);
    assert.deepEqual(next.digest, { id: `digest:${tomorrow}`, day: tomorrow, entries: [changed, added] });
    assert.deepEqual(next.retainedDigestReceipts, [unchanged]);
    assert.deepEqual(delivered.digestReceipts, [first, unchanged]);
});

test("a failed scan sends a separate alert once, preserves receipts, and does not send regular notifications", () => {
    const reply = item("issue", 5, "draft-response");
    const seen = history({ digestReceipts: [reply] });
    const first = planMaintainerNotifications(failed, seen, day);
    assert.deepEqual(first.scanAlert, { errors: failed.errors });
    assert.deepEqual(first.reviewRequests, []);
    assert.equal(first.digest, null);
    assert.deepEqual(first.retainedDigestReceipts, [reply]);

    const alerted = { ...seen, scanAlertOutcome: "confirmed" };
    const repeated = planMaintainerNotifications(failed, alerted, tomorrow);
    assert.equal(repeated.scanAlert, null);
    assert.equal(repeated.scanRecovered, false);
    const recovered = planMaintainerNotifications(report(), alerted, tomorrow);
    assert.equal(recovered.scanRecovered, true);
    assert.equal(recovered.digest, null);
    assert.deepEqual(recovered.retainedDigestReceipts, []);

    const afterRecovery = { ...alerted, scanAlertOutcome: null, digestReceipts: recovered.retainedDigestReceipts };
    assert.ok(planMaintainerNotifications(failed, afterRecovery, tomorrow).scanAlert);
    assert.deepEqual(planMaintainerNotifications(report(reply), afterRecovery, tomorrow).digest.entries, [reply]);
});

test("an uncertain delivery is held for reconciliation even on a new day or new PR head", () => {
    const seen = history({
        lastDigest: { day, outcome: "uncertain" },
        reviewAttempts: [{ number: 1, headSha: previous, outcome: "uncertain" }],
        scanAlertOutcome: "uncertain",
    });
    const result = planMaintainerNotifications(report(ready(1), ready(2), item("issue", 3, "draft-response")), seen, tomorrow);
    assert.deepEqual(result.reviewRequests.map(({ number }) => number), [2]);
    assert.equal(result.digest, null);
    assert.equal(result.scanRecovered, false);
    assert.deepEqual(result.holds.map(({ type, number }) => [type, number]), [
        ["digest", undefined], ["scan-alert", undefined], ["review", 1],
    ]);
    const incomplete = planMaintainerNotifications(failed, seen, tomorrow);
    assert.equal(incomplete.scanAlert, null);
    assert.deepEqual(incomplete.holds, result.holds);
});

test("missing receipts, missing request evidence, and inconsistent reports do not default to sending", () => {
    assert.throws(() => planMaintainerNotifications(report(ready(1)), {}, day), /delivery history/);
    assert.throws(() => planMaintainerNotifications(report(ready(1, { ownerReviewRequested: undefined })), history(), day),
        /review request evidence/);
    assert.throws(() => planMaintainerNotifications({ ...failed, status: "quiet" }, history(), day), /inconsistent/);
    assert.throws(() => planMaintainerNotifications(report(), history({ lastDigest: { day: tomorrow, outcome: "confirmed" } }), day),
        /newer than this scan/);
});
