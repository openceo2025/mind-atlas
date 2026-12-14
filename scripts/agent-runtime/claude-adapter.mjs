// Claude Code adapter: `claude -p --output-format stream-json` normalized into
// the shared Mind Atlas run event model.
//
// Mode: local-only.
//
// Verified against Claude Code 2.1.178 (see docs/local-agent-poc-results.md):
// - `system/init` carries session_id, model, tools, mcp_servers, slash_commands,
//   skills, agents, permissionMode, apiKeySource, claude_code_version;
// - partial deltas arrive as `stream_event` wrapping Anthropic stream events;
// - `result` carries usage, total_cost_usd and modelUsage[model].contextWindow;
// - `rate_limit_event` carries plan allowance, which is NOT context usage;
// - with `--input-format stream-json --permission-prompt-tool stdio`, provider
//   approvals arrive as `control_request` frames and are answered with
//   `control_response` frames on the same stdin/stdout channel;
// - killing the process yields no `result` line, so the terminal event must be
//   synthesized locally.

import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isClaudeOAuthAuthenticationError } from "./claude-auth-recovery.mjs";
import { appendClaudeDefaultWebToolArgs, appendClaudeWithheldToolArgs, CLAUDE_ATLAS_TOOLS } from "./claude-cli-policy.mjs";
import { boundText, reduceCapabilities } from "./types.mjs";

const FILE_WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "ApplyPatch"]);
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
const MAX_TOOL_DETAIL_CHARS = 4000;
const MAX_TOOL_RESULT_CHARS = 20_000;

export class ClaudeAdapter {
  /**
   * @param {{ buildCommand: (args: string[]) => { command: string, args: string[] },
   *           buildEnv: (settings: object) => NodeJS.ProcessEnv,
   *           reauthenticate?: (options: { workspace: string }) => Promise<{ ok: boolean, detail?: string }>,
   *           workspace: string,
   *           probeAuth: (settings: object) => Promise<{ loggedIn: boolean, detail?: object }> }} options
   */
  constructor(options) {
    this.id = "claude";
    this.options = options;
    /** @type {Map<string, ClaudeRunProcess>} */
    this.runs = new Map();
    this.capabilitiesCache = new Map();
    /** Cached result of the `--chrome` option probe. */
    this.chromeFlagCache = undefined;
  }

  async probe(settings = {}) {
    try {
      const env = this.options.buildEnv({ ...settings, authMode: settings.authMode ?? "subscription" });
      const spec = this.options.buildCommand(["--version"]);
      const result = await runOnce(spec, env, this.options.workspace, 15_000);
      const version = String(result.stdout ?? "").trim().split(/\s+/)[0] ?? "";
      return {
        ok: result.exitCode === 0,
        route: "claude-stream-json",
        runtimeVersion: version,
        supportsChromeFlag: await this.#probeChromeFlag(env),
        detail: result.stderr.slice(0, 300),
      };
    } catch (error) {
      return { ok: false, route: "claude-json", reason: String(error?.message ?? error).slice(0, 400) };
    }
  }

