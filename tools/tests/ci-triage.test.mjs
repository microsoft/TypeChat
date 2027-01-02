// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { ACTIONS_BOT_ID, REPOSITORY, createCandidateScan, readJson, writeJson } from "../discussion-draft.mjs";
import { ciBudget, ciWorkflows, intentName, marker } from "../pr-queue.mjs";
import { authorizeCI, checkedAssessment, prepareAssessment, prepareCI, routineAssessment, stageTriage } from "../ci-triage.mjs";

const workflow = name => parse(fs.readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8"));
const gate = workflow("ci-approval");
const worker = workflow("ci-triage.lock");
const main = "a".repeat(40);
const head = "b".repeat(40);
const merge = "c".repeat(40);
const tree = "d".repeat(40);
const mergedTree = "e".repeat(40);
const forkPoint = "f".repeat(40);
const author = { type: "User", id: 15 };
const repository = { id: REPOSITORY.id, full_name: "microsoft/TypeChat", default_branch: "main", private: false };
const policy = "The project direction owner is **@robgruen**.";
const data = value => ({ data: value });
const connection = nodes => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } });

function fixture(t, { behind = false } = {}) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "typechat-fork-ci-"));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const pr = {
        number: 31, node_id: "PR_31", user: author, state: "open", draft: false, locked: false, mergeable: true,
        created_at: "2026-12-31T10:00:00Z", merge_commit_sha: merge,
        base: { repo: repository, ref: "main", sha: behind ? forkPoint : main },
        head: { repo: { id: 321, private: false, fork: true }, ref: "topic", sha: head },
    };
    const context = {
        runId: 100, eventName: "pull_request_target", ref: "refs/heads/main", sha: main,
        payload: { repository, action: "synchronize", number: pr.number, pull_request: pr, sender: author, after: head },
    };
    const env = {
        GITHUB_WORKFLOW_REF: "microsoft/TypeChat/.github/workflows/ci-approval.yml@refs/heads/main",
        GITHUB_RUN_ATTEMPT: "1", RUNNER_TEMP: temp, GITHUB_WORKSPACE: temp, TYPECHAT_PR_REVIEW_ENABLED: "true",
        TYPECHAT_PR_REVIEW_ISSUES_ENABLED: "true", TYPECHAT_PR_CI_REVIEW_ENABLED: "true", TYPECHAT_PR_CI_APPROVAL_ENABLED: "true",
        TYPECHAT_OUTPUT_TYPES: "noop", TYPECHAT_MAIN_CREDITS: "15.4", TYPECHAT_DETECTION_CREDITS: "4.2", TYPECHAT_UNKNOWN_CREDITS: "false",
    };
    const files = ["typescript/src/model.ts", "python/tests/test_input.py", "typescript/CHANGELOG.md"].map((filename, i) => ({
        filename, status: i === 1 ? "added" : "modified", sha: String(i + 1).repeat(40),
        additions: 1, deletions: i === 1 ? 0 : 1, patch: i === 1 ? "@@ -0,0 +1 @@\n+test" : "@@ -1 +1 @@\n-old\n+new",
    }));
    const live = {
        id: pr.node_id, baseRefName: "main", headRefName: pr.head.ref, headRefOid: head, state: "OPEN",
        headRepository: { databaseId: 321, isPrivate: false, isFork: true }, isDraft: false, locked: false,
        author: { __typename: "User", databaseId: author.id }, mergeable: "MERGEABLE", reviews: connection([]),
        headRef: { target: { oid: head, tree: { oid: tree }, associatedPullRequests: connection([{ id: pr.node_id }]) } },
        potentialMergeCommit: { oid: merge, tree: { oid: behind ? mergedTree : tree }, committedDate: "2026-12-31T10:01:00Z",
            parents: connection([{ oid: main }, { oid: head }]) },
        files: connection(files.map(f => ({ path: f.filename, changeType: f.status.toUpperCase() }))),
    };
    const runs = ciWorkflows.map((w, i) => ({
        id: 500 + i, workflow_id: w.id, path: w.path, event: "pull_request", repository, head_repository: pr.head.repo,
        head_branch: pr.head.ref, head_sha: head, head_commit: { id: head }, actor: author, triggering_actor: author,
        created_at: "2026-12-31T10:01:01Z", run_attempt: 1, status: "completed", conclusion: "action_required", pull_requests: [],
    }));
    const controls = [{ path: "GOALS.md", sha: main }, ...ciWorkflows.map(w => ({ path: w.path, sha: w.blob }))];
    const trusted = controls.map(f => ({ ...f, mode: "100644", type: "blob" }));
    const entries = [...structuredClone(trusted), ...files.map(f => ({ path: f.filename, sha: f.sha, mode: "100644", type: "blob" }))];
    const comparison = { status: behind ? "diverged" : "ahead", base_commit: { sha: main },
        merge_base_commit: { sha: pr.base.sha }, behind_by: behind ? 2 : 0, files };
    const integrated = {
        sha: merge, parents: [{ sha: main }, { sha: head }], commit: { tree: { sha: live.potentialMergeCommit.tree.oid } },
        files: structuredClone(files), stats: { total: 5 },
    };
    const mergedEntries = structuredClone(entries);
    if (behind) {
        integrated.files[0].patch = "@@ -3 +3 @@\n-upstream\n+integrated";
        integrated.files[0].sha = "4".repeat(40);
        mergedEntries.find(entry => entry.path === files[0].filename).sha = integrated.files[0].sha;
    }
    const trees = new Map([[main, trusted], [tree, entries], [mergedTree, mergedEntries]]);
    const latest = structuredClone(pr);
    const exported = { id: 200, name: "assess / Check CI assessment", conclusion: "success", run_id: 100, run_attempt: 1, steps: [] };
    const artifacts = [];
    const issues = [];
    const calls = [];
    const github = {
        graphql: async query => {
            const result = { databaseId: REPOSITORY.id, isPrivate: false, defaultBranchRef: { name: "main", target: { oid: main } } };
            if (query.includes("CIHead")) return { repository: { ...result, pullRequest: live } };
            assert.match(query, /ReviewInventory/);
            return { repository: { ...result, page: connection(issues) } };
        },
        rest: {
            git: { getTree: async ({ tree_sha }) => {
                assert.ok(trees.has(tree_sha));
                return data({ sha: tree_sha, tree: trees.get(tree_sha), truncated: false });
            } },
            repos: {
                getBranch: async () => data({ commit: { sha: main } }),
                getContent: async () => data({ type: "file", encoding: "base64", sha: main, size: policy.length,
                    content: Buffer.from(policy).toString("base64") }),
                compareCommitsWithBasehead: async ({ basehead }) => {
                    assert.equal(basehead, `${main}...${head}`);
                    return data(comparison);
                },
                getCommit: async ({ ref, per_page }) => {
                    assert.equal(ref, `refs/pull/${pr.number}/merge`);
                    assert.ok(per_page > 12);
                    return data(integrated);
                },
            },
            actions: {
                listWorkflowRunsForRepo: async ({ event, head_sha }) => {
                    assert.equal(event, "pull_request");
                    assert.equal(head_sha, head);
                    return data({ total_count: runs.length, workflow_runs: runs });
                },
                getWorkflowRun: async ({ run_id }) => data(runs.find(run => run.id === run_id)),
                listJobsForWorkflowRunAttempt: async ({ run_id, attempt_number }) => {
                    assert.equal(attempt_number, 1);
                    const jobs = run_id === context.runId ? [exported] : [];
                    return data({ jobs, total_count: jobs.length });
                },
                listArtifactsForRepo: async ({ name }) => {
                    const matches = artifacts.filter(row => row.name === name);
                    return data({ artifacts: matches.slice(0, 2), total_count: matches.length });
                },
                getArtifact: async ({ artifact_id }) => data(artifacts.find(row => row.id === artifact_id)),
            },
            pulls: { get: async ({ pull_number }) => {
                assert.equal(pull_number, pr.number);
                calls.push("read head");
                return data(latest);
            } },
        },
        request: async (route, args) => {
            assert.equal(route, "POST /repos/{owner}/{repo}/actions/runs/{run_id}/approve");
            assert.deepEqual(args, { owner: REPOSITORY.owner, repo: REPOSITORY.repo, run_id: args.run_id });
            calls.push(args.run_id);
            return { status: 201 };
        },
    };
    function retain(name) {
        const id = artifacts.length + 10;
        artifacts.push({ id, name, workflow_run: {
            id: context.runId, repository_id: REPOSITORY.id,
            head_repository_id: pr.head.repo.id, head_branch: pr.head.ref, head_sha: pr.head.sha,
        },
            expired: false, expires_at: new Date(Date.now() + 7 * 86400000).toISOString() });
        return String(id);
    }
    const prepare = () => prepareCI(github, context, env);
    async function reserve() {
        const plan = await prepare();
        assert.equal(plan.manual, undefined);
        Object.assign(env, { TYPECHAT_SNAPSHOT: plan.snapshot, TYPECHAT_CI_SLOT: plan.slot,
            TYPECHAT_CI_BUDGET_ID: retain(plan.slot), TYPECHAT_CI_INTENT_ID: retain(plan.intent) });
    }
    async function assess(change = {}) {
        await reserve();
        await prepareAssessment(github, context, env);
        const input = readJson(path.join(temp, ".typechat-ci"), "context.json", 131072);
        const report = { number: pr.number, head, patchHash: input.patchHash, files: input.files.map(f => f.filename),
            decision: "routine", reason: "ordinary", ...change };
        writeJson(path.join(temp, "typechat-ci-triage"), "ci-triage.json", report);
        const hash = await stageTriage(temp, path.join(temp, "scan"), context, env, github);
        writeJson(path.join(temp, "typechat-triage-scan"), "scan.json", createCandidateScan(hash, "success", 100, 1));
        const result = await checkedAssessment(github, context, env);
        exported.steps = [{ name: `Confirm routine CI assessment for ${env.TYPECHAT_SNAPSHOT}`, conclusion: result.routine ? "success" : "skipped" }];
        if (await routineAssessment(github, context, env)) env.TYPECHAT_CI_ROUTINE = env.TYPECHAT_SNAPSHOT;
        return result;
    }
    return { context, env, pr, github, runs, live, files, trusted, entries, mergedEntries, integrated, comparison, latest,
        calls, exported, artifacts, issues, prepare, reserve, assess, authorize: () => authorizeCI(github, context, env) };
}

