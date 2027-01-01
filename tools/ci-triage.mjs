// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import path from "node:path";
import {
    OWNER, REPOSITORY, digest, exactKeys, priorIntent, readControls, readDetectedJson, readJson, requireValue,
    stageDetectionContent, stageJsonForDetection, writeJson,
} from "./discussion-draft.mjs";
import {
    api, ciBudget, ciWorkflows, intentName, nextCISlot, reviewTasks, revisionKey, runPages, testMergeOid,
} from "./pr-queue.mjs";
import { checkedCredits, diffLines } from "./pr-triage.mjs";

const repo = `${api.owner}/${api.repo}`;
const controller = ".github/workflows/ci-approval.yml";
const sha = /^[a-f0-9]{40}$/;
const filename = "ci-triage.json";
const reasons = {
    ordinary: "Ordinary library, test or documentation change.",
    execution: "Review possible changes to code execution.",
    access: "Review possible access to runner resources or data.",
    resources: "Review resource use.",
    instructions: "Review instructions embedded in the change.",
    uncertain: "The evidence was not sufficient for an automated decision.",
};

class ManualCI extends Error {}

function eligible(condition, reason) {
    if (!condition) throw new ManualCI(reason);
}

function request(context, env) {
    const { repository, pull_request: pr, number, action, sender, after } = context.payload;
    requireValue(context.eventName === "pull_request_target" && ["opened", "reopened", "synchronize", "ready_for_review"].includes(action) &&
        env.GITHUB_RUN_ATTEMPT === "1" && Number.isSafeInteger(context.runId) && context.runId > 0 &&
        repository?.id === REPOSITORY.id && repository.full_name === repo && repository.private === false &&
        repository.default_branch === "main" && context.ref === "refs/heads/main" && sha.test(context.sha) &&
        env.GITHUB_WORKFLOW_REF === `${repo}/${controller}@refs/heads/main` &&
        env.TYPECHAT_PR_REVIEW_ENABLED === "true" && env.TYPECHAT_PR_REVIEW_ISSUES_ENABLED === "true" &&
        env.TYPECHAT_PR_CI_REVIEW_ENABLED === "true", "Expected an opted-in first CI assessment on trusted TypeChat main.");
    requireValue(Number.isSafeInteger(number) && number > 0 && pr?.number === number && pr.node_id &&
        pr.state === "open" && pr.locked === false && pr.draft === false && pr.base?.repo?.id === REPOSITORY.id &&
        pr.base.ref === "main" && pr.base.sha === context.sha && sha.test(pr.head?.sha) &&
        (action !== "synchronize" || after === pr.head.sha) && pr.head.ref &&
        pr.head.repo?.fork === true && pr.head.repo.private === false && pr.head.repo.id !== REPOSITORY.id &&
        Number.isSafeInteger(pr.head.repo.id) && pr.head.repo.id > 0 && pr.user?.type === "User" &&
        Number.isSafeInteger(pr.user.id) && pr.user.id > 0 && pr.user.id !== OWNER.id &&
        sender?.type === "User" && sender.id === pr.user.id, "Expected an author-updated, ready public fork PR.");
    return { number, head: pr.head.sha };
}

const targetQuery = `query CIHead($number:Int!) {
    repository(owner:"microsoft",name:"TypeChat") {
        databaseId isPrivate defaultBranchRef { name target { oid } }
        pullRequest(number:$number) {
            id state baseRefName headRefOid headRefName isDraft locked mergeable
            headRepository { databaseId isPrivate isFork }
            author { __typename ... on User { databaseId } }
            files(first:12) { totalCount nodes { path changeType } }
            headRef { target { oid ... on Commit {
                tree { oid } associatedPullRequests(first:2) { totalCount nodes { id } }
            } } }
            potentialMergeCommit { oid tree { oid } parents(first:2) { totalCount nodes { oid } } }
            reviews(last:100,author:"${OWNER.login}",states:[APPROVED,CHANGES_REQUESTED]) { totalCount nodes { commit { oid } } }
        }
    }
}`;

