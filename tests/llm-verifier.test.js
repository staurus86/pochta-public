import test from "node:test";
import assert from "node:assert/strict";
import {
    isLlmVerifyEnabled,
    getLlmVerifyConfig,
    llmVerifyWithDiagnostics,
    normalizeVerificationData,
    mergeLlmVerification,
    recordLlmVerificationFailure
} from "../src/services/llm-verifier.js";
import { analyzeEmailAsync } from "../src/services/email-analyzer.js";
import { resolvePipelineStatus } from "../src/services/project3-runner.js";

const project = {
    mailbox: "info@importpribor.ru",
    brands: [],
    managerPool: { defaultMop: "Не назначен", defaultMoz: "Не назначен", brandOwners: [] },
    knownCompanies: []
};

const ENV_KEYS = [
    "LLM_VERIFY_ENABLED", "LLM_VERIFY_API_KEY", "LLM_VERIFY_BASE_URL", "LLM_VERIFY_MODEL",
    "LLM_VERIFY_TIMEOUT_MS", "LLM_VERIFY_MAX_TOKENS", "LLM_VERIFY_SCOPE", "LLM_VERIFY_FAIL_CLOSED",
    "LLM_VERIFY_BODY_CHARS", "LLM_VERIFY_ATTACHMENT_CHARS", "LLM_REPAIR_ENABLED",
    "LLM_EXTRACT_ENABLED", "LLM_EXTRACT_API_KEY", "LLM_EXTRACT_BASE_URL", "LLM_EXTRACT_MODEL",
    "AI_ENABLED"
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

function enableVerify() {
    process.env.LLM_VERIFY_ENABLED = "true";
    process.env.LLM_VERIFY_API_KEY = "test-key";
    process.env.LLM_VERIFY_BASE_URL = "https://api.deepseek.com";
    process.env.LLM_VERIFY_MODEL = "deepseek-flash";
    process.env.LLM_VERIFY_TIMEOUT_MS = "10000";
}

function jsonResponse(content, finishReason = "stop") {
    return new Response(JSON.stringify({
        choices: [{ message: { content }, finish_reason: finishReason }],
        usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 }
    }), { status: 200, headers: { "content-type": "application/json" } });
}

const syntheticAnalysis = {
    classification: { label: "Клиент", confidence: 0.9 },
    llmExtraction: { processedAt: "2026-12-23T10:00:00.000Z", requestType: "quotation", isUrgent: false },
    lead: {
        requestType: "quotation",
        lineItems: [{ article: "AP025", brand: "Buhler", descriptionRu: "Насос AP025", quantity: 10, unit: "шт", source: "body" }],
        recognitionDiagnostics: { riskLevel: "low", completenessScore: 90, conflicts: [] }
    },
    sender: { fullName: "Иван Петров", firstName: "Иван", lastName: "Петров", companyName: "ООО Тест", inn: "7704784450", mobilePhone: "+7 (495) 111-22-33", email: "buyer@example.ru" },
    detectedBrands: ["Buhler"],
    qualityGate: { ok: true, errors: [], warnings: [] }
};

test("LLM verification config inherits extraction credentials and stays disabled by default", () => {
    const saved = saveEnv();
    try {
        delete process.env.LLM_VERIFY_ENABLED;
        delete process.env.LLM_VERIFY_API_KEY;
        delete process.env.LLM_VERIFY_BASE_URL;
        delete process.env.LLM_VERIFY_MODEL;
        process.env.LLM_EXTRACT_ENABLED = "true";
        process.env.LLM_EXTRACT_API_KEY = "inherit-key";
        process.env.LLM_EXTRACT_BASE_URL = "https://api.deepseek.com";
        process.env.LLM_EXTRACT_MODEL = "deepseek-flash";
        assert.equal(isLlmVerifyEnabled(), false);
        process.env.LLM_VERIFY_ENABLED = "true";
        assert.equal(isLlmVerifyEnabled(), true);
        const cfg = getLlmVerifyConfig();
        assert.equal(cfg.model, "deepseek-flash");
        assert.equal(cfg.baseUrl, "https://api.deepseek.com");
        assert.equal(cfg.scope, "all");
    } finally {
        restoreEnv(saved);
    }
});