test("only a checked routine verdict can authorize both exact pending runs, each after a fresh head check", async t => {
    const { assess, authorize, calls, env, files, prepare } = fixture(t);
    assert.equal((await assess()).routine, true);
    const scan = readJson(path.join(env.RUNNER_TEMP, "scan"), "agent_output.json", 131072);
    assert.deepEqual(JSON.parse(scan.items.find(item => item.type === "ci-changes").content).map(f => f.filename), files.map(f => f.filename));
    assert.deepEqual(await authorize(), [500, 501]);
    assert.deepEqual(calls, ["read head", 500, "read head", 501]);
    assert.match((await prepare()).manual, /already reserved/);
});

test("both CI reservations must belong to this run and the exact fork revision before assessment", async t => {
    for (const key of ["TYPECHAT_CI_BUDGET_ID", "TYPECHAT_CI_INTENT_ID"]) {
        for (const mismatch of [
            { head_sha: main }, { head_repository_id: REPOSITORY.id }, { head_branch: "other" },
            { head_branch: undefined }, { repository_id: 321 }, { id: 101 },
        ]) {
            const f = fixture(t);
            await f.reserve();
            const artifact = f.artifacts.find(row => row.id === Number(f.env[key]));
            Object.assign(artifact.workflow_run, mismatch);
            await assert.rejects(prepareAssessment(f.github, f.context, f.env), /Unverified or duplicate CI reservation/);
            assert.ok(!fs.existsSync(path.join(f.env.GITHUB_WORKSPACE, ".typechat-ci", "context.json")));
        }
    }
});

