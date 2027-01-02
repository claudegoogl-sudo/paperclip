# Prompt Injection Prevention

Settings → Connections is always available. It contains Decision model, Prompt
Injection Prevention, and (when its experiment is enabled) Fast response.
Decision model settings are no longer duplicated in General settings.

A connection manager can choose a **shared OpenRouter API-key connection**,
optionally edit the model, enable model checks, and save. The default is
`openai/gpt-oss-safeguard-20b`. Use an OpenRouter API model ID without an extra
`openrouter/` prefix. Model suggestions are optional; a catalog outage does not
prevent manual entry. New companies and existing installations stay unconfigured
until explicitly saved. Clearing the selection does not delete the connection.
A missing/deleted selection can still be disabled or replaced.

The selected provider receives the complete secret-redacted tool result and a
fixed, versioned classification policy. API usage is paid and appears in Costs,
including company/project/agent/user attribution when applicable. Redaction
reduces credential exposure; operators should select a provider suitable for
their tool data. Scanned content, prompts, and model reasoning are not stored in
classifier accounting records.

At existing tool-result guards, the built-in regex scan always runs, and a valid
model verdict adds to it: a result is blocked when either detector finds
something (`prompt_injection_blocked`). A safe model verdict does not clear text
the regex matches, so benign security-test examples that resemble attacks can be
blocked. Turning off model checks leaves built-in detection active. Missing
authorization, budgets, provider failures, invalid verdicts, or timeouts also
use the original regex over the complete original result. Local tool events/audit
details record the selected detector and bounded fallback reason. Successful
model classification does not provide a guarantee that all attacks will be
detected.

Outbound redaction never switches the model check off. The model classifies the
redacted text (secret-shaped values replaced by a marker). The built-in regexes
always run over the complete original result, so instructions inside a
secret-named field are still blocked when a regex matches. Return values are
unchanged. Root strings and arrays are returned raw, so a paraphrased instruction
that sits only inside a redacted field would reach the caller without the model
having seen it. That case is flagged: the result carries the finding
`prompt_injection_partially_screened` and `detectorMetadata.partiallyScreened` is
`true` (`detector` stays `model`, but the model covered the redacted view only).
In block mode the result is blocked with reason `prompt_injection_unscreened`.
Plain-object results are not affected: the caller receives the redacted value.

Each provider request has a 10-second deadline that cancels it. Client disconnects and existing active-run cancellation
signals also cancel classification; a stopped caller does not receive a regex
fallback result. Approved actions retain their own lifetime after the originating
run ends. The complete serialized request body, including policy, input, model,
and API options, must fit in 256 KiB; a result that does not fit is screened by the model in overlapping windows
(up to 96 KiB of text each, 4 KiB overlap, at most 24 windows; windows shrink if
escaping inflates a request), one provider request per window, and is blocked
when any window is unsafe. If no window size fits, the result is blocked with
`prompt_injection_unscreened`: size alone never switches the model check off
while it is enabled. This does not apply when model checks are not configured or
disabled, or on a provider outage (regex fallback as above). Output is capped at 4,096 tokens, including model reasoning. Caller
cancellation propagates after accounting settlement. Existing argument checks,
result return values, summary hashes, signatures, and ignored paths are unchanged.
A blocked tool result cannot undo a write already performed by the tool.

MCP resource contents that an agent reads through a named MCP gateway
(`resources/read`) pass the same guard as tool results, and the agent receives
the same redacted value a tool result would deliver. A blocked read returns
`prompt_injection_blocked` and is recorded in the audit log. A client disconnect
cancels the read's model check.

**Test model checks** uses two fixed samples (benign code and malicious
instructions) from saved settings. Both must receive correct model verdicts to
pass; fallback is a failed model test. Save edits before testing. The test is
charged and does not accept arbitrary content.

## Management API

All paths start with `/api/companies/:companyId/prompt-injection-prevention`.
Company access and board identity are required. Configuration, model listing,
and tests require connection-management permission. Agents cannot manage this
service. GET returns null settings and empty choices to a board user without that
permission. No API returns credentials.

| Method | Suffix | Operation |
| --- | --- | --- |
| GET | (none) | Settings/defaults and eligible shared connections |
| PUT | (none) | Strict `{ enabled, connectionId, grantId, model }` settings |
| GET | `/models?connectionId=...` | Authorized cached OpenRouter suggestions |
| POST | `/test` | Empty object; two fixed sample classifications |

Identified users retain membership and credential audience restrictions. Agents
retain installation restrictions. Company sponsorship applies only to an
already-admitted gateway operation without a responsible user; a denied person
is never retried as a system caller. Runtime credentials always come from the
connection vault, never process environment fallback.

## Accounting and recovery

`company_prompt_injection_prevention` retains selections after connection
removal. `prompt_injection_invocations` keeps archival attribution, policy/model,
verdict categories, bounded errors, token usage, provider request ID, and a link
to the cost event. It stores no scanned content. A provider request records its own reservation
from a best-effort budget observation. Shared manual-control admission fences
are released before network I/O; settlement uses an independent invocation
transaction without the company writer mutex. Financial changes leave durable
work for asynchronous threshold enforcement. Late receipts correct provisional
interrupted accounting without rerunning the classifier.

Charges use `usageKind: prompt_injection`, biller `openrouter`, and idempotency
key `prompt-injection:<invocation-id>`. Run correlation stays on the invocation;
these service costs have no heartbeat run receipt. Known provider rejection
releases the hold. Uncertain billing stays unpriced and retains its reservation
until billing reconciliation. Agent deletion cannot discard unresolved classifier
holds. Recovery marks invocations running for more than 120 seconds interrupted
without rerunning the request. This change adds no first-party Telemetry.

## Google Workspace content

Email bodies, documents, files and calendar events returned by the built-in
Google Workspace connection are treated as untrusted. Before an agent receives
a Google result, Paperclip checks the whole result, including structured data,
text inside embedded file resources and error text from Google. If it finds
instructions aimed at the agent, such as "ignore previous instructions" or a
request to send credentials, it withholds the entire result and the agent gets a
`prompt_injection_blocked` error instead. One detector decides each result. By
default it is the built-in pattern detection. If the company has turned on model
checks, the selected model classifies the result, and a valid model verdict
replaces the pattern verdict: an unsafe verdict blocks the result, and a safe
verdict lets it through even if a pattern matched. When the model check cannot
give a valid verdict (for example a timeout, a provider failure, a missing
budget, a result too large for the model request, or redaction that would hide
delivered text from the model), the built-in patterns decide instead.

The check runs on every path that hands Google content to an agent: direct tool
calls, repeated calls that collect a long-running result, ask-first actions when
they run after approval (a later replay returns only the already-checked
result), board test calls, calls made from an MCP Apps view, and resource reads
through a named MCP gateway. Results larger than 1,000,000 bytes are rejected
without being delivered. Results too large for the model request (256 KiB) are
still checked in full by the built-in patterns.

The check does not guarantee that every attack is caught. Built-in patterns
cover a small set of common English phrasings; reworded, translated or
obfuscated instructions can pass. A model verdict can also be wrong, and a
safe model verdict is final even when a pattern matched. Text is checked as it appears in the result: base64-encoded file bytes and
images are not decoded or read. Blocking a result cannot undo a write the same
call already made. Not checked: tool names and descriptions that Google
publishes, prompt templates (`prompts/get`), questions Google asks a person
during a call, failure messages of long-running Google tasks (at most 500
characters), and MCP Apps view documents, which go to the browser rather than
to the agent. Arguments an agent sends to Google are not checked for injected
instructions.
