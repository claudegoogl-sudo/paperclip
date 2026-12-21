import { isOpenRouterUrl, openRouterClaudeHeaders } from "@paperclipai/shared/openrouter-attribution";
import { applyObservabilityEnvironment } from "@paperclipai/adapter-utils/agent-observability";
import { createProviderStoppedBoundary } from "@paperclipai/adapter-utils/provider-stopped-boundary";
import { createUsageCheckpointLog } from "@paperclipai/adapter-utils/usage-checkpoint";
import { prepareSshConversationState } from "@paperclipai/adapter-utils/ssh-conversation-state";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterExecutionResult, AdapterModel } from "@paperclipai/adapter-utils";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";
import {
  managedRemoteHomeEnvironment,
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  overrideAdapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  adapterExecutionTargetUsesManagedHome,
  adapterExecutionTargetUsesPaperclipBridge,
  describeAdapterExecutionTarget,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetLocalWorkspace,
  ensureAdapterExecutionTargetRuntimeCommandInstalled,
  prepareAdapterExecutionTargetRuntime,
  adapterExecutionTargetDuplexObservabilityRecorder,
  adapterExecutionTargetEnablesSandboxDuplexBridge,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetTimeoutSec,
  resolveAdapterExecutionTargetCommandForLogs,
  runAdapterExecutionTargetProcess,
  runAdapterExecutionTargetShellCommand,
  startAdapterExecutionTargetPaperclipBridge,
} from "@paperclipai/adapter-utils/execution-target";
import {
  asString,
  asNumber,
  asBoolean,
  asStringArray,
  parseObject,
  parseJson,
  applyPaperclipWorkspaceEnv,
  buildPaperclipEnv,
  isPaperclipSkillSourceMissing,
  readPaperclipRuntimeSkillEntries,
  readPaperclipIssueWorkModeFromContext,
  joinPromptSections,
  buildInvocationEnvForLogs,
  ensurePathInEnv,
  isForbiddenConfigEnvKey,
  isPaperclipRuntimeEnvKey,
  refreshPaperclipWorkspaceEnvForExecution,
  renderTemplate,
  hydrateFreshSessionHandoff,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
  isPaperclipRecoveryWakePayload,
  rewriteWorkspaceCwdEnvVarsForExecution,
  shapePaperclipWorkspaceEnvForExecution,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
} from "@paperclipai/adapter-utils/server-utils";
import { buildSkillLibraryManifestMarkdown } from "@paperclipai/adapter-utils/skill-library-manifest";
import {
  parseLocalProcessFilesystemScope,
  parseLocalProcessSandboxExtraPaths,
  parseLocalProcessNetworkAllowlist,
  parseLocalProcessNetworkScope,
  type LocalProcessSandboxOptions,
} from "@paperclipai/adapter-utils/local-process-sandbox";
import {
  claudeModelUsageTotals,
  claudeModelReceipts,
  parseClaudeStreamJson, createClaudeStreamParser,
  describeClaudeFailure,
  detectClaudeLoginRequired,
  extractClaudeRetryNotBefore,
  isClaudeCleanCompletionResult,
  isClaudeMaxTurnsResult,
  isClaudeProviderQuotaError,
  isClaudeRefusalResult,
  isClaudeTransientUpstreamError,
  isClaudeUnknownSessionError,
  isClaudePoisonedPreviousMessageIdError,
  isClaudeImageProcessingError,
  isClaudePreTurnRateLimitResult,
  isClaudeUsageLimitResult,
  isClaudeNoWorkResult,
  isClaudeModelNotFoundError,
} from "./parse.js";
import {
  materializeRemoteClaudeConfig,
  prepareClaudeConfigSeed,
  resolveManagedClaudeRuntimeStateDir,
  resolveRemoteClaudeToolShellPrefixPath,
  resolveSharedClaudeConfigDir,
  writePaperclipClaudeMcpConfig,
} from "./claude-config.js";
import {
  claudeCliVersionAtLeast,
  claudeCommandLooksLike,
  claudeCommandSupportsEffortFlag,
  minimumClaudeCliVersionForModel,
} from "./cli-capabilities.js";
import { prepareCompatibleClaudeCommand } from "./sandbox-cli-version.js";
import { resolveClaudeDesiredSkillNames } from "./skills.js";
import { isBedrockModelId } from "./models.js";
import { prepareClaudePromptBundle } from "./prompt-cache.js";
import { buildRuntimeContractFingerprint } from "./runtime-contract.js";
import { buildClaudeExecutionPermissionArgs, claudeSandboxPermissionEnv } from "./permissions.js";
import { LEGACY_CLAUDE_CLI_VERSION_ERROR_MARKER, resolveClaudeModel, SANDBOX_INSTALL_COMMAND, models as ADAPTER_MODELS } from "../index.js";
import {
  createClaudeAcpExecutor,
  resolveClaudeExecutionEngineForRun,
} from "./acp.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));
const executeClaudeAcp = createClaudeAcpExecutor();

// Models that must NEVER be used as an automatic fallback target, regardless of
// per-agent config. The authoritative classification is the structured
// `safeguardsLifted` flag on each registry entry (src/index.ts): adding a new
// model forces an explicit safe/unsafe decision instead of defaulting to
// allowed (fail-secure-on-omission). The name-based denylist and "mythos"
// substring below are retained as defense in depth for ids that never reach a
// registry entry (unknown / Bedrock-qualified) or a flag that was omitted.
// SECURITY-CRITICAL.
const SAFEGUARDS_LIFTED_FALLBACK_DENYLIST = new Set(["claude-mythos-5"]);

export function isSafeguardsLiftedModel(
  model: string,
  registry: readonly AdapterModel[] = ADAPTER_MODELS,
): boolean {
  const id = model.trim().toLowerCase();
  if (!id) return false;
  // Primary: structured registry flag lives with the model definition.
  const entry = registry.find((m) => m.id.toLowerCase() === id);
  if (entry?.safeguardsLifted === true) return true;
  // Defense in depth: legacy name-based denylist + "mythos" substring.
  return SAFEGUARDS_LIFTED_FALLBACK_DENYLIST.has(id) || id.includes("mythos");
}

/**
 * A fallback target is only allowed when it is a known adapter model AND is not
 * a safeguards-lifted model. Unknown ids and safeguards-lifted ids are rejected
 * so the refusal is surfaced as-is instead of silently retried on an untrusted
 * model.
 */
export function isAllowedFallbackModel(
  model: string,
  registry: readonly AdapterModel[] = ADAPTER_MODELS,
): boolean {
  const id = model.trim();
  if (!id) return false;
  if (isSafeguardsLiftedModel(id, registry)) return false;
  return registry.some((entry) => entry.id === id);
}

interface ClaudeExecutionInput {
  agentIdentity?: AdapterExecutionContext["agentIdentity"];
  runId: string;
  agent: AdapterExecutionContext["agent"];
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  runtimeCommandSpec?: AdapterExecutionContext["runtimeCommandSpec"];
  executionTarget?: ReturnType<typeof readAdapterExecutionTarget>;
  authToken?: string;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}

interface ClaudeRuntimeConfig {
  command: string;
  resolvedCommand: string;
  cwd: string;
  workspaceId: string | null;
  workspaceRepoUrl: string | null;
  workspaceRepoRef: string | null;
  env: Record<string, string>;
  loggedEnv: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
  extraArgs: string[];
}

export function claudeSessionCwdMatchesExecutionTarget(input: {
  runtimeSessionCwd: string;
  effectiveExecutionCwd: string;
  executionTargetIsRemote: boolean;
}): boolean {
  if (input.executionTargetIsRemote || input.runtimeSessionCwd.length === 0) return true;
  return path.resolve(input.runtimeSessionCwd) === path.resolve(input.effectiveExecutionCwd);
}

function buildLoginResult(input: {
  proc: RunProcessResult;
  loginUrl: string | null;
}) {
  return {
    exitCode: input.proc.exitCode,
    signal: input.proc.signal,
    timedOut: input.proc.timedOut,
    stdout: input.proc.stdout,
    stderr: input.proc.stderr,
    loginUrl: input.loginUrl,
  };
}

function hasNonEmptyEnvValue(env: Record<string, string>, key: string): boolean {
  const raw = env[key];
  return typeof raw === "string" && raw.trim().length > 0;
}

// Claude Code leaves MCP tool calls unbounded by default (~28h), so a
// non-returning tool (e.g. an external @playwright/mcp call) can hang a run
// indefinitely and wedge its issue's execution lock. Apply safe per-tool-call
// and startup ceilings unless an operator has set them explicitly.
const DEFAULT_MCP_TOOL_TIMEOUT_MS = 300_000;
const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 30_000;

function resolvePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

