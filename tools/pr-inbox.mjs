// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import path from "node:path";
import {
    ACTIONS_BOT_ID, MAX_COMMENT_BYTES, OWNER, REPOSITORY, digest, exactKeys, priorIntent, readJson,
    requireValue, writeDiscussionComment, writeJson,
} from "./discussion-draft.mjs";
import {
    api, checkedExportJob, ciLinks, decisionName, intentName, isDecisionArtifact, marker, requireScheduled, reviewLabel,
    revisionKey, runPages, url,
} from "./pr-queue.mjs";
import { missingLabels, recheck, reviewText } from "./pr-triage.mjs";

export async function decisionArtifact(github, context, env) {
    requireScheduled(context, env, true);
    const number = Number(env.TYPECHAT_PR);
    requireValue(env.TYPECHAT_KIND === "review" && Number.isSafeInteger(number) && number > 0 &&
        /^[a-f0-9]{40}$/.test(env.TYPECHAT_HEAD), "Invalid review request.");
    const source = { ...api, run_id: context.runId };
    const jobs = await runPages(github.rest.actions.listJobsForWorkflowRunAttempt, { ...source, attempt_number: 1 }, "jobs");
    if (jobs.some(job => job.conclusion === "success" && job.name.endsWith(`Reserve review credits for PR ${number}`) &&
        job.steps?.some(step => step.name === `Hold credits for PR ${number}` && step.conclusion === "skipped"))) return null;
    requireValue(checkedExportJob(jobs, number), "Missing or incomplete checked review job. No issue will be created.");
    const name = decisionName({ number, head: env.TYPECHAT_HEAD });
    const { data } = await github.rest.actions.listWorkflowRunArtifacts({ ...source, name, per_page: 2 });
    const artifact = data.artifacts?.[0];
    requireValue(data.total_count === 1 && data.artifacts.length === 1 && isDecisionArtifact(artifact, name) &&
        artifact.workflow_run.id === context.runId && artifact.workflow_run.head_sha === context.sha,
    "Unverified review artifact.");
    return artifact.id;
}

async function plan(github, context, env, current = {}) {
    requireScheduled(context, env, true);
    const kind = env.TYPECHAT_KIND;
    requireValue(["review", "ci"].includes(kind), "Invalid inbox task.");
    const evidence = await recheck(github, context, env, kind);
    const { item, pr } = evidence;
    const publishIssue = env.TYPECHAT_PR_REVIEW_ISSUES_ENABLED === "true";
    let labels = [];
    let text;
    if (kind === "review") {
        const packet = readJson(path.join(env.RUNNER_TEMP, "typechat-pr-checked"), "decision.json", 65536);
        exactKeys(packet, ["runId", "attempt", "snapshot", "report"], "Unexpected decision fields.");
        requireValue(packet.runId === context.runId && packet.attempt === 1 && packet.snapshot === env.TYPECHAT_SNAPSHOT,
            "The checked decision belongs to a different review.");
        text = reviewText(evidence, packet.report);
        if (env.TYPECHAT_PR_REVIEW_LABELS_ENABLED === "true") {
            labels = missingLabels(packet.report, pr.labels.nodes).map(label => label.name);
        }
    } else {
        text = "CI needs a maintainer decision. Inspect the changes before authorizing any run. " +
            "No tests or full PR review are claimed for this revision yet.\n\n" + ciLinks(item.ci);
        if (env.TYPECHAT_PR_CI_REVIEW_ENABLED === "true") {
            text += `\n\nCheck the [CI gate runs](${url}/actions/workflows/ci-approval.yml) for this PR and commit. ` +
                "Confirm which runs still need authorization before acting.";
        }
    }
    const names = {};
    const blocked = "Previous inbox write is unconfirmed. Inspect the task and retained intent before recovery.";
    if (publishIssue) {
        names.issue = intentName(item);
        requireValue(!await priorIntent(github, names.issue, current.issue), blocked);
    }
    if (labels.length) {
        // A label reservation follows the revision, not the inbox setting or the issue lifecycle.
        const name = `typechat-pr-labels-intent-${revisionKey(item)}`;
        if (await priorIntent(github, name, current.labels)) {
            requireValue(publishIssue && current.labels === undefined, blocked);
            labels = [];
            text += "\n\n**Verify the PR labels manually.** A previous run reserved a label write for this revision. " +
                "This run did not retry it.";
        } else {
            names.labels = name;
        }
    }
    const action = kind === "ci" ? "CI authorization" : "Review";
    const title = `[${item.rank}] ${action} for PR #${item.number} at ${item.head.slice(0, 10)}`;
    const body = [
        marker(item),
        `${item.task ? "" : `@${OWNER.login} `}[PR #${item.number}](${url}/pull/${item.number}) ` +
            `at [${item.head.slice(0, 10)}](${url}/commit/${item.head}) - ${item.rank}: ${item.reason}.`,
        text,
        `[Workflow evidence](${url}/actions/runs/${context.runId}/attempts/1) | ` +
            "This task tracks one revision. Closing it does not approve or merge the PR.",
    ].join("\n\n");
    if (publishIssue) {
        requireValue(Buffer.byteLength(body) <= MAX_COMMENT_BYTES, "The checked inbox message exceeds the size limit.");
    }
    return {
        names, title, body, item, prId: pr.id,
        intent: {
            version: 1, runId: context.runId, commit: context.sha, key: revisionKey(item),
            task: item.task?.number ?? null, kind, publishIssue, labels, snapshot: env.TYPECHAT_SNAPSHOT, hash: digest({ title, body }),
        },
    };
}