test("a diverged fork is assessed and scanned against the current test merge, not its submitted tree", async t => {
    const f = fixture(t, { behind: true });
    const settle = new Function("github", "vars", `return (${gate.jobs.settle.if});`);
    assert.ok(settle({ repository: repository.full_name, repository_id: String(repository.id), run_attempt: 1,
        ref: f.context.ref, sha: main, event: f.context.payload }, f.env));
    assert.equal((await f.assess()).routine, true);
    const input = readJson(path.join(f.env.GITHUB_WORKSPACE, ".typechat-ci"), "context.json", 131072);
    assert.equal(input.head, head);
    assert.equal(input.commit, main);
    assert.equal(input.merge, merge);
    assert.equal(input.files[0].patch, f.integrated.files[0].patch);
    assert.equal(input.files[0].blob, f.integrated.files[0].sha);
    const scan = readJson(path.join(f.env.RUNNER_TEMP, "scan"), "agent_output.json", 131072);
    assert.deepEqual(JSON.parse(scan.items.find(item => item.type === "ci-changes").content), input.files);
    assert.deepEqual(await f.authorize(), [500, 501]);
});

test("an unguarded, stale or incomplete fork or merge stays manual before spending", async t => {
    for (const change of [
        f => { f.trusted[2].sha = head; },
        f => { f.entries[1].sha = head; },
        f => { f.mergedEntries[2].sha = head; },
        f => { f.entries.at(-1).mode = "100755"; },
        f => { f.mergedEntries.at(-1).mode = "120000"; },
        f => { f.files[0].additions++; },
        f => { f.integrated.files[0].additions++; },
        f => { f.integrated.files[0].sha = head; },
        f => { f.integrated.files[0].filename = ".github/workflows/ci.js.yml"; },
        f => { f.integrated.files.pop(); },
        f => { f.integrated.stats.total++; },
        f => { f.integrated.parents.reverse(); },
        f => { f.integrated.sha = main; },
        f => { f.integrated.commit.tree.sha = tree; },
        f => { f.live.potentialMergeCommit.parents.nodes[0].oid = forkPoint; },
        f => { f.runs[1].created_at = f.pr.created_at; },
        f => { f.runs[0].pull_requests = [{ number: f.pr.number, head: { sha: head }, base: { ref: "main", sha: forkPoint } }]; },
    ]) {
        const f = fixture(t, { behind: true });
        change(f);
        assert.ok((await f.prepare()).manual, String(change));
        assert.deepEqual(f.calls, []);
    }
});

