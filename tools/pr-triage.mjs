// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import path from "node:path";
import {
    MAX_CONTEXT_BYTES, ThreadLimitError, digest, exactKeys, markdown, plain, readControls, readDetectedJson, readJson,
    readThread, requireValue, stageJsonForDetection, textList, writeJson,
} from "./discussion-draft.mjs";
import {
    api, ciLinks, collectQueue, currentTarget, queueSummary, requireScheduled, reserveWindow, reviewBudget, testMergeOid, url,
} from "./pr-queue.mjs";

const filename = "pr-triage.json";
const allowedLabels = new Set([
    "breaking-change", "migration-required", "Language: Python", "Language: TypeScript",
    "Bug", "Documentation", "Website", "dependencies", "github_actions", "experimental",
]);
const recommendations = {
    consider_approval: "Consider approval",
    request_changes: "Consider requesting changes",
    owner_decision: "Owner decision needed",
};
const conversation = `query ReviewConversation($number:Int!) {
    repository(owner:"microsoft",name:"TypeChat") {
        pullRequest(number:$number) {
            id headRefOid updatedAt body
            potentialMergeCommit { oid parents(first:2) { totalCount nodes { oid } } }
            comments(first:100) { totalCount nodes { author { login } body isMinimized updatedAt } }
            reviews(first:100) { totalCount nodes { id author { login } state body submittedAt commit { oid } } }
            reviewThreads(first:100) { totalCount nodes { isResolved isOutdated comments(first:50) {
                totalCount nodes { author { login } body path line originalLine isMinimized updatedAt commit { oid } }
            } } }
        }
    }
}`;

function complete(connection) {
    return Array.isArray(connection?.nodes) && connection.totalCount === connection.nodes.length;
}

class IncompleteReview extends Error {}

export function diffLines(patch) {
    const lines = new Set();
    let added = 0;
    let deleted = 0;
    let next;
    for (const line of patch.split("\n")) {
        const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (hunk) next = Number(hunk[1]);
        else if (line.startsWith("-")) deleted++;
        else if (line.startsWith("+") || line.startsWith(" ")) {
            if (line.startsWith("+")) added++;
            lines.add(next++);
        }
    }
    return { lines, added, deleted };
}

function checkReviewSize(evidence) {
    if (Buffer.byteLength(JSON.stringify(evidence, null, 2) + "\n") > MAX_CONTEXT_BYTES) {
        throw new IncompleteReview("The full review exceeds the 1 MiB input limit.");
    }
}

// Hash the complete target and shared-file evidence, not just the head.
export async function freezeReview(github, commit, { pr, item }) {
    const { policyText } = await readControls(github, commit, ["GOALS.md"]);
    const context = { commit, policy: policyText, pr, item };
    if (item.kind === "ci") return context;
    const { repository } = await github.graphql(conversation, { number: pr.number });
    const { potentialMergeCommit, ...thread } = repository?.pullRequest ?? {};
    requireValue(thread.id === pr.id && typeof thread.headRefOid === "string" && typeof thread.updatedAt === "string",
        "Missing or mismatched PR conversation metadata.");
    if (thread.headRefOid !== item.head || thread.updatedAt !== pr.updatedAt) {
        throw new IncompleteReview("The PR changed during evidence collection.");
    }
    if (![thread.comments, thread.reviews, thread.reviewThreads].every(complete) ||
        thread.reviewThreads.nodes.some(group => !complete(group.comments))) {
        throw new IncompleteReview("The full PR conversation exceeds the review limits.");
    }
    const linked = [];
    for (const issue of pr.closingIssuesReferences.nodes) {
        if (issue.repository.nameWithOwner !== "microsoft/TypeChat") {
            throw new IncompleteReview("A linked issue is outside TypeChat.");
        }
        const { number, id, url } = issue;
        linked.push(await readThread(github, { kind: "issue", number, id, url }));
    }
    const { data } = await github.rest.pulls.listFiles({ ...api, pull_number: pr.number, per_page: 100 });
    const paths = new Set(pr.files.nodes.map(file => file.path));
    const files = data.map(({ filename, previous_filename, status, additions, deletions, patch }) => {
        if (!paths.delete(filename) || typeof patch !== "string") throw new IncompleteReview("Missing or binary patch.");
        const { added, deleted } = diffLines(patch);
        if (added !== additions || deleted !== deletions) throw new IncompleteReview("Truncated patch.");
        return { filename, previous_filename, status, patch };
    });
    if (paths.size) throw new IncompleteReview("Incomplete file list.");
    const testMerge = testMergeOid(potentialMergeCommit, commit, item.head);
    const evidence = { ...context, testMerge, thread, linked, files };
    checkReviewSize(evidence);
    return evidence;
}

