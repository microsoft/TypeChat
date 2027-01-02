// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import path from "node:path";
import {
    ACTIONS_BOT_ID, OWNER, REPOSITORY, ThreadLimitError, priorIntent, readControls, readThread, requireValue, writeJson,
} from "./discussion-draft.mjs";

export const api = { owner: REPOSITORY.owner, repo: REPOSITORY.repo };
const repo = `${api.owner}/${api.repo}`;
export const url = `https://github.com/${repo}`;
export const reviewLabel = "pr-review";
export const reviewBudget = Object.freeze({ reviewer: 500, scan: 25, daily: 10000 });
export const ciBudget = Object.freeze({ reviewer: 100, scan: 25, daily: 1000 });
const reservation = reviewBudget.reviewer + reviewBudget.scan;
const controller = ".github/workflows/pr-review.yml";
const quietMinutes = 30;
const sha = /^[a-f0-9]{40}$/;
// A change to either audited, read-only CI definition requires explicit review of the gate too.
export const ciWorkflows = [
    { name: "Node.js", path: ".github/workflows/ci.js.yml", id: 63770313, blob: "3efa5f53f221d7201427fe6f4593c2a922b64f05" },
    { name: "Python", path: ".github/workflows/ci.python.yml", id: 87248034, blob: "5cc71720e5f4be6579d3d06f1eb32c25be01b028" },
];

export function requireScheduled(context, env, publishing = false) {
    const repository = context.payload.repository;
    requireValue(context.eventName === "schedule" && env.GITHUB_RUN_ATTEMPT === "1" &&
        repository?.id === REPOSITORY.id && repository.full_name === repo && repository.private === false &&
        repository.default_branch === "main" && context.ref === "refs/heads/main" && sha.test(context.sha) &&
        env.GITHUB_WORKFLOW_REF === `${repo}/${controller}@refs/heads/main` &&
        env.TYPECHAT_PR_REVIEW_ENABLED === "true" && (!publishing || env.TYPECHAT_PR_REVIEW_ISSUES_ENABLED === "true" ||
            (env.TYPECHAT_KIND === "review" && env.TYPECHAT_PR_REVIEW_LABELS_ENABLED === "true")),
    "Only the opted-in, first scheduled attempt on TypeChat main is authorized.");
}

const pullFields = `
    number id state title updatedAt locked isDraft mergeable baseRefName baseRefOid
    headRefOid headRefName headRepository { databaseId }
    author { __typename login ... on User { databaseId } }
    reviews(last:1, author:"${OWNER.login}", states:[APPROVED,CHANGES_REQUESTED,DISMISSED]) {
        nodes { id state submittedAt commit { oid } author { __typename login ... on User { databaseId } } }
    }
    labels(first:100) { totalCount nodes { name } }
    files(first:100) { totalCount nodes { path } }
    closingIssuesReferences(first:10) { totalCount nodes { number id url repository { nameWithOwner } } }
`;

const pulls = `pullRequests(first:25,after:$after,states:OPEN,baseRefName:"main",orderBy:{field:CREATED_AT,direction:ASC}) {
    totalCount pageInfo { hasNextPage endCursor } nodes { ${pullFields} }
}`;
const tasks = `issues(first:100,after:$after,states:[OPEN,CLOSED],labels:["${reviewLabel}"],
    orderBy:{field:CREATED_AT,direction:DESC}) {
    totalCount pageInfo { hasNextPage endCursor }
    nodes { number id closed locked lastEditedAt body author { __typename ... on Node { id } } }
}`;

