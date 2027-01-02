// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { ACTIONS_BOT_ID, OWNER, REPOSITORY, createCandidateScan, writeJson } from "../discussion-draft.mjs";
import { ciEvidence, collectQueue, nextCISlot, reserveReview, reserveWindow, reviewBudget, route, url } from "../pr-queue.mjs";
import { checkedReview, planReviews, prepareReview, recordUsage, reviewText, selectBatch, stageTriage } from "../pr-triage.mjs";
import { decisionArtifact, publishTask, reserveTask } from "../pr-inbox.mjs";

const workflow = name => parse(fs.readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8"));
const controller = workflow("pr-review");
const worker = workflow("pr-triage.lock");
const base = "a".repeat(40);
const head = "b".repeat(40);
const old = "c".repeat(40);
const merge = "e".repeat(40);
const owner = { __typename: "User", login: OWNER.login, databaseId: OWNER.id };
const bot = { __typename: "Bot", login: "github-actions", id: ACTIONS_BOT_ID };
const policy = "The project direction owner is **@robgruen**.";
const updatedAt = "2020-12-01T12:00:00Z";
const page = nodes => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } });

function pull(number = 31) {
    return {
        number, id: `PR_${number}`, state: "OPEN", title: "fix: preserve input", locked: false, isDraft: false,
        author: { __typename: "User", login: "contributor", databaseId: 9 },
        baseRefName: "main", baseRefOid: old, headRefName: "fix", headRefOid: head, headRepository: { databaseId: 123 },
        updatedAt, mergeable: "MERGEABLE", labels: page([]), closingIssuesReferences: page([]),
        reviews: page([{ author: owner, state: "CHANGES_REQUESTED", commit: { oid: old } }]),
        files: page([{ path: "typescript/test/schema.test.ts" }]),
    };
}

function runs() {
    return ["ci.js", "ci.python"].map((file, index) => ({
        id: 10 + index, event: "pull_request", path: `.github/workflows/${file}.yml`, status: "completed", conclusion: "success",
        repository: { id: REPOSITORY.id }, head_repository: { id: 123 }, head_branch: "fix",
        head_sha: head, run_attempt: 2, created_at: updatedAt, pull_requests: [],
    }));
}