// Positive list only. Library edits must be to existing modules, not new
// entry points. No build hooks, project configuration, fixtures or renames.
function routinePath(name, change) {
    if (typeof name !== "string" || name.length > 180 || /[^\w./-]/.test(name) ||
        !["ADDED", "MODIFIED"].includes(change)) return false;
    if (/^(?:(?:typescript|python)\/(?:README|CHANGELOG)|typescript\/metadata|site\/src\/docs\/(?:[\w-]+\/)*[\w-]+)\.md$/.test(name)) return true;
    if (/^typescript\/(?:test\/(?:[\w-]+\/)*[\w-]+\.test\.ts|tests\/(?:[\w-]+\/)*[\w-]+\.test\.mjs)$/.test(name) ||
        /^python\/tests\/test_[\w]+\.py$/.test(name)) return true;
    return change === "MODIFIED" && (/^typescript\/src\/(?:(?:interactive|ts|zod)\/)?[a-zA-Z][\w-]*\.m?ts$/.test(name) ||
        /^python\/src\/typechat\/_internal\/(?:ts_conversion\/)?[a-zA-Z]\w*\.py$/.test(name));
}

async function changes(github, commit, head) {
    const { data } = await github.rest.repos.compareCommitsWithBasehead({ ...api, basehead: `${commit}...${head}`, per_page: 1 });
    eligible(data.status === "ahead" && data.base_commit?.sha === commit && data.merge_base_commit?.sha === commit &&
        Array.isArray(data.files) && data.files.length > 0 && data.files.length <= 12, "The branch is behind main or the comparison is incomplete.");
    let lines = 0;
    const files = data.files.map(({ filename, previous_filename, sha: blob, status, patch, additions, deletions }) => {
        eligible(!previous_filename && sha.test(blob) && ["modified", "added"].includes(status) &&
            routinePath(filename, status.toUpperCase()) && typeof patch === "string" && /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(patch) &&
            !patch.includes("\0"), "A file is outside the allowed paths or lacks a text patch.");
        const counts = diffLines(patch);
        eligible(counts.added === additions && counts.deleted === deletions && additions + deletions > 0,
            "A patch is incomplete or changes only file metadata.");
        lines += additions + deletions;
        return { filename, blob, status, patch };
    });
    eligible(lines <= 1200 && Buffer.byteLength(JSON.stringify(files)) <= 98304, "The patch exceeds the CI assessment limits.");
    return files;
}

function matchesRun(run, workflow, pr) {
    return Number.isSafeInteger(run?.id) && run.id > 0 && run.workflow_id === workflow.id && run.path === workflow.path &&
        run.run_attempt === 1 && run.status === "completed" && run.conclusion === "action_required" &&
        run.event === "pull_request" && run.repository?.id === REPOSITORY.id &&
        run.head_repository?.id === pr.head.repo.id && run.head_repository.fork === true && run.head_repository.private === false &&
        run.head_branch === pr.head.ref && run.head_sha === pr.head.sha &&
        run.head_commit?.id === pr.head.sha && run.actor?.id === pr.user.id && run.triggering_actor?.id === pr.user.id &&
        Date.parse(run.created_at) >= Date.parse(pr.created_at) &&
        Array.isArray(run.pull_requests) && (run.pull_requests.length === 0 || run.pull_requests.length === 1 &&
            run.pull_requests[0].number === pr.number && run.pull_requests[0].head?.sha === pr.head.sha &&
            run.pull_requests[0].base?.sha === pr.base.sha && run.pull_requests[0].base?.ref === "main");
}

