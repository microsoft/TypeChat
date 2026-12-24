// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import path from "node:path";
import {
    REPOSITORY, digest, exactKeys, markdown, plain, readControls, readDetectedJson, readJson, readThread,
    snapshotHash, stageJsonForDetection, textList,
} from "./discussion-draft.mjs";

const repo = `${REPOSITORY.owner}/${REPOSITORY.repo}`;
const url = `https://github.com/${repo}`;
const filename = "issue-triage.json";
const maxBytes = 32768;
const scopes = {
    in_scope: "In scope",
    needs_owner_decision: "Needs an owner decision",
    conflicts_with_direction: "Conflicts with project direction",
};
const actors = {
    maintainer: "Maintainer", owner: "Project owner", contributor: "Contributor", upstream: "Upstream", none: "No action now",
};

function issueTarget(context) {
    const { repository, issue } = context.payload;
    if (repository?.id !== REPOSITORY.id || repository.full_name !== repo || repository.private !== false ||
        !repository.default_branch || context.ref !== `refs/heads/${repository.default_branch}` ||
        !/^[a-f0-9]{40}$/.test(context.sha) || issue?.pull_request || !Number.isSafeInteger(issue?.number) ||
        issue.number < 1 || !issue.node_id || issue.html_url !== `${url}/issues/${issue.number}`) {
        throw new Error("Expected a TypeChat issue on the trusted default branch.");
    }
    return { kind: "issue", number: issue.number, id: issue.node_id, url: issue.html_url };
}

// Keep only a fingerprint between jobs, not another public copy of the conversation.
export async function captureTriage(github, context, ref) {
    const target = issueTarget(context);
    const { fingerprints } = await readControls(github, ref, ["GOALS.md"]);
    const thread = await readThread(github, target);
    if (thread.target.state !== "OPEN" || thread.target.locked) return null;
    return digest({ fingerprints, thread: snapshotHash(thread) });
}

function validateReport(report, number) {
    exactKeys(report, ["issue", "summary", "scope", "scopeReason", "nextActor", "reason", "nextStep",
        "possibleDuplicates", "pullRequests", "limitations"], "Unexpected issue triage fields.");
    if (report.issue !== number || typeof report.scope !== "string" || !Object.hasOwn(scopes, report.scope) ||
        typeof report.nextActor !== "string" || !Object.hasOwn(actors, report.nextActor) ||
        (report.scope !== "in_scope" && report.nextActor !== "owner")) {
        throw new Error("Invalid issue, direction, or next actor. Scope decisions belong to the owner.");
    }
    for (const field of ["summary", "scopeReason", "reason", "nextStep"]) plain(report[field], field, 800);
    textList(report.limitations, "limitations", 5);
    const seen = new Set([number]);
    for (const list of [report.possibleDuplicates, report.pullRequests]) {
        if (!Array.isArray(list) || list.length > 5) throw new Error("Invalid issue triage reference list.");
        for (const id of list) {
            if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) throw new Error("Invalid or duplicate triage reference.");
            seen.add(id);
        }
    }
}

export function stageTriage(temp, detectionDirectory, context) {
    const target = issueTarget(context);
    return stageJsonForDetection(path.join(temp, "typechat-issue-triage"), filename, maxBytes, detectionDirectory,
        "issue-triage", report => validateReport(report, target.number));
}

async function referenceLinks(github, numbers, kind) {
    const links = [];
    for (const number of numbers) {
        const { data } = await github.rest.issues.get({ owner: REPOSITORY.owner, repo: REPOSITORY.repo, issue_number: number });
        const link = `${url}/${kind}/${number}`;
        if (data.number !== number || data.html_url !== link || Boolean(data.pull_request) !== (kind === "pull")) {
            throw new Error(`Could not verify TypeChat ${kind} reference #${number}.`);
        }
        links.push(`[#${number}](${link})`);
    }
    return links.join(", ");
}

export async function checkedTriage(github, context, env) {
    if (env.TYPECHAT_OUTPUT_TYPES !== "noop") {
        throw new Error("Incomplete or missing agent completion. No triage recommendation is available.");
    }
    const target = issueTarget(context);
    const scan = readJson(path.join(env.RUNNER_TEMP, "typechat-triage-scan"), "scan.json", 1024);
    const report = readDetectedJson(path.join(env.RUNNER_TEMP, "typechat-issue-triage"), filename, maxBytes,
        scan, context.runId, env.GITHUB_RUN_ATTEMPT);
    validateReport(report, target.number);
    const duplicates = await referenceLinks(github, report.possibleDuplicates, "issues");
    const pulls = await referenceLinks(github, report.pullRequests, "pull");
    const current = await captureTriage(github, context, context.payload.repository.default_branch);
    if (!current || current !== env.TYPECHAT_SNAPSHOT) {
        throw new Error("The issue, discussion or approved policy changed. This assessment is stale; do not act on it.");
    }
    const sections = [
        `## Advisory triage for [#${target.number}](${target.url})`,
        "Draft for human review. No reply, acceptance, or implementation is authorized.",
        markdown(report.summary),
        `**Next: ${actors[report.nextActor]}.** ${markdown(report.nextStep)}`,
        `**Why:** ${markdown(report.reason)}`,
        `**[${scopes[report.scope]}](${url}/blob/${context.sha}/GOALS.md):** ${markdown(report.scopeReason)}`,
    ];
    if (duplicates) sections.push(`**Possible duplicates:** ${duplicates}`);
    if (pulls) sections.push(`**Related pull requests:** ${pulls}`);
    if (report.limitations.length) sections.push("**Partial assessment:**\n" + report.limitations.map(item => `- ${markdown(item)}`).join("\n"));
    return sections.join("\n\n") + "\n";
}