export async function selectBatch(github, commit, rows, preview) {
    const batch = [];
    let ciTasks = 0;
    for (const row of rows) {
        if (row.item.wait) continue;
        const { number, kind, head } = row.item;
        // Keep the CI-only notification throttle and GitHub's matrix bound separate from review spending.
        if (batch.length >= 256 || (kind === "ci" && ciTasks >= 5)) {
            row.item.wait = "Queued for a later pass";
            continue;
        }
        try {
            const snapshot = preview ? undefined : digest(await freezeReview(github, commit, row));
            batch.push({ number, kind, head, snapshot });
            if (kind === "ci") ciTasks++;
        } catch (error) {
            if (!(error instanceof IncompleteReview || error instanceof ThreadLimitError)) throw error;
            row.item.wait = `Manual review: ${error.message}`;
        }
    }
    return batch;
}

export async function planReviews(github, context, env, core) {
    const preview = context.eventName === "workflow_dispatch";
    if (!preview) requireScheduled(context, env);
    const publishing = env.TYPECHAT_PR_REVIEW_ISSUES_ENABLED === "true";
    const rows = await collectQueue(github, context.sha, publishing);
    const batch = await selectBatch(github, context.sha, rows, preview);
    const summary = queueSummary(context.sha, rows);
    await core.summary.addRaw(preview ? "**Queue preview only.**\n\n" + summary : summary).write();
    if (preview) return;
    const reviews = batch.filter(item => item.kind === "review");
    if (reviews.length) core.setOutput("reservation", await reserveWindow(github, context, env, reviews));
    core.setOutput("reviews", JSON.stringify(reviews));
    core.setOutput("tasks", JSON.stringify(publishing ? batch : reviews));
}

export async function recheck(github, context, env, kind) {
    const number = Number(env.TYPECHAT_PR);
    requireValue(Number.isSafeInteger(number) && number > 0, "Invalid PR number.");
    const row = await currentTarget(github, context.sha, number);
    requireValue(row.item.head === env.TYPECHAT_HEAD && row.item.kind === kind, "The PR head or CI state changed.");
    const evidence = await freezeReview(github, context.sha, row);
    requireValue(digest(evidence) === env.TYPECHAT_SNAPSHOT, "Stale PR review. The evidence changed.");
    // The report pins the peers it relies on. Hashing the whole index would
    // discard unrelated reviews whenever any contributor pushed a commit.
    return kind === "review" ? { ...evidence, peerHeads: row.peerHeads } : evidence;
}

export async function prepareReview(github, context, env) {
    requireScheduled(context, env);
    const evidence = await recheck(github, context, env, "review");
    checkReviewSize(evidence);
    writeJson(path.join(env.GITHUB_WORKSPACE, ".typechat-review"), "context.json", evidence);
}