test("even identical patch text cannot transfer to a different test merge during scanning or between approvals", async t => {
    const f = fixture(t, { behind: true });
    await f.assess();
    f.integrated.sha = head;
    await assert.rejects(stageTriage(f.env.RUNNER_TEMP, path.join(f.env.RUNNER_TEMP, "rescan"), f.context, f.env, f.github),
        /assessment|merge/);
    f.integrated.sha = merge;
    const send = f.github.request;
    f.github.request = async (...args) => {
        const response = await send(...args);
        f.live.potentialMergeCommit.oid = forkPoint;
        return response;
    };
    await assert.rejects(f.authorize(), /test merge changed/);
    assert.deepEqual(f.calls, ["read head", 500]);
});

test("both CI matrices stop stale fork runs before checkout and pin checkout to the verified merge", async () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const jobs = [workflow("ci.js").jobs.build, workflow("ci.python").jobs.pyright];
    // No repository helper is available until after the check succeeds.
    assert.deepEqual(jobs[0].steps[0], jobs[1].steps[0]);
    for (const job of jobs) {
        const [guard, checkout] = job.steps;
        assert.match(guard.uses, /^actions\/github-script@[0-9a-f]{40}$/);
        assert.equal(guard["continue-on-error"], undefined);
        assert.equal(guard.with["result-encoding"], "string");
        assert.match(checkout.uses, /^actions\/checkout@/);
        assert.equal(checkout.if, undefined);
        assert.equal(checkout.with.ref, "${{ steps." + guard.id + ".outputs.result }}");
        const applies = new Function("github", `return (${guard.if});`);
        const pr = { base: { ref: "main", sha: forkPoint }, head: { sha: head, repo: { id: 321 } } };
        const event = { number: 31, pull_request: pr };
        const trigger = { event_name: "pull_request", event, repository_id: String(repository.id) };
        assert.ok(applies(trigger));
        assert.ok(!applies({ ...trigger, event_name: "push" }));
        assert.ok(!applies({ ...trigger, repository_id: "321" }));
        const context = { ref: "refs/pull/31/merge", sha: merge, payload: event };
        const verify = new AsyncFunction("github", "context", guard.with.script);
        const refs = { "heads/main": main, "pull/31/head": head };
        const commit = { sha: merge, parents: [{ sha: main }, { sha: head }] };
        const github = { rest: {
            git: { getRef: async ({ ref }) => data({ object: { sha: refs[ref] } }) },
            repos: { getCommit: async ({ ref }) => {
                assert.equal(ref, context.ref);
                return data(commit);
            } },
        } };
        assert.equal(await verify(github, context), merge);
        await assert.rejects(verify(github, { ...context, sha: forkPoint }), /merge/);
        refs["heads/main"] = forkPoint;
        await assert.rejects(verify(github, context), /merge/);
        refs["heads/main"] = main;
        refs["pull/31/head"] = forkPoint;
        await assert.rejects(verify(github, context), /merge/);
        refs["pull/31/head"] = head;
        commit.parents.reverse();
        await assert.rejects(verify(github, context), /merge/);
    }
});

