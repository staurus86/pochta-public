import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeEmail, analyzeEmailAsync, applyPostProcessing } from "../src/services/email-analyzer.js";
import { validateBeforeCrm } from "../src/services/quality-gate.js";
import { sanitizeBrands } from "../src/services/brand-extractor.js";
import { llmExtractWithDiagnostics } from "../src/services/llm-extractor.js";
import { analyzeStoredAttachments } from "../src/services/attachment-content.js";
import { resolvePipelineStatus } from "../src/services/project3-runner.js";
import { isMessageReadyForCrm } from "../src/services/crm-readiness.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const project = {
  mailbox: "info@importpribor.ru",
  brands: [],
  managerPool: { defaultMop: "Не назначен", defaultMoz: "Не назначен", brandOwners: [] },
  knownCompanies: []
};

function gateAnalysis(overrides = {}) {
  const sender = {
    fullName: "Иванов Иван",
    firstName: "Иван",
    lastName: "Иванов",
    companyName: "ООО Тест",
    inn: "7704784450",
    ...(overrides.sender || {})
  };
  return {
    classification: { label: "Клиент", confidence: 0.9 },
    sender,
    lead: { articles: ["A1"], lineItems: [{ article: "A1", quantity: 1, descriptionRu: "Насос" }] },
    detectedBrands: [],
    llmExtraction: { requestType: "quotation" },
    ...overrides,
    sender
  };
}

test("FIO gate: meaningful first+last name passes; placeholder, URL, company and single-name are blocked", () => {
  const valid = validateBeforeCrm(gateAnalysis());
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));

  for (const bad of ["", "Не определено", "https://example.ru/contact", "????????", "ООО Ромашка", "Коллектив"]) {
    const analysis = gateAnalysis({ sender: { fullName: bad, firstName: "", lastName: "" } });
    const result = validateBeforeCrm(analysis);
    assert.ok(result.errors.includes("fio_not_person"), `${bad}: ${JSON.stringify(result.errors)}`);
    assert.equal(result.ok, false);
  }

  const single = validateBeforeCrm(gateAnalysis({ sender: { fullName: "Иван", firstName: "Иван", lastName: "" } }));
  assert.ok(single.errors.includes("incomplete_fio"));
  assert.equal(single.ok, false);
});

test("FIO gate failure also drives intakeFlow.requiresReview and reviewReason", () => {
  const analysis = {
    classification: { label: "Клиент", confidence: 0.9, signals: { matchedRules: [] } },
    sender: { fullName: "Не определено", firstName: "", lastName: "", sources: {} },
    lead: {
      articles: ["A1"], lineItems: [{ article: "A1", descriptionRu: "Насос", quantity: 1 }],
      detectedBrands: [], productNames: [], sources: {}
    },
    crm: { needsClarification: false, isExistingCompany: false, curatorMop: "x", curatorMoz: "y" },
    llmExtraction: { requestType: "quotation" },
    routing: { folder: "Inbox", direction: "incoming", isOutgoing: false, isOwnAddress: false },
    intakeFlow: { flags: [] }
  };
  applyPostProcessing(analysis);
  assert.equal(analysis.qualityGate.ok, false);
  assert.ok(analysis.qualityGate.errors.includes("fio_not_person"));
  assert.equal(analysis.intakeFlow.requiresReview, true);
  // High recognition risk has priority in reviewReason; the failed gate is
  // still recorded as a separate flag and drives requiresReview on its own
  // when risk is medium (57 such messages in the archive).
  assert.ok(["high_risk", "quality_gate"].includes(analysis.intakeFlow.reviewReason));
  assert.ok(analysis.intakeFlow.flags.includes("quality_gate"));
  assert.equal(analysis.intakeFlow.createRequestInCrm, false);
});

