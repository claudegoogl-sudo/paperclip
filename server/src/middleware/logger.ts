import path from "node:path";
import fs from "node:fs";
import pino from "pino";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Logger } from "pino";
import { pinoHttp } from "pino-http";
import { HTTP_LOG_REDACT_PATHS } from "./http-log-redaction.js";
import { readConfigFile } from "../config-file.js";
import { resolveDefaultLogsDir, resolveHomeAwarePath } from "../home-paths.js";
import {
  isPrivateWebhookHttpRequest,
  isSecretSensitiveHttpRequest,
  isPrivateAgentCommentaryHttpRequest,
  isPrivateAgentObservabilityHttpRequest,
  isPrivateMuseHttpRequest,
  isPrivateDotPrincipalHttpRequest,
  isPrivateToolCallHttpRequest,
  shouldSilenceHttpSuccessLog,
} from "./http-log-policy.js";
import { redactSecretsForLog, redactSecretsDeepForLog } from "../secret-patterns.js";
import {
  redactSensitive,
  stripSecretBearingUrlParts,
} from "./redact-sensitive.js";
import { redactWorkspaceHandoffTicket } from "../auth/workspace-login-handoff.js";
import { prettySharedOptions } from "./pretty-log-options.js";


/**
 * Censor used by pino `redact` to scrub secret patterns from the serialised
 * request fields (`req.url`, `req.query.*`, `req.headers.*`). The matched
 * substring is replaced with its class marker via the shared module so this
 * surface cannot drift from the write-block denylist. Headers that are
 * credentials regardless of shape (`authorization`, `proxy-authorization`,
 * `cookie`, `set-cookie`, CSRF/X-API-key headers — the upstream
 * HTTP_LOG_REDACT_PATHS set) are special-cased to a full `[Redacted]`.
 *
 * SECURITY-CRITICAL: The log surface uses the `...ForLog` variant: the
 * Option A issuer-allowlist applies ONLY to the write-block (free-text bodies);
 * a live `iss=paperclip` run JWT must never be persisted to `server.log`, so
 * here every JWT shape is redacted regardless of issuer.
 */
const FULLY_REDACTED_HEADER_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-csrf-token",
  "x-xsrf-token",
  "x-api-key",
]);

function redactRequestField(value: unknown, path: string[]): unknown {
  const key = path[path.length - 1];
  if (FULLY_REDACTED_HEADER_KEYS.has(key)) return "[Redacted]";
  return typeof value === "string" ? redactSecretsForLog(value) : value;
}

function resolveServerLogDir(): string {
  const envOverride = process.env.PAPERCLIP_LOG_DIR?.trim();
  if (envOverride) return resolveHomeAwarePath(envOverride);

  let fileLogDir: string | undefined;
  try {
    fileLogDir = readConfigFile()?.logging.logDir?.trim();
  } catch {
    // Config snapshot not initialised yet (early import, tests): use the default log dir.
    fileLogDir = undefined;
  }
  if (fileLogDir) return resolveHomeAwarePath(fileLogDir);

  return resolveDefaultLogsDir();
}

const logDir = resolveServerLogDir();
fs.mkdirSync(logDir, { recursive: true });

const logFile = path.join(logDir, "server.log");

const sharedOpts = prettySharedOptions;

const isProduction = process.env.NODE_ENV === "production";

// Union of the upstream credential-header paths and the fork's serialised
// request-field paths, all funnelled through the pattern-aware censor above
// (credential headers → full `[Redacted]`, everything else → pattern redact).
const LOG_REDACT_PATHS = [...new Set([...HTTP_LOG_REDACT_PATHS, "req.url", "req.query.*", "req.headers.*"])];

// One log transport per process, even when this module is evaluated more than
// once (upstream v2026.1207.0).
//
// `pino.transport` spawns a worker thread (thread-stream) and hands back no
// handle this module could close, so every extra evaluation leaks one worker
// thread, one MessagePort and that worker's whole V8 isolate for the life of
// the process. A server process evaluates this module once, so the cache is
// inert in production. The server test suites do not: many files under
// `server/src/__tests__` call `vi.resetModules()` in `beforeEach` and then
// re-import a module that reaches this one, so the module is evaluated once
// per test and a suite ends holding one live worker thread per test.
//
// The cache lives on `globalThis` on purpose: a module-scoped variable is
// discarded by the very module-registry reset this guards against. The fork's
// transport (stdout pretty + server.log file target) is cached as one unit.
const SERVER_LOG_TRANSPORT_KEY = "__paperclipPinoServerLogTransport";
type ServerLogTransportCache = {
  [SERVER_LOG_TRANSPORT_KEY]?: ReturnType<typeof pino.transport>;
};