async function currentPR(github, context, target) {
    const pr = context.payload.pull_request;
    const { repository } = await github.graphql(targetQuery, { number: target.number });
    const live = repository?.pullRequest;
    const branch = live?.headRef?.target;
    const merge = testMergeOid(live?.potentialMergeCommit, context.sha, target.head);
    // Fork workflow runs frequently have an empty pull_requests array. In
    // addition to matching fork/ref/SHA, require one unambiguous PR association.
    eligible(repository?.databaseId === REPOSITORY.id && repository.isPrivate === false &&
        repository.defaultBranchRef?.name === "main" && repository.defaultBranchRef.target?.oid === context.sha &&
        live?.id === pr.node_id && live.state === "OPEN" && live.isDraft === false && live.locked === false &&
        live.baseRefName === "main" && live.headRefOid === target.head && live.headRefName === pr.head.ref &&
        live.headRepository?.databaseId === pr.head.repo.id && live.headRepository.isFork === true &&
        live.headRepository.isPrivate === false && live.author?.__typename === "User" && live.author.databaseId === pr.user.id &&
        live.mergeable === "MERGEABLE" && merge && branch?.oid === target.head && sha.test(branch.tree?.oid) &&
        branch.tree.oid === live.potentialMergeCommit.tree?.oid && branch.associatedPullRequests?.totalCount === 1 &&
        branch.associatedPullRequests.nodes?.[0]?.id === live.id,
    "The latest PR, test merge or fork association is stale or ambiguous.");
    eligible(Array.isArray(live.reviews?.nodes) && live.reviews.totalCount === live.reviews.nodes.length &&
        live.reviews.nodes.every(review => sha.test(review?.commit?.oid) && review.commit.oid !== target.head),
    "An owner decision exists for this head or the review history is incomplete.");
    return { live, merge };
}

async function checkInbox(github, commit, target) {
    const tasks = await reviewTasks(github, commit);
    eligible(!tasks.has(revisionKey(target)) && !await priorIntent(github, intentName(target)),
        "There is already a maintainer decision task or write intent for this head.");
}

async function evidence(github, context, target) {
    const pr = context.payload.pull_request;
    const { live, merge } = await currentPR(github, context, target);
    eligible(live.files?.totalCount > 0 && live.files.totalCount <= 12 && live.files.totalCount === live.files.nodes?.length &&
        live.files.nodes.every(file => routinePath(file.path, file.changeType)), "Changes require maintainer inspection.");
    const { data } = await github.rest.actions.listWorkflowRunsForRepo({
        ...api, event: "pull_request", head_sha: target.head, per_page: 100,
    });
    eligible(data.total_count === ciWorkflows.length && data.workflow_runs?.length === data.total_count,
        "Expected only the two pending TypeChat CI runs.");
    const runs = ciWorkflows.map(workflow => {
        const run = data.workflow_runs.find(candidate => matchesRun(candidate, workflow, pr));
        eligible(run, "Missing or unverified first-attempt CI run.");
        return { id: run.id, workflow: workflow.id, path: workflow.path };
    });
    eligible(new Set(runs.map(run => run.id)).size === runs.length, "Ambiguous CI run IDs.");
    await checkInbox(github, context.sha, target);
    const { fingerprints, policyText } = await readControls(github, context.sha, ["GOALS.md", ...ciWorkflows.map(w => w.path)]);
    eligible(ciWorkflows.every(w => fingerprints[w.path] === w.blob), "The trusted CI definitions have changed.");
    const files = await changes(github, context.sha, target.head);
    const { data: tree } = await github.rest.git.getTree({ ...api, tree_sha: target.head, recursive: "1" });
    eligible(tree.truncated === false && Array.isArray(tree.tree), "Incomplete fork tree.");
    const blobs = new Map(tree.tree.filter(entry => entry.mode === "100644" && entry.type === "blob").map(entry => [entry.path, entry.sha]));
    const expected = new Map(live.files.nodes.map(file => [file.path, file.changeType]));
    eligible(ciWorkflows.every(w => blobs.get(w.path) === w.blob) && files.length === live.files.totalCount &&
        files.every(file => blobs.get(file.filename) === file.blob &&
            expected.get(file.filename) === file.status.toUpperCase() && expected.delete(file.filename)),
    "Changed paths, file modes or workflow definitions are not verified.");
    return { ...target, commit: context.sha, merge, runs, policy: policyText, files, patchHash: digest(files) };
}

const intentNameForCI = target => `typechat-ci-intent-${revisionKey(target)}`;

function assessmentSnapshot(input, context, env) {
    return digest({ input, runId: context.runId, approvalEnabled: env.TYPECHAT_PR_CI_APPROVAL_ENABLED === "true" });
}

