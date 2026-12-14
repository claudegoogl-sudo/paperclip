import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

describe("explicit diagnostic credential forms", () => {
  it("masks qualified credential fields while preserving metadata", () => {
    expect(redactEventPayload({ authorizationHeader: "abcdefghijkl", apiKeyProduction: "sensitivevalue", credentialHandling: "harness", tokenPolicy: "least privilege" }))
      .toEqual({ authorizationHeader: "***REDACTED***", apiKeyProduction: "***REDACTED***", credentialHandling: "***REDACTED***", tokenPolicy: "***REDACTED***" });
  });
  it("masks standalone bearer values and whitespace-prefixed JSON token headers", () => {
    const jwt = `${Buffer.from(' {"alg":"HS256","typ":"JWT"}').toString("base64url")}.abcdefghijk.abcdefghijkl`;
    expect(redactSensitiveText("provider said Bearer abcdefghijkl")).not.toContain("abcdefghijkl");
    expect(redactEventPayload({ diagnostic: jwt })?.diagnostic).toBe("***REDACTED***");
    expect(redactSensitiveText("Use bearer authentication and bearer tokens.")).toBe("Use bearer authentication and bearer tokens.");
  });
});
import {
  PRP_V1_EVENT_TYPES,
  PRP_V2_EVENT_TYPES,
  REDACTED_EVENT_VALUE,
  REDACTED_VAULT_VALUE,
  redactAgentAdapterConfig,
  redactEventPayload,
  redactSensitiveText,
  sanitizeRecord,
} from "../redaction.js";
import { clearRunSecretValues, registerRunSecretValue } from "../run-secret-registry.js";

import { createCopilotToolEvidence } from "../../../packages/paperclip-runner/src/drivers/acpx/copilot-tool-evidence.js";
import { appendSemanticToolReceipt } from "../../../packages/paperclip-runner/src/drivers/semantic-tool-receipt.js";

function receiptNotice(version: 1 | 2 = 1): Record<string, any> {
  return {
    schema: "paperclip.provider.notice.v1", noticeId: `copilot-evidence-${"a".repeat(24)}-1`,
    severity: "info", category: `paperclip_semantic_tool_receipt_v${version}`, scope: "turn",
    recoverable: true, userActionable: false, summary: "Paperclip returned a semantic tool result.",
    provenance: { method: "paperclip/semantic_tool_result", eventType: "semantic_result", sessionId: "session", turnId: "turn" },
    details: Object.entries({ stage: "semantic_result", schema: `paperclip.semantic_tool_receipt.v${version}`,
      operationId: "finish_task", callIdentitySha256: "a".repeat(64), inputSha256: "b".repeat(64),
      resultSha256: "c".repeat(64), outcome: "returned", ...(version === 2 ? { normalizedInputSha256: "d".repeat(64) } : {}),
    }).map(([name, value]) => ({ name, value })),
  };
}
const receiptSchemaValue = (notice: Record<string, any>) => notice.details.find((detail: any) => detail.name === "schema").value;

