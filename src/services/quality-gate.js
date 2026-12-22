/**
 * Quality gate — runs before assigning pipeline status "ready_for_crm".
 *
 * Returns { ok, errors[], warnings[] }:
 *   - errors: block ready_for_crm (send to review instead)
 *   - warnings: informational, do not block
 *
 * Business rules (from TZ 2026-04-19):
 *   1. Для quotation/order — обязателен контакт (ФИО или company или phone) И товар (article, brand или lineItem)
 *   2. ИНН должен быть либо валидным (digit-only 9/10/12), либо отсутствовать (не строкой-мусором)
 *   3. Если компания присутствует, она должна пройти sanitizer (no <>/mailto/url)
 *   4. Низкая confidence (<0.5) при пустых реквизитах → block
 */

const VALID_INN_RE = /^\d{9}$|^\d{10}$|^\d{12}$/;
const DIRTY_COMPANY_RE = /[<>]|mailto:|https?:\/\//i;

// Hard FIO gate. A ready-for-CRM lead must have a human-looking contact name;
// placeholders, URLs, mojibake, company/team names and single-name salutations
// are sent to review. `fio_not_person` covers empty/placeholder/non-person values;
// `incomplete_fio` covers a plausible full name without first+last.
const FIO_PLACEHOLDER_RE = /^(?:не\s*определен[оа]?|неизвестн[оа]?|не\s*указан[оа]?|нет\s*данных|n\/?a|—|-)$/iu;
const FIO_URL_RE = /https?:\/\/|www\.|mailto:/iu;
const FIO_BAD_CHARS_RE = /[?<>@{}[\]|\\^_=+*#№\d]/u;
const FIO_COMPANY_WORD_RE = /(?:^|[^A-Za-zА-Яа-яЁё])(?:ооо|оао|пао|зао|ип|тоо|ао|нпо|нпп|фгуп|муп|гуп|гк|компания|организация|коллектив|отдел|управление|служба|группа|групп|company|team|sales|support|mail|android|cpanel)(?![A-Za-zА-Яа-яЁё])/iu;
const FIO_TOKEN_RE = /^[A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё'’.-]{1,40}$/u;

function looksLikePersonNameToken(token) {
    const t = String(token || "").trim();
    return Boolean(t) && FIO_TOKEN_RE.test(t) && !FIO_PLACEHOLDER_RE.test(t) && !FIO_COMPANY_WORD_RE.test(t);
}

function auditFio(sender = {}) {
    const full = String(sender.fullName || "").trim();
    if (!full || FIO_PLACEHOLDER_RE.test(full) || FIO_URL_RE.test(full) || FIO_BAD_CHARS_RE.test(full) || FIO_COMPANY_WORD_RE.test(full)) {
        return { ok: false, code: "fio_not_person" };
    }
    const parts = full.split(/\s+/).filter(Boolean);
    if (parts.length === 1) {
        return { ok: false, code: looksLikePersonNameToken(parts[0]) ? "incomplete_fio" : "fio_not_person" };
    }
    if (parts.length > 5 || !parts.every(looksLikePersonNameToken)) {
        return { ok: false, code: "fio_not_person" };
    }
    // AttachEmailSchema normally populates firstName/lastName. If a caller invokes
    // the gate before that step, derive the two name parts from a two-token fullName.
    let first = String(sender.firstName || "").trim();
    let last = String(sender.lastName || "").trim();
    if ((!first || !last) && parts.length >= 2) {
        last = last || parts[0];
        first = first || parts[1];
    }
    if (!looksLikePersonNameToken(first) || !looksLikePersonNameToken(last)) {
        return { ok: false, code: "incomplete_fio" };
    }
    if (first.toLowerCase() === last.toLowerCase()) {
        return { ok: false, code: "fio_not_person" };
    }
    return { ok: true, code: null };
}

function duplicateArticleCodes(lineItems = []) {
    const seen = new Set();
    const duplicates = new Set();
    for (const item of Array.isArray(lineItems) ? lineItems : []) {
        const raw = String(item?.article || "").trim();
        if (!raw || /^DESC:/i.test(raw)) continue;
        const code = raw.toUpperCase();
        if (seen.has(code)) duplicates.add(code);
        seen.add(code);
    }
    return [...duplicates];
}

/**
 * @param {object} analysis
 * @returns {{ok: boolean, errors: string[], warnings: string[]}}
 */
export function validateBeforeCrm(analysis) {
    const errors = [];
    const warnings = [];
    if (!analysis) return { ok: false, errors: ["empty_analysis"], warnings };

    const sender = analysis.sender || {};
    const lead = analysis.lead || {};
    const rt = analysis.llmExtraction?.requestType || null;
    const conf = Number(analysis.classification?.confidence ?? 0);

    // Rule 2: INN must be valid-or-absent.
    if (sender.inn && !VALID_INN_RE.test(String(sender.inn))) {
        errors.push("invalid_inn_format");
    }

    // Rule 3: company must be clean if set.
    if (sender.companyName && DIRTY_COMPANY_RE.test(String(sender.companyName))) {
        errors.push("dirty_company_name");
    }

    // Rule 1: for quotation/order — require contact AND product signal.
    if (rt === "quotation" || rt === "order") {
        const hasContact = Boolean(
            sender.fullName ||
            sender.companyName ||
            sender.cityPhone ||
            sender.mobilePhone
        );
        const hasProduct =
            (Array.isArray(lead.articles) && lead.articles.length > 0) ||
            (Array.isArray(analysis.detectedBrands) && analysis.detectedBrands.length > 0) ||
            (Array.isArray(lead.lineItems) && lead.lineItems.length > 0);

        if (!hasContact) errors.push("no_contact_info");
        if (!hasProduct) errors.push("no_product_signal");
    }

    // Rule 4: low confidence + no requisites → block.
    const noRequisites = !sender.inn && !sender.companyName && !sender.fullName;
    if (conf > 0 && conf < 0.5 && noRequisites) {
        errors.push("low_confidence_no_requisites");
    }

    // Rule 5: hard FIO gate for client leads. A plausible two-part human name is
    // mandatory for ready_for_crm; a single first name remains review-only.
    if (analysis.classification?.label === "Клиент") {
        const fio = auditFio(sender);
        if (!fio.ok) errors.push(fio.code);
    }

    // Duplicate real article codes are a warning only: the manager may still
    // approve the request after checking whether the rows are genuinely distinct.
    const duplicateCodes = duplicateArticleCodes(lead.lineItems);
    if (duplicateCodes.length > 0) warnings.push("duplicate_article_codes");

    // Warn (no block) on missing phone when there's no INN.
    if (!sender.inn && !sender.cityPhone && !sender.mobilePhone) {
        warnings.push("no_phone_no_inn");
    }

    return { ok: errors.length === 0, errors, warnings, duplicateArticleCodes: duplicateCodes };
}

/**
 * Attach gate result to analysis.qualityGate for downstream use.
 * Does NOT modify pipeline status — caller decides how to consume.
 */
export function annotateQualityGate(analysis) {
    if (!analysis) return;
    const result = validateBeforeCrm(analysis);
    analysis.qualityGate = {
        ok: result.ok,
        errors: result.errors,
        warnings: result.warnings,
        evaluatedAt: new Date().toISOString()
    };
    if (result.duplicateArticleCodes?.length) {
        analysis.duplicateArticleCodes = result.duplicateArticleCodes;
    }
    return result;
}