export async function prepareCI(github, context, env) {
    const target = request(context, env);
    const intent = intentNameForCI(target);
    if (await priorIntent(github, intent)) return { manual: "This revision already reserved a CI assessment. No automatic retry." };
    let input;
    try {
        input = await evidence(github, context, target);
    } catch (error) {
        if (!(error instanceof ManualCI)) throw error;
        return { manual: error.message };
    }
    const slot = await nextCISlot(github);
    if (!slot) return { manual: "Insufficient CI review credits today." };
    const snapshot = assessmentSnapshot(input, context, env);
    writeJson(path.join(env.RUNNER_TEMP, "typechat-ci"), "intent.json", {
        ...target, commit: context.sha, runId: context.runId, runs: input.runs, slot, snapshot,
        approvalEnabled: env.TYPECHAT_PR_CI_APPROVAL_ENABLED === "true",
    });
    return { intent, slot, snapshot };
}

async function recheck(github, context, env) {
    const target = request(context, env);
    requireValue(/^typechat-pr-budget-\d{4}-\d\d-\d\d-ci-[1-8]$/.test(env.TYPECHAT_CI_SLOT), "Invalid CI reservation.");
    for (const [name, id] of [[intentNameForCI(target), Number(env.TYPECHAT_CI_INTENT_ID)],
        [env.TYPECHAT_CI_SLOT, Number(env.TYPECHAT_CI_BUDGET_ID)]]) {
        requireValue(Number.isSafeInteger(id) && id > 0, "Missing CI intent or credit hold.");
        const { data } = await github.rest.actions.getArtifact({ ...api, artifact_id: id });
        requireValue(data.id === id && data.name === name && data.expired === false && data.workflow_run?.id === context.runId &&
            data.workflow_run.repository_id === REPOSITORY.id && data.workflow_run.head_sha === context.sha &&
            Date.parse(data.expires_at) > Date.now() + 86400000 && !await priorIntent(github, name, id),
        "Unverified or duplicate CI reservation. No automatic retry.");
    }
    const current = await evidence(github, context, target);
    requireValue(assessmentSnapshot(current, context, env) === env.TYPECHAT_SNAPSHOT,
        "The CI assessment no longer matches this revision, mode and run set.");
    return current;
}

export async function prepareAssessment(github, context, env) {
    const input = await recheck(github, context, env);
    writeJson(path.join(env.GITHUB_WORKSPACE, ".typechat-ci"), "context.json", input);
}

function validate(report, context, files) {
    exactKeys(report, ["number", "head", "patchHash", "files", "decision", "reason"], "Unexpected CI assessment fields.");
    requireValue(report.number === context.payload.number && report.head === context.payload.pull_request.head.sha &&
        report.patchHash === digest(files) && Array.isArray(report.files) &&
        digest([...report.files].sort()) === digest(files.map(file => file.filename).sort()),
    "The assessment does not cover this exact PR and every changed file.");
    requireValue(["routine", "manual"].includes(report.decision) && typeof report.reason === "string" &&
        Object.hasOwn(reasons, report.reason) && (report.decision === "routine") === (report.reason === "ordinary"),
    "Missing or contradictory CI assessment.");
}

export async function stageTriage(temp, directory, context, env, github) {
    requireValue(context.eventName === "pull_request_target" && env.GITHUB_RUN_ATTEMPT === "1", "CI reruns cannot spend credits.");
    const files = await changes(github, context.sha, context.payload.pull_request.head.sha);
    const hash = stageJsonForDetection(path.join(temp, "typechat-ci-triage"), filename, 8192, directory,
        "ci-triage", report => validate(report, context, files));
    stageDetectionContent(directory, "ci-changes", JSON.stringify(files));
    return hash;
}

export async function checkedAssessment(github, context, env) {
    requireValue(env.TYPECHAT_OUTPUT_TYPES === "noop", "Incomplete CI assessment.");
    const credits = checkedCredits(env, ciBudget);
    requireValue(credits, "Missing or excessive CI assessment usage.");
    const scan = readJson(path.join(env.RUNNER_TEMP, "typechat-triage-scan"), "scan.json", 1024);
    const report = readDetectedJson(path.join(env.RUNNER_TEMP, "typechat-ci-triage"), filename, 8192, scan,
        context.runId, env.GITHUB_RUN_ATTEMPT);
    const input = await recheck(github, context, env);
    validate(report, context, input.files);
    return {
        routine: report.decision === "routine",
        summary: `CI assessment for PR #${input.number} at ${input.head}: ${reasons[report.reason]} ` +
            `${credits} credits (rounded). This assessment does not approve the PR.`,
    };
}

