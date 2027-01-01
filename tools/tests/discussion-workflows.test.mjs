// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse } from "yaml";

const directory = new URL("../../.github/workflows/", import.meta.url);
function markdown(name) {
    const text = fs.readFileSync(new URL(name, directory), "utf8");
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    assert.ok(header);
    return parse(header[1]);
}
const source = markdown("discussion-draft.md");
const shared = markdown("shared/read-only-analysis.md");
const compiled = parse(fs.readFileSync(new URL("discussion-draft.lock.yml", directory), "utf8"));
const publisher = parse(fs.readFileSync(new URL("publish-discussion-draft.yml", directory), "utf8"));
const notifier = parse(fs.readFileSync(new URL("discussion-notify.yml", directory), "utf8"));
const checks = parse(fs.readFileSync(new URL("agent-workflow-check.yml", directory), "utf8"));
const agent = compiled.jobs.agent;
const agentCommand = agent.steps.find(step => step.name === "Execute GitHub Copilot CLI");
const detectionCommand = compiled.jobs.detection.steps.find(step => step.name === "Execute threat detection with AWF");
const sourceSeal = source.jobs.seal.steps;
const scan = source["safe-outputs"]["threat-detection"];
const publishSteps = publisher.jobs.publish_issue.steps;
const replySteps = source.jobs.reply_issue.steps;

test("discussion commands are created-comment events guarded by owner and trusted branch", () => {
    const triggers = { issue_comment: { types: ["created"] }, discussion_comment: { types: ["created"] } };
    assert.deepEqual(compiled.on, triggers);
    assert.deepEqual(publisher.on, triggers);
    assert.deepEqual(source.on.roles, ["admin", "maintain", "write"]);
    assert.equal(source.on["github-token"], "${{ secrets.GITHUB_TOKEN }}");
    const conditions = [source.if, source.jobs.prepare.if, source.jobs.reply_issue.if, source.jobs.reply_discussion.if,
        ...Object.values(publisher.jobs).map(job => job.if)];
    for (const condition of conditions) {
        for (const guard of [
            "github.repository == 'microsoft/TypeChat'",
            "github.event.sender.type == 'User'",
            "github.event.sender.id == 25374553",
            "github.event.comment.user.id == 25374553",
            "github.triggering_actor == 'robgruen'",
            "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
        ]) {
            assert.ok(condition.includes(guard), `Missing owner/branch guard: ${guard}`);
        }
    }
    assert.ok(source.if.includes("!github.event.issue.pull_request"));
    assert.ok(source.if.includes("startsWith(github.event.comment.body, '/typechat draft')"));
    assert.ok(source.if.includes("startsWith(github.event.comment.body, '/typechat reply')"));
    assert.ok(compiled.jobs.activation.if.includes(source.if));
    assert.ok(publisher.jobs.publish_issue.if.includes("!github.event.issue.pull_request"));
    assert.ok(publisher.jobs.publish_issue.if.includes("github.event_name == 'issue_comment'"));
    assert.ok(publisher.jobs.publish_discussion.if.includes("github.event_name == 'discussion_comment'"));
    for (const job of Object.values(publisher.jobs)) {
        assert.ok(job.if.includes("startsWith(github.event.comment.body, '/typechat publish ')"));
        assert.ok(job.if.includes("startsWith(github.event.comment.body, '/typechat accept ')"));
    }
});

test("public proposals use the scanned Issue writer and cannot trigger Discussion inference", () => {
    const github = {
        repository: "microsoft/TypeChat", event_name: "issue_comment",
        triggering_actor: "robgruen", ref: "refs/heads/main",
        event: { sender: { type: "User", id: 25374553 },
            comment: { user: { id: 25374553 }, body: "/typechat propose" },
            repository: { default_branch: "main" }, issue: {} },
    };
    const needs = {
        prepare: { outputs: { should_draft: "true" } }, agent: { result: "success" },
        seal: { result: "success" }, detection: { result: "success",
            outputs: { run_detection: "true", detection_conclusion: "success" } },
    };
    function allowed(condition, event = github) {
        return new Function("github", "needs", "startsWith", "format", `return (${condition});`)(
            event, needs, (value, prefix) => value.startsWith(prefix), (_, branch) => `refs/heads/${branch}`);
    }
    assert.equal(allowed(source.if), true);
    assert.equal(allowed(source.jobs.reply_issue.if), true);
    assert.equal(allowed(source.if, { ...github, event_name: "discussion_comment" }), false);
    assert.equal(allowed(source.jobs.reply_discussion.if, { ...github, event_name: "discussion_comment" }), false);
    for (const step of ["agent", "seal", "detection"]) {
        needs[step].result = "failure";
        assert.equal(allowed(source.jobs.reply_issue.if), false);
        needs[step].result = "success";
    }
    assert.ok(compiled.jobs.activation.if.includes(source.if));
    assert.ok(compiled.jobs.reply_issue.if.includes("'/typechat propose'"));
    const body = fs.readFileSync(new URL("discussion-draft.md", directory), "utf8");
    assert.match(body, /Recommend one concrete approach/);
    assert.match(body, /entire frozen conversation/);
    assert.match(body, /changes.*containing a[\s\S]*nonempty list/);
});

