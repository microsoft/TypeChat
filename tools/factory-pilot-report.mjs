// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { triageSnapshot } from "./factory-pilot-triage.mjs";
import { assessPullRequest, pullFields } from "./factory-pilot-pr.mjs";

const endpoint = "https://api.github.com/graphql";
const links = "https://github.com/microsoft/TypeChat";
const labels = "labels(first: 100) { nodes { name } pageInfo { hasNextPage } }";
const surfaces = {
    issue: "issues",
    pull_request: "pullRequests",
    discussion: "discussions",
};
const paths = { issue: "issues", pull_request: "pull", discussion: "discussions" };
const reasons = {
    "needs-owner-decision": "Owner decision requested",
    "draft-response": "Response requested (no draft generated)",
};

class ScanError extends Error {}

async function readPage(fetchPage, token, query, after) {
    let response;
    try {
        response = await fetchPage(endpoint, {
            method: "POST",
            redirect: "error",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ query, variables: { after } }),
            signal: AbortSignal.timeout(10_000),
        });
    } catch {
        throw new ScanError("GitHub request failed or timed out.");
    }
    if (!response.ok) throw new ScanError(`GitHub returned HTTP ${response.status}.`);
    let payload;
    try {
        payload = await response.json();
    } catch {
        throw new ScanError("GitHub returned an unreadable response.");
    }
    if (payload?.errors !== undefined &&
        (!Array.isArray(payload.errors) || payload.errors.length !== 0)) {
        throw new ScanError("GitHub returned GraphQL errors; partial data was discarded.");
    }
    return payload?.data?.repository;
}

async function scanSurface(kind, fetchPage, token) {
    const field = surfaces[kind];
    const extraFields = kind === "pull_request" ? pullFields : kind === "discussion" ? "closed" : "";
    const query = `query FactoryPilot($after: String) {
        repository(owner: "microsoft", name: "TypeChat") {
            ${field}(states: OPEN, first: 25, after: $after, orderBy: {field: CREATED_AT, direction: ASC}) {
                nodes { number ${extraFields} ${labels} }
                pageInfo { hasNextPage endCursor }
            }
        }
    }`;
    const cursors = new Set();
    const numbers = new Set();
    const records = [];
    let after = null;
    for (let page = 0; page < 20; page++) {
        const repository = await readPage(fetchPage, token, query, after);
        const connection = repository?.[field];
        if (!Array.isArray(connection?.nodes) || typeof connection.pageInfo?.hasNextPage !== "boolean") {
            throw new ScanError("Missing or invalid connection data.");
        }
        for (const node of connection.nodes) {
            if (!Number.isSafeInteger(node?.number) || node.number < 1 ||
                (kind === "discussion" && typeof node.closed !== "boolean")) {
                throw new ScanError("Invalid thread metadata.");
            }
            if (numbers.has(node.number)) throw new ScanError("A thread repeated across the scan.");
            numbers.add(node.number);
            if (kind === "discussion" && node.closed) continue;

            const threadLabels = node.labels?.nodes;
            if (node.labels?.pageInfo?.hasNextPage !== false ||
                !Array.isArray(threadLabels) || threadLabels.some(label => typeof label?.name !== "string")) {
                throw new ScanError("Missing or incomplete label data.");
            }
            const names = new Set(threadLabels.map(label => label.name));
            const record = {
                number: node.number,
                ownerDecision: names.has("factory:owner-decision"),
                needsResponse: names.has("factory:needs-response"),
            };
            records.push(kind === "pull_request" ? { ...record, ...assessPullRequest(node) } : record);
        }
        if (!connection.pageInfo.hasNextPage) return records;
        const cursor = connection.pageInfo.endCursor;
        if (typeof cursor !== "string" || !cursor || cursors.has(cursor) || !connection.nodes.length) {
            throw new ScanError("Invalid or non-advancing pagination.");
        }
        cursors.add(cursor);
        after = cursor;
    }
    throw new ScanError("Scan exceeded the 20-page limit.");
}

// The pilot workflow calls this only through tests with a synthetic transport.
export async function collectMaintainerReport(fetchPage, token) {
    if (typeof token !== "string" || !token.trim()) throw new TypeError("A GitHub read token is required.");
    const snapshot = {};
    const errors = [];
    for (const kind of Object.keys(surfaces)) {
        try {
            snapshot[kind] = await scanSurface(kind, fetchPage, token);
        } catch (error) {
            if (!(error instanceof ScanError)) throw error;
            snapshot[kind] = null;
            errors.push({ kind, reason: error.message });
        }
    }
    const { findings } = triageSnapshot(snapshot);
    const pulls = new Map((snapshot.pull_request ?? []).map(record => [record.number, record]));
    const actionPulls = new Set();
    const items = findings.map(({ kind, number, disposition }) => {
        if (kind === "pull_request") actionPulls.add(number);
        const item = { kind, number, disposition, url: `${links}/${paths[kind]}/${number}` };
        if (disposition === "ready-for-owner-approval") {
            const { reason, headSha, ownerReviewRequested } = pulls.get(number);
            return { ...item, reason, headSha, ownerReviewRequested };
        }
        if (disposition === "checks-blocked") {
            const { reason, headSha } = pulls.get(number);
            return { ...item, reason, headSha };
        }
        return { ...item, reason: reasons[disposition] };
    });
    const waiting = [];
    for (const { number, evidenceError, waitReason, headSha } of pulls.values()) {
        if (evidenceError) errors.push({ kind: "pull_request", number, reason: evidenceError });
        if (waitReason && !actionPulls.has(number)) {
            waiting.push({ kind: "pull_request", number, url: `${links}/pull/${number}`, reason: waitReason, headSha });
        }
    }
    return { status: errors.length ? "incomplete" : items.length ? "attention" : "quiet", items, waiting, errors };
}
