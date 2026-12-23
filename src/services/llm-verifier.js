/**
 * Final LLM pass: independent acceptance/audit of the result after the first
 * LLM extraction + deterministic detection recheck (sanitizers, diagnostics,
 * qualityGate).
 *
 * Checks whether the final fields are supported by the original email and
 * attachments and returns a final verdict + structured issues. It does not
 * silently rewrite the extraction: a medium/high issue or a non-pass verdict
 * puts the message into review via analysis.llmVerification.requiresReview.
 * Messages classified as spam by the first LLM never reach this pass.
 *
 * Env vars (fall back to LLM_EXTRACT_* for key/base URL/model/timeout):
 *   LLM_VERIFY_ENABLED=true        — enable the verification pass
 *   LLM_VERIFY_MODEL=...           — default: same as LLM_EXTRACT_MODEL
 *   LLM_VERIFY_BASE_URL=...        — default: same as LLM_EXTRACT_BASE_URL
 *   LLM_VERIFY_API_KEY=...         — default: same as LLM_EXTRACT_API_KEY
 *   LLM_VERIFY_TIMEOUT_MS=45000
 *   LLM_VERIFY_SCOPE=all|ready_candidates — default: all
 *   LLM_VERIFY_FAIL_CLOSED=false   — true sends to review when verification fails
 */

function cfg() {
    const deepseek = "https://api.deepseek.com/v1";
    return {
        enabled: process.env.LLM_VERIFY_ENABLED === "true",
        apiKey: process.env.LLM_VERIFY_API_KEY || process.env.LLM_EXTRACT_API_KEY || "",
        baseUrl: process.env.LLM_VERIFY_BASE_URL || process.env.LLM_EXTRACT_BASE_URL || deepseek,
        model: process.env.LLM_VERIFY_MODEL || process.env.LLM_EXTRACT_MODEL || "gpt-4o-mini",
        timeoutMs: Number(process.env.LLM_VERIFY_TIMEOUT_MS || process.env.LLM_EXTRACT_TIMEOUT_MS || 45000),
        maxTokens: Number(process.env.LLM_VERIFY_MAX_TOKENS || 4096),
        scope: String(process.env.LLM_VERIFY_SCOPE || "all").trim().toLowerCase(),
        failClosed: process.env.LLM_VERIFY_FAIL_CLOSED === "true"
    };
}

export function isLlmVerifyEnabled() {
    const c = cfg();
    return c.enabled && c.apiKey.length > 0;
}

export function getLlmVerifyConfig() {
    const c = cfg();
    return {
        enabled: c.enabled && c.apiKey.length > 0,
        model: c.model,
        baseUrl: c.baseUrl,
        scope: c.scope,
        failClosed: c.failClosed
    };
}