test("exact owner acceptance uses only the target-scoped manual publisher", () => {
    assert.deepEqual(Object.keys(publisher.jobs), ["publish_issue", "publish_discussion"]);
    for (const kind of ["issue", "discussion"]) {
        const job = publisher.jobs[`publish_${kind}`];
        const github = {
            repository: "microsoft/TypeChat", event_name: `${kind}_comment`,
            triggering_actor: "robgruen", ref: "refs/heads/main",
            event: { sender: { type: "User", id: 25374553 },
                comment: { user: { id: 25374553 }, body: `/typechat accept 500:${"a".repeat(64)}` },
                repository: { default_branch: "main" }, issue: {} },
        };
        const evaluate = new Function("github", "startsWith", "format", `return (${job.if});`);
        const allowed = context => evaluate(context,
            (value, prefix) => value.startsWith(prefix), (_, branch) => `refs/heads/${branch}`);
        assert.equal(allowed(github), true);
        for (const change of [
            value => { value.event.sender.id = 7; },
            value => { value.event.sender.type = "Bot"; },
            value => { value.event.comment.user.id = 7; },
            value => { value.triggering_actor = "someone-else"; },
            value => { value.repository = "other/repository"; },
            value => { value.ref = "refs/pull/1/merge"; },
            value => { value.event_name = "workflow_dispatch"; },
        ]) {
            const altered = structuredClone(github);
            change(altered);
            assert.equal(allowed(altered), false);
        }
        for (const body of ["/typechat accept", "/typechat accept-latest", "/typechat reply", "/typechat draft", "/typechat build"]) {
            const altered = structuredClone(github);
            altered.event.comment.body = body;
            assert.equal(allowed(altered), false);
        }
        if (kind === "issue") {
            const pullRequest = structuredClone(github);
            pullRequest.event.issue.pull_request = {};
            assert.equal(allowed(pullRequest), false);
        }
        assert.deepEqual(job.permissions, {
            contents: "read", actions: "read", "pull-requests": "read",
            [kind === "issue" ? "issues" : "discussions"]: "write",
        });
        assert.equal(job.env.TYPECHAT_PUBLISH_KIND, kind);
    }
    assert.ok(publisher.concurrency.group.includes("startsWith(github.event.comment.body, '/typechat accept ')"));
    const publish = publishSteps.find(step => step.id === "publish");
    assert.ok(publish.with.script.includes("authorization"));
    assert.ok(publish.with.script.includes("does not authorize an automated implementation run"));
});

test("draft requests use the native eyes acknowledgment without public status comments", () => {
    assert.equal(source.on.reaction, "eyes");
    assert.equal(source.on["status-comment"], false);
    assert.equal(source.on["github-token"], "${{ secrets.GITHUB_TOKEN }}");
    const activation = compiled.jobs.activation;
    const reaction = activation.steps.find(step => step.name === "Add eyes reaction for immediate feedback");
    assert.ok(reaction);
    assert.equal(reaction.env.GH_AW_REACTION, "eyes");
    assert.equal(reaction.with["github-token"], "${{ secrets.GITHUB_TOKEN }}");
    assert.match(reaction.with.script, /require\(path\.join\(actionsDir, 'add_reaction\.cjs'\)\)/);
    for (const event of ["issue_comment", "discussion_comment"]) {
        assert.ok(reaction.if.includes(`github.event_name == '${event}'`));
    }
    assert.ok(activation.if.includes(source.if));
    assert.ok(!activation.steps.some(step => /status.*comment/i.test(step.name ?? "")));
    assert.deepEqual(activation.permissions, {
        actions: "read", contents: "read", discussions: "write", issues: "write", "pull-requests": "write",
    });
    assert.ok(activation.if.includes("!github.event.issue.pull_request"));
    assert.equal(compiled.on.pull_request, undefined);
});

test("drafting reuses the proven tools and model without enabling the future build budget", () => {
    assert.deepEqual(source.imports, ["shared/read-only-analysis.md"]);
    for (const key of Object.keys(shared)) {
        if (key === "safe-outputs") {
            assert.deepEqual(Object.keys(source[key]), ["report-missing-tool", "threat-detection"]);
            assert.equal(source[key]["report-missing-tool"], shared[key]["report-missing-tool"]);
        } else {
            assert.equal(Object.hasOwn(source, key), false, `Do not override shared ${key} controls`);
        }
    }
    assert.equal(shared.engine.model, "gpt-6.1-sol");
    assert.equal(source["max-ai-credits"], 50);
    assert.equal(source["max-turns"], 1000);
    assert.equal(source["timeout-minutes"], 60);
    assert.equal(agent["timeout-minutes"], 100);
    assert.equal(agentCommand["timeout-minutes"], 60);
    assert.match(agentCommand.run, /^\s*GH_AW_MAX_AI_CREDITS="50"$/m);
    assert.equal(agentCommand.env.GH_AW_MAX_TURNS, 1000);
    assert.equal(agentCommand.env.GH_AW_TIMEOUT_MINUTES, 60);
    const maxRuns = /\\"maxRuns\\":(\d+)(?=,|\})/.exec(agentCommand.run);
    assert.ok(maxRuns);
    assert.equal(Number(maxRuns[1]), 1000);
    assert.match(agentCommand.run, /--reasoning-effort max(?:\s|$)/);
    const filter = shared.engine.args.find(value => value.startsWith("--available-tools="));
    assert.ok(filter);
    assert.equal(filter.slice("--available-tools=".length).split(",").length, 16);
    assert.ok(agentCommand.run.includes(filter));
    assert.ok(!detectionCommand.run.includes("--available-tools="));
    assert.ok(!detectionCommand.run.includes("--reasoning-effort"));
    assert.equal(detectionCommand.env.GH_AW_MAX_AI_CREDITS, "${{ vars.GH_AW_DEFAULT_DETECTION_MAX_AI_CREDITS || '400' }}");
    assert.equal(agentCommand.env.COPILOT_MODEL, "gpt-6.1-sol");
    assert.equal(detectionCommand.env.COPILOT_MODEL, "gpt-6.1-sol");
    const info = compiled.jobs.activation.steps.find(step => step.name === "Generate agentic run info");
    assert.equal(info.env.GH_AW_INFO_MAX_AI_CREDITS, "50");
    assert.equal(source.checkout, false);
    assert.ok(!agent.steps.some(step => step.uses?.startsWith("actions/checkout@")));
});