function serverLogTransport() {
  const cache = globalThis as typeof globalThis & ServerLogTransportCache;
  cache[SERVER_LOG_TRANSPORT_KEY] ??= pino.transport({
    targets: [
      {
        target: "pino-pretty",
        options: { ...sharedOpts, ignore: "pid,hostname,req,res,responseTime", colorize: true, destination: 1 },
        level: "info",
      },
      {
        target: "pino-pretty",
        options: { ...sharedOpts, colorize: false, destination: logFile, mkdir: true },
        level: "debug",
      },
    ],
  });
  return cache[SERVER_LOG_TRANSPORT_KEY];
}

export const logger = pino({
  level: process.env.PAPERCLIP_LOG_LEVEL?.trim() || (isProduction ? "info" : "debug"),
  // Pattern-redact the serialised request fields that pino-http logs. pino-http
  // overrides any req/res serializers we pass it, so log-time `redact` (which
  // runs after serialization) is the reliable hook for these paths:
  //   - req.url        → the `?q=<token>` URL-query case
  //   - req.query.*    → the same query parsed into fields
  //   - req.headers.*  → header values; credential headers → full `[Redacted]`
  // reqBody.* / reqParams / reqQuery and the `msg` line are redacted at their
  // source in the pino-http callbacks below.
  redact: {
    paths: LOG_REDACT_PATHS,
    censor: redactRequestField,
  },
}, serverLogTransport());

function requestClassificationUrl(req: {
  originalUrl?: unknown;
  url?: unknown;
}): string | undefined {
  return typeof req.originalUrl === "string"
    ? req.originalUrl
    : typeof req.url === "string"
      ? req.url
      : undefined;
}

function isPrivateWebhook(req: {
  method?: string;
  originalUrl?: unknown;
  url?: unknown;
}) {
  return isPrivateWebhookHttpRequest(
    req.method,
    requestClassificationUrl(req),
  );
}

function privateWebhookLogUrl(url: unknown) {
  return typeof url === "string" && /\/routine-triggers\/public(?:\/|$)/i.test(url)
    ? "/api/routine-triggers/public/:publicId/fire"
    : "/api/chat-webhooks/:publicId/:provider";
}

function requestLogUrl(req: {
  method?: string;
  originalUrl?: unknown;
  url?: unknown;
}) {
  if(isPrivateDotPrincipalHttpRequest(requestClassificationUrl(req)))return "/mcp/runner/oauth/cloud-principal";
  if(isPrivateMuseHttpRequest(requestClassificationUrl(req)))return "/api/muse/:protocol";
  if (isPrivateAgentObservabilityHttpRequest(requestClassificationUrl(req))) return "/api/companies/:companyId/observability";
  return isPrivateWebhook(req)
    ? privateWebhookLogUrl(requestClassificationUrl(req))
    : stripSecretBearingUrlParts(typeof req.url === "string" ? req.url : "");
}

/**
 * Factory form of the HTTP logger (upstream contract): mount the fork's
 * redacting middleware against a caller-supplied base logger, so tests and
 * embedders can observe exactly what would be written. The singletons below
 * use the shared `logger`. Combines upstream's private-webhook closed
 * projections with the fork's secret-pattern redaction.
 */
function abortedRequestMessage(req: IncomingMessage, res: ServerResponse) {
  if (!req.readableAborted && res.writableFinished) return null;
  return `${req.method} ${requestLogUrl(req)} — request aborted${res.headersSent ? " during response" : " before response"}`;
}

