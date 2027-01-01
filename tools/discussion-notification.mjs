// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import path from "node:path";
import {
    ACTIONS_BOT_ID, OWNER, REPOSITORY, digest, exactKeys, priorIntent, readJson, requireValue, writeDiscussionComment, writeJson,
} from "./discussion-draft.mjs";
import { supportContext } from "./discussion-triage.mjs";

const api = { owner: REPOSITORY.owner, repo: REPOSITORY.repo };
const repo = `${api.owner}/${api.repo}`;
const url = `https://github.com/${repo}`;
const sourcePath = ".github/workflows/discussion-triage.lock.yml";
const day = 24 * 60 * 60 * 1000;
const messages = {
    needs_reply: "A suggested reply is ready for your review.",
    needs_maintainer: "This discussion needs your judgment.",
};

async function checkedRun(github, context, env, clock) {
    const { repository, workflow_run: source, action } = context.payload;
    const branch = repository?.default_branch;
    requireValue(env.TYPECHAT_DISCUSSION_TRIAGE_ENABLED === "true" && env.TYPECHAT_DISCUSSION_MENTIONS_ENABLED === "true" &&
        context.eventName === "workflow_run" && action === "completed" && repository?.id === REPOSITORY.id &&
        repository.full_name === repo && repository.private === false && branch && context.ref === `refs/heads/${branch}` &&
        env.GITHUB_WORKFLOW_REF === `${repo}/.github/workflows/discussion-notify.yml@${context.ref}` &&
        (env.GITHUB_RUN_ATTEMPT === "1" || env.GITHUB_TRIGGERING_ACTOR === OWNER.login) &&
        Number.isSafeInteger(source?.id) && source.id > 0 && source.conclusion === "success",
    "Expected an opted-in support completion on the trusted default branch.");
    const { data: run } = await github.rest.actions.getWorkflowRun({ ...api, run_id: source.id });
    const age = clock().getTime() - Date.parse(run.created_at);
    requireValue(run.id === source.id && run.run_attempt === source.run_attempt && run.status === "completed" &&
        run.conclusion === "success" && run.path === sourcePath && run.repository?.id === REPOSITORY.id &&
        run.head_repository?.id === REPOSITORY.id && run.head_branch === branch && run.head_sha === context.sha &&
        /^[a-f0-9]{40}$/.test(context.sha) && run.actor?.type === "User" &&
        (run.run_attempt === 1 || run.triggering_actor?.id === OWNER.id) && age >= 0 && age < day &&
        ["discussion", "discussion_comment"].includes(run.event) && run.event === source.event &&
        run.display_title === source.display_title, "The support run is stale, untrusted or incomplete.");
    return run;
}

export async function notificationArtifact(github, context, env, clock = () => new Date()) {
    const run = await checkedRun(github, context, env, clock);
    // A successful workflow can have a skipped report. An artifact name alone is not authorization.
    const { data: jobs } = await github.rest.actions.listJobsForWorkflowRunAttempt({
        ...api, run_id: run.id, attempt_number: run.run_attempt, per_page: 100,
    });
    requireValue(Array.isArray(jobs.jobs) && jobs.jobs.length === jobs.total_count, "Incomplete support job history.");
    const reports = jobs.jobs.filter(job => job.name === "Show the checked support assessment");
    requireValue(reports.length === 1, "Expected one support report job.");
    const report = reports[0];
    if (report.conclusion === "skipped") return null;
    const upload = report.steps?.find(step => step.name === "Export checked support notification");
    requireValue(report.conclusion === "success" && upload, "Missing checked support export step.");
    if (upload.conclusion === "skipped") return null;
    requireValue(upload.conclusion === "success", "The checked support export failed.");
    const name = `typechat-support-notification-${run.run_attempt}`;
    const { data } = await github.rest.actions.listWorkflowRunArtifacts({ ...api, run_id: run.id, name, page: 1, per_page: 2 });
    const artifact = data.artifacts?.[0];
    requireValue(data.total_count === 1 && data.artifacts.length === 1 && artifact.name === name &&
        Number.isSafeInteger(artifact.id) && artifact.id > 0 && artifact.expired === false &&
        artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 8192 &&
        artifact.workflow_run?.id === run.id && artifact.workflow_run.repository_id === REPOSITORY.id &&
        artifact.workflow_run.head_repository_id === REPOSITORY.id && artifact.workflow_run.head_sha === run.head_sha &&
        Date.parse(artifact.created_at) >= Date.parse(run.run_started_at), "Missing or invalid support notification artifact.");
    return artifact.id;
}

function validateRequest(context, request) {
    exactKeys(request, ["version", "runId", "attempt", "number", "id", "category", "snapshot", "status"],
        "Unexpected support notification fields.");
    const source = context.payload.workflow_run;
    requireValue(request.version === 1 && request.runId === source.id && request.attempt === source.run_attempt &&
        Number.isSafeInteger(request.attempt) && request.attempt > 0 && Number.isSafeInteger(request.number) && request.number > 0 &&
        source.display_title.startsWith(`TypeChat support: #${request.number} / ${source.event} `) &&
        typeof request.id === "string" && /^[A-Za-z0-9_=-]{1,256}$/.test(request.id) &&
        ["general", "q-a"].includes(request.category) && typeof request.snapshot === "string" &&
        /^[a-f0-9]{64}$/.test(request.snapshot) && typeof request.status === "string" && Object.hasOwn(messages, request.status),
    "Invalid or mismatched support notification.");
    return request;
}

