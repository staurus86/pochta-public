/**
 * Deterministic application of the verifier's structured corrections.
 *
 * The final LLM is a critic: it already returns suggested_corrections for the
 * sender, articles, brands and request type. Applying those suggestions is
 * cheap (no extra extraction call), but it is only a repair attempt: the
 * orchestrator MUST re-run deterministic post-processing and final
 * verification before accepting the repaired result.
 */

export function isLlmRepairEnabled() {
    return String(process.env.LLM_REPAIR_ENABLED || "").toLowerCase() === "true";
}

function asNullableString(value) {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const s = String(value).trim();
    return s ? s : null;
}

function setIfChanged(obj, key, value, changed, label) {
    if (value === undefined) return;
    if (obj[key] !== value) {
        changed.push(label || key);
        obj[key] = value;
    }
}

function phoneChannel(phone) {
    const digits = String(phone || "").replace(/\D/g, "");
    // +7 (999) ... / 8 999 ...: 11 digits, second digit 9 -> mobile.
    if (digits.length === 11 && (digits[0] === "7" || digits[0] === "8") && digits[1] === "9") return "mobile";
    return "city";
}

function applySenderCorrections(sender, correction, changed) {
    if (!correction || typeof correction !== "object" || Array.isArray(correction)) return;
    if (!sender.sources) sender.sources = {};
    const mark = (field) => { sender.sources[field] = "llm_verifier_repair"; };

    if (Object.prototype.hasOwnProperty.call(correction, "company_name")) {
        const value = asNullableString(correction.company_name);
        if (value !== undefined) {
            setIfChanged(sender, "companyName", value, changed, "sender.companyName");
            mark("company");
        }
    }
    if (Object.prototype.hasOwnProperty.call(correction, "inn")) {
        const value = asNullableString(correction.inn);
        if (value !== undefined) {
            setIfChanged(sender, "inn", value, changed, "sender.inn");
            mark("inn");
        }
    }
    if (Object.prototype.hasOwnProperty.call(correction, "kpp")) {
        const value = asNullableString(correction.kpp);
        if (value !== undefined) {
            setIfChanged(sender, "kpp", value, changed, "sender.kpp");
            mark("kpp");
        }
    }
    if (Object.prototype.hasOwnProperty.call(correction, "phone")) {
        const value = asNullableString(correction.phone);
        if (value !== undefined) {
            const oldPhone = sender.mobilePhone ?? sender.cityPhone ?? null;
            if (oldPhone !== value) {
                changed.push("sender.phone");
                sender.mobilePhone = null;
                sender.cityPhone = null;
                if (value) {
                    if (phoneChannel(value) === "mobile") sender.mobilePhone = value;
                    else sender.cityPhone = value;
                }
            }
            mark("phone");
        }
    }
    if (Object.prototype.hasOwnProperty.call(correction, "name")) {
        const value = asNullableString(correction.name);
        if (value !== undefined) {
            const oldFullName = sender.fullName;
            setIfChanged(sender, "fullName", value, changed, "sender.fullName");
            if (oldFullName !== value) {
                if (sender.firstName != null) changed.push("sender.firstName");
                if (sender.lastName != null) changed.push("sender.lastName");
                if (sender.patronymic != null) changed.push("sender.patronymic");
                sender.firstName = null;
                sender.lastName = null;
                sender.patronymic = null;
            }
            mark("name");
        }
    }
}

function normalizeSuggestedArticle(item) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const codeRaw = item.code ?? item.article ?? null;
    const code = codeRaw == null ? null : String(codeRaw).trim();
    const descriptionRaw = item.description ?? item.descriptionRu ?? item.name ?? null;
    const description = descriptionRaw == null ? null : String(descriptionRaw).trim() || null;
    if (!code && !description) return null;
    const qtyRaw = item.quantity;
    const qty = qtyRaw === null || qtyRaw === undefined || qtyRaw === "" ? null : Number(qtyRaw);
    return {
        article: code || null,
        brand: item.brand == null ? null : String(item.brand).trim() || null,
        descriptionRu: description,
        description,
        quantity: Number.isFinite(qty) ? qty : null,
        unit: item.unit == null ? "шт" : String(item.unit).trim() || "шт",
        source: "llm_verifier_repair"
    };
}

