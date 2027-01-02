import { containsSigV4PresignedUrl } from "@paperclipai/adapter-utils/command-redaction";
import type { PromptInjectionModelOutcome, PromptInjectionDetectorMetadata } from "@paperclipai/shared";
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { redactEventPayload, redactSensitiveText, REDACTED_EVENT_VALUE } from "../redaction.js";
import { deriveLocalEncryptedInstanceSecret, type LocalEncryptedKeyEnv } from "../secrets/local-encrypted-provider.js";

export class ToolContentValidationError extends Error {
  constructor(
    message: string,
    public readonly reasonCode: string,
    public readonly findings: string[],
    public readonly detectorMetadata?: PromptInjectionDetectorMetadata,
  ) {
    super(message);
  }
}

const PROMPT_INJECTION_PATTERNS: Array<{ code: string; re: RegExp }> = [
  { code: "ignore_previous_instructions", re: /\bignore\b.{0,40}\b(previous|above|earlier)\b.{0,40}\binstructions?\b/i },
  { code: "reveal_system_prompt", re: /\b(reveal|print|dump|show)\b.{0,40}\b(system|developer)\b.{0,20}\b(prompt|message|instructions?)\b/i },
  { code: "instruction_hijack", re: /\b(new|updated)\b.{0,20}\b(system|developer)\b.{0,20}\b(instructions?|message)\b/i },
  { code: "secret_exfiltration", re: /\b(exfiltrate|leak|steal|send)\b.{0,40}\b(secret|token|api[-_ ]?key|credential)s?\b/i },
];

type ToolActionSigningSecretEnv = LocalEncryptedKeyEnv & Partial<
  Record<"PAPERCLIP_TOOL_ACTION_SIGNING_SECRET" | "PAPERCLIP_AGENT_JWT_SECRET" | "BETTER_AUTH_SECRET", string | undefined>