test("a newer head blocks the first approval or revokes the second without retargeting it", async t => {
    for (const changeAfterFirst of [false, true]) {
        const { assess, authorize, calls, github, latest } = fixture(t);
        await assess();
        if (changeAfterFirst) {
            const send = github.request;
            github.request = async (...args) => {
                latest.head.sha = "f".repeat(40);
                return send(...args);
            };
        } else latest.head.sha = "f".repeat(40);
        await assert.rejects(authorize(), /latest PR revision changed/);
        assert.deepEqual(calls.filter(Number.isInteger), changeAfterFirst ? [500] : []);
    }
});

test("an owner decision, inbox task or reserved write stops CI immediately before either approval", async t => {
    const target = { number: 31, head, kind: "ci" };
    const interventions = [
        f => { f.live.reviews = connection([{ commit: { oid: head } }]); },
        f => f.issues.push({
            number: 91, id: "I_91", author: { __typename: "Bot", id: ACTIONS_BOT_ID },
            body: `${marker(target)}\n\nInspect CI.`, closed: false, locked: false, lastEditedAt: null,
        }),
        f => f.artifacts.push({
            id: 333, name: intentName(target), workflow_run: { id: 99, repository_id: REPOSITORY.id },
        }),
    ];
    for (const intervene of interventions) {
        for (const index of [0, 1]) {
            const f = fixture(t);
            await f.assess();
            const getRun = f.github.rest.actions.getWorkflowRun;
            f.github.rest.actions.getWorkflowRun = async request => {
                const response = await getRun(request);
                if (request.run_id === f.runs[index].id) intervene(f);
                return response;
            };
            await assert.rejects(f.authorize(), /owner decision|maintainer decision/);
            assert.deepEqual(f.calls.filter(Number.isInteger), index === 0 ? [] : [500]);
        }
    }
});

test("an older decision and a running first job do not block the second pending run", async t => {
    const f = fixture(t);
    f.live.reviews = connection([{ commit: { oid: main } }]);
    await f.assess();
    const send = f.github.request;
    f.github.request = async (...args) => {
        const response = await send(...args);
        f.runs[0].status = "in_progress";
        f.runs[0].conclusion = null;
        return response;
    };
    assert.deepEqual(await f.authorize(), [500, 501]);
});

test("workflow, build, dependency, hook, rename, executable and incomplete changes stay manual before spending", async t => {
    for (const file of [".github/workflows/ci.js.yml", "tools/pr-queue.mjs", "typescript/package-lock.json",
        "typescript/package.json", "python/pyproject.toml", "python/tests/conftest.py", "python/src/typechat/__about__.py",
        "typescript/src/tsconfig.json", "scripts/build.ts", "typescript/src/../tools.ts", "site/src/pages/index.astro"]) {
        const f = fixture(t);
        f.live.files.nodes[0].path = file;
        assert.match((await f.prepare()).manual, /maintainer inspection/, file);
    }
    for (const mutate of [
        f => { f.files[0].previous_filename = ".github/workflows/ci.js.yml"; },
        f => { f.files[0].patch = undefined; },
        f => { f.files[0].additions++; },
        f => { f.files[0].patch += "x".repeat(98304); },
        f => { f.entries.at(-1).mode = "100755"; },
        f => { f.entries.at(-1).mode = "120000"; },
        f => { f.entries[1].sha = head; },
        f => { f.comparison.merge_base_commit.sha = head; },
        f => { f.live.files.totalCount++; },
        f => { f.live.headRef.target.associatedPullRequests.totalCount++; },
        f => { f.live.potentialMergeCommit.parents.nodes[0].oid = head; },
        f => { f.live.potentialMergeCommit.tree.oid = main; },
        f => { f.live.locked = true; },
        f => { f.live.reviews = connection([{ commit: { oid: head } }]); },
        f => { f.live.reviews = connection([{ commit: null }]); },
        f => { f.live.reviews.totalCount++; },
        f => { f.runs[0].pull_requests = [{ number: 32 }]; },
        f => { f.runs[0].workflow_id = 42; },
        f => { f.runs[0].head_repository = { id: 999 }; },
        f => { f.runs[0].head_branch = "other"; },
        f => { f.runs[0].event = "push"; },
        f => { f.runs[0].run_attempt++; },
        f => { f.runs[0].conclusion = "success"; },
        f => { f.runs.push({ ...f.runs[1], id: 999 }); },
    ]) {
        const f = fixture(t);
        mutate(f);
        assert.ok((await f.prepare()).manual, String(mutate));
        assert.deepEqual(f.calls, []);
    }
});