  /**
   * Browser support is detected from the installed CLI's own option list, not
   * from documentation. `--chrome` exists on builds that ship the Claude in
   * Chrome integration.
   */
  async #probeChromeFlag(env) {
    if (this.chromeFlagCache !== undefined) return this.chromeFlagCache;
    try {
      const spec = this.options.buildCommand(["--help"]);
      const result = await runOnce(spec, env, this.options.workspace, 20_000);
      this.chromeFlagCache = /(^|\s)--chrome(\s|$)/m.test(String(result.stdout ?? ""));
    } catch {
      this.chromeFlagCache = false;
    }
    return this.chromeFlagCache;
  }

  /**
   * Claude capability discovery needs a real `system/init` frame. A cheap probe
   * run is used and cached per auth route so the picker is never populated from
   * hardcoded strings.
   */
  async discoverCapabilities(settings = {}) {
    const authMode = settings.authMode === "subscription" ? "subscription" : "api";
    const cacheKey = `${authMode}:${settings.workspace ?? this.options.workspace}`;
    const cached = this.capabilitiesCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.value;

    const probe = await this.probe(settings);
    if (!probe.ok) {
      const value = reduceCapabilities({
        provider: "claude",
        route: "claude-json",
        available: false,
        models: [],
        permissionModes: [],
        sandboxModes: [],
        supports: {},
        unavailableReasons: { streaming: probe.reason ?? "Claude Code CLI did not respond to --version" },
      });
      this.capabilitiesCache.set(cacheKey, { at: Date.now(), value });
      return value;
    }

    let init = null;
    try {
      init = await this.#probeInit(settings);
    } catch {
      init = null;
    }

    const authIsSubscription = authMode === "subscription";
    const slashCommands = Array.isArray(init?.slash_commands) ? init.slash_commands.map(String) : [];
    const value = reduceCapabilities({
      provider: "claude",
      route: "claude-stream-json",
      available: true,
      runtimeVersion: String(init?.claude_code_version ?? probe.runtimeVersion ?? ""),
      authMode,
      workspace: settings.workspace ?? this.options.workspace,
      // The installed CLI reports the model it will actually use; Mind Atlas
      // presets remain available but the runtime value is authoritative.
      models: init?.model ? [{ id: String(init.model), model: String(init.model), displayName: String(init.model), isDefault: true, supportedEfforts: [], inputModalities: [] }] : [],
      permissionModes: init?.permissionMode
        ? [{ id: String(init.permissionMode), label: String(init.permissionMode) }]
        : [],
      sandboxModes: [],
      tools: Array.isArray(init?.tools) ? init.tools.map(String) : [],
      mcpServers: Array.isArray(init?.mcp_servers) ? init.mcp_servers : [],
      skills: Array.isArray(init?.skills) ? init.skills.map((name) => ({ name: String(name), description: "" })) : [],
      agents: Array.isArray(init?.agents) ? init.agents.map(String) : [],
      slashCommands,
      apiKeySource: String(init?.apiKeySource ?? ""),
      supports: {
        streaming: true,
        interrupt: true,
        resume: true,
        fork: true,
        compact: slashCommands.includes("compact"),
        mcp: Array.isArray(init?.mcp_servers) && init.mcp_servers.length > 0,
        skills: Array.isArray(init?.skills) && init.skills.length > 0,
        subagents: Array.isArray(init?.agents) && init.agents.length > 0,
        // Verified against the installed CLI's stdio permission bridge. This
        // is a provider approval channel, not a blanket permission grant.
        approvals: true,
        // /desktop is not present on the verified build; never advertise it
        // from documentation alone.
        nativeDesktopHandoff: authIsSubscription && slashCommands.includes("desktop"),
        nativeCliHandoff: true,
        images: Array.isArray(init?.tools) && init.tools.includes("Read"),
        // Official behaviour: Claude in Chrome requires direct Claude plan
        // authentication, so an API or third-party route never advertises it
        // merely because the flag exists.
        browser: authIsSubscription && probe.supportsChromeFlag === true,
      },
      unavailableReasons: {
        steer: "Claude print mode has no verified mid-turn steering channel; Mind Atlas queues a follow-up run instead.",
        approvals: "",
        userQuestions: "Claude print mode does not surface interactive questions to a non-TTY client.",
        nativeDesktopHandoff: slashCommands.includes("desktop")
          ? ""
          : "The installed Claude Code build does not report a /desktop command.",
        browser: authIsSubscription
          ? (probe.supportsChromeFlag
            ? ""
            : "The installed Claude Code build does not expose a --chrome option.")
          : "Claude in Chrome requires direct Claude plan authentication, not an API key or third-party provider.",
      },
    });
    this.capabilitiesCache.set(cacheKey, { at: Date.now(), value });
    return value;
  }

  async #probeInit(settings) {
    return await new Promise((resolve, reject) => {
      const spec = this.options.buildCommand(["-p", "--output-format", "stream-json", "--verbose"]);
      const child = spawn(spec.command, spec.args, {
        cwd: settings.workspace || this.options.workspace,
        env: this.options.buildEnv(settings),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let buffer = "";
      let settled = false;
      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill(); } catch {}
        if (error) reject(error);
        else resolve(value);
      };
      const timer = setTimeout(() => finish(null, new Error("Claude capability probe timed out")), 45_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed?.type === "system" && parsed?.subtype === "init") finish(parsed);
          } catch {
            // ignore
          }
        }
      });
      child.on("error", (error) => finish(null, error));
      child.on("close", () => finish(null, new Error("Claude capability probe closed before init")));
      // A trivial prompt is enough to emit `system/init`; the process is killed
      // as soon as that frame arrives so no model turn is billed.
      child.stdin.write("ping");
      child.stdin.end();
    });
  }

  /**
   * @param {"new"|"resume"|"fork"} mode
   */
  async startRun(mode, request, sink) {
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool",
      "stdio",
    ];
    appendClaudeDefaultWebToolArgs(args, request.mcpConfigPath
      ? [
          ...(request.atlasMcpServer ? [CLAUDE_ATLAS_TOOLS] : []),
          ...(Array.isArray(request.extraMcpServers) ? request.extraMcpServers.map((one) => `mcp__${one.name}`) : []),
        ]
      : []);
    const settings = request.claudeSettings ?? {};
    // Additive per-run MCP config. The user's own global MCP servers stay
    // available because `--strict-mcp-config` is deliberately not used.
    if (request.mcpConfigPath) args.push("--mcp-config", request.mcpConfigPath);
    // Browser control is opt-in per run and only when the installed build and
    // the auth route both support it.
    if (request.browser === true && settings.authMode === "subscription" && this.chromeFlagCache === true) {
      args.push("--chrome");
    }
    if (settings.authMode === "subscription" && settings.model) args.push("--model", settings.model);
    if (settings.reasoningEffort && settings.reasoningEffort !== "default") args.push("--effort", settings.reasoningEffort);
    if (settings.permissionMode && settings.permissionMode !== "default") args.push("--permission-mode", settings.permissionMode);
    // MCP servers the run must not have, by whole server (OpenCEO ADR 0168).
    appendClaudeWithheldToolArgs(args, settings.disallowedTools);
    // The instructions go in a file, never on the command line: Windows
    // refuses a command line over 32,767 characters (spawn ENAMETOOLONG), and
    // an employee's brief grows past that. The file is removed when the run
    // ends.
    let instructionsFile = "";
    if (request.instructions) {
      instructionsFile = writeInstructionsFile(
        this.options.instructionsDir ?? join(tmpdir(), "mind-atlas-claude-instructions"),
        sink.runId,
        // The bridge has bounded them already, with a note of the cut.
        boundText(String(request.instructions), MAX_INSTRUCTIONS_CHARS + 200),
      );
      args.push("--append-system-prompt-file", instructionsFile);
    }
    let sessionAction = mode;
    if ((mode === "resume" || mode === "fork") && request.session?.sessionId) {
      args.push("--resume", request.session.sessionId);
      if (mode === "fork") args.push("--fork-session");
    } else if (mode !== "new") {
      sessionAction = "new";
    }

    const spec = this.options.buildCommand(args);
    const runProcess = new ClaudeRunProcess({
      adapter: this,
      sink,
      sessionAction,
      requestedSessionId: request.session?.sessionId ?? "",
      workspace: request.workspace || this.options.workspace,
      // A tool that waits on another agent's whole answer needs longer than
      // Claude Code's default MCP tool timeout.
      env: withMcpToolTimeout(this.options.buildEnv(settings), request.extraMcpServers),
      spec,
      prompt: String(request.prompt ?? ""),
      authMode: settings.authMode === "subscription" ? "subscription" : "api",
      reauthenticate: this.options.reauthenticate,
      instructionsFile,
      // Only where a person answers the requests (Claude Code 2.1.337 /
      // Agent SDK 0.3.339): an action auto mode cannot check comes to
      // can_use_tool, marked, instead of ending the run with is_error.
      askWhenAutoModeCannotCheck:
        settings.permissionMode === "auto"
        && (settings.askWhenAutoModeCannotCheck === true || settings.askWhenAutoModeCannotCheck === "true"),
      // Keep the run open while Claude's background work is live, so the
      // turn Claude starts when it finishes is part of this run.
      waitForBackground: settings.waitForBackground === true || settings.waitForBackground === "true",
      backgroundHoldMs: this.options.backgroundHoldMs,
      backgroundSettleMs: this.options.backgroundSettleMs,
    });
    this.runs.set(sink.runId, runProcess);
    runProcess.start();
    return {
      provider: "claude",
      route: "claude-stream-json",
      runId: sink.runId,
      sessionAction,
    };
  }

  async steer(runId) {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, reason: "unsupported", detail: "No active Claude run." };
    return {
      ok: false,
      reason: "unsupported",
      detail: "Claude print mode has no verified mid-turn steering channel. Stop this run and send a follow-up, or hand off to the native CLI.",
    };
  }

  async interrupt(runId) {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, reason: "unsupported", detail: "No active Claude run." };
    run.stop();
    return { ok: true };
  }

  async resolveApproval(runId, requestId, decision) {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, reason: "unsupported", detail: "No active Claude run." };
    return await run.resolveApproval(requestId, decision);
  }

  async resolveUserInput() {
    return { ok: false, reason: "unsupported", detail: "Claude print mode does not raise interactive questions." };
  }

  release(runId) {
    this.runs.delete(runId);
  }

  close() {
    for (const run of this.runs.values()) run.stop(true);
    this.runs.clear();
  }
}