export function applyMcpTimeoutDefaults(env: Record<string, string>, processEnv: NodeJS.ProcessEnv): void {
  const processHasValue = (key: string): boolean =>
    typeof processEnv[key] === "string" && processEnv[key]!.trim().length > 0;
  if (!hasNonEmptyEnvValue(env, "MCP_TOOL_TIMEOUT") && !processHasValue("MCP_TOOL_TIMEOUT")) {
    env.MCP_TOOL_TIMEOUT = String(
      resolvePositiveIntEnv(processEnv.PAPERCLIP_MCP_TOOL_TIMEOUT_MS, DEFAULT_MCP_TOOL_TIMEOUT_MS),
    );
  }
  if (!hasNonEmptyEnvValue(env, "MCP_TIMEOUT") && !processHasValue("MCP_TIMEOUT")) {
    env.MCP_TIMEOUT = String(
      resolvePositiveIntEnv(processEnv.PAPERCLIP_MCP_STARTUP_TIMEOUT_MS, DEFAULT_MCP_STARTUP_TIMEOUT_MS),
    );
  }
}

function isBedrockAuth(env: Record<string, string>): boolean {
  return (
    env.CLAUDE_CODE_USE_BEDROCK === "1" ||
    env.CLAUDE_CODE_USE_BEDROCK === "true" ||
    hasNonEmptyEnvValue(env, "ANTHROPIC_BEDROCK_BASE_URL")
  );
}

function resolveClaudeBillingType(env: Record<string, string>): "api" | "subscription" | "metered_api" {
  if (isBedrockAuth(env)) return "metered_api";
  return hasNonEmptyEnvValue(env, "ANTHROPIC_API_KEY") ? "api" : "subscription";
}

async function buildClaudeRuntimeConfig(input: ClaudeExecutionInput): Promise<ClaudeRuntimeConfig> {
  const { runId, agent, config, context, runtimeCommandSpec, executionTarget, authToken } = input;
  const onLog = input.onLog ?? (async () => {});

  const command = asString(config.command, "claude");
  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceStrategy = asString(workspaceContext.strategy, "");
  const workspaceId = asString(workspaceContext.workspaceId, "") || null;
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "") || null;
  const workspaceRepoRef = asString(workspaceContext.repoRef, "") || null;
  const workspaceBranch = asString(workspaceContext.branchName, "") || null;
  const workspaceWorktreePath = asString(workspaceContext.worktreePath, "") || null;
  const agentHome = asString(workspaceContext.agentHome, "") || null;
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const runtimeServiceIntents = Array.isArray(context.paperclipRuntimeServiceIntents)
    ? context.paperclipRuntimeServiceIntents.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const runtimeServices = Array.isArray(context.paperclipRuntimeServices)
    ? context.paperclipRuntimeServices.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const runtimePrimaryUrl = asString(context.paperclipRuntimePrimaryUrl, "");
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);
  let effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  const shapedWorkspaceEnv = shapePaperclipWorkspaceEnvForExecution({
    workspaceCwd: effectiveWorkspaceCwd,
    workspaceWorktreePath,
    workspaceHints,
    executionTargetIsRemote,
    executionCwd: effectiveExecutionCwd,
  });
  await ensureAdapterExecutionTargetLocalWorkspace(executionTarget, cwd);

  const envConfig = parseObject(config.env);
  const env: Record<string, string> = { ...buildPaperclipEnv(agent, input.agentIdentity, { apiBase: "agent" }) };
  env.PAPERCLIP_RUN_ID = runId;

  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;
  const approvalId =
    typeof context.approvalId === "string" && context.approvalId.trim().length > 0
      ? context.approvalId.trim()
      : null;
  const approvalStatus =
    typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
      ? context.approvalStatus.trim()
      : null;
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);

  if (wakeTaskId) {
    env.PAPERCLIP_TASK_ID = wakeTaskId;
  }
  if (issueWorkMode) {
    env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
  }
  if (wakeReason) {
    env.PAPERCLIP_WAKE_REASON = wakeReason;
  }
  if (wakeCommentId) {
    env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  }
  if (approvalId) {
    env.PAPERCLIP_APPROVAL_ID = approvalId;
  }
  if (approvalStatus) {
    env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  }
  if (linkedIssueIds.length > 0) {
    env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  }
  applyPaperclipWorkspaceEnv(env, {
    workspaceCwd: shapedWorkspaceEnv.workspaceCwd,
    workspaceSource,
    workspaceStrategy,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    workspaceBranch,
    workspaceWorktreePath: shapedWorkspaceEnv.workspaceWorktreePath,
    agentHome,
  });
  if (shapedWorkspaceEnv.workspaceHints.length > 0) {
    env.PAPERCLIP_WORKSPACES_JSON = JSON.stringify(shapedWorkspaceEnv.workspaceHints);
  }
  if (runtimeServiceIntents.length > 0) {
    env.PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON = JSON.stringify(runtimeServiceIntents);
  }
  if (runtimeServices.length > 0) {
    env.PAPERCLIP_RUNTIME_SERVICES_JSON = JSON.stringify(runtimeServices);
  }
  if (runtimePrimaryUrl) {
    env.PAPERCLIP_RUNTIME_PRIMARY_URL = runtimePrimaryUrl;
  }
  const shapedEnvConfig = rewriteWorkspaceCwdEnvVarsForExecution({
    env: envConfig,
    workspaceCwd: effectiveWorkspaceCwd,
    executionCwd: shapedWorkspaceEnv.workspaceCwd,
    executionTargetIsRemote,
  });
  for (const [key, value] of Object.entries(shapedEnvConfig)) {
    if (typeof value !== "string") continue;
    // Runtime PAPERCLIP_* always wins over config, and PAPERCLIP_API_KEY is
    // never accepted from config — the harness-minted run token is the only
    // source. Other PAPERCLIP_* keys Paperclip did not assign flow through.
    if (isForbiddenConfigEnvKey(key)) continue;
    if (isPaperclipRuntimeEnvKey(key) && key in env) continue;
    env[key] = value;
  }
  applyMcpTimeoutDefaults(env, process.env);

  if (isOpenRouterUrl(env.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_BASE_URL)) {
    env.ANTHROPIC_CUSTOM_HEADERS = openRouterClaudeHeaders(env.ANTHROPIC_CUSTOM_HEADERS ?? process.env.ANTHROPIC_CUSTOM_HEADERS);
  }
  if (authToken) {
    env.PAPERCLIP_API_KEY = authToken;
  }

  const runtimeEnv = Object.fromEntries(
    Object.entries(ensurePathInEnv({ ...process.env, ...env })).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const timeoutSec = resolveAdapterExecutionTargetTimeoutSec(
    executionTarget,
    asNumber(config.timeoutSec, 0),
  );
  const graceSec = asNumber(config.graceSec, 20);
  await ensureAdapterExecutionTargetRuntimeCommandInstalled({
    runId,
    target: executionTarget,
    installCommand: runtimeCommandSpec?.installCommand,
    detectCommand: runtimeCommandSpec?.detectCommand,
    cwd,
    env: runtimeEnv,
    timeoutSec,
    graceSec,
    onLog,
  });
  await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, runtimeEnv, {
    installCommand: SANDBOX_INSTALL_COMMAND,
    timeoutSec,
  });
  const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);
  const loggedEnv = buildInvocationEnvForLogs(env, {
    runtimeEnv,
    includeRuntimeKeys: ["HOME", "CLAUDE_CONFIG_DIR"],
    resolvedCommand,
  });

  const extraArgs = (() => {
    const fromExtraArgs = asStringArray(config.extraArgs);
    if (fromExtraArgs.length > 0) return fromExtraArgs;
    return asStringArray(config.args);
  })();

  return {
    command,
    resolvedCommand,
    cwd,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    env,
    loggedEnv,
    timeoutSec,
    graceSec,
    extraArgs,
  };
}

