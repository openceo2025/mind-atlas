#!/usr/bin/env node
// Local agent runtime contract checks.
//
// Runs entirely against the durable journal, the pure normalization helpers and
// fake providers. No paid provider call and no installed CLI is required, so
// this is safe as a routine gate.
//
// Usage: npm run verify:agent-runtime

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudePlanUsage, parseClaudePlanUsage } from "./agent-runtime/claude-plan-usage.mjs";
import { SpaceStore } from "./agent-runtime/spaces.mjs";

import { accountAtlasInjection, estimateTokens, remainingContext } from "../src/agentRuntime/contextAccounting.ts";
import { createRunViewModel, reduceRunEvent } from "../src/agentRuntime/eventReducer.ts";
import { isSafeHref, parseMarkdown, parseUnifiedDiff, summarizeDiff } from "../src/agentRuntime/markdown.ts";
import { sanitizeNotebookForExport } from "../src/notebookExport.ts";
import {
  compareModelRecency,
  createModelCatalog,
  defaultEffortForModel,
  effortsForModel,
  collectClaudeModelObservations,
  extractClaudeSubscriptionModels,
  mergeClaudeModelObservations,
  modelDisplayName,
  newestClaudeModelPerFamily,
} from "./model-catalog.mjs";
import { AtlasToolService } from "./agent-runtime/atlas-tool-service.mjs";
import { AtlasLink, createAtlasLinkRoutes } from "./agent-runtime/atlas-link.mjs";
import { OWNER_DATA_API, isOwnerDataRequest, isolateBrowser } from "./verify-isolation.mjs";
import { createClaudeLoginRelay } from "./agent-runtime/claude-login-relay.mjs";
import { ATLAS_WRITE_TOOL_NAMES } from "./agent-runtime/atlas-write-tools.mjs";
import { EvidenceStore, planEvidenceTransport, renderEvidenceReferenceBlock } from "./agent-runtime/evidence-store.mjs";
import { checkAgentWorkspace } from "./agent-runtime/workspace-policy.mjs";
import { createAgentRuntimeRoutes } from "./agent-runtime/bridge-routes.mjs";
import { HandoffCoordinator } from "./agent-runtime/handoff-coordinator.mjs";
import { appendClaudeDefaultWebToolArgs, CLAUDE_DEFAULT_WEB_TOOLS } from "./agent-runtime/claude-cli-policy.mjs";
import {
  buildClaudeLoginPowerShellScript,
  createClaudeAuthRecovery,
  isClaudeOAuthAuthenticationError,
} from "./agent-runtime/claude-auth-recovery.mjs";
import { claudeApprovalChanges, formatClaudePlanLimitError, isRejectedClaudePlanAllowance } from "./agent-runtime/claude-adapter.mjs";
import { approvalChanges, CodexAdapter, codexMcpConfig, codexReasoningSummary } from "./agent-runtime/codex-adapter.mjs";
import { acceptedReturnUrl, readOpenCeoReturn, returnUrlFromSearch } from "../src/openceoReturn.ts";
import { AgentRunStore } from "./agent-runtime/run-journal.mjs";
import { AgentRuntimeManager } from "./agent-runtime/runtime-manager.mjs";
import {
  createMissionWorktree,
  createRunCheckpoint,
  inspectGitWorkspace,
  removeMissionWorktree,
  revertRunCheckpoint,
  runGit,
} from "./agent-runtime/git-workspace.mjs";
import { boundText, canTransition, redactText, redactValue, reduceCapabilities } from "./agent-runtime/types.mjs";

let failures = 0;
let checks = 0;

function check(name, condition, detail) {
  checks += 1;
  if (condition) {
    console.log(`  ok   ${name}`);
    return;
  }
  failures += 1;
  console.error(`  FAIL ${name}${detail ? ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 400)}` : ""}`);
}

function section(title) {
  console.log(`\n${title}`);
}

async function main() {
  const workDir = await mkdtemp(join(tmpdir(), "mind-atlas-agent-runtime-"));
  try {
    await verifyRedaction();
    await verifyTransitions();
    await verifyCapabilityReduction();
    await verifyClaudeWebToolPolicy();
    await verifyClaudePlanLimitNormalization();
    await verifyClaudeAuthRecovery(workDir);
    await verifyClaudeApprovalRoundTrip(workDir);
    await verifyClaudeAutoModeUnchecked(workDir);
    await verifyClaudeBackgroundHold(workDir);
    await verifyClaudeLongInstructions(workDir);
    await verifyJournal(workDir);
    await verifyIdempotencyAndBounds(workDir);
    await verifyClaudePlanUsage();
    await verifyAtlasLatest(workDir);
    await verifyUiTestIsolation();
    await verifySpaces(workDir);
    await verifyRecovery(workDir);
    await verifyFakeProviderRun(workDir);
    await verifyOwnershipAndHandoff(workDir);
    await verifyAtlasTools();
    await verifyAtlasLink(workDir);
    await verifyClaudeLoginRelay();
    await verifyExtraMcpServers();
    await verifyCodexThreadArchive();
    await verifyContextAccounting();
    await verifyMarkdownSafety();
    await verifyEvidence(workDir);
    await verifyWorkspacePolicy(workDir);
    await verifyWorkspaceGitLifecycle(workDir);
    await verifyAgentWorkspaceReducer();
    await verifyBindingPersistence();
    await verifyModelCatalog();
    await verifyModeSafety();
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }

  console.log(`\n${failures ? "FAILED" : "PASSED"}: ${checks - failures}/${checks} agent runtime checks`);
  process.exit(failures ? 1 : 0);
}

async function verifyClaudeWebToolPolicy() {
  section("Claude default web tools");
  const args = ["-p", "--permission-mode", "plan"];
  const returned = appendClaudeDefaultWebToolArgs(args);
  check("the policy mutates and returns the same CLI argument list", returned === args);
  check(
    "WebSearch and WebFetch are explicitly allowed",
    args.includes("--allowedTools") && args.includes("WebSearch,WebFetch"),
    args,
  );
  check("the permission mode remains independently selectable", args.includes("plan"), args);
  appendClaudeDefaultWebToolArgs(args);
  check("the fixed web policy is idempotent", args.filter((value) => value === "--allowedTools").length === 1, args);
  check(
    "the policy grants only the two read-only web tools",
    JSON.stringify(CLAUDE_DEFAULT_WEB_TOOLS) === JSON.stringify(["WebSearch", "WebFetch"]),
    CLAUDE_DEFAULT_WEB_TOOLS,
  );
}

async function verifyClaudePlanLimitNormalization() {
  section("Claude plan limit normalization");
  check("allowed warning does not block a Claude subscription run", !isRejectedClaudePlanAllowance({ status: "allowed_warning", utilization: 0.99 }));
  check("provider rejected allowance is terminal", isRejectedClaudePlanAllowance({ status: "rejected" }));
  const message = formatClaudePlanLimitError({ status: "rejected", resetsAt: 1_786_197_600 });
  check("quota failure names the Pro allowance", message.includes("Claude Code Pro usage limit reached"), message);
  check("quota failure preserves the provider reset time", message.includes("Reset at:"), message);
}

async function verifyClaudeAuthRecovery(baseRoot) {
  section("Claude Code Pro OAuth recovery");
  const oauthError = "Failed to authenticate. API Error: 401 OAuth access token has been revoked.";
  check("revoked OAuth errors are recognized", isClaudeOAuthAuthenticationError(oauthError));
  check("ordinary Claude failures do not trigger login", !isClaudeOAuthAuthenticationError("Claude Code exited with 1"));

  const script = buildClaudeLoginPowerShellScript({ command: "C:\\Tools\\claude.exe", args: ["auth", "login"] });
  check("the recovery window runs claude auth login", script.includes("'auth' 'login'"), script);
  check("the recovery window says the original request will retry", script.includes("retry automatically"), script);

  let loginWindows = 0;
  let spawnedCommand = "";
  let spawnedArgs = [];
  let credentialStamp = "before";
  const recover = createClaudeAuthRecovery({
    platform: "win32",
    buildCommand: (args) => ({ command: "claude.exe", args }),
    readCredentialStamp: () => credentialStamp,
    spawnProcess: (command, args) => {
      loginWindows += 1;
      spawnedCommand = command;
      spawnedArgs = args;
      const child = new EventEmitter();
      // A real login rewrites the stored credential.
      credentialStamp = "after";
      setTimeout(() => child.emit("close", 0), 10);
      return child;
    },
  });
  const [firstLogin, secondLogin] = await Promise.all([recover({ workspace: baseRoot }), recover({ workspace: baseRoot })]);
  check("concurrent failures share one login window", loginWindows === 1 && firstLogin.ok && secondLogin.ok, { loginWindows, firstLogin, secondLogin });

  // `detached: true` on Windows gives the child NO console, so `claude auth
  // login` had nowhere to prompt and exited instantly. Only `cmd /c start`
  // creates a real console window.
  check("the Windows login window is created with cmd start", /cmd/i.test(spawnedCommand) && spawnedArgs.includes("start"), { spawnedCommand, spawnedArgs });
  check("the launcher waits for the login window to close", spawnedArgs.includes("/wait"), spawnedArgs);

  // A clean exit code is not proof of a login: the window can close without the
  // user completing the browser flow. Retrying then hits the same 401.
  {
    let stamp = "unchanged";
    const recoverNoLogin = createClaudeAuthRecovery({
      platform: "win32",
      buildCommand: (args) => ({ command: "claude.exe", args }),
      readCredentialStamp: () => stamp,
      spawnProcess: () => {
        const child = new EventEmitter();
        setTimeout(() => child.emit("close", 0), 10);
        return child;
      },
    });
    const cancelled = await recoverNoLogin({ workspace: baseRoot });
    check("exit 0 without a new credential is not a success", cancelled.ok === false, cancelled);
    check("the failure tells the user what to run", /claude auth login/.test(cancelled.detail ?? ""), cancelled.detail);
  }

  const markerPath = join(baseRoot, "fake-claude-authenticated.marker");
  const fakeClaudePath = join(baseRoot, "fake-claude-auth.mjs");
  await writeFile(fakeClaudePath, `
import { existsSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("2.1.999");
  process.exit(0);
}
if (args.includes("--help")) {
  console.log("fake claude help");
  process.exit(0);
}
process.stdin.resume();
let handled = false;
process.stdin.on("data", () => {
  if (handled) return;
  handled = true;
  if (!existsSync(${JSON.stringify(markerPath)})) {
    console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: ${JSON.stringify(oauthError)} }));
    setTimeout(() => process.exit(1), 0);
    return;
  }
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "session-auth-recovered", model: "claude-test", tools: [], mcp_servers: [], skills: [], agents: [] }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "session-auth-recovered", result: "recovered answer", usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { "claude-test": { contextWindow: 1000 } } }));
  setTimeout(() => process.exit(0), 0);
});
`, "utf8");

  let reauthenticationCalls = 0;
  const store = new AgentRunStore({ baseDir: join(baseRoot, "auth-recovery-runtime") });
  const manager = new AgentRuntimeManager({
    store,
    claudeRoutePreference: "stream-json",
    claude: {
      enabled: true,
      workspace: baseRoot,
      buildCommand: (args) => ({ command: process.execPath, args: [fakeClaudePath, ...args] }),
      buildEnv: () => process.env,
      reauthenticate: async () => {
        reauthenticationCalls += 1;
        await writeFile(markerPath, "authenticated\n", "utf8");
        return { ok: true, detail: "fake login completed" };
      },
    },
  });
  await manager.init();
  const started = await manager.startRun({
    provider: "claude",
    workspace: baseRoot,
    prompt: "preserve this request",
    sessionMode: "new",
    claudeSettings: { authMode: "subscription", permissionMode: "plan" },
  });
  await waitFor(async () => (await store.readManifest(started.manifest.runId))?.status === "completed", 5000);
  const completed = await manager.describeRun(started.manifest.runId);
  const events = await store.readEvents(started.manifest.runId, 0);
  check("the same run completes after automatic login", completed.final?.text === "recovered answer", completed.final);
  check("automatic login is attempted only once", reauthenticationCalls === 1, reauthenticationCalls);
  check(
    "the journal exposes login and retry progress",
    events.some((event) => event.code === "claude_auth_login_started")
      && events.some((event) => event.code === "claude_auth_login_completed"),
    events.map((event) => event.code).filter(Boolean),
  );
  manager.close();
}

/**
 * An employee's brief passed 32,767 characters, Windows' limit for a command
 * line, and the run failed to start with spawn ENAMETOOLONG (2026-11-15).
 * The instructions now go in a file Claude reads; the command line stays short.
 */
async function verifyClaudeLongInstructions(baseRoot) {
  section("Claude instructions longer than a Windows command line");
  const fakeClaudePath = join(baseRoot, "fake-claude-instructions.mjs");
  await writeFile(fakeClaudePath, `
import { existsSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const at = args.indexOf("--append-system-prompt-file");
const file = at >= 0 ? args[at + 1] : "";
const text = file && existsSync(file) ? readFileSync(file, "utf8") : "";
const answer = JSON.stringify({
  inline: args.includes("--append-system-prompt"),
  file,
  length: text.length,
  tail: text.slice(-12),
  argChars: args.join(" ").length,
});
process.stdin.resume();
process.stdin.once("data", () => {
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "session-long", model: "claude-test", tools: [], mcp_servers: [], skills: [], agents: [] }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "session-long", result: answer, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { "claude-test": { contextWindow: 1000 } } }));
  setTimeout(() => process.exit(0), 0);
});
`, "utf8");
  const store = new AgentRunStore({ baseDir: join(baseRoot, "claude-long-instructions-runtime") });
  const manager = new AgentRuntimeManager({
    store,
    claudeRoutePreference: "stream-json",
    claude: {
      enabled: true,
      workspace: baseRoot,
      buildCommand: (args) => ({ command: process.execPath, args: [fakeClaudePath, ...args] }),
      buildEnv: () => process.env,
    },
  });
  await manager.init();
  // Japanese, as a brief is: 45,000 characters, past 32,767 either way.
  const instructions = `${"仕事の状態と記憶。".repeat(5000)}END-OF-BRIEF`;
  const started = await manager.startRun({
    provider: "claude",
    workspace: baseRoot,
    prompt: "start with a long brief",
    instructions,
    sessionMode: "new",
    claudeSettings: { authMode: "subscription", permissionMode: "plan" },
  });
  await waitFor(async () => {
    const status = (await store.readManifest(started.manifest.runId))?.status;
    return status === "completed" || status === "failed";
  }, 5000);
  const final = await manager.describeRun(started.manifest.runId);
  let seen = {};
  try { seen = JSON.parse(final.final?.text ?? "{}"); } catch {}
  check("a run with a 45,000-character brief starts and completes", final.manifest?.status === "completed" || final.final?.status === "completed", final.final);
  check("the brief is not on the command line", seen.inline === false && seen.argChars < 4000, seen);
  check("Claude reads the whole brief from a file", seen.length === instructions.length && seen.tail === "END-OF-BRIEF", seen);
  check("the instructions file is removed when the run ends", Boolean(seen.file) && !existsSync(seen.file), seen.file);

  const cut = await manager.startRun({
    provider: "claude",
    workspace: baseRoot,
    prompt: "start with a cut brief",
    instructions: boundText(instructions, 1000),
    instructionsCut: instructions.length,
    sessionMode: "new",
    claudeSettings: { authMode: "subscription", permissionMode: "plan" },
  });
  await waitFor(async () => (await store.readManifest(cut.manifest.runId))?.status === "completed", 5000);
  const cutEvents = await store.readEvents(cut.manifest.runId, 0);
  check(
    "a brief the bridge cut is said so in the run's journal",
    cutEvents.some((event) => event.code === "instructions_truncated" && String(event.message).includes(String(instructions.length))),
    cutEvents.map((event) => event.code).filter(Boolean),
  );

  // A start that fails at once (as ENAMETOOLONG does) still ends the run.
  const brokenManager = new AgentRuntimeManager({
    store,
    claudeRoutePreference: "stream-json",
    claude: {
      enabled: true,
      workspace: baseRoot,
      // Node refuses this argument before any process exists, on every OS.
      // Only the run itself: the version probe still answers.
      buildCommand: (args) => ({
        command: process.execPath,
        args: args.includes("--input-format") ? [fakeClaudePath, "bad\u0000argument", ...args] : [fakeClaudePath, ...args],
      }),
      buildEnv: () => process.env,
    },
  });
  await brokenManager.init();
  const broken = await brokenManager.startRun({
    provider: "claude",
    workspace: baseRoot,
    prompt: "cannot start",
    instructions: "short",
    sessionMode: "new",
    claudeSettings: { authMode: "subscription", permissionMode: "plan" },
  });
  await waitFor(async () => (await store.readManifest(broken.manifest.runId))?.status === "failed", 5000);
  const brokenEvents = await store.readEvents(broken.manifest.runId, 0);
  check(
    "a process that cannot start ends the run as failed, with why",
    brokenEvents.some((event) => event.code === "start_failed"),
    brokenEvents.map((event) => `${event.kind}:${event.code ?? event.status ?? ""}`),
  );
  manager.close();
  brokenManager.close();
}