class ClaudeRunProcess {
  constructor({ adapter, sink, sessionAction, requestedSessionId, workspace, env, spec, prompt, authMode, reauthenticate, instructionsFile = "", askWhenAutoModeCannotCheck = false, waitForBackground = false, backgroundHoldMs, backgroundSettleMs }) {
    this.adapter = adapter;
    this.askWhenAutoModeCannotCheck = askWhenAutoModeCannotCheck === true;
    this.waitForBackground = waitForBackground === true;
    this.backgroundHoldMs = Number.isFinite(backgroundHoldMs) ? backgroundHoldMs : CLAUDE_BACKGROUND_HOLD_MS;
    this.backgroundSettleMs = Number.isFinite(backgroundSettleMs) ? backgroundSettleMs : CLAUDE_BACKGROUND_SETTLE_MS;
    /** Claude's live background tasks (not ambient), by task id. */
    this.background = new Map();
    /** A turn's result kept while its background work runs. */
    this.heldResult = null;
    this.holdStartedAt = 0;
    this.holdTimer = null;
    this.settleTimer = null;
    /** Token counts of the turns of this run so far. */
    this.usageSoFar = { input: 0, cached: 0, write: 0, output: 0, turns: 0, durationMs: 0 };
    this.instructionsFile = instructionsFile;
    this.sink = sink;
    this.sessionAction = sessionAction;
    this.requestedSessionId = requestedSessionId;
    this.workspace = workspace;
    this.env = env;
    this.spec = spec;
    this.prompt = prompt;
    this.authMode = authMode;
    this.reauthenticate = reauthenticate;
    this.child = null;
    this.buffer = "";
    this.stderr = "";
    this.sessionId = "";
    this.model = "";
    this.contextWindow = null;
    this.finalText = "";
    this.sawAssistantText = false;
    this.sawResult = false;
    this.stopping = false;
    this.planLimitError = "";
    this.authRecoveryAttempted = false;
    this.authRecoverySucceeded = false;
    this.authRecoveryFailure = "";
    this.processAttempt = 0;
    this.changedFiles = new Set();
    /** @type {Map<string, { name: string, startedAt: number, detail?: string, label?: string }>} */
    this.openTools = new Map();
    /** @type {Map<string, { toolName: string, input: Record<string, unknown>, toolUseId: string }>} */
    this.openApprovals = new Map();
  }