test("model access stays read-only and direct reply writes are target-scoped trusted jobs", () => {
    assert.deepEqual(compiled.permissions, {});
    for (const [name, job] of Object.entries(compiled.jobs)) {
        const permissions = job.permissions ?? compiled.permissions;
        assert.equal(typeof permissions, "object", `${name} must inherit no permissions or declare them explicitly`);
        if (name === "reply_issue" || name === "reply_discussion") {
            const scope = name === "reply_issue" ? "issues" : "discussions";
            assert.deepEqual(permissions, { contents: "read", actions: "read", "pull-requests": "read", [scope]: "write" });
            continue;
        }
        for (const [scope, level] of Object.entries(permissions)) {
            if (name === "activation" && ["issues", "discussions", "pull-requests"].includes(scope)) {
                assert.equal(level, "write");
            } else if (scope === "copilot-requests") {
                assert.ok(["agent", "detection"].includes(name));
                assert.equal(level, "write");
            } else {
                assert.ok(["read", "none"].includes(level), `${name} has an unexpected ${scope}: ${level}`);
            }
        }
    }
    assert.deepEqual(publisher.permissions, {});
    assert.deepEqual(Object.keys(publisher.jobs).sort(), ["publish_discussion", "publish_issue"]);
    for (const [kind, scope] of [["issue", "issues"], ["discussion", "discussions"]]) {
        const job = publisher.jobs[`publish_${kind}`];
        assert.deepEqual(job.permissions, {
            contents: "read", actions: "read", "pull-requests": "read", [scope]: "write",
        });
        assert.equal(job.env.TYPECHAT_PUBLISH_KIND, kind);
    }
});

test("trusted preparation gates the model and successful detection gates sealing", () => {
    assert.ok([compiled.jobs.prepare.needs].flat().includes("activation"));
    assert.ok(agent.needs.includes("prepare"));
    assert.ok(agent.if.includes("needs.prepare.outputs.should_draft == 'true'"));
    assert.equal(source.jobs.prepare.outputs.should_draft, "${{ steps.context.outputs.should_draft }}");
    assert.ok(compiled.jobs.prepare.if.includes(source.if));
    for (const dependency of ["prepare", "agent", "detection"]) {
        assert.ok(compiled.jobs.seal.needs.includes(dependency));
    }
    assert.ok(compiled.jobs.seal.if.includes("needs.agent.result == 'success'"));
    assert.ok(compiled.jobs.seal.if.includes("needs.detection.result == 'success'"));
    assert.ok(compiled.jobs.seal.if.includes("needs.detection.outputs.detection_success == 'true'"));
    const contextId = "${{ needs.prepare.outputs.context_artifact_id }}";
    const modelDownload = agent.steps.find(step => step.name === "Download frozen discussion context");
    const trustedDownload = sourceSeal.find(step => step.name === "Download original context");
    assert.equal(modelDownload.with["artifact-ids"], contextId);
    assert.equal(trustedDownload.with["artifact-ids"], contextId);
    assert.equal(source.jobs.prepare.outputs.context_artifact_id, "${{ steps.context_artifact.outputs.artifact-id }}");
    assert.ok(trustedDownload.with.path.startsWith("${{ runner.temp }}/"));
    assert.equal(sourceSeal.find(step => step.name === "Download candidate").with.name,
        "typechat-discussion-candidate-${{ github.run_attempt }}");
    const sealedUpload = sourceSeal.find(step => step.id === "review_artifact");
    assert.equal(sealedUpload.with.name, "typechat-discussion-draft-${{ github.run_attempt }}");
    assert.equal(sealedUpload.with.path, "${{ steps.seal.outputs.path }}");
    assert.equal(sealedUpload.with["retention-days"], 7);
    assert.ok(sourceSeal.indexOf(sealedUpload) < sourceSeal.findIndex(step => step.name === "Show the exact preview and approval command"));
});