test("missing activation, reruns, an untrusted event or shadow-only mode never authorize workflows", async t => {
    for (const key of ["TYPECHAT_PR_CI_REVIEW_ENABLED", "TYPECHAT_PR_REVIEW_ENABLED", "TYPECHAT_PR_REVIEW_ISSUES_ENABLED",
        "GITHUB_WORKFLOW_REF", "GITHUB_RUN_ATTEMPT"]) {
        const f = fixture(t);
        f.env[key] = "2";
        await assert.rejects(f.prepare(), /opted-in/);
    }
    const untrusted = fixture(t);
    untrusted.context.eventName = "pull_request";
    await assert.rejects(untrusted.prepare(), /opted-in/);
    const shadow = fixture(t);
    delete shadow.env.TYPECHAT_PR_CI_APPROVAL_ENABLED;
    await shadow.assess();
    await assert.rejects(shadow.authorize(), /Explicit CI approval/);
    shadow.env.TYPECHAT_PR_CI_APPROVAL_ENABLED = "true";
    await assert.rejects(shadow.authorize(), /no longer matches/);
    assert.deepEqual(shadow.calls, []);
    const manual = fixture(t);
    assert.equal((await manual.assess({ decision: "manual", reason: "uncertain" })).routine, false);
    await assert.rejects(manual.authorize(), /Explicit CI approval/);
    assert.deepEqual(manual.calls, []);
});

test("missing files, contradictory decisions, bad usage or an edited assessment cannot clear CI", async t => {
    for (const change of [{ files: [] }, { number: 32 }, { head: main }, { patchHash: head },
        { decision: "manual" }, { reason: "execution" }, { approved: true }]) {
        await assert.rejects(fixture(t).assess(change), /assessment|exact PR/);
    }
    const { github, context, env, assess, exported } = fixture(t);
    await assess();
    exported.steps[0].name = `Confirm routine CI assessment for ${"0".repeat(64)}`;
    await assert.rejects(routineAssessment(github, context, env), /assessment result/);
    env.TYPECHAT_MAIN_CREDITS = "100.1";
    await assert.rejects(checkedAssessment(github, context, env), /usage/);
    env.TYPECHAT_MAIN_CREDITS = "90";
    fs.appendFileSync(path.join(env.RUNNER_TEMP, "typechat-ci-triage", "ci-triage.json"), " ");
    await assert.rejects(checkedAssessment(github, context, env), /threat-scanned/);
});

test("a changed run, a stale reservation or changed main prevents approval", async t => {
    for (const mutate of [
        f => { f.runs[1].id++; },
        f => { f.artifacts[1].expired = true; },
        f => { f.artifacts[0].workflow_run.id++; },
        f => { f.artifacts[1].workflow_run.head_sha = main; },
        f => { f.artifacts[0].workflow_run.head_repository_id++; },
        f => { f.artifacts[0].workflow_run.head_branch = "other"; },
        f => { f.github.rest.repos.getBranch = async () => data({ commit: { sha: head } }); },
        f => { f.github.rest.actions.getWorkflowRun = async () => data({ ...f.runs[0], conclusion: "success" }); },
        f => { f.github.rest.actions.listJobsForWorkflowRunAttempt = async () => data({ total_count: 1, jobs: [{ id: 1 }] }); },
    ]) {
        const f = fixture(t);
        await f.assess();
        mutate(f);
        await assert.rejects(f.authorize(), /matches|reservation|pending CI run|main/);
        assert.deepEqual(f.calls.filter(Number.isInteger), []);
    }
});