function isDeepSeekEndpoint(baseUrl) {
    try {
        return new URL(baseUrl).hostname.toLowerCase().endsWith("deepseek.com");
    } catch {
        return false;
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function llmUsageMeta(usage = {}) {
    return {
        promptTokens: usage.prompt_tokens ?? null,
        completionTokens: usage.completion_tokens ?? null,
        totalTokens: usage.total_tokens ?? null,
        reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? null
    };
}

const VERIFY_SYSTEM_PROMPT = `Ты — финальный LLM-приёмщик результата (второй LLM) для B2B-дистрибьютора промышленного оборудования. Ты работаешь после первого LLM (он сделал повторную проверку спама и первичное извлечение) и после детерминированного пайплайна перепроверки всей детекции (sanitizers, диагностика, qualityGate). Твоя задача — независимо сверить финальный JSON с исходным письмом и вложениями и принять финальное решение: pass — результат подтверждён и принимается; needs_review — есть существенные сомнения и нужна проверка человеком; reject — результат в целом не соответствует источнику. Не доверяй результату на слово: каждая позиция, количество, бренд, реквизит и тип запроса должны подтверждаться исходным текстом.

ЗАДАЧА:
1) Сверь каждую позицию articles[] с исходным письмом: артикул/код, бренд, описание, количество, единицу. Отмечай выдуманные или искажённые позиции, которой нет в источнике, и явные несоответствия количества/бренда.
2) Сверь отправителя: ФИО, компания, ИНН, КПП, телефон, email. Компания-получатель и бренд товара — разные сущности; не принимай бренд за компанию клиента.
3) Сверь classification, request_type, is_urgent, missing_for_processing. Автоответ/рассылка/поставщик не должны становиться клиентским запросом КП.
4) Проверь, не пропущены ли очевидные позиции или реквизиты, которые первый LLM не извлёк. Не требуй выдумывать отсутствующие данные.
5) Не придирайся к стилю и не создавай issue без материальной ошибки. Будь независимым, но точным.

ВЕРНИ ТОЛЬКО ВАЛИДНЫЙ JSON БЕЗ MARKDOWN:
{
  "verdict": "pass | needs_review | reject",
  "confidence": 0.0,
  "summary": "кратко до 240 символов",
  "issues": [
    {
      "code": "fabricated_article | wrong_article | wrong_quantity | wrong_brand | wrong_company | wrong_inn | wrong_phone | wrong_name | wrong_request_type | misclassified | missed_article | unsupported_brand | other",
      "severity": "low | medium | high",
      "field": "article | quantity | unit | brand | company | inn | kpp | name | phone | classification | request_type | is_urgent | other",
      "article": "код позиции или null",
      "message": "что именно не так, до 240 символов",
      "evidence": "точная цитата из исходного письма/вложения до 160 символов, либо пустая строка"
    }
  ],
  "suggested_corrections": {
    "request_type": "quotation|order|info_request|complaint|vendor_offer|other или null",
    "is_urgent": true | false | null,
    "sender": {"company_name": "или null", "inn": "или null", "kpp": "или null", "phone": "или null", "name": "или null"},
    "articles": [{"code": "строка", "brand": "или null", "description": "или null", "quantity": 0, "unit": "или null"}] | null,
    "brands": ["..."] | null
  }
}
ПРАВИЛА:
- verdict="pass" только если нет medium/high issues; low issues допустимы.
- verdict="needs_review" при любом medium/high сомнении; verdict="reject" если результат в целом не соответствует источнику.
- severity="high": выдуманные позиции/бренды/компания/реквизиты, подмена смысла запроса; "medium": существенное несоответствие количества/артикула/типа; "low": второстепенная неточность.
- issues: максимум 20 действительно значимых; не дублируй одну проблему по разным статьям, если это одна системная ошибка.
- evidence должна быть дословной цитатой из письма или вложения; если подтверждения нет — пустая строка.
- Если в исходном тексте есть пометка «обрезан», не называй позицию выдуманной только потому, что её не видно в показанном фрагменте: она могла быть извлечена из невидимой части. Отмечай такое только при явном противоречии видимой части.
- suggested_corrections заполняй только если исправление очевидно из источника; иначе null/пустые поля. Не придумывай значения.
- Первый и последний символ ответа — { и }.`;

function buildVerificationUserPrompt(emailContent, snapshot) {
    return `ИСХОДНОЕ ПИСЬМО:
---
${emailContent}
---

ПРОВЕРЯЕМЫЙ РЕЗУЛЬТАТ (итог первого LLM + правил):
${JSON.stringify(snapshot, null, 2)}

Проверь результат по исходному письму и верни JSON по заданной схеме.`;
}

function buildEmailContent({ subject, body, fromEmail, attachmentText = "" }) {
    // The final verifier must see the same evidence the first LLM/rules saw.
    // The extraction prompt uses short slices (body 3500 / attachments 1500),
    // but a full structured result may include positions extracted by rules
    // from the rest of a long attachment. Truncating the verifier context to
    // the extraction slice makes valid positions look fabricated.
    const bodyText = String(body || "");
    const attachmentSource = String(attachmentText || "");
    const bodyLimit = Math.max(1000, Number(process.env.LLM_VERIFY_BODY_CHARS || 12000));
    const attachmentLimit = Math.max(1000, Number(process.env.LLM_VERIFY_ATTACHMENT_CHARS || 18000));
    const bodyPart = bodyText.length > bodyLimit
        ? `${bodyText.slice(0, bodyLimit)}\n[Текст письма обрезан: показано ${bodyLimit} из ${bodyText.length} символов]`
        : bodyText;
    const attachmentPart = attachmentSource
        ? `\n[Текст из вложений]:\n${attachmentSource.length > attachmentLimit
            ? `${attachmentSource.slice(0, attachmentLimit)}\n[Текст вложений обрезан: показано ${attachmentLimit} из ${attachmentSource.length} символов]`
            : attachmentSource}`
        : "";
    return [
        `От: ${fromEmail}`,
        `Тема: ${subject}`,
        "",
        bodyPart,
        attachmentPart
    ].filter(Boolean).join("\n");
}

export function buildVerificationSnapshot(analysis) {
    const lead = analysis?.lead || {};
    const sender = analysis?.sender || {};
    const items = (Array.isArray(lead.lineItems) ? lead.lineItems : []).slice(0, 100).map((item) => ({
        article: item.article ?? null,
        brand: item.brand ?? null,
        description: item.descriptionRu ?? item.description ?? item.name ?? null,
        quantity: item.quantity ?? null,
        unit: item.unit ?? null,
        source: item.source ?? null
    }));
    const totalItems = Array.isArray(lead.lineItems) ? lead.lineItems.length : 0;
    return {
        classification: analysis?.classification?.label ?? null,
        request_type: analysis?.llmExtraction?.requestType ?? lead.requestType ?? null,
        is_urgent: Boolean(analysis?.llmExtraction?.isUrgent),
        sender: {
            name: sender.fullName ?? null,
            first_name: sender.firstName ?? null,
            last_name: sender.lastName ?? null,
            company: sender.companyName ?? null,
            inn: sender.inn ?? null,
            kpp: sender.kpp ?? null,
            phone: sender.mobilePhone ?? sender.cityPhone ?? null,
            email: sender.email ?? null
        },
        articles: items,
        articles_total: totalItems,
        articles_truncated: Math.max(0, totalItems - items.length),
        brands: (Array.isArray(analysis?.detectedBrands) ? analysis.detectedBrands : []).slice(0, 80),
        missing_for_processing: analysis?.llmExtraction?.missingForProcessing ?? [],
        quality_gate: {
            ok: analysis?.qualityGate?.ok ?? null,
            errors: analysis?.qualityGate?.errors ?? [],
            warnings: analysis?.qualityGate?.warnings ?? []
        },
        recognition: {
            risk: lead.recognitionDiagnostics?.riskLevel ?? null,
            completeness: lead.recognitionDiagnostics?.completenessScore ?? null,
            conflict_count: (lead.recognitionDiagnostics?.conflicts || []).length
        }
    };
}

function escapeRawControlCharsInJsonStrings(text) {
    // LLMs sometimes emit literal newlines/tabs inside JSON string values
    // (e.g. in evidence quotes), which makes JSON.parse fail. Escape only raw
    // control characters that occur inside quoted strings; structural JSON
    // whitespace outside strings remains untouched.
    let out = "";
    let inString = false;
    let escaped = false;
    for (const ch of String(text || "")) {
        if (!inString) {
            if (ch === '"') inString = true;
            out += ch;
            continue;
        }
        if (escaped) {
            out += ch;
            escaped = false;
            continue;
        }
        if (ch === "\\") {
            out += ch;
            escaped = true;
            continue;
        }
        if (ch === '"') {
            out += ch;
            inString = false;
            continue;
        }
        const code = ch.charCodeAt(0);
        out += code < 0x20 ? `\\u${code.toString(16).padStart(4, "0")}` : ch;
    }
    return out;
}

async function requestVerification({ subject, body, fromEmail, attachmentText = "", analysis }) {
    const c = cfg();
    const meta = {
        status: "not_called",
        failureReason: null,
        finishReason: null,
        httpStatus: null,
        attempts: 0,
        model: c.model,
        usage: null
    };
    if (!isLlmVerifyEnabled()) {
        return { data: null, meta: { ...meta, status: "disabled", failureReason: "disabled" } };
    }
    const emailContent = buildEmailContent({ subject, body, fromEmail, attachmentText });
    const snapshot = buildVerificationSnapshot(analysis);
    const maxTokens = Math.max(400, c.maxTokens);

    for (let attempt = 1; attempt <= 2; attempt++) {
        meta.attempts = attempt;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), c.timeoutMs);
        try {
            const response = await fetch(`${c.baseUrl}/chat/completions`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${c.apiKey}`
                },
                body: JSON.stringify({
                    model: c.model,
                    max_tokens: maxTokens,
                    temperature: 0,
                    ...(isDeepSeekEndpoint(c.baseUrl) ? { thinking: { type: "disabled" } } : {}),
                    messages: [
                        { role: "system", content: VERIFY_SYSTEM_PROMPT },
                        { role: "user", content: buildVerificationUserPrompt(emailContent, snapshot) }
                    ]
                }),
                signal: controller.signal
            });
            meta.httpStatus = response.status;
            if (!response.ok) {
                const errorText = await response.text().catch(() => "");
                meta.status = "http_error";
                meta.failureReason = `http_${response.status}`;
                console.warn(`LLM verification HTTP ${response.status}: ${errorText.slice(0, 200)}`);
                if (attempt < 2 && (response.status === 429 || response.status >= 500)) {
                    await sleep(300);
                    continue;
                }
                return { data: null, meta };
            }
            let payload;
            try {
                payload = await response.json();
            } catch {
                meta.status = "invalid_response";
                meta.failureReason = "invalid_response_json";
                if (attempt < 2) { await sleep(250); continue; }
                return { data: null, meta };
            }
            const choice = payload.choices?.[0] || {};
            const text = String(choice.message?.content || "");
            meta.finishReason = choice.finish_reason || null;
            meta.usage = llmUsageMeta(payload.usage || {});
            if (choice.finish_reason === "length") {
                meta.status = "truncated";
                meta.failureReason = "finish_reason_length";
                console.warn(`LLM verification: finish_reason=length (attempt ${attempt})`);
                if (attempt < 2) { await sleep(250); continue; }
                return { data: null, meta };
            }
            if (!text.trim()) {
                meta.status = "empty_response";
                meta.failureReason = "empty_content";
                if (attempt < 2) { await sleep(250); continue; }
                return { data: null, meta };
            }
            const jsonMatch = text.match(/\{[\s\S]*\}/);
            if (!jsonMatch) {
                meta.status = "no_json";
                meta.failureReason = "no_json";
                if (attempt < 2) { await sleep(250); continue; }
                return { data: null, meta };
            }
            let parsed;
            try {
                parsed = JSON.parse(jsonMatch[0]);
            } catch (error) {
                try {
                    parsed = JSON.parse(escapeRawControlCharsInJsonStrings(jsonMatch[0]));
                } catch (repairError) {
                    meta.status = "invalid_json";
                    meta.failureReason = "invalid_json";
                    meta.parseError = String(repairError.message || error.message || "").slice(0, 200);
                    if (attempt < 2) { await sleep(250); continue; }
                    return { data: null, meta };
                }
            }
            const normalized = normalizeVerificationData(parsed);
            if (!normalized) {
                meta.status = "invalid_schema";
                meta.failureReason = "invalid_verification_schema";
                if (attempt < 2) { await sleep(250); continue; }
                return { data: null, meta };
            }
            meta.status = "ok";
            meta.failureReason = null;
            return { data: normalized, meta };
        } catch (error) {
            if (error.name === "AbortError") {
                meta.status = "timeout";
                meta.failureReason = "timeout";
            } else {
                meta.status = "network_error";
                meta.failureReason = "network_error";
                meta.error = String(error.message || "").slice(0, 200);
            }
            if (attempt < 2) { await sleep(250); continue; }
            return { data: null, meta };
        } finally {
            clearTimeout(timeout);
        }
    }
    return { data: null, meta };
}

const VERDICTS = new Set(["pass", "needs_review", "reject"]);
const SEVERITIES = new Set(["low", "medium", "high"]);

function cleanIssue(issue) {
    if (!issue || typeof issue !== "object") return null;
    const severity = String(issue.severity || "medium").toLowerCase();
    return {
        code: String(issue.code || "other").trim().slice(0, 80) || "other",
        severity: SEVERITIES.has(severity) ? severity : "medium",
        field: issue.field != null ? String(issue.field).slice(0, 60) : null,
        article: issue.article != null ? String(issue.article).slice(0, 160) : null,
        message: String(issue.message || "").trim().slice(0, 500),
        evidence: String(issue.evidence || "").trim().slice(0, 300)
    };
}

export function normalizeVerificationData(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const verdict = String(data.verdict || "").toLowerCase();
    if (!VERDICTS.has(verdict)) return null;
    const confidenceRaw = Number(data.confidence);
    const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : null;
    const rawIssues = Array.isArray(data.issues) ? data.issues : [];
    const issues = rawIssues.slice(0, 20).map(cleanIssue).filter(Boolean);
    let suggestedCorrections = null;
    if (data.suggested_corrections && typeof data.suggested_corrections === "object" && !Array.isArray(data.suggested_corrections)) {
        try {
            const serialized = JSON.stringify(data.suggested_corrections);
            if (serialized.length <= 12000) suggestedCorrections = JSON.parse(serialized);
        } catch {
            suggestedCorrections = null;
        }
    }
    return {
        verdict,
        confidence,
        summary: String(data.summary || "").trim().slice(0, 500),
        issues,
        suggested_corrections: suggestedCorrections
    };
}

export async function llmVerifyWithDiagnostics(params) {
    return requestVerification(params);
}

export function mergeLlmVerification(result, verificationData, messageKey = "", meta = null) {
    if (!result || !verificationData) return result;
    const c = cfg();
    const issues = Array.isArray(verificationData.issues) ? verificationData.issues : [];
    const highestSeverity = issues.some((i) => i.severity === "high")
        ? "high"
        : issues.some((i) => i.severity === "medium")
            ? "medium"
            : issues.some((i) => i.severity === "low") ? "low" : null;
    const requiresReview = verificationData.verdict !== "pass" || highestSeverity === "high" || highestSeverity === "medium";
    result.llmVerification = {
        processedAt: new Date().toISOString(),
        model: meta?.model || c.model,
        scope: c.scope,
        verdict: verificationData.verdict,
        accepted: !requiresReview,
        finalDecision: requiresReview ? "review" : "accepted",
        confidence: verificationData.confidence,
        summary: verificationData.summary,
        issues,
        issueCount: issues.length,
        highestSeverity,
        requiresReview,
        suggestedCorrections: verificationData.suggested_corrections ?? null,
        finishReason: meta?.finishReason ?? null,
        attempts: meta?.attempts ?? null,
        usage: meta?.usage ?? null,
        failureReason: null,
        messageKey
    };
    return result;
}

export function recordLlmVerificationFailure(result, meta = null) {
    if (!result) return result;
    const c = cfg();
    const prior = result.llmVerification || {};
    result.llmVerification = {
        ...prior,
        processedAt: null,
        model: meta?.model || c.model,
        scope: c.scope,
        failureReason: meta?.failureReason || "unknown",
        requiresReview: prior.requiresReview === true || c.failClosed,
        failure: {
            status: meta?.status || "unknown",
            failureReason: meta?.failureReason || "unknown",
            finishReason: meta?.finishReason || null,
            httpStatus: meta?.httpStatus || null,
            attempts: meta?.attempts || 0,
            usage: meta?.usage || null,
            error: meta?.error || null,
            parseError: meta?.parseError || null,
            at: new Date().toISOString()
        }
    };
    return result;
}