function fixture(t, runId = 100) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "typechat-pr-review-"));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const context = {
        runId, eventName: "schedule", ref: "refs/heads/main", sha: base,
        payload: { repository: { id: REPOSITORY.id, full_name: "microsoft/TypeChat", private: false, default_branch: "main" } },
    };
    const env = {
        RUNNER_TEMP: temp, GITHUB_WORKSPACE: temp, GITHUB_RUN_ATTEMPT: "1", TYPECHAT_OUTPUT_TYPES: "noop",
        GITHUB_WORKFLOW_REF: "microsoft/TypeChat/.github/workflows/pr-review.yml@refs/heads/main",
        TYPECHAT_PR_REVIEW_ENABLED: "true", TYPECHAT_PR_REVIEW_ISSUES_ENABLED: "true",
    };
    const run = { id: context.runId, head_repository_id: REPOSITORY.id, repository_id: REPOSITORY.id,
        head_branch: "main", head_sha: base };
    const state = {
        pulls: [pull()], runs: runs(), issues: [], comments: [], links: [], artifacts: [], base,
        receipt: { id: 20, name: `typechat-pr-checked-31-${head}`, workflow_run: run,
            expired: false, size_in_bytes: 1024, created_at: "2020-12-01T12:00:03Z" },
        reviewRun: { id: run.id, workflow_id: 900, path: ".github/workflows/pr-review.yml",
            event: "schedule", status: "completed", conclusion: "success", run_attempt: 1, head_branch: "main", head_sha: base,
            repository: { id: REPOSITORY.id }, head_repository: { id: REPOSITORY.id } },
        exportJob: { id: 200, name: "Review PR 31 / Check independent review", conclusion: "success",
            run_id: run.id, run_attempt: 1, head_sha: base, started_at: updatedAt, completed_at: "2020-12-01T12:00:05Z",
            steps: [{ name: "Keep checked decision for PR 31", conclusion: "success" }] },
        availableLabels: ["Bug", "Language: TypeScript", "breaking-change", "migration-required"], labelWrites: [],
        thread: { id: "PR_31", headRefOid: head, updatedAt, body: "Fix this case.", comments: page([]),
            potentialMergeCommit: { oid: merge, parents: page([{ oid: base }, { oid: head }]) },
            reviews: page([{ state: "CHANGES_REQUESTED", body: "Add a test." }]), reviewThreads: page([]) },
        patch: { filename: "typescript/test/schema.test.ts", status: "modified", additions: 1, deletions: 1,
            patch: "@@ -12 +12 @@\n-before\n+after" },
        report: {
            number: 31, head, scope: "in_scope", scopeReason: "G2. Validation remains reliable.",
            summary: "Fix an omitted value.", recommendation: "request_changes", nextStep: "Check optional values.",
            mainImpact: "The override is still missing on main.", queueImpact: [],
            tests: "A regression test covers required fields.", feedback: ["A test was added."], limitations: [], labels: [],
            findings: [{ path: "typescript/test/schema.test.ts", line: 12, problem: "Optional fields still fail.", suggestion: "Test absence." }],
        },
    };
    const data = value => ({ data: value });
    const outputs = {};
    const core = {
        setOutput(key, value) { outputs[key] = value; },
        summary: { addRaw(text) { return { async write() { state.summary = text; } }; } },
    };
    function artifacts(name, page = 1, perPage = 2) {
        const matches = state.artifacts.filter(item => item.name === name);
        return data({ artifacts: matches.slice((page - 1) * perPage, page * perPage), total_count: matches.length });
    }
    const github = {
        graphql: async (query, variables) => {
            if (query.includes("ReviewInventory")) {
                const items = query.includes("page:pullRequests") ? state.pulls : state.issues;
                return { repository: { databaseId: REPOSITORY.id, isPrivate: false, defaultBranchRef: {
                    name: "main", target: { oid: state.base },
                }, page: page(items) } };
            }
            if (query.includes("ReviewConversation")) {
                const pr = state.pulls.find(item => item.number === variables.number);
                const thread = pr.id === state.thread.id ? state.thread :
                    { ...state.thread, id: pr.id, headRefOid: pr.headRefOid, updatedAt: pr.updatedAt };
                return { repository: { pullRequest: thread } };
            }
            if (query.includes("ReviewLabelTarget")) {
                return { repository: { databaseId: REPOSITORY.id, isPrivate: false, defaultBranchRef: {
                    name: "main", target: { oid: state.base },
                }, labels: page(state.availableLabels.map(name => ({ name }))),
                pullRequest: state.pulls.find(pr => pr.number === variables.number) } };
            }
            if (query.includes("DiscussionPilotThread")) {
                const issue = state.issues.find(item => item.number === variables.number);
                return { repository: { target: { ...issue, title: "CI", state: "OPEN", url: `${url}/issues/${issue.number}`,
                    repository: { nameWithOwner: "microsoft/TypeChat", isPrivate: false }, comments: page(state.comments) } } };
            }
            assert.match(query, /addCloseIssueReferences/);
            assert.deepEqual(variables, { issue: "I_task", pr: "PR_31" });
            state.links.push(variables);
            state.pulls[0].closingIssuesReferences = page([{
                id: variables.issue, number: 91, url: `${url}/issues/91`, repository: { nameWithOwner: "microsoft/TypeChat" },
            }]);
            return { addCloseIssueReferences: { issue: { id: variables.issue,
                closedByPullRequestsReferences: page([{ id: variables.pr }]) } } };
        },
        rest: {
            git: { getTree: async () => data({ truncated: false, tree: [
                { path: "GOALS.md", sha: old, mode: "100644", type: "blob" },
            ] }) },
            repos: { getContent: async () => data({ type: "file", sha: old, encoding: "base64", size: policy.length,
                content: Buffer.from(policy).toString("base64") }) },
            pulls: { listFiles: async () => data([state.patch]) },
            actions: {
                listWorkflowRunsForRepo: async request => {
                    assert.equal(request.event, "pull_request");
                    assert.ok(state.pulls.some(pr => pr.headRefOid === request.head_sha));
                    return data({ workflow_runs: state.runs, total_count: state.runs.length });
                },
                listArtifactsForRepo: async ({ name, page, per_page }) => artifacts(name, page, per_page),
                getWorkflow: async ({ workflow_id }) => {
                    assert.equal(workflow_id, "pr-review.yml");
                    return data({ id: 900, path: ".github/workflows/pr-review.yml" });
                },
                getWorkflowRunAttempt: async ({ run_id, attempt_number }) => {
                    assert.equal(run_id, run.id);
                    assert.equal(attempt_number, 1);
                    return data(state.reviewRun);
                },
                listWorkflowRunArtifacts: async ({ name, run_id, page, per_page }) => {
                    if (name) return artifacts(name);
                    const matches = state.artifacts.filter(item => item.workflow_run.id === run_id);
                    return data({ artifacts: matches.slice((page - 1) * per_page, page * per_page), total_count: matches.length });
                },
                getArtifact: async ({ artifact_id }) => data(state.artifacts.find(artifact => artifact.id === artifact_id)),
                listJobsForWorkflowRunAttempt: async ({ run_id, attempt_number }) => {
                    assert.equal(run_id, run.id);
                    assert.equal(attempt_number, 1);
                    return data({ total_count: 1, jobs: [state.exportJob] });
                },
            },
            issues: {
                getLabel: async () => data({ name: "pr-review" }),
                addLabels: async ({ issue_number, labels, ...repo }) => {
                    assert.deepEqual(repo, { owner: REPOSITORY.owner, repo: REPOSITORY.repo });
                    state.labelWrites.push({ issue_number, labels });
                    const pr = state.pulls.find(item => item.number === issue_number);
                    pr.labels = page([...pr.labels.nodes, ...labels.map(name => ({ name }))]);
                    return data(pr.labels.nodes);
                },
                checkUserCanBeAssigned: async () => ({ status: 204 }),
                create: async input => {
                    assert.deepEqual(input.labels, ["pr-review"]);
                    assert.deepEqual(input.assignees, ["robgruen"]);
                    const issue = { id: "I_task", number: 91, body: input.body, author: bot, closed: false, locked: false, lastEditedAt: null };
                    state.issues.push(issue);
                    return data({ ...input, number: issue.number, state: "open", node_id: issue.id,
                        html_url: `${url}/issues/91`, user: { node_id: ACTIONS_BOT_ID },
                        labels: [{ name: "pr-review" }], assignees: [OWNER] });
                },
                createComment: async ({ issue_number, body }) => {
                    assert.equal(issue_number, 91);
                    const comment = { body, id: "IC_1", url: `${url}/issues/91#issuecomment-1`, author: bot,
                        isMinimized: false, createdAt: updatedAt, updatedAt, lastEditedAt: null };
                    state.comments.push(comment);
                    return data({ body, node_id: comment.id, html_url: comment.url });
                },
            },
        },
    };
    const plan = async () => {
        await planReviews(github, context, env, core);
        const [task] = JSON.parse(outputs.tasks ?? "[]");
        if (task) Object.assign(env, { TYPECHAT_PR: String(task.number), TYPECHAT_HEAD: task.head,
            TYPECHAT_SNAPSHOT: task.snapshot, TYPECHAT_KIND: task.kind });
        return task;
    };
    const stage = () => {
        const dir = path.join(env.RUNNER_TEMP, "typechat-pr-triage");
        writeJson(dir, "pr-triage.json", state.report);
        const hash = stageTriage(env.RUNNER_TEMP, path.join(env.RUNNER_TEMP, "detection"), context, env);
        writeJson(path.join(env.RUNNER_TEMP, "typechat-triage-scan"), "scan.json", createCandidateScan(hash, "success", runId, 1));
        return path.join(dir, "pr-triage.json");
    };
    const check = async () => {
        await prepareReview(github, context, env);
        stage();
        const text = await checkedReview(github, context, env);
        state.artifacts.push(state.receipt);
        assert.equal(await decisionArtifact(github, context, env), 20);
        return text;
    };
    const uploadIntent = name => {
        if (!name) return "";
        const id = runId * 100 + state.artifacts.length;
        state.artifacts.push({ id, name, workflow_run: run, expired: false,
            expires_at: new Date(Date.now() + 7 * 86400000).toISOString() });
        return String(id);
    };
    const reserve = async () => {
        const names = await reserveTask(github, context, env);
        env.TYPECHAT_LABEL_INTENT_ID = uploadIntent(names?.labels);
        env.TYPECHAT_ISSUE_INTENT_ID = uploadIntent(names?.issue);
    };
    return { state, github, context, env, outputs, plan, stage, check, reserve, publish: () => publishTask(github, context, env) };
}

test("only a changed, quiet contributor revision is due for re-review", () => {
    const pr = pull();
    const now = Date.parse(updatedAt) + 30 * 60000;
    assert.ok(route(pr, null, now - 1).wait);
    assert.equal(route(pr, null, now).rank, "P1");
    for (const change of [{ isDraft: true }, { state: "CLOSED" }, { author: owner }, { mergeable: "CONFLICTING" },
        { baseRefName: "feature" }, { headRepository: null }, { reviews: page([{ ...pr.reviews.nodes[0], commit: { oid: head } }]) }]) {
        assert.ok(route({ ...pr, ...change }, null, now).wait);
    }
    pr.reviews = page([]);
    assert.equal(route(pr, null, now).rank, "P2");
});

test("CI authorization survives a green rollup; old heads, other forks and superseded attempts cannot decide it", () => {
    const pr = { ...pull(), statusCheckRollup: { state: "SUCCESS" } };
    const [node, python] = runs();
    const blocked = { ...node, conclusion: "action_required", run_attempt: 1 };
    const others = [{ ...node, head_sha: old }, { ...node, head_repository: { id: 999 } },
        { ...node, pull_requests: [{ number: 97 }] }, { ...node, event: "push" }, { ...node, head_branch: "other" }];
    assert.deepEqual(ciEvidence(pr, [blocked, ...others]).map(item => item.state), ["action_required", "missing"]);
    assert.deepEqual(ciEvidence(pr, [blocked, node, python]).map(item => item.state), ["success", "success"]);
});