function validate(report) {
    exactKeys(report, ["number", "head", "summary", "scope", "scopeReason", "recommendation", "nextStep", "labels", "feedback",
        "mainImpact", "queueImpact", "tests", "findings", "limitations"], "Unexpected PR review fields.");
    requireValue(Number.isSafeInteger(report.number) && report.number > 0 && typeof report.head === "string" &&
        /^[a-f0-9]{40}$/.test(report.head) && ["in_scope", "needs_owner_decision", "conflicts_with_direction"].includes(report.scope) &&
        typeof report.recommendation === "string" && Object.hasOwn(recommendations, report.recommendation) &&
        (report.scope === "in_scope" || report.recommendation === "owner_decision"),
    "Invalid review target or unsupported recommendation. Scope decisions belong to the owner.");
    for (const field of ["summary", "scopeReason", "nextStep", "mainImpact", "tests"]) {
        plain(report[field], field, 800);
    }
    requireValue(Array.isArray(report.queueImpact) && report.queueImpact.length <= 8, "Invalid queueImpact list.");
    const peers = new Set([report.number]);
    for (const peer of report.queueImpact) {
        exactKeys(peer, ["number", "head", "impact"], "Invalid queueImpact entry.");
        requireValue(Number.isSafeInteger(peer.number) && peer.number > 0 && !peers.has(peer.number) &&
            typeof peer.head === "string" && /^[a-f0-9]{40}$/.test(peer.head), "Invalid or duplicate queueImpact PR.");
        peers.add(peer.number);
        plain(peer.impact, "queueImpact", 800);
    }
    requireValue(Array.isArray(report.labels) && report.labels.length <= allowedLabels.size, "Invalid PR label suggestions.");
    const seen = new Set();
    for (const label of report.labels) {
        exactKeys(label, ["name", "reason"], "Invalid PR label suggestion.");
        requireValue(allowedLabels.has(label.name) && !seen.has(label.name), "Unsupported or duplicate PR label.");
        seen.add(label.name);
        plain(label.reason, "label reason", 240);
    }
    textList(report.feedback, "feedback", 8);
    textList(report.limitations, "limitations", 5);
    requireValue(Array.isArray(report.findings) && report.findings.length <= 6 &&
        (report.recommendation !== "request_changes" || report.findings.length > 0) &&
        (report.recommendation !== "consider_approval" || (!report.findings.length && !report.limitations.length)),
    "The findings or evidence gaps do not support this recommendation.");
    for (const finding of report.findings) {
        exactKeys(finding, ["path", "line", "problem", "suggestion"], "Invalid review finding.");
        const file = plain(finding.path, "path", 240);
        requireValue(file.split("/").every(part => /^[\w.-]+$/.test(part) && part !== "." && part !== "..") &&
            Number.isSafeInteger(finding.line) && finding.line > 0, "Invalid source location.");
        plain(finding.problem, "problem", 800);
        plain(finding.suggestion, "suggestion", 800);
    }
    requireValue(!JSON.stringify(report).includes("@"), "Generated review text cannot mention users.");
}

export function stageTriage(temp, detectionDirectory, context, env = process.env) {
    requireValue(context.eventName === "schedule" && env.GITHUB_RUN_ATTEMPT === "1",
        "Reruns cannot spend another detection budget.");
    return stageJsonForDetection(path.join(temp, "typechat-pr-triage"), filename, 32768, detectionDirectory,
        "pr-triage", validate);
}

export function missingLabels(report, current) {
    return report.labels.filter(label => !current.some(existing => existing.name === label.name));
}