async function verifyClaudeApprovalRoundTrip(baseRoot) {
  section("Claude approval round trip");
  const fakeClaudePath = join(baseRoot, "fake-claude-approval.mjs");
  const responsePath = join(baseRoot, "claude-approval-response.json");
  await writeFile(fakeClaudePath, `
import { writeFileSync } from "node:fs";
let buffer = "";
let stage = 0;
const requestId = "approval-test-1";
const input = { file_path: "approval-probe.txt", content: "approved" };
const expectedDecision = process.env.FAKE_APPROVAL_DECISION ?? "allow";
process.stdin.resume();
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split(/\\r?\\n/);
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    if (stage === 0 && frame.type === "user") {
      stage = 1;
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "session-approval", model: "claude-test", tools: ["Write"], mcp_servers: [], skills: [], agents: [] }));
      console.log(JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: "Write", input, description: "Write approval probe", tool_use_id: "tool-approval-1" } }));
      continue;
    }
    if (stage === 1 && frame.type === "control_response") {
      stage = 2;
      const response = frame.response?.response ?? {};
      writeFileSync(${JSON.stringify(responsePath)}, JSON.stringify(response));
      const validAllow = response.behavior === "allow" && JSON.stringify(response.updatedInput) === JSON.stringify(input);
      const validDeny = response.behavior === "deny" && String(response.message ?? "").includes("Denied");
      if ((expectedDecision === "allow" && !validAllow) || (expectedDecision === "deny" && !validDeny)) {
        console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "approval response was malformed" }));
        setTimeout(() => process.exit(1), 0);
        return;
      }
      const answer = expectedDecision === "deny" ? "denied answer" : "approved answer";
      console.log(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-approval-1", content: expectedDecision === "deny" ? "Denied by user" : "Write completed", is_error: expectedDecision === "deny" }] } }));
      console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: answer }] } }));
      console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "session-approval", result: answer, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { "claude-test": { contextWindow: 1000 } } }));
      setTimeout(() => process.exit(0), 0);
    }
  }
});
`, "utf8");

  const store = new AgentRunStore({ baseDir: join(baseRoot, "claude-approval-runtime") });
  const manager = new AgentRuntimeManager({
    store,
    claudeRoutePreference: "stream-json",
    claude: {
      enabled: true,
      workspace: baseRoot,
      buildCommand: (args) => ({ command: process.execPath, args: [fakeClaudePath, ...args] }),
      buildEnv: () => process.env,
    },
  });
  await manager.init();
  const started = await manager.startRun({
    provider: "claude",
    workspace: baseRoot,
    prompt: "wait for approval",
    sessionMode: "new",
    claudeSettings: { authMode: "subscription", permissionMode: "default" },
  });
  await waitFor(async () => (await store.readManifest(started.manifest.runId))?.status === "waiting_for_approval", 5000);
  const waitingEvents = await store.readEvents(started.manifest.runId, 0);
  const request = waitingEvents.find((event) => event.kind === "approval_requested");
  check(
    "Claude approval becomes a durable waiting event",
    request?.requestId === "approval-test-1" && request?.toolName === "Write" && request?.category === "file",
    request,
  );
  const response = await manager.resolveApproval(started.manifest.runId, "approval-test-1", "allow");
  check("Claude approval response reaches the provider", response.ok === true && existsSync(responsePath), response);
  await waitFor(async () => (await store.readManifest(started.manifest.runId))?.status === "completed", 5000);
  const final = await manager.describeRun(started.manifest.runId);
  const events = await store.readEvents(started.manifest.runId, 0);
  check("the provider resumes after approval", final.final?.text === "approved answer", final.final);
  check("the journal records the approval decision", events.some((event) => event.kind === "approval_resolved" && event.decision === "allow"), events);
  manager.close();

  const denyStore = new AgentRunStore({ baseDir: join(baseRoot, "claude-deny-runtime") });
  const denyManager = new AgentRuntimeManager({
    store: denyStore,
    claudeRoutePreference: "stream-json",
    claude: {
      enabled: true,
      workspace: baseRoot,
      buildCommand: (args) => ({ command: process.execPath, args: [fakeClaudePath, ...args] }),
      buildEnv: () => ({ ...process.env, FAKE_APPROVAL_DECISION: "deny" }),
    },
  });
  await denyManager.init();
  const deniedRun = await denyManager.startRun({
    provider: "claude",
    workspace: baseRoot,
    prompt: "wait for denial",
    sessionMode: "new",
    claudeSettings: { authMode: "subscription", permissionMode: "default" },
  });
  await waitFor(async () => (await denyStore.readManifest(deniedRun.manifest.runId))?.status === "waiting_for_approval", 5000);
  const denied = await denyManager.resolveApproval(deniedRun.manifest.runId, "approval-test-1", "deny");
  await waitFor(async () => (await denyStore.readManifest(deniedRun.manifest.runId))?.status === "completed", 5000);
  const deniedEvents = await denyStore.readEvents(deniedRun.manifest.runId, 0);
  check("Claude denial reaches the provider", denied.ok === true, denied);
  check("the journal records the denial decision", deniedEvents.some((event) => event.kind === "approval_resolved" && event.decision === "deny"), deniedEvents);
  denyManager.close();
}

async function verifyClaudeAutoModeUnchecked(baseRoot) {
  section("Claude auto mode that cannot check an action");
  const fakeClaudePath = join(baseRoot, "fake-claude-auto-unchecked.mjs");
  const framesPath = join(baseRoot, "claude-auto-unchecked-frames.json");
  await writeFile(fakeClaudePath, `
import { writeFileSync } from "node:fs";
let buffer = "";
const frames = [];
const scenario = process.env.FAKE_UNCHECKED ?? "ask";
process.stdin.resume();
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split(/\\r?\\n/);
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    frames.push(frame);
    writeFileSync(${JSON.stringify(framesPath)} + "." + scenario, JSON.stringify(frames));
    if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
      console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { claude_code_version: "2.1.341" } } }));
      continue;
    }
    if (frame.type === "user") {
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "session-unchecked", model: "claude-test", tools: ["Bash"], mcp_servers: [], skills: [], agents: [], permissionMode: "auto" }));
      if (scenario === "ask") {
        console.log(JSON.stringify({ type: "control_request", request_id: "unchecked-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "npm test" }, tool_use_id: "tool-unchecked-1", auto_mode_unchecked: true } }));
      } else {
        console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "I could not run the tests." }] } }));
        console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, session_id: "session-unchecked", result: "I could not run the tests.", permission_denials: [{ tool_name: "Bash", tool_use_id: "tool-unchecked-2", tool_input: { command: "npm test" }, auto_mode_unchecked: "no_verdict" }], usage: { input_tokens: 1, output_tokens: 1 } }));
        setTimeout(() => process.exit(1), 0);
      }
      continue;
    }
    if (frame.type === "control_response") {
      console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "tests ran" }] } }));
      console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "session-unchecked", result: "tests ran", usage: { input_tokens: 1, output_tokens: 1 } }));
      setTimeout(() => process.exit(0), 0);
    }
  }
});
`, "utf8");

  const runWith = async (name, env, claudeSettings) => {
    const store = new AgentRunStore({ baseDir: join(baseRoot, `claude-unchecked-${name}`) });
    const manager = new AgentRuntimeManager({
      store,
      claudeRoutePreference: "stream-json",
      claude: {
        enabled: true,
        workspace: baseRoot,
        buildCommand: (args) => ({ command: process.execPath, args: [fakeClaudePath, ...args] }),
        buildEnv: () => ({ ...process.env, ...env }),
      },
    });
    await manager.init();
    const started = await manager.startRun({ provider: "claude", workspace: baseRoot, prompt: "run the tests", sessionMode: "new", claudeSettings });
    return { store, manager, runId: started.manifest.runId };
  };
  const readFrames = async (scenario) => JSON.parse(await readFile(`${framesPath}.${scenario}`, "utf8"));

  // Asked for: initialize first, then the unchecked call waits for a person.
  const asked = await runWith("ask", { FAKE_UNCHECKED: "ask" }, { authMode: "api", permissionMode: "auto", askWhenAutoModeCannotCheck: "true" });
  await waitFor(async () => (await asked.store.readManifest(asked.runId))?.status === "waiting_for_approval", 5000);
  const askFrames = await readFrames("ask");
  check(
    "an auto mode run that has someone to ask sends initialize with askWhenAutoModeCannotCheck before the prompt",
    askFrames[0]?.type === "control_request" && askFrames[0]?.request?.subtype === "initialize" && askFrames[0]?.request?.askWhenAutoModeCannotCheck === true && askFrames[1]?.type === "user",
    askFrames,
  );
  const askEvents = await asked.store.readEvents(asked.runId, 0);
  const unchecked = askEvents.find((event) => event.kind === "approval_requested");
  check(
    "an action auto mode could not check becomes an approval marked autoModeUnchecked",
    unchecked?.requestId === "unchecked-1" && unchecked?.autoModeUnchecked === true && unchecked?.command === "npm test" && /could not check/.test(unchecked?.reason ?? ""),
    unchecked,
  );
  check("the initialize answer is not reported as an unmapped event", !askEvents.some((event) => /unmapped claude event type control_response/.test(JSON.stringify(event))), askEvents);
  await asked.manager.resolveApproval(asked.runId, "unchecked-1", "allow");
  await waitFor(async () => (await asked.store.readManifest(asked.runId))?.status === "completed", 5000);
  check("the run goes on once the unchecked action is allowed", (await asked.manager.describeRun(asked.runId)).final?.text === "tests ran");
  asked.manager.close();

  // Not asked for (default mode, or nobody to ask): no initialize at all.
  const manual = await runWith("plain", { FAKE_UNCHECKED: "plain" }, { authMode: "api", permissionMode: "default", askWhenAutoModeCannotCheck: "true" });
  await waitFor(async () => (await manual.store.readManifest(manual.runId))?.status === "failed", 5000);
  const plainFrames = await readFrames("plain");
  check("a run outside auto mode sends no initialize", plainFrames[0]?.type === "user" && !plainFrames.some((frame) => frame.type === "control_request"), plainFrames);

  // Refused anyway (the check gave no verdict): the failure says why.
  const plainEvents = await manual.store.readEvents(manual.runId, 0);
  const manifest = await manual.store.readManifest(manual.runId);
  const described = await manual.manager.describeRun(manual.runId);
  const failure = String(described.final?.error ?? manifest?.error ?? "");
  check(
    "a run auto mode refused unchecked fails naming the cause, not Claude's last words",
    /auto mode could not check 1 action\(s\) and refused them \(Bash; no_verdict\)/.test(failure) && !/I could not run the tests/.test(failure),
    { failure, described: described.final },
  );
  const warning = plainEvents.find((event) => event.kind === "warning" && event.code === "claude_auto_mode_unchecked");
  check(
    "the refused actions are recorded as a warning with tool, reason and command",
    warning?.denials?.[0]?.toolName === "Bash" && warning?.denials?.[0]?.reason === "no_verdict" && warning?.denials?.[0]?.command === "npm test",
    warning,
  );
  manual.manager.close();
}

async function verifyClaudeBackgroundHold(baseRoot) {
  section("Claude background work keeps the run open");
  const fakeClaudePath = join(baseRoot, "fake-claude-background.mjs");
  await writeFile(fakeClaudePath, `
const scenario = process.env.FAKE_BACKGROUND ?? "wakes";
const say = (frame) => console.log(JSON.stringify(frame));
let buffer = "";
let started = false;
process.stdin.resume();
process.stdin.on("end", () => setTimeout(() => process.exit(0), 0));
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  const lines = buffer.split(/\\r?\\n/);
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim() || started) continue;
    if (JSON.parse(line).type !== "user") continue;
    started = true;
    say({ type: "system", subtype: "init", session_id: "session-bg", model: "claude-test", tools: ["Bash"], mcp_servers: [], skills: [], agents: [] });
    say({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg-1", task_type: "local_bash", description: "render the images" }, { task_id: "watch", task_type: "monitor", description: "watcher", ambient: true }] });
    say({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "started" }] } });
    say({ type: "result", subtype: "success", is_error: false, session_id: "session-bg", result: "started", num_turns: 2, duration_ms: 10, total_cost_usd: 0.09, usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 1000, output_tokens: 20 } });
    setTimeout(() => {
      say({ type: "system", subtype: "task_notification", task_id: "bg-1", status: "completed" });
      say({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "watch", task_type: "monitor", description: "watcher", ambient: true }] });
      if (scenario !== "wakes") return;
      say({ type: "system", subtype: "init", session_id: "session-bg", model: "claude-test", tools: ["Bash"], mcp_servers: [], skills: [], agents: [] });
      say({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "the images are ready" }] } });
      say({ type: "result", subtype: "success", is_error: false, session_id: "session-bg", result: "the images are ready", num_turns: 1, duration_ms: 5, total_cost_usd: 0.1, usage: { input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 4 } });
    }, 400);
  }
});
`, "utf8");

  const runWith = async (name, env, claudeSettings, timing = {}) => {
    const store = new AgentRunStore({ baseDir: join(baseRoot, `claude-background-${name}`) });
    const manager = new AgentRuntimeManager({
      store,
      claudeRoutePreference: "stream-json",
      claude: {
        enabled: true,
        workspace: baseRoot,
        buildCommand: (args) => ({ command: process.execPath, args: [fakeClaudePath, ...args] }),
        buildEnv: () => ({ ...process.env, ...env }),
        ...timing,
      },
    });
    await manager.init();
    const started = await manager.startRun({ provider: "claude", workspace: baseRoot, prompt: "render and publish", sessionMode: "new", claudeSettings });
    return { store, manager, runId: started.manifest.runId };
  };

  // Asked to wait: the first result does not end the run; the second does.
  const held = await runWith("wakes", { FAKE_BACKGROUND: "wakes" }, { authMode: "api", permissionMode: "auto", waitForBackground: "true" });
  await waitFor(async () => (await held.store.readEvents(held.runId, 0)).some((event) => event.kind === "warning" && event.code === "claude_waiting_for_background"), 5000);
  const heldStatus = (await held.store.readManifest(held.runId))?.status;
  check("a turn that ends with background work live leaves the run running", heldStatus === "running", heldStatus);
  const waiting = (await held.store.readEvents(held.runId, 0)).find((event) => event.code === "claude_waiting_for_background");
  check("the wait names the live, non-ambient background tasks", JSON.stringify(waiting?.tasks) === JSON.stringify(["render the images"]), waiting);
  await waitFor(async () => (await held.store.readManifest(held.runId))?.status === "completed", 5000);
  const heldFinal = await held.manager.describeRun(held.runId);
  check("the turn Claude starts when the work finishes is part of the run", heldFinal.final?.text === "the images are ready", heldFinal.final);
  const usages = (await held.store.readEvents(held.runId, 0)).filter((event) => event.kind === "usage_updated" && event.usage?.scope === "provider_session");
  const last = usages.at(-1)?.usage ?? {};
  check(
    "the run's usage is the sum of its turns, and its cost the process's",
    last.inputTokens === 11 && last.cachedInputTokens === 102 && last.cacheWriteInputTokens === 1003 && last.outputTokens === 24 && last.numTurns === 3 && last.costUsd === 0.1,
    last,
  );
  held.manager.close();

  // Not asked to wait (a conversation): the run ends with the first result.
  const plain = await runWith("plain", { FAKE_BACKGROUND: "wakes" }, { authMode: "api", permissionMode: "default" });
  await waitFor(async () => (await plain.store.readManifest(plain.runId))?.status === "completed", 5000);
  const plainFinal = await plain.manager.describeRun(plain.runId);
  check("a run not asked to wait ends with the first result", plainFinal.final?.text === "started", plainFinal.final);
  plain.manager.close();

  // The work ended but no turn followed: the run ends as it was, soon after.
  const quiet = await runWith("quiet", { FAKE_BACKGROUND: "quiet" }, { authMode: "api", permissionMode: "auto", waitForBackground: "true" }, { backgroundSettleMs: 200 });
  await waitFor(async () => (await quiet.store.readManifest(quiet.runId))?.status === "completed", 5000);
  const quietFinal = await quiet.manager.describeRun(quiet.runId);
  check("with no turn after the background work, the held result ends the run", quietFinal.final?.text === "started", quietFinal.final);
  quiet.manager.close();

  // Waited the longest hold: the run ends with what it had.
  const capped = await runWith("capped", { FAKE_BACKGROUND: "quiet" }, { authMode: "api", permissionMode: "auto", waitForBackground: "true" }, { backgroundHoldMs: 150, backgroundSettleMs: 60_000 });
  await waitFor(async () => (await capped.store.readManifest(capped.runId))?.status === "completed", 5000);
  const cappedEvents = await capped.store.readEvents(capped.runId, 0);
  check("a hold ends after the longest wait, saying so", cappedEvents.some((event) => event.code === "claude_background_hold_ended"), cappedEvents.map((event) => event.code ?? event.kind));
  capped.manager.close();
}

async function verifyRedaction() {
  section("Redaction");
  check("redacts OpenAI style keys", redactText("token sk-abcdefghijklmnopqrstuvwx here") === "token [redacted] here", redactText("token sk-abcdefghijklmnopqrstuvwx here"));
  check("redacts assignment secrets", /ANTHROPIC_API_KEY=\[redacted\]/.test(redactText("ANTHROPIC_API_KEY=super-secret-value-1234")), redactText("ANTHROPIC_API_KEY=super-secret-value-1234"));
  check("redacts authorization headers", /authorization: \[redacted\]/i.test(redactText("authorization: Bearer abc.def.ghi")), redactText("authorization: Bearer abc.def.ghi"));
  const nested = redactValue({ env: { SECRET: "x" }, note: "DATABASE_URL=postgres://u:p@h/db", nested: [{ headers: { a: 1 } }] });
  check("redacts env objects", nested.env === "[redacted]", nested);
  check("redacts nested headers", nested.nested[0].headers === "[redacted]", nested);
  check("redacts connection strings", /DATABASE_URL=\[redacted\]/.test(nested.note), nested.note);
  check("keeps ordinary text intact", redactValue({ text: "npm run build" }).text === "npm run build");
  const bounded = boundText("x".repeat(100), 10);
  check("bounds long text with an explicit marker", bounded.startsWith("xxxxxxxxxx") && bounded.includes("truncated"), bounded);
}

async function verifyTransitions() {
  section("Run state machine");
  check("running -> waiting_for_approval allowed", canTransition("running", "waiting_for_approval"));
  check("waiting_for_approval -> running allowed", canTransition("waiting_for_approval", "running"));
  check("completed -> running rejected", !canTransition("completed", "running"));
  check("native_owned -> running rejected", !canTransition("native_owned", "running"));
  check("native_owned -> reconciliation_required allowed", canTransition("native_owned", "reconciliation_required"));
  check("transferring -> native_owned allowed", canTransition("transferring", "native_owned"));
  check("transferring can settle back to running", canTransition("transferring", "running"));
  check("interrupted -> completed rejected", !canTransition("interrupted", "completed"));
}

async function verifyCapabilityReduction() {
  section("Capability reduction");
  const reduced = reduceCapabilities({
    provider: "claude",
    supports: { streaming: true, steer: undefined, browser: false },
    unavailableReasons: { browser: "needs a direct plan" },
  });
  check("proven capability stays true", reduced.supports.streaming === true);
  check("unknown capability becomes false", reduced.supports.steer === false, reduced.supports);
  check("unknown capability gets a reason", Boolean(reduced.unavailableReasons.steer), reduced.unavailableReasons);
  check("existing reason is preserved", reduced.unavailableReasons.browser === "needs a direct plan");
}