  start() {
    const processAttempt = ++this.processAttempt;
    let child;
    try {
      // Node throws some spawn failures at once (ENAMETOOLONG on Windows)
      // instead of emitting `error`. The run still ends, and says why.
      child = spawn(this.spec.command, this.spec.args, {
        cwd: this.workspace,
        env: this.env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      if (processAttempt === 1) {
        // The first start: the runtime manager records start_failed and ends
        // the run, as for any adapter that cannot start.
        this.finished = true;
        removeInstructionsFile(this.instructionsFile);
        this.adapter.release(this.sink.runId);
        throw error;
      }
      this.#finish("failed", String(error?.message ?? error));
      return;
    }
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (processAttempt === this.processAttempt) this.#consume(chunk);
    });
    child.stdout.on("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (processAttempt !== this.processAttempt) return;
      this.stderr = `${this.stderr}${chunk}`.slice(-8000);
      this.sink.diagnostic(String(chunk).slice(0, 2000));
    });
    child.stderr.on("error", () => {});
    child.on("error", (error) => {
      if (processAttempt !== this.processAttempt) return;
      this.#finish("failed", String(error?.message ?? error));
    });
    child.on("close", (code) => {
      void this.#onClose(processAttempt, code);
    });
    try {
      if (this.askWhenAutoModeCannotCheck) {
        // The same initialize the Agent SDK sends first on this channel.
        child.stdin.write(JSON.stringify({
          type: "control_request",
          request_id: CLAUDE_INITIALIZE_REQUEST_ID,
          request: { subtype: "initialize", askWhenAutoModeCannotCheck: true },
        }) + "\n");
      }
      // Keep stdin open: Claude uses the same stdio channel to park on a
      // permission request until Mind Atlas sends a control_response.
      child.stdin.write(JSON.stringify({
        type: "user",
        message: { role: "user", content: this.prompt },
      }) + "\n");
    } catch (error) {
      this.#finish("failed", String(error?.message ?? error));
    }
  }

  async #onClose(processAttempt, code) {
    if (processAttempt !== this.processAttempt || this.finished) return;
    if (this.buffer.trim()) {
      this.#handleLine(this.buffer.trim());
      this.buffer = "";
    }
    if (this.heldResult) {
      // The process ended while its background work was awaited.
      if (this.stopping) this.#finish("interrupted", "");
      else this.#finish(this.heldResult.status, this.heldResult.failure);
      return;
    }
    if (this.sawResult) return;
    if (this.stopping) {
      this.#finish("interrupted", "");
      return;
    }
    const failure = this.stderr.trim() || `Claude Code exited with ${code}`;
    if (await this.#recoverAuthentication(failure)) return;
    this.#finish(
      "failed",
      isClaudePlanLimitText(failure) ? formatClaudePlanLimitError({}, failure) : this.#withAuthRecoveryDetail(failure),
    );
  }

  stop(force = false) {
    if (!this.child) return;
    this.stopping = true;
    try {
      // Graceful first; the close handler synthesizes the terminal event.
      this.child.kill("SIGINT");
    } catch {
      // ignore
    }
    const child = this.child;
    setTimeout(() => {
      try { child.kill(); } catch {}
    }, force ? 0 : 5000);
  }

  #consume(chunk) {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) this.#handleLine(trimmed);
    }
  }

  #handleLine(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      this.sink.diagnostic(`unparsable claude stream line: ${line.slice(0, 300)}`);
      return;
    }
    this.#onEvent(event).catch((error) => {
      this.sink.diagnostic(`claude event handler failed: ${String(error?.message ?? error).slice(0, 300)}`);
    });
  }

  async #onEvent(event) {
    const type = String(event?.type ?? "");
    if (type === "system") return this.#onSystem(event);
    if (type === "control_request") return this.#onControlRequest(event);
    if (type === "control_response") return this.#onControlResponse(event);
    if (type === "stream_event") return this.#onStreamEvent(event);
    if (type === "assistant") return this.#onAssistant(event);
    if (type === "user") return this.#onUser(event);
    if (type === "result") return this.#onResult(event);
    if (type === "rate_limit_event") {
      const info = event.rate_limit_info ?? {};
      const planLimitError = this.authMode === "subscription" && isRejectedClaudePlanAllowance(info)
        ? formatClaudePlanLimitError(info)
        : "";
      if (planLimitError) this.planLimitError = planLimitError;
      await this.sink.event({
        kind: "usage_updated",
        usage: {
          scope: "account_plan",
          authMode: this.authMode,
          status: String(info.status ?? ""),
          rateLimitType: String(info.rateLimitType ?? ""),
          resetsAt: info.resetsAt ?? null,
          isUsingOverage: Boolean(info.isUsingOverage),
          overageStatus: String(info.overageStatus ?? ""),
          overageDisabledReason: String(info.overageDisabledReason ?? ""),
          utilization: info.utilization !== null && info.utilization !== undefined && info.utilization !== "" && Number.isFinite(Number(info.utilization)) ? Number(info.utilization) : null,
        },
      });
      if (planLimitError) {
        this.#finish("failed", planLimitError);
        try { this.child?.kill(); } catch {}
      }
      return;
    }
    this.sink.diagnostic(`unmapped claude event type ${type}`);
  }

  #onControlResponse(event) {
    const response = event?.response ?? {};
    if (String(response.request_id ?? "") !== CLAUDE_INITIALIZE_REQUEST_ID) return;
    if (String(response.subtype ?? "") !== "success") {
      this.sink.diagnostic(`claude initialize was refused: ${boundText(String(response.error ?? response.subtype ?? ""), 300)}`);
    }
  }

  async #onControlRequest(event) {
    const request = event?.request;
    if (!request || request.subtype !== "can_use_tool") {
      this.sink.diagnostic(`unmapped claude control request ${String(request?.subtype ?? "")}`);
      return;
    }
    const requestId = String(event.request_id ?? "");
    if (!requestId) {
      this.sink.diagnostic("claude approval request had no request id");
      return;
    }
    const toolName = String(request.tool_name ?? "");
    const input = request.input && typeof request.input === "object" && !Array.isArray(request.input)
      ? request.input
      : {};
    this.openApprovals.set(requestId, {
      toolName,
      input,
      toolUseId: String(request.tool_use_id ?? ""),
    });
    const autoModeUnchecked = request.auto_mode_unchecked === true;
    await this.sink.event({
      kind: "approval_requested",
      requestId,
      category: approvalCategoryForTool(toolName),
      toolName,
      reason: boundText(String(request.description ?? (autoModeUnchecked ? "Auto mode could not check this action." : "Permission is required for this tool.")), 4000),
      // Auto mode's safety check did not run for this call: whoever answers
      // decides it alone, and an allow covers this call only.
      ...(autoModeUnchecked ? { autoModeUnchecked: true } : {}),
      command: toolName === "Bash" || toolName === "PowerShell" ? boundText(String(input.command ?? ""), 4000) : "",
      // The file and what would be written, bounded, so whoever approves sees it.
      changes: claudeApprovalChanges(toolName, input),
      cwd: this.workspace,
      grantRoot: boundText(String(request.blocked_path ?? ""), 1000),
      choices: [
        { id: "allow", label: "Approve once" },
        { id: "deny", label: "Deny" },
      ],
    });
  }

  async #onSystem(event) {
    const subtype = String(event.subtype ?? "");
    if (subtype === "background_tasks_changed") {
      this.#onBackgroundTasks(event.tasks);
      return;
    }
    if (subtype === "init") this.#turnResumed();
    if (subtype === "init") {
      this.sessionId = String(event.session_id ?? "");
      this.model = String(event.model ?? "");
      await this.sink.session({
        provider: "claude",
        sessionId: this.sessionId,
        action: this.sessionAction,
        requestedSessionId: this.requestedSessionId,
        model: this.model,
        authMode: this.authMode,
        permissionMode: String(event.permissionMode ?? ""),
        runtimeVersion: String(event.claude_code_version ?? ""),
        tools: Array.isArray(event.tools) ? event.tools.map(String) : [],
        mcpServers: Array.isArray(event.mcp_servers) ? event.mcp_servers : [],
        skills: Array.isArray(event.skills) ? event.skills.map(String) : [],
        agents: Array.isArray(event.agents) ? event.agents.map(String) : [],
        memoryPaths: event.memory_paths ?? null,
      });
      return;
    }
    if (subtype === "thinking_tokens") {
      await this.sink.event({
        kind: "usage_updated",
        usage: { scope: "thinking_estimate", estimatedTokens: event.estimated_tokens ?? null },
      });
      return;
    }
    if (subtype === "post_turn_summary") {
      await this.sink.event({
        kind: "diagnostic",
        code: "post_turn_summary",
        message: boundText(`${event.status_category ?? ""}: ${event.status_detail ?? ""}`, 1000),
        needsAction: String(event.needs_action ?? ""),
      });
      return;
    }
    if (subtype === "api_retry" || subtype === "retry") {
      await this.sink.event({ kind: "retry", message: boundText(JSON.stringify(event), 1000) });
      return;
    }
    if (subtype === "status") {
      this.sink.diagnostic(`claude status ${event.status ?? ""}`);
      return;
    }
    this.sink.diagnostic(`unmapped claude system subtype ${subtype}`);
  }

  async #onStreamEvent(event) {
    const inner = event.event ?? {};
    const innerType = String(inner.type ?? "");
    if (innerType !== "content_block_delta") return;
    const delta = inner.delta ?? {};
    if (delta.type === "text_delta" && delta.text) {
      await this.sink.event({ kind: "message_delta", delta: String(delta.text) });
      return;
    }
    if (delta.type === "thinking_delta" && delta.thinking) {
      await this.sink.event({ kind: "reasoning_summary", delta: boundText(String(delta.thinking), 4000) });
    }
  }

  /** Claude's live background tasks, replaced as a whole on every change. */
  #onBackgroundTasks(tasks) {
    this.background = new Map(
      (Array.isArray(tasks) ? tasks : [])
        .filter((one) => one && typeof one === "object" && one.ambient !== true && one.task_id)
        .map((one) => [String(one.task_id), boundText(String(one.description ?? one.task_type ?? ""), 200)]),
    );
    if (this.heldResult && this.background.size === 0 && !this.settleTimer) {
      // Claude starts a turn of its own when its background work ends. If
      // none comes (a task stopped, an older CLI), the run ends as it was.
      this.settleTimer = setTimeout(() => {
        this.settleTimer = null;
        this.#releaseHeld();
      }, this.backgroundSettleMs);
      this.settleTimer.unref?.();
    }
  }

  /** A new turn of the same process: the held result is no longer the end. */
  #turnResumed() {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  #releaseHeld() {
    const held = this.heldResult;
    if (!held || this.finished) return;
    this.heldResult = null;
    this.#finish(held.status, held.failure);
    try { this.child?.kill(); } catch {}
  }

  async #onAssistant(event) {
    this.#turnResumed();
    const content = event?.message?.content ?? [];
    for (const block of content) {
      if (block?.type === "text" && block.text) {
        this.sawAssistantText = true;
        this.finalText = String(block.text);
        await this.sink.event({ kind: "message_completed", text: boundText(this.finalText, 400_000) });
        continue;
      }
      if (block?.type === "tool_use") {
        const name = String(block.name ?? "");
        const itemId = String(block.id ?? "");
        const detail = boundText(JSON.stringify(block.input ?? {}), MAX_TOOL_DETAIL_CHARS);
        const label = boundText(String(block.input?.description ?? block.input?.name ?? name), 300);
        this.openTools.set(itemId, { name, startedAt: Date.now(), detail, label });
        if (name === "Bash") {
          await this.sink.event({
            kind: "command_started",
            itemId: String(block.id ?? ""),
            command: boundText(String(block.input?.command ?? ""), 4000),
            cwd: this.workspace,
          });
          continue;
        }
        if (FILE_WRITE_TOOLS.has(name)) {
          const path = String(block.input?.file_path ?? block.input?.path ?? "");
          if (path) this.changedFiles.add(path);
          await this.sink.event({
            kind: "file_change",
            itemId: String(block.id ?? ""),
            status: "proposed",
            changes: [{ path, kind: name === "Write" ? "write" : "edit", added: null, removed: null }],
          });
          continue;
        }
        if (SUBAGENT_TOOLS.has(name)) {
          await this.sink.event({
            kind: "subagent",
            itemId,
            activity: "started",
            status: "running",
            label: label || "Claude sub-agent",
            detail,
          });
          continue;
        }
        await this.sink.event({
          kind: "tool_started",
          itemId,
          toolKind: "tool",
          tool: name,
          detail: boundText(JSON.stringify(block.input ?? {}), MAX_TOOL_DETAIL_CHARS),
        });
      }
    }
  }

  async #onUser(event) {
    const content = event?.message?.content ?? [];
    for (const block of content) {
      if (block?.type !== "tool_result") continue;
      const id = String(block.tool_use_id ?? "");
      const open = this.openTools.get(id);
      this.openTools.delete(id);
      const text = extractToolResultText(block.content);
      if (open?.name === "Bash") {
        await this.sink.event({
          kind: "command_completed",
          itemId: id,
          status: block.is_error ? "failed" : "completed",
          exitCode: block.is_error ? 1 : 0,
          durationMs: open ? Date.now() - open.startedAt : null,
          output: boundText(text, MAX_TOOL_RESULT_CHARS),
        });
        continue;
      }
      if (open && FILE_WRITE_TOOLS.has(open.name)) {
        await this.sink.event({
          kind: "file_change",
          itemId: id,
          status: block.is_error ? "failed" : "applied",
          changes: [],
          detail: boundText(text, 2000),
        });
        continue;
      }
      if (open && SUBAGENT_TOOLS.has(open.name)) {
        await this.sink.event({
          kind: "subagent",
          itemId: id,
          activity: block.is_error ? "failed" : "completed",
          status: block.is_error ? "failed" : "completed",
          label: open.label || "Claude sub-agent",
          detail: boundText(text, MAX_TOOL_RESULT_CHARS),
        });
        continue;
      }
      await this.sink.event({
        kind: "tool_completed",
        itemId: id,
        tool: open?.name ?? "",
        status: block.is_error ? "failed" : "completed",
        durationMs: open ? Date.now() - open.startedAt : null,
        detail: boundText(text, MAX_TOOL_RESULT_CHARS),
      });
    }
  }

  async #onResult(event) {
    this.sawResult = true;
    this.sessionId = String(event.session_id ?? this.sessionId);
    const usage = event.usage ?? {};
    const modelUsage = event.modelUsage ?? {};
    const primaryModel = this.model && modelUsage[this.model] ? this.model : Object.keys(modelUsage)[0] ?? "";
    const primary = primaryModel ? modelUsage[primaryModel] : null;
    this.contextWindow = primary?.contextWindow ?? null;
    // A run held for background work has more than one turn: its usage is
    // their sum (total_cost_usd is already the whole process's).
    const earlier = this.usageSoFar;
    const first = earlier.turns === 0;
    const sum = (before, value) => (first ? value ?? null : before + (value ?? 0));
    const inputTokens = sum(earlier.input, usage.input_tokens);
    const cachedInputTokens = sum(earlier.cached, usage.cache_read_input_tokens);
    const cacheWriteInputTokens = sum(earlier.write, usage.cache_creation_input_tokens);
    const outputTokens = sum(earlier.output, usage.output_tokens);
    const numTurns = sum(earlier.turns, event.num_turns);
    const durationMs = sum(earlier.durationMs, event.duration_ms);
    this.usageSoFar = {
      input: inputTokens ?? 0,
      cached: cachedInputTokens ?? 0,
      write: cacheWriteInputTokens ?? 0,
      output: outputTokens ?? 0,
      turns: Math.max(1, numTurns ?? 1),
      durationMs: durationMs ?? 0,
    };
    await this.sink.event({
      kind: "usage_updated",
      usage: {
        scope: "provider_session",
        inputTokens,
        cachedInputTokens,
        cacheWriteInputTokens,
        outputTokens,
        // Claude's real per-turn context occupancy is input + cache read +
        // cache creation. Never a character estimate.
        totalTokens: (inputTokens ?? 0) + (cachedInputTokens ?? 0) + (cacheWriteInputTokens ?? 0) + (outputTokens ?? 0),
        contextWindow: this.contextWindow,
        maxOutputTokens: primary?.maxOutputTokens ?? null,
        costUsd: event.total_cost_usd ?? null,
        serviceTier: usage.service_tier ?? "",
        model: primaryModel,
        durationMs,
        ttftMs: event.ttft_ms ?? null,
        numTurns,
      },
    });
    const text = String(event.result ?? this.finalText ?? "");
    if (text && text !== this.finalText) {
      this.finalText = text;
      await this.sink.event({ kind: "message_completed", text: boundText(text, 400_000) });
    }
    const isError = Boolean(event.is_error) || String(event.subtype ?? "") !== "success" || Boolean(this.planLimitError);
    const unchecked = autoModeUncheckedDenials(event.permission_denials);
    if (isError && unchecked.length > 0) {
      await this.sink.event({
        kind: "warning",
        code: "claude_auto_mode_unchecked",
        message: describeAutoModeUnchecked(unchecked),
        denials: unchecked,
      });
    }
    // With such denials the result holds Claude's last words, not an error.
    const rawError = isError && unchecked.length > 0
      ? describeAutoModeUnchecked(unchecked)
      : boundText(String(event.result ?? event.subtype ?? "Claude Code reported an error"), 8000);
    const failure = this.planLimitError || (isError && isClaudePlanLimitText(rawError) ? formatClaudePlanLimitError({}, rawError) : isError ? rawError : "");
    if (isError && await this.#recoverAuthentication(failure)) return;
    if (!isError && this.#holdForBackground()) return;
    this.heldResult = null;
    this.#finish(
      isError ? "failed" : "completed",
      this.#withAuthRecoveryDetail(failure),
    );
  }

  /**
   * A turn that ends with background work still live is not the end of the
   * run: Claude starts the next turn itself when the work finishes, as long
   * as its input stays open (Claude Code 2.1.341, seen 2026-12-14).
   */
  #holdForBackground() {
    if (!this.waitForBackground || this.stopping || this.background.size === 0) return false;
    const now = Date.now();
    if (!this.holdStartedAt) this.holdStartedAt = now;
    const left = this.holdStartedAt + this.backgroundHoldMs - now;
    if (left <= 0) return false;
    this.heldResult = { status: "completed", failure: "" };
    if (!this.holdTimer) {
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        void this.sink.event({
          kind: "warning",
          code: "claude_background_hold_ended",
          message: "The run stopped waiting for Claude's background work after the longest hold.",
        }).finally(() => this.#releaseHeld());
      }, left);
      this.holdTimer.unref?.();
    }
    void this.sink.event({
      kind: "warning",
      code: "claude_waiting_for_background",
      message: `Waiting for ${this.background.size} background task(s) before ending the run.`,
      tasks: [...this.background.values()].slice(0, 10),
    });
    return true;
  }

  async #recoverAuthentication(failure) {
    if (
      this.authMode !== "subscription"
      || this.authRecoveryAttempted
      || typeof this.reauthenticate !== "function"
      || !isClaudeOAuthAuthenticationError(failure)
      || this.sawAssistantText
      || this.changedFiles.size > 0
      || this.openTools.size > 0
    ) {
      return false;
    }
    this.authRecoveryAttempted = true;
    await this.sink.event({
      kind: "warning",
      code: "claude_auth_login_started",
      message: "Claude Code Pro authentication expired. Mind Atlas opened PowerShell for `claude auth login`; this run will retry automatically after login.",
    });
    let result;
    try {
      result = await this.reauthenticate({ workspace: this.workspace });
    } catch (error) {
      result = { ok: false, detail: String(error?.message ?? error) };
    }
    if (!result?.ok) {
      this.authRecoveryFailure = String(result?.detail ?? "Claude Code Pro login did not complete.");
      return false;
    }
    if (this.stopping) {
      this.#finish("interrupted", "");
      return true;
    }
    this.authRecoverySucceeded = true;
    await this.sink.event({
      kind: "retry",
      code: "claude_auth_login_completed",
      message: "Claude Code Pro login completed. Retrying the preserved request with the same workspace and permissions.",
    });
    this.child = null;
    this.buffer = "";
    this.stderr = "";
    this.sessionId = "";
    this.model = "";
    this.contextWindow = null;
    this.finalText = "";
    this.sawAssistantText = false;
    this.sawResult = false;
    this.planLimitError = "";
    this.openTools.clear();
    this.openApprovals.clear();
    this.start();
    return true;
  }

  async resolveApproval(requestId, decision) {
    const open = this.openApprovals.get(requestId);
    if (!open) return { ok: false, reason: "unknown_request", detail: "That approval is no longer waiting." };
    if (decision !== "allow" && decision !== "deny" && decision !== "cancel") {
      return { ok: false, reason: "invalid_decision", detail: `Unsupported Claude approval decision: ${decision}` };
    }
    const response = decision === "allow"
      ? {
          behavior: "allow",
          // Claude's stdio bridge expects the original input in camelCase.
          updatedInput: open.input,
        }
      : {
          behavior: "deny",
        message: decision === "cancel" ? "Cancelled by the user in Mind Atlas." : "Denied by the user in Mind Atlas.",
      };
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      return { ok: false, reason: "failed", detail: "Claude Code's approval channel is no longer writable." };
    }
    try {
      stdin.write(JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response },
      }) + "\n");
    } catch (error) {
      return { ok: false, reason: "failed", detail: String(error?.message ?? error).slice(0, 400) };
    }
    this.openApprovals.delete(requestId);
    await this.sink.event({ kind: "approval_resolved", requestId, decision });
    return { ok: true };
  }

  #withAuthRecoveryDetail(failure) {
    if (!failure || !this.authRecoveryAttempted) return failure;
    if (this.authRecoveryFailure) return `${failure}\nAutomatic Claude login recovery failed: ${this.authRecoveryFailure}`;
    if (this.authRecoverySucceeded) return `${failure}\nAutomatic Claude login completed, but Claude rejected authentication again.`;
    return failure;
  }

  #finish(status, error) {
    if (this.finished) return;
    this.finished = true;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.holdTimer = null;
    this.settleTimer = null;
    try { this.child?.stdin.end(); } catch {}
    removeInstructionsFile(this.instructionsFile);
    this.adapter.release(this.sink.runId);
    void this.sink.terminal({
      status,
      text: this.finalText,
      error,
      sessionId: this.sessionId,
      changedFiles: [...this.changedFiles],
    });
  }
}