test("file-only candidates are explicit inputs to the pinned detector", () => {
    const detection = compiled.jobs.detection;
    const download = detection.steps.findIndex(step => step.name === "Download candidate for detection");
    const stage = detection.steps.findIndex(step => step.id === "stage_candidate");
    const setup = detection.steps.findIndex(step => step.id === "detection_setup");
    const execute = detection.steps.findIndex(step => step.id === "detection_agentic_execution");
    const record = detection.steps.findIndex(step => step.id === "candidate_scan");
    const upload = detection.steps.findIndex(step => step.name === "Upload candidate scan binding");
    const conclude = detection.steps.findIndex(step => step.id === "detection_conclusion");
    assert.ok(download >= 0 && download < stage && stage < setup && setup < execute &&
        execute < record && record < upload && upload < conclude);
    const candidateName = "typechat-discussion-candidate-${{ github.run_attempt }}";
    assert.equal(detection.steps[download].with.name, candidateName);
    assert.equal(sourceSeal.find(step => step.name === "Download candidate").with.name, candidateName);
    assert.equal(source["post-steps"].find(step => step.name === "Upload candidate draft").with.name, candidateName);
    assert.equal(detection.steps[stage].env.TYPECHAT_DETECTION_DIRECTORY, "/tmp/gh-aw/threat-detection");
    assert.equal(detection.steps[record].env.TYPECHAT_CANDIDATE_SHA256, "${{ steps.stage_candidate.outputs.sha256 }}");
    assert.equal(detection.steps[record].env.TYPECHAT_SCAN_OUTCOME, "${{ steps.detection_agentic_execution.outcome }}");
    assert.ok(detection.steps[record].if.includes("steps.detection_agentic_execution.outcome == 'success'"));
    assert.ok(detection.steps[record].if.includes("steps.stage_candidate.outcome == 'success'"));
    assert.equal(detection.steps[upload].with.name, "typechat-discussion-scan-${{ github.run_attempt }}");
    assert.equal(sourceSeal.find(step => step.name === "Download candidate scan binding").with.name,
        detection.steps[upload].with.name);
    assert.equal(scan["continue-on-error"], false);
    assert.equal(scan["report-as-issue"], false);
    assert.equal(detectionCommand.env.GH_AW_DETECTION_CONTINUE_ON_ERROR, "false");
});

test("draft preparation must not pre-complete the model with a native noop", () => {
    assert.equal(source["pre-agent-steps"], undefined);
    assert.ok(!agent.steps.some(step => step.id === "require_candidate_detection"));
    const collector = agent.steps.find(step => step.id === "collect_output");
    assert.ok(agent.steps.indexOf(agentCommand) < agent.steps.indexOf(collector));
    const handler = compiled.jobs.safe_outputs.steps.find(step => step.id === "process_safe_outputs");
    const config = JSON.parse(handler.env.GH_AW_SAFE_OUTPUTS_HANDLER_CONFIG);
    assert.deepEqual(config.noop, { max: 2, "report-as-issue": "false" });
    assert.ok(Object.hasOwn(config, "report_incomplete"));
    const text = fs.readFileSync(new URL("discussion-draft.md", directory), "utf8");
    assert.ok(text.includes("After writing `discussion-draft.json`, call `safeoutputs-noop`"));
});

test("trusted sealing checks native completion before exposing an artifact to either writer", () => {
    const seal = sourceSeal.find(step => step.id === "seal");
    const generated = compiled.jobs.seal.steps.find(step => step.id === "seal");
    assert.deepEqual(seal.env, { TYPECHAT_AGENT_OUTPUT_TYPES: "${{ needs.agent.outputs.output_types }}" });
    assert.deepEqual(generated.env, seal.env);
    assert.equal(generated.with.script, seal.with.script);
    assert.equal(agent.outputs.output_types, "${{ steps.collect_output.outputs.output_types }}");
    for (const kind of ["issue", "discussion"]) {
        assert.ok(compiled.jobs[`reply_${kind}`].if.includes("needs.seal.result == 'success'"));
    }
});

test("the compiled detection guard accepts collected outputs but never treats a missing signal as success", () => {
    const working = fs.mkdtempSync(path.join(os.tmpdir(), "typechat-detection-guard-"));
    try {
        const githubOutput = path.join(working, "github-output");
        const guard = compiled.jobs.detection.steps.find(step => step.id === "detection_guard");
        assert.equal(guard.env.OUTPUT_TYPES, "${{ needs.agent.outputs.output_types }}");
        assert.equal(agent.outputs.output_types, "${{ steps.collect_output.outputs.output_types }}");
        let bash = "bash";
        if (process.platform === "win32") {
            const git = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
            assert.equal(git.status, 0, git.error?.message ?? git.stderr);
            bash = path.resolve(git.stdout.trim(), "..", "..", "..", "bin", "bash.exe");
        }
        for (const outputTypes of ["noop", "report_incomplete", ""]) {
            fs.writeFileSync(githubOutput, "");
            const result = spawnSync(bash, ["--noprofile", "--norc", "-c", guard.run], {
                cwd: working, encoding: "utf8",
                env: {
                    ...process.env, OUTPUT_TYPES: outputTypes, HAS_PATCH: "false",
                    GITHUB_OUTPUT: githubOutput.replaceAll("\\", "/"),
                },
            });
            assert.equal(result.status, 0, result.error?.message ?? result.stderr);
            assert.equal(fs.readFileSync(githubOutput, "utf8").trim(), `run_detection=${outputTypes !== ""}`);
        }
    }
    finally {
        fs.rmSync(working, { recursive: true });
    }
});

test("sealing requires an executed successful scan, not just a successful detection job", () => {
    const condition = compiled.jobs.seal.if.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
    const canSeal = new Function("needs", `return (${condition});`);
    const needs = {
        agent: { result: "success" },
        detection: {
            result: "success",
            outputs: { run_detection: "true", detection_success: "true", detection_conclusion: "success" },
        },
    };
    assert.equal(canSeal(needs), true);
    for (const [field, values] of Object.entries({
        run_detection: ["false", ""],
        detection_success: ["false", ""],
        detection_conclusion: ["skipped", "warning", "failure", ""],
    })) {
        for (const value of values) {
            const changed = structuredClone(needs);
            changed.detection.outputs[field] = value;
            assert.equal(canSeal(changed), false, `${field}=${value} must not seal a draft`);
        }
    }
});