test("verification request sends source + extraction snapshot and returns structured findings", async () => {
    const saved = saveEnv();
    enableVerify();
    const calls = [];
    globalThis.fetch = async (url, options) => {
        calls.push({ url, body: JSON.parse(options.body) });
        return jsonResponse(JSON.stringify({
            verdict: "needs_review",
            confidence: 0.87,
            summary: "Количество в результате не совпадает с письмом",
            issues: [{
                code: "wrong_quantity", severity: "medium", field: "quantity", article: "AP025",
                message: "В письме 5 шт., в результате 10", evidence: "AP025 — 5 шт."
            }],
            suggested_corrections: { articles: [{ code: "AP025", quantity: 5, unit: "шт" }] }
        }));
    };
    try {
        const { data, meta } = await llmVerifyWithDiagnostics({
            subject: "Запрос КП", body: "Прошу КП на AP025 — 5 шт.", fromEmail: "buyer@example.ru", analysis: syntheticAnalysis
        });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, "https://api.deepseek.com/chat/completions");
        assert.equal(calls[0].body.model, "deepseek-flash");
        assert.equal(calls[0].body.temperature, 0);
        assert.deepEqual(calls[0].body.thinking, { type: "disabled" });
        assert.equal(calls[0].body.max_tokens, 4096);
        assert.match(calls[0].body.messages[0].content, /финальный LLM-приёмщик/i);
        assert.match(calls[0].body.messages[1].content, /AP025/);
        assert.match(calls[0].body.messages[1].content, /"request_type": "quotation"/);
        assert.equal(meta.status, "ok");
        assert.equal(meta.attempts, 1);
        assert.equal(meta.model, "deepseek-flash");
        assert.equal(data.verdict, "needs_review");
        assert.equal(data.issues[0].severity, "medium");
        assert.equal(data.suggested_corrections.articles[0].quantity, 5);
    } finally {
        restoreEnv(saved);
    }
});

test("verification context includes full body and attachment tails beyond first-LLM slices", async () => {
    const saved = saveEnv();
    enableVerify();
    const body = `${"A".repeat(3600)} ХВОСТ_ПИСЬМА`;
    const attachmentText = `${"B".repeat(1600)} ХВОСТ_ВЛОЖЕНИЯ`;
    let sentPrompt = "";
    globalThis.fetch = async (_url, options) => {
        sentPrompt = JSON.parse(options.body).messages[1].content;
        return jsonResponse(JSON.stringify({ verdict: "pass", confidence: 0.9, summary: "ok", issues: [] }));
    };
    try {
        const { data, meta } = await llmVerifyWithDiagnostics({ subject: "Запрос", body, fromEmail: "buyer@example.ru", attachmentText, analysis: syntheticAnalysis });
        assert.equal(meta.status, "ok");
        assert.equal(data.verdict, "pass");
        assert.match(sentPrompt, /ХВОСТ_ПИСЬМА/);
        assert.match(sentPrompt, /ХВОСТ_ВЛОЖЕНИЯ/);
        assert.ok(sentPrompt.length > 5000);
        assert.doesNotMatch(sentPrompt, /обрезан/);
    } finally {
        restoreEnv(saved);
    }
});

test("raw newlines inside verifier JSON strings are repaired without extra retry", async () => {
    const saved = saveEnv();
    enableVerify();
    let calls = 0;
    globalThis.fetch = async () => {
        calls += 1;
        // Literal newline/tab inside JSON strings — invalid strict JSON, common LLM output.
        return jsonResponse('{"verdict":"pass","confidence":0.9,"summary":"ok","issues":[{"code":"other","severity":"low","field":"other","message":"line1\nline2\tend","evidence":"a\nb"}]}');
    };
    try {
        const { data, meta } = await llmVerifyWithDiagnostics({ subject: "Запрос", body: "AP025 5 шт.", fromEmail: "buyer@example.ru", analysis: syntheticAnalysis });
        assert.equal(calls, 1);
        assert.equal(meta.status, "ok");
        assert.equal(meta.attempts, 1);
        assert.equal(data.verdict, "pass");
        assert.equal(data.issues[0].message, "line1\nline2\tend");
    } finally {
        restoreEnv(saved);
    }
});

test("invalid verifier JSON is retried once and then fails without corrupting extraction", async () => {
    const saved = saveEnv();
    enableVerify();
    let calls = 0;
    globalThis.fetch = async () => {
        calls += 1;
        return jsonResponse("не JSON");
    };
    try {
        const result = syntheticAnalysis;
        const { data, meta } = await llmVerifyWithDiagnostics({ subject: "Запрос", body: "AP025 5 шт.", fromEmail: "buyer@example.ru", analysis: result });
        assert.equal(calls, 2);
        assert.equal(data, null);
        assert.equal(meta.status, "no_json");
        assert.equal(meta.failureReason, "no_json");
        assert.equal(meta.attempts, 2);
    } finally {
        restoreEnv(saved);
    }
});