export function readNotification(context, env) {
    return validateRequest(context, readJson(path.join(env.RUNNER_TEMP, "typechat-support-notification"), "request.json", 2048));
}

function notificationBody({ number, status, runId, attempt }, key) {
    return `@${OWNER.login} ${messages[status]} [Checked support report](${url}/actions/runs/${runId}/attempts/${attempt})\n\n` +
        `<!-- typechat-support:v1:${number}:${key}:${status}:${runId}:${attempt} -->`;
}

function receiptKey(comment, target) {
    if (comment.author?.type !== "Bot" || comment.author.id !== ACTIONS_BOT_ID || comment.parentId !== null ||
        !comment.url.startsWith(`${target.url}#discussioncomment-`) || !comment.body.includes("<!-- typechat-support:v1:")) return null;
    const match = /<!-- typechat-support:v1:(\d+):([a-f0-9]{64}):(needs_reply|needs_maintainer):([1-9]\d*):([1-9]\d*) -->$/.exec(comment.body);
    requireValue(match && Number(match[1]) === target.number && comment.body === notificationBody({
        number: target.number, status: match[3], runId: Number(match[4]), attempt: Number(match[5]),
    }, match[2]), "A support notification was changed. Inspect the discussion before retrying.");
    return match[2];
}

async function notificationPlan(github, context, env, clock) {
    const run = await checkedRun(github, context, env, clock);
    const request = validateRequest(context, JSON.parse(env.TYPECHAT_SUPPORT_REQUEST));
    const { number, id, category } = request;
    const target = { kind: "discussion", number, id, category, url: `${url}/discussions/${number}` };
    const { data: repository } = await github.rest.repos.get(api);
    requireValue(repository.id === REPOSITORY.id && repository.full_name === repo && repository.private === false &&
        repository.default_branch === run.head_branch, "The repository or its default branch changed.");
    const head = await github.rest.repos.getBranch({ ...api, branch: run.head_branch });
    requireValue(head.data.commit?.sha === run.head_sha, "The default branch changed after the support assessment.");
    const current = await supportContext(github, target, run.head_sha);
    requireValue(current, "The target was closed, locked or moved.");
    const { title, body, answerId } = current.thread.target;
    const receipts = new Set();
    const comments = [];
    for (const comment of current.thread.comments) {
        const receipt = receiptKey(comment, target);
        if (receipt) receipts.add(receipt);
        else comments.push([comment.id, comment.parentId, comment.body.trim(), comment.minimized]);
    }
    // The same conversation needs one ping, even across edits to timestamps, retries or a different model verdict.
    const key = digest({ id, category, title: title.trim(), body: body.trim(), answerId, comments });
    if (receipts.has(key)) return null;
    requireValue(current.snapshot === request.snapshot, "The conversation or policy changed before notification.");
    const message = notificationBody(request, key);
    return {
        target, body: message, intentName: `typechat-support-intent-${key}`,
        intent: {
            version: 1, target, runId: context.runId, attempt: Number(env.GITHUB_RUN_ATTEMPT),
            sourceRunId: run.id, sourceAttempt: run.run_attempt, bodyHash: digest(message),
        },
    };
}

export async function checkNotification(github, context, env, clock = () => new Date()) {
    const plan = await notificationPlan(github, context, env, clock);
    if (!plan) return null;
    requireValue(!await priorIntent(github, plan.intentName),
        "A support notification was already attempted. Inspect the discussion and intent; do not retry blindly.");
    writeJson(path.join(env.RUNNER_TEMP, "typechat-support-intent"), "intent.json", plan.intent);
    return plan.intentName;
}

export async function publishNotification(github, context, env, clock = () => new Date()) {
    const id = Number(env.TYPECHAT_SUPPORT_INTENT_ID);
    requireValue(Number.isSafeInteger(id) && id > 0, "Missing support notification intent.");
    const { data: intent } = await github.rest.actions.getArtifact({ ...api, artifact_id: id });
    requireValue(intent.id === id && intent.name === env.TYPECHAT_SUPPORT_INTENT_NAME &&
        intent.workflow_run?.id === context.runId && intent.workflow_run.repository_id === REPOSITORY.id &&
        intent.workflow_run.head_sha === context.sha && intent.expired === false &&
        Date.parse(intent.expires_at) > clock().getTime() + day, "The support notification intent is stale or unverified.");
    requireValue(!await priorIntent(github, intent.name, id), "A prior support notification intent blocks publication.");
    const plan = await notificationPlan(github, context, env, clock);
    if (!plan) return null;
    const reserved = readJson(path.join(env.RUNNER_TEMP, "typechat-support-intent"), "intent.json", 2048);
    requireValue(plan.intentName === intent.name && digest(reserved) === digest(plan.intent),
        "The support notification changed during the write handoff.");
    return writeDiscussionComment(github, plan.target, plan.body);
}