test("publication authenticates provenance before download and reserves intent before its only write", () => {
    const identify = publishSteps.findIndex(step => step.id === "identify");
    const download = publishSteps.findIndex(step => step.name === "Download the approved sealed draft");
    const check = publishSteps.findIndex(step => step.id === "check");
    const intent = publishSteps.findIndex(step => step.id === "intent_artifact");
    const publish = publishSteps.findIndex(step => step.id === "publish");
    assert.ok(identify >= 0 && identify < download && download < check && check < intent && intent < publish);
    assert.equal(publishSteps[download].with["artifact-ids"], "${{ steps.identify.outputs.artifact_id }}");
    assert.equal(publishSteps[download].with["run-id"], "${{ steps.identify.outputs.run_id }}");
    assert.ok(publishSteps[download].with.path.startsWith("${{ runner.temp }}/"));
    assert.equal(publishSteps[intent].with["retention-days"], 30);
    assert.equal(publishSteps[publish].env.TYPECHAT_INTENT_ARTIFACT_ID, "${{ steps.intent_artifact.outputs.artifact-id }}");
    assert.equal(publishSteps[publish].with.retries, 0);
    for (const index of [intent, publish]) {
        assert.equal(publishSteps[index].if, "success() && steps.check.outputs.should_post == 'true'");
    }
    assert.ok(publishSteps[publish].with.script.includes("await helper.publishDraft("));
    assert.ok(publishSteps[publish].with.script.includes("process.env.TYPECHAT_INTENT_ARTIFACT_ID"));
    assert.equal(publishSteps.filter(step => step.with?.script?.includes("await helper.publishDraft(")).length, 1);
});

test("direct replies require the reply command and every mandatory successful stage", () => {
    const needs = {
        prepare: { outputs: { should_draft: "true" } },
        agent: { result: "success" },
        seal: { result: "success", outputs: { artifact_id: "500", body_hash: "a".repeat(64) } },
        detection: { result: "success", outputs: { run_detection: "true", detection_conclusion: "success" } },
    };
    for (const kind of ["issue", "discussion"]) {
        const job = source.jobs[`reply_${kind}`];
        const generated = compiled.jobs[`reply_${kind}`];
        for (const prerequisite of ["prepare", "agent", "detection", "seal"]) {
            assert.ok(generated.needs.includes(prerequisite));
        }
        assert.ok(generated.if.includes("needs.detection.outputs.detection_success == 'true'"));
        assert.equal(job.env.TYPECHAT_PUBLISH_KIND, kind);
        assert.deepEqual(job.env, {
            TYPECHAT_PUBLISH_KIND: kind,
            TYPECHAT_DRAFT_ARTIFACT_ID: "${{ needs.seal.outputs.artifact_id }}",
            TYPECHAT_DRAFT_BODY_SHA256: "${{ needs.seal.outputs.body_hash }}",
            TYPECHAT_AGENT_RESULT: "${{ needs.agent.result }}",
            TYPECHAT_SEAL_RESULT: "${{ needs.seal.result }}",
            TYPECHAT_DETECTION_RESULT: "${{ needs.detection.result }}",
            TYPECHAT_DETECTION_RAN: "${{ needs.detection.outputs.run_detection }}",
            TYPECHAT_DETECTION_CONCLUSION: "${{ needs.detection.outputs.detection_conclusion }}",
        });
        const github = {
            repository: "microsoft/TypeChat", event_name: `${kind}_comment`,
            triggering_actor: "robgruen", ref: "refs/heads/main",
            event: { sender: { type: "User", id: 25374553 }, comment: { user: { id: 25374553 }, body: "/typechat reply" },
                repository: { default_branch: "main" }, issue: {} },
        };
        const evaluate = new Function("github", "needs", "startsWith", "format", `return (${job.if});`);
        const allowed = (context, results) => evaluate(context, results,
            (value, prefix) => value.startsWith(prefix), (_, branch) => `refs/heads/${branch}`);
        assert.equal(allowed(github, needs), true);
        for (const body of ["/typechat draft", `/typechat publish 500:${"a".repeat(64)}`, `/typechat accept 500:${"a".repeat(64)}`]) {
            assert.equal(allowed({ ...github, event: { ...github.event, comment: { ...github.event.comment, body } } }, needs), false);
        }
        for (const dependency of ["agent", "seal", "detection"]) {
            assert.equal(allowed(github, { ...needs, [dependency]: { ...needs[dependency], result: "failure" } }), false);
        }
        assert.equal(allowed(github, { ...needs, prepare: { outputs: { should_draft: "false" } } }), false);
        for (const outputs of [{ run_detection: "false", detection_conclusion: "success" },
            { run_detection: "true", detection_conclusion: "warning" }]) {
            assert.equal(allowed(github, { ...needs, detection: { result: "success", outputs } }), false);
        }
    }
    const identify = replySteps.findIndex(step => step.id === "identify");
    const download = replySteps.findIndex(step => step.name === "Download the checked reply");
    const check = replySteps.findIndex(step => step.id === "check");
    const intent = replySteps.findIndex(step => step.id === "intent_artifact");
    const post = replySteps.findIndex(step => step.id === "publish");
    assert.ok(identify >= 0 && identify < download && download < check && check < intent && intent < post);
    for (const index of [intent, post]) {
        assert.equal(replySteps[index].if, "success() && steps.check.outputs.should_post == 'true'");
    }
    assert.equal(replySteps[intent].with["retention-days"], 30);
    assert.equal(replySteps[post].with.retries, 0);
    assert.equal(source.jobs.seal.outputs.artifact_id, "${{ steps.review_artifact.outputs.artifact-id }}");
    assert.equal(source.jobs.seal.outputs.body_hash, "${{ steps.seal.outputs.body_hash }}");
});