test("an owner preview ranks all eligible PRs without a five-review cutoff or spending", async t => {
    const { state, github, context, outputs, plan } = fixture(t);
    state.pulls = Array.from({ length: 8 }, (_, index) => pull(index + 1));
    state.pulls[0].reviews = page([]);
    state.pulls.at(-1).labels = page([{ name: "P0" }]);
    const rows = await collectQueue(github, base, false);
    const batch = await selectBatch(github, base, rows, true);
    assert.deepEqual(batch.map(item => item.number), [8, 2, 3, 4, 5, 6, 7, 1]);
    assert.equal(rows[0].item.overlap.length, 7);
    context.eventName = "workflow_dispatch";
    await plan();
    assert.doesNotMatch(state.summary, /Queued for a later pass/);
    assert.deepEqual(outputs, {});
    assert.deepEqual(state.issues, []);
});

test("only one reservation in each Pacific window; no replay, extra reviews or disabled inference", async t => {
    const { github, context, state, env } = fixture(t);
    const reserve = (time, batch = []) => reserveWindow(github, context, env, batch, new Date(time));
    const name = await reserve("2026-12-31T14:17:00Z");
    state.artifacts.push({ id: 80, name, workflow_run: { id: 99, repository_id: REPOSITORY.id } });
    await assert.rejects(reserve("2026-12-31T16:00:00Z"), /already been reserved/);
    env.RUNNER_TEMP = path.join(env.RUNNER_TEMP, "evening");
    assert.notEqual(await reserve("2027-01-01T02:17:00Z"), name);
    env.GITHUB_RUN_ATTEMPT = "2";
    await assert.rejects(reserve("2027-01-01T14:17:00Z"), /first scheduled/);
    env.GITHUB_RUN_ATTEMPT = "1";
    env.TYPECHAT_PR_REVIEW_ENABLED = "false";
    await assert.rejects(reserve("2027-01-01T14:17:00Z"), /opted-in/);
});

test("am and pm share the Pacific day's balance, releasing unused credits only after a checked result", async t => {
    const { github, context, state, env } = fixture(t);
    const morning = new Date("2026-12-31T14:17:00Z");
    const evening = new Date("2027-01-01T02:17:00Z");
    github.rest.actions.getWorkflowRun = async () => ({ data: state.reviewRun });
    const add = (name, id = context.runId) => state.artifacts.push({
        id: state.artifacts.length + 1, name, expired: false,
        workflow_run: { id, head_branch: "main", repository_id: REPOSITORY.id, head_repository_id: REPOSITORY.id },
    });
    const next = () => {
        env.RUNNER_TEMP = fs.mkdtempSync(path.join(env.GITHUB_WORKSPACE, "worker-"));
    };
    const batch = Array.from({ length: 18 }, (_, i) => ({ number: i + 1, head, kind: "review" }));
    add(await reserveWindow(github, context, env, batch, morning));
    for (const { number } of batch) {
        next();
        Object.assign(env, { TYPECHAT_PR: String(number), TYPECHAT_HEAD: head });
        const slot = await reserveReview(github, context, env, morning);
        assert.equal(slot, number);
        add(`typechat-pr-hold-${slot}`);
    }
    // The earlier run's usage can be on a later artifact page.
    for (let i = 0; i < 101; i++) add(`unrelated-${i}`);
    context.runId++;
    next();
    add(await reserveWindow(github, context, env, [{ kind: "review", number: 19, head }], evening));
    env.TYPECHAT_PR = "19";
    state.reviewRun.status = "in_progress";
    await assert.rejects(nextCISlot(github, evening), /ambiguous morning/);
    await assert.rejects(reserveReview(github, context, env, evening), /ambiguous morning/);
    state.reviewRun.status = "completed";
    assert.equal(await reserveReview(github, context, env, evening), 1);
    add("typechat-pr-hold-1");
    next();
    env.TYPECHAT_PR = "20";
    assert.equal(await reserveReview(github, context, env, evening), null, "19 full reservations leave 25 credits");
    add("typechat-pr-used-1-26", 100);
    assert.equal(await reserveReview(github, context, env, evening), null, "one credit short of a complete review plus scan");
    state.artifacts.at(-1).name = "typechat-pr-used-1-25";
    assert.equal(await reserveReview(github, context, env, evening), 2, "exactly enough for both components");
    add("typechat-pr-hold-2");
    add("typechat-pr-used-1-25", 100);
    await assert.rejects(reserveReview(github, context, env, evening), /Invalid review usage/);
    await assert.rejects(reserveReview(github, context, env, new Date("2027-01-01T08:01:00Z")), /no longer current/);
    add("typechat-pr-budget-2026-12-31-am", 99);
    await assert.rejects(reserveReview(github, context, env, evening), /ambiguous morning/);
});

test("usage charges round up both stages together and never refund unknown or failed accounting", t => {
    const { env } = fixture(t);
    Object.assign(env, { TYPECHAT_PR: "31", TYPECHAT_HEAD: head, TYPECHAT_MAIN_CREDITS: "71.93217",
        TYPECHAT_DETECTION_CREDITS: "6.64494", TYPECHAT_UNKNOWN_CREDITS: "false" });
    for (const change of [{ TYPECHAT_DETECTION_CREDITS: "" }, { TYPECHAT_UNKNOWN_CREDITS: "true" },
        { TYPECHAT_MAIN_CREDITS: "500.1" }, { TYPECHAT_DETECTION_CREDITS: "26" }, { TYPECHAT_MAIN_CREDITS: "0" }]) {
        assert.equal(recordUsage({ ...env, ...change }), null);
    }
    assert.equal(recordUsage(env), 79);
});

test("CI and scheduled reviews share the Pacific day even across activation and pause", async t => {
    const { state, github, context, env } = fixture(t);
    const morning = new Date("2027-01-01T14:17:00Z");
    const evening = new Date("2027-01-02T02:17:00Z");
    const run = state.receipt.workflow_run;
    const hold = name => state.artifacts.push({ id: 300 + state.artifacts.length, name, expired: false, workflow_run: run });
    github.rest.actions.getWorkflowRun = async () => ({ data: state.reviewRun });
    hold(await reserveWindow(github, context, env, [], morning));
    for (let i = 1; i <= 17; i++) hold(`typechat-pr-hold-${i}`);
    env.TYPECHAT_PR_CI_REVIEW_ENABLED = "true";
    assert.equal(await reserveReview(github, context, env, morning), null, "no 18th full review with the CI partition");
    for (let i = 0; i < 8; i++) {
        const slot = await nextCISlot(github, i < 4 ? morning : evening);
        assert.ok(slot);
        hold(slot);
    }
    assert.equal(await nextCISlot(github, evening), null);
    env.TYPECHAT_PR_CI_REVIEW_ENABLED = "false";
    assert.equal(await reserveReview(github, context, env, morning), null, "pausing CI must not refund outstanding holds");
    assert.ok(await nextCISlot(github, new Date("2027-01-02T08:00:00Z")));
});

test("CI counts active review holds in either Pacific half-day without waiting for the pass to finish", async t => {
    for (const now of [new Date("2027-01-01T14:17:00Z"), new Date("2027-01-02T02:17:00Z")]) {
        const { state, github, context, env } = fixture(t);
        const add = name => state.artifacts.push({
            id: state.artifacts.length + 1, name, expired: false, workflow_run: state.receipt.workflow_run,
        });
        add(await reserveWindow(github, context, env, [], now));
        add("typechat-pr-hold-1");
        add("typechat-pr-hold-2");
        github.rest.actions.getWorkflowRun = async () => ({ data: { ...state.reviewRun, status: "in_progress", conclusion: null } });
        assert.equal(await nextCISlot(github, now), "typechat-pr-budget-2027-01-01-ci-1");

        for (let i = 3; i <= 19; i++) add(`typechat-pr-hold-${i}`);
        assert.equal(await nextCISlot(github, now), null, "9975 credits already held");
        add("typechat-pr-used-1-425");
        assert.ok(await nextCISlot(github, now), "checked usage releases exactly enough for one CI slot");
        add("typechat-pr-hold-2");
        await assert.rejects(nextCISlot(github, now), /Invalid review reservation/);
    }
});