export async function runClaudeLogin(input: {
  runId: string;
  agent: AdapterExecutionContext["agent"];
  config: Record<string, unknown>;
  context?: Record<string, unknown>;
  authToken?: string;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}) {
  const onLog = input.onLog ?? (async () => {});
  const runtime = await buildClaudeRuntimeConfig({
    runId: input.runId,
    agent: input.agent,
    config: input.config,
    context: input.context ?? {},
    authToken: input.authToken,
  });

  const proc = await runAdapterExecutionTargetProcess(input.runId, null, runtime.command, ["login"], {
    cwd: runtime.cwd,
    env: runtime.env,
    timeoutSec: runtime.timeoutSec,
    graceSec: runtime.graceSec,
    onLog,
  });

  const loginMeta = detectClaudeLoginRequired({
    parsed: null,
    stdout: proc.stdout,
    stderr: proc.stderr,
  });

  return buildLoginResult({
    proc,
    loginUrl: loginMeta.loginUrl,
  });
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const engineSelection = await resolveClaudeExecutionEngineForRun(ctx);
  if (engineSelection.unavailableReason) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "adapter_engine_unavailable",
      errorMessage: engineSelection.unavailableReason,
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
    };
  }
  if (engineSelection.engine === "acp") {
    return executeClaudeAcp(ctx);
  }

  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);
  const executionTargetIsSandbox = executionTarget?.kind === "remote" && executionTarget.transport === "sandbox";

  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const fallbackModel = asString(config.fallbackModel, "").trim();
  const effort = asString(config.effort, "");
  const chrome = asBoolean(config.chrome, false);
  const maxTurns = asNumber(config.maxTurnsPerRun, 0);
  const dangerouslySkipPermissions = asBoolean(config.dangerouslySkipPermissions, true);
  const configEnv = parseObject(config.env);
  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceStrategy = asString(workspaceContext.strategy, "");
  const workspaceBranch = asString(workspaceContext.branchName, "") || null;
  const workspaceWorktreePath = asString(workspaceContext.worktreePath, "") || null;
  const agentHome = asString(workspaceContext.agentHome, "") || null;
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const hasExplicitClaudeConfigDir =
    typeof configEnv.CLAUDE_CONFIG_DIR === "string" && configEnv.CLAUDE_CONFIG_DIR.trim().length > 0;
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const instructionsFileDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";
  const runtimeConfig = await buildClaudeRuntimeConfig({
    agentIdentity: ctx.agentIdentity,
    runId,
    agent,
    config,
    context,
    runtimeCommandSpec: ctx.runtimeCommandSpec,
    executionTarget,
    authToken,
    onLog,
  });
  let {
    command,
    resolvedCommand,
    cwd,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    env,
    loggedEnv: initialLoggedEnv,
    timeoutSec,
    graceSec,
    extraArgs,
  } = runtimeConfig;
  Object.assign(env, claudeSandboxPermissionEnv({ dangerouslySkipPermissions, targetIsSandbox: executionTargetIsSandbox }));
  if (ctx.observability) applyObservabilityEnvironment(env, ctx.observability);
  let loggedEnv = buildInvocationEnvForLogs(env, {
    runtimeEnv: initialLoggedEnv,
    includeRuntimeKeys: ["HOME", "CLAUDE_CONFIG_DIR"],
    resolvedCommand,
  });
  let effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  const terminalResultCleanupGraceMs = Math.max(
    0,
    asNumber(config.terminalResultCleanupGraceMs, 5_000),
  );
  const effectiveEnv = Object.fromEntries(
    Object.entries({ ...process.env, ...env }).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const modelEnv = executionTargetIsRemote ? env : effectiveEnv;
  const model = resolveClaudeModel(config.model, modelEnv);
  const billingType = resolveClaudeBillingType(effectiveEnv);
  const claudeSkillEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredSkillNames = new Set(resolveClaudeDesiredSkillNames(config, claudeSkillEntries));
  // Keep per-run working-copy paths out of the content-addressed system prompt.
  // Resumed sessions retain that prompt, so refresh the location on every turn.
  let combinedInstructionsContents: string | null = null;
  let instructionsPathDirective = "";
  if (instructionsFilePath) {
    try {
      const instructionsContent = await fs.readFile(instructionsFilePath, "utf-8");
      instructionsPathDirective =
        `Agent instructions for this run were loaded from ${instructionsFilePath}. ` +
        `Resolve any relative file references from ${instructionsFileDir}. ` +
        `This base directory is authoritative for sibling instruction files such as ` +
        `./HEARTBEAT.md, ./SOUL.md, and ./TOOLS.md; do not resolve those from the parent agent directory. ` +
        `This location replaces any instruction file location from earlier turns.`;
      combinedInstructionsContents = instructionsContent +
        "\nUse the agent instruction file location supplied in the current run prompt to resolve relative file references.";
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await onLog(
        "stderr",
        `[paperclip] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
      );
    }
  }
  // Tell the model what the company library actually holds. Without this, an
  // installed-but-not-enabled skill is indistinguishable from a nonexistent
  // one from inside the sandbox, and agents tell users freshly installed
  // skills "are not installed". Deterministic text appended to the
  // instructions, so it participates in the prompt-bundle cache key and only
  // busts the cache when the library really changes.
  const skillLibraryManifest = buildSkillLibraryManifestMarkdown({
    entries: claudeSkillEntries,
    desiredSkillKeys: desiredSkillNames,
  });
  if (skillLibraryManifest) {
    combinedInstructionsContents = combinedInstructionsContents
      ? `${combinedInstructionsContents}\n\n${skillLibraryManifest}`
      : skillLibraryManifest;
  }
  // Missing-source entries must never reach the bundle: their path does not
  // exist, so the bundle hasher would throw and fail the whole run over one
  // broken skill. Log each one instead so the cause lands in the run output.
  const desiredSkillEntries = claudeSkillEntries.filter((entry) => desiredSkillNames.has(entry.key));
  const mountableSkillEntries = desiredSkillEntries.filter((entry) => !isPaperclipSkillSourceMissing(entry));
  for (const entry of desiredSkillEntries) {
    if (!isPaperclipSkillSourceMissing(entry)) continue;
    await onLog(
      "stderr",
      `[paperclip] Warning: skill "${entry.key}" is enabled for this agent but its files are unavailable and it was not mounted${entry.missingDetail ? `: ${entry.missingDetail}` : "."}\n`,
    );
  }
  const promptBundle = await prepareClaudePromptBundle({
    companyId: agent.companyId,
    skills: mountableSkillEntries,
    instructionsContents: combinedInstructionsContents,
    onLog,
  });
  const runtimeMcpServers = ctx.runtimeMcp?.getServers() ?? [];
  const runtimeMcpIdentity = JSON.stringify(
    runtimeMcpServers.map(({ name, url, connectionId }) => ({ name, url, connectionId })),
  );
  const claudeRuntimeStateDir = resolveManagedClaudeRuntimeStateDir(
    process.env,
    agent.companyId,
    agent.id,
  );
  const localMcpConfigPath = await writePaperclipClaudeMcpConfig({
    stateDir: claudeRuntimeStateDir,
    runId,
    servers: runtimeMcpServers,
  });
  const localMcpConfigDir = path.dirname(localMcpConfigPath);
  const sharedClaudeConfigDir = config.managedAiConnection ? asString(configEnv.CLAUDE_CONFIG_DIR, "") : resolveSharedClaudeConfigDir(process.env);
  const networkScope = parseLocalProcessNetworkScope(config.networkScope);
  const filesystemScope = parseLocalProcessFilesystemScope(config.filesystemScope);
  const localProcessSandbox: LocalProcessSandboxOptions | null =
    (filesystemScope || networkScope) && !executionTargetIsRemote
      ? {
          workspaceDir: effectiveExecutionCwd,
          filesystemScope,
          managedPaths: [
            { path: sharedClaudeConfigDir, access: "rw" },
            { path: path.join(path.dirname(sharedClaudeConfigDir), ".claude.json"), access: "rw" },
            { path: promptBundle.addDir, access: "ro" },
            { path: localMcpConfigDir, access: "ro" },
            // The bundle links each skill to its source; mount the sources so the links resolve.
            ...mountableSkillEntries.map((entry) => ({ path: entry.source, access: "ro" as const })),
          ],
          extraPaths: parseLocalProcessSandboxExtraPaths(config.filesystemExtraPaths),
          homeDir: filesystemScope ? path.dirname(sharedClaudeConfigDir) : null,
          networkScope,
          networkAllowlist: parseLocalProcessNetworkAllowlist(config.networkAllowlist),
          networkTrustedUrls: [
            env.PAPERCLIP_API_URL,
            ...runtimeMcpServers.map((server) => server.url),
          ].filter((value): value is string => typeof value === "string" && value.length > 0),
          command: asString(config.filesystemSandboxCommand, "bwrap"),
        }
      : null;
  if (localProcessSandbox) {
    if (filesystemScope) env.CLAUDE_CONFIG_DIR = sharedClaudeConfigDir;
    const scopes = [filesystemScope ? "workspace filesystem" : null, networkScope ? `${networkScope} network` : null]
      .filter(Boolean)
      .join(" and ");
    await onLog(
      "stdout",
      `[paperclip] Confining Claude with ${scopes} scope.\n`,
    );
  }
  // Fingerprint of host-side runtime-contract inputs (e.g. /live CONTRACT.md,
  // macjob.py, the active MCP config). A change to any of them busts the pinned
  // session on the next trigger even though the injected instructions are
  // unchanged, so the prompt-bundle auto-bust alone would keep resuming stale
  // precedent. Empty when unconfigured => no behavior change.
  const runtimeContractFingerprintPaths = asStringArray(config.runtimeContractFingerprintPaths);
  const runtimeContractFingerprint = await buildRuntimeContractFingerprint(runtimeContractFingerprintPaths);
  const useManagedRemoteClaudeConfig =
    executionTargetIsRemote &&
    adapterExecutionTargetUsesManagedHome(executionTarget, Boolean(config.managedAiConnection)) &&
    (!hasExplicitClaudeConfigDir || Boolean(config.managedAiConnection));
  const claudeConfigSeedDir = useManagedRemoteClaudeConfig
    ? config.managedAiConnection ? sharedClaudeConfigDir : await prepareClaudeConfigSeed(process.env, onLog, agent.companyId)
    : null;
  const preparedExecutionTargetRuntime = executionTargetIsRemote
    ? await (async () => {
        await onLog(
          "stdout",
          `[paperclip] Syncing workspace and Claude runtime assets to ${describeAdapterExecutionTarget(executionTarget)}.\n`,
        );
        return await prepareAdapterExecutionTargetRuntime({
          privateRuntime: Boolean(config.managedAiConnection),
          runId,
          agent,
          target: executionTarget,
          adapterKey: "claude",
          timeoutSec,
          workspaceLocalDir: cwd,
          syncWorkspace: executionTarget?.workspaceRealization?.mode !== "in_place",
          installCommand: SANDBOX_INSTALL_COMMAND,
          detectCommand: command,
          onProgress: (line) => onLog("stdout", line),
          onRuntimeProgress: ctx.onRuntimeProgress,
          assets: [
            {
              key: "skills",
              localDir: promptBundle.addDir,
              followSymlinks: true,
            },
            {
              key: "mcp-config",
              localDir: localMcpConfigDir,
              followSymlinks: true,
            },
            ...(claudeConfigSeedDir
              ? [{
                key: "config-seed",
                localDir: claudeConfigSeedDir,
                followSymlinks: true,
              }]
              : []),
          ],
        });
      })()
    : null;
  const restoreRemoteWorkspace = preparedExecutionTargetRuntime
    ? () => preparedExecutionTargetRuntime.restoreWorkspace((line) => onLog("stdout", line))
    : null;
  let paperclipBridge: Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>> = null;
  let sshSessionState: Awaited<ReturnType<typeof prepareSshConversationState>> | null = null;
  try {
    if (preparedExecutionTargetRuntime?.workspaceRemoteDir) {
      effectiveExecutionCwd = preparedExecutionTargetRuntime.workspaceRemoteDir;
    }
    const runtimeExecutionTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, effectiveExecutionCwd);
    refreshPaperclipWorkspaceEnvForExecution({
      env,
      envConfig: configEnv,
      workspaceCwd: effectiveWorkspaceCwd,
      workspaceSource,
      workspaceStrategy,
      workspaceId,
      workspaceRepoUrl,
      workspaceRepoRef,
      workspaceBranch,
      workspaceWorktreePath,
      workspaceHints,
      agentHome,
      executionTargetIsRemote,
      executionCwd: effectiveExecutionCwd,
    });
    const effectivePromptBundleAddDir = executionTargetIsRemote
      ? preparedExecutionTargetRuntime?.assetDirs.skills ??
        path.posix.join(effectiveExecutionCwd, ".paperclip-runtime", "claude", "skills")
      : promptBundle.addDir;
    const effectiveInstructionsFilePath = promptBundle.instructionsFilePath
      ? executionTargetIsRemote
        ? path.posix.join(effectivePromptBundleAddDir, path.basename(promptBundle.instructionsFilePath))
        : promptBundle.instructionsFilePath
      : undefined;
    const effectiveMcpConfigPath = executionTargetIsRemote
      ? path.posix.join(
          preparedExecutionTargetRuntime?.assetDirs["mcp-config"] ??
            path.posix.join(effectiveExecutionCwd, ".paperclip-runtime", "claude", "mcp-config"),
          path.basename(localMcpConfigPath),
        )
      : localMcpConfigPath;
    const remoteClaudeRuntimeRoot = executionTargetIsRemote
      ? preparedExecutionTargetRuntime?.runtimeRootDir ??
        path.posix.join(effectiveExecutionCwd, ".paperclip-runtime", "claude")
      : null;
    const remoteClaudeConfigSeedDir = claudeConfigSeedDir && remoteClaudeRuntimeRoot
      ? preparedExecutionTargetRuntime?.assetDirs["config-seed"] ??
        path.posix.join(remoteClaudeRuntimeRoot, "config-seed")
      : null;
    let remoteClaudeConfigDir = useManagedRemoteClaudeConfig && remoteClaudeRuntimeRoot
      ? path.posix.join(remoteClaudeRuntimeRoot, "config")
      : null;
    if (executionTarget?.kind === "remote" && executionTarget.transport === "ssh" && executionTarget.spec.useHostAuth === false
      && config.managedAiConnection && executionTarget.workspaceRealization?.mode === "in_place" && remoteClaudeConfigDir) {
      const account = parseObject(config.managedAiConnection);
      const identity = asString(account.sessionIdentity, asString(account.identity, ""));
      if (!identity) throw new Error("Managed SSH Claude execution requires an account identity");
      const saved = parseObject(runtime.sessionParams);
      sshSessionState = await prepareSshConversationState({
        adapterKey: "claude", preserve: ["projects"],
        remoteRoot: executionTarget.spec.remoteWorkspacePath, companyId: agent.companyId, agentId: agent.id,
        accountIdentity: identity, executionIdentity: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
        runId, savedScope: saved.sshClaudeAccountScope, savedConversationId: saved.sshClaudeConversationId,
        run: async command => {
          const result = await runAdapterExecutionTargetShellCommand(runId, runtimeExecutionTarget, command, { cwd: effectiveExecutionCwd, env: {}, timeoutSec: 15 });
          if (result.exitCode !== 0 || result.timedOut) throw new Error("Cannot prepare or clean up SSH Claude conversation state");
        },
      });
      remoteClaudeConfigDir = sshSessionState.home;
    }
    if (executionTarget?.kind === "remote" && executionTarget.transport === "ssh" && executionTarget.spec.useHostAuth === false && config.managedAiConnection && remoteClaudeRuntimeRoot) Object.assign(env, managedRemoteHomeEnvironment(remoteClaudeRuntimeRoot));
    if (remoteClaudeConfigDir && remoteClaudeConfigSeedDir && remoteClaudeRuntimeRoot) {
      env.CLAUDE_CONFIG_DIR = remoteClaudeConfigDir;
      loggedEnv.CLAUDE_CONFIG_DIR = remoteClaudeConfigDir;
      const remoteToolShellPrefixPath = resolveRemoteClaudeToolShellPrefixPath(env, remoteClaudeRuntimeRoot);
      await onLog(
        "stdout",
        `[paperclip] Materializing Claude auth/config into ${remoteClaudeConfigDir}.\n`,
      );
      const { toolShellPrefixInstalled } = await materializeRemoteClaudeConfig({
        allowHostCredentials: !config.managedAiConnection,
        runId,
        target: executionTarget,
        remoteClaudeConfigDir,
        remoteClaudeConfigSeedDir,
        remoteToolShellPrefixPath,
        options: {
          cwd,
          env,
          timeoutSec: Math.max(timeoutSec, 15),
          graceSec,
          onLog,
        },
      });
      if (toolShellPrefixInstalled && remoteToolShellPrefixPath) {
        env.CLAUDE_CODE_SHELL_PREFIX = remoteToolShellPrefixPath;
        loggedEnv.CLAUDE_CODE_SHELL_PREFIX = remoteToolShellPrefixPath;
      }
    }
    if (executionTargetIsRemote && adapterExecutionTargetUsesPaperclipBridge(runtimeExecutionTarget)) {
      paperclipBridge = await startAdapterExecutionTargetPaperclipBridge({
        runId,
        target: runtimeExecutionTarget,
        enableSandboxDuplexBridge: adapterExecutionTargetEnablesSandboxDuplexBridge(runtimeExecutionTarget),
        duplexObservabilityRecorder: adapterExecutionTargetDuplexObservabilityRecorder(runtimeExecutionTarget),
        runtimeRootDir: preparedExecutionTargetRuntime?.runtimeRootDir,
        adapterKey: "claude",
        timeoutSec,
        hostApiToken: env.PAPERCLIP_API_KEY,
        onLog,
      });
      if (paperclipBridge) {
        Object.assign(env, paperclipBridge.env);
        const runtimeEnv = ensurePathInEnv({ ...process.env, ...env });
        loggedEnv = buildInvocationEnvForLogs(env, {
          runtimeEnv,
          includeRuntimeKeys: ["HOME", "CLAUDE_CONFIG_DIR"],
          resolvedCommand,
        });
        if (remoteClaudeConfigDir) {
          loggedEnv.CLAUDE_CONFIG_DIR = remoteClaudeConfigDir;
        }
      }
    }
    let effectiveEffort = effort;

    const runtimeSessionParams = parseObject(runtime.sessionParams);
    const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
    const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
    const runtimeRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);
    const runtimePromptBundleKey = asString(runtimeSessionParams.promptBundleKey, "");
    const runtimeMcpServerIdentity = asString(runtimeSessionParams.mcpServerIdentity, "");
    const runtimeRuntimeContractFingerprint = asString(runtimeSessionParams.runtimeContractFingerprint, "");
    // A stored task session (its id lives in sessionParams) is expected to carry a
    // prompt-bundle pin. Without one we cannot tell whether the agent charter /
    // instructions changed since the session was saved, so the prompt-bundle
    // auto-bust can never fire and the session resumes forever against a possibly
    // stale charter. Refuse to resume such a session — a fresh session re-pins to
    // the current bundle and converges on the next heartbeat. Sessions supplied
    // only via runtime.sessionId (e.g. in-run poison recovery) are not stored task
    // sessions and keep resuming as before.
    const storedSessionId = asString(runtimeSessionParams.sessionId, "");
    const storedSessionMissingPromptBundlePin =
      storedSessionId.length > 0 && runtimePromptBundleKey.length === 0;
    const hasMatchingPromptBundle =
      runtimePromptBundleKey.length > 0
        ? runtimePromptBundleKey === promptBundle.bundleKey
        : !storedSessionMissingPromptBundlePin;
    // Runtime-contract auto-bust: when the current fingerprint is configured
    // (non-empty) and differs from the one stored with the session, refuse to
    // resume so a fresh session re-pins to the new contract. A stored fingerprint
    // that is empty (session predates the feature or the input was unconfigured
    // when saved) is treated as "no opinion" and does not bust — mirrors the
    // prompt-bundle pin's lenient handling and keeps AC4 (unconfigured => current
    // behavior) intact.
    const runtimeContractMismatch =
      runtimeSessionId.length > 0 &&
      runtimeContractFingerprint.length > 0 &&
      runtimeRuntimeContractFingerprint.length > 0 &&
      runtimeRuntimeContractFingerprint !== runtimeContractFingerprint;
    const hasMatchingRuntimeContract = !runtimeContractMismatch;
    const hasMatchingMcpServers =
      runtimeMcpServerIdentity.length === 0
        ? runtimeMcpServers.length === 0
        : runtimeMcpServerIdentity === runtimeMcpIdentity;
    const isValidUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runtimeSessionId);
    const promptBundlePinMissing = storedSessionMissingPromptBundlePin && isValidUuid;
    const promptBundlePinMismatch =
      runtimeSessionId.length > 0 && runtimePromptBundleKey.length > 0 && runtimePromptBundleKey !== promptBundle.bundleKey;
    const hasMatchingSessionCwd = claudeSessionCwdMatchesExecutionTarget({
      runtimeSessionCwd,
      effectiveExecutionCwd,
      executionTargetIsRemote,
    });
    const hasMatchingExecutionTarget = adapterExecutionTargetSessionMatches(runtimeRemoteExecution, runtimeExecutionTarget);
    const canResumeSession =
      (!sshSessionState || sshSessionState.canResume) &&
      runtimeSessionId.length > 0 &&
      isValidUuid &&
      hasMatchingPromptBundle &&
      hasMatchingRuntimeContract &&
      // Each CLI invocation loads --mcp-config, including --resume invocations.
      // Refreshing tools does not invalidate the saved conversation.
      hasMatchingSessionCwd &&
      hasMatchingExecutionTarget;
    const sessionId = canResumeSession ? runtimeSessionId : null;
    if (runtimeSessionId && !isValidUuid) {
      await onLog(
        "stdout",
        `[paperclip] Claude session "${runtimeSessionId}" is not a valid UUID and will not be passed to --resume.\n`,
      );
    }
    if (
      runtimeSessionId &&
      isValidUuid &&
      !hasMatchingExecutionTarget
    ) {
      await onLog(
        "stdout",
        `[paperclip] Claude session "${runtimeSessionId}" does not match the current execution target and will not be resumed in "${effectiveExecutionCwd}". Starting a fresh session.\n`,
      );
    } else if (
      runtimeSessionId &&
      isValidUuid &&
      runtimeSessionCwd.length > 0 &&
      !hasMatchingSessionCwd
    ) {
      await onLog(
        "stdout",
        `[paperclip] Claude session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${effectiveExecutionCwd}".\n`,
      );
    }
    if (promptBundlePinMismatch) {
      await onLog(
        "stdout",
        `[paperclip] Claude session "${runtimeSessionId}" was saved for prompt bundle "${runtimePromptBundleKey}" and will not be resumed with "${promptBundle.bundleKey}".\n`,
      );
    }
    if (runtimeSessionId && !hasMatchingMcpServers) {
      await onLog(
        "stdout",
        `[paperclip] Claude runtime MCP server set changed; loading current tools when resuming session "${runtimeSessionId}".\n`,
      );
    }
    // Observability: surface a runtime-contract bust explicitly so a fresh-session
    // start is diagnosable from the run log (e.g. /live flipped CONTRACT.md).
    if (runtimeContractMismatch) {
      await onLog(
        "stdout",
        `[paperclip] Claude session "${runtimeSessionId}" was saved for runtime-contract fingerprint "${runtimeRuntimeContractFingerprint}" but the host-side runtime contract now fingerprints as "${runtimeContractFingerprint}"; it will not be resumed. Starting a fresh session.\n`,
      );
    }
    // Observability guard: a session id with no stored prompt-bundle pin cannot be
    // checked against the current bundle, so the prompt-bundle auto-bust cannot
    // fire for it. Surface it explicitly instead of silently resuming (or silently
    // starting fresh) so a stale-session symptom is diagnosable from the run log.
    if (promptBundlePinMissing) {
      await onLog(
        "stdout",
        `[paperclip] Claude session "${runtimeSessionId}" has no stored prompt-bundle pin (sessionParams.promptBundleKey missing); it will not be resumed so instruction/charter changes take effect. Starting a fresh session pinned to prompt bundle "${promptBundle.bundleKey}".\n`,
      );
    }
    const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
    const templateData = {
      agentId: agent.id,
      companyId: agent.companyId,
      runId,
      company: { id: agent.companyId },
      agent,
      run: { id: runId, source: "on_demand" },
      context,
    };
    const passesConfiguredModel = Boolean(
      model && (!isBedrockAuth(modelEnv) || isBedrockModelId(model)),
    );

    const buildClaudeArgs = (
      resumeSessionId: string | null,
      attemptInstructionsFilePath: string | undefined,
      modelOverride?: string,
    ) => {
      const effectiveModel = modelOverride ?? model;
      const args = ["--print", "--output-format", "stream-json", "--verbose"];
      if (config.managedAiConnection) args.push("--setting-sources", "user");
      if (resumeSessionId) args.push("--resume", resumeSessionId);
      args.push(...buildClaudeExecutionPermissionArgs({
        dangerouslySkipPermissions,
        targetIsRemote: executionTargetIsRemote,
        localProcessUid: process.getuid?.() ?? null,
      }));
      if (chrome) args.push("--chrome");
      // For Bedrock: only pass --model when the ID is a Bedrock-native identifier
      // (e.g. "us.anthropic.*" or ARN). Anthropic-style IDs like "claude-opus-4-6" are invalid
      // on Bedrock, so skip them and let the CLI use its own configured model.
      if (effectiveModel && (!isBedrockAuth(modelEnv) || isBedrockModelId(effectiveModel))) {
        args.push("--model", effectiveModel);
      }
      if (effectiveEffort) args.push("--effort", effectiveEffort);
      if (maxTurns > 0) args.push("--max-turns", String(maxTurns));
      // On resumed sessions the instructions are already in the session cache;
      // re-injecting them via --append-system-prompt-file wastes 5-10K tokens
      // per heartbeat and the Claude CLI may reject the combination outright.
      if (attemptInstructionsFilePath && !resumeSessionId) {
        args.push("--append-system-prompt-file", attemptInstructionsFilePath);
      }
      if (runtimeMcpServers.length > 0) {
        args.push("--mcp-config", effectiveMcpConfigPath, "--strict-mcp-config");
      }
      args.push("--add-dir", effectivePromptBundleAddDir);
      if (extraArgs.length > 0) args.push(...extraArgs);
      return args;
    };

    const parseFallbackErrorMessage = (proc: RunProcessResult) => {
      const stderrLine =
        proc.stderr
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) ?? "";

      if ((proc.exitCode ?? 0) === 0) {
        return "Failed to parse claude JSON output";
      }

      return stderrLine
        ? `Claude exited with code ${proc.exitCode ?? -1}: ${stderrLine}`
        : `Claude exited with code ${proc.exitCode ?? -1}`;
    };

    const runAttempt = async (resumeSessionId: string | null, modelOverride?: string) => {
      await hydrateFreshSessionHandoff(ctx, { resumedSession: Boolean(resumeSessionId) });
      const renderedBootstrapPrompt =
        !resumeSessionId && bootstrapPromptTemplate.trim().length > 0
          ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
          : "";
      const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, {
        resumedSession: Boolean(resumeSessionId),
        includeCommunicationGuidance: false,
      });
      const shouldUseResumeDeltaPrompt = Boolean(resumeSessionId) && wakePrompt.length > 0;
      const renderedPrompt = shouldUseResumeDeltaPrompt || isPaperclipRecoveryWakePayload(context.paperclipWake)
        ? ""
        : renderTemplate(promptTemplate, templateData);
      const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
      const prompt = joinPromptSections([
        instructionsPathDirective,
        renderedBootstrapPrompt,
        selectInitialCommunicationGuidance(context, { resumedSession: Boolean(resumeSessionId) }),
        wakePrompt,
        sessionHandoffNote,
        taskContextNote,
        renderedPrompt,
      ]);
      const promptMetrics = {
        promptChars: prompt.length,
        bootstrapPromptChars: renderedBootstrapPrompt.length,
        wakePromptChars: wakePrompt.length,
        sessionHandoffChars: sessionHandoffNote.length,
        taskContextChars: taskContextNote.length,
        heartbeatPromptChars: renderedPrompt.length,
      };
      const attemptInstructionsFilePath = resumeSessionId ? undefined : effectiveInstructionsFilePath;
      const args = buildClaudeArgs(resumeSessionId, attemptInstructionsFilePath, modelOverride);
      const commandNotes: string[] = [];
      if (!resumeSessionId) {
        commandNotes.push(`Using stable Claude prompt bundle ${promptBundle.bundleKey}.`);
      }
      if (dangerouslySkipPermissions && executionTargetIsRemote) {
        commandNotes.push(
          "Using full Claude permission bypass for remote execution, including connected tools.",
        );
      }
      if (attemptInstructionsFilePath && !resumeSessionId) {
        commandNotes.push(
          `Injected agent instructions via --append-system-prompt-file ${instructionsFilePath} (with current file location in the run prompt)`,
        );
      }
      if (runtimeMcpServers.length > 0) {
        commandNotes.push(
          `Using ${runtimeMcpServers.length} Paperclip-managed MCP server(s) from strict config ${effectiveMcpConfigPath}.`,
        );
      }
      if (onMeta) {
        await onMeta({
          adapterType: "claude_local",
          command: resolvedCommand,
          cwd: effectiveExecutionCwd,
          commandArgs: args,
          commandNotes,
          env: loggedEnv,
          prompt,
          promptMetrics,
          context,
        });
      }

      const consumeAccounting = createClaudeStreamParser();
      const accountingLog = createUsageCheckpointLog(onLog, ctx.onUsage, stdout => {
        const parsed = consumeAccounting(stdout);
        return { usage: parsed.usage ?? undefined, usageBasis: "per_run", costUsd: parsed.costUsd,
          provider: "anthropic", biller: isBedrockAuth(effectiveEnv) ? "aws_bedrock" : "anthropic",
          billingType, model: Object.keys(parseObject(parsed.resultJson?.modelUsage)).length > 1 ? "mixed" : parsed.model || model,
            usageByModel: claudeModelReceipts(parsed.resultJson?.modelUsage), complete: parsed.resultJson !== null };
      });
      const proc = await runAdapterExecutionTargetProcess(runId, runtimeExecutionTarget, command, args, {
        onProcessStopped: providerStop.beginInvocation(),
        cwd,
        env,
        stdin: prompt,
        timeoutSec,
        graceSec,
        onSpawn,
        onRuntimeProgress: ctx.onRuntimeProgress,
        onLog: accountingLog,
        runLogTail: paperclipBridge?.runLogTail,
        settleRunDisposition: paperclipBridge?.settleRunDisposition,
        terminalResultCleanup: {
          graceMs: terminalResultCleanupGraceMs,
          hasTerminalResult: ({ stdout }) => parseClaudeStreamJson(stdout).resultJson !== null,
        },
        localProcessSandbox,
      });
      await accountingLog.flush();

      const parsedStream = parseClaudeStreamJson(proc.stdout);
      const parsed = parsedStream.resultJson ?? parseJson(proc.stdout);
      return { proc, parsedStream, parsed };
    };

    const toAdapterResult = (
      attempt: {
        proc: RunProcessResult;
        parsedStream: ReturnType<typeof parseClaudeStreamJson>;
        parsed: Record<string, unknown> | null;
      },
      opts: { fallbackSessionId: string | null; clearSessionOnMissingSession?: boolean },
    ): AdapterExecutionResult => {
      const { proc, parsedStream, parsed } = attempt;
      const loginMeta = detectClaudeLoginRequired({
        parsed,
        stdout: proc.stdout,
        stderr: proc.stderr,
      });
      const errorMeta =
        loginMeta.loginUrl != null
          ? {
              loginUrl: loginMeta.loginUrl,
            }
          : undefined;

      if (proc.timedOut) {
        return {
          exitCode: proc.exitCode,
          signal: proc.signal,
          timedOut: true,
          usageComplete: parsedStream.resultJson !== null,
          usage: parsedStream.usage ?? undefined,
          usageBasis: "per_run",
          provider: "anthropic",
          biller: isBedrockAuth(effectiveEnv) ? "aws_bedrock" : "anthropic",
          model: Object.keys(parseObject(parsedStream.resultJson?.modelUsage)).length > 1 ? "mixed" : parsedStream.model || model,
          usageByModel: claudeModelReceipts(parsedStream.resultJson?.modelUsage),
          billingType,
          costUsd: parsedStream.costUsd,
          errorMessage: `Timed out after ${timeoutSec}s`,
          errorCode: "timeout",
          errorMeta,
          clearSession: Boolean(opts.clearSessionOnMissingSession),
        };
      }

      if (!parsed) {
        const fallbackErrorMessage = parseFallbackErrorMessage(proc);
        const providerQuota =
          !loginMeta.requiresLogin &&
          (proc.exitCode ?? 0) !== 0 &&
          isClaudeProviderQuotaError({
            parsed: null,
            stdout: proc.stdout,
            stderr: proc.stderr,
            errorMessage: fallbackErrorMessage,
          });
        const transientUpstream =
          !loginMeta.requiresLogin &&
          !providerQuota &&
          (proc.exitCode ?? 0) !== 0 &&
          isClaudeTransientUpstreamError({
            parsed: null,
            stdout: proc.stdout,
            stderr: proc.stderr,
            errorMessage: fallbackErrorMessage,
          });
        const transientRetryNotBefore = providerQuota || transientUpstream
          ? extractClaudeRetryNotBefore({
              parsed: null,
              stdout: proc.stdout,
              stderr: proc.stderr,
              errorMessage: fallbackErrorMessage,
            })
          : null;
        const errorCode = proc.errorCode
          // Forward the transport-level error code from the run-disposition seam
          // first, even on the unparsed path. A lost duplex control channel
          // surfaces the typed `duplex_channel_lost` code before any provider
          // classification, so the CLI lane and the ACP lane report it alike.
          ? proc.errorCode
          : loginMeta.requiresLogin
          ? "claude_auth_required"
          : isClaudeModelNotFoundError({
            parsed: null,
            stdout: proc.stdout,
            stderr: proc.stderr,
            errorMessage: fallbackErrorMessage,
          })
          ? "model_not_found"
          : providerQuota
          ? "provider_quota"
          : transientUpstream
          ? "claude_transient_upstream"
          : null;
        const errorFamily = providerQuota ? "provider_quota" : transientUpstream ? "transient_upstream" : null;
        return {
          exitCode: proc.exitCode,
          signal: proc.signal,
          timedOut: false,
          usageComplete: parsedStream.resultJson !== null,
          usage: parsedStream.usage ?? undefined,
          usageBasis: "per_run",
          provider: "anthropic",
          biller: isBedrockAuth(effectiveEnv) ? "aws_bedrock" : "anthropic",
          model: Object.keys(parseObject(parsedStream.resultJson?.modelUsage)).length > 1 ? "mixed" : parsedStream.model || model,
          usageByModel: claudeModelReceipts(parsedStream.resultJson?.modelUsage),
          billingType,
          costUsd: parsedStream.costUsd,
          errorMessage: fallbackErrorMessage,
          errorCode,
          errorFamily,
          retryNotBefore: transientRetryNotBefore ? transientRetryNotBefore.toISOString() : null,
          errorMeta,
          resultJson: {
            stdout: proc.stdout,
            stderr: proc.stderr,
            ...(errorFamily ? { errorFamily } : {}),
            ...(transientRetryNotBefore
              ? { retryNotBefore: transientRetryNotBefore.toISOString() }
              : {}),
            ...(transientRetryNotBefore
              ? { transientRetryNotBefore: transientRetryNotBefore.toISOString() }
              : {}),
            ...(providerQuota && transientRetryNotBefore
              ? { providerQuotaRetryNotBefore: transientRetryNotBefore.toISOString() }
              : {}),
            ...(proc.terminalResultCleanup ? { unmanagedBackgroundTask: proc.terminalResultCleanup } : {}),
          },
          clearSession: Boolean(opts.clearSessionOnMissingSession),
        };
      }

      const fallbackModelUsageTotals = parsedStream.usage ? null : claudeModelUsageTotals(parsed.modelUsage);
      const usage =
        parsedStream.usage ??
        fallbackModelUsageTotals ??
        (() => {
          const usageObj = parseObject(parsed.usage);
          return {
            inputTokens: asNumber(usageObj.input_tokens, 0),
            cachedInputTokens: asNumber(usageObj.cache_read_input_tokens, 0),
            outputTokens: asNumber(usageObj.output_tokens, 0),
          };
        })();
      const usageBasis = parsedStream.usage
        ? parsedStream.usageBasis
        : fallbackModelUsageTotals
        ? ("per_run" as const)
        : null;

      const rawResolvedSessionId =
        parsedStream.sessionId ??
        (asString(parsed.session_id, opts.fallbackSessionId ?? "") || opts.fallbackSessionId);
      const clearSessionForMaxTurns = isClaudeMaxTurnsResult(parsed);
      const poisonedPreviousMessageId = isClaudePoisonedPreviousMessageIdError(parsed);
      // Fable 5 policy refusals exit cleanly (exitCode=0, is_error=false), so this
      // is intentionally independent of `failed` — otherwise a refusal looks like a
      // successful run to Paperclip and the heartbeat stalls silently. See RY-604.
      const claudeRefusal = isClaudeRefusalResult(parsed);
      const promptBlockedReason = parsedStream.promptBlockedReason;
      const parsedIsError = asBoolean(parsed.is_error, false);
      // The CLI can exit non-zero during teardown *after* it has already emitted a
      // clean result (subtype=success, is_error=false). The work landed, so this is
      // a success with a dirty exit, not a run failure. Every other non-zero exit
      // — and any is_error=true result — still fails.
      // A quota limit stops the run *before* its work is done, so it must never
      // read as a completed run — the wake still has to be retried after the reset.
      // `usageLimit` matches the message; `noWork` is the wording-independent
      // backstop for a result that billed nothing and never got past turn one.
      const usageLimit = isClaudeUsageLimitResult(parsed);
      const noWork = isClaudeNoWorkResult(parsed);
      const completedDirty =
        !parsedIsError &&
        (proc.exitCode ?? 0) !== 0 &&
        isClaudeCleanCompletionResult(parsed) &&
        !loginMeta.requiresLogin &&
        !clearSessionForMaxTurns &&
        !poisonedPreviousMessageId &&
        !claudeRefusal &&
        !promptBlockedReason &&
        !usageLimit &&
        !noWork &&
        // Our own terminal-result cleanup (SIGTERM/SIGKILL of an unmanaged background
        // task) is a managed stop recorded in resultJson.unmanagedBackgroundTask, not a dirty exit.
        !proc.terminalResultCleanup;
      const failed = parsedIsError || ((proc.exitCode ?? 0) !== 0 && !completedDirty);
      // Validate-before-persist guard: never persist a sessionId whose transcript
      // is known-poisoned. The Claude CLI keeps an on-disk JSONL keyed by the
      // session id; if the last entry contains a non-`msg_`-prefixed
      // `previous_message_id`, every subsequent `--resume` hits a 400 from
      // /v1/messages and the issue is permanently unrecoverable until the
      // sessionId is dropped server-side. Drop here so resolveNextSessionState
      // calls clearTaskSessions on the next heartbeat. See RED-978 / RED-976.
      const shouldDropSessionForPoison = poisonedPreviousMessageId;
      const resolvedSessionId = shouldDropSessionForPoison ? null : rawResolvedSessionId;
      const resolvedSessionParams = resolvedSessionId
        ? ({
          sessionId: resolvedSessionId,
          ...(sshSessionState ? { sshClaudeConversationId: sshSessionState.conversationId, sshClaudeAccountScope: sshSessionState.scope } : {}),
          cwd,
          promptBundleKey: promptBundle.bundleKey,
          mcpServerIdentity: runtimeMcpIdentity,
          ...(runtimeContractFingerprint ? { runtimeContractFingerprint } : {}),
          ...(executionTargetIsRemote
            ? {
                remoteExecution: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
              }
            : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
          ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
        } as Record<string, unknown>)
        : null;
      const errorMessage = promptBlockedReason
        ? `Claude prompt was blocked by a UserPromptSubmit hook: ${promptBlockedReason}`
        : completedDirty
        ? `Claude reported a successful result but the process exited with code ${proc.exitCode ?? -1}${
            proc.signal ? ` (signal ${proc.signal})` : ""
          }`
        : failed
        ? describeClaudeFailure(parsed) ?? `Claude exited with code ${proc.exitCode ?? -1}`
        : null;
      const providerQuota =
        failed &&
        !loginMeta.requiresLogin &&
        !clearSessionForMaxTurns &&
        !poisonedPreviousMessageId &&
        isClaudeProviderQuotaError({
          parsed,
          stdout: proc.stdout,
          stderr: proc.stderr,
          errorMessage,
        });
      // Classify *why* teardown went wrong so the follow-up investigation can group
      // these, but keep it out of `errorFamily`/`retryNotBefore`: the work is done,
      // so this run must never feed the transient-retry machinery. Under the merged
      // v2026.824.1 contract the upstream quota classifier wins over the fork's
      // transient classifier, so quota-worded teardowns are recorded as
      // `provider_quota` diagnostics.
      const dirtyTeardownCode = completedDirty
        ? isClaudeTransientUpstreamError({
            parsed,
            stdout: proc.stdout,
            stderr: proc.stderr,
            errorMessage,
          })
          ? "claude_transient_upstream"
          : isClaudeProviderQuotaError({
            parsed,
            stdout: proc.stdout,
            stderr: proc.stderr,
            errorMessage,
          })
          ? "provider_quota"
          : proc.signal
          ? `signal_${proc.signal}`
          : `exit_${proc.exitCode ?? -1}`
        : null;
      const transientUpstream =
        failed &&
        !loginMeta.requiresLogin &&
        !clearSessionForMaxTurns &&
        !poisonedPreviousMessageId &&
        !providerQuota &&
        isClaudeTransientUpstreamError({
          parsed,
          stdout: proc.stdout,
          stderr: proc.stderr,
          errorMessage,
        });
      const transientRetryNotBefore = providerQuota || transientUpstream
        ? extractClaudeRetryNotBefore({
            parsed,
            stdout: proc.stdout,
            stderr: proc.stderr,
            errorMessage,
          })
        : null;
        // A 429 that never reached the model is a no-op dispatch regardless of which
        // family the merged classifier assigns it (upstream quota vs fork transient).
        const preTurnRateLimit =
          (providerQuota || transientUpstream) && isClaudePreTurnRateLimitResult(parsed);
      const resolvedErrorCode = proc.errorCode
        // Forward the transport-level error code from the run-disposition seam
        // first. A lost duplex control channel surfaces the typed
        // `duplex_channel_lost` code before any provider classification.
        ? proc.errorCode
        : loginMeta.requiresLogin
        ? "claude_auth_required"
        // Structured CLI signals outrank the model-not-found detector, which
        // scans the run's full stdout for a literal "model not found" phrase.
        // An agent's own tool output (grepping runtime source, tailing logs,
        // echoing an issue body) lands in that stdout, so a genuine
        // error_max_turns run that merely *mentions* the phrase would otherwise
        // be sealed as model_not_found. Same guard the providerQuota and
        // transientUpstream branches above already apply.
        : failed && !clearSessionForMaxTurns && !poisonedPreviousMessageId && isClaudeModelNotFoundError({
          parsed,
          stdout: proc.stdout,
          stderr: proc.stderr,
          errorMessage,
        })
        ? "model_not_found"
        : completedDirty
        ? "dirty_exit"
        : failed && clearSessionForMaxTurns
        ? "max_turns_exhausted"
        : failed && poisonedPreviousMessageId
        ? "claude_poisoned_previous_message_id"
        : providerQuota
        ? "provider_quota"
        : transientUpstream
        ? "claude_transient_upstream"
        : promptBlockedReason
        ? "claude_prompt_blocked_by_hook"
        : claudeRefusal
        ? "claude_refusal"
        : null;
      const errorFamily = providerQuota
        ? "provider_quota"
        : transientUpstream
        ? "transient_upstream"
        : claudeRefusal
        ? "model_refusal"
        : null;
      const mergedResultJson: Record<string, unknown> = {
        ...parsed,
        ...(completedDirty
          ? {
              dirtyExit: {
                exitCode: proc.exitCode ?? null,
                signal: proc.signal ?? null,
                teardownErrorCode: dirtyTeardownCode,
              },
            }
          : {}),
        ...(sshSessionState && runtimeSessionId && !sshSessionState.canResume
          ? { sessionReset: { code: "claude_ssh_session_state_unavailable" } } : {}),
        ...(failed && clearSessionForMaxTurns ? { stopReason: "max_turns_exhausted" } : {}),
        ...(failed && poisonedPreviousMessageId ? { stopReason: "claude_poisoned_previous_message_id" } : {}),
        ...(claudeRefusal ? { stopReason: "refusal", errorFamily: "model_refusal" } : {}),
        ...(promptBlockedReason ? { result: null, stopReason: "prompt_blocked_by_hook" } : {}),
        ...(errorFamily ? { errorFamily } : {}),
        ...(transientRetryNotBefore ? { retryNotBefore: transientRetryNotBefore.toISOString() } : {}),
        ...(transientRetryNotBefore ? { transientRetryNotBefore: transientRetryNotBefore.toISOString() } : {}),
        ...(providerQuota && transientRetryNotBefore ? { providerQuotaRetryNotBefore: transientRetryNotBefore.toISOString() } : {}),
        ...(proc.terminalResultCleanup ? { unmanagedBackgroundTask: proc.terminalResultCleanup } : {}),
        ...(preTurnRateLimit ? { noOpDispatch: true, noOpDispatchReason: "pre_turn_rate_limit" } : {}),
      };

      return {
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: false,
        usageComplete: parsedStream.resultJson !== null || parsed.type === "result",
        errorMessage,
        errorCode: resolvedErrorCode,
        completedDirty,
        errorFamily,
        retryNotBefore: transientRetryNotBefore ? transientRetryNotBefore.toISOString() : null,
        errorMeta,
        usage,
        usageByModel: claudeModelReceipts(parsed.modelUsage),
        ...(usageBasis ? { usageBasis } : {}),
        sessionId: resolvedSessionId,
        sessionParams: resolvedSessionParams,
        sessionDisplayId: resolvedSessionId,
        provider: "anthropic",
        biller: isBedrockAuth(effectiveEnv) ? "aws_bedrock" : "anthropic",
        model: Object.keys(parseObject(parsed.modelUsage)).length > 1 ? "mixed" : parsedStream.model || asString(parsed.model, model),
        billingType,
        costUsd: parsedStream.costUsd,
        resultJson: mergedResultJson,
        summary: promptBlockedReason ? "" : parsedStream.summary || asString(parsed.result, ""),
        clearSession:
          clearSessionForMaxTurns ||
          // Clear-on-error: a poisoned previous_message_id is a deterministic
          // state error. Force the server to drop persisted session state for
          // this issue so the next continuation starts from a clean slate.
          poisonedPreviousMessageId ||
          Boolean(opts.clearSessionOnMissingSession && !resolvedSessionId),
      };
    };

    const minimumCliVersion = passesConfiguredModel && claudeCommandLooksLike(command, "claude")
      ? minimumClaudeCliVersionForModel(model)
      : null;
    if (minimumCliVersion) {
      const prepared = await prepareCompatibleClaudeCommand({
        runId,
        command,
        target: runtimeExecutionTarget,
        cwd,
        env,
        timeoutSec,
        graceSec,
        minimumVersion: minimumCliVersion,
      });
      if (prepared.check) {
        await onLog("stderr", `[paperclip] ${prepared.check.message} ${prepared.check.detail ?? ""}\n`);
      }
      command = prepared.command;
      resolvedCommand = prepared.command === "claude" ? resolvedCommand : prepared.command;
      loggedEnv = buildInvocationEnvForLogs(env, {
        runtimeEnv: loggedEnv,
        includeRuntimeKeys: ["HOME", "CLAUDE_CONFIG_DIR"],
        resolvedCommand,
      });
      const detectedCliVersion = prepared.version;
      if (
        !detectedCliVersion ||
        !claudeCliVersionAtLeast(detectedCliVersion, minimumCliVersion)
      ) {
        const detected = detectedCliVersion
          ? `detected ${detectedCliVersion}`
          : "could not determine the installed version";
        const errorMessage =
          `${model} requires Claude Code ${minimumCliVersion} or newer${LEGACY_CLAUDE_CLI_VERSION_ERROR_MARKER} ${detected}. ` +
          "Upgrade Claude Code or restore the default ACP lane before retrying.";
        await onLog("stderr", `[paperclip] ${errorMessage}\n`);
        return {
          exitCode: 1,
          signal: null,
          timedOut: false,
          errorMessage,
          errorCode: "claude_cli_version_incompatible",
          provider: "anthropic",
          biller: isBedrockAuth(effectiveEnv) ? "aws_bedrock" : "anthropic",
          model,
          billingType,
          resultJson: {
            stopReason: "claude_cli_version_incompatible",
            claudeCodeEngine: "cli",
            requiredClaudeCodeVersion: minimumCliVersion,
            detectedClaudeCodeVersion: detectedCliVersion,
          },
        };
      }
    }

    if (executionTargetIsSandbox && effort) {
      const supportsEffort = await claudeCommandSupportsEffortFlag({
        runId,
        command,
        target: runtimeExecutionTarget,
        cwd,
        env,
        timeoutSec,
        graceSec,
      });
      if (supportsEffort === false) {
        effectiveEffort = "";
        await onLog(
          "stderr",
          `[paperclip] Claude CLI in the environment does not advertise --effort; omitting configured effort "${effort}". Upgrade the environment CLI/image to restore reasoning-effort control.\n`,
        );
      }
    }

    const initial = await runAttempt(sessionId ?? null);
    const sessionErrorKind =
      sessionId &&
      !initial.proc.timedOut &&
      (initial.proc.exitCode ?? 0) !== 0 &&
      initial.parsed
        ? isClaudeUnknownSessionError(initial.parsed)
          ? "unknown"
          : isClaudePoisonedPreviousMessageIdError(initial.parsed)
          ? "poisoned"
          : isClaudeImageProcessingError(initial.parsed)
          ? "image"
          : null
        : null;

    if (sessionErrorKind !== null) {
      const reason =
        sessionErrorKind === "poisoned"
          ? "returned a poisoned message-id"
          : sessionErrorKind === "image"
          ? "contains an unprocessable image"
          : "is unavailable";
      await onLog(
        "stdout",
        `[paperclip] Claude resume session "${sessionId}" ${reason}; retrying with a fresh session.\n`,
      );
      if (sessionErrorKind === "poisoned" && !executionTargetIsRemote) {
        const claudeConfigDir = resolveSharedClaudeConfigDir(effectiveEnv);
        // Mirrors Claude Code's project-dir encoding: non-alphanumeric chars become "-"; existing hyphens pass through.
        const encodedCwd = effectiveExecutionCwd.replace(/[^a-zA-Z0-9-]/g, "-");
        const poisonedJsonlPath = path.join(claudeConfigDir, "projects", encodedCwd, `${sessionId}.jsonl`);
        let unlinked = false;
        try {
          await fs.unlink(poisonedJsonlPath);
          unlinked = true;
        } catch {
          // best-effort; session is cleared server-side regardless
        }
        if (unlinked) {
          try {
            await onLog("stdout", `[paperclip] Removed poisoned session file: ${poisonedJsonlPath}\n`);
          } catch {
            // log stream may be closed; the unlink already succeeded
          }
        }
      }
      const retry = await runAttempt(null);
      return toAdapterResult(retry, { fallbackSessionId: null, clearSessionOnMissingSession: true });
    }

    // Fallback-on-refusal: a policy refusal exits cleanly (exitCode=0,
    // is_error=false), so it is never a session error and lands here. When a
    // distinct, allowed fallbackModel is configured, retry EXACTLY ONCE on a
    // fresh session with that model and return its result instead of the
    // refusal. One-shot only — the fallback attempt's own result (refusal,
    // error, or success) is surfaced as-is, so there is no retry loop.
    if (
      fallbackModel &&
      fallbackModel !== model &&
      isClaudeRefusalResult(initial.parsed)
    ) {
      if (!isAllowedFallbackModel(fallbackModel)) {
        // SECURITY-CRITICAL: never route refused work to an unknown or
        // safeguards-lifted model (e.g. claude-mythos-5). Log and surface the
        // original refusal unchanged.
        await onLog(
          "stdout",
          `[paperclip] ${model || "primary model"} refused but fallbackModel "${fallbackModel}" is not an allowed fallback target; surfacing refusal.\n`,
        );
      } else {
        await onLog(
          "stdout",
          `[paperclip] ${model || "primary model"} refused; falling back to ${fallbackModel}.\n`,
        );
        const fallbackAttempt = await runAttempt(null, fallbackModel);
        const fallbackResult = toAdapterResult(fallbackAttempt, {
          fallbackSessionId: null,
          clearSessionOnMissingSession: true,
        });
        // Telemetry: refusal + fallback means two billed calls. Surface flags so
        // cost/monitoring can attribute the extra call and see fallback fired.
        fallbackResult.resultJson = {
          ...(fallbackResult.resultJson ?? {}),
          fallbackModelUsed: true,
          primaryRefused: true,
          primaryModel: model || null,
          fallbackModel,
        };
        return fallbackResult;
      }
    }

    return toAdapterResult(initial, { fallbackSessionId: !sshSessionState || sshSessionState.canResume ? runtimeSessionId || runtime.sessionId : null });
  } finally {
    try {
      await providerStop.collectBeforeRestore();
    } finally {
      try {
        if (paperclipBridge) {
          await paperclipBridge.stop();
        }
      } finally {
        try {
          await sshSessionState?.cleanup();
        } finally {
          if (restoreRemoteWorkspace) {
            await onLog(
              "stdout",
              `[paperclip] Restoring workspace changes from ${describeAdapterExecutionTarget(executionTarget)}.\n`,
            ).catch(() => undefined);
            await restoreRemoteWorkspace();
          }
        }
      }
    }
  }
}
