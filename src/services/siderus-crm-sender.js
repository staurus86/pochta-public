import https from "node:https";
import { normalizeArticleCode } from "./article-normalizer.js";
import { classifyAttachmentKind, parseAddressList } from "./email-schema-extractor.js";
import { isMessageReadyForCrm } from "./crm-readiness.js";

// n8n test server uses a cert not in Node's bundle; scoped agent for webhook calls only.
const insecureAgent = new https.Agent({ rejectUnauthorized: false });

function resolveBody(message) {
    const analysis = message.analysis || {};
    return message.body
        || analysis.rawInput?.body
        || analysis.lead?.freeText
        || message.bodyPreview
        || "";
}

// Filters out measurement specs, size fractions, and transliterated Cyrillic
// that slip through the analyzer but are not real article codes.
function isPayloadArticleNoise(article) {
    if (!article || article.length < 3) return true;
    const a = article.trim();
    // Inline-image ids from email signatures ("[signature_2031521182]") — never articles
    if (/^signature[_-]?\d+$/i.test(a)) return true;
    // Pure measurement: "11mm", "0-500ppm" — digit(s) + lowercase unit only
    // Uppercase suffix (e.g. "121CT") means it's a real code, not a unit
    if (/^\d[\d\s.\-]*[a-z]{1,4}$/.test(a)) return true;
    // Size fraction / thread: "5B/10A", "G1/4.1" — digit ratio or thread size
    if (/^[A-Z]?\d+[A-Za-z]*\/[\d.]+[A-Za-z]*$/.test(a)) return true;
    // Pure dimensions mistaken for an article: "601.7x605.5x318.4", "48х2х10".
    // Triggered only with 3+ groups or a decimal group, so integer profile codes
    // like "40x40" are preserved.
    if (/^\d+(?:[.,]\d+)?(?:\s?[xхX×*]\s?\d+(?:[.,]\d+)?){1,3}$/.test(a)
        && (/[.,]/.test(a) || (a.match(/[xхX×*]/g) || []).length >= 2)) return true;
    // Transliterated Cyrillic: first hyphen/space token is 5+ uppercase letters that are
    // ALL Latin homoglyphs of Cyrillic (АВСЕНКМОРТХУ) — e.g. "HYTPOMEP HI 18-35-1",
    // "TEPMOCTAT R5THV2", "PYKAB 72609.925.00.850". Tokens with non-homoglyph letters
    // (R, D, F, G...) are genuine vendor prefixes ("TCTTRAD-25E-63-SP") and stay.
    const firstToken = a.split(/[\s-]/)[0];
    if (/^[ABCEHIKMOPTXY]{5,}$/.test(firstToken)) return true;
    // Russian word fragment attached to digit: "16-ti"
    if (/^\d+-[a-z]{2,}$/.test(a)) return true;
    return false;
}

// Quantities are sometimes a fragment of the article number that leaked into the qty
// field (e.g. article "32143-48" → qty 32143) or an out-of-range outlier. Drop those
// rather than send a bogus count to the manager. A genuine small count (1-9999) that is
// not embedded in the article digits is kept.
function sanitizePayloadQuantity(quantity, article) {
    if (quantity == null) return null;
    const n = Number(quantity);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (n > 10000) return null;
    const q = String(Math.trunc(n));
    if (q.length >= 4 && article) {
        const artDigits = String(article).replace(/\D/g, "");
        if (artDigits.includes(q)) return null;
    }
    return n;
}