test("quality gate: duplicate real article codes are a warning, not a block", () => {
  const analysis = gateAnalysis({
    lead: {
      articles: ["A1"],
      lineItems: [
        { article: "A1", quantity: 1, descriptionRu: "Насос" },
        { article: "a1", quantity: 2, descriptionRu: "Насос (вторая строка)" }
      ]
    }
  });
  const result = validateBeforeCrm(analysis);
  assert.equal(result.ok, true);
  assert.ok(result.warnings.includes("duplicate_article_codes"));
  assert.deepEqual(result.duplicateArticleCodes, ["A1"]);
});

test("direction guard: Inbox message from own mailbox is review-only and keeps folder metadata", async () => {
  const result = await analyzeEmail(project, {
    folder: "Inbox",
    fromName: "Иванов Иван",
    fromEmail: "manager@importpribor.ru",
    subject: "Запрос КП",
    body: "Прошу выставить КП на насос AP025, 1 шт.\n\nС уважением,\nИванов Иван\nТел. +7 (495) 123-45-67\nООО Тест\nИНН 7704784450"
  });
  assert.equal(result.classification.label, "Клиент");
  assert.equal(result.routing.isOwnAddress, true);
  assert.equal(result.routing.isOutgoing, false);
  assert.equal(result.intakeFlow.requiresReview, true);
  assert.equal(result.intakeFlow.reviewReason, "internal_sender");
});

test("direction guard: Sent-folder messages from any sender are review-only", async () => {
  const result = await analyzeEmail(project, {
    folder: "Sent",
    fromName: "Пётр Петров",
    fromEmail: "buyer@example.ru",
    subject: "Запрос КП",
    body: "Прошу выставить КП на насос AP025, 1 шт.\n\nС уважением,\nПётр Петров\nТел. +7 (495) 123-45-67\nООО Тест\nИНН 7704784450"
  });
  assert.equal(result.routing.isOutgoing, true);
  assert.equal(result.intakeFlow.requiresReview, true);
  assert.equal(result.intakeFlow.reviewReason, "outgoing_message");
  assert.ok(result.intakeFlow.flags.includes("outgoing_message"));
});

test("position sanitizer: removes PDF operators, qty > 10000 and empty rows before quality gate", () => {
  const analysis = {
    classification: { label: "Клиент", confidence: 0.9, signals: { matchedRules: [] } },
    sender: {
      fullName: "Иванов Иван", firstName: "Иван", lastName: "Иванов",
      companyName: "ООО Тест", inn: "7704784450", cityPhone: "+7 (495) 123-45-67", sources: {}
    },
    lead: {
      articles: ["A1", "/FlateDecode 12 0 obj"],
      lineItems: [
        { article: "A1", descriptionRu: "Насос", quantity: 1, unit: "шт", source: "body" },
        { article: "/FlateDecode 12 0 obj", descriptionRu: "ColorSpace Indexed /DeviceRGB" },
        { article: "B2", descriptionRu: "Клапан", quantity: 12000, unit: "шт" },
        { article: "", descriptionRu: "", quantity: 2 }
      ],
      detectedBrands: [],
      productNames: [],
      sources: {}
    },
    crm: { needsClarification: false, isExistingCompany: false, curatorMop: "x", curatorMoz: "y" },
    llmExtraction: { requestType: "quotation" },
    routing: { folder: "Inbox", direction: "incoming", isOutgoing: false, isOwnAddress: false },
    intakeFlow: { flags: [] }
  };
  applyPostProcessing(analysis);
  assert.deepEqual(analysis.lead.lineItems.map((item) => item.article), ["A1"]);
  assert.deepEqual(analysis.lead.articles, ["A1"]);
  assert.equal(analysis.positionSanitization.reasons.pdf_noise, 1);
  assert.equal(analysis.positionSanitization.reasons.quantity_gt_10000, 1);
  assert.equal(analysis.positionSanitization.reasons.empty_article_and_description, 1);
  assert.equal(analysis.qualityGate.ok, true, JSON.stringify(analysis.qualityGate.errors));
});