async function inventory(github, commit, connection) {
    const items = new Map();
    const cursors = new Set();
    let after = null;
    let total;
    do {
        const { repository } = await github.graphql(`query ReviewInventory($after:String) {
            repository(owner:"microsoft",name:"TypeChat") {
                databaseId isPrivate defaultBranchRef { name target { oid } } page:${connection}
            }
        }`, { after });
        requireValue(repository?.databaseId === REPOSITORY.id && repository.isPrivate === false &&
            repository.defaultBranchRef?.name === "main" && repository.defaultBranchRef.target?.oid === commit,
        "The review base is no longer the public TypeChat default branch tip.");
        const page = repository.page;
        total ??= page?.totalCount;
        requireValue(Number.isSafeInteger(total) && page.totalCount === total && Array.isArray(page.nodes) &&
            typeof page.pageInfo?.hasNextPage === "boolean", "Incomplete or changed review inventory.");
        for (const item of page.nodes) {
            requireValue(Number.isSafeInteger(item?.number) && item.number > 0 && !items.has(item.number),
                "Invalid or duplicated inventory item.");
            items.set(item.number, item);
        }
        if (!page.pageInfo.hasNextPage) break;
        after = page.pageInfo.endCursor;
        requireValue(typeof after === "string" && after && !cursors.has(after) && page.nodes.length && cursors.size < 99,
            "Review inventory pagination stalled or exceeded its limit.");
        cursors.add(after);
    } while (after);
    requireValue(items.size === total, "Incomplete review inventory.");
    return [...items.values()];
}

export async function reviewTasks(github, commit) {
    const result = new Map();
    for (const issue of await inventory(github, commit, tasks)) {
        if (issue.author?.__typename !== "Bot" || issue.author.id !== ACTIONS_BOT_ID) continue;
        const marker = /^<!-- typechat-pr-review:v1:([1-9]\d*):([a-f0-9]{40}):(ci|review) -->\r?\n/.exec(issue.body);
        if (!marker) continue;
        const [, number, head, kind] = marker;
        const key = `${number}-${head}`;
        requireValue(!result.has(key), "Duplicate review tasks for a single PR revision. Inspect the inbox.");
        result.set(key, { number: issue.number, id: issue.id, closed: issue.closed, locked: issue.locked,
            edited: issue.lastEditedAt !== null, kind });
    }
    return result;
}

export function ciEvidence(pr, runs) {
    return ciWorkflows.map(({ name, path }) => {
        // GitHub frequently leaves pull_requests empty on fork runs. Match the fork, ref and exact SHA too.
        const relevant = runs.filter(run => run.path === path && run.event === "pull_request" &&
            run.repository?.id === REPOSITORY.id && run.head_repository?.id === pr.headRepository.databaseId &&
            run.head_sha === pr.headRefOid && run.head_branch === pr.headRefName &&
            Array.isArray(run.pull_requests) && (!run.pull_requests.length || run.pull_requests.some(link => link.number === pr.number)));
        for (const run of relevant) {
            requireValue(Number.isSafeInteger(run.id) && run.id > 0 && Number.isSafeInteger(run.run_attempt) &&
                run.run_attempt > 0 && Number.isFinite(Date.parse(run.created_at)), "Invalid CI run evidence.");
        }
        const latest = relevant.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) ||
            b.id - a.id || b.run_attempt - a.run_attempt)[0];
        if (!latest) return { name, state: "missing" };
        const state = latest.status === "completed" ? latest.conclusion : "pending";
        requireValue(typeof state === "string" && /^[a-z_]+$/.test(state), "Missing CI conclusion.");
        return { name, state, id: latest.id, attempt: latest.run_attempt };
    });
}

async function currentCI(github, pr) {
    const { data } = await github.rest.actions.listWorkflowRunsForRepo({
        ...api, event: "pull_request", head_sha: pr.headRefOid, per_page: 100,
    });
    requireValue(Array.isArray(data?.workflow_runs) && data.total_count === data.workflow_runs.length,
        "Incomplete exact-head Actions history.");
    return ciEvidence(pr, data.workflow_runs);
}