function buildOrderFromMail(lead) {
    const lineItems = lead.lineItems || [];
    const nomenclatureMatches = lead.nomenclatureMatches || [];
    const detectedBrands = lead.detectedBrands || [];
    const mainBrand = detectedBrands[0] || null;
    const nameByArticle = new Map();
    for (const p of (lead.productNames || [])) {
        const key = normalizeArticleCode(p?.article || "").toLowerCase();
        if (key && p?.name) nameByArticle.set(key, p.name);
    }

    const articleBrandMap = new Map();
    for (const match of nomenclatureMatches) {
        if (match.article && match.brand) {
            // KB hygiene: skip catalog-editor noise like "!!!!!!ДУБЛЬ!!!!!!!!Infineon"
            if (/[!?]{2,}|дубль/i.test(String(match.brand))) continue;
            articleBrandMap.set(normalizeArticleCode(match.article).toLowerCase(), match.brand);
        }
    }

    // Broadcast a single detected brand ONLY when there is exactly one real position.
    // Multiple positions sharing one detected brand → leave brandless rather than stamp
    // the wrong brand on every line (manager feedback: "бренд из первой строки на все товары").
    const realPositionCount = lineItems.filter(
        (i) => i.article && !i.article.startsWith("DESC:") && !isPayloadArticleNoise(i.article)
    ).length;
    const brandFallback = (detectedBrands.length === 1 && realPositionCount === 1) ? mainBrand : null;
    // For positions sourced from a structured spreadsheet, keep name+qty rows even when the
    // sheet has no dedicated article column (article embedded in the name) — those are real
    // positions the manager counts. Body-derived leads keep the strict article requirement.
    const isStructured = lead.positionsSource === "structured_attachment"
        || lead.positionsSource === "body_structured";
    const seen = new Set();
    const structured = lineItems
        .filter((item) => {
            if (item.article) return !item.article.startsWith("DESC:") && !isPayloadArticleNoise(item.article);
            // Article-less spreadsheet row: keep only if it looks like a real position
            // (has a quantity), so junk/empty cells in messy sheets are not flooded in.
            // Body-reconstructed rows are one-product-per-row by construction — a name
            // without quantity is still a position the manager counts.
            if (lead.positionsSource === "body_structured") return Boolean(item.descriptionRu);
            return isStructured && Boolean(item.descriptionRu) && item.quantity != null;
        })
        .filter((item) => {
            const key = item.article ? normalizeArticleCode(item.article).toLowerCase() : `desc:${(item.descriptionRu || "").toLowerCase()}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        })
        .map((item) => {
            const key = normalizeArticleCode(item.article || "").toLowerCase();
            return {
                brand: item.brand
                    || (item.article ? articleBrandMap.get(key) : null)
                    || brandFallback,
                name: item.name || nameByArticle.get(key) || null,
                desc: item.descriptionRu || null,
                item_number: item.article || null,
                quantity: sanitizePayloadQuantity(item.quantity, item.article),
                unit: item.unit || lead.quantityUnit || "шт"
            };
        });

    if (structured.length > 0) return structured;

    if ((lead.productNames || []).length > 0) {
        return lead.productNames
            .filter((p) => !isPayloadArticleNoise(p.article))
            .map((p) => ({
                brand: mainBrand,
                name: p.name || null,
                desc: p.name || null,
                item_number: p.article,
                quantity: null,
                unit: lead.quantityUnit || null
            }));
    }

    if ((lead.articles || []).length > 0) {
        return lead.articles
            .filter((a) => !isPayloadArticleNoise(a))
            .map((a) => ({
                brand: mainBrand,
                name: nameByArticle.get(normalizeArticleCode(a || "").toLowerCase()) || null,
                desc: null,
                item_number: a,
                quantity: null,
                unit: lead.quantityUnit || null
            }));
    }

    return [];
}

function uniquePayloadStrings(values) {
    return [...new Set((Array.isArray(values) ? values : []).map((value) => String(value || "").trim()).filter(Boolean))];
}

function buildAttachmentsForPayload(message, baseUrl = "", attachmentToken = "") {
    const files = message.attachmentFiles || message.attachments || [];
    const analysisFiles = message.analysis?.attachmentAnalysis?.files || [];
    const analysisMeta = new Map();
    for (const file of analysisFiles) {
        for (const key of [file?.filename, file?.safeName]) {
            const normalized = String(key || "").trim().toLowerCase();
            if (normalized) analysisMeta.set(normalized, file);
        }
    }
    const messageKey = message.messageKey || message.id || "";
    const tokenSuffix = attachmentToken ? `?token=${encodeURIComponent(attachmentToken)}` : "";
    return files.map((item) => {
        const raw = typeof item === "string" ? { filename: item } : (item || {});
        const filename = raw.filename || raw.name || "";
        if (!filename) return null;
        const safeName = raw.safeName || filename;
        const meta = analysisMeta.get(String(safeName).toLowerCase()) || analysisMeta.get(String(filename).toLowerCase()) || {};
        const merged = {
            ...meta,
            ...raw,
            filename,
            safeName,
            contentType: raw.contentType || meta.contentType || null,
            size: raw.size ?? meta.size ?? null
        };
        const kind = classifyAttachmentKind({
            ...merged,
            category: raw.category || meta.category || ""
        });
        const relPath = `/api/attachments/${encodeURIComponent(messageKey)}/${encodeURIComponent(safeName)}`;
        const result = {
            filename,
            attachment_type: kind,
            content_type: merged.contentType || null,
            size: merged.size ?? null,
            download_url: `${baseUrl}${relPath}${tokenSuffix}`
        };
        if (kind === "requisites") {
            const inn = uniquePayloadStrings(meta.detectedInn || raw.detectedInn || []);
            const kpp = uniquePayloadStrings(meta.detectedKpp || raw.detectedKpp || []);
            const okved = (Array.isArray(meta.detectedOkved) ? meta.detectedOkved : (Array.isArray(raw.detectedOkved) ? raw.detectedOkved : []))
                .map((entry) => typeof entry === "string" ? { code: entry, title: null } : { code: entry?.code || null, title: entry?.title || null })
                .filter((entry) => entry.code);
            if (inn.length || kpp.length || okved.length) result.requisites = { inn, kpp, okved };
        }
        return result;
    }).filter(Boolean);
}

export function buildSiderusCrmPayload(project, message, baseUrl = "", attachmentToken = "") {
    const analysis = message.analysis || {};
    const sender = analysis.sender || {};
    const lead = analysis.lead || {};
    const crm = analysis.crm || {};
    const schema = analysis.emailSchema || {};
    const schemaText = schema.body?.text || {};
    const schemaSignature = schema.signature || {};

    return {
        // Required fields (n8n contract)
        company_name: sender.companyName || crm.company?.legalName || null,
        inn: sender.inn || crm.company?.inn || null,
        client_name: sender.fullName || null,
        phone_number: sender.mobilePhone || sender.cityPhone || null,
        subject_email: message.subject || "",
        original_markdown: resolveBody(message),
        order_from_mail: buildOrderFromMail(lead),
        attachments: buildAttachmentsForPayload(message, baseUrl, attachmentToken),

        // Extended fields
        sender_email: sender.email || message.from || null,
        recipient: message.to || null,
        copy: message.cc || null,
        recipients: parseAddressList(message.to ?? schema.envelope?.to),
        copy_recipients: parseAddressList(message.cc ?? schema.envelope?.cc),
        mailbox: message.mailbox || project.mailbox || null,
        first_name: schemaSignature.firstName ?? sender.firstName ?? null,
        last_name: schemaSignature.lastName ?? sender.lastName ?? null,
        patronymic: schemaSignature.patronymic ?? sender.patronymic ?? null,
        position: sender.position || null,
        city_phone: sender.cityPhone || null,
        phone_extension: sender.phoneExt || null,
        mobile_phone: sender.mobilePhone || null,
        website: sender.website || null,
        kpp: sender.kpp || null,
        ogrn: sender.ogrn || null,
        okved: sender.okved || schemaSignature.company?.okved || null,
        okved_title: sender.okvedTitle || schemaSignature.company?.okvedTitle || null,
        edo_operators: schemaSignature.edoOperators || sender.edoOperators || [],
        confidentiality: Boolean(schemaSignature.confidentiality ?? sender.confidentiality),
        is_multibrand: schemaText.multiBrand ?? lead.multiBrand ?? null,
        purchase_and_payment_terms: schemaText.purchaseAndPaymentTerms ?? lead.purchaseAndPaymentTerms ?? [],
        payment_terms: schemaText.paymentTerms ?? lead.paymentTerms ?? [],
        purchase_terms: schemaText.purchaseTerms ?? lead.purchaseTerms ?? [],
        wants_in_stock: schemaText.wantsInStock ?? lead.wantsInStock ?? null,
        stock_preference: schemaText.stockPreference ?? lead.stockPreference ?? null,
        signature_brands: schemaSignature.postscriptBrands ?? lead.signatureBrands ?? [],
        classification: analysis.classification?.label || null,
        request_type: lead.requestType || null,
        detected_brands: lead.detectedBrands || [],
        pipeline_status: message.pipelineStatus || null,
        message_key: message.messageKey || message.id || null,
        created_at: message.createdAt || null,
        project_id: project.id,
        project_name: project.name,
        crm_existing_company: Boolean(crm.isExistingCompany),
        crm_company_id: crm.company?.id || null
    };
}

export class SiderusCrmSender {
    constructor({ url, authToken, baseUrl = "", attachmentToken = "", timeoutMs = 10_000, logger = console } = {}) {
        this.url = url;
        this.authToken = authToken;
        this.baseUrl = baseUrl;
        this.attachmentToken = attachmentToken;
        this.timeoutMs = timeoutMs;
        this.logger = logger;
    }

    isEnabled() {
        return Boolean(this.url && this.authToken);
    }

    buildPayload(project, message) {
        return buildSiderusCrmPayload(project, message, this.baseUrl, this.attachmentToken);
    }

    async sendNewMessages(project, messages = []) {
        if (!this.isEnabled()) return;

        const eligible = messages.filter(isMessageReadyForCrm);
        for (const message of eligible) {
            const key = message.messageKey || message.id || "unknown";
            try {
                const payload = this.buildPayload(project, message);
                await this._post(payload);
                this.logger.log(`[siderus-crm] sent ${key}`);
            } catch (err) {
                this.logger.warn(`[siderus-crm] failed ${key}: ${err.message}`);
            }
        }
    }

    async _post(payload) {
        const body = JSON.stringify(payload);
        const parsed = new URL(this.url);
        const timeoutMs = this.timeoutMs;
        const authToken = this.authToken;

        await new Promise((resolve, reject) => {
            const req = https.request(
                {
                    hostname: parsed.hostname,
                    port: parsed.port || 443,
                    path: parsed.pathname + parsed.search,
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: authToken,
                        "Content-Length": Buffer.byteLength(body)
                    },
                    agent: insecureAgent,
                    timeout: timeoutMs
                },
                (res) => {
                    res.resume();
                    res.on("end", () => {
                        if (res.statusCode >= 200 && res.statusCode < 300) {
                            resolve();
                        } else {
                            reject(new Error(`HTTP ${res.statusCode}`));
                        }
                    });
                }
            );
            req.on("timeout", () => { req.destroy(); reject(new Error("Request timeout")); });
            req.on("error", reject);
            req.write(body);
            req.end();
        });
    }
}

export function createSiderusCrmSender(env = process.env) {
    const url = String(env.SIDERUS_CRM_WEBHOOK_URL || "").trim();
    const authToken = String(env.SIDERUS_CRM_AUTH_TOKEN || "").trim();
    if (!url || !authToken) return null;
    const domain = String(env.RAILWAY_PUBLIC_DOMAIN || "").trim();
    const baseUrl = domain ? `https://${domain}` : String(env.APP_BASE_URL || "https://pochta-production.up.railway.app").trim();
    const attachmentToken = String(env.ATTACHMENT_API_TOKEN || "").trim();
    return new SiderusCrmSender({ url, authToken, baseUrl, attachmentToken });
}