function dedupeArticles(items) {
    const out = [];
    const seen = new Set();
    for (const item of items) {
        const key = item.article
            ? `a:${String(item.article).trim().toLowerCase()}`
            : `d:${String(item.description || "").trim().toLowerCase().replace(/\s+/g, " ")}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
    }
    return out;
}

/**
 * Apply the verifier's suggested_corrections to an analysis in place.
 * Returns { applied, changed, reason }. If nothing material changed, applied
 * is false and the caller should keep the original review verdict.
 */
export function applyVerifierSuggestedCorrections(analysis, verification = null) {
    if (!analysis || typeof analysis !== "object") return { applied: false, changed: [], reason: "no_analysis" };
    const corrections = verification?.suggestedCorrections ?? analysis.llmVerification?.suggestedCorrections ?? null;
    if (!corrections || typeof corrections !== "object" || Array.isArray(corrections)) {
        return { applied: false, changed: [], reason: "no_suggested_corrections" };
    }
    const changed = [];
    const lead = analysis.lead || (analysis.lead = {});
    const llm = analysis.llmExtraction || (analysis.llmExtraction = {});
    const sender = analysis.sender || (analysis.sender = {});

    applySenderCorrections(sender, corrections.sender, changed);

    if (Object.prototype.hasOwnProperty.call(corrections, "request_type")) {
        const value = asNullableString(corrections.request_type);
        if (value !== undefined && value !== null) {
            setIfChanged(lead, "requestType", value, changed, "request_type");
            setIfChanged(llm, "requestType", value, changed, "llmExtraction.requestType");
        }
    }
    if (Object.prototype.hasOwnProperty.call(corrections, "is_urgent") && typeof corrections.is_urgent === "boolean") {
        setIfChanged(llm, "isUrgent", corrections.is_urgent, changed, "is_urgent");
    }

    if (Array.isArray(corrections.articles)) {
        const original = Array.isArray(lead.lineItems) ? lead.lineItems : [];
        const cleaned = dedupeArticles(corrections.articles.map(normalizeSuggestedArticle).filter(Boolean));
        // Never wipe existing positions with an empty/missing correction unless
        // the original result also had none. An empty correction is not evidence
        // that the request has no products.
        if (cleaned.length > 0 || original.length === 0) {
            const beforeArticles = Array.isArray(lead.articles) ? lead.articles : [];
            const newArticles = cleaned.map((item) => item.article).filter(Boolean);
            const beforeKey = JSON.stringify(original.map((item) => [item.article, item.brand, item.descriptionRu ?? item.description ?? item.name ?? null, item.quantity, item.unit]));
            const afterKey = JSON.stringify(cleaned.map((item) => [item.article, item.brand, item.descriptionRu ?? item.description ?? item.name ?? null, item.quantity, item.unit]));
            if (beforeKey !== afterKey) changed.push("articles");
            lead.lineItems = cleaned;
            lead.articles = newArticles;
            lead.totalPositions = cleaned.length;
            lead.positions = cleaned.length;
            if (JSON.stringify(beforeArticles) !== JSON.stringify(newArticles)) changed.push("lead.articles");
            // These collectors are stale mirrors of the old extraction; leaving
            // them behind can repopulate emailSchema after lead.lineItems changes.
            for (const key of ["productNames", "productLineItems", "productNamesClean", "productNamesRejected", "nomenclatureMatches", "attachmentHints"]) {
                if (Array.isArray(lead[key]) && lead[key].length > 0) {
                    changed.push(`lead.${key}`);
                    lead[key] = [];
                }
            }
            if (lead.productNamePrimary != null) {
                changed.push("lead.productNamePrimary");
                lead.productNamePrimary = null;
            }
        } else {
            changed.push("articles.skipped_empty_correction");
        }
    }

    if (Array.isArray(corrections.brands)) {
        const brands = [...new Set(corrections.brands.map((b) => String(b ?? "").trim()).filter(Boolean))];
        const before = JSON.stringify(analysis.detectedBrands || []);
        if (before !== JSON.stringify(brands)) changed.push("brands");
        analysis.detectedBrands = brands;
        lead.detectedBrands = brands;
        if (analysis.classification && typeof analysis.classification === "object") {
            analysis.classification.detectedBrands = brands;
        }
    }

    const material = changed.filter((x) => !x.endsWith(".skipped_empty_correction"));
    if (material.length === 0) return { applied: false, changed, reason: "no_effective_changes" };
    return { applied: true, changed: [...new Set(changed)], reason: "applied" };
}