test("verifier verdict/severity drives review; pass with only low issues stays ready", () => {
    const base = { verdict: "pass", confidence: 0.95, summary: "ok", issues: [], suggested_corrections: null };
    const pass = mergeLlmVerification({}, normalizeVerificationData(base), "k1", { model: "m", attempts: 1 });
    assert.equal(pass.llmVerification.requiresReview, false);
    assert.equal(pass.llmVerification.accepted, true);
    assert.equal(pass.llmVerification.finalDecision, "accepted");
    assert.equal(pass.llmVerification.verdict, "pass");

    const low = mergeLlmVerification({}, normalizeVerificationData({ ...base, issues: [{ code: "other", severity: "low", field: "other", message: "nit", evidence: "" }] }), "k1");
    assert.equal(low.llmVerification.requiresReview, false);

    const mediumEvenWithPassVerdict = mergeLlmVerification({}, normalizeVerificationData({ ...base, issues: [{ code: "wrong_quantity", severity: "medium", field: "quantity", message: "5 vs 10", evidence: "5 шт." }] }), "k1");
    assert.equal(mediumEvenWithPassVerdict.llmVerification.requiresReview, true);
    assert.equal(mediumEvenWithPassVerdict.llmVerification.highestSeverity, "medium");

    const verdictReview = mergeLlmVerification({}, normalizeVerificationData({ ...base, verdict: "needs_review" }), "k1");
    assert.equal(verdictReview.llmVerification.requiresReview, true);
    assert.equal(verdictReview.llmVerification.accepted, false);
    assert.equal(verdictReview.llmVerification.finalDecision, "review");

    assert.equal(normalizeVerificationData({ verdict: "unknown", issues: [] }), null);
    assert.equal(normalizeVerificationData({ verdict: "pass", issues: "bad" }).issues.length, 0);
});

test("verification failure is fail-open by default and fail-closed when configured", () => {
    const saved = saveEnv();
    try {
        delete process.env.LLM_VERIFY_FAIL_CLOSED;
        const open = recordLlmVerificationFailure({ llmExtraction: { processedAt: "x" } }, { status: "network_error", failureReason: "network_error", attempts: 2 });
        assert.equal(open.llmVerification.processedAt, null);
        assert.equal(open.llmVerification.requiresReview, false);
        assert.equal(open.llmVerification.failure.failureReason, "network_error");
        process.env.LLM_VERIFY_FAIL_CLOSED = "true";
        const closed = recordLlmVerificationFailure({}, { status: "timeout", failureReason: "timeout", attempts: 2 });
        assert.equal(closed.llmVerification.requiresReview, true);
    } finally {
        restoreEnv(saved);
    }
});

test("analyzeEmailAsync runs extraction first and output verification second, flagging llm_verification", async () => {
    const saved = saveEnv();
    try {
        process.env.AI_ENABLED = "false";
        process.env.LLM_EXTRACT_ENABLED = "true";
        process.env.LLM_EXTRACT_API_KEY = "test-key";
        process.env.LLM_EXTRACT_BASE_URL = "https://api.deepseek.com";
        process.env.LLM_EXTRACT_MODEL = "deepseek-flash";
        process.env.LLM_VERIFY_ENABLED = "true";
        process.env.LLM_VERIFY_API_KEY = "test-key";
        process.env.LLM_VERIFY_BASE_URL = "https://api.deepseek.com";
        process.env.LLM_VERIFY_MODEL = "deepseek-flash";
        const calls = [];
        globalThis.fetch = async (_url, options) => {
            const body = JSON.parse(options.body);
            const sys = body.messages?.[0]?.content || "";
            calls.push(sys.includes("финальный LLM-приёмщик") ? "verify" : "extract");
            if (sys.includes("финальный LLM-приёмщик")) {
                return jsonResponse(JSON.stringify({
                    verdict: "needs_review", confidence: 0.8, summary: "Проверить бренд",
                    issues: [{ code: "wrong_brand", severity: "high", field: "brand", article: "AP025", message: "Бренд не подтверждён письмом", evidence: "AP025 — 5 шт." }]
                }));
            }
            return jsonResponse(JSON.stringify({
                articles: [{ code: "AP025", brand: "Buhler", description: "Насос AP025", quantity: 5, unit: "шт" }],
                brands: ["Buhler"], sender_name: "Иван Петров", sender_email: "buyer@example.ru",
                sender_phone: "+7 (495) 111-22-33", company_name: "ООО Тест", inn: "7704784450",
                kpp: null, ogrn: null, request_type: "quotation", is_urgent: false,
                missing_for_processing: [], detection_gaps: []
            }));
        };
        const result = await analyzeEmailAsync(project, {
            messageKey: "verify-integration",
            fromEmail: "buyer@example.ru",
            subject: "Запрос КП",
            body: "Прошу выставить КП на насос AP025 — 5 шт.\n\nС уважением,\nИван Петров\nООО Тест\nИНН 7704784450\nТел. +7 (495) 111-22-33"
        });
        assert.deepEqual(calls, ["extract", "verify"]);
        assert.equal(result.llmExtraction.processedAt != null, true);
        assert.equal(result.llmVerification.verdict, "needs_review");
        assert.equal(result.llmVerification.requiresReview, true);
        assert.equal(result.llmVerification.issueCount, 1);
        assert.equal(result.intakeFlow.requiresReview, true);
        assert.ok(result.intakeFlow.flags.includes("llm_verification"));
        assert.equal(resolvePipelineStatus(null, result), "review");
    } finally {
        restoreEnv(saved);
    }
});