/** How much of a run's instructions Claude is given, as the bridge bounds them. */
export const MAX_INSTRUCTIONS_CHARS = 60_000;

/** The run's instructions, in a file of their own that Claude reads at start. */
export function writeInstructionsFile(dir, runId, text) {
  mkdirSync(dir, { recursive: true });
  const safe = String(runId || "run").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  const path = join(dir, `${safe}.md`);
  writeFileSync(path, text, "utf8");
  return path;
}

function removeInstructionsFile(path) {
  if (!path) return;
  try { rmSync(path, { force: true }); } catch {}
}

const CLAUDE_INITIALIZE_REQUEST_ID = "mind-atlas-initialize";

/**
 * The longest a run waits for Claude's background work: Claude Code bounds a
 * background command at 2 hours (Agent SDK 0.3.x changelog), plus margin.
 */
export const CLAUDE_BACKGROUND_HOLD_MS = 2 * 60 * 60 * 1000 + 10 * 60 * 1000;
/** How long after the last background task ends a new turn may take to start. */
export const CLAUDE_BACKGROUND_SETTLE_MS = 2 * 60 * 1000;

/**
 * The actions a run refused because auto mode could not check them
 * (`permission_denials[].auto_mode_unchecked`, Claude Code 2.1.337).
 */
export function autoModeUncheckedDenials(denials) {
  if (!Array.isArray(denials)) return [];
  return denials
    .filter((one) => one && typeof one === "object" && typeof one.auto_mode_unchecked === "string" && one.auto_mode_unchecked)
    .slice(0, 20)
    .map((one) => {
      const input = one.tool_input && typeof one.tool_input === "object" ? one.tool_input : {};
      return {
        toolName: boundText(String(one.tool_name ?? ""), 120),
        reason: boundText(String(one.auto_mode_unchecked), 60),
        command: boundText(String(input.command ?? input.file_path ?? input.url ?? ""), 400),
      };
    });
}