export function createHttpLogger(baseLogger: pino.Logger) {
  return pinoHttp({
    logger: baseLogger,
  // SECURITY-CRITICAL: Log-time secret-pattern redaction (§1–§2). The matched substring
  // in any logged value is replaced with its class marker (e.g.
  // `<redacted github_pat>`) before the line is serialised — never a partial
  // value. The pattern set is imported from ../secret-patterns.js, the single
  // source shared with the write-block denylist so the two cannot drift.
  //
  // Coverage map:
  //  - `req.url` / `req.query` / `req.headers`  → pino `redact` on the base logger
  //  - `reqBody.*` (every leaf), reqParams, reqQuery, errorContext
  //                                            → customProps below
  //  - `msg` (embeds method + url + error msg) → custom*Message below
  //  - `req.headers.authorization`             → pino `redact` (full censor),
  //    in addition to pattern redaction, because the auth header is always a
  //    credential regardless of shape (an `iss=paperclip` run JWT there must
  //    still be censored).
  //  - `res.body`: response bodies are NOT logged anywhere in this server (the
  //    res serializer emits status only), so there is nothing to scrub there.
    serializers: {
      req(req: Record<string, unknown> & { url?: unknown; method?: unknown; id?: unknown }) {
        if (isPrivateAgentObservabilityHttpRequest(typeof req.url === "string" ? req.url : undefined)) {
          return { id: req.id, method: req.method, url: "/api/companies/:companyId/observability" };
        }
        if(isPrivateDotPrincipalHttpRequest(typeof req.url === "string" ? req.url : undefined))return {id:req.id,method:req.method,url:"/mcp/runner/oauth/cloud-principal"};
        if(isPrivateMuseHttpRequest(typeof req.url === "string" ? req.url : undefined))return {id:req.id,method:req.method,url:"/api/muse/:protocol"};
        if (isPrivateAgentCommentaryHttpRequest(typeof req.url === "string" ? req.url : undefined)) {
          return { id: req.id, method: req.method, url: stripSecretBearingUrlParts(req.url as string) };
        }
        if (
          isPrivateWebhook({
            method: typeof req.method === "string" ? req.method : undefined,
            url: req.url,
          })
        ) {
          // Closed projection: no params, arbitrary headers, or parser/SDK
          // body copies (including Buffer numeric byte keys) may leak a
          // provider payload.
          return {
            id: req.id,
            method: req.method,
            url: privateWebhookLogUrl(req.url),
          };
        }
        const headers = req.headers as Record<string, unknown> | undefined;
        return {
          ...req,
          ...(headers ? { headers: {
            ...headers,
            ...Object.fromEntries(["referer", "referrer"].filter(key => typeof headers[key] === "string")
              .map(key => [key, stripSecretBearingUrlParts(headers[key] as string)])),
          } } : {}),
          url: typeof req.url === "string" ? stripSecretBearingUrlParts(req.url) : req.url,
          query: undefined,
        };
      },
      res(
        res: Record<string, unknown> & {
          raw?: { req?: { method?: string; originalUrl?: unknown; url?: unknown } };
        },
      ) {
        // A provider error may also be reflected in response headers. Keep the
        // same content-free contract on both sides of a webhook request.
        return res.raw?.req && (isPrivateWebhook(res.raw.req) || isPrivateMuseHttpRequest(requestClassificationUrl(res.raw.req)) || isPrivateDotPrincipalHttpRequest(requestClassificationUrl(res.raw.req)) || isPrivateAgentCommentaryHttpRequest(requestClassificationUrl(res.raw.req)) || isPrivateAgentObservabilityHttpRequest(requestClassificationUrl(res.raw.req)))
          ? { statusCode: res.statusCode }
          : res;
      },
    },
  customLogLevel(_req, res, err) {
    if (err || (res as any).err || res.statusCode >= 500) return "error";
    if (_req.readableAborted || !res.writableFinished) return "warn";
    if (shouldSilenceHttpSuccessLog(_req.method, _req.url, res.statusCode)) {
      return "silent";
    }
    if (res.statusCode >= 400) return "warn";
    return "info";
  },
  customSuccessMessage(req, res) {
    const abortedSuccess = abortedRequestMessage(req, res);
    if (abortedSuccess) return redactSecretsForLog(abortedSuccess);
    // The request line keeps the webhook placeholder for private webhook
    // routes and drops secret-bearing URL parts otherwise; the fork's
    // pattern redaction wraps both (a workspace login handoff ticket is a
    // bearer credential that rides in the query string).
    return redactSecretsForLog(`${req.method} ${requestLogUrl(req)} ${res.statusCode}`);
  },
  customErrorMessage(req, res, err) {
    const abortedMessage = abortedRequestMessage(req, res);
    if (abortedMessage) return redactSecretsForLog(abortedMessage);
    if (isSecretSensitiveHttpRequest(req.method, requestClassificationUrl(req))) {
      return redactSecretsForLog(`${req.method} ${requestLogUrl(req)} ${res.statusCode} — request failed`);
    }
    if (isPrivateMuseHttpRequest(requestClassificationUrl(req)) || isPrivateAgentObservabilityHttpRequest(requestClassificationUrl(req))) {
      return `${req.method} ${requestLogUrl(req)} ${res.statusCode} — request failed`;
    }
    const ctx = (res as any).__errorContext;
    const errMsg = ctx?.error?.message || err?.message || (res as any).err?.message || "unknown error";
    return redactSecretsForLog(`${req.method} ${requestLogUrl(req)} ${res.statusCode} — ${errMsg}`);
  },
  customErrorObject(req, _res, _err, value) {
    if (isPrivateAgentObservabilityHttpRequest(requestClassificationUrl(req))) {
      return { ...value, err: { type: "Error", message: "Agent observability request failed" } };
    }
    if (isPrivateDotPrincipalHttpRequest(requestClassificationUrl(req))) {
      return { ...value, err: { type: "Error", message: "Dot principal request failed" } };
    }
    if (isPrivateMuseHttpRequest(requestClassificationUrl(req))) {
      return { ...value, err: { type: "Error", message: "External agent request failed" } };
    }
    if (isPrivateAgentCommentaryHttpRequest(requestClassificationUrl(req))) {
      return { ...value, err: { type: "Error", message: "Feedback request failed" } };
    }
    // pino-http serializes res.err independently of customProps/errorContext.
    // Do not rely on a particular error handler having sanitized an SDK Error.
    return isPrivateWebhook(req)
      ? {
          ...value,
          err: { type: "Error", message: "Chat webhook request failed" },
        }
      : value;
  },
  customProps(req, res) {
    if (res.statusCode >= 400 && /^\/mcp\/(?:oauth|paperclip)(?:\/|$)/.test(requestClassificationUrl(req) ?? "")) {
      const ctx = (res as any).__errorContext;
      return { reqBody: "[REDACTED]", ...(ctx ? { errorContext: { name: "Error" } } : {}) };
    }
    if (res.statusCode >= 400 && (isPrivateWebhook(req) || isPrivateDotPrincipalHttpRequest(requestClassificationUrl(req)) || isPrivateAgentCommentaryHttpRequest(requestClassificationUrl(req)) || isPrivateMuseHttpRequest(requestClassificationUrl(req)) || isPrivateAgentObservabilityHttpRequest(requestClassificationUrl(req)))) {
      // Omit, rather than recursively redact, the entire provider payload —
      // before/after parsing, with or without error context.
      return {
        reqBody: "[REDACTED]",
        ...((res as any).__errorContext || (res as any).err ? { errorContext: { name: "Error" } } : {}),
      };
    }
    return redactSecretsDeepForLog(buildHttpLogProps(req, res));
  },
  });
}

