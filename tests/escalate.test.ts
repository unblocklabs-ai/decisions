import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DecisionError,
  buildEscalationRequestBody,
  createDecisionClient,
  deriveResponsesEndpoint,
  listField,
  parseEscalationResponse,
  resolveEscalationConfig,
} from "../index.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("escalation config and endpoint derivation", () => {
  it("derives /v1/responses from trailing /decisions endpoint", () => {
    assert.equal(
      deriveResponsesEndpoint("https://codex.unblocklabs.ai/v1/decisions"),
      "https://codex.unblocklabs.ai/v1/responses",
    );
    assert.equal(
      deriveResponsesEndpoint("https://codex.unblocklabs.ai/v1/decisions/"),
      "https://codex.unblocklabs.ai/v1/responses",
    );
    assert.equal(deriveResponsesEndpoint("https://api.typesafe.ai/v1/systemone"), undefined);
  });

  it("auto-selects responses vs chat_completions and allows timeoutMs=0 (unlimited)", () => {
    const resp = resolveEscalationConfig(
      { model: "gpt-6-luna", reasoningEffort: "low", timeoutMs: 0, maxOutputTokens: 0 },
      "https://codex.unblocklabs.ai/v1/decisions",
    );
    assert.equal(resp.endpoint, "https://codex.unblocklabs.ai/v1/responses");
    assert.equal(resp.api, "responses");
    assert.equal(resp.timeoutMs, 0);
    assert.equal(resp.maxOutputTokens, undefined);

    const chat = resolveEscalationConfig({
      endpoint: "https://codex.unblocklabs.ai/v1/chat/completions",
      model: "gpt-6.1-terra",
      maxOutputTokens: 2048,
    });
    assert.equal(chat.api, "chat_completions");
    assert.equal(chat.timeoutMs, 30_000);
    assert.equal(chat.maxOutputTokens, 2048);
  });

  it("rejects non-HTTPS remote endpoints, missing model, or negative timeouts", () => {
    assert.throws(
      () => resolveEscalationConfig({ endpoint: "http://example.com/v1/responses", model: "gpt-6-luna" }),
      (e: unknown) => e instanceof DecisionError && e.code === "invalid_config",
    );
    assert.throws(
      () => resolveEscalationConfig({ model: "   " }, "https://codex.unblocklabs.ai/v1/decisions"),
      (e: unknown) => e instanceof DecisionError && e.code === "invalid_config",
    );
    assert.throws(
      () => resolveEscalationConfig({ model: "gpt-6-luna", timeoutMs: -1 }, "https://codex.unblocklabs.ai/v1/decisions"),
      (e: unknown) => e instanceof DecisionError && e.code === "invalid_config",
    );
  });
});

describe("parseEscalationResponse", () => {
  it("parses OpenAI Responses output[].content[].text when output_text is absent (codex-lb wire format)", () => {
    const parsed = parseEscalationResponse(
      {
        model: "gpt-6-luna",
        status: "completed",
        output_text: null,
        output: [
          { type: "reasoning", content: [] },
          {
            type: "message",
            content: [{ type: "output_text", text: "Key finding: exit 1 at line 42" }],
          },
        ],
        usage: { input_tokens: 1200, output_tokens: 45 },
      },
      "responses",
      "gpt-6-luna",
      512,
    );
    assert.equal(parsed.model, "gpt-6-luna");
    assert.equal(parsed.text, "Key finding: exit 1 at line 42");
    assert.deepEqual(parsed.usage, { input_tokens: 1200, output_tokens: 45 });
    assert.equal(parsed.durationMs, 512);
  });

  it("parses Chat Completions responses and normalizes prompt/completion usage", () => {
    const parsed = parseEscalationResponse(
      {
        model: "gpt-6.1-terra",
        choices: [{ message: { role: "assistant", content: "Summarized errors" } }],
        usage: { prompt_tokens: 900, completion_tokens: 30 },
      },
      "chat_completions",
      "gpt-6.1-terra",
      300,
    );
    assert.equal(parsed.text, "Summarized errors");
    assert.deepEqual(parsed.usage, { input_tokens: 900, output_tokens: 30 });
  });

  it("rejects failed or empty escalation responses", () => {
    assert.throws(
      () => parseEscalationResponse({ status: "failed", output: [] }, "responses", "gpt-6-luna"),
      (e: unknown) => e instanceof DecisionError && e.code === "invalid_response",
    );
    assert.throws(
      () => parseEscalationResponse({ choices: [{ message: { content: "   " } }] }, "chat_completions", "gpt-6-luna"),
      (e: unknown) => e instanceof DecisionError && e.code === "invalid_response",
    );
  });
});