function priority(pr, review) {
    const overrides = pr.labels.nodes.map(label => label.name).filter(name => /^P[0-4]$/.test(name));
    if (overrides.length > 1) return { wait: "Conflicting PR priority labels" };
    if (overrides.length) return { rank: overrides[0], reason: "Maintainer priority label" };
    if (review) return { rank: "P1", reason: "Updated since owner review" };
    const paths = pr.files.nodes.map(file => file.path);
    if (paths.every(file => file.endsWith(".md") || file.startsWith("site/"))) return { rank: "P4", reason: "Documentation" };
    if ((/^fix\b/i.test(pr.title) || pr.labels.nodes.some(label => label.name === "Bug")) &&
        paths.some(file => /(^|\/)tests?\//.test(file))) return { rank: "P2", reason: "Fix with test changes" };
    if (/^refactor\b/i.test(pr.title)) return { rank: "P4", reason: "Refactoring" };
    return { rank: "P3", reason: "Initial review" };
}

export function route(pr, task, now) {
    if (pr.state !== "OPEN" || pr.baseRefName !== "main" || pr.locked !== false || pr.isDraft !== false ||
        pr.author?.__typename !== "User" || pr.author.databaseId === OWNER.id || pr.author.login === OWNER.login) {
        return { wait: "Not an open, ready contributor PR" };
    }
    if (task && (task.kind === "review" || task.closed || task.locked || task.edited)) return { wait: `Already handled in #${task.number}` };
    if (pr.mergeable !== "MERGEABLE") return { wait: pr.mergeable === "CONFLICTING" ? "Merge conflict" : "Mergeability unknown" };
    if (!sha.test(pr.headRefOid) || !pr.headRefName || !Number.isSafeInteger(pr.headRepository?.databaseId) ||
        !Number.isFinite(Date.parse(pr.updatedAt)) || !Array.isArray(pr.reviews?.nodes) ||
        pr.labels?.totalCount !== pr.labels?.nodes?.length || !pr.files?.totalCount ||
        pr.files.totalCount !== pr.files.nodes?.length || !Array.isArray(pr.closingIssuesReferences?.nodes) ||
        pr.closingIssuesReferences.totalCount !== pr.closingIssuesReferences.nodes.length ||
        (!task && pr.closingIssuesReferences.totalCount >= 10)) {
        return { wait: "Incomplete metadata, too many files or closing links" };
    }
    const review = pr.reviews.nodes[0];
    if (review && (review.author?.__typename !== "User" || review.author.databaseId !== OWNER.id ||
        review.author.login !== OWNER.login || !sha.test(review.commit?.oid))) return { wait: "Owner review cannot be verified" };
    if (review?.commit.oid === pr.headRefOid && review.state !== "DISMISSED") {
        return { wait: review.state === "CHANGES_REQUESTED" ? "Waiting for contributor changes" : "Owner already reviewed" };
    }
    if (now - Date.parse(pr.updatedAt) < quietMinutes * 60000) return { wait: "Waiting for 30 quiet minutes" };
    return { ...priority(pr, review), review: review ? "re-review" : "initial" };
}

function overlap(pr, open) {
    const paths = new Set(pr.files.nodes.map(file => file.path));
    const peers = [];
    for (const other of open) {
        if (other.number === pr.number || other.isDraft) continue;
        const shared = other.files?.nodes.map(file => file.path).filter(file => paths.has(file));
        if (shared?.length) peers.push({ number: other.number, head: other.headRefOid, paths: shared });
    }
    return peers;
}

// GitHub can still advertise a mergeable PR's test commit from a previous main.
export function testMergeOid(merge, commit, head) {
    const parents = merge?.parents;
    return sha.test(merge?.oid) && parents?.totalCount === 2 && parents.nodes?.length === 2 &&
        parents.nodes[0]?.oid === commit && parents.nodes[1]?.oid === head ? merge.oid : null;
}

export const revisionKey = item => `${item.number}-${item.head}`;
export const decisionName = item => `typechat-pr-checked-${revisionKey(item)}`;
// An uncertain CI task must also block a second creation if CI passes before the next sweep.
export const intentName = item => `typechat-pr-${item.task ? "followup" : "create"}-intent-${revisionKey(item)}`;
export const marker = item => `<!-- typechat-pr-review:v1:${item.number}:${item.head}:${item.kind} -->`;

async function assess(github, pr, open, history, now) {
    const item = { number: pr.number, head: pr.headRefOid };
    const task = history.get(revisionKey(item));
    const routing = route(pr, task, now);
    if (routing.wait) return { ...item, ...routing };
    const ci = await currentCI(github, pr);
    const result = { ...item, ...routing, ci, task, overlap: overlap(pr, open) };
    if (ci.some(run => run.state === "action_required")) {
        if (task) return { ...result, wait: `CI authorization already requested in #${task.number}` };
        return { ...result, kind: "ci" };
    }
    if (ci.some(run => run.state !== "success")) return { ...result, wait: "Current CI incomplete or not passing" };
    if (task) {
        if (!pr.closingIssuesReferences.nodes.some(issue => issue.id === task.id)) {
            return { ...result, wait: `Check the closing link on #${task.number}` };
        }
        let thread;
        try {
            thread = await readThread(github, {
                kind: "issue", id: task.id, number: task.number, url: `${url}/issues/${task.number}`,
            });
        } catch (error) {
            if (!(error instanceof ThreadLimitError)) throw error;
            return { ...result, wait: `Manual review: CI task #${task.number}. ${error.message}` };
        }
        if (thread.comments.some(comment => comment.author?.type === "Bot" && comment.author.id === ACTIONS_BOT_ID &&
            comment.body.startsWith(marker({ ...item, kind: "review" }) + "\n"))) {
            return { ...result, wait: `Checked review in #${task.number}` };
        }
    }
    return { ...result, kind: "review" };
}

export async function currentTarget(github, commit, number) {
    const open = await inventory(github, commit, pulls);
    const pr = open.find(item => item.number === number);
    requireValue(pr, "The PR is no longer open against main.");
    const history = await reviewTasks(github, commit);
    const item = await assess(github, pr, open, history, Date.now());
    requireValue(!item.wait, `The queued PR is no longer actionable: ${item.wait}`);
    if (item.kind === "ci") return { pr, item };
    const peerHeads = Object.fromEntries(open
        .filter(other => other.number !== number && other.state === "OPEN" && other.baseRefName === "main" && other.isDraft === false)
        .map(other => [other.number, other.headRefOid]));
    return { pr, item, peerHeads };
}

export function ciLinks(ci) {
    return ci.map(run => run.id ?
        `[${run.name}: ${run.state}](${url}/actions/runs/${run.id}/attempts/${run.attempt})` :
        `${run.name}: missing`).join(", ");
}

export function isDecisionArtifact(artifact, name) {
    const run = artifact?.workflow_run;
    return artifact?.name === name && Number.isSafeInteger(artifact.id) && artifact.id > 0 && artifact.expired === false &&
        Number.isSafeInteger(artifact.size_in_bytes) && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 65536 &&
        Number.isSafeInteger(run?.id) && run.id > 0 && run.repository_id === REPOSITORY.id &&
        run.head_repository_id === REPOSITORY.id && run.head_branch === "main" && sha.test(run.head_sha);
}

// Another matrix child can fail. Only this PR's successful report and upload establish completion.
export function checkedExportJob(jobs, number) {
    const exports = jobs.filter(job =>
        job.conclusion === "success" && job.name.endsWith("Check independent review") &&
        job.steps?.some(step => step.name === `Keep checked decision for PR ${number}` && step.conclusion === "success")
    );
    return exports.length === 1 ? exports[0] : null;
}

async function reviewProducer(github, id) {
    const source = { ...api, run_id: id, attempt_number: 1 };
    const { data: run } = await github.rest.actions.getWorkflowRunAttempt(source);
    if (run.id !== id || run.run_attempt !== 1 || run.status !== "completed" || run.event !== "schedule" ||
        run.path !== controller || run.head_branch !== "main" || run.repository?.id !== REPOSITORY.id ||
        run.head_repository?.id !== REPOSITORY.id || !sha.test(run.head_sha)) return null;
    const { data: workflow } = await github.rest.actions.getWorkflow({ ...api, workflow_id: path.posix.basename(controller) });
    if (!Number.isSafeInteger(workflow.id) || workflow.id !== run.workflow_id || workflow.path !== controller) return null;
    const jobs = await runPages(github.rest.actions.listJobsForWorkflowRunAttempt, source, "jobs");
    return { commit: run.head_sha, jobs };
}

async function previouslyReviewed(github, item, producers) {
    const name = decisionName(item);
    const receipts = await runPages(github.rest.actions.listArtifactsForRepo, { ...api, name }, "artifacts");
    for (const artifact of receipts) {
        if (!isDecisionArtifact(artifact, name)) continue;
        const source = artifact.workflow_run;
        if (!producers.has(source.id)) producers.set(source.id, await reviewProducer(github, source.id));
        const producer = producers.get(source.id);
        if (producer?.commit !== source.head_sha) continue;
        const job = checkedExportJob(producer.jobs, item.number);
        const created = Date.parse(artifact.created_at);
        if (job?.run_id === source.id && job.run_attempt === 1 && job.head_sha === producer.commit &&
            created >= Date.parse(job.started_at) && created <= Date.parse(job.completed_at)) return true;
    }
    return false;
}

export async function collectQueue(github, commit, publishing, now = Date.now()) {
    await readControls(github, commit, ["GOALS.md"]);
    if (publishing) {
        const { data: label } = await github.rest.issues.getLabel({ ...api, name: reviewLabel });
        requireValue(label.name === reviewLabel, "Create the pr-review label before enabling the inbox.");
    }
    const open = await inventory(github, commit, pulls);
    const history = await reviewTasks(github, commit);
    const producers = new Map();
    const rows = [];
    for (const pr of open) {
        const item = await assess(github, pr, open, history, now);
        if (item.kind && publishing && await priorIntent(github, intentName(item))) {
            item.wait = "Previous write reserved; inspect before retrying";
        } else if (item.kind === "review" && !publishing && await previouslyReviewed(github, item, producers)) {
            item.wait = "Already reviewed in Actions";
        }
        rows.push({ pr, item });
    }
    rows.sort((a, b) => (a.item.rank ?? "Z").localeCompare(b.item.rank ?? "Z") ||
        Date.parse(a.pr.updatedAt) - Date.parse(b.pr.updatedAt) || a.pr.number - b.pr.number);
    return rows;
}

export function queueSummary(commit, rows) {
    const summary = [
        `## TypeChat PR queue - ${rows.length} open against main`,
        `[Approved policy](${url}/blob/${commit}/GOALS.md) - this queue does not approve CI or PRs.`,
        "", "| PR | Routing | Exact-head workflows |", "| --- | --- | --- |",
    ];
    for (const { item } of rows) {
        const status = item.wait ?? (item.kind === "ci" ? "CI authorization needed" : `${item.review}: ${item.reason}`);
        summary.push(`| [#${item.number}](${url}/pull/${item.number}) | ${item.rank ?? ""} ${status} | ${ciLinks(item.ci ?? [])} |`);
    }
    return summary.join("\n") + "\n";
}

function windowName(now) {
    const local = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
    });
    const date = Object.fromEntries(local.formatToParts(now).map(part => [part.type, part.value]));
    return `typechat-pr-budget-${date.year}-${date.month}-${date.day}-${Number(date.hour) < 12 ? "am" : "pm"}`;
}

