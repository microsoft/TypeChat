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
        page("pullRequests", [node(3), node(4, "factory:owner-decision", "factory:needs-response")]),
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
        errors: [],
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
        page("pullRequests", [node(2, "factory:owner-decision")]),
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
        page("pullRequests", [node(3)], "next"),
        page("pullRequests", [node(3)]),
        page("discussions", [{ ...unlabeled, closed: false }]),
    ]);
    assert.deepEqual(await report, {
        status: "incomplete", items: [],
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
    assert.deepEqual(await complete.report, { status: "quiet", items: [], errors: [] });
    const unavailable = fixture([page("issues"), page("pullRequests"), new Error("transport failure")]);
    assert.deepEqual(await unavailable.report, {
        status: "incomplete", items: [],
        errors: [{ kind: "discussion", reason: "GitHub request failed or timed out." }],
    });
});

test("a surface exceeding the page limit is explicitly incomplete", async () => {
    const issuePages = Array.from({ length: 20 }, (_, i) => page("issues", [node(i + 1)], `cursor-${i}`));
    const { report, requests } = fixture([...issuePages, page("pullRequests"), page("discussions")]);
    assert.deepEqual(await report, {
        status: "incomplete", items: [],
        errors: [{ kind: "issue", reason: "Scan exceeded the 20-page limit." }],
    });
    assert.equal(requests.length, 22);
});