test("position sanitizer removes filename noise, exact duplicates and DESC ghosts repeating a real article", () => {
  const analysis = {
    classification: { label: "Клиент", confidence: 0.9, signals: { matchedRules: [] } },
    sender: {
      fullName: "Иванов Иван", firstName: "Иван", lastName: "Иванов",
      companyName: "ООО Тест", inn: "7704784450", cityPhone: "+7 (495) 123-45-67", sources: {}
    },
    lead: {
      articles: ["46222303", "46222303", "DESC:filtr-46222303", "260817", "RHP LJT 1", "DESC:подшипник RHP LJT 1"],
      lineItems: [
        { article: "46222303", descriptionRu: "ФИЛЬТР 46222303", quantity: 1, unit: "шт", source: "freetext" },
        { article: "DESC:filtr-46222303", descriptionRu: "ФИЛЬТР 46222303", quantity: 1, unit: "шт", source: "freetext" },
        { article: "46222303", descriptionRu: "ФИЛЬТР 46222303 (дубль)", quantity: 1, unit: "шт", source: "llm" },
        { article: "260817", descriptionRu: "Файл запроса", quantity: 1, unit: "шт", source: "attachment_filename" },
        { article: "RHP LJT 1", descriptionRu: "Подшипник шариковый радиально-упорный RHP LJT 1", quantity: 1, unit: "шт", source: "freetext" },
        { article: "DESC:подшипник RHP LJT 1", descriptionRu: "Подшипник шариковый радиально-упорный RHP LJT 1", quantity: 1, unit: "шт", source: "freetext" }
      ],
      detectedBrands: [], productNames: [], sources: {}
    },
    crm: { needsClarification: false, isExistingCompany: false, curatorMop: "x", curatorMoz: "y" },
    llmExtraction: { requestType: "quotation" },
    routing: { folder: "Inbox", direction: "incoming", isOutgoing: false, isOwnAddress: false },
    intakeFlow: { flags: [] }
  };
  applyPostProcessing(analysis);
  assert.deepEqual(analysis.lead.lineItems.map((item) => item.article), ["46222303", "RHP LJT 1"]);
  assert.deepEqual(analysis.lead.articles, ["46222303", "RHP LJT 1"]);
  assert.equal(analysis.positionSanitization.reasons.attachment_filename_noise, 1);
  assert.equal(analysis.positionSanitization.reasons.desc_duplicate, 2);
  assert.equal(analysis.positionSanitization.reasons.duplicate_article, 1);
});

test("brand sanitizer: dictionary tokens are rejected and a catalog-sized brand dump is not a request brand list", () => {
  const cleaned = sanitizeBrands(["During", "Dimensions", "Must", "INN", "Siemens"]);
  assert.ok(!cleaned.brands.includes("During"));
  assert.ok(!cleaned.brands.includes("Dimensions"));
  assert.ok(!cleaned.brands.includes("Must"));
  assert.ok(!cleaned.brands.includes("INN"));
  assert.ok(cleaned.brands.includes("Siemens"));

  const many = [
    "ABB", "Siemens", "Schneider Electric", "Eaton", "Legrand", "Rittal", "Festo",
    "Danfoss", "Turck", "Pilz", "WAGO", "Omron", "Sick"
  ];
  const analysis = {
    classification: { label: "Клиент", confidence: 0.9, signals: { matchedRules: [] } },
    sender: {
      fullName: "Иванов Иван", firstName: "Иван", lastName: "Иванов",
      companyName: "ООО Тест", inn: "7704784450", cityPhone: "+7 (495) 123-45-67", sources: {}
    },
    lead: { articles: ["A1"], lineItems: [{ article: "A1", descriptionRu: "Насос", quantity: 1 }], detectedBrands: many, productNames: [], sources: {} },
    detectedBrands: many,
    crm: { needsClarification: false, isExistingCompany: false, curatorMop: "x", curatorMoz: "y" },
    llmExtraction: { requestType: "other" },
    routing: { folder: "Inbox", direction: "incoming", isOutgoing: false, isOwnAddress: false },
    intakeFlow: { flags: [] }
  };
  applyPostProcessing(analysis);
  assert.equal(analysis.lead.detectedBrands.length, 0);
  assert.equal(analysis.brandAudit.context, "catalog");
  assert.equal(analysis.brandAudit.suppressed.length, many.length);
});