export async function reserveWindow(github, context, env, batch, now = new Date()) {
    requireScheduled(context, env);
    const name = windowName(now);
    requireValue(!await priorIntent(github, name), "The Pacific review window has already been reserved.");
    writeJson(path.join(env.RUNNER_TEMP, "typechat-pr-budget"), "window.json", { runId: context.runId, commit: context.sha, batch });
    return name;
}

// A larger review matrix can span several pages of jobs and artifacts. Never count a partial page set as complete.
export async function runPages(list, source, key) {
    const records = new Map();
    let total;
    for (let page = 1; page <= 100; page++) {
        const { data } = await list({ ...source, page, per_page: 100 });
        total ??= data.total_count;
        requireValue(Number.isSafeInteger(total) && data.total_count === total && Array.isArray(data[key]),
            `Incomplete or changing review ${key}.`);
        for (const record of data[key]) {
            requireValue(Number.isSafeInteger(record.id) && record.id > 0 && !records.has(record.id),
                `Invalid or duplicate review ${key}.`);
            records.set(record.id, record);
        }
        if (records.size === total) return [...records.values()];
        if (data[key].length < 100) break;
    }
    throw new Error(`Incomplete review ${key}.`);
}

// Each slot is charged its maximum until a successful, checked review records both components.
async function windowUsage(github, { runId, artifactId }) {
    const artifacts = await runPages(github.rest.actions.listWorkflowRunArtifacts, { ...api, run_id: runId }, "artifacts");
    const window = artifacts.find(artifact => artifact.id === artifactId);
    requireValue(window?.workflow_run?.id === runId && window.workflow_run.repository_id === REPOSITORY.id &&
        window.workflow_run.head_repository_id === REPOSITORY.id && window.workflow_run.head_branch === "main" &&
        window.expired === false, "Missing or untrusted review window.");
    const slots = new Set();
    const charges = new Map();
    for (const artifact of artifacts) {
        if (!/^typechat-pr-(hold|used)-/.test(artifact.name)) continue;
        const match = /^typechat-pr-(hold|used)-([1-9]\d*)(?:-([1-9]\d*))?$/.exec(artifact.name);
        requireValue(match && artifact.workflow_run?.id === runId && artifact.workflow_run.repository_id === REPOSITORY.id &&
            artifact.workflow_run.head_repository_id === REPOSITORY.id && artifact.expired === false,
        "Unverified review credit history.");
        const [, kind, slot, credits] = match;
        if (kind === "hold") {
            requireValue(!credits && !slots.has(slot), "Invalid review reservation.");
            slots.add(slot);
        } else {
            requireValue(Number(credits) <= reservation && !charges.has(slot), "Invalid review usage.");
            charges.set(slot, Number(credits));
        }
    }
    let spent = 0;
    for (let slot = 1; slot <= slots.size; slot++) {
        requireValue(slots.has(String(slot)), "Missing review reservation.");
        spent += charges.get(String(slot)) ?? reservation;
    }
    requireValue([...charges.keys()].every(slot => slots.has(slot)), "Usage without a review reservation.");
    return { spent, count: slots.size };
}