/** One line that names the failure, so nobody reads it as Claude's reply. */
export function describeAutoModeUnchecked(denials) {
  const tools = [...new Set(denials.map((one) => one.toolName).filter(Boolean))].join(", ");
  const reasons = [...new Set(denials.map((one) => one.reason).filter(Boolean))].join(", ");
  return `Claude Code's auto mode could not check ${denials.length} action(s) and refused them (${tools || "unknown tool"}; ${reasons}).`;
}

function approvalCategoryForTool(toolName) {
  if (toolName === "Bash" || toolName === "PowerShell") return "command";
  if (["Write", "Edit", "MultiEdit", "NotebookEdit", "ApplyPatch"].includes(toolName)) return "file";
  return "tool";
}

function extractToolResultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((entry) => (typeof entry === "string" ? entry : entry?.type === "text" ? String(entry.text ?? "") : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function isRejectedClaudePlanAllowance(info) {
  const status = String(info?.status ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  return ["rejected", "blocked", "denied", "exceeded", "exhausted", "rate_limited", "limit_reached"].includes(status);
}

function isClaudePlanLimitText(value) {
  const text = String(value ?? "").toLowerCase();
  return [
    "usage limit",
    "rate limit",
    "limit reached",
    "hit your limit",
    "plan limit",
    "no weighted tokens left",
  ].some((needle) => text.includes(needle));
}

export function formatClaudePlanLimitError(info = {}, providerDetail = "") {
  const resetSeconds = Number(info?.resetsAt);
  const resetAt = Number.isFinite(resetSeconds) && resetSeconds > 0
    ? new Date(resetSeconds * 1000).toISOString()
    : "";
  return [
    "Claude Code Pro usage limit reached.",
    resetAt ? `Reset at: ${resetAt}` : "",
    "Wait for the allowance to reset, or switch the Code backend to Codex, Claude API, or DeepSeek.",
    providerDetail ? `Provider detail: ${providerDetail}` : "",
  ].filter(Boolean).join("\n");
}

function runOnce(spec, env, cwd, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error("Claude probe timed out"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode });
    });
    try { child.stdin.end(); } catch {}
  });
}

