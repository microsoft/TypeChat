// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { isUtf8 } from "node:buffer";
import path from "node:path";
import {
    MAX_CONTEXT_BYTES, REPOSITORY, digest, discussionEvidence, exactKeys, markdown, plain, readControls,
    readDetectedJson, readJson, readThread, stageJsonForDetection, textList, writeJson,
} from "./discussion-draft.mjs";

const repo = `${REPOSITORY.owner}/${REPOSITORY.repo}`;
const url = `https://github.com/${repo}`;
const filename = "discussion-triage.json";
const maxBytes = 32768;
const categories = { "q-a": "Q&A", general: "General" };
const outcomes = {
    needs_reply: "Reply suggested",
    covered: "Information already provided",
    waiting_for_user: "Waiting for the user",
    needs_maintainer: "Maintainer judgment needed",
    no_question: "No support question",
};

function discussionTarget(context) {
    const { repository, discussion } = context.payload;
    if (!["discussion", "discussion_comment"].includes(context.eventName) ||
        repository?.id !== REPOSITORY.id || repository.full_name !== repo || repository.private !== false ||
        !repository.default_branch || context.ref !== `refs/heads/${repository.default_branch}` ||
        !/^[a-f0-9]{40}$/.test(context.sha) || !Number.isSafeInteger(discussion?.number) || discussion.number < 1 ||
        !discussion.node_id || discussion.html_url !== `${url}/discussions/${discussion.number}` ||
        !Object.hasOwn(categories, discussion.category?.slug)) {
        throw new Error("Expected a TypeChat Q&A or General discussion on the trusted default branch.");
    }
    return { kind: "discussion", number: discussion.number, id: discussion.node_id, url: discussion.html_url,
        category: discussion.category.slug };
}

export async function supportContext(github, target, ref, paths = []) {
    const { policyText, fingerprints } = await readControls(github, ref, ["GOALS.md", ...paths]);
    const thread = discussionEvidence(await readThread(github, target, { includeAnswer: true }));
    const { state, locked, category, isAnswerable, isAnswered, answerId, answerChosenAt } = thread.target;
    if (state !== "OPEN" || locked || category !== target.category) return null;
    const marked = answerId !== null;
    if (typeof isAnswerable !== "boolean" || isAnswered !== marked ||
        (!marked && answerChosenAt !== null) || (marked && (!isAnswerable ||
            !Number.isFinite(Date.parse(answerChosenAt)) || !thread.comments.some(comment => comment.id === answerId)))) {
        throw new Error("The answer state could not be verified against the complete conversation.");
    }
    const snapshot = digest({ policy: fingerprints["GOALS.md"], thread });
    return { thread, policyText, fingerprints, snapshot };
}

export async function captureSupport(github, context) {
    const current = await supportContext(github, discussionTarget(context), context.sha);
    return current?.snapshot ?? null;
}

function requireCurrent(current, env) {
    if (!current || current.snapshot !== env.TYPECHAT_SNAPSHOT) {
        throw new Error("Discussion, answer or policy changed. The support assessment is stale.");
    }
}

// Keep the entire nested conversation local to the agent job, not in a public input artifact.
export async function prepareSupport(github, context, env) {
    const current = await supportContext(github, discussionTarget(context), context.sha);
    requireCurrent(current, env);
    writeJson(path.join(env.GITHUB_WORKSPACE, ".typechat-support"), "context.json", {
        commit: context.sha, policy: current.policyText, thread: current.thread,
    });
}

function validateReport(report, number) {
    exactKeys(report, ["discussion", "need", "status", "reason", "nextStep", "reply", "sources", "limitations"],
        "Unexpected discussion support fields.");
    if (report.discussion !== number || typeof report.status !== "string" || !Object.hasOwn(outcomes, report.status)) {
        throw new Error("Wrong discussion or unsupported support outcome.");
    }
    for (const key of ["need", "reason", "nextStep"]) plain(report[key], key, 800);
    textList(report.limitations, "limitations", 5);
    textList(report.reply, "reply", 3);
    const draft = report.status === "needs_reply";
    if (!Array.isArray(report.sources) || report.sources.length > 3 ||
        draft !== (report.reply.length > 0) || draft !== (report.sources.length > 0)) {
        throw new Error("Only unmet needs can have a reply, and every reply requires sources.");
    }
    for (const source of report.sources) {
        exactKeys(source, ["path", "excerpt"], "Invalid support reference.");
        const file = plain(source.path, "path", 240);
        if (!/^(?:README\.md|(?:python|typescript)\/README\.md|site\/src\/docs\/.+\.md|(?:python|typescript)\/(?:src|examples)\/.+\.(?:py|ts|md))$/.test(file) ||
            file.split("/").some(part => !/^[\w-][\w.-]*$/.test(part)) || plain(source.excerpt, "excerpt", 200).length < 10) {
            throw new Error("Expected a TypeChat guide, example or library source with a specific excerpt.");
        }
    }
}