test("high-risk and routing statuses never become ready", () => {
  const base = {
    classification: { label: "Клиент", confidence: 0.9 },
    intakeFlow: { requiresReview: false },
    qualityGate: { ok: true },
    lead: { recognitionDiagnostics: { riskLevel: "low" } },
    routing: { isOutgoing: false, isOwnAddress: false }
  };
  assert.equal(resolvePipelineStatus(null, base), "ready_for_crm");
  assert.equal(resolvePipelineStatus(null, { ...base, lead: { recognitionDiagnostics: { riskLevel: "high" } } }), "review");
  assert.equal(resolvePipelineStatus(null, { ...base, routing: { isOutgoing: true, isOwnAddress: false } }), "review");
  assert.equal(resolvePipelineStatus(null, { ...base, qualityGate: { ok: false } }), "review");
  assert.equal(resolvePipelineStatus(null, { ...base, intakeFlow: { requiresReview: true } }), "review");
});

test("CRM boundary blocks legacy ready messages with high risk or failed gate", () => {
  const ready = (analysis) => ({ pipelineStatus: "ready_for_crm", analysis });
  assert.equal(isMessageReadyForCrm(ready({ lead: { recognitionDiagnostics: { riskLevel: "high" } } })), false);
  assert.equal(isMessageReadyForCrm(ready({ qualityGate: { ok: false } })), false);
  assert.equal(isMessageReadyForCrm(ready({ routing: { isOutgoing: true } })), false);
  assert.equal(isMessageReadyForCrm(ready({ lead: { recognitionDiagnostics: { riskLevel: "low" } }, qualityGate: { ok: true } })), true);
});