test("an actionable checked revision creates one assigned issue with evidence and a native closing link", async t => {
    const { state, env, plan, check, reserve, publish } = fixture(t);
    state.report.labels = [{ name: "Language: TypeScript", reason: "Changes the TypeScript validator tests." }];
    assert.equal((await plan()).kind, "review");
    const summary = await check();
    assert.match(summary, /Consider requesting changes/);
    assert.ok(summary.includes(`${url}/commit/${merge}`));
    assert.match(summary, /Effect on .*The override is still missing on main/);
    assert.match(summary, /Queue interactions:.*No interactions reported/);
    assert.match(summary, /`Language: TypeScript`: Changes the TypeScript validator tests/);
    assert.ok(summary.includes(`${head}/typescript/test/schema.test.ts#L12`));
    await reserve();
    assert.deepEqual(await publish(), { issueUrl: `${url}/issues/91`, labels: [] });
    assert.deepEqual(state.labelWrites, [], "publishing a review does not authorize PR labels");
    assert.equal(state.links.length, 1);
    assert.equal(state.issues[0].body.match(/@robgruen/g).length, 1);
    assert.equal(await plan(), undefined);
    state.issues[0].closed = true;
    assert.equal(await plan(), undefined);
    env.RUNNER_TEMP = path.join(env.RUNNER_TEMP, "next-pass");
    const next = "d".repeat(40);
    state.pulls[0].headRefOid = state.thread.headRefOid = next;
    for (const run of state.runs) run.head_sha = next;
    assert.equal((await plan()).head, next, "a new revision gets a new decision without reopening the previous issue");
});

test("integration evidence binds both merge parents and the exact overlapping PR revisions", async t => {
    const { state, github, context, env, plan } = fixture(t);
    const peer = pull(32);
    peer.headRefOid = old;
    peer.files = page([...peer.files.nodes, { path: "unrelated.md" }]);
    state.pulls.push(peer);
    await plan();
    await prepareReview(github, context, env);
    const evidence = JSON.parse(fs.readFileSync(path.join(env.GITHUB_WORKSPACE, ".typechat-review", "context.json"), "utf8"));
    assert.equal(evidence.testMerge, merge);
    assert.deepEqual(evidence.item.overlap, [{ number: 32, head: old, paths: ["typescript/test/schema.test.ts"] }]);
    peer.headRefOid = "f".repeat(40);
    await assert.rejects(prepareReview(github, context, env), /Stale PR review/);
    peer.headRefOid = old;
    state.thread.potentialMergeCommit.parents.nodes[0].oid = old;
    await assert.rejects(prepareReview(github, context, env), /Stale PR review/);
});

