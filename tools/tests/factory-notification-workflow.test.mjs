// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { OWNER, REPOSITORY } from "../discussion-draft.mjs";
import { IMPLEMENTATION_APP } from "../implementation-app.mjs";

const workflow = parse(fs.readFileSync(new URL("../../.github/workflows/factory-notification-test.yml", import.meta.url), "utf8"));
const job = workflow.jobs["reviewer-notification"];
const [app, publish] = job.steps;
const head = "factory/notification-app-test";
const base = "factory/pilot";
const context = { ref: `refs/heads/${head}`, sha: "a".repeat(40) };
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const run = new AsyncFunction("github", "context", "core", "process", "setTimeout", publish.with.script);

test("only the owner's first branch creation can use the scoped App token", () => {
    const allowed = new Function("github", `return (${job.if});`);
    const push = { repository: "microsoft/TypeChat", repository_id: String(REPOSITORY.id),
        actor: OWNER.login, actor_id: String(OWNER.id), event: { created: true }, run_attempt: "1" };
    assert.deepEqual(workflow.on, { push: { branches: [head] } });
    assert.equal(allowed(push), true);
    for (const change of [{ actor: "other" }, { actor_id: "1" }, { repository_id: "1" },
        { event: { created: false } }, { run_attempt: "2" }]) {
        assert.equal(allowed({ ...push, ...change }), false);
    }
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(app.with, {
        "app-id": "${{ vars.DEPENDABOT_APP_ID }}", "private-key": "${{ secrets.DEPENDABOT_APP_PRIVATE_KEY }}",
        owner: REPOSITORY.owner, repositories: REPOSITORY.repo, "permission-contents": "read", "permission-pull-requests": "write",
    });
    assert.equal(publish.with["github-token"], "${{ steps.app.outputs.token }}");
    assert.equal(publish.with.retries, 0);
});

function fixture() {
    const pr = {
        number: 42, state: "open", draft: false, user: { id: IMPLEMENTATION_APP.botId, login: IMPLEMENTATION_APP.botLogin },
        head: { ref: head, sha: context.sha, repo: REPOSITORY },
        base: { ref: base, sha: "aabd7089d717234b34810400398e6c678cd4d5a5", repo: REPOSITORY },
        requested_reviewers: [],
    };
    const state = { pr, events: [], creates: [], requests: [], scope: { total_count: 1, repositories: [REPOSITORY] } };
    const rest = {
        apps: { listReposAccessibleToInstallation: async () => ({ data: state.scope }) },
        git: { getRef: async ({ ref }) => ({ data: { object: ref === `heads/${head}` ? pr.head : pr.base } }) },
        issues: { listEventsForTimeline: async () => ({ data: state.events }) },
        pulls: {
            list: async ({ head, state: filter }) => {
                assert.equal(filter, "all");
                return { data: state.creates.filter(pr => `microsoft:${pr.head}` === head) };
            },
            create: async request => { state.creates.push(request); return { data: { number: 42 } }; },
            get: async () => ({ data: pr }),
            requestReviewers: async request => { state.requests.push(request); pr.requested_reviewers.push(OWNER); },
        },
    };
    const env = { APP_ID: String(IMPLEMENTATION_APP.id), APP_SLUG: IMPLEMENTATION_APP.slug };
    return { state, rest, execute: () => run({ rest }, context, { notice() {}, info() {} }, { env }, resolve => resolve()) };
}

test("one non-draft pilot PR requests the owner once, even after the request disappears", async () => {
    const { state, execute } = fixture();
    await execute();
    state.pr.requested_reviewers = [];
    await assert.rejects(execute, /previous test PR/);
    assert.equal(state.creates.length, 1);
    assert.equal(state.creates[0].head, head);
    assert.equal(state.creates[0].base, base);
    assert.equal(state.creates[0].draft, false);
    assert.deepEqual(state.requests, [{ owner: "microsoft", repo: "TypeChat", pull_number: 42, reviewers: [OWNER.login] }]);
});

test("an automatic code-owner request is not duplicated or reinstated after removal", async () => {
    const pending = fixture();
    pending.state.pr.requested_reviewers.push(OWNER);
    await pending.execute();
    assert.equal(pending.state.requests.length, 0);
    const removed = fixture();
    removed.state.events.push({ event: "review_request_removed", requested_reviewer: OWNER });
    await assert.rejects(removed.execute, /review history/i);
    assert.equal(removed.state.requests.length, 0);
    const unknown = fixture();
    unknown.state.pr.requested_reviewers.push({ login: OWNER.login });
    await assert.rejects(unknown.execute, /Cannot verify/);
    assert.equal(unknown.state.requests.length, 0);
});

test("unexpected grants, stale refs and retargeted PRs block writes", async () => {
    const grant = fixture();
    grant.state.scope.total_count = 2;
    await assert.rejects(grant.execute, /restricted to TypeChat/);
    assert.equal(grant.state.creates.length, 0);
    const stale = fixture();
    stale.state.pr.head.sha = "b".repeat(40);
    await assert.rejects(stale.execute, /branch moved/);
    assert.equal(stale.state.creates.length, 0);
    const changed = fixture();
    changed.state.pr.base.ref = "main";
    await assert.rejects(changed.execute, /Cannot verify/);
    assert.equal(changed.state.requests.length, 0);
});

test("an unconfirmed review request fails without retrying", async () => {
    const { rest, state, execute } = fixture();
    rest.pulls.requestReviewers = async request => { state.requests.push(request); };
    await assert.rejects(execute, /unconfirmed/);
    assert.equal(state.requests.length, 1);
});