test("LLM diagnostics: finish_reason=length triggers one safe retry and preserves DeepSeek settings", async () => {
  const saved = {
    enabled: process.env.LLM_EXTRACT_ENABLED,
    key: process.env.LLM_EXTRACT_API_KEY,
    base: process.env.LLM_EXTRACT_BASE_URL,
    model: process.env.LLM_EXTRACT_MODEL,
    fetch: globalThis.fetch
  };
  process.env.LLM_EXTRACT_ENABLED = "true";
  process.env.LLM_EXTRACT_API_KEY = "test-key";
  process.env.LLM_EXTRACT_BASE_URL = "https://api.deepseek.com";
  process.env.LLM_EXTRACT_MODEL = "deepseek-flash";
  const bodies = [];
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls += 1;
    bodies.push(JSON.parse(options.body));
    const first = calls === 1;
    return new Response(JSON.stringify({
      choices: [{
        message: { content: first ? '{"articles":[' : '{"articles":[],"brands":[],"request_type":"other"}' },
        finish_reason: first ? "length" : "stop"
      }],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const { data, meta } = await llmExtractWithDiagnostics({ subject: "Запрос", body: "Текст", fromEmail: "buyer@example.ru" });
    assert.equal(calls, 2);
    assert.equal(meta.attempts, 2);
    assert.equal(meta.status, "ok");
    assert.equal(meta.finishReason, "stop");
    assert.equal(data.request_type, "other");
    assert.equal(bodies[0].max_tokens, 4096);
    assert.deepEqual(bodies[0].thinking, { type: "disabled" });
    assert.equal(bodies[0].model, "deepseek-flash");
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.enabled === undefined) delete process.env.LLM_EXTRACT_ENABLED; else process.env.LLM_EXTRACT_ENABLED = saved.enabled;
    if (saved.key === undefined) delete process.env.LLM_EXTRACT_API_KEY; else process.env.LLM_EXTRACT_API_KEY = saved.key;
    if (saved.base === undefined) delete process.env.LLM_EXTRACT_BASE_URL; else process.env.LLM_EXTRACT_BASE_URL = saved.base;
    if (saved.model === undefined) delete process.env.LLM_EXTRACT_MODEL; else process.env.LLM_EXTRACT_MODEL = saved.model;
  }
});

test("LLM failure reason is persisted in analysis.llmExtraction and processedAt stays null", async () => {
  const saved = {
    enabled: process.env.LLM_EXTRACT_ENABLED,
    key: process.env.LLM_EXTRACT_API_KEY,
    base: process.env.LLM_EXTRACT_BASE_URL,
    model: process.env.LLM_EXTRACT_MODEL,
    ai: process.env.AI_ENABLED,
    fetch: globalThis.fetch
  };
  process.env.LLM_EXTRACT_ENABLED = "true";
  process.env.LLM_EXTRACT_API_KEY = "test-key";
  process.env.LLM_EXTRACT_BASE_URL = "https://api.deepseek.com";
  process.env.LLM_EXTRACT_MODEL = "deepseek-flash";
  delete process.env.AI_ENABLED;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: '{"articles":[' }, finish_reason: "length" }],
    usage: { prompt_tokens: 10, completion_tokens: 4096, total_tokens: 4106, completion_tokens_details: { reasoning_tokens: 3000 } }
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const result = await analyzeEmailAsync(project, {
      fromEmail: "buyer@example.ru",
      subject: "Запрос КП",
      body: "Прошу выставить КП на насос AP025, 1 шт.\n\nС уважением,\nИванов Иван\nТел. +7 (495) 123-45-67\nООО Тест\nИНН 7704784450"
    });
    assert.equal(result.llmExtraction.processedAt, null);
    assert.equal(result.llmExtraction.failureReason, "finish_reason_length");
    assert.equal(result.llmExtraction.failure.finishReason, "length");
    assert.equal(result.llmExtraction.failure.attempts, 2);
    assert.equal(result.llmExtraction.failure.usage.reasoningTokens, 3000);
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.enabled === undefined) delete process.env.LLM_EXTRACT_ENABLED; else process.env.LLM_EXTRACT_ENABLED = saved.enabled;
    if (saved.key === undefined) delete process.env.LLM_EXTRACT_API_KEY; else process.env.LLM_EXTRACT_API_KEY = saved.key;
    if (saved.base === undefined) delete process.env.LLM_EXTRACT_BASE_URL; else process.env.LLM_EXTRACT_BASE_URL = saved.base;
    if (saved.model === undefined) delete process.env.LLM_EXTRACT_MODEL; else process.env.LLM_EXTRACT_MODEL = saved.model;
    if (saved.ai === undefined) delete process.env.AI_ENABLED; else process.env.AI_ENABLED = saved.ai;
  }
});

test("attachment policy: >2MB file is still processed; missing-on-disk and not-saved reasons are distinct", () => {
  const key = `_qa_hardening_${process.pid}_${Date.now()}`;
  const dir = path.join(__dirname, "..", "data", "attachments", key);
  mkdirSync(dir, { recursive: true });
  try {
    const bigText = "Насос AP025, 1 шт. — запрос КП на оборудование.\n".repeat(80000);
    assert.ok(Buffer.byteLength(bigText, "utf8") > 2 * 1024 * 1024);
    writeFileSync(path.join(dir, "big.txt"), bigText, "utf8");
    const result = analyzeStoredAttachments(key, [
      { filename: "big.txt", safeName: "big.txt", size: Buffer.byteLength(bigText, "utf8"), contentType: "text/plain" },
      { filename: "spec.pdf", safeName: "missing.pdf", size: 100, contentType: "application/pdf" },
      { filename: "not-saved.pdf", safeName: null, size: 4 * 1024 * 1024, contentType: "application/pdf", skipReason: "over_attachment_limit" }
    ]);
    assert.equal(result.meta.processedCount, 1);
    assert.equal(result.files[0].status, "processed");
    assert.equal(result.files[1].reason, "missing_on_disk");
    assert.equal(result.files[2].reason, "not_saved:over_attachment_limit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