export async function routineAssessment(github, context, env) {
    request(context, env);
    requireValue(/^[a-f0-9]{64}$/.test(env.TYPECHAT_SNAPSHOT), "Missing CI snapshot.");
    const jobs = await runPages(github.rest.actions.listJobsForWorkflowRunAttempt,
        { ...api, run_id: context.runId, attempt_number: 1 }, "jobs");
    const reports = jobs.filter(job => job.name.endsWith("/ Check CI assessment"));
    const report = reports[0];
    requireValue(reports.length === 1 && report.run_id === context.runId && report.run_attempt === 1 &&
        report.conclusion === "success", "Unverified CI assessment job.");
    const confirmed = report.steps.filter(step => step.name === `Confirm routine CI assessment for ${env.TYPECHAT_SNAPSHOT}`);
    requireValue(confirmed.length === 1 && ["success", "skipped"].includes(confirmed[0].conclusion),
        "Missing or ambiguous CI assessment result.");
    return confirmed[0].conclusion === "success";
}

export async function authorizeCI(github, context, env) {
    requireValue(env.TYPECHAT_PR_CI_APPROVAL_ENABLED === "true" && env.TYPECHAT_CI_ROUTINE &&
        env.TYPECHAT_CI_ROUTINE === env.TYPECHAT_SNAPSHOT, "Explicit CI approval activation and a checked assessment are required.");
    const input = await recheck(github, context, env);
    const pr = context.payload.pull_request;
    const authorized = [];
    for (const run of input.runs) {
        const source = { ...api, run_id: run.id };
        const { data: jobs } = await github.rest.actions.listJobsForWorkflowRunAttempt({ ...source, attempt_number: 1, per_page: 1 });
        const { data: current } = await github.rest.actions.getWorkflowRun(source);
        requireValue(jobs.total_count === 0 && jobs.jobs?.length === 0 && current.id === run.id &&
            matchesRun(current, ciWorkflows.find(workflow => workflow.id === run.workflow), pr),
        "The pending CI run changed. Inspect the workflow before approving.");
        const { data: branch } = await github.rest.repos.getBranch({ ...api, branch: "main" });
        requireValue(branch.commit?.sha === input.commit, "TypeChat main advanced. No further CI authorizations.");
        // A maintainer can intervene without a push. Don't require an already
        // released sibling run to still be pending when checking the next one.
        await checkInbox(github, input.commit, input);
        const { merge } = await currentPR(github, context, input);
        requireValue(merge === input.merge, "The test merge changed. No further CI authorizations.");
        // The approval API has no expected-head parameter. Read the live PR last
        // for each run, and never retarget a decision to a replacement run ID.
        const { data: latest } = await github.rest.pulls.get({ ...api, pull_number: input.number });
        requireValue(latest.node_id === pr.node_id && latest.number === input.number && latest.state === "open" &&
            latest.draft === false && latest.locked === false && latest.mergeable === true && latest.user?.id === pr.user.id &&
            latest.base?.repo?.id === REPOSITORY.id && latest.base.ref === "main" && latest.base.sha === input.commit &&
            latest.head?.repo?.id === pr.head.repo.id && latest.head.repo.fork === true && latest.head.repo.private === false &&
            latest.head.ref === pr.head.ref && latest.head.sha === input.head &&
            latest.merge_commit_sha === input.merge, "The latest PR revision changed. No further CI authorizations.");
        let response;
        try {
            response = await github.request("POST /repos/{owner}/{repo}/actions/runs/{run_id}/approve", source);
        } catch (error) {
            throw new Error(`CI authorization for run ${run.id} is unconfirmed. Inspect the retained intent; do not retry blindly.`, { cause: error });
        }
        requireValue(response.status === 201, `Unconfirmed approval for CI run ${run.id}. Inspect before recovery.`);
        authorized.push(run.id);
    }
    return authorized;
}