describe("DecisionClient.escalate and extractWithEscalation", () => {
  it("inherits parent apiKey on matching origin and posts Responses API payload", async () => {
    const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const client = createDecisionClient(
      {
        endpoint: "https://codex.unblocklabs.ai/v1/decisions",
        apiKey: "sk-parent-key",
        escalation: { model: "gpt-6-luna", reasoningEffort: "low", timeoutMs: 0 },
      },
      {
        fetch: async (url, init) => {
          const headers = new Headers(init?.headers);
          calls.push({
            url: String(url),
            auth: headers.get("authorization"),
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          });
          return jsonResponse({
            model: "gpt-6-luna",
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: "Focused summary" }] }],
            usage: { input_tokens: 500, output_tokens: 20 },
          });
        },
      },
    );

    const res = await client.escalate({
      content: "huge raw log...",
      context: "process: curl | grep",
      instructions: "Extract the error lines and matching clauses.",
    });

    assert.equal(res.text, "Focused summary");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://codex.unblocklabs.ai/v1/responses");
    assert.equal(calls[0]!.auth, "Bearer sk-parent-key");
    assert.equal(calls[0]!.body.model, "gpt-6-luna");
    assert.equal(calls[0]!.body.stream, false);
    assert.equal(calls[0]!.body.store, false);
    assert.deepEqual(calls[0]!.body.reasoning, { effort: "low" });
  });

  it("never leaks parent apiKey to a foreign escalation origin", async () => {
    let called = false;
    const client = createDecisionClient(
      {
        endpoint: "https://codex.unblocklabs.ai/v1/decisions",
        apiKey: "sk-codex-secret",
        escalation: {
          endpoint: "https://other.example.com/v1/responses",
          model: "gpt-6-luna",
        },
      },
      {
        fetch: async () => {
          called = true;
          return jsonResponse({});
        },
      },
    );

    await assert.rejects(
      () => client.escalate({ content: "data", instructions: "summarize" }),
      (e: unknown) => e instanceof DecisionError && e.code === "missing_credential",
    );
    assert.equal(called, false);
  });

  it("extractWithEscalation returns d1 result directly when shouldEscalate is falsy", async () => {
    const urls: string[] = [];
    const client = createDecisionClient(
      {
        endpoint: "https://codex.unblocklabs.ai/v1/decisions",
        apiKey: "sk-test",
        escalation: { model: "gpt-6-luna" },
      },
      {
        fetch: async (url) => {
          urls.push(String(url));
          return jsonResponse({
            model: "liquid/d1.3-ultra",
            answers: { spans: { type: "list", value: ["line 1"], spans: [[0, 6]], confidences: [0.95] } },
            usage: { input_tokens: 100, output_tokens: 0 },
          });
        },
      },
    );

    const out = await client.extractWithEscalation(
      "line 1\nline 2",
      { spans: listField({ items: "text", instructions: "Copy errors" }) },
      { instructions: "Summarize errors", shouldEscalate: () => false },
    );

    assert.equal(out.source, "d1");
    assert.deepEqual(urls, ["https://codex.unblocklabs.ai/v1/extractions"]);
  });

  it("extractWithEscalation escalates when shouldEscalate rejects d1 output", async () => {
    const urls: string[] = [];
    const client = createDecisionClient(
      {
        endpoint: "https://codex.unblocklabs.ai/v1/decisions",
        apiKey: "sk-test",
        escalation: { model: "gpt-6-luna" },
      },
      {
        fetch: async (url) => {
          const u = String(url);
          urls.push(u);
          if (u.endsWith("/extractions")) {
            return jsonResponse({
              model: "liquid/d1.3-ultra",
              answers: { spans: { type: "list", value: [], spans: [], confidences: [] } },
              usage: { input_tokens: 100, output_tokens: 0 },
            });
          }
          return jsonResponse({
            model: "gpt-6-luna",
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: "Escalated summary" }] }],
            usage: { input_tokens: 200, output_tokens: 15 },
          });
        },
      },
    );

    const out = await client.extractWithEscalation(
      "dense log content",
      { spans: listField({ items: "text", instructions: "Copy errors" }) },
      {
        instructions: "Summarize all failures",
        shouldEscalate: (ext) => ((ext.answers.spans.value?.length ?? 0) === 0 ? "empty-spans" : false),
      },
    );

    assert.equal(out.source, "escalated");
    assert.equal(out.reason, "empty-spans");
    assert.equal(out.escalation.text, "Escalated summary");
    assert.ok(out.extraction);
    assert.deepEqual(urls, [
      "https://codex.unblocklabs.ai/v1/extractions",
      "https://codex.unblocklabs.ai/v1/responses",
    ]);
  });

  it("extractWithEscalation escalates on d1 HTTP 500 but never on caller abort", async () => {
    const client = createDecisionClient(
      {
        endpoint: "https://codex.unblocklabs.ai/v1/decisions",
        apiKey: "sk-test",
        escalation: { model: "gpt-6-luna" },
      },
      {
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith("/extractions")) {
            return jsonResponse({ error: "upstream down" }, 500);
          }
          return jsonResponse({
            model: "gpt-6-luna",
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: "Recovered via luna" }] }],
          });
        },
      },
    );

    const recovered = await client.extractWithEscalation(
      "log output",
      { spans: listField({ items: "text", instructions: "Copy errors" }) },
      { instructions: "Summarize errors" },
    );
    assert.equal(recovered.source, "escalated");
    assert.equal(recovered.reason, "http_error");
    assert.equal(recovered.d1Error?.code, "http_error");
    assert.equal(recovered.escalation.text, "Recovered via luna");

    const ac = new AbortController();
    ac.abort(new Error("user stopped"));
    await assert.rejects(
      () => client.extractWithEscalation(
        "log output",
        { spans: listField({ items: "text", instructions: "Copy errors" }) },
        { instructions: "Summarize errors", signal: ac.signal },
      ),
      (e: unknown) => e instanceof DecisionError && e.code === "cancelled",
    );
  });
});