export function reviewText(evidence, report) {
    validate(report);
    const { item, commit, testMerge, files } = evidence;
    requireValue(item.number === report.number && item.head === report.head && item.kind === "review",
        "The checked review belongs to another PR or revision.");
    requireValue(item.review !== "re-review" || report.feedback.length > 0, "Missing previous review follow-up.");
    const interactions = report.queueImpact.map(({ number, head, impact }) => {
        requireValue(evidence.peerHeads?.[number] === head, `Stale PR review: peer #${number} changed or left the queue.`);
        return `- [#${number}](${url}/pull/${number}) at [${head.slice(0, 10)}](${url}/commit/${head}): ${markdown(impact)}`;
    });
    const sections = [
        `**AI recommendation: ${recommendations[report.recommendation]}.** ${markdown(report.summary)}`,
        `**Next:** ${markdown(report.nextStep)}`,
        `**Effect on [main](${url}/commit/${commit})** ` +
            (testMerge ? `([test merge](${url}/commit/${testMerge})): ` : "(no verified test merge): ") +
            markdown(report.mainImpact),
        interactions.length ? "**Queue interactions:**\n" + interactions.join("\n") : "**Queue interactions:** No interactions reported.",
        `**[Project scope](${url}/blob/${commit}/GOALS.md):** ${markdown(report.scopeReason)}`,
    ];
    const labels = missingLabels(report, evidence.pr.labels.nodes);
    if (labels.length) {
        sections.push("**Suggested PR labels**\n" + labels.map(label => `- \`${label.name}\`: ${markdown(label.reason)}`).join("\n"));
    }
    for (const finding of report.findings) {
        const file = files.find(file => file.filename === finding.path);
        requireValue(file && diffLines(file.patch).lines.has(finding.line), "Finding is not on the reviewed diff.");
        sections.push(`[${finding.path}:${finding.line}](${url}/blob/${item.head}/${finding.path}#L${finding.line}) ` +
            `${markdown(finding.problem)} ${markdown(finding.suggestion)}`);
    }
    if (report.feedback.length) sections.push("**Earlier feedback**\n" + report.feedback.map(text => `- ${markdown(text)}`).join("\n"));
    sections.push(`**Test coverage (inspection only):** ${markdown(report.tests)}`, ciLinks(item.ci));
    if (item.overlap.length) sections.push("**Shared files with:** " +
        item.overlap.map(other => `[#${other.number}](${url}/pull/${other.number})`).join(", "));
    if (report.limitations.length) sections.push("**Limits:** " + report.limitations.map(markdown).join(" "));
    sections.push("Advisory only. The reviewer did not execute contributor code or approve the PR.");
    return sections.join("\n\n");
}

export async function checkedReview(github, context, env) {
    requireScheduled(context, env);
    requireValue(env.TYPECHAT_OUTPUT_TYPES === "noop", "Incomplete review. No recommendation is available.");
    const scan = readJson(path.join(env.RUNNER_TEMP, "typechat-triage-scan"), "scan.json", 1024);
    const report = readDetectedJson(path.join(env.RUNNER_TEMP, "typechat-pr-triage"), filename, 32768, scan,
        context.runId, env.GITHUB_RUN_ATTEMPT);
    const evidence = await recheck(github, context, env, "review");
    const text = reviewText(evidence, report);
    writeJson(path.join(env.RUNNER_TEMP, "typechat-pr-checked"), "decision.json", {
        runId: scan.runId, attempt: scan.attempt, snapshot: env.TYPECHAT_SNAPSHOT, report,
    });
    return `## [PR #${report.number}](${url}/pull/${report.number}) at ${report.head}\n\n${text}\n`;
}

export function checkedCredits(env, budget) {
    const values = [env.TYPECHAT_MAIN_CREDITS, env.TYPECHAT_DETECTION_CREDITS];
    const limits = [budget.reviewer, budget.scan];
    if (env.TYPECHAT_UNKNOWN_CREDITS !== "false" || !values.every((value, i) =>
        typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) && Number(value) > 0 && Number(value) <= limits[i])) return null;
    return Math.ceil(Number(values[0]) + Number(values[1]));
}

export function recordUsage(env) {
    const credits = checkedCredits(env, reviewBudget);
    if (!credits) return null;
    writeJson(path.join(env.RUNNER_TEMP, "typechat-pr-usage"), "usage.json", {
        number: Number(env.TYPECHAT_PR), head: env.TYPECHAT_HEAD, credits,
    });
    return credits;
}