test("only owner commands share the per-thread drafting and publishing queue", () => {
    const groups = [compiled, publisher].map(workflow => {
        assert.equal(workflow.concurrency["cancel-in-progress"], false);
        const group = workflow.concurrency.group;
        for (const guard of ["github.event.sender.type == 'User'", "github.event.sender.id == 25374553",
            "github.event.comment.user.id == 25374553", "github.triggering_actor == 'robgruen'"]) {
            assert.ok(group.includes(guard));
        }
        assert.ok(group.includes("github.run_id"), "Ignored events need their own group");
        const key = /format\('typechat-discussion-[^)]*\)/.exec(group);
        assert.ok(key);
        assert.ok(key[0].includes("github.repository_id"));
        assert.ok(key[0].includes("github.event_name"));
        assert.ok(key[0].includes("github.event.issue.number || github.event.discussion.number"));
        return key[0];
    });
    assert.equal(groups[0], groups[1]);
    assert.ok(compiled.concurrency.group.includes("startsWith(github.event.comment.body, '/typechat reply')"));
});

test("trusted scripts, actions, checkouts, and artifact uploads retain their safety settings", () => {
    for (const workflow of [compiled, publisher, notifier]) {
        for (const job of Object.values(workflow.jobs)) {
            for (const step of job.steps ?? []) {
                if (step.uses) assert.match(step.uses, /^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/);
                if (step.uses?.startsWith("actions/checkout@")) {
                    assert.ok([undefined, "${{ github.sha }}"].includes(step.with.ref),
                        "Compiler-owned checkouts may use the guarded event SHA default");
                    assert.equal(step.with.repository, undefined);
                    assert.equal(step.with["persist-credentials"], false);
                }
                for (const step of [...source.jobs.prepare.steps, ...sourceSeal, ...scan.steps, ...scan["post-steps"], ...publishSteps, ...replySteps]) {
                    if (step.uses?.startsWith("actions/checkout@")) {
                        assert.equal(step.with.ref, "${{ github.sha }}");
                        assert.equal(step.with["persist-credentials"], false);
                    }
                }
                if (step.uses?.startsWith("actions/github-script@") &&
                    (workflow === notifier || step.with?.script?.includes("discussion-draft.mjs"))) {
                    assert.equal(step.with.retries, 0);
                    assert.equal(step.with["github-token"], "${{ github.token }}");
                    assert.ok(!step.with.script.includes("${{"), "Do not interpolate event data into executable JavaScript");
                }
            }
        }
    }
    const uploads = [...source.jobs.prepare.steps, ...sourceSeal, ...source["post-steps"], ...scan["post-steps"], ...publishSteps, ...replySteps]
        .filter(step => step.uses?.startsWith("actions/upload-artifact@"));
    for (const step of uploads) {
        assert.equal(step.with["if-no-files-found"], "error");
        assert.equal(step.with.overwrite, false);
    }
});

test("the candidate-file validator enforces the exact 64-KiB bound and safe JSON errors", () => {
    const validator = source["post-steps"].find(step => step.name === "Verify candidate draft file");
    const working = fs.mkdtempSync(path.join(os.tmpdir(), "typechat-candidate-validator-"));
    const file = path.join(working, "discussion-draft.json");
    try {
        function check(contents) {
            if (contents !== undefined) fs.writeFileSync(file, contents);
            return spawnSync(process.execPath, ["--eval", validator.run], { cwd: working, encoding: "utf8" });
        }
        assert.notEqual(check().status, 0);
        assert.notEqual(check("").status, 0);
        assert.equal(check(JSON.stringify("a".repeat(65534))).status, 0);
        assert.notEqual(check(JSON.stringify("a".repeat(65535))).status, 0);
        const malformed = check('{"untrusted-value":broken}');
        assert.notEqual(malformed.status, 0);
        assert.ok(malformed.stderr.includes("not valid JSON"));
        assert.ok(!malformed.stderr.includes("untrusted-value"));
    }
    finally {
        fs.rmSync(working, { recursive: true });
    }
});

const triage = parse(fs.readFileSync(new URL("issue-triage.lock.yml", directory), "utf8"));
const support = parse(fs.readFileSync(new URL("discussion-triage.lock.yml", directory), "utf8"));

function evaluateGuard(condition, github, vars) {
    return new Function("github", "vars", "format", "startsWith", `return (${condition});`)(github, vars,
        (text, ...args) => text.replace(/\{(\d+)\}/g, (_, index) => String(args[index])),
        (text, prefix) => text.startsWith(prefix));
}

test("opted-in issue triage follows community conversations without interrupting owner commands or PRs", () => {
    assert.deepEqual(triage.on, {
        issues: { types: ["opened", "edited", "reopened"] },
        issue_comment: { types: ["created", "edited", "deleted"] },
    });
    const issue = {
        repository: "microsoft/TypeChat", repository_id: "655948482", ref: "refs/heads/main", run_id: 123,
        event_name: "issues", event: { sender: { type: "User", id: 42 }, repository: { default_branch: "main" },
            issue: { number: 20, state: "open", locked: false } },
    };
    const comment = structuredClone(issue);
    comment.event_name = "issue_comment";
    comment.event.comment = { user: comment.event.sender, body: "Here is the missing information." };
    const evaluate = (condition, github, enabled = "true") =>
        evaluateGuard(condition, github, { TYPECHAT_ISSUE_TRIAGE_ENABLED: enabled });
    const group = event => evaluate(triage.concurrency.group.trim().slice(3, -2), event);
    assert.equal(triage.concurrency["cancel-in-progress"], true);
    assert.equal(group(issue), group(comment));
    const another = structuredClone(issue);
    another.event.issue.number++;
    assert.notEqual(group(issue), group(another));
    for (const job of [triage.jobs.activation, triage.jobs.prepare]) {
        assert.equal(evaluate(job.if, issue), true);
        assert.equal(evaluate(job.if, comment), true);
        assert.equal(evaluate(job.if, issue, ""), false);
        for (const change of [
            value => { value.ref = "refs/heads/untrusted"; },
            value => { value.repository_id = "1"; },
            value => { value.event.issue.state = "closed"; },
            value => { value.event.issue.locked = true; },
        ]) {
            const other = structuredClone(issue);
            change(other);
            assert.equal(evaluate(job.if, other), false);
        }
        for (const change of [
            value => { value.event.issue.pull_request = {}; },
            value => { value.event.sender.type = "Bot"; },
            value => { value.event.comment.user.id = 25374553; value.event.comment.body = "/typechat reply"; },
        ]) {
            const other = structuredClone(comment);
            change(other);
            assert.equal(evaluate(job.if, other), false);
            assert.notEqual(group(other), group(issue));
        }
        const inbox = structuredClone(comment);
        inbox.event.issue.body = "<!-- typechat-pr-review:v1:75:revision:review -->";
        inbox.event.issue.user = { type: "Bot", id: 41898282 };
        assert.equal(evaluate(job.if, inbox), false, "Human notes on a review task must not trigger issue triage");
        inbox.event.issue.user = { type: "User", id: 42 };
        assert.equal(evaluate(job.if, inbox), true, "Pasting a marker cannot hide an ordinary issue");
    }
});

test("discussion support is independently gated, follows replies even after an answer and excludes other categories", () => {
    assert.deepEqual(support.on, {
        discussion: { types: ["created", "edited", "category_changed", "answered", "unanswered"] },
        discussion_comment: { types: ["created", "edited", "deleted"] },
    });
    const enabled = { TYPECHAT_DISCUSSION_TRIAGE_ENABLED: "true" };
    const topic = {
        repository: "microsoft/TypeChat", repository_id: "655948482", ref: "refs/heads/main", run_id: 123,
        event_name: "discussion", event: { sender: { type: "User" }, repository: { default_branch: "main" },
            discussion: { number: 63, category: { slug: "q-a" }, state: "open", locked: false, answer_html_url: "marked" } },
    };
    const reply = structuredClone(topic);
    reply.event_name = "discussion_comment";
    reply.event.comment = { user: { id: 5, type: "User" }, parent_id: 123, body: "I still need help." };
    const group = event => evaluateGuard(support.concurrency.group.trim().slice(3, -2), event, enabled);
    assert.equal(support.concurrency["cancel-in-progress"], true);
    assert.equal(group(topic), group(reply));
    for (const job of [support.jobs.activation, support.jobs.prepare]) {
        const eligible = event => evaluateGuard(job.if, event, enabled);
        assert.equal(evaluateGuard(job.if, topic, { TYPECHAT_ISSUE_TRIAGE_ENABLED: "true" }), false);
        assert.equal(eligible(topic), true);
        assert.equal(eligible(reply), true);
        const general = structuredClone(topic);
        general.event.discussion.category.slug = "general";
        assert.equal(eligible(general), true);
        for (const change of [
            item => { item.ref = "refs/heads/feature"; },
            item => { item.event.discussion.category.slug = "ideas"; },
            item => { item.event.discussion.locked = true; },
            item => { item.event.discussion.state = "closed"; },
            item => { item.event.sender.type = "Bot"; },
            item => { item.event.comment.user.type = "Bot"; },
            item => { item.event.comment.user.id = 25374553; item.event.comment.body = "/typechat reply"; },
        ]) {
            const ignored = structuredClone(reply);
            change(ignored);
            assert.equal(eligible(ignored), false);
        }
    }
});

function verifyTriageControls(workflow) {
    const { activation, agent, detection, report } = workflow.jobs;
    assert.deepEqual(workflow.permissions, {});
    for (const [name, job] of Object.entries(workflow.jobs)) {
        for (const [scope, permission] of Object.entries(job.permissions ?? {})) {
            if (permission === "write") {
                assert.ok(["agent", "detection"].includes(name));
                assert.equal(scope, "copilot-requests");
            }
        }
    }
    assert.equal(activation.env.GH_AW_MAX_DAILY_AI_CREDITS, "250");
    assert.ok(agent.if.includes("daily_ai_credits_exceeded") && agent.if.includes("needs.prepare.outputs.snapshot"));
    for (const [job, id, limit] of [[agent, "agentic_execution", 50], [detection, "detection_agentic_execution", 25]]) {
        assert.ok(job.steps.find(step => step.id === id).run.includes(`GH_AW_MAX_AI_CREDITS="${limit}"`));
    }
    const allowed = new Function("needs", `return (${report.if.trim().slice(3, -2)});`);
    const needs = { agent: { result: "success" }, detection: { result: "success", outputs: {
        detection_success: "true", run_detection: "true", detection_conclusion: "success",
    } } };
    assert.equal(allowed(needs), true);
    for (const key of Object.keys(needs.detection.outputs)) {
        const missing = structuredClone(needs);
        delete missing.detection.outputs[key];
        assert.equal(allowed(missing), false);
    }
}

test("automatic triage has bounded inference, no repository writes, and requires a successful scan", () => {
    for (const workflow of [triage, support]) verifyTriageControls(workflow);
    const { agent, detection, report } = support.jobs;
    const load = agent.steps.findIndex(step => step.env?.TYPECHAT_SNAPSHOT);
    assert.ok(load >= 0 && load < agent.steps.findIndex(step => step.id === "agentic_execution"));
    const staged = detection.steps.find(step => step.id === "stage");
    assert.match(staged.with.script, /discussion-triage\.mjs/);
    const uploads = [...agent.steps, ...detection.steps].filter(step => step.with?.name?.startsWith("typechat-") &&
        step.uses.startsWith("actions/upload-artifact@"));
    const downloads = report.steps.filter(step => step.uses?.startsWith("actions/download-artifact@"));
    assert.deepEqual(uploads.map(step => step.with.name), downloads.map(step => step.with.name));
    assert.deepEqual(uploads.map(step => step.with.path), ["discussion-triage.json", "${{ runner.temp }}/typechat-triage-scan/scan.json"]);
});

test("only a separately enabled completion writer may mention the owner after checked Discussion support", () => {
    assert.deepEqual(notifier.on, { workflow_run: { workflows: [support.name], types: ["completed"] } });
    assert.deepEqual(notifier.permissions, {});
    const { verify, notify } = notifier.jobs;
    const enabled = { TYPECHAT_DISCUSSION_TRIAGE_ENABLED: "true", TYPECHAT_DISCUSSION_MENTIONS_ENABLED: "true" };
    const github = {
        repository: "microsoft/TypeChat", repository_id: "655948482", run_attempt: 1,
        event: { repository: { default_branch: "main" }, workflow_run: {
            head_repository: { id: 655948482 }, head_branch: "main", path: ".github/workflows/discussion-triage.lock.yml",
            actor: { type: "User" }, conclusion: "success", event: "discussion_comment",
        } },
    };
    assert.equal(evaluateGuard(verify.if, github, enabled), true);
    for (const key of Object.keys(enabled)) {
        assert.equal(evaluateGuard(verify.if, github, { ...enabled, [key]: undefined }), false);
    }
    for (const [key, value] of Object.entries({
        head_repository: { id: 1 }, head_branch: "feature", actor: { type: "Bot" },
        conclusion: "cancelled", event: "issues", path: ".github/workflows/issue-triage.lock.yml",
    })) {
        const other = structuredClone(github);
        other.event.workflow_run[key] = value;
        assert.equal(evaluateGuard(verify.if, other, enabled), false);
    }
    const exported = support.jobs.report.steps.find(step => step.name === "Export checked support notification");
    assert.match(exported.if, /steps\.checked\.outputs\.notify == 'true'/);
    assert.equal(exported.with.overwrite, false);
    assert.deepEqual(verify.permissions, { contents: "read", actions: "read" });
    const download = verify.steps.find(step => step.uses.startsWith("actions/download-artifact@"));
    assert.equal(download.with["artifact-ids"], "${{ steps.source.outputs.artifact }}");
    assert.equal(notify.needs, "verify");
    assert.deepEqual(notify.permissions, { contents: "read", actions: "read", discussions: "write" });
    assert.equal(notify.concurrency["cancel-in-progress"], false);
    assert.ok(notify.concurrency.group.includes("needs.verify.outputs.discussion"));
    const intent = notify.steps.findIndex(step => step.id === "intent");
    assert.ok(intent > notify.steps.findIndex(step => step.id === "check"));
    assert.equal(notify.steps[intent].with.overwrite, false);
    assert.equal(notify.steps.at(-1).env.TYPECHAT_SUPPORT_INTENT_ID, "${{ steps.intent.outputs.artifact-id }}");
});

test("CI covers helper changes and compiles the agent workflows with the pinned runtime", () => {
    for (const event of ["push", "pull_request"]) {
        assert.ok(checks.on[event].paths.includes("tools/**"));
        assert.ok(checks.on[event].paths.includes(".github/workflows/**"));
    }
    const compile = checks.jobs.compile.steps.find(step => step.name === "Validate and compile agent workflows");
    assert.match(compile.run, /gh aw compile backlog-assessment discussion-draft issue-triage discussion-triage pr-triage ci-triage issue-implementation --strict --no-check-update --no-logo/);
    assert.match(compile.run, /--action-tag 32ecafbc061c9af57e9361942099e381102ae304/);
});