test("an uncertain GitHub response stops the pair and the durable intent prevents a second attempt", async t => {
    const { github, assess, authorize, prepare } = fixture(t);
    await assess();
    let calls = 0;
    github.request = async () => { calls++; throw new Error("approval unavailable"); };
    await assert.rejects(authorize(), /unconfirmed/);
    assert.equal(calls, 1);
    assert.match((await prepare()).manual, /No automatic retry/);
});

test("the controller debounces revisions and grants Actions write only to the separately opted-in writer", () => {
    assert.deepEqual(gate.on, { pull_request_target: { branches: ["main"], types: ["opened", "synchronize", "reopened", "ready_for_review"] } });
    assert.ok(gate.concurrency["cancel-in-progress"]);
    assert.match(gate.concurrency.group, /pull_request\.number/);
    assert.deepEqual(gate.permissions, {});
    const { settle, prepare, assess, verify, authorize } = gate.jobs;
    const wait = Number(/^sleep (\d+)$/.exec(settle.steps[0].run)?.[1]);
    assert.equal(wait, 10 * 60);
    assert.ok(settle["timeout-minutes"] * 60 > wait);
    assert.equal(prepare.needs, "settle");
    assert.ok(prepare.concurrency.group === workflow("pr-triage.lock").jobs.admit.concurrency.group);
    assert.equal(assess.uses, "./.github/workflows/ci-triage.lock.yml");
    assert.deepEqual(Object.keys(worker.on), ["workflow_call"]);
    assert.deepEqual(worker.permissions, {});
    for (const job of [prepare, assess, verify, ...Object.values(worker.jobs)]) {
        for (const [name, value] of Object.entries(job.permissions ?? {})) {
            if (value === "write") assert.equal(name, "copilot-requests");
        }
    }
    assert.deepEqual(authorize.permissions, { actions: "write", contents: "read", issues: "read", "pull-requests": "read" });
    const allowed = new Function("github", "vars", "needs", `return (${authorize.if});`);
    const vars = { TYPECHAT_PR_CI_APPROVAL_ENABLED: "true", TYPECHAT_PR_CI_REVIEW_ENABLED: "true",
        TYPECHAT_PR_REVIEW_ENABLED: "true", TYPECHAT_PR_REVIEW_ISSUES_ENABLED: "true" };
    const needs = { prepare: { outputs: { snapshot: head } }, verify: { result: "success", outputs: { routine: head } } };
    assert.ok(allowed({ run_attempt: 1 }, vars, needs));
    for (const key of Object.keys(vars)) assert.ok(!allowed({ run_attempt: 1 }, { ...vars, [key]: "" }, needs));
    assert.ok(!allowed({ run_attempt: 2 }, vars, needs));
    needs.verify.outputs.routine = main;
    assert.ok(!allowed({ run_attempt: 1 }, vars, needs));
    for (const job of [prepare, verify, authorize, worker.jobs.agent, worker.jobs.report]) {
        const checkout = job.steps.find(step => step.uses?.startsWith("actions/checkout@"));
        assert.equal(checkout.with.ref, "${{ github.sha }}");
        assert.equal(checkout.with["persist-credentials"], false);
    }
    for (const [job, limit] of [[worker.jobs.agent, ciBudget.reviewer], [worker.jobs.detection, ciBudget.scan]]) {
        assert.ok(job.steps.find(step => step.id?.endsWith("agentic_execution")).run.includes(`GH_AW_MAX_AI_CREDITS="${limit}"`));
    }
    const agent = worker.jobs.agent.steps.find(step => step.id === "agentic_execution");
    assert.match(agent.run, /--available-tools=apply_patch,glob,rg,view,safeoutputs-noop,safeoutputs-report_incomplete /);
    assert.ok(JSON.stringify(worker.jobs.detection).includes("ci-changes"));
    for (const ci of ciWorkflows) {
        const bytes = Buffer.from(fs.readFileSync(new URL(`../../${ci.path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n"));
        assert.equal(createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"), ci.blob,
            "Reassess CI eligibility before updating a workflow pin.");
    }
});