async function verifyJournal(baseRoot) {
  section("Durable journal");
  const store = new AgentRunStore({ baseDir: join(baseRoot, "journal") });
  await store.init();
  const handle = await store.createRun({ provider: "codex", route: "codex-app-server", workspace: baseRoot, clientRunId: "client-1" });

  const onDisk = await store.readManifest(handle.runId);
  check("manifest exists before any provider work", onDisk?.status === "queued", onDisk?.status);
  check("ownership defaults to Mind Atlas", onDisk?.ownership?.state === "mind_atlas", onDisk?.ownership);

  await handle.setStatus("starting");
  await handle.setStatus("running");
  await handle.append({ kind: "message_delta", delta: "hello " });
  await handle.append({ kind: "message_delta", delta: "world" });
  await handle.append({ kind: "message_completed", text: "hello world" });
  await handle.finalize({ status: "completed", text: "hello world" });

  const events = await store.readEvents(handle.runId, 0);
  check("events persist in sequence order", events.every((event, index) => event.sequence === index + 1), events.map((event) => event.sequence));
  check("every event carries the schema version", events.every((event) => event.schemaVersion === 1));
  check("terminal event is journaled, not a side channel", events.some((event) => event.kind === "lifecycle" && event.final === true));

  const replay = await store.readEvents(handle.runId, 3);
  check("replay honours Last-Event-ID", replay.every((event) => event.sequence > 3) && replay.length === events.length - 3, replay.map((event) => event.sequence));

  const final = await store.readFinal(handle.runId);
  check("final record is durable", final?.text === "hello world", final);
  const manifest = await store.readManifest(handle.runId);
  check("manifest reaches a terminal status", manifest.status === "completed", manifest.status);
  check("manifest records the final event id", Boolean(manifest.finalEventId));
  check("manifest is not acknowledged automatically", !manifest.acknowledgedAt);

  const planHandle = await store.createRun({
    provider: "claude",
    route: "claude-stream-json",
    workspace: baseRoot,
    authMode: "subscription",
  });
  await planHandle.append({
    kind: "usage_updated",
    usage: {
      scope: "account_plan",
      authMode: "subscription",
      rateLimitType: "five_hour",
      utilization: 0.35,
    },
  });
  const latestPlan = await store.latestUsageEvents({
    provider: "claude",
    scope: "account_plan",
    authMode: "subscription",
  });
  check("latest subscription allowance survives in the journal", latestPlan[0]?.usage?.utilization === 0.35, latestPlan);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const emptyPlanHandle = await store.createRun({
    provider: "claude",
    route: "claude-stream-json",
    workspace: baseRoot,
    authMode: "subscription",
  });
  await emptyPlanHandle.append({
    kind: "usage_updated",
    usage: {
      scope: "account_plan",
      authMode: "subscription",
      status: "allowed",
      rateLimitType: "five_hour",
      utilization: null,
    },
  });
  const latestUsefulPlan = await store.latestUsageEvents({
    provider: "claude",
    scope: "account_plan",
    authMode: "subscription",
  });
  check("empty allowance samples do not hide the latest measured utilization", latestUsefulPlan[0]?.usage?.utilization === 0.35, latestUsefulPlan);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const rejectedPlanHandle = await store.createRun({
    provider: "claude",
    route: "claude-stream-json",
    workspace: baseRoot,
    authMode: "subscription",
  });
  await rejectedPlanHandle.append({
    kind: "usage_updated",
    usage: {
      scope: "account_plan",
      authMode: "subscription",
      status: "rejected",
      rateLimitType: "five_hour",
      utilization: null,
    },
  });
  const rejectedPlan = await store.latestUsageEvents({
    provider: "claude",
    scope: "account_plan",
    authMode: "subscription",
  });
  check("a rejected allowance remains authoritative without utilization", rejectedPlan[0]?.usage?.status === "rejected", rejectedPlan);

  // Many newer Codex runs must not push the Claude allowance out of sight.
  for (let index = 0; index < 6; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    await store.createRun({ provider: "codex", route: "codex-app-server", workspace: baseRoot });
  }
  const pastCodex = await store.latestUsageEvents({
    provider: "claude",
    scope: "account_plan",
    authMode: "subscription",
    limitRuns: 3,
  });
  check("the Claude allowance is found past newer runs of another provider", pastCodex[0]?.usage?.status === "rejected", pastCodex);

  // A new window's "allowed" (no share given) replaces the last window's
  // figure: that window has ended and its percentage says nothing now.
  const windowStore = new AgentRunStore({ baseDir: join(baseRoot, "journal-window") });
  await windowStore.init();
  const oldWindow = await windowStore.createRun({ provider: "claude", route: "claude-stream-json", workspace: baseRoot, authMode: "subscription" });
  await oldWindow.append({ kind: "usage_updated", usage: { scope: "account_plan", authMode: "subscription", status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 1000, utilization: 0.99 } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const sameWindow = await windowStore.createRun({ provider: "claude", route: "claude-stream-json", workspace: baseRoot, authMode: "subscription" });
  await sameWindow.append({ kind: "usage_updated", usage: { scope: "account_plan", authMode: "subscription", status: "allowed", rateLimitType: "five_hour", resetsAt: 1000, utilization: null } });
  const inWindow = await windowStore.latestUsageEvents({ provider: "claude", scope: "account_plan", authMode: "subscription" });
  check("an empty sample in the same window keeps its percentage", inWindow[0]?.usage?.utilization === 0.99, inWindow);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const newWindow = await windowStore.createRun({ provider: "claude", route: "claude-stream-json", workspace: baseRoot, authMode: "subscription" });
  await newWindow.append({ kind: "usage_updated", usage: { scope: "account_plan", authMode: "subscription", status: "allowed", rateLimitType: "five_hour", resetsAt: 2000, utilization: null } });
  const nextWindow = await windowStore.latestUsageEvents({ provider: "claude", scope: "account_plan", authMode: "subscription" });
  check("a new window's allowed replaces the last window's percentage", nextWindow[0]?.usage?.status === "allowed" && nextWindow[0]?.usage?.resetsAt === 2000, nextWindow);
}

async function verifyClaudePlanUsage() {
  section("Claude plan usage, as /usage reads it");
  const parsed = parseClaudePlanUsage({
    five_hour: { utilization: 23.5, resets_at: "2026-10-18T05:00:00Z" },
    seven_day: { utilization: 41, resets_at: "2026-10-22T00:00:00Z" },
    seven_day_opus: { utilization: 3 },
  });
  check("the 5h and weekly windows become remaining percentages", parsed.length === 2 && parsed[0].id === "claude-plan-five-hour" && parsed[0].value === 76.5 && parsed[1].value === 59, parsed);
  check("the reset time is kept, in UTC ISO", parsed[0].resetAt === "2026-10-18T05:00:00.000Z", parsed[0]);
  check("an answer that does not look as expected is not a guess", parseClaudePlanUsage({ five_hour: { utilization: "lots" } }).length === 0 && parseClaudePlanUsage(null).length === 0);

  const secret = "sk-ant-oat-secret-token";
  const credentials = JSON.stringify({ claudeAiOauth: { accessToken: secret, expiresAt: 2_000_000 } });
  let calls = 0;
  let sentAuth = "";
  let clock = 1_000_000;
  const usage = createClaudePlanUsage({
    now: () => clock,
    env: { CLAUDE_CONFIG_DIR: "C:/fake" },
    readText: async () => credentials,
    fetchImpl: async (_url, init) => {
      calls += 1;
      sentAuth = init.headers.Authorization;
      return { ok: true, json: async () => ({ five_hour: { utilization: 10, resets_at: "2026-10-18T05:00:00Z" } }) };
    },
  });
  const first = await usage.get();
  check("the signed-in token is sent as Claude Code sends it", sentAuth === `Bearer ${secret}` && first[0]?.value === 90, first);
  check("the token never appears in what is returned", !JSON.stringify(first).includes(secret));
  await usage.get();
  check("at most one request a minute", calls === 1, calls);
  clock += 61_000;
  await usage.get();
  check("asked again after a minute", calls === 2, calls);

  clock = 3_000_000;
  const expired = createClaudePlanUsage({
    now: () => clock,
    env: { CLAUDE_CONFIG_DIR: "C:/fake" },
    readText: async () => credentials,
    fetchImpl: async () => {
      throw new Error("must not be called with an expired token");
    },
  });
  check("an expired token is not used, and not refreshed here", (await expired.get()).length === 0);
  const refused = createClaudePlanUsage({
    now: () => 1_000_000,
    env: { CLAUDE_CONFIG_DIR: "C:/fake" },
    readText: async () => credentials,
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
  });
  check("a refusal is not known, not an error", (await refused.get()).length === 0);

  // A lapsed login: Claude Code itself runs once and refreshes it (10/21).
  let stored = credentials;
  let refreshes = 0;
  clock = 3_000_000;
  const lapsed = createClaudePlanUsage({
    now: () => clock,
    env: { CLAUDE_CONFIG_DIR: "C:/fake" },
    readText: async () => stored,
    refreshLogin: async () => {
      refreshes += 1;
      stored = JSON.stringify({ claudeAiOauth: { accessToken: secret, expiresAt: 9_000_000_000 } });
    },
    fetchImpl: async () => ({ ok: true, json: async () => ({ five_hour: { utilization: 70, resets_at: "2026-10-21T19:00:00Z" } }) }),
  });
  const afterRefresh = await lapsed.get();
  check("a lapsed login is refreshed by letting Claude Code run, then read", refreshes === 1 && afterRefresh[0]?.value === 30, afterRefresh);
  stored = credentials;
  clock += 61_000;
  await lapsed.get();
  check("not refreshed again within half an hour", refreshes === 1, refreshes);
  clock += 30 * 60_000;
  await lapsed.get();
  check("refreshed again after half an hour", refreshes === 2, refreshes);
  let refused401 = 0;
  const lapsed401 = createClaudePlanUsage({
    now: () => 1_000_000,
    env: { CLAUDE_CONFIG_DIR: "C:/fake" },
    readText: async () => credentials,
    refreshLogin: async () => {
      refused401 += 1;
    },
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
  });
  await lapsed401.get();
  check("a 401 also lets Claude Code refresh its login", refused401 === 1);
  const noLogin = createClaudePlanUsage({
    now: () => 1_000_000,
    env: { CLAUDE_CONFIG_DIR: "C:/fake" },
    readText: async () => {
      throw new Error("no file");
    },
    refreshLogin: async () => {
      throw new Error("must not run without a login");
    },
    fetchImpl: async () => {
      throw new Error("must not be called");
    },
  });
  check("nobody signed in: nothing is run", (await noLogin.get()).length === 0);
}

async function verifyIdempotencyAndBounds(baseRoot) {
  section("Idempotency and bounded output");
  const store = new AgentRunStore({ baseDir: join(baseRoot, "bounds"), maxRunOutputBytes: 4000 });
  await store.init();
  const handle = await store.createRun({ provider: "claude", route: "claude-stream-json", workspace: baseRoot });

  await handle.append({ kind: "tool_started", providerEventId: "dup-1", tool: "Bash" });
  const duplicate = await handle.append({ kind: "tool_started", providerEventId: "dup-1", tool: "Bash" });
  check("duplicate provider events are ignored", duplicate === null);

  for (let index = 0; index < 60; index += 1) {
    await handle.append({ kind: "command_output", chunk: "y".repeat(400) });
  }
  const events = await store.readEvents(handle.runId, 0);
  const overflow = events.find((event) => event.code === "output_budget_exceeded");
  check("byte budget raises one explicit warning", Boolean(overflow), events.map((event) => event.kind));

  const survived = await handle.append({ kind: "message_completed", text: "final answer survives overflow" });
  check("final message survives the output budget", survived !== null);
  const afterOverflow = await handle.append({ kind: "command_output", chunk: "z" });
  check("low value output is dropped after overflow", afterOverflow === null);
}

async function verifyRecovery(baseRoot) {
  section("Interrupted run recovery");
  const baseDir = join(baseRoot, "recovery");
  const first = new AgentRunStore({ baseDir, instanceId: "bridge-instance-1" });
  await first.init();
  const handle = await first.createRun({ provider: "codex", route: "codex-app-server", workspace: baseRoot });
  await handle.setStatus("starting");
  await handle.setStatus("running");

  // A second bridge process starts while the first run is still "running".
  const second = new AgentRunStore({ baseDir, instanceId: "bridge-instance-2" });
  await second.init();
  const recovered = await second.recoverAbandonedRuns();
  check("abandoned run is recovered exactly once", recovered.length === 1, recovered.length);
  const manifest = await second.readManifest(handle.runId);
  check("abandoned run becomes interrupted, not failed", manifest.status === "interrupted", manifest.status);
  const final = await second.readFinal(handle.runId);
  check("interrupted run gets a recoverable final record", Boolean(final?.error), final);
  const again = await second.recoverAbandonedRuns();
  check("recovery is idempotent", again.length === 0, again.length);

  // Retention must never delete an unacknowledged result.
  const kept = new AgentRunStore({ baseDir, retentionDays: -1 });
  await kept.applyRetention();
  check("retention keeps unacknowledged results", Boolean(await kept.readManifest(handle.runId)));

  // The other half: once a run has been acknowledged it must actually be
  // reclaimed, otherwise the run directory grows without bound.
  const acked = new AgentRunStore({ baseDir, retentionDays: -1 });
  const ackResult = await acked.listRuns({ limit: 10 });
  check("the interrupted run is listed before acknowledgement", ackResult.length === 1, ackResult.length);
  await acked.writeManifest({ ...(await acked.readManifest(handle.runId)), acknowledgedAt: new Date().toISOString() });
  const removedReport = await acked.applyRetention();
  check("retention removes an acknowledged result", removedReport.removed === 1, removedReport);
  check("the acknowledged run is gone from disk", !(await acked.readManifest(handle.runId)), await acked.readManifest(handle.runId));

  // A run acknowledged but still inside the retention window is kept.
  const fresh = new AgentRunStore({ baseDir, retentionDays: 30 });
  const freshHandle = await fresh.createRun({ provider: "codex", route: "codex-app-server", workspace: baseRoot });
  await freshHandle.setStatus("starting");
  await freshHandle.finalize({ status: "completed", text: "done" });
  await fresh.writeManifest({ ...(await fresh.readManifest(freshHandle.runId)), acknowledgedAt: new Date().toISOString() });
  await fresh.applyRetention();
  check("a recently acknowledged run is kept until the retention window passes", Boolean(await fresh.readManifest(freshHandle.runId)));
}

async function verifyFakeProviderRun(baseRoot) {
  section("Fake provider run through the manager");
  const store = new AgentRunStore({ baseDir: join(baseRoot, "fake") });
  await store.init();
  const manager = new AgentRuntimeManager({
    store,
    codexRoutePreference: "exec",
    claudeRoutePreference: "json",
    legacyRunner: async (request) => {
      if (request.prompt.includes("BOOM")) throw new Error("fake provider failed");
      return {
        output: { body: "fake answer" },
        usage: { totalTokens: 42 },
        codexThreadId: "thread-fake-1",
        sessionInfo: { action: "new" },
      };
    },
  });

  const run = await manager.startRun({ provider: "codex", workspace: baseRoot, prompt: "hello", sessionMode: "new" });
  check("fallback route is selected when pinned", run.manifest.route === "codex-exec", run.manifest.route);
  check("a shared run accepts a non-Git directory", run.manifest.workspace === baseRoot && run.manifest.git === null, run.manifest);
  await waitFor(async () => (await store.readManifest(run.manifest.runId))?.status === "completed", 5000);
  const done = await manager.describeRun(run.manifest.runId);
  check("fallback run reaches completed", done.manifest.status === "completed", done.manifest.status);
  check("fallback run records the final text", done.final?.text === "fake answer", done.final);
  check("fallback run records the provider session", done.manifest.session?.threadId === "thread-fake-1", done.manifest.session);

  const failing = await manager.startRun({ provider: "codex", workspace: baseRoot, prompt: "BOOM", sessionMode: "new" });
  await waitFor(async () => (await store.readManifest(failing.manifest.runId))?.status === "failed", 5000);
  const failed = await manager.describeRun(failing.manifest.runId);
  check("provider failure is a failed run, not a crash", failed.manifest.status === "failed", failed.manifest.status);
  check("provider failure records the error", String(failed.final?.error ?? "").includes("fake provider failed"), failed.final);

  const inbox = await manager.inbox({ graceMs: 0 });
  check("both terminal runs appear in the inbox", inbox.items.length === 2, inbox.items.length);
  const ack = await manager.acknowledge([run.manifest.runId], []);
  check("ack marks exactly one run", ack.acknowledged === 1, ack);
  const afterAck = await manager.inbox({ graceMs: 0 });
  check("acknowledged run leaves the inbox", afterAck.items.length === 1, afterAck.items.length);

  const control = await manager.interrupt("does-not-exist");
  check("control on an unknown run is typed, not silent", control.ok === false && control.reason === "unknown_run", control);
}

async function verifyOwnershipAndHandoff(baseRoot) {
  section("Session ownership and native handoff");
  const store = new AgentRunStore({ baseDir: join(baseRoot, "handoff") });
  await store.init();
  const manager = new AgentRuntimeManager({ store, legacyRunner: async () => ({ output: { body: "x" } }) });
  const coordinator = new HandoffCoordinator({
    store,
    manager,
    codexCommand: () => ({ command: "codex", args: [] }),
    claudeCommand: (args) => ({ command: "claude", args }),
    probeCodexDeepLink: () => false,
  });

  const handle = await store.createRun({
    provider: "codex",
    route: "codex-app-server",
    workspace: baseRoot,
    session: { provider: "codex", threadId: "thread-1", sessionId: "thread-1" },
  });
  await handle.setStatus("starting");
  await handle.setStatus("running");

  const blocked = await coordinator.prepareHandoff(handle.runId);
  check("handoff is refused while a turn is active", blocked.ok === false && blocked.reason === "run_active", blocked);

  await handle.finalize({ status: "completed", text: "answer with sk-abcdefghijklmnopqrstuvwx inside" });
  const prepared = await coordinator.prepareHandoff(handle.runId);
  check("handoff succeeds once the run is terminal", prepared.ok === true, prepared);
  check("ownership moves to transferring before launch", prepared.ownership.state === "transferring", prepared.ownership);
  check("handoff plan uses the verified CLI resume path", prepared.plan.kind === "cli_resume" && prepared.plan.args.includes("resume"), prepared.plan);
  check("handoff never claims an unavailable deep link", prepared.handoff.continuity.deepLinkAvailable === false, prepared.handoff.continuity);
  check("handoff package is redacted", !JSON.stringify(prepared.handoff).includes("sk-abcdefghijklmnopqrstuvwx"), prepared.handoff.answer);

  const persisted = await store.readHandoff(prepared.handoff.handoffId);
  check("handoff record is durable before launch", Boolean(persisted), persisted);

  const reclaimed = await coordinator.reclaim(handle.runId);
  check("reclaim returns ownership to Mind Atlas", reclaimed.ok && reclaimed.ownership.state === "mind_atlas", reclaimed.ownership);
  const twice = await coordinator.reclaim(handle.runId);
  check("reclaim is refused when Mind Atlas already owns the session", twice.ok === false && twice.reason === "not_native", twice);

  // Claude API route must never claim native session continuity.
  const apiHandle = await store.createRun({
    provider: "claude",
    route: "claude-stream-json",
    workspace: baseRoot,
    authMode: "api",
    session: { provider: "claude", sessionId: "session-api" },
  });
  await apiHandle.finalize({ status: "completed", text: "done" });
  const apiHandoff = await coordinator.prepareHandoff(apiHandle.runId);
  check("Claude API route falls back to a package", apiHandoff.handoff.continuity.kind === "package_only", apiHandoff.handoff.continuity);
  check("Claude API route never claims Desktop continuity", apiHandoff.handoff.continuity.desktopAvailable === false);
}

async function verifyAtlasTools() {
  section("Read-only Atlas tools");
  const service = new AtlasToolService({
    title: "Test notebook",
    root: {
      id: "root",
      title: "Mind Atlas",
      body: "root body",
      tags: [],
      status: "idea",
      nodeType: "note",
      attachments: [{ id: "a" }],
      children: [
        {
          id: "child-1",
          title: "日本語ノート",
          body: "これは日本語の本文です。検索対象になります。",
          tags: ["japanese"],
          status: "active",
          nodeType: "note",
          children: [{ id: "grand-1", title: "Grandchild", body: "deep body", tags: [], status: "idea", nodeType: "note", children: [] }],
        },
        { id: "child-2", title: "English note", body: "alpha beta gamma", tags: [], status: "idea", nodeType: "note", children: [] },
      ],
    },
  });

  const exact = await service.call("search_nodes", { query: "日本語" });
  check("exact search finds Japanese text", exact.content.hits[0]?.nodeId === "child-1", exact.content);
  check("exact search returns breadcrumbs, not full bodies", Array.isArray(exact.content.hits[0]?.breadcrumb), exact.content.hits[0]);

  const badRegex = await service.call("search_nodes", { query: "(a+)+$", regex: true });
  check("catastrophic regex is refused", badRegex.isError === true, badRegex);

  const semantic = await service.call("semantic_search_nodes", { query: "alpha" });
  check("semantic search is labelled honestly", semantic.content.scoringMode === "lexical+ngram", semantic.content.scoringMode);
  check("semantic search reports it is degraded without embeddings", semantic.content.degraded === true && semantic.content.embeddingBackend === null, semantic.content);

  const node = await service.call("get_node", { nodeId: "child-1" });
  check("get_node returns exact node content", node.content.title === "日本語ノート", node.content);
  check("get_node lists child ids", node.content.childIds.includes("grand-1"), node.content.childIds);

  const rootNode = await service.call("get_node", { nodeId: "root" });
  check("get_node never includes attachment content", rootNode.content.attachmentsIncluded === false && rootNode.content.attachmentCount === 1, rootNode.content);

  const branch = await service.call("get_branch", { nodeId: "grand-1" });
  check("get_branch returns the root chain", branch.content.chain.map((entry) => entry.nodeId).join(">") === "root>child-1>grand-1", branch.content.chain);

  const children = await service.call("get_children", { nodeId: "root" });
  check("get_children lists direct children only", children.content.children.length === 2, children.content);

  const outline = await service.call("get_atlas_outline", { maxDepth: 2 });
  check("outline is title-only and depth bounded", outline.content.outline.every((entry) => entry.depth <= 2 && !("body" in entry)), outline.content.outline);

  const missing = await service.call("get_node", { nodeId: "nope" });
  check("unknown node id is a typed error", missing.isError === true, missing);

  const unknown = await service.call("delete_node", {});
  check("the read service itself never writes", unknown.isError === true, unknown);

  const empty = new AtlasToolService(null);
  const emptyResult = await empty.call("search_nodes", { query: "x" });
  check("missing snapshot degrades safely", emptyResult.isError === true, emptyResult);
}

async function verifySpaces(workDir) {
  section("Spaces: one per project or person, all readable and writable by everybody");
  const cloud = join(workDir, "spaces-cloud");
  const spaces = new SpaceStore({ dir: cloud });
  const link = new AtlasLink({ dir: join(workDir, "spaces-link"), spaces });
  const token = link.issueToken({ runId: "run-s", provider: "codex", label: "ナオ" });

  // The owner's notebook, open in the browser, becomes the owner's space.
  const owner = { id: "atlas-root", title: "openceoの開発メモ", body: "", children: [{ id: "n1", title: "移すメモ", body: "中身", status: "done", children: [{ id: "n2", title: "下の枝", body: "", children: [] }] }] };
  await link.setCopy({ title: owner.title, root: owner, full: owner });
  const listed = await spaces.list();
  check("the notebook open in the browser is kept as the owner's space", listed.length === 1 && listed[0].kind === "owner" && listed[0].id === "atlas-root", listed);
  const file = JSON.parse(await readFile(join(cloud, "space-atlas-root.mindatlaspkg"), "utf8"));
  check("a space is a Mind Atlas package the galaxy and cloud loading read", file.format === "mindatlaspkg" && file.version === 1 && file.notebook.id === "atlas-root");

  const nao = await spaces.create({ title: "ナオのスペース", kind: "employee" });
  const project = await spaces.create({ title: "sato", kind: "project" });
  check("spaces are made with a kind and a title", (await spaces.list()).some((one) => one.title === "ナオのスペース" && one.kind === "employee"));

  // A write to a space not open in the browser is applied to its file here.
  const added = await link.enqueue({ token, tool: "add_child_nodes", args: { space: "ナオのスペース", parentId: nao.id, nodes: [{ title: "自分のメモ" }] } });
  check("a write to a space not open is applied here at once", added.op?.status === "done", added);
  const read = await link.readSpace("ナオのスペース");
  check("a space is read by title, with the write in it", read?.root?.children?.[0]?.title === "自分のメモ", read);
  check("an unknown space is refused", (await link.enqueue({ token, tool: "add_child_nodes", args: { space: "ない", parentId: "x", nodes: [{ title: "a" }] } })).error === "unknown_space");

  // Without a space, the open notebook, through the browser, as before.
  const queued = await link.enqueue({ token, tool: "set_node_status", args: { nodeId: "n1", status: "running" } }, 0);
  check("a write without a space goes to the browser as before", queued.op?.status === "pending", queued);
  const ops = await link.pending();
  await link.complete(ops[0].id, { ok: true, text: "Status set." });

  // A branch moved from the owner's (open) space to a person's space.
  await link.pending();
  const moving = link.moveBranch({ token, nodeId: "n1", to: "ナオのスペース" });
  let removal = [];
  for (let tries = 0; tries < 100 && removal.length === 0; tries += 1) removal = await link.pending(50);
  check("then taken out of the open notebook, through the browser", removal.some((op) => op.tool === "delete_node" && op.args.nodeId === "n1"), removal);
  for (const op of removal) await link.complete(op.id, { ok: true, text: "Deleted." });
  const moved = await moving;
  check("a branch from the open notebook is written into the target space", moved.moved === true && moved.placed === "done" && moved.removed === "done", moved);
  const inTarget = (await spaces.get(nao.id)).root.children.find((one) => one.title === "移すメモ");
  check("with what is under it, and fresh ids", inTarget?.children?.[0]?.title === "下の枝" && inTarget.id !== "n1", inTarget);

  // Between two spaces neither open.
  const back = await link.moveBranch({ token, nodeId: inTarget.id, from: nao.id, to: "sato" });
  check("a branch moves between two spaces not open", back.placed === "done" && back.removed === "done", back);
  check("it is in the target and not the source", (await spaces.get(project.id)).root.children.length === 1 && !(await spaces.get(nao.id)).root.children.some((one) => one.title === "移すメモ"));
  check("the open notebook is a known space", Boolean((await link.status()).openIsSpace));

  // The tab closed or asleep: writes to the open notebook go to its space
  // here, and a returning browser is told the newest is newer (10/21).
  const offline = new AtlasLink({ dir: join(workDir, "spaces-offline"), spaces, now: () => clock });
  let clock = Date.parse("2026-10-21T00:00:00Z");
  const offToken = offline.issueToken({ runId: "run-o", provider: "claude", label: "コハル" });
  const mine = await offline.setCopy({ title: "openceoの開発メモ", root: (await spaces.get("atlas-root")).root, full: (await spaces.get("atlas-root")).root });
  check("the browser's copy is taken", Boolean(mine.updatedAt), mine);
  check("the status says writes need no browser", (await offline.status()).writesWithoutBrowser === true);
  clock += 60_000;
  check("a minute without the browser: it is not open", offline.browserOnline === false);
  const direct = await offline.enqueue({ token: offToken, tool: "add_child_nodes", args: { parentId: "atlas-root", nodes: [{ title: "閉じている間のメモ" }] } }, 0);
  check("a write with no browser is applied to the open notebook's space at once", direct.op?.status === "done", direct);
  check("the space has it", (await spaces.get("atlas-root")).root.children.some((one) => one.title === "閉じている間のメモ"));
  check("agents read it at once", (await offline.readSpace(""))?.root?.children?.some((one) => one.title === "閉じている間のメモ"));
  const stamp = await offline.latestStamp();
  check("a returning browser is told the newest is newer than what it had", stamp?.rootId === "atlas-root" && stamp.acceptedAt > mine.updatedAt, stamp);
  check("the newest it loads has the write", (await offline.getLatest())?.root?.children?.some((one) => one.title === "閉じている間のメモ"));
  const behind = await offline.setCopy({ title: "openceoの開発メモ", root: { ...owner, children: [] }, full: { ...owner, children: [] }, basedOn: mine.updatedAt });
  check("its old notebook does not replace the newer one", behind.stale === true, behind);
  await offline.pending();
  const during = await offline.enqueue({ token: offToken, tool: "add_child_nodes", args: { parentId: "atlas-root", nodes: [{ title: "古いタブの間のメモ" }] } }, 0);
  check("while that browser catches up, writes go to the space at once, not waiting", during.op?.status === "done", during);
  check("and the newest it loads has them", (await offline.getLatest())?.root?.children?.some((one) => one.title === "古いタブの間のメモ"));

  // A tab closed before it took a write: the write waited for a browser that
  // is gone, and every later one waited behind it (OpenCEO CO-114, the office
  // no longer opens that tab by itself).
  let leftClock = Date.parse("2026-11-09T00:00:00Z");
  const leftDir = join(workDir, "spaces-left");
  const left = new AtlasLink({ dir: leftDir, spaces, now: () => leftClock });
  const leftToken = left.issueToken({ runId: "run-l", provider: "claude", label: "ナオ" });
  const leftRoot = (await spaces.get("atlas-root")).root;
  await left.setCopy({ title: leftRoot.title, root: leftRoot, full: leftRoot });
  const titlesNow = async () => (await spaces.get("atlas-root")).root.children.map((one) => one.title);
  const addLeft = (title, wait = 0, parentId = "atlas-root") =>
    left.enqueue({ token: leftToken, tool: "add_child_nodes", args: { parentId, nodes: [{ title }] } }, wait);
  const leftOne = await addLeft("残ったメモ1");
  const leftTwo = await addLeft("残ったメモ2");
  check("in the moments after a tab closes, a write still waits for it", leftOne.op?.status === "pending" && leftTwo.op?.status === "pending", leftOne);
  const leftBad = await addLeft("行き先がないメモ", 0, "no-such-node");
  check("so does a write that cannot be applied", leftBad.op?.status === "pending", leftBad);

  leftClock += 60_000;
  const leftAfter = await addLeft("あとのメモ");
  check("once the browser is gone, a later write is applied, not queued behind", leftAfter.op?.status === "done", leftAfter);
  const leftTitles = await titlesNow();
  check(
    "what waited went first, oldest first",
    leftTitles.indexOf("残ったメモ1") >= 0 && leftTitles.indexOf("残ったメモ1") < leftTitles.indexOf("残ったメモ2") && leftTitles.indexOf("残ったメモ2") < leftTitles.indexOf("あとのメモ"),
    leftTitles,
  );
  const leftKept = JSON.parse(await readFile(join(leftDir, "atlas-ops", `${leftOne.op.id}.json`), "utf8"));
  check("the write that waited is kept as done, with its result", leftKept.status === "done" && leftKept.result?.ok === true && Boolean(leftKept.completedAt), leftKept);
  const leftFailed = JSON.parse(await readFile(join(leftDir, "atlas-ops", `${leftBad.op.id}.json`), "utf8"));
  check("one that cannot be applied is kept as failed, and the others still went", leftFailed.status === "failed" && leftFailed.result?.ok === false, leftFailed);
  check("nothing is left for a browser that comes back", (await left.pending()).length === 0);

  // Back: a browser that has come back takes writes itself again.
  const leftBack = await addLeft("戻ったタブのメモ");
  check("with a browser back, a write goes through it again", leftBack.op?.status === "pending", leftBack);
  await left.status();
  check("and the status leaves it for that browser", !(await titlesNow()).includes("戻ったタブのメモ"));
  await left.complete(leftBack.op.id, { ok: true, text: "Applied." });

  // With no later write, the office's look at the status is enough.
  await left.pending();
  const leftAlone = await addLeft("誰も書かないあいだのメモ");
  leftClock += 60_000;
  const leftStatus = await left.status();
  check("the status applies what waited, with no later write", (await titlesNow()).includes("誰も書かないあいだのメモ"), leftStatus);
  check("and the write is done", left.ops.get(leftAlone.op.id)?.status === "done");

  // Reading it back finds it too.
  await left.pending();
  await addLeft("読む前のメモ");
  leftClock += 60_000;
  const leftRead = await left.readSpace("");
  check("a read finds what waited", leftRead?.root?.children?.some((one) => one.title === "読む前のメモ"), leftRead?.root?.children?.length);

  // Several looks at once apply it once.
  await left.pending();
  await addLeft("一度だけのメモ");
  leftClock += 60_000;
  await Promise.all([left.status(), left.status(), left.readSpace(""), addLeft("同時に来たメモ")]);
  const leftOnce = await titlesNow();
  check("looks at the same moment apply a waiting write once", leftOnce.filter((one) => one === "一度だけのメモ").length === 1 && leftOnce.includes("同時に来たメモ"), leftOnce);

  // The tool's own wait outlasts the browser: it answers with the write done.
  await left.pending();
  const leftWaiting = addLeft("待っているあいだのメモ", 60);
  globalThis.setTimeout(() => {
    leftClock += 60_000;
  }, 15);
  const leftAnswered = await leftWaiting;
  check("a tool still waiting when the browser goes is told it is done", leftAnswered.op?.status === "done", leftAnswered);

  // A disk that fails: the write stays waiting and is tried again.
  await left.pending();
  const leftRetry = await addLeft("書けなかったメモ");
  leftClock += 60_000;
  const realSave = spaces.save;
  spaces.save = async () => {
    throw new Error("disk full");
  };
  const leftBroken = await left.status();
  spaces.save = realSave;
  check("a write that could not be saved does not break the status", Boolean(leftBroken.copy), leftBroken);
  check("it still waits", left.ops.get(leftRetry.op.id)?.status === "pending", left.ops.get(leftRetry.op.id));
  await left.status();
  check("and goes at the next look", left.ops.get(leftRetry.op.id)?.status === "done" && (await titlesNow()).includes("書けなかったメモ"));

  // A company's first notebook: nothing kept yet, so it waits for a browser.
  const fresh = new AtlasLink({ dir: join(workDir, "spaces-fresh"), spaces: new SpaceStore({ dir: join(workDir, "spaces-fresh-cloud") }), now: () => leftClock });
  const freshToken = fresh.issueToken({ runId: "run-f", provider: "claude", label: "ナオ" });
  const freshWrite = await fresh.enqueue({ token: freshToken, tool: "add_child_nodes", args: { parentId: "atlas-root", nodes: [{ title: "初回のメモ" }] } }, 0);
  check("with no notebook yet, a write waits for a browser", freshWrite.op?.status === "pending", freshWrite);
  const freshStatus = await fresh.status();
  check("and still waits after the status, which says no notebook is there", fresh.ops.get(freshWrite.op.id)?.status === "pending" && freshStatus.copy === null && freshStatus.writesWithoutBrowser !== true, freshStatus);

  const reviewed = await link.enqueue({ token, tool: "set_node_status", args: { space: "ナオのスペース", nodeId: (await spaces.get(nao.id)).root.children[0].id, status: "needs_review" } }, 0);
  check("a space not open takes every status the tools offer (needs_review)", reviewed.op?.status === "done", reviewed);

  // save_to_cloud for a space nobody has open: a copy in the cloud store
  // (10/25), with no browser asked.
  const saved = [];
  const saving = new AtlasLink({
    dir: join(workDir, "spaces-save"),
    spaces,
    saveSnapshot: async (root) => {
      saved.push(root);
      return `${root.title}-001.mindatlaspkg`;
    },
  });
  const saveToken = saving.issueToken({ runId: "run-save", provider: "claude", label: "ナオ" });
  const cloudSave = await saving.enqueue({ token: saveToken, tool: "save_to_cloud", args: { space: "ナオのスペース" } }, 0);
  check("save_to_cloud saves a space nobody has open to the cloud store", cloudSave.op?.status === "done" && saved[0]?.title === "ナオのスペース" && /ナオのスペース-001/.test(cloudSave.op.result.text), cloudSave);
  const unsaved = await link.enqueue({ token, tool: "save_to_cloud", args: { space: "ナオのスペース" } }, 0);
  check("a bridge that cannot save says so, not that it is saved", unsaved.op?.status === "failed", unsaved);

  // Two writes at once to the same space: both are kept.
  await Promise.all([
    link.enqueue({ token, tool: "add_child_nodes", args: { space: "sato", parentId: project.id, nodes: [{ title: "同時1" }] } }),
    link.enqueue({ token, tool: "add_child_nodes", args: { space: "sato", parentId: project.id, nodes: [{ title: "同時2" }] } }),
  ]);
  const both = (await spaces.get(project.id)).root.children.map((one) => one.title);
  check("two writes at once to one space are both kept", both.includes("同時1") && both.includes("同時2"), both);
}

async function verifyUiTestIsolation() {
  section("UI tests never reach the owner's notebooks");
  for (const url of [
    "http://127.0.0.1:8787/api/atlas-link/copy",
    "http://127.0.0.1:8787/api/atlas-link/latest",
    "http://127.0.0.1:8787/api/atlas-link/ops/pending?wait=20000",
    "http://127.0.0.1:8787/api/cloud/notebooks",
    "http://127.0.0.1:8787/api/cloud/notebooks/rename",
    "https://192.168.0.5:8787/api/spaces",
    "http://127.0.0.1:5173/api/cloud",
  ]) {
    check(`a test page's ${new URL(url).pathname} is answered by the test, not the bridge`, isOwnerDataRequest(url) && isOwnerDataRequest(new URL(url)), url);
  }
  for (const url of [
    "http://127.0.0.1:8787/health",
    "http://127.0.0.1:8787/api/agent-runs/inbox",
    "http://127.0.0.1:8787/api/cloudy",
    "http://127.0.0.1:8787/api/spaceship",
    "http://127.0.0.1:5173/src/agentRuntime/atlasLink.ts",
    "not a url",
  ]) {
    check(`${url} is left to the test`, !isOwnerDataRequest(url), url);
  }
  check("the paths kept from tests are the atlas link, cloud saves and spaces", String(OWNER_DATA_API) === String(/^\/api\/(?:atlas-link|cloud|spaces)(?:\/|$)/));
  // Every context and page a test browser opens is isolated before its first request.
  const routed = [];
  const fakeContext = () => ({ route: async (match, handler) => routed.push({ match, handler }) });
  const fakeBrowser = {
    newContext: async () => fakeContext(),
    newPage: async () => {
      const context = fakeContext();
      return { context: () => context };
    },
  };
  const browser = isolateBrowser(fakeBrowser);
  await browser.newContext({});
  await browser.newPage({});
  check("a test browser's new contexts and pages are both isolated", routed.length === 2 && routed.every((one) => one.match === isOwnerDataRequest), routed.length);
  let answer = null;
  await routed[0].handler({ fulfill: async (reply) => { answer = reply; } });
  check("an isolated request is answered as an unreachable bridge", answer?.status === 503 && /isolation/.test(answer?.body ?? ""), answer);
  for (const file of ["scripts/verify-ui.mjs", "scripts/verify-board-ui.mjs", "scripts/verify-knowledge-ui.mjs"]) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    check(`${file} isolates its browser`, /import \{ isolateBrowser \} from ["']\.\/verify-isolation\.mjs["']/.test(source) && /isolateBrowser\(await/.test(source), file);
  }
}

async function verifyAtlasLatest(workDir) {
  section("Mind Atlas link: an older notebook in a browser does not win");
  let clock = 1_000_000;
  const dir = join(workDir, "atlas-latest");
  const link = new AtlasLink({ dir, now: () => clock });
  const root = (title) => ({ id: "root", title, body: "", children: [] });
  const first = await link.setCopy({ title: "A", root: root("A"), full: root("A") });
  check("the first copy is accepted and kept whole", Boolean(first.updatedAt) && (await link.getLatest())?.root?.title === "A", first);
  clock += 1000;
  const next = await link.setCopy({ title: "B", root: root("B"), full: root("B"), basedOn: first.updatedAt });
  check("a copy from the newest one is accepted", Boolean(next.updatedAt), next);
  clock += 1000;
  const old = await link.setCopy({ title: "old", root: root("old"), full: root("old"), basedOn: first.updatedAt });
  check("a copy from an older one is refused, and says so", old.stale === true && old.latestAt === next.updatedAt, old);
  check("the newest is kept, not the older browser's", (await link.getCopy())?.title === "B" && (await link.getLatest())?.root?.title === "B");
  check("a moment behind is nothing to tell OpenCEO of: the browser loads the newest itself", !(await link.status()).conflict);
  const keptDir = join(dir, "atlas-kept");
  const keptFiles = await readdir(keptDir);
  check("what the older browser had is kept aside, not lost", keptFiles.length === 1 && JSON.parse(await readFile(join(keptDir, keptFiles[0]), "utf8")).title === "old", keptFiles);
  await link.setCopy({ title: "old", root: root("old"), full: root("old"), basedOn: first.updatedAt });
  check("the same older notebook again is kept once", (await readdir(keptDir)).length === 1);
  clock += 61_000;
  await link.pending();
  check("still behind after a minute, with the browser there: OpenCEO is told", Boolean((await link.status()).conflict));
  const token = link.issueToken({ runId: "run-x", provider: "claude", label: "ナオ" });
  await link.enqueue({ token, tool: "set_node_status", args: { nodeId: "root", status: "running" } }, 0);
  check("writes wait while the older notebook is open", (await link.pending()).length === 0);
  const unknown = await link.setCopy({ title: "fresh", root: root("fresh"), full: root("fresh") });
  check("a browser that never synced is an older one too", unknown.stale === true, unknown);
  const newTab = await link.setCopy({ title: "B", root: root("B"), full: root("B") });
  check("a new tab with the same notebook as the newest is not older", Boolean(newTab.updatedAt), newTab);
  const kept = await link.setCopy({ title: "old", root: root("old"), full: root("old"), basedOn: first.updatedAt, force: true });
  check("keeping the browser's on purpose makes it the newest", Boolean(kept.updatedAt) && (await link.getLatest())?.root?.title === "old", kept);
  check("and the writes go on", (await link.pending()).length === 1 && !(await link.status()).conflict);
  // Much less than before, from the newest: taken, and what was there kept aside.
  const many = { id: "root", title: "many", body: "", children: [1, 2, 3, 4, 5, 6].map((n) => ({ id: `c${n}`, title: `c${n}`, body: "", children: [] })) };
  clock += 1000;
  const full = await link.setCopy({ title: "many", root: many, full: many, basedOn: (await link.getLatest()).acceptedAt });
  clock += 1000;
  const keptNamesBefore = await readdir(join(dir, "atlas-kept"));
  const keptBefore = keptNamesBefore.length;
  const fewer = await link.setCopy({ title: "few", root: root("few"), full: root("few"), basedOn: full.updatedAt });
  check("a much smaller notebook from the newest is taken, nobody asked", Boolean(fewer.updatedAt) && (await link.getLatest())?.root?.title === "few", fewer);
  const keptAfter = await readdir(join(dir, "atlas-kept"));
  check("and what it had before is kept aside", keptAfter.length === keptBefore + 1, keptAfter);
  // Many small notebooks kept aside after it (a UI test run against this
  // bridge, 2026-12-14): the newest 20 stay, and the fullest is never let go.
  const fullestName = keptAfter.find((name) => !keptNamesBefore.includes(name));
  check("the fuller notebook is the one kept aside", Boolean(fullestName) && JSON.parse(await readFile(join(keptDir, fullestName), "utf8")).title === "many", fullestName);
  for (let n = 0; n < 25; n += 1) {
    clock += 1000;
    await link.setCopy({ title: `fixture ${n}`, root: root(`fixture ${n}`), full: root(`fixture ${n}`), basedOn: first.updatedAt });
  }
  const keptChurned = await readdir(keptDir);
  check("after many small ones, the fullest is still kept aside", keptChurned.includes(fullestName), keptChurned);
  check("and the rest are pruned to the newest 20", keptChurned.length === 21 && keptChurned.includes(`root-${new Date(clock).toISOString().replace(/[:.]/g, "-")}.json`), keptChurned.length);
  const other =await link.setCopy({ title: "Other", root: { id: "other-root", title: "Other", body: "", children: [] } });
  check("another notebook is not refused here", Boolean(other.updatedAt), other);
}

async function verifyAtlasLink(workDir) {
  section("Mind Atlas link: the open notebook's copy and agents' writes");
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const dir = join(workDir, "atlas-link");
  const link = new AtlasLink({ dir });

  check("there is no copy before a browser sends one", (await link.getCopy()) === null);
  await link.setCopy({
    title: "Owner",
    root: {
      id: "root",
      title: "Owner",
      body: "",
      children: [{ id: "veg", title: "野菜カード", body: "Card game project", children: [] }],
    },
  });
  check("the copy is kept on disk", (await new AtlasLink({ dir }).getCopy())?.root?.children?.[0]?.id === "veg");

  const refused = await link.enqueue({ token: "made-up", tool: "add_child_nodes", args: {} }, 0);
  check("a write without a run's token is refused", refused.error === "unknown_run", refused);
  const token = link.issueToken({ runId: "run-1", provider: "codex", label: "アオイ" });
  const unknownTool = await link.enqueue({ token, tool: "reset_notebook", args: {} }, 0);
  check("only the listed write tools can be queued", unknownTool.error === "unknown_tool", unknownTool);

  const queued = await link.enqueue({ token, tool: "set_node_status", args: { nodeId: "veg", status: "running" } }, 0);
  check("a write waits while no browser has applied it", queued.op?.status === "pending", queued);
  check("the write knows which run and agent made it", queued.op?.runId === "run-1" && queued.op?.label === "アオイ", queued.op);
  const reloaded = new AtlasLink({ dir });
  const survived = await reloaded.pending();
  check("a queued write survives a bridge restart", survived.length === 1 && survived[0].tool === "set_node_status", survived);
  await reloaded.complete(survived[0].id, { ok: true, text: "Status set." });
  check("an applied write leaves the queue", (await reloaded.pending()).length === 0);

  // A browser waiting for writes is answered the moment one is queued, not
  // when its next timer fires (a background tab's timers are slowed).
  const waiting = reloaded.pending(5_000);
  const startedAt = Date.now();
  const sameRun = reloaded.issueToken({ runId: "run-2", provider: "claude", label: "ケイ" });
  const write = reloaded.enqueue({ token: sameRun, tool: "set_node_status", args: { nodeId: "veg", status: "done" } }, 2_000);
  const woken = await waiting;
  check(
    "a waiting browser gets a queued write at once",
    woken.length === 1 && woken[0].tool === "set_node_status" && Date.now() - startedAt < 1_000,
    { woken, ms: Date.now() - startedAt },
  );
  check("a browser that is waiting counts as open", reloaded.browserOnline === true);
  await reloaded.complete(woken[0].id, { ok: true, text: "Status set." });
  check("the write is reported applied, not queued", (await write).op?.status === "done");
  const empty = await reloaded.pending(50);
  check("a wait with nothing to apply ends empty", empty.length === 0, empty);

  const status = await reloaded.status();
  check(
    "OpenCEO can see which notebook is open and its size, without its text",
    status.copy?.rootId === "root" && status.copy?.nodeCount === 2 && !("root" in (status.copy ?? {})),
    status,
  );
  const saveToken = reloaded.issueToken({ runId: "run-3", provider: "codex", label: "ミオ" });
  const save = await reloaded.enqueue({ token: saveToken, tool: "save_to_cloud", args: {} }, 0);
  check("an agent can ask the open notebook to save to the cloud store", save.op?.tool === "save_to_cloud", save);

  // End to end: the real MCP server process, the link's HTTP routes, and a
  // pretend browser that applies what is queued.
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    void handle(request, response, url).then((handled) => {
      if (!handled) {
        response.writeHead(404);
        response.end();
      }
    });
  });
  const handle = createAtlasLinkRoutes({
    link,
    isAllowedOrigin: (origin) => origin === "http://127.0.0.1:5173",
    readJsonBody: (request) =>
      new Promise((resolve) => {
        let text = "";
        request.on("data", (chunk) => { text += chunk; });
        request.on("end", () => resolve(text ? JSON.parse(text) : {}));
      }),
    sendJson: (response, status, payload) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(payload));
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = setInterval(async () => {
    for (const op of await link.pending()) {
      await link.complete(op.id, { ok: true, text: `Created 1 child node(s).`, data: { nodeIds: ["new-card"] } });
    }
  }, 50);
  const mcp = spawn(process.execPath, [join("scripts", "agent-runtime", "atlas-mcp-server.mjs")], {
    env: { ...process.env, MIND_ATLAS_BRIDGE_ORIGIN: origin, MIND_ATLAS_RUN_TOKEN: token },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const answers = new Map();
  let buffer = "";
  mcp.stdout.setEncoding("utf8");
  mcp.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      answers.get(message.id)?.(message);
    }
  });
  let nextId = 1;
  const ask = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      answers.set(id, resolve);
      mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  try {
    await ask("initialize", {});
    const listed = await ask("tools/list", {});
    const names = (listed.result?.tools ?? []).map((tool) => tool.name);
    check("a run with a token is given every write tool", ATLAS_WRITE_TOOL_NAMES.every((name) => names.includes(name)), names);
    check("and the read tools", names.includes("search_nodes") && names.includes("get_atlas_outline"), names);
    const found = await ask("tools/call", { name: "search_nodes", arguments: { query: "野菜" } });
    check("the read tools read the open notebook's copy", /veg/.test(found.result?.content?.[0]?.text ?? ""), found.result);
    const wrote = await ask("tools/call", {
      name: "add_child_nodes",
      arguments: { parentId: "veg", nodes: [{ title: "調べたこと", body: "ルールの案" }] },
    });
    const text = wrote.result?.content?.[0]?.text ?? "";
    check("a write is applied by the open browser and answered", wrote.result?.isError === false && /new-card/.test(text), wrote.result);
    const copyFromPage = await fetch(`${origin}/api/atlas-link/copy`, { headers: { Origin: "http://127.0.0.1:5173" } });
    check("a browser page cannot read the copy back", copyFromPage.status === 403, copyFromPage.status);
    const writeFromPage = await fetch(`${origin}/api/atlas-link/ops`, {
      method: "POST",
      headers: { Origin: "http://127.0.0.1:5173", "Content-Type": "application/json", "x-mind-atlas-run-token": token },
      body: JSON.stringify({ tool: "delete_node", args: { nodeId: "veg" } }),
    });
    check("a browser page cannot queue a write", writeFromPage.status === 403, writeFromPage.status);
    const elsewhere = await fetch(`${origin}/api/atlas-link/ops/pending`, { headers: { Origin: "https://example.com" } });
    check("another site cannot see queued writes", elsewhere.status === 403, elsewhere.status);
  } finally {
    clearInterval(browser);
    mcp.kill();
    await new Promise((resolve) => server.close(resolve));
  }

  const noLink = spawn(process.execPath, [join("scripts", "agent-runtime", "atlas-mcp-server.mjs")], {
    env: { ...process.env, MIND_ATLAS_BRIDGE_ORIGIN: "", MIND_ATLAS_RUN_TOKEN: "" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const listedWithout = await new Promise((resolve) => {
    let text = "";
    noLink.stdout.setEncoding("utf8");
    noLink.stdout.on("data", (chunk) => {
      text += chunk;
      const line = text.split("\n").find((one) => one.includes('"id":2'));
      if (line) resolve(JSON.parse(line));
    });
    noLink.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    noLink.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  });
  noLink.kill();
  const withoutNames = (listedWithout.result?.tools ?? []).map((tool) => tool.name);
  check("a run without a token gets no write tools", !withoutNames.some((name) => ATLAS_WRITE_TOOL_NAMES.includes(name)), withoutNames);
}

async function verifyClaudeLoginRelay() {
  section("Claude Code Pro login relayed through the bridge");
  const { PassThrough } = await import("node:stream");
  let stamp = "before";
  let written = "";
  const fakeClaude = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => child.emit("close", 1);
    child.stdin.on("data", (chunk) => {
      written += String(chunk);
      // The real command stores a credential once it accepts the code.
      if (String(chunk).trim() === "good-code") {
        stamp = "after";
        setTimeout(() => child.emit("close", 0), 5);
      }
    });
    setTimeout(() => {
      child.stdout.write("Opening browser to sign in…\nIf the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y\nPaste code here if prompted > ");
    }, 5);
    return child;
  };
  let succeeded = 0;
  const relay = createClaudeLoginRelay({
    spawnProcess: fakeClaude,
    readCredentialStamp: () => stamp,
    onSuccess: () => {
      succeeded += 1;
    },
  });
  const started = await relay.start();
  check("a login hands out the sign-in URL", started.status === "waiting" && /oauth\/authorize\?code=true/.test(started.url), started);
  const again = await relay.start();
  check("a second start returns the login already waiting", again.id === started.id, again);
  const blank = await relay.submitCode(started.id, "  ");
  check("an empty code is not sent", blank.status === "waiting" && written === "", blank);
  const done = await relay.submitCode(started.id, " good-code ");
  check("the code goes to the command and the login completes", done.status === "done" && written === "good-code\n" && succeeded === 1, { done, written });
  check("an unknown login is not found", (await relay.submitCode("00000000-0000-4000-8000-000000000000", "x")) === null);

  stamp = "before";
  const quiet = createClaudeLoginRelay({
    spawnProcess: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.kill = () => child.emit("close", 1);
      setTimeout(() => {
        child.stdout.write("visit: https://claude.com/cai/oauth/authorize?code=true\n");
        setTimeout(() => child.emit("close", 0), 5);
      }, 5);
      return child;
    },
    readCredentialStamp: () => stamp,
  });
  const closed = await quiet.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const after = quiet.status(closed.id);
  check("a login that stored no credential is not a login", after.status === "failed", after);
}

async function verifyExtraMcpServers() {
  section("Extra MCP servers a trusted caller attaches to a run");
  const config = codexMcpConfig({
    atlasMcpServer: { command: "node", args: ["atlas.mjs"], env: { MIND_ATLAS_RUN_TOKEN: "t" } },
    extraMcpServers: [{ name: "openceo", command: "node", args: ["colleague.js"], env: { OPENCEO_RUN_TOKEN: "x" }, toolTimeoutSec: 900 }],
  });
  check(
    "a Codex thread gets the Mind Atlas server and the extra one, with its tool timeout",
    config.config?.mcp_servers?.mind_atlas?.command === "node" &&
      config.config?.mcp_servers?.openceo?.tool_timeout_sec === 900 &&
      config.config?.mcp_servers?.openceo?.env?.OPENCEO_RUN_TOKEN === "x",
    config,
  );
  check(
    "a Codex thread may call those servers' tools without asking each time",
    config.config?.mcp_servers?.mind_atlas?.default_tools_approval_mode === "approve" &&
      config.config?.mcp_servers?.openceo?.default_tools_approval_mode === "approve",
    config,
  );
  check("no servers means no config", JSON.stringify(codexMcpConfig({})) === "{}");
  const routes = await readFile(new URL("./agent-runtime/bridge-routes.mjs", import.meta.url), "utf8");
  check(
    "only a caller without an Origin may attach extra servers",
    /trusted: !String\(request\.headers\.origin \?\? ""\)/.test(routes) &&
      /extraMcpServers: trusted \? normalizeExtraMcpServers\(body\?\.extraMcpServers\) : \[\]/.test(routes),
  );
  check("an extra server cannot take the Mind Atlas server's name", /name === "mind_atlas"/.test(routes));
  check("a run request carries instructions", /instructions: boundText\(String\(body\?\.instructions/.test(routes));

  section("What an approval shows");
  const write = claudeApprovalChanges("Write", { file_path: "C:/p/a.md", content: "hello" });
  check("a Claude Write shows the file and its content", write[0]?.path === "C:/p/a.md" && write[0]?.diff === "hello", write);
  const editing = claudeApprovalChanges("Edit", { file_path: "a.ts", old_string: "x", new_string: "y" });
  check("a Claude Edit shows what goes and what comes", editing[0]?.diff === "- x\n+ y", editing);
  check("a Claude Bash approval has no file change", claudeApprovalChanges("Bash", { command: "ls" }).length === 0);
  const codex = approvalChanges([{ path: "src/a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b" }]);
  check("a Codex file change shows each path and its diff", codex[0]?.path === "src/a.ts" && codex[0]?.kind === "update" && /\+b/.test(codex[0]?.diff), codex);
  const long = approvalChanges([{ path: "big.txt", diff: "x".repeat(20_000) }]);
  check("a long diff is cut and says so", long[0]?.diff.length < 12_100 && /省略/.test(long[0]?.diff), long[0]?.diff.length);
}

/** A fake app-server connection: answers each request and records the calls. */
function fakeCodexConnection({ archived = new Set() } = {}) {
  const calls = [];
  const listeners = new Map();
  return {
    calls,
    archived,
    /** thread/readState/update requests, as sent. */
    reads: [],
    closed: false,
    ready: async () => ({}),
    registerThread(threadId, handlers) {
      listeners.set(threadId, handlers);
      return () => listeners.delete(threadId);
    },
    notify(threadId, method, params) {
      listeners.get(threadId)?.onNotification(method, params);
    },
    async request(method, params) {
      calls.push(method);
      if (method === "thread/unarchive") {
        if (!archived.delete(params.threadId)) throw new Error(`no archived rollout found for thread id ${params.threadId}`);
        return { thread: { id: params.threadId } };
      }
      if (method === "thread/archive") {
        archived.add(params.threadId);
        return {};
      }
      if (method === "thread/readState/update") {
        this.reads.push(params);
        return { readState: { firstUnread: null, revision: "rev-read" } };
      }
      if (method === "thread/resume") {
        if (archived.has(params.threadId)) throw new Error(`session ${params.threadId} is archived.`);
        return { thread: { id: params.threadId } };
      }
      if (method === "thread/start") return { thread: { id: "thread-new" } };
      if (method === "turn/start") return { turn: { id: "turn-1" } };
      return {};
    },
  };
}

function fakeCodexSink(runId) {
  const terminals = [];
  const diagnostics = [];
  return {
    runId,
    terminals,
    diagnostics,
    session: async () => {},
    event: async () => {},
    terminal: async (value) => { terminals.push(value); },
    diagnostic: (text) => { diagnostics.push(text); },
  };
}

async function verifyCodexThreadArchive() {
  section("Codex threads a trusted caller keeps out of the Codex app");
  const routes = await readFile(new URL("./agent-runtime/bridge-routes.mjs", import.meta.url), "utf8");
  check(
    "only a caller without an Origin may ask for its threads to be archived",
    /archiveCodexThread: trusted && body\?\.archiveCodexThread === true/.test(routes),
  );

  const adapter = new CodexAdapter({ resolveCommand: () => ({ command: "codex", args: [] }), workspace: ".", clientInfo: { name: "t", title: "t", version: "0" } });
  const fresh = fakeCodexConnection();
  adapter.connection = fresh;
  const sink = fakeCodexSink("run-a");
  await adapter.startRun("new", { workspace: ".", prompt: "hi", archiveCodexThread: true }, sink);
  check("a running thread is not archived yet", !fresh.archived.has("thread-new"), fresh.calls);
  // As codex-cli 0.171.0-alpha.13.2 does: unread, then the turn's end.
  fresh.notify("thread-new", "thread/readState/changed", {
    threadId: "thread-new",
    readState: { firstUnread: { type: "turn", turnId: "turn-1" }, revision: "rev-1" },
  });
  fresh.notify("thread-new", "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await waitFor(() => fresh.archived.has("thread-new"), 1000);
  check("the thread is archived once its run ends", fresh.archived.has("thread-new") && sink.terminals.length === 1, fresh.calls);
  check(
    "the run's end is recorded before the thread is archived",
    fresh.calls.indexOf("thread/archive") > fresh.calls.indexOf("turn/start"),
    fresh.calls,
  );
  check(
    "the thread is marked read at the revision the app-server gave, before it is archived",
    fresh.reads.length === 1 &&
      fresh.reads[0].expectedRevision === "rev-1" &&
      fresh.reads[0].operation?.type === "read" &&
      fresh.calls.indexOf("thread/readState/update") < fresh.calls.indexOf("thread/archive"),
    fresh.calls,
  );

  const resumed = fakeCodexConnection({ archived: new Set(["thread-old"]) });
  adapter.connection = resumed;
  const resumeSink = fakeCodexSink("run-b");
  await adapter.startRun("resume", { workspace: ".", prompt: "again", archiveCodexThread: true, session: { threadId: "thread-old" } }, resumeSink);
  check(
    "an archived thread is unarchived and then resumed, not started anew",
    resumed.calls.slice(0, 2).join(",") === "thread/unarchive,thread/resume" && !resumed.calls.includes("thread/start"),
    resumed.calls,
  );
  resumed.notify("thread-old", "thread/readState/changed", {
    threadId: "thread-old",
    readState: { firstUnread: null, revision: "rev-9" },
  });
  resumed.notify("thread-old", "turn/completed", { turn: { id: "turn-1", status: "failed" } });
  await waitFor(() => resumed.archived.has("thread-old"), 1000);
  check("a run that failed is archived too", resumed.archived.has("thread-old"), resumed.calls);
  check("a thread already read is not marked again", resumed.reads.length === 0, resumed.calls);

  const plain = fakeCodexConnection();
  adapter.connection = plain;
  const plainSink = fakeCodexSink("run-c");
  await adapter.startRun("resume", { workspace: ".", prompt: "mine", session: { threadId: "thread-mine" } }, plainSink);
  plain.notify("thread-mine", "thread/readState/changed", {
    threadId: "thread-mine",
    readState: { firstUnread: { type: "turn", turnId: "turn-1" }, revision: "rev-2" },
  });
  plain.notify("thread-mine", "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  check(
    "a run that did not ask stays in the Codex app, unread, and an unarchived thread still resumes",
    !plain.calls.includes("thread/archive") &&
      !plain.calls.includes("thread/readState/update") &&
      plain.calls.includes("thread/resume") &&
      !plain.calls.includes("thread/start"),
    plain.calls,
  );
  adapter.connection = null;
}

async function verifyContextAccounting() {
  section("Context accounting");
  const english = "The quick brown fox jumps over the lazy dog and keeps running through the quiet field.";
  const japanese = "これは日本語の長い文章です。マインドアトラスはローカル開発者モードでコーデックスとクロードコードを動かします。";
  const code = "const value = items.filter((entry) => entry.id !== null).map((entry) => `${entry.id}:${entry.name}`);";

  const englishEstimate = estimateTokens(english);
  const japaneseEstimate = estimateTokens(japanese);
  const codeEstimate = estimateTokens(code);

  const englishRatio = englishEstimate.tokens / english.length;
  const japaneseRatio = japaneseEstimate.tokens / japanese.length;
  const codeRatio = codeEstimate.tokens / code.length;

  // Reference bands for BPE tokenizers used by both providers.
  check("English lands near 0.2-0.35 tokens per character", englishRatio > 0.18 && englishRatio < 0.38, englishRatio);
  check("Japanese lands near 0.8-1.3 tokens per character", japaneseRatio > 0.75 && japaneseRatio < 1.35, japaneseRatio);
  check("Japanese is not scored with the Latin divisor", japaneseRatio > englishRatio * 2.5, { japaneseRatio, englishRatio });
  check("Code is denser than English prose", codeRatio > englishRatio, { codeRatio, englishRatio });
  check("estimates are labelled as estimates", englishEstimate.isEstimate === true && englishEstimate.estimator === "script-aware-v1");
  check("byte count is UTF-8 aware", japaneseEstimate.bytes > japaneseEstimate.characters, japaneseEstimate);

  const injection = accountAtlasInjection({
    contextText: japanese,
    conversation: [{ role: "user", content: english }, { role: "assistant", content: english }],
    prompt: "Do the thing",
    pinnedNodes: 3,
    evidenceCount: 1,
  });
  check("injection counts replayed turns separately", injection.replayedTurns === 2, injection.replayedTurns);
  check("injection reports pinned nodes and evidence", injection.pinnedNodes === 3 && injection.evidenceCount === 1, injection);
  check("injection exposes an exact preview", injection.preview.includes(japanese) && injection.preview.includes("Do the thing"));

  check("remaining context is null when usage is unknown", remainingContext(null, 200_000) === null);
  check("remaining context is null when the window is unknown", remainingContext(1000, null) === null);
  const remaining = remainingContext(50_000, 200_000);
  check("remaining context is computed when both values are known", remaining?.remaining === 150_000 && Math.abs((remaining?.ratio ?? 0) - 0.25) < 1e-9, remaining);
}

async function verifyMarkdownSafety() {
  section("Markdown safety and rendering");
  check("javascript: links are rejected", isSafeHref("javascript:alert(1)") === false);
  check("data: urls are rejected", isSafeHref("data:text/html;base64,PHNjcmlwdD4=") === false);
  check("vbscript: links are rejected", isSafeHref("vbscript:msgbox") === false);
  check("protocol relative urls are rejected", isSafeHref("//evil.example.com") === false);
  check("https links are allowed", isSafeHref("https://example.com/page") === true);
  check("mailto links are allowed", isSafeHref("mailto:someone@example.com") === true);
  check("workspace relative paths are allowed", isSafeHref("src/App.tsx") === true);

  const blocks = parseMarkdown([
    "# Heading",
    "",
    "Text with <script>alert(1)</script> and a [link](javascript:alert(2)).",
    "",
    "| a | b |",
    "| --- | ---: |",
    "| 1 | 2 |",
    "",
    "- [x] done",
    "- [ ] todo",
    "",
    "```ts",
    "const x = 1;",
    "```",
    "",
    "> quoted",
  ].join("\n"));
  const types = blocks.map((block) => block.type);
  check("headings, tables, lists, code and quotes are parsed", ["heading", "paragraph", "table", "list", "code", "blockquote"].every((type) => types.includes(type)), types);

  const paragraph = blocks.find((block) => block.type === "paragraph");
  const serialized = JSON.stringify(paragraph);
  check("raw HTML stays literal text, never a node type", !serialized.includes('"type":"html"') && serialized.includes("script"), serialized.slice(0, 200));
  const link = JSON.parse(serialized).children.find((node) => node.type === "link");
  check("unsafe link is parsed but marked unsafe", link && link.safe === false, link);

  const table = blocks.find((block) => block.type === "table");
  check("table alignment is captured", table.align[1] === "right", table.align);
  const list = blocks.find((block) => block.type === "list");
  check("task list checkbox state is captured", list.items[0].checked === true && list.items[1].checked === false, list.items.map((item) => item.checked));

  const fileRefBlocks = parseMarkdown("See src/store/atlasStore.ts:1840 for details.");
  const inlineTypes = JSON.stringify(fileRefBlocks).includes('"fileRef"');
  check("file:line references become typed nodes", inlineTypes, JSON.stringify(fileRefBlocks).slice(0, 200));

  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,4 @@",
    " context",
    "-removed",
    "+added",
    "+added two",
  ].join("\n");
  const parsedDiff = parseUnifiedDiff(diff);
  check("diff lines are typed", parsedDiff.some((line) => line.kind === "hunk") && parsedDiff.some((line) => line.kind === "add"), parsedDiff.map((line) => line.kind));
  const summary = summarizeDiff(diff);
  check("diff summary counts files and lines", summary.files.length === 1 && summary.added === 2 && summary.removed === 1, summary);
}

async function verifyEvidence(baseRoot) {
  section("Evidence transport");
  const store = new EvidenceStore({ baseDir: join(baseRoot, "evidence"), maxBytes: 1024 });
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const record = await store.save({ buffer: png, fileName: "shot 1.png", mimeType: "image/png" });
  check("evidence is written to a local path", existsSync(record.localPath), record.localPath);
  check("evidence is classified by mime type", record.kind === "image", record.kind);
  check("evidence file name is sanitized", !/[^A-Za-z0-9._\\/:-]/.test(record.localPath), record.localPath);
  check("evidence is content addressed", record.sha256.length === 64 && record.localPath.includes(record.sha256.slice(0, 16)));
  const again = await store.save({ buffer: png, fileName: "shot 1.png", mimeType: "image/png" });
  check("identical evidence reuses one file", again.localPath === record.localPath);
  let oversized = null;
  try {
    await store.save({ buffer: Buffer.alloc(2048), fileName: "big.bin", mimeType: "application/octet-stream" });
  } catch (error) {
    oversized = error;
  }
  check("oversized evidence is rejected before a run starts", Boolean(oversized), oversized?.message);

  const capabilities = { supports: { images: true }, tools: ["Read", "Bash"] };
  const codexPlan = planEvidenceTransport("codex", capabilities, [record]);
  check("Codex images use the typed localImage transport", codexPlan[0].providerTransport === "localImage" && codexPlan[0].status === "attached", codexPlan[0]);

  const codexNoImages = planEvidenceTransport("codex", { supports: { images: false } }, [record]);
  check("a text-only Codex model reports images as unsupported", codexNoImages[0].status === "unsupported", codexNoImages[0]);

  const claudePlan = planEvidenceTransport("claude", capabilities, [record]);
  check("Claude images are reported as referenced, not attached", claudePlan[0].status === "referenced" && claudePlan[0].providerTransport === "pathReference", claudePlan[0]);
  check("referenced evidence says the model was not shown the image", /not attached as a typed image/.test(claudePlan[0].note), claudePlan[0].note);

  const noTools = planEvidenceTransport("claude", { supports: {}, tools: [] }, [record]);
  check("a runtime without file reading reports unsupported", noTools[0].status === "unsupported", noTools[0]);

  const block = renderEvidenceReferenceBlock(claudePlan);
  check("referenced evidence adds an explicit prompt block", block.includes(record.localPath) && block.includes("NOT attached"), block.slice(0, 160));
  check("attached evidence adds no prompt block", renderEvidenceReferenceBlock(codexPlan) === "");
}

async function verifyWorkspacePolicy(baseRoot) {
  section("Workspace policy");
  const home = join(baseRoot, "home");
  const projects = join(home, "projects");
  const repoA = join(projects, "repo_a");
  const repoB = join(projects, "repo_b");
  const credentials = join(home, ".codex");
  const system = join(baseRoot, "system");
  for (const dir of [home, projects, repoA, repoB, credentials, system]) {
    await mkdir(dir, { recursive: true });
  }
  const env = { USERPROFILE: home, SystemRoot: system };

  // Default policy: a developer runs agents across many repositories.
  check("any project directory is allowed by default", checkAgentWorkspace(repoA, { env }).ok === true, checkAgentWorkspace(repoA, { env }));
  check("a second unrelated repository is also allowed", checkAgentWorkspace(repoB, { env }).ok === true);
  check("an empty workspace falls through to the bridge default", checkAgentWorkspace("", { env }).ok === true);

  const missing = checkAgentWorkspace(join(projects, "nope"), { env });
  check("a non-existent directory is rejected", missing.ok === false && /does not exist/.test(missing.detail), missing);

  const homeResult = checkAgentWorkspace(home, { env });
  check("the home directory is refused", homeResult.ok === false && /credentials/.test(homeResult.detail), homeResult);

  const credentialResult = checkAgentWorkspace(credentials, { env });
  check("credential directories are refused", credentialResult.ok === false && /Credential directories/.test(credentialResult.detail), credentialResult);

  const systemResult = checkAgentWorkspace(system, { env });
  check("system directories are refused", systemResult.ok === false && /System directories/.test(systemResult.detail), systemResult);

  const driveResult = checkAgentWorkspace(process.platform === "win32" ? "C:\\" : "/", { env });
  check("a whole drive is refused", driveResult.ok === false, driveResult);

  // Hardened policy: an explicit allow-list narrows everything down.
  const hardened = { env, workRoots: [repoA], defaultRoots: [] };
  check("an allow-listed root is permitted", checkAgentWorkspace(repoA, hardened).ok === true);
  check("a path inside an allow-listed root is permitted", checkAgentWorkspace(join(repoA, "src"), hardened).ok === true || !existsSync(join(repoA, "src")));
  const outside = checkAgentWorkspace(repoB, hardened);
  check("a repository outside the allow-list is refused", outside.ok === false && /MIND_ATLAS_AGENT_WORK_ROOTS/.test(outside.detail), outside);
  check("the deny-list still applies under the allow-list", checkAgentWorkspace(home, { ...hardened, workRoots: [home] }).ok === false);
}

async function verifyWorkspaceGitLifecycle(baseRoot) {
  section("Git workspace identity and mission lifecycle");
  const plainDirectory = join(baseRoot, "plain-workspace");
  const repository = join(baseRoot, "git-workspace-source");
  const runtimeRoot = join(baseRoot, "git-workspace-runtime");
  await mkdir(plainDirectory, { recursive: true });
  const plain = await inspectGitWorkspace(plainDirectory);
  check(
    "a readable non-Git directory is an available workspace",
    plain.workspaceAvailable === true && plain.available === false && plain.workspaceKind === "directory" && plain.resolvedWorkspace === plainDirectory,
    plain,
  );
  let nonGitWorktreeError = "";
  try {
    const manager = new AgentRuntimeManager({
      store: new AgentRunStore({ baseDir: join(baseRoot, "plain-runtime") }),
      legacyRunner: async () => ({ output: { body: "unused" } }),
    });
    await manager.init();
    await manager.startRun({ provider: "codex", workspace: plainDirectory, workspaceMode: "worktree", prompt: "hello" });
  } catch (error) {
    nonGitWorktreeError = String(error?.message ?? error);
  }
  check("mission worktrees remain Git-only", /requires a Git repository/.test(nonGitWorktreeError), nonGitWorktreeError);
  await mkdir(repository, { recursive: true });
  await runGit(repository, ["init"]);
  await runGit(repository, ["config", "user.email", "mind-atlas-test@example.invalid"]);
  await runGit(repository, ["config", "user.name", "Mind Atlas Test"]);
  await writeFile(join(repository, "mission.txt"), "baseline\n", "utf8");
  await runGit(repository, ["add", "mission.txt"]);
  await runGit(repository, ["commit", "-m", "baseline"]);

  const source = await inspectGitWorkspace(repository);
  check("source Git workspace is inspectable", source.available && Boolean(source.repositoryId), source);
  const mission = await createMissionWorktree({
    sourceWorkspace: repository,
    baseDir: runtimeRoot,
    runId: "test-run-1234567890",
    title: "isolated mission",
  });
  const isolated = await inspectGitWorkspace(mission.path);
  check("mission worktree has a different root", isolated.gitRoot !== source.gitRoot, { source: source.gitRoot, mission: isolated.gitRoot });
  check("main checkout and mission share one repository identity", isolated.repositoryId === source.repositoryId, {
    source: source.repositoryId,
    mission: isolated.repositoryId,
  });

  await writeFile(join(mission.path, "mission.txt"), "changed by mission\n", "utf8");
  const checkpoint = await createRunCheckpoint({
    workspace: mission.path,
    changedFiles: ["mission.txt"],
    message: "test mission checkpoint",
  });
  check("checkpoint commits only attributed mission changes", checkpoint.ok && Boolean(checkpoint.commit), checkpoint);
  const afterCheckpoint = await inspectGitWorkspace(mission.path);
  check("checkpoint leaves the mission worktree clean", afterCheckpoint.dirtyCount === 0, afterCheckpoint.statusPreview);

  const reverted = await revertRunCheckpoint({ workspace: mission.path, commit: checkpoint.commit });
  check("checkpoint revert creates a new commit", reverted.ok && reverted.commit !== checkpoint.commit, reverted);
  const content = await readFile(join(mission.path, "mission.txt"), "utf8");
  check("checkpoint revert restores the pre-mission content", content.trim() === "baseline", content);

  const removed = await removeMissionWorktree({ sourceGitRoot: source.gitRoot, worktreePath: mission.path });
  check("clean mission worktree can be removed explicitly", removed.ok && !existsSync(mission.path), removed);
}

async function verifyAgentWorkspaceReducer() {
  section("Agent workspace reducer");
  const base = {
    schemaVersion: 1,
    runId: "run-reducer",
    provider: "claude",
    route: "claude-stream-json",
    createdAt: new Date().toISOString(),
  };
  let model = createRunViewModel("run-reducer");
  model = reduceRunEvent(model, {
    ...base,
    eventId: "event-1",
    sequence: 1,
    kind: "command_started",
    itemId: "command-1",
    command: "npm test",
    cwd: "C:\\repo",
  });
  model = reduceRunEvent(model, {
    ...base,
    eventId: "event-2",
    sequence: 2,
    kind: "command_output",
    itemId: "command-1",
    chunk: "first\n",
  });
  model = reduceRunEvent(model, {
    ...base,
    eventId: "event-3",
    sequence: 3,
    kind: "command_completed",
    itemId: "command-1",
    output: "final\n",
    status: "completed",
    exitCode: 0,
  });
  check("terminal events are grouped by provider item id", model.terminal.length === 1 && model.terminal[0].command === "npm test", model.terminal);
  check("terminal completion replaces the bounded final output", model.terminal[0].output === "final\n" && model.terminal[0].exitCode === 0, model.terminal[0]);

  model = reduceRunEvent(model, {
    ...base,
    eventId: "event-4",
    sequence: 4,
    kind: "subagent",
    itemId: "subagent-1",
    activity: "started",
    status: "running",
    label: "Review tests",
  });
  model = reduceRunEvent(model, {
    ...base,
    eventId: "event-5",
    sequence: 5,
    kind: "subagent",
    itemId: "subagent-1",
    activity: "completed",
    status: "completed",
    label: "Review tests",
  });
  check("sub-agent updates retain one nested identity", model.subagents.length === 1 && model.subagents[0].status === "completed", model.subagents);

  model = reduceRunEvent(model, {
    ...base,
    eventId: "event-6",
    sequence: 6,
    kind: "usage_updated",
    usage: {
      scope: "account_plan",
      authMode: "subscription",
      rateLimitType: "five_hour",
      utilization: 0.42,
      resetsAt: 123,
    },
  });
  check("Claude plan utilization survives normalization", model.usage.accountPlan?.utilization === 0.42, model.usage.accountPlan);
  check("plan allowance remains separate from provider context usage", model.usage.providerSession === null, model.usage);
}

/**
 * The agent runtime is `local-only`. These checks fail the build if any part of
 * it becomes reachable from the hosted service, which is the single most
 * dangerous regression this feature could cause.
 */
async function verifyBindingPersistence() {
  section("Workspace binding persistence");
  // The workspace binding decides whether the Code send button is enabled.
  // If the export sanitizer drops it, every branch silently re-locks after an
  // export, package save, or cloud round trip.
  const base = {
    id: "root", kind: "root", nodeType: "note", title: "Root", subtitle: "", body: "",
    author: "human", status: "needs_review", color: "#6f8cff", texture: "speckled", radius: 28,
    summary: "", nextDecision: "", tags: [], attachments: [],
    createdAt: "2026-07-29T00:00:00.000Z", updatedAt: "2026-07-29T00:00:00.000Z", children: [],
  };
  const binding = {
    gitRoot: "C:\repos\demo",
    workspaceKind: "git",
    repositoryName: "demo",
    repositoryId: "c:/repos/demo/.git",
    boundAt: "2026-07-29T00:00:00.000Z",
  };
  const execution = {
    clientRunId: "run-1",
    runtimeRunId: "rt-1",
    route: "codex-app-server",
    requestedWorkspace: "C:\repos\demo",
    workspaceMode: "worktree",
    repositoryName: "demo",
    recordedAt: "2026-07-29T00:00:00.000Z",
  };

  const exported = sanitizeNotebookForExport({ ...base, agentWorkspaceBinding: binding, agentExecution: execution });
  check("binding survives the export sanitizer", exported.agentWorkspaceBinding?.gitRoot === binding.gitRoot, exported.agentWorkspaceBinding);
  check("binding keeps its repository id", exported.agentWorkspaceBinding?.repositoryId === binding.repositoryId, exported.agentWorkspaceBinding);
  check("binding keeps its workspace kind", exported.agentWorkspaceBinding?.workspaceKind === "git", exported.agentWorkspaceBinding);
  check("execution metadata survives the export sanitizer", exported.agentExecution?.clientRunId === "run-1", exported.agentExecution);
  check("execution workspace mode is preserved", exported.agentExecution?.workspaceMode === "worktree", exported.agentExecution);

  const approvalRecord = {
    provider: "claude",
    runId: "runtime-approval-1",
    requestId: "approval-1",
    toolName: "Write",
    category: "file",
    reason: "Write the requested file",
    approveDecision: "allow",
    denyDecision: "deny",
    createdAt: "2026-08-11T00:00:00.000Z",
  };
  const approvalAction = {
    kind: "agent_approval",
    label: "Respond to approval",
    approveLabel: "Approve once",
    denyLabel: "Deny",
    provider: "claude",
    runId: approvalRecord.runId,
    requestId: approvalRecord.requestId,
    approveDecision: approvalRecord.approveDecision,
    denyDecision: approvalRecord.denyDecision,
  };
  const approvalExported = sanitizeNotebookForExport({ ...base, agentApproval: approvalRecord, action: approvalAction });
  check("approval record survives the export sanitizer", approvalExported.agentApproval?.requestId === "approval-1", approvalExported.agentApproval);
  check("pending approval action survives the export sanitizer", approvalExported.action?.kind === "agent_approval", approvalExported.action);

  const nested = sanitizeNotebookForExport({ ...base, children: [{ ...base, id: "child", agentWorkspaceBinding: binding }] });
  check("child bindings survive too", nested.children[0]?.agentWorkspaceBinding?.gitRoot === binding.gitRoot, nested.children[0]?.agentWorkspaceBinding);

  const folderBinding = sanitizeNotebookForExport({
    ...base,
    agentWorkspaceBinding: {
      gitRoot: "C:\empty-project",
      workspaceKind: "directory",
      repositoryName: "empty-project",
      boundAt: "2026-08-09T00:00:00.000Z",
    },
  });
  check(
    "a non-Git folder binding survives export",
    folderBinding.agentWorkspaceBinding?.workspaceKind === "directory"
      && folderBinding.agentWorkspaceBinding?.gitRoot === "C:\empty-project",
    folderBinding.agentWorkspaceBinding,
  );

  const malformed = sanitizeNotebookForExport({ ...base, agentWorkspaceBinding: { repositoryName: "no-git-root" }, agentExecution: { route: "x" } });
  check("a binding without a git root is dropped", malformed.agentWorkspaceBinding === undefined, malformed.agentWorkspaceBinding);
  check("execution without a client run id is dropped", malformed.agentExecution === undefined, malformed.agentExecution);
}

async function verifyModelCatalog() {
  section("Model catalogue");

  // Labels must always carry the version number the user picks by.
  const labels = {
    "claude-opus-4-8": "Claude Opus 4.8",
    "claude-opus-5": "Claude Opus 5",
    "claude-fable-5": "Claude Fable 5",
    "claude-haiku-4-5-20251001": "Claude Haiku 4.5 (2025-10-01)",
    "gpt-5.5-pro-2026-04-23": "GPT-5.5 Pro (2026-04-23)",
    "gpt-5.6-sol": "GPT-5.6 Sol",
    "deepseek-v4-pro[1m]": "DeepSeek V4 Pro [1m]",
    o3: "o3",
  };
  for (const [model, expected] of Object.entries(labels)) {
    check(`label for ${model}`, modelDisplayName(model) === expected, modelDisplayName(model));
  }
  check("a bare alias is labelled with what it resolves to", modelDisplayName("opus", "claude-opus-4-8") === "Claude Opus 4.8", modelDisplayName("opus", "claude-opus-4-8"));

  // A newer version must outrank an older version with a newer snapshot date.
  const ordered = ["claude-opus-4-5-20251101", "claude-opus-5", "claude-opus-4-1-20250805"].sort(compareModelRecency);
  check("a newer version outranks a newer snapshot date", ordered[0] === "claude-opus-5", ordered);

  // Efforts must match what the model can accept.
  const efforts = ["default", "low", "medium", "high", "max"];
  check("a reasoning model exposes every effort", effortsForModel("claude-opus-5", efforts).length === efforts.length, effortsForModel("claude-opus-5", efforts));
  check("a non-reasoning model exposes only default", JSON.stringify(effortsForModel("gpt-4.1", efforts)) === JSON.stringify(["default"]), effortsForModel("gpt-4.1", efforts));
  check("deepseek chat is treated as non-reasoning", JSON.stringify(effortsForModel("deepseek-chat", efforts)) === JSON.stringify(["default"]));
  check("an unavailable preferred effort falls back", defaultEffortForModel("gpt-4.1", efforts, "high") === "default", defaultEffortForModel("gpt-4.1", efforts, "high"));

  const now = Date.now();
  const nativeClaudeModels = extractClaudeSubscriptionModels({
    clientDataCacheSlots: {
      oldOpus: { model: "claude-opus-4-8", at: now - 1000 },
      currentOpus: { model: "claude-opus-5", at: now },
      currentSonnet: { model: "claude-sonnet-5", at: now },
    },
    // A rollout option is not proof that the account receives that model.
    additionalModelOptionsCache: [{ value: "claude-fable-5" }],
  }, now);
  check("Claude native discovery keeps the newest observed model per family", nativeClaudeModels.includes("claude-opus-5") && !nativeClaudeModels.includes("claude-opus-4-8"), nativeClaudeModels);
  check("Claude rollout-only options are not presented as usable models", !nativeClaudeModels.includes("claude-fable-5"), nativeClaudeModels);

  // Live discovery, with a fake provider so the gate never needs network.
  const calls = [];
  const catalog = createModelCatalog({
    cacheMs: 60_000,
    providers: [
      { id: "live", kind: "openai", baseUrl: "https://example.test/v1", apiKey: "k", fallbackModels: ["pinned-1"], accept: () => true },
      { id: "broken", kind: "openai", baseUrl: "https://example.test/v1", apiKey: "k", fallbackModels: ["fallback-1"] },
      { id: "nokey", kind: "anthropic", baseUrl: "https://example.test", fallbackModels: ["configured-1"] },
    ],
    fetchImpl: async (url) => {
      calls.push(url);
      if (calls.length === 2) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "gpt-5.9" }, { id: "gpt-5.8" }] }) };
    },
  });

  const live = await catalog.get("live");
  check("live discovery is used when it succeeds", live.source === "live", live);
  check("live discovery keeps pinned configured models", live.models.includes("pinned-1"), live.models);
  check("live discovery separates provider-confirmed models from configured fallbacks", live.liveModels.includes("gpt-5.9") && !live.liveModels.includes("pinned-1"), live.liveModels);
  check("live discovery sorts newest first", live.models[0] === "gpt-5.9", live.models);

  const broken = await catalog.get("broken");
  check("an HTTP error falls back to the configured list", broken.source === "configured" && broken.models.includes("fallback-1"), broken);
  check("an HTTP error never labels fallback models as provider-confirmed", broken.liveModels.length === 0, broken.liveModels);
  check("the fallback states why it is not live", /HTTP 503/.test(broken.error), broken.error);

  const nokey = await catalog.get("nokey");
  check("a provider without a credential is never fetched", nokey.source === "configured", nokey);
  check("a missing credential is reported", /credential/i.test(nokey.error), nokey.error);

  const cached = await catalog.get("live");
  check("a cached entry is not refetched", cached === live && calls.length === 2, calls.length);
  catalog.stop();

  // The native Claude state keeps only its last few models. What the bridge
  // saw once stays proof for 120 days, so Fable does not come and go.
  const day = 24 * 60 * 60 * 1000;
  const kept = mergeClaudeModelObservations([], collectClaudeModelObservations({
    clientDataCacheSlots: { fable: { model: "claude-fable-5-2", at: now - 10 * day } },
  }, now), now);
  const pushedOut = collectClaudeModelObservations({
    clientDataCacheSlots: { opus: { model: "claude-opus-5-5", at: now }, sonnet: { model: "claude-sonnet-5-5", at: now } },
  }, now);
  const remembered = newestClaudeModelPerFamily(mergeClaudeModelObservations(kept, pushedOut, now));
  check("a Claude model the native clients used stays after it leaves their state", remembered.includes("claude-fable-5-2") && remembered.includes("claude-opus-5-5") && remembered.includes("claude-sonnet-5-5"), remembered);
  const expired = mergeClaudeModelObservations([{ model: "claude-fable-5-2", at: now - 121 * day }], pushedOut, now);
  check("a kept Claude model is forgotten after 120 days", !expired.some((entry) => entry.model === "claude-fable-5-2"), expired);
  const twice = mergeClaudeModelObservations([{ model: "claude-opus-5-5", at: now - day }], pushedOut, now);
  check("a kept Claude model is kept once, at its latest sighting", twice.filter((entry) => entry.model === "claude-opus-5-5").length === 1 && twice.find((entry) => entry.model === "claude-opus-5-5").at === now, twice);
  check("kept entries that are not Claude models are dropped", mergeClaudeModelObservations([{ model: "gpt-5.5", at: now }, { model: "claude-opus-5-5" }], [], now).length === 0);

  // Listed is not usable: each listed Anthropic model is sent one token first.
  const probes = [];
  let answers = { "claude-fable-5-2": 200, "claude-mythos-1": 403, "claude-opus-5-5": 200, "claude-sonnet-5-5": 429, "claude-haiku-5-5": 200 };
  const anthropicCatalog = createModelCatalog({
    providers: [{ id: "anthropic", kind: "anthropic", baseUrl: "https://example.test/", apiKey: "k", fallbackModels: [] }],
    fetchImpl: async (url, options) => {
      if (url.endsWith("/v1/models?limit=200")) {
        return { ok: true, status: 200, json: async () => ({ data: Object.keys(answers).map((id) => ({ id })) }) };
      }
      const body = JSON.parse(options.body);
      probes.push({ url, model: body.model, maxTokens: body.max_tokens, key: options.headers["x-api-key"] });
      const status = answers[body.model] ?? 404;
      return { ok: status < 300, status, text: async () => (status < 300 ? "{}" : `{"error":{"type":"permission_error"}}`) };
    },
  });
  const listed = (await anthropicCatalog.get("anthropic")).liveModels;
  check("before probing no listed model counts as usable", anthropicCatalog.accessible("anthropic", listed).length === 0);
  await anthropicCatalog.ensureAccess("anthropic", listed);
  const usable = anthropicCatalog.accessible("anthropic", listed);
  check("a listed model that answers one token is offered (Fable 5.2)", usable.includes("claude-fable-5-2"), usable);
  check("the 5.5 models stay offered", ["claude-opus-5-5", "claude-haiku-5-5"].every((model) => usable.includes(model)), usable);
  check("a listed model the key may not use is not offered", !usable.includes("claude-mythos-1"), usable);
  check("a rate-limited first probe does not hide the model", usable.includes("claude-sonnet-5-5"), usable);
  check("the probe is one token on the messages endpoint with the catalog's key", probes.length === 5 && probes.every((probe) => probe.url === "https://example.test/v1/messages" && probe.maxTokens === 1 && probe.key === "k"), probes);
  await anthropicCatalog.ensureAccess("anthropic", listed);
  check("an answered probe is not repeated while it is fresh", probes.length === 5, probes.length);
  const state = anthropicCatalog.accessState("anthropic", "claude-mythos-1");
  state.expiresAt = 0;
  answers = { ...answers, "claude-mythos-1": 529 };
  await anthropicCatalog.ensureAccess("anthropic", listed);
  check("an outage does not turn a refused model into an offered one", !anthropicCatalog.accessible("anthropic", listed).includes("claude-mythos-1") && probes.length === 6, probes.length);
  anthropicCatalog.configure("anthropic", { apiKey: "other" });
  check("a new key must prove its access again", anthropicCatalog.accessible("anthropic", listed).length === 0);
  const unprobed = createModelCatalog({ providers: [{ id: "openai", kind: "openai", baseUrl: "https://example.test/v1", apiKey: "k", fallbackModels: [] }], fetchImpl: async () => { throw new Error("must not be called"); } });
  await unprobed.ensureAccess("openai", ["gpt-5.5"]);
  check("only Anthropic models are probed", unprobed.accessible("openai", ["gpt-5.5"]).length === 0);
}