async function scheduledWindowUsage(github, currentWindow, period) {
    const name = `${currentWindow.slice(0, -3)}-${period}`;
    const prior = await priorIntent(github, name);
    if (!prior) return 0;
    const { data: run } = await github.rest.actions.getWorkflowRun({ ...api, run_id: prior.runId });
    // The shared admission lock keeps new holds out while CI counts the active pass.
    const active = name === currentWindow && run.status === "in_progress";
    requireValue(run.id === prior.runId && run.head_branch === "main" && run.event === "schedule" &&
        run.path === controller && (run.status === "completed" || active) && !await priorIntent(github, name, prior.artifactId),
    `Unverified or ambiguous ${period === "am" ? "morning" : "evening"} reservation.`);
    return (await windowUsage(github, prior)).spent;
}

function ciSlot(window, slot) {
    return `${window.slice(0, -3)}-ci-${slot}`;
}

// Both admission jobs serialize through the same concurrency group. CI holds
// the full amount, including on failure, and cannot borrow from PR reviews.
export async function nextCISlot(github, now = new Date()) {
    const window = windowName(now);
    const morning = await scheduledWindowUsage(github, window, "am");
    const evening = await scheduledWindowUsage(github, window, "pm");
    const limit = Math.min(ciBudget.daily, reviewBudget.daily - morning - evening);
    for (let slot = 1; slot * (ciBudget.reviewer + ciBudget.scan) <= limit; slot++) {
        const name = ciSlot(window, slot);
        if (!await priorIntent(github, name)) return name;
    }
    return null;
}

export async function reserveReview(github, context, env, now = new Date()) {
    requireScheduled(context, env);
    const window = windowName(now);
    const current = await priorIntent(github, window);
    requireValue(current?.runId === context.runId, "The review window is missing or no longer current.");
    const { spent, count } = await windowUsage(github, current);
    let remaining = reviewBudget.daily - spent;
    // Disabling the CI pilot does not release today's existing reservations.
    if (env.TYPECHAT_PR_CI_REVIEW_ENABLED === "true" || await priorIntent(github, ciSlot(window, 1))) {
        remaining -= ciBudget.daily;
    }
    if (window.endsWith("-pm")) {
        remaining -= await scheduledWindowUsage(github, window, "am");
    }
    if (remaining < reservation) return null;

    // Serialized admission plus a unique, non-overwritable slot prevents parallel workers spending the same balance.
    const slot = count + 1;
    writeJson(path.join(env.RUNNER_TEMP, "typechat-pr-hold"), "reservation.json", {
        window, slot, runId: context.runId, number: Number(env.TYPECHAT_PR), head: env.TYPECHAT_HEAD,
    });
    return slot;
}
