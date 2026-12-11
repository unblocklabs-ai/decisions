import assert from "node:assert/strict";
import test from "node:test";
import {
  LEGACY_SYSTEMONE_ENDPOINT,
  createDecisionClient,
  dateField,
  estimateField,
  listField,
  numberField,
  textField,
} from "../index.js";

test("extract() posts to derived /extractions endpoint, validates fields, and normalizes prompt/completion usage", async () => {
  let seenUrl = "";
  let seenBody: Record<string, unknown> | undefined;
  const client = createDecisionClient(
    { apiKey: "test-key" },
    {
      fetch: async (url, init) => {
        seenUrl = String(url);
        seenBody = JSON.parse(String(init?.body));
        return Response.json({
          model: "liquid/d1.3-ultra-20261130",
          answers: {
            vendor: { type: "text", value: "Acme Corp", p_null: 0.01, confidence: 0.98, span: [42, 51] },
            total: { type: "number", value: 3850, p_null: 0.001, confidence: 0.99 },
            due_date: { type: "date", value: "2026-11-28", p_null: 0.02, confidence: 0.97 },
          },
          usage: { prompt_tokens: 400, completion_tokens: 35, total_tokens: 435 },
        });
      },
    },
  );

  const result = await client.extract(
    "Invoice total is $3,850 due by 2026-11-28 from Acme Corp.",
    {
      vendor: textField({ null_threshold: 0.5 }),
      total: numberField({ decimals: 2, null_threshold: 0.5 }),
      due_date: dateField({ null_threshold: 0.5 }),
    },
  );

  assert.equal(seenUrl, "https://codex.unblocklabs.ai/v1/extractions");
  assert.equal(seenBody?.model, "liquid/d1.3-ultra");
  assert.equal(seenBody?.state, "Invoice total is $3,850 due by 2026-11-28 from Acme Corp.");
  assert.equal(result.answers.vendor.value, "Acme Corp");
  assert.equal(result.answers.total.value, 3850);
  assert.equal(result.answers.due_date.value, "2026-11-28");
  assert.deepEqual(result.usage, { input_tokens: 400, output_tokens: 35 });

  // Non-string state is JSON-stringified because /v1/extractions requires a string state,
  // and answers.<field>.type may be omitted by providers.
  const objClient = createDecisionClient(
    { apiKey: "test-key" },
    {
      fetch: async (_url, init) => {
        seenBody = JSON.parse(String(init?.body));
        return Response.json({
          model: "liquid/d1.3-ultra-20261130",
          answers: { vendor: { value: "Acme Corp", p_null: 0.02, confidence: 0.96 } },
        });
      },
    },
  );
  const objResult = await objClient.extract({ note: "Acme Corp" }, { vendor: textField({ null_threshold: 0.5 }) });
  assert.equal(typeof seenBody?.state, "string");
  assert.equal(seenBody?.state, '{"note":"Acme Corp"}');
  assert.equal(objResult.answers.vendor.type, "text");
  assert.equal(objResult.answers.vendor.value, "Acme Corp");
});

test("extract() enforces Liquid d1.2/d1.3 constraints and list max before network calls", async () => {
  let called = false;
  const d12Client = createDecisionClient(
    { model: "liquid/d1.2-ultra", apiKey: "test-key" },
    {
      fetch: async () => {
        called = true;
        return Response.json({
          model: "liquid/d1.2-ultra",
          answers: { count: { type: "estimate", mean: 4.2, median: 4, p10: 3, p90: 6 } },
        });
      },
    },
  );
  const d13Client = createDecisionClient(
    { apiKey: "test-key" },
    {
      fetch: async () => {
        called = true;
        return Response.json({
          model: "liquid/d1.3-ultra",
          answers: { vendor: { type: "text", value: "Acme", confidence: 0.99 } },
        });
      },
    },
  );

  // Missing null_threshold on d1.2 text field fails before dispatch
  await assert.rejects(
    d12Client.extract("hello", { vendor: textField() }),
    { name: "DecisionError", code: "invalid_config" },
  );
  // Image asset paired with text or list field on d1.2 or d1.3 fails before dispatch
  await assert.rejects(
    d12Client.extract("hello", { vendor: textField({ null_threshold: 0.5 }) }, {
      assets: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
    }),
    { name: "DecisionError", code: "invalid_config" },
  );
  await assert.rejects(
    d13Client.extract("hello", { items: listField() }, {
      assets: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
    }),
    { name: "DecisionError", code: "invalid_config" },
  );
  // Invalid per-request timeoutMs fails before dispatch as DecisionError
  for (const badTimeout of [0, -1, 1.5, NaN, 60_001]) {
    await assert.rejects(
      d13Client.extract("hello", { items: listField() }, { timeoutMs: badTimeout }),
      { name: "DecisionError", code: "invalid_config" },
    );
  }
  // null_threshold rejected on list field
  await assert.rejects(
    d13Client.extract("hello", { items: listField({ null_threshold: 0.5 } as never) }),
    { name: "DecisionError", code: "invalid_config" },
  );
  // Invalid list max (outside 1..64 or non-integer) fails before dispatch
  for (const badMax of [0, -2, 65, 1.5, NaN]) {
    await assert.rejects(
      d13Client.extract("hello", { items: listField({ items: "text", max: badMax }) }),
      { name: "DecisionError", code: "invalid_config" },
    );
  }
  assert.equal(called, false);

  // d1.3-ultra accepts textField without null_threshold
  const textRes = await d13Client.extract("Acme", { vendor: textField() });
  assert.equal(called, true);
  assert.equal(textRes.answers.vendor.value, "Acme");

  // Image asset with estimate field succeeds on d1.2
  const est = await d12Client.extract("Estimate count", { count: estimateField({ unit: "boxes" }) }, {
    assets: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
  });
  assert.equal(est.answers.count.median, 4);

  // Legacy /systemone without extractionsEndpoint rejects extract() cleanly
  const legacy = createDecisionClient({ endpoint: LEGACY_SYSTEMONE_ENDPOINT, apiKey: "k" });
  await assert.rejects(
    legacy.extract("hello", { vendor: textField({ null_threshold: 0.5 }) }),
    { name: "DecisionError", code: "invalid_config" },
  );
});

test("extract() preserves spans, confidences, and optional max on list answers", async () => {
  let seenBody: Record<string, unknown> | undefined;
  const client = createDecisionClient(
    { apiKey: "test-key" },
    {
      fetch: async (_url, init) => {
        seenBody = JSON.parse(String(init?.body));
        return Response.json({
          model: "liquid/d1.3-ultra",
          answers: {
            facts: {
              type: "list",
              value: ["I only drink black Americanos"],
              spans: [[12, 41]],
              confidences: [0.96],
              p_null: 0.003,
            },
          },
          usage: { input_tokens: 120, output_tokens: 0 },
        });
      },
    },
  );
  const res = await client.extract(
    "Bek says: I only drink black Americanos.",
    { facts: listField({ instructions: "Extract preferences", items: "text", max: 5 }) },
  );
  assert.deepEqual((seenBody?.fields as Record<string, unknown>)?.facts, {
    type: "list",
    instructions: "Extract preferences",
    items: "text",
    max: 5,
  });
  assert.deepEqual(res.answers.facts.value, ["I only drink black Americanos"]);
  assert.deepEqual(res.answers.facts.spans, [[12, 41]]);
  assert.deepEqual(res.answers.facts.confidences, [0.96]);
  assert.equal(res.answers.facts.p_null, 0.003);
});