async function verifyModeSafety() {
  section("Mode safety (local-only enforcement)");
  const repoRoot = new URL("..", import.meta.url);
  const readRepoFile = async (relative) => await readFile(new URL(relative, repoRoot), "utf8");

  const hostedService = await readRepoFile("server/mind-atlas-service.mjs");
  check("hosted service does not import the agent runtime", !/agent-runtime/.test(hostedService));
  check("hosted service exposes no agent run routes", !/\/api\/agent-(runs|capabilities|runtime)/.test(hostedService));
  check("hosted service does not spawn Codex or Claude Code", !/codex\s+app-server|--output-format\s+stream-json/.test(hostedService));

  const runtimeClient = await readRepoFile("src/agentRuntime/runtimeClient.ts");
  check("browser client gates on hosted mode", /isHostedServiceMode\(\)/.test(runtimeClient));
  check("browser client refuses hosted calls", /assertLocal\(\)/.test(runtimeClient));
  const exportedFunctions = [...runtimeClient.matchAll(/export async function (\w+)/g)].map((match) => match[1]);
  const guarded = exportedFunctions.filter((name) => {
    const body = runtimeClient.slice(runtimeClient.indexOf(`export async function ${name}`));
    return body.slice(0, 400).includes("assertLocal()");
  });
  check("every exported runtime call asserts local mode", guarded.length === exportedFunctions.length, {
    exported: exportedFunctions.length,
    guarded: guarded.length,
    missing: exportedFunctions.filter((name) => !guarded.includes(name)),
  });

  const workspace = await readRepoFile("src/components/agentRun/AgentRunWorkspace.tsx");
  check("workspace renders nothing without the local runtime", /if \(!isAgentRuntimeAvailable\(\)\) return null;/.test(workspace));
  check("runtime controls follow discovered steering support", /disabled=\{busy \|\| !canSteer/.test(workspace));
  check("runtime controls follow discovered compaction support", /disabled=\{busy \|\| !canCompact/.test(workspace));
  // Match real usage (`dangerouslySetInnerHTML=` / `:`), not the word appearing
  // in a comment that explains why it is absent.
  const unsafeHtml = /dangerouslySetInnerHTML\s*[=:]|\.innerHTML\s*=/;
  for (const file of ["MarkdownView.tsx", "AgentRunWorkspace.tsx", "AgentRunWorkspaceHost.tsx"]) {
    const source = await readRepoFile(`src/components/agentRun/${file}`);
    check(`${file} never assigns raw HTML`, !unsafeHtml.test(source));
  }

  const app = await readRepoFile("src/App.tsx");
  check("App gates the workspace on public service mode", /publicServiceMode \? null : <AgentRunWorkspaceHost \/>/.test(app));

  const textPartner = await readRepoFile("src/ai/textPartnerClient.ts");
  const voiceTools = await readRepoFile("src/voice/voiceTools.ts");
  const realtimeClient = await readRepoFile("src/ai/realtimeClient.ts");
  check(
    "Chat and Realtime always expose the Mind Atlas web-search tool",
    /const tools = getVoiceToolDefinitions\(\)/.test(textPartner) &&
      /name: "web_search"/.test(voiceTools) &&
      /tools: getVoiceToolDefinitions\(\)/.test(realtimeClient),
  );

  const commandDock = await readRepoFile("src/components/CommandDock.tsx");
  check("Code requests require an explicit Atlas-to-workspace binding", /Bind this branch/.test(commandDock) && /Bind this folder/.test(commandDock) && /agentRepositoryReady/.test(commandDock));
  check(
    "Code accepts inspected non-Git folders without enabling Git-only worktrees",
    /workspaceAvailable/.test(commandDock)
      && /Git features unavailable/.test(commandDock)
      && /disabled=\{inspectedWorkspaceKind === "directory"\}/.test(commandDock)
      && /setCodexSettings\(\{ workspaceMode: "shared" \}\)/.test(commandDock)
      && /setClaudeSettings\(\{ workspaceMode: "shared" \}\)/.test(commandDock),
  );
  check("Claude browser control is capability-gated", /disabled=\{!claudeBrowserSupported\}/.test(commandDock));
  check("Code model refresh uses backend-specific intervals", /CODE_MODEL_REFRESH_MS/.test(commandDock) && /getCodexOptions\(\{ refresh: codeBackendSelection \}\)/.test(commandDock));
  check(
    "Code preflight errors create visible request and error nodes",
    /recordBlockedSubmission\(modelDiscoveryBlockReason\)/.test(commandDock) &&
      /recordAiSubmissionError\(trimmed, mode, message\)/.test(commandDock) &&
      /disabled=\{!value\.trim\(\)\}/.test(commandDock),
  );
  check("Code model fields render explicit error states", /model-discovery-error/.test(commandDock) && /ERROR:/.test(commandDock));

  const workspaceHost = await readRepoFile("src/components/agentRun/AgentRunWorkspaceHost.tsx");
  check("a hidden run workspace keeps a persistent reopen launcher", /agent-workspace-launcher/.test(workspaceHost) && /Agent runs/.test(workspaceHost));

  const localBridge = await readRepoFile("scripts/mind-atlas-bridge.mjs");
  check("Claude browser requests require the subscription route", /browser: provider === "claude" && settings\.authMode === "subscription" && settings\.browser === true/.test(localBridge));
  check(
    "all Claude execution routes apply the fixed web-tool policy",
    /appendClaudeDefaultWebToolArgs\(args\)/.test(localBridge) &&
      /appendClaudeDefaultWebToolArgs\(args[,)]/.test(await readRepoFile("scripts/agent-runtime/claude-adapter.mjs")),
  );
  check(
    "Codex app-server and exec fallback force live web search",
    /const codexLiveWebSearchConfig = 'web_search="live"'/.test(localBridge) &&
      /\[codexBin, "app-server", "-c", codexLiveWebSearchConfig\]/.test(localBridge) &&
      /"-c",\s*codexLiveWebSearchConfig,\s*"exec"/.test(localBridge),
  );
  check("Code model refresh is scoped by backend", /createCodexOptionsResponse\(url\.searchParams\.get\("refresh"\) \?\? ""\)/.test(localBridge));
  check("All Code execution routes fail closed when model discovery is unavailable", /await assertCodeModelAvailable\("codex", settings, settings\.model\)/.test(localBridge) && /await assertCodeModelAvailable\("claude", settings, settings\.model\)/.test(localBridge) && /model discovery failed/.test(localBridge));
  check(
    "Code runs have no Mind Atlas elapsed-time limit",
    /const terminal = await waitForAgentRuntimeTerminal\(runId\)/.test(localBridge) &&
      /runProcess\(command, args, prompt, null, settings\.workspace\)/.test(localBridge) &&
      /runProcess\(commandSpec\.command, commandSpec\.args, boundedPrompt, null, settings\.workspace/.test(localBridge) &&
      !/MIND_ATLAS_CODEX_TIMEOUT_MS|MIND_ATLAS_CLAUDE_TIMEOUT_MS|Agent run timed out/.test(localBridge),
  );
  check(
    "Code settings do not expose a timeout control",
    !/claude-timeout-field|claudeSettings\.timeoutMs|codexSettings\.timeoutMs/.test(commandDock),
  );
  check("Claude API code options use only provider-confirmed models", /function providerCodeModels\(entry, providerId[\s\S]{0,180}entry\.liveModels/.test(localBridge));
  check(
    "Claude API code options offer what the key may use, not a list of names, and keep older versions",
    /return modelCatalog\.accessible\("anthropic", anthropicListedModels\(models\)\)/.test(localBridge) &&
      /ensureAnthropicModelAccess\(\{ force: refreshScope === "claude-api" \}\)/.test(localBridge) &&
      /providerId === "anthropic"\s*\? await ensureAnthropicModelAccess\(\)/.test(localBridge) &&
      !/family !== "fable" && family !== "mythos"/.test(localBridge) &&
      !/newestByFamily\.set\(family, model\)/.test(localBridge),
  );
  check(
    "Claude plan code options list the API's models, and rollout families only once the native clients used them",
    /anthropicListedModels\(anthropic\.liveModels \?\? \[\]\)\.filter\(\(model\) => !isPlanRolloutFamily\(model\)\)/.test(localBridge) &&
      /const native = readClaudeNativeModels\(\)/.test(localBridge) &&
      /mergeClaudeModelObservations\(kept, observed, now\)/.test(localBridge) &&
      !/CLAUDE_FAMILY_ALIASES/.test(localBridge),
  );

  const atlasStore = await readRepoFile("src/store/atlasStore.ts");
  const claudeAuthRecovery = await readRepoFile("scripts/agent-runtime/claude-auth-recovery.mjs");
  check(
    "Claude plan rejection creates an actionable error node",
    /describeClaudePlanLimit/.test(atlasStore) &&
      /Claude Code Pro usage limit/.test(atlasStore) &&
      /throw new BridgeError\(429, terminalFailureText\)/.test(localBridge),
  );
  check(
    "Claude plan rejection schedules a reminder for its reset time",
    /reminderAt: claudePlanLimit\?\.reminderAt/.test(atlasStore) &&
      /A Mind Atlas reminder has been set for this reset time\./.test(atlasStore) &&
      /parsedResetAt\.toISOString\(\)/.test(atlasStore),
  );
  check(
    "revoked Claude OAuth errors auto-recover before creating a fallback error node",
    /describeClaudeAuthenticationFailure/.test(atlasStore) &&
      /oauth access token has been revoked/.test(atlasStore) &&
      /claude auth login/.test(atlasStore) &&
      /claude auth logout/.test(atlasStore) &&
      /createClaudeAuthRecovery/.test(localBridge) &&
      /authRecoveryAttempted/.test(await readRepoFile("scripts/agent-runtime/claude-adapter.mjs")) &&
      /powershell\.exe/.test(claudeAuthRecovery) &&
      /manifest\.status === "failed"[\s\S]{0,240}oauth access token has been revoked/.test(localBridge) &&
      /throw new BridgeError\(401, terminalFailureText\)/.test(localBridge),
  );

  const bridgeRoutes = await readRepoFile("scripts/agent-runtime/bridge-routes.mjs");
  check("mutating agent routes require an allowed Origin", /if \(mutating && !originAllowed\(/.test(bridgeRoutes));
  check("run creation checks the workspace allow-list", /isAllowedWorkspace\(/.test(bridgeRoutes));
  check("legacy inbox and ack routes are left to the bridge", /path === "\/api\/agent-runs\/inbox" \|\| path === "\/api\/agent-runs\/ack"/.test(bridgeRoutes));

  await verifyRunStreamLifecycle(runtimeClient);
}

/**
 * A finished run can never emit another event. Streaming it must replay and
 * close: an open socket per viewer leaks a connection and a heartbeat timer,
 * and it keeps the page permanently busy for anything awaiting network idle.
 */
async function verifyRunStreamLifecycle(client) {
  const openStream = (manifest, listeners) => {
    const request = new EventEmitter();
    request.method = "GET";
    request.headers = {};
    const response = new EventEmitter();
    response.chunks = [];
    response.ended = false;
    response.writeHead = () => response;
    response.write = (chunk) => { response.chunks.push(String(chunk)); return true; };
    response.end = () => { response.ended = true; };
    response.setHeader = () => {};
    const manager = {
      describeRun: async () => ({ manifest, final: null }),
      replay: async () => [],
      subscribe: (_runId, listener) => {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
    };
    const handle = createAgentRuntimeRoutes({
      manager,
      handoff: {},
      isAllowedOrigin: () => true,
      isAllowedWorkspace: () => ({ ok: true }),
    });
    const url = new URL(`http://127.0.0.1/api/agent-runs/${manifest.runId}/events?since=0`);
    return { request, response, done: handle(request, response, url) };
  };

  const finishedListeners = [];
  const finished = openStream({ runId: "run-finished", status: "completed" }, finishedListeners);
  await finished.done;
  const finishedBody = finished.response.chunks.join("");
  check("a finished run's stream is closed after replay", finished.response.ended === true, finishedBody);
  check("the client is told the stream ended on purpose", /event: end/.test(finishedBody), finishedBody);
  check("a finished run leaves no live subscription behind", finishedListeners.length === 0, finishedListeners.length);

  const liveListeners = [];
  const live = openStream({ runId: "run-live", status: "running" }, liveListeners);
  await live.done;
  check("a running run's stream stays open", live.response.ended === false);
  check("a running run keeps a live subscription", liveListeners.length > 0, liveListeners.length);

  // A command or tool finishing also says "completed". It is not the run's
  // end: closing on it cut live streams in the middle of runs (2026-10-07).
  for (const listener of [...liveListeners]) listener({ kind: "command_completed", sequence: 2, status: "completed" });
  for (const listener of [...liveListeners]) listener({ kind: "tool_completed", sequence: 3, status: "completed" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  check("a finished command does not close a running run's stream", live.response.ended === false, live.response.chunks.join(""));

  // The run finishes while this connection is open.
  for (const listener of [...liveListeners]) listener({ kind: "lifecycle", sequence: 4, status: "completed", final: true });
  const closedInTime = await waitFor(async () => live.response.ended === true, 2000);
  const liveBody = live.response.chunks.join("");
  check("a run that finishes mid-stream closes its connection", closedInTime, liveBody);
  check("the terminal close is announced to the client", /event: end/.test(liveBody), liveBody);
  check("no subscription survives the close", liveListeners.length === 0, liveListeners.length);

  check("the client does not reconnect after a deliberate stream end", /frameType === "end"/.test(client) && /if \(ended\) \{[\s\S]{0,80}onClose/.test(client));

  // Resetting the backoff on every successful connect turned a stream that
  // closed immediately into an unbounded reconnect loop (measured at ~2.5
  // requests per second, forever). Connecting is not progress.
  check(
    "the reconnect backoff only resets when a stream made progress",
    !/if \(!response\.ok \|\| !response\.body\)[\s\S]{0,120}\n\s*attempt = 0;/.test(client)
      && /deliveredEvent \|\| Date\.now\(\) - openedAt >= HEALTHY_STREAM_MS\) attempt = 0;/.test(client),
  );
  check("a closed subscription never schedules another retry", !/handlers\.onError[\s\S]{0,80}\n\s*scheduleRetry\(\);/.test(client));

  section("Codex reasoning summaries and the Windows sandbox");
  check("Codex is asked for reasoning summaries by default", codexReasoningSummary({}) === "auto");
  check("a known summary setting is honoured", codexReasoningSummary({ MIND_ATLAS_CODEX_REASONING_SUMMARY: "Concise" }) === "concise");
  check("an unknown summary setting falls back to auto", codexReasoningSummary({ MIND_ATLAS_CODEX_REASONING_SUMMARY: "everything" }) === "auto");
  const adapterSource = await readFile(new URL("./agent-runtime/codex-adapter.mjs", import.meta.url), "utf8");
  check("turn/start carries the summary setting", /request\("turn\/start", \{[\s\S]{0,600}summary: codexReasoningSummary\(\)/.test(adapterSource));
  const bridgeSource = await readFile(new URL("./mind-atlas-bridge.mjs", import.meta.url), "utf8");
  check(
    "a Codex run whose Windows sandbox fails is never rerun without the sandbox",
    !/sandbox: "danger-full-access",\s*fullAccessApproved: true,\s*sandboxFallbackFrom/.test(bridgeSource)
      && /not retrying without the sandbox/.test(bridgeSource),
  );

  section("The way back to an OpenCEO office");
  check("an office on this machine is accepted", acceptedReturnUrl("http://localhost:3000/") === "http://localhost:3000/");
  check("another site is refused", acceptedReturnUrl("https://example.com/") === null);
  check("a script URL is refused", acceptedReturnUrl("javascript:alert(1)") === null);
  check("only a link from OpenCEO counts", returnUrlFromSearch("?return=http%3A%2F%2Flocalhost%3A3000%2F") === null);
  check(
    "a link from OpenCEO names the office",
    returnUrlFromSearch("?from=openceo&return=http%3A%2F%2F127.0.0.1%3A3000%2F") === "http://127.0.0.1:3000/",
  );
  const kept = new Map();
  const storage = { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
  readOpenCeoReturn("?from=openceo&return=http%3A%2F%2Flocalhost%3A3000%2F", storage);
  check("the office survives a reload in the same tab", readOpenCeoReturn("", storage) === "http://localhost:3000/");
  const appSource = await readFile(new URL("../src/App.tsx", import.meta.url), "utf8");
  check(
    "the hosted public service never offers the way back",
    /useState<string \| null>\(\(\) => \{\s*if \(publicServiceMode \|\| typeof window === "undefined"\) return null;/.test(appSource),
  );
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

await main();