describe("escalation jsonSchema structured output", () => {
  const schema = {
    type: "object",
    properties: { errors: { type: "array", items: { type: "string" } } },
    required: ["errors"],
    additionalProperties: false,
  };
  const responsesConfig = resolveEscalationConfig(
    { model: "gpt-6-luna" },
    "https://codex.unblocklabs.ai/v1/decisions",
  );
  const chatConfig = resolveEscalationConfig({
    endpoint: "https://codex.unblocklabs.ai/v1/chat/completions",
    model: "gpt-6.1-terra",
  });

  it("sends Responses API text.format with strict defaulting to true and respecting strict:false", () => {
    const { body } = buildEscalationRequestBody(responsesConfig, {
      content: "log",
      instructions: "Extract errors",
      jsonSchema: { name: " errors ", schema },
    });
    assert.deepEqual(body.text, {
      format: { type: "json_schema", name: "errors", strict: true, schema },
    });
    assert.equal(body.response_format, undefined);

    const loose = buildEscalationRequestBody(responsesConfig, {
      content: "log",
      instructions: "Extract errors",
      jsonSchema: { name: "errors", schema, strict: false },
    });
    assert.deepEqual(loose.body.text, {
      format: { type: "json_schema", name: "errors", strict: false, schema },
    });

    const plain = buildEscalationRequestBody(responsesConfig, { content: "log", instructions: "Extract errors" });
    assert.equal("text" in plain.body, false);
  });

  it("sends Chat Completions response_format.json_schema", () => {
    const { body } = buildEscalationRequestBody(chatConfig, {
      content: "log",
      instructions: "Extract errors",
      jsonSchema: { name: "errors", schema },
    });
    assert.deepEqual(body.response_format, {
      type: "json_schema",
      json_schema: { name: "errors", strict: true, schema },
    });
    assert.equal(body.text, undefined);

    const plain = buildEscalationRequestBody(chatConfig, { content: "log", instructions: "Extract errors" });
    assert.equal("response_format" in plain.body, false);
  });

  it("rejects empty name or non-object schema with invalid_config", () => {
    const invalid: unknown[] = [
      { name: "   ", schema },
      { name: "", schema },
      { name: "errors", schema: null },
      { name: "errors", schema: [] },
      { name: "errors", schema: "{}" },
    ];
    for (const jsonSchema of invalid) {
      for (const config of [responsesConfig, chatConfig]) {
        assert.throws(
          () => buildEscalationRequestBody(config, {
            content: "log",
            instructions: "Extract errors",
            jsonSchema: jsonSchema as never,
          }),
          (e: unknown) => e instanceof DecisionError && e.code === "invalid_config",
        );
      }
    }
  });

  it("extractWithEscalation forwards jsonSchema on fallback escalation", async () => {
    const escalationBodies: Array<Record<string, unknown>> = [];
    const client = createDecisionClient(
      {
        endpoint: "https://codex.unblocklabs.ai/v1/decisions",
        apiKey: "sk-test",
        escalation: { model: "gpt-6-luna" },
      },
      {
        fetch: async (url, init) => {
          if (String(url).endsWith("/extractions")) {
            return jsonResponse({ error: "upstream down" }, 500);
          }
          escalationBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return jsonResponse({
            model: "gpt-6-luna",
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: '{"errors":["exit 1"]}' }] }],
          });
        },
      },
    );

    const out = await client.extractWithEscalation(
      "log output",
      { spans: listField({ items: "text", instructions: "Copy errors" }) },
      { instructions: "Extract errors", jsonSchema: { name: "errors", schema } },
    );

    assert.equal(out.source, "escalated");
    assert.deepEqual(JSON.parse(out.escalation.text), { errors: ["exit 1"] });
    assert.equal(escalationBodies.length, 1);
    assert.deepEqual(escalationBodies[0]!.text, {
      format: { type: "json_schema", name: "errors", strict: true, schema },
    });
  });
});