export async function reserveTask(github, context, env) {
    const task = await plan(github, context, env);
    if (!task.intent.publishIssue && !task.intent.labels.length) return null;
    if (task.intent.publishIssue && !task.item.task) {
        const result = await github.rest.issues.checkUserCanBeAssigned({ ...api, assignee: OWNER.login });
        requireValue(result.status === 204, "The project owner cannot be assigned.");
    }
    writeJson(path.join(env.RUNNER_TEMP, "typechat-pr-intent"), "intent.json", task.intent);
    return task.names;
}

export async function publishTask(github, context, env) {
    requireScheduled(context, env, true);
    const ids = {};
    if (env.TYPECHAT_ISSUE_INTENT_ID) ids.issue = Number(env.TYPECHAT_ISSUE_INTENT_ID);
    if (env.TYPECHAT_LABEL_INTENT_ID) ids.labels = Number(env.TYPECHAT_LABEL_INTENT_ID);
    requireValue(Object.keys(ids).length > 0, "Missing inbox write intent.");
    const task = await plan(github, context, env, ids);
    exactKeys(ids, Object.keys(task.names), "Missing or unexpected inbox write intent.");
    const reserved = readJson(path.join(env.RUNNER_TEMP, "typechat-pr-intent"), "intent.json", 2048);
    requireValue(digest(reserved) === digest(task.intent), "The inbox task changed during publication.");
    for (const [kind, id] of Object.entries(ids)) {
        requireValue(Number.isSafeInteger(id) && id > 0, "Invalid inbox write intent.");
        const { data } = await github.rest.actions.getArtifact({ ...api, artifact_id: id });
        requireValue(data.id === id && data.name === task.names[kind] && data.workflow_run?.id === context.runId &&
            data.workflow_run.repository_id === REPOSITORY.id && data.workflow_run.head_sha === context.sha &&
            data.expired === false && Date.parse(data.expires_at) > Date.now() + 86400000,
        "The inbox intent is missing or insufficiently retained.");
    }
    const issueUrl = task.intent.publishIssue ? await publishIssue(github, task) : null;
    const labels = task.intent.labels.length ? await addPRLabels(github, task) : [];
    return { issueUrl, labels };
}

async function addPRLabels(github, { item, prId, intent }) {
    // Linking the inbox issue can change PR metadata. Check the actual target again before adding labels.
    const { repository } = await github.graphql(`query ReviewLabelTarget($number:Int!) {
        repository(owner:"microsoft",name:"TypeChat") {
            databaseId isPrivate defaultBranchRef { name target { oid } }
            labels(first:100) { nodes { name } }
            pullRequest(number:$number) {
                id number headRefOid state locked isDraft baseRefName labels(first:100) { totalCount nodes { name } }
            }
        }
    }`, { number: item.number });
    const pr = repository?.pullRequest;
    requireValue(repository?.databaseId === REPOSITORY.id && repository.isPrivate === false &&
        repository.defaultBranchRef?.name === "main" && repository.defaultBranchRef.target?.oid === intent.commit &&
        pr?.id === prId && pr.number === item.number && pr.headRefOid === item.head && pr.baseRefName === "main" &&
        pr.state === "OPEN" && pr.locked === false && pr.isDraft === false && pr.labels.totalCount === pr.labels.nodes.length,
    "The PR or default branch changed before labeling. Inspect the review task before retrying.");
    const labels = intent.labels.filter(name => !pr.labels.nodes.some(label => label.name === name));
    if (!labels.length) return [];
    requireValue(labels.every(name => repository.labels.nodes.some(label => label.name === name)),
        "A proposed PR label is unavailable in TypeChat. No labels were added.");
    let result;
    try {
        result = await github.rest.issues.addLabels({ ...api, issue_number: pr.number, labels });
    } catch (error) {
        throw new Error("PR labeling is unconfirmed. Inspect the PR and retained intent before recovery.", { cause: error });
    }
    requireValue(Array.isArray(result.data) && labels.every(name => result.data.some(label => label.name === name)),
        "GitHub did not confirm every requested PR label. Inspect the PR before retrying.");
    return labels;
}

async function publishIssue(github, { item, title, body, prId }) {
    if (item.task) {
        const { number } = item.task;
        const comment = await writeDiscussionComment(github, { kind: "issue", number, url: `${url}/issues/${number}` }, body);
        return comment.url;
    }

    // A native closing reference does not edit the contributor's PR or replace existing issue links.
    let issue;
    try {
        ({ data: issue } = await github.rest.issues.create({
            ...api, title, body, labels: [reviewLabel], assignees: [OWNER.login],
        }));
        requireValue(issue.user?.node_id === ACTIONS_BOT_ID && issue.node_id && issue.state === "open" &&
            Number.isSafeInteger(issue.number) && issue.html_url === `${url}/issues/${issue.number}` &&
            issue.title === title && issue.body?.replace(/\r\n/g, "\n") === body &&
            issue.labels.some(label => label.name === reviewLabel) && issue.assignees.some(user => user.id === OWNER.id),
        "GitHub did not confirm the exact assigned review issue.");
        const linked = await github.graphql(`mutation LinkReviewTask($issue:ID!, $pr:ID!) {
            addCloseIssueReferences(input:{issueId:$issue,pullRequestIds:[$pr]}) {
                issue { id closedByPullRequestsReferences(first:10) { nodes { id } } }
            }
        }`, { issue: issue.node_id, pr: prId });
        const result = linked.addCloseIssueReferences?.issue;
        requireValue(result?.id === issue.node_id && result.closedByPullRequestsReferences.nodes.some(ref => ref.id === prId),
            "Missing closing reference.");
    } catch (error) {
        const target = Number.isSafeInteger(issue?.number) ? `issue #${issue.number}` : "the inbox";
        throw new Error(`Creation or linking is unconfirmed. Inspect ${target} and the retained intent; do not retry blindly.`, { cause: error });
    }
    return issue.html_url;
}