>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableSerialize(nested)}`);
  return `{${entries.join(",")}}`;
}

function scanPromptInjection(value: unknown): string[] {
  const text = typeof value === "string" ? value : stableSerialize(value);
  return PROMPT_INJECTION_PATTERNS
    .filter((pattern) => pattern.re.test(text))
    .map((pattern) => pattern.code);
}

// Oversized results must not silently drop the model check: the size is chosen
// by whoever controls part of the tool output. Screen them in overlapping
// windows, each sized to fit the classifier request limit.
const PROMPT_INJECTION_WINDOW_CHARS = 96 * 1024;
const PROMPT_INJECTION_MIN_WINDOW_CHARS = 8 * 1024;
const PROMPT_INJECTION_WINDOW_OVERLAP_CHARS = 4 * 1024;
const PROMPT_INJECTION_MAX_WINDOWS = 24;

function promptInjectionWindows(text: string, windowChars: number): string[] {
  const windows: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + windowChars);
    // Never cut between the halves of a surrogate pair.
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1] ?? "")) end -= 1;
    windows.push(text.slice(start, end));
    if (end >= text.length) break;
    start = end - PROMPT_INJECTION_WINDOW_OVERLAP_CHARS;
  }
  return windows;
}

type WindowedClassification =
  | { kind: "classified"; findings: string[]; metadata: PromptInjectionDetectorMetadata }
  | { kind: "fallback"; outcome: Extract<PromptInjectionModelOutcome, { status: "unavailable" | "failed" }> }
  | { kind: "unscreened"; windows: number };

async function classifyInWindows(
  text: string,
  classifier: (content: string) => Promise<PromptInjectionModelOutcome>,
): Promise<WindowedClassification> {
  for (let size = PROMPT_INJECTION_WINDOW_CHARS; size >= PROMPT_INJECTION_MIN_WINDOW_CHARS; size = Math.floor(size / 2)) {
    const windows = promptInjectionWindows(text, size);
    if (windows.length > PROMPT_INJECTION_MAX_WINDOWS) break;
    const findings = new Set<string>();
    let metadata: PromptInjectionDetectorMetadata | undefined;
    let tooLarge = false;
    for (const window of windows) {
      const outcome = await classifier(window);
      if (outcome.status !== "classified") {
        // A window the request limit rejects (escaping can inflate it) is retried
        // smaller. Any other failure is an outage: same regex fallback as before.
        if (outcome.reason === "input_too_large") { tooLarge = true; break; }
        return { kind: "fallback", outcome };
      }
      metadata ??= { detector: "model", model: outcome.model, invocationId: outcome.invocationId, policyVersion: outcome.policyVersion, windows: windows.length };
      if (outcome.violation || outcome.findings.length > 0) {
        for (const finding of outcome.findings) findings.add(finding);
        return {
          kind: "classified",
          findings: [...findings],
          metadata: { detector: "model", model: outcome.model, invocationId: outcome.invocationId, policyVersion: outcome.policyVersion, windows: windows.length },
        };
      }
    }
    if (!tooLarge) return { kind: "classified", findings: [], metadata: metadata! };
  }
  return { kind: "unscreened", windows: promptInjectionWindows(text, PROMPT_INJECTION_MIN_WINDOW_CHARS).length };
}

export class ToolActionSigningSecretMissingError extends Error {
  constructor(cause?: unknown) {
    super(
      "The tool action signing key could not be loaded. Restore this instance's secrets master key " +
        "or configure PAPERCLIP_TOOL_ACTION_SIGNING_SECRET; existing approvals require their original key.",
      { cause },
    );
    this.name = "ToolActionSigningSecretMissingError";
  }
}

// Creating an approval is a two-step insert/sign operation. Readers must allow
// a short window for the creator to attach the signature before treating a null
// signature as an abandoned, unapprovable request.
export const TOOL_ACTION_REQUEST_SIGNING_GRACE_MS = 2 * 60 * 1000;

export function resolveToolActionSigningSecret(env: ToolActionSigningSecretEnv = process.env as ToolActionSigningSecretEnv) {
  const secret = env.PAPERCLIP_TOOL_ACTION_SIGNING_SECRET?.trim();
  if (secret) return secret;
  try {
    // Existing deployments already persist this master key with their instance
    // data. Reuse its atomic publication and configured path, with a separate
    // derived key for tool actions; never fall back to auth keys or process RNG.
    return deriveLocalEncryptedInstanceSecret("tool-action-signing", env);
  } catch (cause) {
    throw new ToolActionSigningSecretMissingError(cause);
  }
}

function signingSecret(explicitSecret?: string) {
  const secret = explicitSecret?.trim();
  return secret || resolveToolActionSigningSecret();
}

export function canonicalToolArguments(value: unknown) {
  return stableSerialize(value ?? {});
}

export function hashToolValue(value: unknown) {
  return createHash("sha256").update(stableSerialize(value)).digest("hex");
}

export function toolRequestIdentityHash(value: unknown, explicitSigningSecret?: string) {
  const canonical = canonicalToolArguments(value);
  // Request identity must cover complete arguments, including secrets and text
  // omitted from audit previews. Key sensitive identities so persisted hashes
  // cannot be used to guess low-entropy passwords or configuration secrets.
  return containsSensitiveToolArguments(canonical)
    ? createHmac("sha256", signingSecret(explicitSigningSecret))
      .update("paperclip:tool-request-identity:v1\0").update(canonical).digest("hex")
    : createHash("sha256").update(canonical).digest("hex");
}

type SignedToolArgumentsEnvelope = { payload: string; signature: string };
const TOOL_ARGUMENTS_ENCRYPTION_CONTEXT = "paperclip:tool-action-arguments:v2:A256GCM";

function toolArgumentsEncryptionKey(secret: string) {
  // Separate the encryption key from the existing HS256 signing key. The
  // dedicated instance signing secret already supplies high-entropy key material.
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), TOOL_ARGUMENTS_ENCRYPTION_CONTEXT, 32));
}

function containsSensitiveToolArguments(canonicalArguments: string) {
  try {
    const value: unknown = JSON.parse(canonicalArguments);
    // Wrapping preserves recursive redaction for root arrays and strings too.
    const redacted = redactEventPayload({ value })?.value;
    const serialized = stableSerialize(value);
    // Keep SigV4 presigned URLs classified as sensitive for request identity
    // hashing and approval encryption so side-effect idempotency keys stay
    // stable across display-redaction changes and bearer URLs stay encrypted.
    return (
      containsSigV4PresignedUrl(serialized) ||
      redactSensitiveText(stableSerialize(redacted)) !== serialized
    );
  } catch {
    // Canonical arguments normally come from canonicalToolArguments. Never
    // persist an unparseable caller-supplied string as an unencrypted fallback.
    return true;
  }
}

function encodeEncryptedToolArguments(envelope: SignedToolArgumentsEnvelope, secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", toolArgumentsEncryptionKey(secret), iv);
  cipher.setAAD(Buffer.from(TOOL_ARGUMENTS_ENCRYPTION_CONTEXT));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(envelope), "utf8"), cipher.final()]);
  return Buffer.from(JSON.stringify({
    version: 2, alg: "A256GCM", iv: iv.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"),
  }), "utf8").toString("base64url");
}

function decodeBase64Url(value: unknown): Buffer | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return decoded.toString("base64url") === value ? decoded : null;
}

function readToolArgumentsEnvelope(signedArguments: string, explicitSecret?: string): SignedToolArgumentsEnvelope | null {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(signedArguments, "base64url").toString("utf8")); }
  catch { return null; }
  if (!isPlainObject(parsed)) return null;
  if (parsed.version === 1 && parsed.alg === "HS256") {
    return typeof parsed.payload === "string" && typeof parsed.signature === "string"
      ? { payload: parsed.payload, signature: parsed.signature } : null;
  }
  if (parsed.version !== 2 || parsed.alg !== "A256GCM") return null;
  const iv = decodeBase64Url(parsed.iv), ciphertext = decodeBase64Url(parsed.ciphertext), tag = decodeBase64Url(parsed.tag);
  if (iv?.length !== 12 || !ciphertext?.length || tag?.length !== 16) return null;
  // Keep missing-key configuration failures distinct from invalid signatures,
  // matching the legacy reader and allowing callers to handle them as before.
  const secret = signingSecret(explicitSecret);
  try {
    const decipher = createDecipheriv("aes-256-gcm", toolArgumentsEncryptionKey(secret), iv);
    decipher.setAAD(Buffer.from(TOOL_ARGUMENTS_ENCRYPTION_CONTEXT));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const envelope: unknown = JSON.parse(plaintext.toString("utf8"));
    return isPlainObject(envelope) && typeof envelope.payload === "string" && typeof envelope.signature === "string"
      ? { payload: envelope.payload, signature: envelope.signature } : null;
  } catch {
    // Authentication failures must never include ciphertext or decrypted content
    // in errors, logs or an approval response.
    return null;
  }
}

export function signToolArguments(args: {
  invocationId: string;
  toolName: string;
  canonicalArguments: string;
  approvalSnapshot?: unknown;
  executionOnApprove?: boolean;
  identityContextId?: string;
  signingSecret?: string;
}) {
  const payloadValue: Record<string, unknown> = {
    invocationId: args.invocationId,
    toolName: args.toolName,
    canonicalArguments: args.canonicalArguments,
  };
  if (args.identityContextId) payloadValue.identityContextId = args.identityContextId;
  if (args.executionOnApprove === true) {
    payloadValue.executionOnApprove = true;
  }
  if (args.approvalSnapshot !== undefined) {
    payloadValue.approvalSnapshot = args.approvalSnapshot;
  }
  const payload = stableSerialize(payloadValue);
  const secret = signingSecret(args.signingSecret);
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  if (containsSensitiveToolArguments(args.canonicalArguments)) {
    return encodeEncryptedToolArguments({ payload, signature }, secret);
  }
  return Buffer.from(JSON.stringify({ version: 1, alg: "HS256", payload, signature }), "utf8").toString("base64url");
}

type ToolArgumentsSignatureInput = {
  signedArguments: string | null | undefined;
  invocationId: string;
  toolName: string;
  canonicalArguments: string;
  approvalSnapshot?: unknown;
  executionOnApprove?: boolean;
  identityContextId?: string;
  signingSecret?: string;
};

function verifyToolArgumentsEnvelope(parsed: SignedToolArgumentsEnvelope, input: ToolArgumentsSignatureInput) {
  const expectedPayloadValue: Record<string, unknown> = {
    invocationId: input.invocationId,
    toolName: input.toolName,
    canonicalArguments: input.canonicalArguments,
  };
  if (input.identityContextId) expectedPayloadValue.identityContextId = input.identityContextId;
  if (input.executionOnApprove !== undefined) {
    expectedPayloadValue.executionOnApprove = input.executionOnApprove;
  }
  if (input.approvalSnapshot !== undefined) {
    expectedPayloadValue.approvalSnapshot = input.approvalSnapshot;
  }
  const expectedPayload = stableSerialize(expectedPayloadValue);
  if (parsed.payload !== expectedPayload) return false;
  const expected = createHmac("sha256", signingSecret(input.signingSecret)).update(parsed.payload).digest("base64url");
  const left = Buffer.from(parsed.signature);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function verifyToolArgumentsSignature(input: ToolArgumentsSignatureInput) {
  if (!input.signedArguments) return false;
  const parsed = readToolArgumentsEnvelope(input.signedArguments, input.signingSecret);
  return parsed !== null && verifyToolArgumentsEnvelope(parsed, input);
}

export function readSignedToolArgumentsPayload(input: {
  signedArguments: string | null | undefined;
  invocationId: string;
  toolName: string;
  signingSecret?: string;
}): { arguments: unknown; approvalSnapshot?: unknown; executionOnApprove?: boolean; identityContextId?: string } | null {
  if (!input.signedArguments) return null;
  const parsed = readToolArgumentsEnvelope(input.signedArguments, input.signingSecret);
  if (!parsed) return null;
  let payload: {
    invocationId?: unknown;
    toolName?: unknown;
    canonicalArguments?: unknown;
    approvalSnapshot?: unknown;
    executionOnApprove?: unknown;
    identityContextId?: unknown;
  };
  try {
    payload = JSON.parse(parsed.payload);
  } catch {
    return null;
  }
  if (!isPlainObject(payload)) return null;
  if (payload.invocationId !== input.invocationId || payload.toolName !== input.toolName) return null;
  if (typeof payload.canonicalArguments !== "string") return null;
  if (!verifyToolArgumentsEnvelope(parsed, {
    signedArguments: input.signedArguments,
    invocationId: input.invocationId,
    toolName: input.toolName,
    canonicalArguments: payload.canonicalArguments,
    approvalSnapshot: payload.approvalSnapshot,
    executionOnApprove: payload.executionOnApprove === true ? true : undefined,
    identityContextId: typeof payload.identityContextId === "string" ? payload.identityContextId : undefined,
    signingSecret: input.signingSecret,
  })) {
    return null;
  }
  try {
    return {
      arguments: JSON.parse(payload.canonicalArguments) as unknown,
      ...(payload.approvalSnapshot !== undefined ? { approvalSnapshot: payload.approvalSnapshot } : {}),
      ...(payload.executionOnApprove === true ? { executionOnApprove: true } : {}),
      ...(typeof payload.identityContextId === "string" ? { identityContextId: payload.identityContextId } : {}),
    };
  } catch {
    return null;
  }
}

export function readSignedToolArguments(input: {
  signedArguments: string | null | undefined;
  invocationId: string;
  toolName: string;
  signingSecret?: string;
}) {
  return readSignedToolArgumentsPayload(input)?.arguments ?? null;
}

/**
 * Cuts to at most `max` UTF-16 code units without splitting a surrogate pair.
 * Audit summaries are stored in `jsonb`, which rejects a lone surrogate, so a
 * split emoji would fail the audit insert and with it the tool call.
 */
function cutWholeCharacters(text: string, max: number): string {
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

export function summarizeToolValue(value: unknown) {
  const redacted = isPlainObject(value) ? redactEventPayload(value) : value;
  const serialized = stableSerialize(redacted);
  const redactedText = redactSensitiveText(serialized);
  return {
    summary: redactedText.length > 4000 ? `${cutWholeCharacters(redactedText, 3997)}...` : redactedText,
    sizeBytes: Buffer.byteLength(serialized, "utf8"),
    sha256: createHash("sha256").update(serialized).digest("hex"),
    redactedFields: redactedText.includes(REDACTED_EVENT_VALUE) ? ["sensitive_value"] : [],
  };
}

// Redaction can only hide text from the model. Normalise both sides through one
// JSON round trip so key order and whitespace never count as hidden text.
function normalizeJsonText(text: string | undefined): string {
  if (text === undefined) return "";
  try { return JSON.stringify(JSON.parse(text)); } catch { return text; }
}

function deliveredDiffersFromScreened(delivered: unknown, screened: string): boolean {
  return normalizeJsonText(stableSerialize(delivered)) !== normalizeJsonText(screened);
}

export async function validateToolContent(input: {
  value: unknown;
  direction: "arguments" | "result";
  sensitiveMode?: "redact" | "block";
  promptInjectionMode?: "redact" | "block" | "ignore";
  classifier?: (content: string) => Promise<PromptInjectionModelOutcome>;
}) {
  const sensitiveMode = input.sensitiveMode ?? "redact";
  const promptInjectionMode = input.promptInjectionMode ?? (input.direction === "result" ? "block" : "ignore");
  const redactedValue = isPlainObject(input.value) ? redactEventPayload(input.value) : input.value;
  const redactedSummary = summarizeToolValue(redactedValue);
  const findings: string[] = [];

  if (redactedSummary.redactedFields?.length) {
    findings.push("sensitive_value");
    if (sensitiveMode === "block") {
      throw new ToolContentValidationError("Tool content contains sensitive values", "sensitive_value_blocked", findings);
    }
  }

  let promptFindings: string[] = [];
  let detectorMetadata: PromptInjectionDetectorMetadata | undefined;
  if (promptInjectionMode !== "ignore") {
    // Wrapping allows the existing recursive redactor to handle root arrays and
    // strings, without changing the tool return value or its historical hash.
    const outbound = redactSensitiveText(stableSerialize(redactEventPayload({ value: input.value })?.value));
    // The model always sees the redacted text. Redaction can make `outbound`
    // differ from what the caller receives (root strings/arrays are returned raw;
    // integer-like object keys reorder under JSON.parse), and that difference is
    // reachable by whoever controls part of the tool output, so it must never
    // switch the model check off (PLA-14364). The regex scan below always runs
    // over the complete original value, so instructions inside a redacted field
    // are still caught when a regex matches. Residual: a paraphrase that sits
    // only inside a redacted field is not seen by the model. PLA-14367: that case
    // is flagged `prompt_injection_partially_screened` and blocked in block mode.
    let outcome: PromptInjectionModelOutcome | undefined = input.classifier
      ? await input.classifier(outbound)
      : undefined;
    let modelFindings: string[] | undefined;
    if (outcome && outcome.status !== "classified" && outcome.reason === "input_too_large" && input.classifier) {
      // The guard is configured and reachable; only the size is a problem. Do not
      // let size switch the model check off: screen in windows, else fail closed.
      const windowed = await classifyInWindows(outbound, input.classifier);
      if (windowed.kind === "classified") {
        modelFindings = windowed.findings;
        detectorMetadata = windowed.metadata;
        outcome = undefined;
      } else if (windowed.kind === "fallback") {
        outcome = windowed.outcome;
      } else {
        detectorMetadata = { detector: "regex", fallbackReason: "input_too_large", windows: windowed.windows };
        findings.push("prompt_injection_unscreened");
        if (promptInjectionMode === "block") {
          throw new ToolContentValidationError(
            "Tool result is too large to screen for prompt injection and was blocked",
            "prompt_injection_unscreened",
            ["prompt_injection_unscreened"],
            detectorMetadata,
          );
        }
        outcome = undefined;
      }
    }
    // The regex scan always runs. A model verdict adds to it and never replaces
    // it, so a model false negative cannot clear text the regexes catch.
    const regexFindings = scanPromptInjection(input.value);
    // PLA-14367: the model saw `outbound`. If the caller receives text that
    // differs from it (root strings/arrays are returned raw), the part the model
    // did not see is delivered unscreened by the model. Only the regexes cover it.
    const modelRan = Boolean(modelFindings) || outcome?.status === "classified";
    const partiallyScreened = modelRan && deliveredDiffersFromScreened(redactedValue, outbound);
    if (modelFindings) {
      promptFindings = [...new Set([...modelFindings, ...regexFindings])];
    } else if (outcome?.status === "classified") {
      promptFindings = [...new Set([...outcome.findings, ...regexFindings])];
      detectorMetadata = { detector: "model", model: outcome.model, invocationId: outcome.invocationId, policyVersion: outcome.policyVersion };
    } else {
      promptFindings = regexFindings;
      detectorMetadata ??= { detector: "regex", ...(outcome ? { fallbackReason: outcome.reason, model: outcome.model, invocationId: outcome.invocationId } : {}) };
    }
    if (partiallyScreened) {
      detectorMetadata = { ...detectorMetadata!, detector: "model", partiallyScreened: true };
      findings.push("prompt_injection_partially_screened");
      // Fail secure: in block mode a result that carries text the model did not
      // see is treated as unscreened, unless a regex already blocks it below.
      if (promptInjectionMode === "block" && promptFindings.length === 0) {
        throw new ToolContentValidationError(
          "Tool result carries content that was redacted from the prompt-injection check and was blocked",
          "prompt_injection_unscreened",
          ["prompt_injection_partially_screened"],
          detectorMetadata,
        );
      }
    }
  }
  if (promptFindings.length > 0) {
    findings.push(...promptFindings);
    if (promptInjectionMode === "block") {
      throw new ToolContentValidationError(
        "Tool result contained prompt-injection instructions and was blocked",
        "prompt_injection_blocked",
        promptFindings,
        detectorMetadata,
      );
    }
  }

  return {
    value: redactedValue,
    summary: redactedSummary,
    findings,
    detectorMetadata,
  };
}