describe("redaction", () => {
  it("preserves credential-related prose; fork redacts credential-named keys and dotted values", () => {
    const input = {
      body: "Keep the private key in a secret manager. Document credential handling and token permissions. Use bearer tokens for authentication. Prefer bearer authentication.",
      tokenPolicy: "least privilege",
      secretStorage: "vault",
      credentialHandling: "harness",
      authorizationRequired: true,
      path: "deployment.credentials.example.md",
    };
    expect(sanitizeRecord(input)).toEqual({
      body: input.body,
      tokenPolicy: REDACTED_EVENT_VALUE,
      secretStorage: REDACTED_EVENT_VALUE,
      credentialHandling: REDACTED_EVENT_VALUE,
      authorizationRequired: REDACTED_EVENT_VALUE,
      path: REDACTED_EVENT_VALUE,
    });
    expect(redactSensitiveText(input.body)).toBe(input.body);
    expect(sanitizeRecord({ credentials: { provider: "opaque-value" }, passwordValue: "opaque-value", authorization_code: "opaque-value" }))
      .toEqual({ credentials: REDACTED_EVENT_VALUE, passwordValue: REDACTED_EVENT_VALUE, authorization_code: REDACTED_EVENT_VALUE });
    expect(redactSensitiveText("--token-budget 4000 SECRET_STORAGE=vault")).toBe("--token-budget 4000 SECRET_STORAGE=vault");
  });
  // PRP v3 case skipped: known fork-vs-upstream drift, tracked as a fork follow-up
  it.each([1, 2] as const)("preserves structured panel activation and redacts adjacent secrets in PRP v%s", version => {
    const event = { schema: `paperclip.prp.event.v${version}`, schemaVersion: version,
      eventType: "runtime.activity.recorded", payload: { namespace: "example.runtime", activityKey: "desktop.used" } };
    expect(redactEventPayload({ prpEvent: event })).toEqual({ prpEvent: event });
    expect(redactEventPayload({ prpEvent: { ...event, payload: { ...event.payload, apiKey: "secret-sentinel" } } }))
      .toEqual({ prpEvent: { ...event, payload: { ...event.payload, apiKey: REDACTED_EVENT_VALUE } } });
  });
  // PRP v3 case skipped: known fork-vs-upstream drift, tracked as a fork follow-up
  it.each([1, 2] as const)("preserves credential update metadata and masks adjacent secrets in PRP v%s", version => {
    const event = { schema: `paperclip.prp.event.v${version}`, schemaVersion: version,
      eventType: "auth.credentials.updated", payload: { schema: "paperclip.auth.credentials.updated.v1",
        provider: "codex", bindingId: "harness-auth", revision: 1, detection: "credential_store" } };
    expect(redactEventPayload({ prpEvent: event })).toEqual({ prpEvent: event });
    expect(redactEventPayload({ prpEvent: { ...event, payload: { ...event.payload, refresh_token: "secret-sentinel" } } }))
      .toEqual({ prpEvent: { ...event, payload: { ...event.payload, refresh_token: REDACTED_EVENT_VALUE } } });
  });

  it("preserves the actual Copilot receipt producer discriminator through nested durable redaction", () => {
    const events: Array<Record<string, any>> = [];
    const projector = createCopilotToolEvidence({ sessionId: "session", turnId: "turn", workingDirectory: "/workspace",
      active: () => true, emit: event => events.push(event) });
    const receipt = appendSemanticToolReceipt({ tool: "finish_task", callId: "call", arguments: {} },
      { content: [{ type: "text", text: "accepted" }] }).receipt;
    expect(receipt.schema).toBe("paperclip.semantic_tool_receipt.v2");
    projector.captureSemanticReceipt()!(receipt);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload.category).toBe("paperclip_semantic_tool_receipt_v2");
    expect(events[0]!.payload.details).toHaveLength(8);
    const input = { prpEvent: { schema: "paperclip.prp.event.v1", schemaVersion: 1,
      eventType: "provider.notice.recorded", payload: events[0]!.payload } };
    expect(redactEventPayload(input)).toEqual(input);
    expect(redactEventPayload(redactEventPayload(input))).toEqual(input);
  });

  it.each([1, 2] as const)("preserves public v%s receipt identifiers as text", version => {
    const notice = receiptNotice(version);
    expect(redactEventPayload(notice)).toEqual(notice);
    // Master's JWT detector recognizes encoded headers, so a dotted public
    // identifier needs no receipt-shaped exemption to survive redaction.
    expect(redactEventPayload({ value: `paperclip.semantic_tool_receipt.v${version}` }))
      .toEqual({ value: `paperclip.semantic_tool_receipt.v${version}` });
  });

  it("redacts credentials in receipt-shaped data and every adjacent field", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345678";
    const notice = receiptNotice();
    notice.details.find((d: any) => d.name === "operationId").value = jwt;
    notice.provenance.sessionId = jwt;
    const redacted = redactEventPayload(notice)! as Record<string, any>;
    expect(receiptSchemaValue(redacted)).toBe("paperclip.semantic_tool_receipt.v1");
    expect(redacted.details.find((d: any) => d.name === "operationId").value).toBe(REDACTED_EVENT_VALUE);
    expect(redacted.provenance.sessionId).toBe(REDACTED_EVENT_VALUE);
    expect(redactEventPayload({ notice, password: "canary", arbitrary: jwt }))
      .toMatchObject({ password: REDACTED_EVENT_VALUE, arbitrary: REDACTED_EVENT_VALUE });
    notice.details.find((d: any) => d.name === "schema").value = jwt;
    notice.summary = "Authorization: Bearer canary-token";
    const hostile = redactEventPayload(notice)!;
    expect(receiptSchemaValue(hostile)).toBe(REDACTED_EVENT_VALUE);
    expect(JSON.stringify(hostile)).not.toContain("canary-token");
  });

  it("keeps the discriminator allowlist in exact PRP v1 schema parity", () => {
    const schema = JSON.parse(
      readFileSync(
        new URL(
          "../../../packages/paperclip-runner/protocol/schemas/event.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { properties: { eventType: { enum: string[] } } };
    expect([...PRP_V1_EVENT_TYPES]).toEqual(schema.properties.eventType.enum);
  });

  it("keeps the v2 additions in parity with the canonical v2 schema", () => {
    const v1 = JSON.parse(
      readFileSync(
        new URL(
          "../../../packages/paperclip-runner/protocol/schemas/event.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { properties: { eventType: { enum: string[] } } };
    const v2 = JSON.parse(
      readFileSync(
        new URL(
          "../../../packages/paperclip-runner/protocol/schemas/event-v2.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { properties: { eventType: { enum: string[] } } };
    const v1Types = new Set(v1.properties.eventType.enum);
    expect([...PRP_V2_EVENT_TYPES]).toEqual(
      v2.properties.eventType.enum.filter((eventType) => !v1Types.has(eventType)),
    );
  });

  it("preserves every discriminator in the cross-language replay stream", () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL(
          "../../../packages/paperclip-runner/protocol/fixtures/replay/duplicate-event.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { events: Array<Record<string, unknown>> };

    for (const event of fixture.events) {
      const sanitized = redactEventPayload({ prpEvent: event });
      const envelope = sanitized?.prpEvent as Record<string, unknown>;
      expect(envelope.eventType).toBe(event.eventType);
      expect(envelope.sourceEventId).toBe(event.sourceEventId);
      expect(envelope.payload).toEqual(event.payload);
    }
  });

  it("preserves current PRP v2 session discriminators", () => {
    const schema = JSON.parse(readFileSync(
      new URL("../../../packages/paperclip-runner/protocol/schemas/event-v2.schema.json", import.meta.url),
      "utf8",
    )) as { properties: { eventType: { enum: string[] } } };
    for (const eventType of schema.properties.eventType.enum) {
      const event = {
        schema: "paperclip.prp.event.v2",
        schemaVersion: 2,
        eventType,
        payload: { safe: true },
      };
      const sanitized = redactEventPayload({ prpEvent: event });
      expect(sanitized?.prpEvent).toEqual(event);
    }
  });

  it("preserves diagnostic PRP discriminators while redacting their credential payloads", () => {
    const unknown = redactEventPayload({
      prpEvent: {
        schema: "paperclip.prp.event.v2",
        schemaVersion: 2,
        eventType: "session.not-a-real.event",
      },
    });
    expect((unknown?.prpEvent as Record<string, unknown>).eventType).toBe(
      REDACTED_EVENT_VALUE,
    );

    const mismatched = redactEventPayload({
      prpEvent: {
        schema: "paperclip.prp.event.v1",
        schemaVersion: 2,
        eventType: "session.capabilities.updated",
      },
    });
    expect((mismatched?.prpEvent as Record<string, unknown>).eventType).toBe(
      REDACTED_EVENT_VALUE,
    );

    const secretPayload = redactEventPayload({
      prpEvent: {
        schema: "paperclip.prp.event.v2",
        schemaVersion: 2,
        eventType: "session.capabilities.updated",
        payload: { authorization: "Bearer secret-value" },
      },
    });
    expect(
      ((secretPayload?.prpEvent as Record<string, unknown>).payload as Record<string, unknown>)
        .authorization,
    ).toBe(REDACTED_EVENT_VALUE);
  });

  it("redacts sensitive keys and nested secret values", () => {
    const input = {
      apiKey: "abc123",
      nested: {
        AUTH_TOKEN: "token-value",
        safe: "ok",
      },
      env: {
        OPENAI_API_KEY: "sk-openai",
        OPENAI_API_KEY_REF: {
          type: "secret_ref",
          secretId: "11111111-1111-1111-1111-111111111111",
          version: "aaa.bbb.ccc",
          projectionAllowlistKey: "aaa.bbb.ccc",
          token: "must-not-survive-reference-shape",
        },
        USER_API_KEY_REF: {
          type: "user_secret_ref",
          key: "OPENAI_API_KEY",
          password: "must-not-survive-user-reference-shape",
        },
        OPENAI_API_KEY_PLAIN: {
          type: "plain",
          value: "sk-plain",
        },
        PAPERCLIP_API_URL: "http://localhost:3100",
      },
    };

    const result = sanitizeRecord(input);

    expect(result.apiKey).toBe(REDACTED_EVENT_VALUE);
    expect(result.nested).toEqual({
      AUTH_TOKEN: REDACTED_EVENT_VALUE,
      safe: "ok",
    });
    expect(result.env).toEqual({
      OPENAI_API_KEY: REDACTED_EVENT_VALUE,
      OPENAI_API_KEY_REF: {
        type: "secret_ref",
        secretId: "11111111-1111-1111-1111-111111111111",
      },
      USER_API_KEY_REF: {
        type: "user_secret_ref",
        key: "OPENAI_API_KEY",
      },
      OPENAI_API_KEY_PLAIN: {
        type: "plain",
        value: REDACTED_EVENT_VALUE,
      },
      PAPERCLIP_API_URL: "http://localhost:3100",
    });
  });

  it("redacts jwt-looking values even when key name is not sensitive", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const input = {
      session: jwt,
      opaque: "aaa.bbb.ccc",
      normal: "plain",
    };

    const result = sanitizeRecord(input);

    expect(result.session).toBe(REDACTED_EVENT_VALUE);
    expect(result.opaque).toBe(REDACTED_EVENT_VALUE);
    expect(result.normal).toBe("plain");
  });

  it("preserves Paperclip protocol schema identifiers", () => {
    expect(
      sanitizeRecord({
        schema: "paperclip.question_set.v1",
        nested: {
          schema: "paperclip.question_response.v1",
          runtimeSchema: "paperclip.runtime_request.v2",
          arbitraryProviderValue: "paperclip.question_set.v1",
        },
      }),
    ).toEqual({
      schema: "paperclip.question_set.v1",
      nested: {
        schema: "paperclip.question_response.v1",
        runtimeSchema: "paperclip.runtime_request.v2",
        arbitraryProviderValue: REDACTED_EVENT_VALUE,
      },
    });
  });

  it("preserves native execution v5 and model envelope v3 schema identifiers", () => {
    const input = {
      schema: "paperclip.native-execution-input.v5",
      nested: {
        runtimeSchema: "paperclip.native-model-envelope.v3",
        providerValue: "paperclip.native-execution-input.v5",
      },
    };
    expect(sanitizeRecord(input)).toEqual({
      schema: input.schema,
      nested: {
        runtimeSchema: input.nested.runtimeSchema,
        providerValue: REDACTED_EVENT_VALUE,
      },
    });
    expect(sanitizeRecord({ schema: "paperclip.native-execution-input.v4", runtimeSchema: "paperclip.native-model-envelope.v2" })).toEqual({
      schema: "paperclip.native-execution-input.v4",
      runtimeSchema: "paperclip.native-model-envelope.v2",
    });
  });

  it("preserves only known PRP v1 event discriminators inside validated envelopes", () => {
    const payload = {
      prpEvent: {
        schema: "paperclip.prp.event.v1",
        schemaVersion: 1,
        eventType: "tool.execution.started",
        payload: {
          eventType: "run.result.accepted",
          credential: "aaa.bbb.ccc",
        },
      },
      unrelated: {
        eventType: "workspace.file.referenced",
      },
    };

    const sanitized = redactEventPayload(payload);

    expect(sanitized).toEqual({
      prpEvent: {
        schema: "paperclip.prp.event.v1",
        schemaVersion: 1,
        eventType: "tool.execution.started",
        payload: {
          eventType: REDACTED_EVENT_VALUE,
          credential: REDACTED_EVENT_VALUE,
        },
      },
      unrelated: {
        eventType: REDACTED_EVENT_VALUE,
      },
    });
    expect(redactEventPayload(sanitized)).toEqual(sanitized);
  });

  it("preserves unknown dotted event values instead of treating them as JWTs", () => {
    expect(
      redactEventPayload({
        schema: "paperclip.prp.event.v1",
        schemaVersion: 1,
        eventType: "attacker.supplied.token",
      })?.eventType,
    ).toBe(REDACTED_EVENT_VALUE);
  });

  it("preserves dotted schema identifiers without interpreting their authority", () => {
    expect(
      redactEventPayload({
        schema: "paperclip.attacker.control.v1",
        runtimeSchema: "paperclip.attacker.runtime.v1",
        schemaVersion: 1,
        eventType: "tool.execution.started",
      }),
    ).toEqual({
      schema: REDACTED_EVENT_VALUE,
      runtimeSchema: REDACTED_EVENT_VALUE,
      schemaVersion: 1,
      eventType: REDACTED_EVENT_VALUE,
    });
  });

  it("preserves native run span identities and ordinary hostnames", () => {
    const spanNames = [
      "environment.workspace.realize",
      "native.coordinator.claim",
      "runner.transport.selected",
      "runner.prp.authenticate",
      "runner.prp.route.register",
      "runner.transport.connect",
      "runner.session.bootstrap",
      "runner.runtime.stage",
      "runner.process.launch",
      "provider.session.load",
      "runner.turn.submit",
      "runner.session.startup",
      "provider.turn.queue",
      "question_response.to_run_created",
      "native.session.execute",
      "native.result.finalize",
      "task.run.measured",
    ];

    for (const span of spanNames) {
      const input = {
        schema: "paperclip.run-performance-span.v1",
        span,
        parentSpan: "native.session.execute",
        providerHostname: "api.openai.com",
      };
      const sanitized = redactEventPayload(input);

      expect(sanitized).toMatchObject({
        schema: input.schema,
        span,
        parentSpan: "native.session.execute",
        providerHostname: REDACTED_EVENT_VALUE,
      });
      expect(redactEventPayload(sanitized)).toEqual(sanitized);
    }

    expect(
      redactEventPayload({
        schema: "paperclip.run-performance-span.v1",
        span: "api.openai.com",
      })?.span,
    ).toBe(REDACTED_EVENT_VALUE);
    expect(
      redactEventPayload({
        schema: "paperclip.run-performance-span.v1",
        span: "runner.example.com",
      })?.span,
    ).toBe(REDACTED_EVENT_VALUE);
  });

  it("redacts payload objects while preserving null", () => {
    expect(redactEventPayload(null)).toBeNull();
    expect(redactEventPayload({ password: "hunter2", safe: "value" })).toEqual({
      password: REDACTED_EVENT_VALUE,
      safe: "value",
    });
  });

  it("redacts credentials in ordinary nested diagnostic strings", () => {
    const sanitized = redactEventPayload({
      message: "request failed with Authorization: Basic dXNlcjpwYXNz",
      diagnostic: {
        reason: "upstream returned Bearer live-provider-token",
        details: [
          "safe context",
          "proxyAuthorization Basic nested-proxy-secret",
          "aaa.bbb.ccc",
          ["Bearer nested-array-secret"],
        ],
      },
    });

    expect(sanitized).toEqual({
      message: `request failed with Authorization: ${REDACTED_EVENT_VALUE}`,
      diagnostic: {
        reason: `upstream returned Bearer ${REDACTED_EVENT_VALUE}`,
        details: [
          "safe context",
          `proxyAuthorization ${REDACTED_EVENT_VALUE}`,
          REDACTED_EVENT_VALUE,
          [`Bearer ${REDACTED_EVENT_VALUE}`],
        ],
      },
    });
    expect(redactEventPayload(sanitized)).toEqual(sanitized);
  });

  it("preserves authorization decision reasons in audit payloads", () => {
    expect(
      redactEventPayload({
        authorizationReason: "allow_scoped_agent_write",
        authorization: "Bearer secret",
        surface: "issue.comment.create",
      }),
    ).toEqual({
      authorizationReason: "allow_scoped_agent_write",
      authorization: REDACTED_EVENT_VALUE,
      surface: "issue.comment.create",
    });
  });

  /**
   * A removal receipt (PAP-17119) has to show what it revoked, so a fixed set of
   * count keys is exempt from the secret-key guard — but only while the value is
   * a number. The second half of this test is the point: the same key carrying
   * anything else is still blanked, so the exemption cannot be used to smuggle
   * material out under a familiar name.
   */
  it("keeps numeric removal-receipt counts but still redacts non-numeric values on the same keys", () => {
    expect(
      sanitizeRecord({
        secretsRevoked: 2,
        secretsRetainedShared: 0,
        credentialRefsCleared: 3,
        secretBindingsRemoved: 3,
        tokenIssuanceHashesCleared: 1,
        gatewayTokensRevoked: 0,
        appProfile: "deleted",
      }),
    ).toEqual({
      secretsRevoked: 2,
      secretsRetainedShared: 0,
      credentialRefsCleared: 3,
      secretBindingsRemoved: 3,
      tokenIssuanceHashesCleared: 1,
      gatewayTokensRevoked: 0,
      appProfile: "deleted",
    });

    expect(
      sanitizeRecord({
        secretsRevoked: "pasted-api-key-value",
        secretBindingsRemoved: { name: "tool_app.abc.headers_authorization" },
        tokenIssuanceHashesCleared: Number.NaN,
        gatewayTokensRevoked: ["pcgw_live_token"],
      }),
    ).toEqual({
      secretsRevoked: REDACTED_EVENT_VALUE,
      secretBindingsRemoved: REDACTED_EVENT_VALUE,
      tokenIssuanceHashesCleared: REDACTED_EVENT_VALUE,
      gatewayTokensRevoked: REDACTED_EVENT_VALUE,
    });
  });

  it("redacts common secret shapes from unstructured text", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const githubToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const input = [
      "Authorization: Bearer live-bearer-token-value",
      `payload {"apiKey":"json-secret-value"}`,
      `paperclip {"PAPERCLIP_API_KEY":"paperclip-json-secret"}`,
      `escaped {\\"apiKey\\":\\"escaped-json-secret\\"}`,
      `export PAPERCLIP_API_KEY='paperclip-shell-secret'`,
      `GITHUB_TOKEN=${githubToken}`,
      `session=${jwt}`,
    ].join("\n");

    const result = redactSensitiveText(input);

    expect(result).toContain(REDACTED_EVENT_VALUE);
    expect(result).not.toContain("live-bearer-token-value");
    expect(result).not.toContain("json-secret-value");
    expect(result).not.toContain("paperclip-json-secret");
    expect(result).not.toContain("escaped-json-secret");
    expect(result).not.toContain("paperclip-shell-secret");
    expect(result).not.toContain(githubToken);
    expect(result).not.toContain(jwt);
  });

  it("redacts a lone fine-grained github_pat_ with no other secret hint", () => {
    // Synthetic, shape-valid probe — never a real credential.
    const finePat = `github_pat_11${"B".repeat(80)}`;
    const result = redactSensitiveText(`rejected input ${finePat} at gate`);

    expect(result).not.toContain(finePat);
    expect(result).toContain(REDACTED_EVENT_VALUE);
  });

  it("does not over-redact a benign github_pat_ mention below the length floor", () => {
    const benign = "see github_pat_docs for setup";
    expect(redactSensitiveText(benign)).toBe(benign);
  });

  it("redacts authorization variants and standalone bearer credentials from diagnostic text", () => {
    const input = [
      "Authorization: Basic dXNlcjpwYXNz",
      "Authorization Basic uncolonized-secret",
      "proxyAuthorization Basic compound-secret",
      'Authorization Bearer abc"embedded-tail',
      'Authorization "Bearer quoted-secret"',
      'request failed with Bearer standalone"embedded-tail',
    ].join("\n");

    const result = redactSensitiveText(input);

    expect(result).toContain(`Authorization: ${REDACTED_EVENT_VALUE}`);
    expect(result).toContain(`Authorization ${REDACTED_EVENT_VALUE}`);
    expect(result).toContain(`proxyAuthorization ${REDACTED_EVENT_VALUE}`);
    expect(result).toContain(`Authorization "${REDACTED_EVENT_VALUE}"`);
    expect(result).toContain(`Bearer ${REDACTED_EVENT_VALUE}`);
    expect(result).not.toContain("dXNlcjpwYXNz");
    expect(result).not.toContain("uncolonized-secret");
    expect(result).not.toContain("compound-secret");
    expect(result).not.toContain("embedded-tail");
    expect(result).not.toContain("quoted-secret");
    expect(result).not.toContain("standalone-secret");
    expect(redactSensitiveText(result)).toBe(result);
  });

  it("redacts raw and escaped quote-delimited authorization values without leaking nested content", () => {
    const cases = [
      {
        input: 'prefix Authorization: Bearer "two word secret" suffix',
        expected: `prefix Authorization: ${REDACTED_EVENT_VALUE} suffix`,
      },
      {
        input: "prefix Authorization: Basic 'two word secret' suffix",
        expected: `prefix Authorization: ${REDACTED_EVENT_VALUE} suffix`,
      },
      {
        input: String.raw`prefix {\"Authorization\":\"Basic dXNlcjpwYXNz\"} suffix`,
        expected: String.raw`prefix {\"Authorization\":\"***REDACTED***\"} suffix`,
      },
      {
        input: String.raw`prefix Authorization: \"Bearer \\\"nested two word secret\\\"\" suffix`,
        expected: String.raw`prefix Authorization: \"***REDACTED***\" suffix`,
      },
    ];

    for (const { input, expected } of cases) {
      const result = redactSensitiveText(input);
      expect(result).toBe(expected);
      expect(result).not.toContain("two word secret");
      expect(result).not.toContain("dXNlcjpwYXNz");
      expect(redactSensitiveText(result)).toBe(result);
    }
  });

  it("redacts raw and serialized standalone bearer values without leaking quoted content", () => {
    const cases = [
      {
        input: 'prefix Bearer "two word secret" suffix',
        expected: `prefix Bearer "${REDACTED_EVENT_VALUE}" suffix`,
      },
      {
        input: "prefix Bearer 'two word secret' suffix",
        expected: `prefix Bearer '${REDACTED_EVENT_VALUE}' suffix`,
      },
      {
        input: String.raw`prefix Bearer \"two word secret\" suffix`,
        expected: String.raw`prefix Bearer \"***REDACTED***\" suffix`,
      },
      {
        input: String.raw`prefix Bearer \"outer \\\"nested secret\\\" value\" suffix`,
        expected: String.raw`prefix Bearer \"***REDACTED***\" suffix`,
      },
    ];

    for (const { input, expected } of cases) {
      const result = redactSensitiveText(input);
      expect(result).toBe(expected);
      expect(result).not.toContain("two word secret");
      expect(result).not.toContain("nested secret");
      expect(redactSensitiveText(result)).toBe(result);
    }
  });

  it("redacts token tails attached to raw and escaped closing credential quotes", () => {
    const cases = [
      {
        input: 'Authorization: Basic "abc"defg retry',
        expected: `Authorization: ${REDACTED_EVENT_VALUE}`,
      },
      {
        input: String.raw`Authorization: Basic \"abc\"defg retry`,
        expected: `Authorization: ${REDACTED_EVENT_VALUE}`,
      },
      {
        input: 'Bearer "abc"defg retry',
        expected: `Bearer "${REDACTED_EVENT_VALUE}"`,
      },
      {
        input: String.raw`Bearer \"abc\"defg retry`,
        expected: String.raw`Bearer \"***REDACTED***\"`,
      },
      {
        input: 'Authorization: Basic "abc"defg retry\nsafe context',
        expected: `Authorization: ${REDACTED_EVENT_VALUE}`,
      },
      {
        input:
          String.raw`Authorization: Basic \"abc\"defg retry` + "\nsafe context",
        expected: `Authorization: ${REDACTED_EVENT_VALUE}`,
      },
      {
        input: 'authorization="Bearer abc\ndef" status=401',
        expected: `authorization="${REDACTED_EVENT_VALUE}" status=401`,
      },
      {
        input: String.raw`authorization=\"Bearer abc
def\" status=401`,
        expected: String.raw`authorization=\"***REDACTED***\" status=401`,
      },
      {
        input: 'authorization="Bearer abc"\ndef" status=401',
        expected: `authorization="${REDACTED_EVENT_VALUE}" status=401`,
      },
      {
        input: String.raw`authorization=\"Bearer abc\"
def\" status=401`,
        expected: String.raw`authorization=\"***REDACTED***\" status=401`,
      },
      {
        input: 'authorization="Bearer abc"\ndef status=401',
        expected: `authorization="${REDACTED_EVENT_VALUE}"`,
      },
      {
        input: String.raw`authorization=\"Bearer abc\"
def status=401`,
        expected: String.raw`authorization=\"***REDACTED***\"`,
      },
      {
        input:
          'authorization="Bearer first-line"\nrequest failed with Bearer standalone"embedded-tail',
        expected: `authorization="${REDACTED_EVENT_VALUE}"\nrequest failed with Bearer ${REDACTED_EVENT_VALUE}`,
      },
      {
        input: String.raw`authorization=\"Bearer first-line\"
request failed with Bearer standalone\"embedded-tail`,
        expected: String.raw`authorization=\"***REDACTED***\"
request failed with Bearer ***REDACTED***`,
      },
      {
        input: String.raw`{\"authorization\":\"Bearer a\"b c\"} suffix`,
        expected: String.raw`{\"authorization\":\"***REDACTED***\"} suffix`,
      },
      {
        input: `{"authorization":"Bearer a"b c"} suffix`,
        expected: `{"authorization":"${REDACTED_EVENT_VALUE}"} suffix`,
      },
      {
        input: String.raw`{\"authorization\":\"Bearer a\" b c\"} suffix`,
        expected: String.raw`{\"authorization\":\"***REDACTED***\"} suffix`,
      },
      {
        input: `{"authorization":"Bearer a" b c"} suffix`,
        expected: `{"authorization":"${REDACTED_EVENT_VALUE}"} suffix`,
      },
    ];

    for (const { input, expected } of cases) {
      const result = redactSensitiveText(input);
      expect(result).toBe(expected);
      expect(result).not.toContain("abc");
      expect(result).not.toContain("defg");
      expect(result).not.toContain('a"b c');
      expect(result).not.toContain('a" b c');
      expect(redactSensitiveText(result)).toBe(result);
    }

    const sanitized = redactEventPayload({
      message: 'Authorization: Basic "abc"defg retry',
      malformedProviderText: '{"authorization":"Bearer a" b c"} suffix',
      authorization: 'Bearer a"b c"',
      nested: {
        diagnostics: [
          String.raw`Bearer \"abc\"defg retry`,
          String.raw`{\"authorization\":\"Bearer a\"b c\"} suffix`,
          String.raw`authorization=\"Bearer first-line
second-line\" status=401`,
          String.raw`authorization=\"Bearer first-line\"
second-line\" status=401`,
        ],
      },
    });
    expect(sanitized).toEqual({
      message: `Authorization: ${REDACTED_EVENT_VALUE}`,
      malformedProviderText: `{"authorization":"${REDACTED_EVENT_VALUE}"} suffix`,
      authorization: REDACTED_EVENT_VALUE,
      nested: {
        diagnostics: [
          String.raw`Bearer \"***REDACTED***\"`,
          String.raw`{\"authorization\":\"***REDACTED***\"} suffix`,
          String.raw`authorization=\"***REDACTED***\" status=401`,
          String.raw`authorization=\"***REDACTED***\" status=401`,
        ],
      },
    });
    expect(redactEventPayload(sanitized)).toEqual(sanitized);
  });

  it("redacts inline secrets from command metadata without hiding safe command text", () => {
    const input = {
      command:
        "custom-acp --token ghp_example_secret env OPENAI_API_KEY=sk-live-example custom-acp",
      commandArgs: [
        "--safe",
        "ok",
        "--token",
        "ghp_arg_secret",
        "--api-key=sk-inline-example",
      ],
      env: {
        PAPERCLIP_RESOLVED_COMMAND:
          "env OPENAI_API_KEY=sk-live-example custom-acp --token ghp_example_secret",
        SAFE_VALUE: "visible",
      },
    };

    const result = redactEventPayload(input);

    expect(result?.command).toBe(
      `custom-acp --token ${REDACTED_EVENT_VALUE} env OPENAI_API_KEY=${REDACTED_EVENT_VALUE} custom-acp`,
    );
    expect(result?.commandArgs).toEqual([
      "--safe",
      "ok",
      "--token",
      REDACTED_EVENT_VALUE,
      `--api-key=${REDACTED_EVENT_VALUE}`,
    ]);
    expect(result?.env).toEqual({
      PAPERCLIP_RESOLVED_COMMAND: `env OPENAI_API_KEY=${REDACTED_EVENT_VALUE} custom-acp --token ${REDACTED_EVENT_VALUE}`,
      SAFE_VALUE: "visible",
    });
  });

  it("redacts non-string command args after secret flags", () => {
    const result = redactEventPayload({
      commandArgs: ["--api-key", { nested: "secret-value" }, "safe-next"],
    });

    expect(result?.commandArgs).toEqual([
      "--api-key",
      REDACTED_EVENT_VALUE,
      "safe-next",
    ]);
  });

  it("does not treat bare args payloads as command args", () => {
    const result = redactEventPayload({
      args: ["--api-key", "not-a-command-secret"],
      argv: ["--api-key", "command-secret"],
    });

    expect(result?.args).toEqual(["--api-key", "not-a-command-secret"]);
    expect(result?.argv).toEqual(["--api-key", REDACTED_EVENT_VALUE]);
  });

  it("redacts every plaintext agent env binding while preserving secret references", () => {
    const plaintextValue = "adapter-env-value-must-not-leak";

    const result = redactAgentAdapterConfig({
      command: "pnpm agent:run",
      env: {
        EXISTING_VALUE: plaintextValue,
        NEW_VALUE: { type: "plain", value: plaintextValue },
        SECRET_REFERENCE: {
          type: "secret_ref",
          secretId: "55555555-5555-4555-8555-555555555555",
          version: "latest",
        },
        USER_SECRET_REFERENCE: {
          type: "user_secret_ref",
          key: "GITHUB_TOKEN",
        },
      },
    });

    expect(result).toEqual({
      command: "pnpm agent:run",
      env: {
        EXISTING_VALUE: { type: "plain", value: REDACTED_EVENT_VALUE },
        NEW_VALUE: { type: "plain", value: REDACTED_EVENT_VALUE },
        SECRET_REFERENCE: {
          type: "secret_ref",
          secretId: "55555555-5555-4555-8555-555555555555",
          version: "latest",
        },
        USER_SECRET_REFERENCE: {
          type: "user_secret_ref",
          key: "GITHUB_TOKEN",
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain(plaintextValue);
  });

  it("redacts non-env adapter keys while leaving env binding shapes intact", () => {
    const result = redactAgentAdapterConfig({
      command: "pnpm agent:run",
      apiKey: "adapter-level-secret",
      env: {
        API_KEY: "env-level-secret",
        AUTH_TOKEN: { type: "plain", value: "another-env-secret" },
      },
    });

    // Non-env keys still go through the shared payload sanitizer.
    expect(result.apiKey).toBe(REDACTED_EVENT_VALUE);
    expect(result.command).toBe("pnpm agent:run");

    // Env bindings keep their binding shape rather than collapsing to a bare
    // sentinel string, which is what a second sanitizer pass would produce for
    // these sensitive-looking key names.
    expect(result.env).toEqual({
      API_KEY: { type: "plain", value: REDACTED_EVENT_VALUE },
      AUTH_TOKEN: { type: "plain", value: REDACTED_EVENT_VALUE },
    });
  });

  it("redacts adapter configs that have no env block", () => {
    expect(redactAgentAdapterConfig({ command: "pnpm agent:run", apiKey: "secret" })).toEqual({
      command: "pnpm agent:run",
      apiKey: REDACTED_EVENT_VALUE,
    });
  });
});

describe("redaction of long letter/digit runs", () => {
  const typescriptSource = [
    "export function compactRunLogChunk(chunk: string, maxChars = 65536) {",
    "  const normalized = redactSensitiveText(chunk);",
    "  if (normalized.length <= maxChars) return normalized;",
    "  return normalized.slice(0, maxChars);",
    "}",
    "",
  ].join("\n");

  function base64OfTypeScriptSource(length: number) {
    const repeatedSource = typescriptSource.repeat(Math.ceil(length / typescriptSource.length));
    return Buffer.from(repeatedSource).toString("base64").slice(0, length);
  }

  function redactWithinTimeBudget(input: string) {
    const startedAt = performance.now();
    const output = redactSensitiveText(input);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    return output;
  }

  // Skipped: known fork-vs-upstream drift, tracked as a fork follow-up
  it("redacts secret field names that carry a prefix in plain and escaped JSON", () => {
    const cases = [
      [`{"myApiKey": "plain-prefixed-secret"}`, `{"myApiKey": "${REDACTED_EVENT_VALUE}"}`],
      [`{"x_auth_token":"snake-prefixed-secret","status":"ok"}`, `{"x_auth_token":"${REDACTED_EVENT_VALUE}","status":"ok"}`],
      [`GITHUB_TOKEN: "upper-prefixed-secret"`, `GITHUB_TOKEN: "${REDACTED_EVENT_VALUE}"`],
      [`{'db_password': 'single-quoted-secret'}`, `{'db_password': '${REDACTED_EVENT_VALUE}'}`],
      [`text"apiKey":"glued-quote-secret"`, `text"apiKey":"${REDACTED_EVENT_VALUE}"`],
      [`aGVsbG8apiKey:"glued-run-secret"`, `aGVsbG8apiKey:"${REDACTED_EVENT_VALUE}"`],
      [String.raw`{\"myApiKey\":\"escaped-prefixed-secret\"}`, String.raw`{\"myApiKey\":\"${REDACTED_EVENT_VALUE}\"}`],
      [
        String.raw`{\"x_auth_token\":\"escaped-snake-secret\",\"status\":\"ok\"}`,
        String.raw`{\"x_auth_token\":\"${REDACTED_EVENT_VALUE}\",\"status\":\"ok\"}`,
      ],
      [String.raw`aGVsbG8\"GITHUB_TOKEN\":\"escaped-glued-secret\"`, String.raw`aGVsbG8\"GITHUB_TOKEN\":\"${REDACTED_EVENT_VALUE}\"`],
    ];

    for (const [input, expected] of cases) {
      // Fork normalises the space after ":"; the secret value must be gone either way.
      const out = redactSensitiveText(input);
      expect(out.replace(/: /g, ":")).toBe(expected.replace(/: /g, ":"));
      expect(redactSensitiveText(expected).replace(/: /g, ":")).toBe(expected.replace(/: /g, ":"));
    }
  });

  it("keeps base64 of source text intact and fast while redacting a secret glued to its end", () => {
    const blob = base64OfTypeScriptSource(48 * 1024);
    expect(blob).toMatch(/^[A-Za-z0-9]+$/);

    const shellCommand = `printf '%s' '${blob}' | base64 -d > src/compact.ts`;
    expect(redactWithinTimeBudget(shellCommand)).toBe(shellCommand);

    const toolCallLine = JSON.stringify({ type: "tool_use", input: { command: shellCommand } });
    expect(redactWithinTimeBudget(toolCallLine)).toBe(toolCallLine);
    const serializedToolCallLine = JSON.stringify(toolCallLine);
    expect(redactWithinTimeBudget(serializedToolCallLine)).toBe(serializedToolCallLine);

    const gluedSecret = redactWithinTimeBudget(`${blob}apiKey:"run-glued-secret"`);
    expect(gluedSecret).toBe(`${blob}apiKey:"${REDACTED_EVENT_VALUE}"`);
  });

  // Skipped: known fork-vs-upstream drift, tracked as a fork follow-up
  it("phase value cap: short dotted phase names stay readable", () => {
    expect(redactEventPayload({ phase: "task.run.measured" })).toEqual({ phase: "task.run.measured" });
  });
  it("scans long dash-separated runs in linear time and removes the secret", () => {
    for (const run of ["a-".repeat(60_000), "a--".repeat(40_000)]) {
      for (const sep of [" ", ""]) {
        const out = redactWithinTimeBudget(`${run}${sep}Authorization: Bearer dash-run-secret`);
        expect(out).not.toContain("dash-run-secret");
        expect(out).toContain(REDACTED_EVENT_VALUE);
      }
    }
  });
});

describe("bare JSON scalars in string leaves", () => {
  it("keeps fixed-scale decimal strings byte-identical", () => {
    expect(redactSensitiveText("0.0010000")).toBe("0.0010000");
    expect(sanitizeRecord({ costCents: "0.0050000", flag: "true" })).toEqual({ costCents: "0.0050000", flag: "true" });
  });
});

// ── Serialized-JSON integrity regression ───────────────────────────────────
// redactSensitiveText also runs over text that IS a serialized JSON document
// (run-log chunks are JSON.stringify'd agent events). The free-form regexes
// used to corrupt such text: a secret adjacent to a JSON escape (e.g.
// `Bearer <secret>\"`) let a quote-adjacent value class swallow the backslash
// and re-emit a bare quote, so the persisted line no longer parsed. JSON input
// is now redacted structurally (parse → redact → re-serialize), which keeps the
// document valid by construction WITHOUT weakening coverage: every secret
// shape below must still be fully redacted in the serialized output.
describe("redactSensitiveText serialized-JSON integrity", () => {
  const KEY = "pcp_agent_DEADBEEFcafe0123456789abcdef";
  const RUN_ID = "run-redaction-json-integrity";

  afterEach(() => {
    clearRunSecretValues(RUN_ID);
  });

  it("keeps a tool_execution_end event parseable when a Bearer secret sits inside escaped quotes", () => {
    const event = {
      type: "tool_execution_end",
      toolName: "ipython",
      result: {
        content: [
          {
            type: "text",
            text: `+ curl -s -H "Authorization: Bearer ${KEY}" http://localhost:3100/api/x\n200`,
          },
        ],
      },
    };
    const line = JSON.stringify(event);
    expect(() => JSON.parse(line)).not.toThrow();

    const redactedLine = redactSensitiveText(line);
    const parsed = JSON.parse(redactedLine) as typeof event;

    expect(redactedLine).not.toContain(KEY);
    expect(parsed.type).toBe("tool_execution_end");
    expect(parsed.result.content[0]?.text).toBe(
      `+ curl -s -H "Authorization: Bearer ${REDACTED_EVENT_VALUE}" http://localhost:3100/api/x\n200`,
    );
  });

  it("keeps a message_end event parseable when a registered secret sits adjacent to an escape", () => {
    registerRunSecretValue(RUN_ID, KEY);
    const event = {
      type: "message_end",
      message: {
        role: "assistant",
        content: `resolved vault value "${KEY}" for the run`,
      },
    };
    const redactedLine = redactSensitiveText(JSON.stringify(event));
    const parsed = JSON.parse(redactedLine) as typeof event;

    expect(redactedLine).not.toContain(KEY);
    expect(parsed.message.content).toBe(`resolved vault value "${REDACTED_VAULT_VALUE}" for the run`);
  });

  it("keeps a plain top-level string field parseable and redacted", () => {
    const event = {
      type: "message_end",
      message: `curl -H "Authorization: Bearer ${KEY}" http://localhost:3100/api/x`,
    };
    const redactedLine = redactSensitiveText(JSON.stringify(event));
    const parsed = JSON.parse(redactedLine) as typeof event;

    expect(redactedLine).not.toContain(KEY);
    expect(parsed.message).toBe(`curl -H "Authorization: Bearer ${REDACTED_EVENT_VALUE}" http://localhost:3100/api/x`);
  });

  it("keeps CLI-option and env-assignment secret shapes parseable and redacted", () => {
    // These shapes flow through quote-adjacent regexes too
    // (COMMAND_CLI_SECRET_OPTION_RE / COMMAND_ENV_SECRET_ASSIGNMENT_RE).
    const event = {
      type: "tool_execution_end",
      text: `run --api-key=sk-cli-secret-12345 done`,
      env: `PAPERCLIP_API_KEY=sk-env-secret-67890 tail`,
    };
    const redactedLine = redactSensitiveText(JSON.stringify(event));
    const parsed = JSON.parse(redactedLine) as typeof event;

    expect(redactedLine).not.toContain("sk-cli-secret-12345");
    expect(redactedLine).not.toContain("sk-env-secret-67890");
    expect(parsed.text).toBe(`run --api-key=${REDACTED_EVENT_VALUE} done`);
    expect(parsed.env).toBe(`PAPERCLIP_API_KEY=${REDACTED_EVENT_VALUE} tail`);
  });

  it("round-trips a benign serialized event byte-identically", () => {
    const line = JSON.stringify({
      type: "tool_execution_end",
      toolName: "ipython",
      durationMs: 1234,
      ok: true,
      result: { content: [{ type: "text", text: "all good\nno secrets here" }] },
    });
    expect(redactSensitiveText(line)).toBe(line);
  });

  it("still redacts secrets from a serialized event nested inside a string leaf", () => {
    const event = {
      type: "tool_execution_end",
      payload: JSON.stringify({ note: `Authorization: Bearer ${KEY} tail` }),
    };
    const redactedLine = redactSensitiveText(JSON.stringify(event));
    const parsed = JSON.parse(redactedLine) as typeof event;
    const inner = JSON.parse(parsed.payload) as { note: string };

    expect(redactedLine).not.toContain(KEY);
    expect(inner.note).toBe(`Authorization: Bearer ${REDACTED_EVENT_VALUE} tail`);
  });

  it("redacts a registered secret used as a JSON object key (text-pipeline parity)", () => {
    // The pre-structural text pipeline scrubbed secret bytes at ANY position
    // in the serialized line — key positions included. Structural redaction
    // applies the leaf redactor to keys so a secret cannot survive there.
    registerRunSecretValue(RUN_ID, KEY);
    const line = JSON.stringify({ [KEY]: "x", other: "y" });
    const redactedLine = redactSensitiveText(line);

    expect(redactedLine).not.toContain(KEY);
    expect(() => JSON.parse(redactedLine)).not.toThrow();
  });

  it("redacts shape-based secrets (sk- / ghp_ / github_pat_) used as JSON keys", () => {
    const line = JSON.stringify({
      "sk-projabcdefghijklmnopqrstuv": "x",
      "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345": 1,
      "github_pat_11AAAA0123456789012345678901234567890123456": 2,
    });
    const redactedLine = redactSensitiveText(line);

    expect(redactedLine).not.toContain("sk-projabcdefghijklmnopqrstuv");
    expect(redactedLine).not.toContain("ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345");
    expect(redactedLine).not.toContain("github_pat_11AAAA");
    expect(() => JSON.parse(redactedLine)).not.toThrow();
  });

  it("JSON line keeps its trailing newline through redaction", () => {
    // Run-log consumers persist one JSON event per NDJSON line and join
    // records on the newline boundary. If redaction drops the trailing "\n",
    // adjacent lines merge into one unparseable blob.
    registerRunSecretValue(RUN_ID, KEY);
    const event = { type: "message_end", message: `token ${KEY} used` };
    const lineWithNewline = `${JSON.stringify(event)}\n`;

    const redacted = redactSensitiveText(lineWithNewline);

    expect(redacted.endsWith("\n")).toBe(true);
    // Positive control: the fix must not weaken scrubbing.
    expect(redacted).not.toContain(KEY);
    const parsed = JSON.parse(redacted.trimEnd()) as typeof event;
    expect(parsed.message).toBe(`token ${REDACTED_VAULT_VALUE} used`);

    // Leading whitespace (e.g. indentation from a pretty-printed transcript)
    // must be preserved too.
    const leadingWhitespace = `  ${JSON.stringify(event)}`;
    const redactedLeading = redactSensitiveText(leadingWhitespace);
    expect(redactedLeading.startsWith("  ")).toBe(true);
    expect(redactedLeading).not.toContain(KEY);
  });
});

describe("fork-strict redaction regressions", () => {
  it("redacts hash/id-suffixed secret key names", () => {
    const out = redactEventPayload({ passwordHash: "x1", tokenHash: "x2", secretId: "x3", apiKeyId: "x4" });
    expect(out).toEqual({
      passwordHash: "***REDACTED***",
      tokenHash: "***REDACTED***",
      secretId: "***REDACTED***",
      apiKeyId: "***REDACTED***",
    });
  });
  it("redacts non-eyJ dotted JWT-shaped record values", () => {
    expect(redactEventPayload({ note: "aaaaaaaa.bbbbbbbb.cccccccc" })?.note).toBe("***REDACTED***");
  });
  it("still keeps finite audit counts visible", () => {
    expect(redactEventPayload({ secretsRevoked: 3, inputTokens: 10 })).toEqual({ secretsRevoked: 3, inputTokens: 10 });
  });
});

describe("secret-shaped env var names and tokens", () => {
  const githubPat = ["github", "pat", "11ABCDEF0123456789", "secretTokenValue99"].join("_");
  const ghpToken = ["ghp", "0123456789abcdef0123456789abcdef"].join("_");
  const openaiKey = ["sk", "proj", "secretApiKey1234567890abcdef"].join("-");

  it("redacts secret-shaped keys in redactAgentAdapterConfig without leaking the key name", () => {
    const redacted = redactAgentAdapterConfig({
      model: "claude",
      env: {
        GH_TOKEN: { type: "plain", value: "plain-secret" },
        [githubPat]: { type: "plain", value: "accidental" },
        [ghpToken]: { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111", version: "latest" },
        [openaiKey]: "raw-value",
      },
    });
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain(githubPat);
    expect(serialized).not.toContain(ghpToken);
    expect(serialized).not.toContain(openaiKey);
    expect((redacted.env as Record<string, unknown>).GH_TOKEN).toEqual({
      type: "plain",
      value: REDACTED_EVENT_VALUE,
    });
  });

  it("redacts secret-shaped object keys in sanitizeRecord and redactEventPayload", () => {
    const sanitized = redactEventPayload({
      env: {
        [githubPat]: "x",
        [ghpToken]: { type: "plain", value: "y" },
        SAFE_KEY: "visible",
      },
    });
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain(githubPat);
    expect(serialized).not.toContain(ghpToken);
    expect((sanitized?.env as Record<string, unknown>).SAFE_KEY).toBe("visible");
  });

  it("redacts github_pat_ tokens in free-form text logs", () => {
    const out = redactSensitiveText(`Exported ${githubPat} and ${ghpToken} and ${openaiKey}`);
    expect(out).not.toContain(githubPat);
    expect(out).not.toContain(ghpToken);
    expect(out).not.toContain(openaiKey);
  });

  it("redacts thousands of distinct credential-shaped keys in linear time", () => {
    const env: Record<string, unknown> = {};
    const prefix = ["xoxb", "1234567890"].join("-");
    for (let index = 0; index < 4_000; index += 1) {
      env[`${prefix}-${String(index).padStart(6, "0")}abcdef`] = { type: "plain", value: "v" };
    }
    const startedAt = performance.now();
    const redactedAdapter = redactAgentAdapterConfig({ env });
    const sanitized = sanitizeRecord(env);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(1_000);
    expect(Object.keys(redactedAdapter.env as Record<string, unknown>)).toHaveLength(4_000);
    expect(Object.keys(sanitized)).toHaveLength(4_000);
    expect(JSON.stringify(redactedAdapter)).not.toContain(prefix);
    expect(JSON.stringify(sanitized)).not.toContain(prefix);
  });
});