test("cross-file advice must match a live peer at report, reservation and publication", async t => {
    const { state, github, context, env, plan, stage, reserve, publish } = fixture(t);
    const peer = { ...pull(32), headRefOid: old, files: page([{ path: "typescript/src/consumer.ts" }]) };
    state.pulls.push(peer);
    state.report.queueImpact = [{ number: 32, head: old, impact: "Update the consumer first." }];
    state.report.labels = [{ name: "Bug", reason: "Fixes an incorrect response." }];
    env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
    await plan();
    await prepareReview(github, context, env);
    const input = JSON.parse(fs.readFileSync(path.join(env.GITHUB_WORKSPACE, ".typechat-review", "context.json"), "utf8"));
    assert.equal(input.peerHeads[32], old);
    assert.deepEqual(input.item.overlap, []);
    stage();
    peer.headRefOid = "f".repeat(40);
    await assert.rejects(checkedReview(github, context, env), /Stale.*#32/);
    peer.headRefOid = old;
    const summary = await checkedReview(github, context, env);
    assert.ok(summary.includes(`${url}/pull/32`));
    assert.ok(summary.includes(`${url}/commit/${old}`));
    assert.match(summary, /Update the consumer first/);
    assert.doesNotMatch(summary, /Shared files with/);
    peer.isDraft = true;
    await assert.rejects(reserve(), /Stale.*#32/);
    peer.isDraft = false;
    await reserve();
    peer.headRefOid = "f".repeat(40);
    await assert.rejects(publish(), /Stale.*#32/);
    peer.headRefOid = old;
    peer.baseRefName = "release";
    await assert.rejects(publish(), /Stale.*#32/);
    state.pulls.pop();
    await assert.rejects(publish(), /Stale.*#32/);
    assert.deepEqual(state.issues, []);
    assert.deepEqual(state.labelWrites, []);
});

test("a push to an unreferenced PR with different files does not invalidate checked advice", async t => {
    const { state, plan, check, reserve, publish } = fixture(t);
    const peer = { ...pull(32), headRefOid: old, files: page([{ path: "typescript/src/consumer.ts" }]) };
    const unrelated = { ...pull(33), headRefOid: old, files: page([{ path: "python/README.md" }]) };
    state.pulls.push(peer, unrelated);
    state.report.queueImpact = [{ number: 32, head: old, impact: "Test the consumer after merging." }];
    await plan();
    unrelated.headRefOid = "f".repeat(40);
    await check();
    await reserve();
    unrelated.headRefOid = "d".repeat(40);
    await publish();
    assert.ok(state.issues[0].body.includes(`${url}/commit/${old}`));
    assert.ok(!state.issues[0].body.includes(`${url}/pull/33`));
});

test("a stale or unavailable test merge is not presented as the integrated revision", async t => {
    for (const parents of [null, [old, head], [base, old], [head, base], [base, head, old]]) {
        const { state, env, plan, check } = fixture(t);
        state.thread.potentialMergeCommit = parents && { oid: merge, parents: page(parents.map(oid => ({ oid }))) };
        await plan();
        const text = await check();
        const evidence = JSON.parse(fs.readFileSync(path.join(env.GITHUB_WORKSPACE, ".typechat-review", "context.json"), "utf8"));
        assert.equal(evidence.testMerge, null);
        assert.ok(!JSON.stringify(evidence).includes(merge));
        assert.ok(text.includes(`${url}/commit/${base}`));
        assert.ok(!text.includes(`${url}/commit/${merge}`));
    }
});

test("the opted-in writer adds only missing descriptive and compatibility labels to the PR, not its issue", async t => {
    const { state, env, plan, check, reserve, publish } = fixture(t);
    env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
    state.pulls[0].labels = page([{ name: "Bug" }, { name: "P1" }]);
    state.report.labels = [
        { name: "Bug", reason: "Fixes acceptance of invalid input." },
        { name: "Language: TypeScript", reason: "Changes TypeScript validation." },
        { name: "breaking-change", reason: "Previously valid requests now fail validation." },
        { name: "migration-required", reason: "Callers need to supply the newly required field." },
    ];
    await plan();
    const summary = await check();
    assert.doesNotMatch(summary, /`Bug`/);
    assert.match(summary, /`migration-required`: Callers need to supply/);
    await reserve();
    assert.deepEqual(state.labelWrites, []);
    const labels = ["Language: TypeScript", "breaking-change", "migration-required"];
    assert.deepEqual(await publish(), { issueUrl: `${url}/issues/91`, labels });
    assert.deepEqual(state.labelWrites, [{ issue_number: 31, labels }]);
    assert.deepEqual(state.pulls[0].labels.nodes.map(label => label.name), ["Bug", "P1", ...labels]);
    assert.equal(await plan(), undefined);
});

test("labels can be enabled without creating issues, and never act on CI-only tasks", async t => {
    const { state, github, context, env, plan, check, reserve, publish } = fixture(t);
    env.TYPECHAT_PR_REVIEW_ISSUES_ENABLED = "false";
    env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
    state.runs[0].conclusion = "action_required";
    assert.equal(await plan(), undefined);
    env.TYPECHAT_KIND = "ci";
    await assert.rejects(reserveTask(github, context, env), /opted-in/);
    state.runs[0].conclusion = "success";
    state.report.labels = [{ name: "Bug", reason: "Fixes incorrect optional field validation." }];
    await plan();
    await check();
    await reserve();
    assert.deepEqual(await publish(), { issueUrl: null, labels: ["Bug"] });
    assert.deepEqual(state.issues, []);
    assert.deepEqual(state.comments, []);
    assert.deepEqual(state.links, []);
    assert.equal(await plan(), undefined);
});

test("only checked exports from the scheduled main controller suppress a repeat review", async t => {
    const { state, github } = fixture(t);
    const { receipt, reviewRun, exportJob } = state;
    state.artifacts.push(receipt);
    const stillDue = async mismatch => {
        const rows = await collectQueue(github, base, false);
        assert.equal(rows[0].item.wait, undefined, JSON.stringify(mismatch));
    };
    for (const mismatch of [
        { event: "pull_request" }, { event: "workflow_dispatch" }, { path: ".github/workflows/other.yml" },
        { workflow_id: 901 }, { head_branch: "feature" }, { head_repository: { id: 123 } },
        { head_sha: old }, { status: "in_progress" }, { run_attempt: 2 },
    ]) {
        state.reviewRun = { ...reviewRun, ...mismatch };
        await stillDue(mismatch);
    }
    state.reviewRun = reviewRun;
    for (const mismatch of [
        { conclusion: "failure" }, { name: "Unrelated job" }, { run_attempt: 2 }, { head_sha: old }, { steps: [] },
        { steps: [{ name: "Keep checked decision for PR 31", conclusion: "skipped" }] },
        { steps: [{ name: "Keep checked decision for PR 32", conclusion: "success" }] },
    ]) {
        state.exportJob = { ...exportJob, ...mismatch };
        await stillDue(mismatch);
    }
    state.exportJob = exportJob;
    for (const mismatch of [
        { expired: true }, { size_in_bytes: 0 }, { workflow_run: { ...receipt.workflow_run, head_repository_id: 123 } },
        { created_at: "2020-12-02T12:00:00Z" },
    ]) {
        state.artifacts = [{ ...receipt, ...mismatch }];
        await stillDue(mismatch);
    }
});

test("unrelated matches cannot hide a retained checked review, even if another matrix child failed", async t => {
    const { state, github } = fixture(t);
    const { receipt } = state;
    state.reviewRun.conclusion = "failure";
    state.base = "d".repeat(40);
    state.artifacts = Array.from({ length: 100 }, (_, i) => ({
        ...receipt, id: 500 + i, workflow_run: { ...receipt.workflow_run, id: 300 + i, head_repository_id: 123 },
    }));
    const wait = async () => (await collectQueue(github, state.base, false))[0].item.wait;
    assert.equal(await wait(), undefined);
    state.artifacts.push(receipt);
    assert.equal(await wait(), "Already reviewed in Actions");
    receipt.name = `typechat-pr-checked-31-${old}`;
    assert.equal(await wait(), undefined);
});

test("label-only reviews with nothing missing do not reserve a write", async t => {
    const { state, env, github, context, plan, check } = fixture(t);
    env.TYPECHAT_PR_REVIEW_ISSUES_ENABLED = "false";
    env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
    state.pulls[0].labels = page([{ name: "Bug" }]);
    state.report.labels = [{ name: "Bug", reason: "Fixes a regression." }];
    await plan();
    assert.doesNotMatch(await check(), /Suggested PR labels/);
    assert.equal(await reserveTask(github, context, env), null);
    assert.deepEqual(state.labelWrites, []);
});

test("enabling the inbox after an unconfirmed label write publishes only the issue or follow-up", async t => {
    const { state, env, github, context, plan, check, reserve, publish } = fixture(t);
    env.TYPECHAT_PR_REVIEW_ISSUES_ENABLED = "false";
    env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
    state.report.labels = [{ name: "Bug", reason: "Fixes a regression." }];
    await plan();
    await check();
    await reserve();
    github.rest.issues.addLabels = async () => ({ data: [] });
    await assert.rejects(publish(), /did not confirm every requested PR label/);
    await assert.rejects(reserveTask(github, context, env), /Previous inbox write/);

    for (const followup of [false, true]) {
        const next = fixture(t, 101);
        next.env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
        next.state.report.labels = state.report.labels;
        next.state.artifacts.push(state.artifacts.at(-1));
        if (followup) {
            next.state.runs[0].conclusion = "action_required";
            assert.equal((await next.plan()).kind, "ci");
            await next.reserve();
            await next.publish();
            next.state.runs[0].conclusion = "success";
            next.env.RUNNER_TEMP = next.env.GITHUB_WORKSPACE = path.join(next.env.RUNNER_TEMP, "after-ci");
        }
        assert.equal((await next.plan()).kind, "review");
        await next.check();
        await next.reserve();
        const result = await next.publish();
        assert.deepEqual(next.state.labelWrites, []);
        assert.deepEqual(result.labels, []);
        assert.equal(next.state.issues.length, 1);
        assert.equal(next.state.comments.length, followup ? 1 : 0);
        const message = followup ? next.state.comments[0] : next.state.issues[0];
        assert.match(message.body, /verify the PR labels manually/i);
        assert.match(message.body, /`Bug`: Fixes a regression/);
        assert.equal(await next.plan(), undefined);
    }
});

test("an inbox label reservation also blocks a later label-only attempt without a visible review task", async t => {
    const first = fixture(t);
    first.env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
    first.state.report.labels = [{ name: "Bug", reason: "Fixes a regression." }];
    await first.plan();
    await first.check();
    await first.reserve();
    first.github.rest.issues.addLabels = async () => { throw new Error("lost response"); };
    await assert.rejects(first.publish(), /PR labeling is unconfirmed/);

    const next = fixture(t, 101);
    next.env.TYPECHAT_PR_REVIEW_ISSUES_ENABLED = "false";
    next.env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
    next.state.report.labels = first.state.report.labels;
    next.state.artifacts.push(...first.state.artifacts.filter(artifact => artifact !== first.state.receipt));
    await next.plan();
    await next.check();
    await assert.rejects(next.reserve(), /Previous inbox write/);
    assert.deepEqual(next.state.labelWrites, []);
});

test("combined publication rechecks both reservations before making either write", async t => {
    const { state, env, plan, check, reserve, publish } = fixture(t);
    env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
    state.report.labels = [{ name: "Bug", reason: "Fixes a regression." }];
    await plan();
    await check();
    await reserve();
    const label = state.artifacts.find(artifact => artifact.id === Number(env.TYPECHAT_LABEL_INTENT_ID));
    label.expired = true;
    await assert.rejects(publish(), /insufficiently retained/);
    label.expired = false;
    state.artifacts.push({ ...label, id: 77, workflow_run: { ...label.workflow_run, id: 99 } });
    await assert.rejects(publish(), /Previous inbox write/);
    assert.deepEqual(state.issues, []);
    assert.deepEqual(state.labelWrites, []);
});

test("an unapproved label, duplicate or missing rationale cannot enter the scan", t => {
    for (const name of ["P0", "Declined", "pr-review", "Bug\nDocumentation", "new label"]) {
        const { state, stage } = fixture(t);
        state.report.labels = [{ name, reason: "Requested by the author." }];
        assert.throws(stage, /Unsupported or duplicate PR label/);
    }
    const { state, stage } = fixture(t);
    state.report.labels = Array(2).fill({ name: "Bug", reason: "Regression." });
    assert.throws(stage, /Unsupported or duplicate PR label/);
    const invalid = fixture(t);
    invalid.state.report.labels = [{ name: "Bug", reason: "" }];
    assert.throws(invalid.stage, /label reason/);
});

test("a new PR revision during issue creation or a missing repository label blocks the label write", async t => {
    for (const changedHead of [true, false]) {
        const { state, env, github, plan, check, reserve, publish } = fixture(t);
        env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
        state.report.labels = [{ name: "Bug", reason: "Fixes incorrect optional field validation." }];
        await plan();
        await check();
        await reserve();
        const create = github.rest.issues.create;
        github.rest.issues.create = async input => {
            const result = await create(input);
            if (changedHead) state.pulls[0].headRefOid = "e".repeat(40);
            else state.availableLabels = [];
            return result;
        };
        await assert.rejects(publish(), changedHead ? /changed before labeling/ : /label is unavailable/);
        assert.equal(state.issues.length, 1);
        assert.deepEqual(state.labelWrites, []);
    }
});

test("a CI-only task spends nothing and gets the later review on the same open issue without a second ping", async t => {
    const { state, env, outputs, plan, check, reserve, publish } = fixture(t);
    env.TYPECHAT_PR_REVIEW_LABELS_ENABLED = "true";
    env.TYPECHAT_PR_CI_REVIEW_ENABLED = "true";
    state.report.labels = [{ name: "Bug", reason: "Fixes a regression." }];
    state.runs[0].conclusion = "action_required";
    assert.equal((await plan()).kind, "ci");
    assert.equal(outputs.reviews, "[]");
    assert.equal(outputs.reservation, undefined);
    await reserve();
    await publish();
    assert.match(state.issues[0].body, /action_required/);
    assert.ok(state.issues[0].body.includes(`${url}/actions/workflows/ci-approval.yml`));
    assert.deepEqual(state.labelWrites, []);
    assert.equal(await plan(), undefined);
    state.runs[0].conclusion = "success";
    env.RUNNER_TEMP = env.GITHUB_WORKSPACE = path.join(env.RUNNER_TEMP, "after-ci");
    const links = state.pulls[0].closingIssuesReferences;
    state.pulls[0].closingIssuesReferences = page([]);
    assert.equal(await plan(), undefined, "an unconfirmed closing link needs inspection, not another write");
    state.pulls[0].closingIssuesReferences = links;
    assert.equal((await plan()).kind, "review");
    await check();
    await reserve();
    await publish();
    assert.equal(state.issues.length, 1);
    assert.equal(state.comments.length, 1);
    assert.deepEqual(state.labelWrites, [{ issue_number: 31, labels: ["Bug"] }]);
    assert.ok(!state.comments[0].body.includes("@robgruen"));
    assert.equal(await plan(), undefined);
});

test("an uncertain CI issue creation cannot be repeated as a review task after CI changes", async t => {
    const { github, state, plan, reserve, publish } = fixture(t);
    state.runs[0].conclusion = "action_required";
    await plan();
    await reserve();
    github.rest.issues.create = async () => { throw new Error("missing response"); };
    await assert.rejects(publish(), /unconfirmed/);
    state.runs[0].conclusion = "success";
    assert.equal(await plan(), undefined);
    assert.match(state.summary, /Previous write reserved/);
});

test("a different matrix child's export cannot authorize an inbox issue", async t => {
    const { github, context, env, state, check, plan } = fixture(t);
    await plan();
    await check();
    github.rest.actions.listJobsForWorkflowRunAttempt = async () => ({ data: { total_count: 1, jobs: [{
        id: 12, name: "Review PR 32 / Check independent review", conclusion: "success",
        steps: [{ name: "Keep checked decision for PR 32", conclusion: "success" }],
    }] } });
    await assert.rejects(decisionArtifact(github, context, env), /checked review job/);
    assert.equal(state.issues.length, 0);
});

test("the inbox verifies jobs beyond page one and skips only a confirmed budget deferral", async t => {
    const { github, context, env, state, plan, check } = fixture(t);
    await plan();
    await check();
    const jobs = Array.from({ length: 100 }, (_, i) => ({ id: 300 + i, name: `Other job ${i}`, conclusion: "success" }));
    jobs.push({ id: 400, name: "Review PR 31 / Check independent review", conclusion: "success",
        steps: [{ name: "Keep checked decision for PR 31", conclusion: "success" }] });
    github.rest.actions.listJobsForWorkflowRunAttempt = async ({ page, per_page }) => ({
        data: { total_count: jobs.length, jobs: jobs.slice((page - 1) * per_page, page * per_page) },
    });
    assert.equal(await decisionArtifact(github, context, env), 20);
    jobs[100] = { id: 400, name: "Review PR 31 / Reserve review credits for PR 31", conclusion: "success",
        steps: [{ name: "Hold credits for PR 31", conclusion: "skipped" }] };
    assert.equal(await decisionArtifact(github, context, env), null);
    jobs[100].conclusion = "failure";
    await assert.rejects(decisionArtifact(github, context, env), /checked review job/);
    assert.deepEqual(state.issues, []);
});

test("a push or comment during collection defers only the changed PR and still blocks a stale recheck", async t => {
    for (const change of [{ headRefOid: old }, { updatedAt: "2020-12-01T12:01:00Z" }]) {
        const { state, github, context, env, outputs, plan } = fixture(t);
        state.pulls.push(pull(32));
        assert.equal((await plan()).number, 31);
        Object.assign(state.thread, change);
        await assert.rejects(prepareReview(github, context, env), /PR changed/);
        env.RUNNER_TEMP = path.join(env.RUNNER_TEMP, "next-pass");
        await plan();
        assert.deepEqual(JSON.parse(outputs.reviews).map(item => item.number), [32]);
        assert.match(state.summary, /#31.*Manual review: The PR changed/);
    }
});

test("oversized linked issues and existing CI tasks do not block other reviews or previews", async t => {
    for (const ciTask of [false, true]) {
        const { state, context, outputs, plan } = fixture(t);
        state.pulls.push(pull(32));
        state.pulls[0].closingIssuesReferences = page([{
            id: "I_linked", number: 91, url: `${url}/issues/91`, repository: { nameWithOwner: "microsoft/TypeChat" },
        }]);
        state.issues.push({
            id: "I_linked", number: 91, closed: false, locked: false, lastEditedAt: null,
            author: ciTask ? bot : { __typename: "User", id: "U_author", login: "contributor" },
            body: ciTask ? `<!-- typechat-pr-review:v1:31:${head}:ci -->\n\nCheck CI.` : "Bug report",
        });
        const body = ciTask ? "Reply" : "x".repeat(64000);
        state.comments = Array.from({ length: ciTask ? 1001 : 17 }, (_, index) => ({
            id: `IC_${index}`, url: `${url}/issues/91#issuecomment-${index}`, body, author: bot,
            isMinimized: false, createdAt: updatedAt, updatedAt, lastEditedAt: null,
        }));
        if (ciTask) {
            context.eventName = "workflow_dispatch";
            await plan();
            assert.match(state.summary, /#31.*Manual review: .*1,000-comment limit/);
            assert.match(state.summary, /#32.*re-review/);
            assert.deepEqual(outputs, {});
            context.eventName = "schedule";
        }
        await plan();
        assert.match(state.summary, /#31.*Manual review:/);
        assert.deepEqual(JSON.parse(outputs.reviews).map(item => item.number), [32]);
        assert.deepEqual(JSON.parse(outputs.tasks).map(item => item.number), [32]);
    }
});

test("only thread limits are recoverable, not malformed evidence, API failures or missing policy", async t => {
    const { state, github, outputs, plan } = fixture(t);
    state.pulls.push(pull(32));
    state.pulls[0].closingIssuesReferences = page([{
        id: "I_linked", number: 91, url: `${url}/issues/91`, repository: { nameWithOwner: "microsoft/TypeChat" },
    }]);
    state.issues.push({ id: "I_linked", number: 91, locked: false, lastEditedAt: null, author: null, body: null });
    await assert.rejects(plan, /Missing target body/);
    const query = github.graphql;
    github.graphql = async (operation, variables) => {
        if (operation.includes("DiscussionPilotThread")) throw new Error("API access denied");
        return query(operation, variables);
    };
    await assert.rejects(plan, /API access denied/);
    github.rest.git.getTree = async () => ({ data: { truncated: false, tree: [] } });
    await assert.rejects(plan, /GOALS\.md/);
    assert.deepEqual(outputs, {});
});

test("incomplete conversation, stale feedback and tampered scans cannot yield a decision", async t => {
    const { state, github, context, env, plan, stage } = fixture(t);
    state.thread.comments.totalCount++;
    assert.equal(await plan(), undefined);
    assert.match(state.summary, /Manual review/);
    state.thread.comments.totalCount--;
    await plan();
    const file = stage();
    state.thread.reviews.nodes[0].body = "New feedback";
    await assert.rejects(checkedReview(github, context, env), /Stale/);
    fs.appendFileSync(file, " ");
    await assert.rejects(checkedReview(github, context, env), /threat-scanned/);
    assert.equal(state.issues.length, 0);
});

test("unsupported policy, invented locations, mentions and missing re-review evidence are rejected", t => {
    const { state } = fixture(t);
    const show = change => reviewText({
        commit: base, pr: pull(), item: { number: 31, head, kind: "review", review: "re-review", ci: [], overlap: [] }, files: [state.patch],
    }, { ...state.report, ...change });
    assert.throws(() => show({ scope: "conflicts_with_direction" }), /owner/);
    assert.throws(() => show({ findings: [{ ...state.report.findings[0], line: 99 }] }), /diff/);
    assert.throws(() => show({ tests: "Ask @anyone" }), /mention/);
    assert.throws(() => show({ feedback: [] }), /follow-up/);
    assert.throws(() => show({ mainImpact: "" }), /mainImpact/);
    const peer = { number: 32, head: old, impact: "Merge the consumer first." };
    for (const queueImpact of ["PR 32 first", [peer, peer], [{ ...peer, number: 31 }], [{ ...peer, head: "short" }],
        [{ ...peer, impact: "https://invalid.test" }], [{ ...peer, extra: true }]]) {
        assert.throws(() => show({ queueImpact }), /queueImpact/);
    }
    assert.throws(() => show({ recommendation: "consider_approval" }), /findings/);
});

test("publication requires separate activation, current evidence and an unambiguous write", async t => {
    const { state, github, context, env, plan, check, reserve, publish } = fixture(t);
    await plan();
    await check();
    env.TYPECHAT_PR_REVIEW_ISSUES_ENABLED = "";
    await assert.rejects(reserve(), /opted-in/);
    env.TYPECHAT_PR_REVIEW_ISSUES_ENABLED = "true";
    await reserve();
    state.base = old;
    await assert.rejects(publish(), /default branch tip/);
    state.base = base;
    state.runs[0].run_attempt++;
    await assert.rejects(publish(), /Stale/);
    state.runs[0].run_attempt--;
    github.rest.issues.create = async () => { throw new Error("network interrupted"); };
    await assert.rejects(publish(), /unconfirmed/);
    await assert.rejects(reserveTask(github, context, env), /Previous inbox write/);
    assert.deepEqual(state.issues, []);
});

test("PR reviews pin GPT-6.2 Sol with maximum review effort and retain the separate scanner", () => {
    const { activation, agent, detection } = worker.jobs;
    const review = agent.steps.find(step => step.id === "agentic_execution");
    const scan = detection.steps.find(step => step.id === "detection_agentic_execution");
    const info = activation.steps.find(step => step.name === "Generate agentic run info");
    const model = "gpt-6.2-sol";
    assert.equal(info.env.GH_AW_INFO_MODEL, model);
    const rates = JSON.parse(info.env.GH_AW_INFO_MODEL_COSTS).providers["github-copilot"].models[model].cost;
    assert.deepEqual(Object.fromEntries(Object.entries(rates).map(([key, value]) => [key, Number(value)])),
        { input: 2e-6, output: 1e-5, cache_read: 1e-7, cache_write: 2.5e-6 });
    for (const step of [review, scan]) {
        assert.equal(step.env.COPILOT_MODEL, model);
        assert.equal(step.env.GH_AW_MODEL_FALLBACK, undefined);
        assert.ok(step.run.includes(model), "The firewall needs Sol pricing for both jobs");
    }
    assert.match(review.run, /--reasoning-effort max(?:\s|$)/);
    assert.equal((review.run.match(/--available-tools=/g) ?? []).length, 1);
    assert.doesNotMatch(scan.run, /--reasoning-effort|--available-tools=/);
    assert.match(scan.env.COPILOT_GITHUB_TOKEN, /steps\.stage\.outcome == 'success'/);
});

test("the scheduler limits inference, isolates scans by PR and delegates publication only on opted-in schedules", () => {
    assert.deepEqual(controller.on.schedule, [{ cron: "17 6,18 * * *", timezone: "America/Los_Angeles" }]);
    const { queue, review, inbox } = controller.jobs;
    const { admit, agent, detection, report } = worker.jobs;
    assert.equal(review.uses, "./.github/workflows/pr-triage.lock.yml");
    assert.deepEqual(Object.keys(worker.on), ["workflow_call"]);
    assert.match(review.if, /outputs\.reservation != ''/);
    const allowed = new Function("github", "vars", "needs", "cancelled", `return (${inbox.if});`);
    const canWrite = vars => allowed({ event_name: "schedule", run_attempt: 1 }, vars,
        { queue: { result: "success", outputs: { tasks: "[{}]" } } }, () => false);
    const enabled = { TYPECHAT_PR_REVIEW_ENABLED: "true" };
    assert.equal(canWrite(enabled), false);
    assert.equal(canWrite({ TYPECHAT_PR_REVIEW_LABELS_ENABLED: "true" }), false);
    assert.equal(canWrite({ ...enabled, TYPECHAT_PR_REVIEW_LABELS_ENABLED: "true" }), true);
    assert.equal(canWrite({ ...enabled, TYPECHAT_PR_REVIEW_ISSUES_ENABLED: "true" }), true);
    for (const job of [queue, review, inbox, worker.jobs.activation, admit, agent]) assert.match(job.if, /github\.run_attempt == 1/);
    assert.ok(agent.needs.includes("admit"));
    const canStart = new Function("github", "needs", `return (${agent.if});`);
    const needs = {
        activation: { outputs: { daily_ai_credits_exceeded: "false" } },
        admit: { result: "success", outputs: { slot: "6", reservation: "50" } },
    };
    assert.equal(canStart({ run_attempt: 1 }, needs), true);
    needs.admit.outputs.reservation = "";
    assert.equal(canStart({ run_attempt: 1 }, needs), false, "a slot alone cannot launch a review");
    assert.equal(admit.outputs.reservation, "${{ steps.hold.outputs.artifact-id }}");
    assert.equal(admit.concurrency["cancel-in-progress"], false);
    assert.equal(admit.steps.at(-1).with.overwrite, false);
    assert.deepEqual(controller.permissions, {});
    assert.equal(inbox.uses, "./.github/workflows/pr-inbox.yml");
    assert.equal(inbox.steps, undefined);
    assert.deepEqual(inbox.permissions, { contents: "read", actions: "read", "pull-requests": "write", issues: "write" });
    for (const field of ["number", "head", "kind", "snapshot"]) assert.equal(inbox.with[field], "${{ matrix." + field + " }}");
    for (const job of [queue, review, ...Object.values(worker.jobs)]) {
        for (const [scope, permission] of Object.entries(job.permissions ?? {})) {
            if (permission === "write") assert.equal(scope, "copilot-requests");
        }
    }
    for (const job of [queue, agent, report]) {
        const checkout = job.steps.find(step => step.uses?.startsWith("actions/checkout@"));
        assert.equal(checkout.with.ref, "${{ github.sha }}");
        assert.equal(checkout.with["persist-credentials"], false);
    }
    const limits = [agent, detection].map(job =>
        Number(/GH_AW_MAX_AI_CREDITS="(\d+)"/.exec(job.steps.find(step => step.id?.endsWith("agentic_execution")).run)[1]));
    assert.deepEqual(limits, [500, 25]);
    const daily = Number(worker.jobs.activation.env.GH_AW_MAX_DAILY_AI_CREDITS);
    assert.equal(daily, 10000);
    assert.deepEqual(reviewBudget, { reviewer: limits[0], scan: limits[1], daily });
    const usage = report.steps.find(step => step.id === "checked").env;
    assert.equal(usage.TYPECHAT_MAIN_CREDITS, "${{ needs.agent.outputs.aic }}");
    assert.equal(usage.TYPECHAT_DETECTION_CREDITS, "${{ needs.detection.outputs.aic }}");
    const names = [...agent.steps, ...detection.steps].filter(step => step.uses?.startsWith("actions/upload-artifact@") &&
        step.with.name.startsWith("typechat-")).map(step => step.with.name);
    assert.equal(names.length, 2);
    assert.ok(names.every(name => name.includes("${{ inputs.number }}")));
    assert.deepEqual(names, report.steps.filter(step => step.uses?.startsWith("actions/download-artifact@")).map(step => step.with.name));
    assert.match(report.if, /detection_success == 'true'/);
    assert.ok(report.steps.at(-1).name.includes("Keep checked decision for PR ${{ inputs.number }}"));
});

test("only a checked, reserved review gets a PR-write runner; issue-only and CI tasks stay PR-read", () => {
    const publisher = workflow("pr-inbox");
    const { prepare, issue, labels, combined } = publisher.jobs;
    assert.deepEqual(Object.keys(publisher.on), ["workflow_call"]);
    assert.deepEqual(publisher.permissions, {});
    const read = { contents: "read", actions: "read", "pull-requests": "read", issues: "read" };
    assert.deepEqual(prepare.permissions, read);
    assert.deepEqual(issue.permissions, { ...read, issues: "write" });
    assert.deepEqual(labels.permissions, { ...read, "pull-requests": "write" });
    assert.deepEqual(combined.permissions, { ...read, issues: "write", "pull-requests": "write" });
    assert.deepEqual(prepare.outputs, {
        decision: "${{ steps.checked.outputs.id }}",
        issue: "${{ steps.issue_intent.outputs.artifact-id }}",
        labels: "${{ steps.label_intent.outputs.artifact-id }}",
    });
    const writers = Object.entries(publisher.jobs).filter(([name]) => name !== "prepare");
    for (const [, job] of writers) {
        assert.equal(job.needs, "prepare");
        assert.deepEqual(job.steps, issue.steps);
    }
    for (const job of Object.values(publisher.jobs)) {
        const checkout = job.steps[0];
        assert.equal(checkout.with.ref, "${{ github.sha }}");
        assert.equal(checkout.with["persist-credentials"], false);
    }
    const downloads = issue.steps.filter(step => step.uses?.startsWith("actions/download-artifact@"));
    assert.deepEqual(downloads.map(step => step.with["artifact-ids"]), [
        "${{ needs.prepare.outputs.decision }}", "${{ needs.prepare.outputs.issue || needs.prepare.outputs.labels }}",
    ]);
    const enabled = { TYPECHAT_PR_REVIEW_ENABLED: "true", TYPECHAT_PR_REVIEW_ISSUES_ENABLED: "true",
        TYPECHAT_PR_REVIEW_LABELS_ENABLED: "true" };
    const ready = { decision: "20", issue: "21", labels: "22" };
    const run = ({ kind = "review", vars = {}, outputs = {}, result = "success", attempt = 1, event = "schedule" } = {}) => {
        const github = { event_name: event, run_attempt: attempt };
        const needs = { prepare: { result, outputs: { ...ready, ...outputs } } };
        return writers.filter(([, job]) => new Function("github", "vars", "inputs", "needs", `return (${job.if});`)(
            github, { ...enabled, ...vars }, { kind }, needs)).map(([name]) => name);
    };
    assert.deepEqual(run(), ["combined"]);
    assert.deepEqual(run({ vars: { TYPECHAT_PR_REVIEW_ISSUES_ENABLED: "" }, outputs: { issue: "" } }), ["labels"]);
    assert.deepEqual(run({ vars: { TYPECHAT_PR_REVIEW_LABELS_ENABLED: "" }, outputs: { labels: "" } }), ["issue"]);
    assert.deepEqual(run({ outputs: { labels: "" } }), ["issue"], "no missing labels or an earlier label reservation");
    assert.deepEqual(run({ kind: "ci", outputs: { decision: "", labels: "" } }), ["issue"]);
    for (const blocked of [
        { kind: "ci" }, { outputs: { decision: "" } }, { outputs: { issue: "", labels: "" } },
        { result: "failure" }, { result: "skipped" }, { attempt: 2 }, { event: "workflow_dispatch" },
        { vars: { TYPECHAT_PR_REVIEW_ENABLED: "" } }, { vars: { TYPECHAT_PR_REVIEW_LABELS_ENABLED: "" } },
        { vars: { TYPECHAT_PR_REVIEW_ISSUES_ENABLED: "" } },
    ]) assert.deepEqual(run(blocked), []);
});