test("analyzeEmailAsync repairs verifier findings and requires a fresh pass before accepting", async () => {
    const saved = saveEnv();
    try {
        process.env.AI_ENABLED = "false";
        process.env.LLM_EXTRACT_ENABLED = "true";
        process.env.LLM_EXTRACT_API_KEY = "test-key";
        process.env.LLM_EXTRACT_BASE_URL = "https://api.deepseek.com";
        process.env.LLM_EXTRACT_MODEL = "deepseek-flash";
        process.env.LLM_VERIFY_ENABLED = "true";
        process.env.LLM_VERIFY_API_KEY = "test-key";
        process.env.LLM_VERIFY_BASE_URL = "https://api.deepseek.com";
        process.env.LLM_VERIFY_MODEL = "deepseek-flash";
        process.env.LLM_REPAIR_ENABLED = "true";
        const calls = [];
        let verifyCalls = 0;
        globalThis.fetch = async (_url, options) => {
            const body = JSON.parse(options.body);
            const sys = body.messages?.[0]?.content || "";
            const isVerify = sys.includes("финальный LLM-приёмщик");
            calls.push(isVerify ? "verify" : "extract");
            if (!isVerify) {
                return jsonResponse(JSON.stringify({
                    articles: [{ code: "AP025", brand: "ABB", description: "Насос AP025", quantity: 10, unit: "шт" }],
                    brands: ["ABB"], sender_name: "Иван Петров", sender_email: "buyer@example.ru",
                    sender_phone: "+7 (495) 111-22-33", company_name: "ООО Тест", inn: "7704784450",
                    kpp: null, ogrn: null, request_type: "quotation", is_urgent: false,
                    missing_for_processing: [], detection_gaps: []
                }));
            }
            verifyCalls += 1;
            if (verifyCalls === 1) {
                return jsonResponse(JSON.stringify({
                    verdict: "needs_review", confidence: 0.9, summary: "Количество 10 вместо 5",
                    issues: [{ code: "wrong_quantity", severity: "high", field: "quantity", article: "AP025", message: "В письме 5 шт., в результате 10", evidence: "AP025 — 5 шт." }],
                    suggested_corrections: {
                        request_type: "quotation", is_urgent: false,
                        sender: { company_name: "ООО Тест", inn: "7704784450", kpp: null, phone: "+7 (495) 111-22-33", name: "Иван Петров" },
                        articles: [{ code: "AP025", brand: "ABB", description: "Насос AP025", quantity: 5, unit: "шт" }],
                        brands: ["ABB"]
                    }
                }));
            }
            return jsonResponse(JSON.stringify({ verdict: "pass", confidence: 0.95, summary: "После исправления: 5 шт., позиция подтверждена.", issues: [] }));
        };
        const result = await analyzeEmailAsync(project, {
            messageKey: "repair-integration",
            fromEmail: "buyer@example.ru",
            subject: "Запрос КП",
            body: "Прошу выставить КП на насос AP025 — 5 шт.\n\nС уважением,\nИван Петров\nООО Тест\nИНН 7704784450\nТел. +7 (495) 111-22-33"
        });
        assert.deepEqual(calls, ["extract", "verify", "verify"]);
        assert.equal(result.llmVerification.verdict, "pass");
        assert.equal(result.llmVerification.accepted, true);
        assert.equal(result.llmVerification.requiresReview, false);
        assert.equal(result.llmVerification.repair.attempted, true);
        assert.equal(result.llmVerification.repair.originalVerdict, "needs_review");
        assert.equal(result.llmVerification.repair.recovered, true);
        assert.equal(result.lead.lineItems[0].quantity, 5);
        assert.equal(result.lead.lineItems[0].brand, "ABB");
        assert.equal(resolvePipelineStatus(null, result), "ready_for_crm");
    } finally {
        restoreEnv(saved);
    }
});