export const httpLogger = createHttpLogger(logger);

// Two redaction layers apply to the request fields below (defense in depth):
//  1. `redactSensitive` here scrubs values by *key name* (password, *_token,
//     api_key, …) so a credential whose value doesn't match a known secret
//     pattern still never lands on disk (upstream v2026.618.0).
//  2. the outer `redactSecretsDeepForLog` in `customProps` then scrubs by
//     *value pattern* (live JWTs, provider keys) anywhere in the tree.
function buildHttpLogProps(req: any, res: any): Record<string, unknown> {
  if (res.statusCode >= 400) {
    const ctx = (res as any).__errorContext;
    // Tool-call request bodies carry tool arguments/results (upstream 1207):
    // never log them, only the route.
    const toolCall = isPrivateToolCallHttpRequest(requestClassificationUrl(req));
    if (ctx) {
      const secretSensitiveRoute = isSecretSensitiveHttpRequest(
        req.method,
        requestClassificationUrl(req),
      );
      return {
        // Provider SDK and validation errors sometimes echo the supplied
        // credential in their prose. Keep only a non-sensitive type marker for
        // secret-sensitive routes; the status, route, and redacted body remain.
        errorContext: secretSensitiveRoute
          ? { name: "Error" }
          : ctx.error,
        reqBody: toolCall ? "[REDACTED]" : redactSensitive(ctx.reqBody),
        reqParams: redactSensitive(ctx.reqParams),
        ...(toolCall && (req as any).route?.path ? { routePath: (req as any).route.path } : {}),
        // Query strings stay out entirely on secret-sensitive routes (one-shot
        // OAuth codes and handoff tickets ride there); elsewhere they are
        // key-redacted like the body.
        ...(secretSensitiveRoute
          ? {}
          : { reqQuery: redactSensitive(ctx.reqQuery) }),
      };
    }
    const props: Record<string, unknown> = {};
    // Query strings are never copied into the structured request log: OAuth
    // callback codes and handoff tickets ride there, and key/pattern redaction
    // cannot vouch for an opaque one-time value.
    const { body, params } = req as any;
    if (toolCall) {
      props.reqBody = "[REDACTED]";
    } else if (body && typeof body === "object" && Object.keys(body).length > 0) {
      props.reqBody = redactSensitive(body);
    }
    if (params && typeof params === "object" && Object.keys(params).length > 0) {
      props.reqParams = redactSensitive(params);
    }
    if ((req as any).route?.path) {
      props.routePath = (req as any).route.path;
    }
    return props;
  }
  return {};
}