export function stageTriage(temp, detectionDirectory, context) {
    const target = discussionTarget(context);
    return stageJsonForDetection(path.join(temp, "typechat-discussion-triage"), filename, maxBytes, detectionDirectory,
        "discussion-triage", report => validateReport(report, target.number));
}

async function verifySource(github, ref, { path: file, excerpt }) {
    const { data } = await github.rest.repos.getContent({ owner: REPOSITORY.owner, repo: REPOSITORY.repo, path: file, ref });
    if (data.type !== "file" || data.path !== file || data.encoding !== "base64" ||
        typeof data.content !== "string" || data.size > MAX_CONTEXT_BYTES) {
        throw new Error("Support source is unavailable or too large.");
    }
    const bytes = Buffer.from(data.content, "base64");
    if (bytes.length !== data.size || !isUtf8(bytes)) throw new Error("Incomplete or unreadable support source.");
    const lines = bytes.toString("utf8").split("\n");
    const index = lines.findIndex(line => line.includes(excerpt));
    if (index === -1 || lines.some((line, i) => i !== index && line.includes(excerpt))) {
        throw new Error("A support reference does not identify a unique line at the assessed commit.");
    }
    const anchor = `${file.endsWith(".md") ? "?plain=1" : ""}#L${index + 1}`;
    return { file, sha: data.sha, link: `[${file}:${index + 1}](${url}/blob/${ref}/${file}${anchor})` };
}

export async function checkedSupport(github, context, env) {
    if (env.TYPECHAT_OUTPUT_TYPES !== "noop") throw new Error("Incomplete agent result. No support recommendation is available.");
    const target = discussionTarget(context);
    const scan = readJson(path.join(env.RUNNER_TEMP, "typechat-triage-scan"), "scan.json", 1024);
    const report = readDetectedJson(path.join(env.RUNNER_TEMP, "typechat-discussion-triage"), filename, maxBytes,
        scan, context.runId, env.GITHUB_RUN_ATTEMPT);
    validateReport(report, target.number);
    const sources = await Promise.all(report.sources.map(source => verifySource(github, context.sha, source)));
    const current = await supportContext(github, target, context.payload.repository.default_branch, sources.map(source => source.file));
    requireCurrent(current, env);
    if (sources.some(source => source.sha !== current.fingerprints[source.file])) {
        throw new Error("A cited source has changed. The suggested reply is stale.");
    }
    const { category, isAnswerable, isAnswered } = current.thread.target;
    const marker = !isAnswerable ? "" : isAnswered ? " - answer marked" : " - no answer marked";
    const sections = [
        `## Support for [Discussion #${target.number}](${target.url}) (${categories[category]}${marker})`,
        `**${outcomes[report.status]}** - for human review. No answer has been posted by this assessment.`,
        `**User need:** ${markdown(report.need)}`,
        `**Assessment:** ${markdown(report.reason)}`,
        `**Next:** ${markdown(report.nextStep)}`,
    ];
    if (report.limitations.length) sections.push("**Evidence gaps:**\n" + report.limitations.map(item => `- ${markdown(item)}`).join("\n"));
    if (report.reply.length) {
        sections.push("### Suggested reply", ...report.reply.map(markdown),
            `**References:** ${sources.map(source => source.link).join(", ")}`);
    }
    sections.push(`[Project direction at the assessed commit](${url}/blob/${context.sha}/GOALS.md)`);
    const notify = env.TYPECHAT_DISCUSSION_MENTIONS_ENABLED === "true" &&
        (report.status === "needs_reply" || report.status === "needs_maintainer");
    if (notify) {
        // Only the checked disposition and its binding cross into the notification workflow.
        writeJson(path.join(env.RUNNER_TEMP, "typechat-support-notification"), "request.json", {
            version: 1, runId: scan.runId, attempt: scan.attempt, number: target.number, id: target.id,
            category, snapshot: current.snapshot, status: report.status,
        });
    }
    return { summary: sections.join("\n\n") + "\n", notify };
}
