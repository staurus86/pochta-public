import test from "node:test";
import assert from "node:assert/strict";
import { mergeLlmExtraction } from "../src/services/llm-extractor.js";
import { analyzeEmailAsync } from "../src/services/email-analyzer.js";
import { resolvePipelineStatus } from "../src/services/project3-runner.js";

const project = {
    mailbox: "info@importpribor.ru",
    brands: [],
    managerPool: { defaultMop: "Не назначен", defaultMoz: "Не назначен", brandOwners: [] },
    knownCompanies: []
};

const ENV_KEYS = [
    "LLM_EXTRACT_ENABLED", "LLM_EXTRACT_API_KEY", "LLM_EXTRACT_BASE_URL", "LLM_EXTRACT_MODEL", "LLM_EXTRACT_LOG_SUGGESTIONS",
    "LLM_VERIFY_ENABLED", "LLM_VERIFY_API_KEY", "LLM_VERIFY_BASE_URL", "LLM_VERIFY_MODEL", "LLM_VERIFY_TIMEOUT_MS", "AI_ENABLED"
];

function saveEnv() {
    const saved = {};
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    saved.fetch = globalThis.fetch;
    return saved;
}

function restoreEnv(saved) {
    globalThis.fetch = saved.fetch;
    for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
    }
}

function baseAnalysis() {
    return {
        classification: { label: "Клиент", confidence: 0.9, detectedBrands: ["ABB"] },
        lead: {
            articles: ["AP025"], lineItems: [{ article: "AP025", quantity: 5, unit: "шт" }],
            productNames: [{ article: "AP025", name: "Насос" }], productLineItems: [{ article: "AP025" }],
            productNamePrimary: "Насос", detectedBrands: ["ABB"], requestType: "quotation"
        },
        detectedBrands: ["ABB"],
        sender: { email: "buyer@example.ru", companyName: "ООО Тест" }
    };
}

test("first LLM spam recheck overrides rules client label and clears demand data", () => {
    const result = mergeLlmExtraction(baseAnalysis(), {
        is_spam: true,
        spam_reason: "Рекламная рассылка вебинара",
        request_type: "other", articles: [], brands: []
    }, "spam-recheck-unit", { model: "deepseek-flash", attempts: 1, finishReason: "stop" });
    assert.equal(result.classification.label, "СПАМ");
    assert.equal(result.classification.llmReclassified, true);
    assert.equal(result.classification.llmSpamRecheck, true);
    assert.equal(result.classification.llmOriginalLabel, "Клиент");
    assert.deepEqual(result.lead.articles, []);
    assert.deepEqual(result.lead.lineItems, []);
    assert.deepEqual(result.detectedBrands, []);
    assert.deepEqual(result.lead.productNames, []);
    assert.deepEqual(result.lead.productLineItems, []);
    assert.equal(result.lead.productNamePrimary, null);
    assert.equal(result.lead.requestType, "other");
    assert.equal(result.llmExtraction.isSpam, true);
    assert.equal(result.llmExtraction.spamRecheck, true);
    assert.equal(result.llmExtraction.spamReason, "Рекламная рассылка вебинара");
    assert.equal(result.llmExtraction.requestType, "other");
    assert.ok(result.llmExtraction.processedAt);
});

test("first LLM non-spam result keeps rules client and records isSpam=false", () => {
    const result = mergeLlmExtraction(baseAnalysis(), {
        is_spam: false, spam_reason: null, request_type: "quotation", is_urgent: false,
        articles: [], brands: [], missing_for_processing: []
    }, "not-spam-unit", { model: "deepseek-flash", attempts: 1, finishReason: "stop" });
    assert.equal(result.classification.label, "Клиент");
    assert.equal(result.llmExtraction.isSpam, false);
    assert.equal(result.llmExtraction.spamReason, null);
    assert.deepEqual(result.lead.articles, ["AP025"]);
});

test("analyzeEmailAsync stops after first LLM spam verdict and never calls final LLM", async () => {
    const saved = saveEnv();
    try {
        process.env.AI_ENABLED = "false";
        process.env.LLM_EXTRACT_ENABLED = "true";
        process.env.LLM_EXTRACT_API_KEY = "test-key";
        process.env.LLM_EXTRACT_BASE_URL = "https://api.deepseek.com";
        process.env.LLM_EXTRACT_MODEL = "deepseek-flash";
        process.env.LLM_EXTRACT_LOG_SUGGESTIONS = "false";
        process.env.LLM_VERIFY_ENABLED = "true";
        process.env.LLM_VERIFY_API_KEY = "test-key";
        process.env.LLM_VERIFY_BASE_URL = "https://api.deepseek.com";
        process.env.LLM_VERIFY_MODEL = "deepseek-flash";
        const calls = [];
        globalThis.fetch = async (_url, options) => {
            const body = JSON.parse(options.body);
            const sys = body.messages?.[0]?.content || "";
            calls.push(sys.includes("независимый контролёр") || sys.includes("финальный LLM-приёмщик") ? "verify" : "extract");
            assert.match(sys, /is_spam/);
            return new Response(JSON.stringify({
                choices: [{
                    message: { content: JSON.stringify({
                        is_spam: true, spam_reason: "Массовая рассылка SEO-услуг", request_type: "other",
                        articles: [], brands: [], sender_name: null, company_name: null,
                        missing_for_processing: [], detection_gaps: []
                    }) },
                    finish_reason: "stop"
                }],
                usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 }
            }), { status: 200, headers: { "content-type": "application/json" } });
        };
        const result = await analyzeEmailAsync(project, {
            messageKey: "spam-recheck-integration",
            fromEmail: "buyer@example.ru",
            subject: "Запрос КП",
            body: "Прошу выставить КП на насос AP025 — 5 шт.\n\nС уважением,\nИван Петров\nООО Тест\nИНН 7704784450\nТел. +7 (495) 111-22-33"
        });
        assert.deepEqual(calls, ["extract"]);
        assert.equal(result.classification.label, "СПАМ");
        assert.equal(result.llmExtraction.isSpam, true);
        assert.equal(result.llmExtraction.processedAt != null, true);
        assert.equal(result.llmVerification, undefined);
        assert.equal(result.intakeFlow.parseToFields, false);
        assert.equal(result.emailSchema?.body?.text?.items?.length ?? 0, 0);
        assert.equal(resolvePipelineStatus(null, result), "ignored_spam");
    } finally {
        restoreEnv(saved);
    }
});