function withMcpToolTimeout(env, extraMcpServers) {
  const longest = Math.max(0, ...(Array.isArray(extraMcpServers) ? extraMcpServers : []).map((one) => Number(one?.toolTimeoutSec) || 0));
  return longest > 0 ? { ...env, MCP_TOOL_TIMEOUT: String(longest * 1000) } : env;
}

/** What an edit tool would write, as an approval shows it. Bounded. */
export function claudeApprovalChanges(toolName, input) {
  const path = String(input?.file_path ?? input?.notebook_path ?? "");
  const bound = (text) => {
    const value = String(text ?? "");
    return value.length > 12_000 ? `${value.slice(0, 12_000)}\n…(省略)` : value;
  };
  if (toolName === "Write") return [{ path, kind: "write", diff: bound(input?.content) }];
  if (toolName === "Edit") {
    return [{ path, kind: "edit", diff: bound(`- ${String(input?.old_string ?? "")}\n+ ${String(input?.new_string ?? "")}`) }];
  }
  if (toolName === "MultiEdit") {
    const edits = Array.isArray(input?.edits) ? input.edits : [];
    return [{ path, kind: "edit", diff: bound(edits.map((one) => `- ${String(one?.old_string ?? "")}\n+ ${String(one?.new_string ?? "")}`).join("\n\n")) }];
  }
  if (toolName === "NotebookEdit") return [{ path, kind: "notebook", diff: bound(input?.new_source) }];
  return [];
}
