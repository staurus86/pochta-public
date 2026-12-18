/**
 * Email data schema (see e-mail_18.12.26.pdf) — turns the already extracted
 * sender/lead/attachment data into the complete, stable tree shown in the PDF:
 * envelope, body text/attachments, signature, EDО, confidentiality.
 *
 * Pure helper functions: no DB/network access. Wired into analyzeEmail.
 */

const PATRONYMIC_RE = /(?:ович|евич|ьевич|иевич|овна|евна|ьевна|иевна|ична|инична|кызы|улы|оглы)$/i;
const SURNAME_RE = /(?:ов|ев|ёв|ин|ын|ский|цкий|ой|ая|яя|ко|ук|юк|ян|дзе|швили|их|ых|чук|енко|берг|фельд|дорф|штейн|зон|ov|ev|in|sky|ski|enko|uk|yuk|yan)$/i;

const EDO_OPERATORS = [
    {
        name: "Контур",
        re: /(?:контур(?:\.|\s*)?(?:диадок|эдо|отч[её]т|бухгалтер\w*)|диадок|скб\s+контур|контур\s*[-—]?\s*эдо|(?:эдо|электронн\w+\s+документооборот)[^.\n]{0,40}контур)/i
    },
    {
        name: "СБИС",
        re: /(?<![А-ЯЁа-яёA-Za-z])(?:сбис|sbis)(?![А-ЯЁа-яёA-Za-z])/i
    },
    {
        name: "Астрал",
        re: /(?:астрал\s*[-—]?\s*(?:эдо|отч[её]т|онлайн)|астрал[^.\n]{0,40}(?:эдо|отч[её]т)|(?:эдо|отч[её]т)[^.\n]{0,40}астрал|astral\s*[-—]?\s*(?:edo|report)?)/i
    }
];

const CONFIDENTIALITY_RE = /(?:конфиденциальн(?:ая|ое|ый|о|ость)?|коммерческ(?:ая|ой)\s+тайн|не\s+подлежит\s+разглашению|предназначен[оа]?\s+(?:только\s+)?для\s+(?:внутреннего|личного)|только\s+для\s+внутреннего\s+использования|do\s+not\s+(?:distribute|forward|share)|confidential(?:ity)?|privileged\s+and\s+confidential|intended\s+(?:solely|only)\s+for)/i;

const PAYMENT_TERMS_RE = /(?:оплат[аыуе]?|предоплат|постоплат|отсрочк|рассрочк|безнал|наличн(?:ый|ая|ые|ыми)\s+расч[её]т|наличн(?:ые|ыми)|сч[её]т(?:а|у)?(?![а-яё])|НДС|услови[яе]\s+(?:закупки|оплаты|поставки)|срок\s+оплаты|расч[её]т)/i;
const PURCHASE_TERMS_RE = /(?:услови[яе]\s+(?:закупки|поставки|приобретения)|срок\s+поставки|доставк|самовывоз|закупк[аи]\s+(?:товар|оборудован|продукц|позиц)|объ[её]м\s+закупки|минимальн\w+\s+парти|парти[яи]\s+заказа|под\s+заказ|поставщик)/i;
const JOB_TITLE_NOISE_RE = /^(?:инженер|менеджер|специалист|начальник|руководитель|директор|заместитель|главный|ведущий|старший)\b/i;
const IN_STOCK_RE = /(?:нужн[оыа]?\s+(?:из\s+)?наличи|нужен\s+товар\s+из\s+наличи|интересует\s+(?:наличие|товар\s+из\s+наличия)|желательн\w*\s+(?:из\s+)?наличи|предпочтительн\w*\s+(?:из\s+)?наличи|из\s+наличия|есть\s+в\s+наличи|наличие\s+на\s+складе|со\s+склада|готов\w*\s+к\s+отгрузке)/i;
const ON_ORDER_RE = /(?:только\s+под\s+заказ|под\s+заказ|наличие\s+не\s+обязательно|не\s+нужно\s+наличие|не\s+требуется\s+наличие)/i;

const PHOTO_EXT_RE = /\.(?:jpe?g|png|gif|bmp|webp|tiff?|heic|heif|svg)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|m4v|mov|avi|mkv|webm|3gp|wmv|flv|mpe?g)$/i;
const TABLE_EXT_RE = /\.(?:csv|tsv|xlsx|xls|ods|numbers)$/i;
const TEXT_EXT_RE = /\.(?:txt|rtf|md|json|xml|html?|eml|log|docx?|odt|pdf)$/i;
const REQUISITES_FILENAME_RE = /реквиз|карточк|контрагент|(?:^|[-_ ])(?:ООО|ОАО|ЗАО|ПАО|ИП|ТОО|LLP|LLC|GmbH)(?:[-_ ]|$)|(?:^|[-_ ])ТК(?:[-_ ]|$)|details|банк/i;

function cleanText(value) {
    return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
}

function uniqueStrings(values) {
    const seen = new Set();
    const out = [];
    for (const value of values || []) {
        const text = cleanText(value);
        if (!text) continue;
        const key = text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(text);
    }
    return out;
}

function splitAddressHeader(text) {
    const source = String(text || "").trim();
    if (!source) return [];
    const parts = [];
    let current = "";
    let inQuote = false;
    let angleDepth = 0;
    for (const ch of source) {
        if (ch === '"') inQuote = !inQuote;
        if (!inQuote) {
            if (ch === "<") angleDepth += 1;
            else if (ch === ">" && angleDepth > 0) angleDepth -= 1;
            else if ((ch === "," || ch === ";") && angleDepth === 0) {
                if (current.trim()) parts.push(current.trim());
                current = "";
                continue;
            }
        }
        current += ch;
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
}

function parseAddressToken(token) {
    const raw = cleanText(token);
    if (!raw) return null;
    const angle = raw.match(/^(.*?)<([^<>\s]+@[^<>\s]+)>$/);
    if (angle) {
        const name = cleanText(angle[1]).replace(/^["']|["']$/g, "").trim() || null;
        return { name, email: angle[2].toLowerCase() };
    }
    const emailMatch = raw.match(/([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i);
    if (emailMatch) {
        const email = emailMatch[1].toLowerCase();
        const name = cleanText(raw.replace(emailMatch[1], "").replace(/^<|>$/g, "")).replace(/^["']|["']$/g, "").trim() || null;
        return { name, email };
    }
    return { name: raw, email: null };
}

export function parseAddressList(value) {
    if (value == null || value === "") return [];
    const rawItems = Array.isArray(value) ? value : [value];
    const out = [];
    const seen = new Set();
    for (const item of rawItems) {
        if (item == null) continue;
        if (typeof item === "object") {
            const email = cleanText(item.email || item.address || "").toLowerCase() || null;
            const name = cleanText(item.name || item.displayName || "") || null;
            if (!email && !name) continue;
            const key = email || `name:${name.toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ name, email });
            continue;
        }
        for (const token of splitAddressHeader(item)) {
            const parsed = parseAddressToken(token);
            if (!parsed) continue;
            const key = parsed.email || `name:${String(parsed.name || "").toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(parsed);
        }
    }
    return out;
}

/**
 * Split a Russian/Latin full name into surname / first name / patronymic.
 * Heuristic, not a dictionary lookup: accepts "Иванов Иван Иванович",
 * "Иван Иванович Иванов", "Иванов Иван", "Ivan Petrov".
 */
export function parseNameParts(fullName) {
    const raw = cleanText(fullName).replace(/[.,;:]+$/g, "");
    if (!raw || /^не\s*определен/i.test(raw)) {
        return { firstName: null, lastName: null, patronymic: null };
    }
    const tokens = raw.split(/\s+/).filter(Boolean).map((token) => token.replace(/^["']|["']$/g, ""));
    if (tokens.length === 0) return { firstName: null, lastName: null, patronymic: null };
    if (tokens.length === 1) return { firstName: tokens[0], lastName: null, patronymic: null };

    let patronymic = null;
    let rest = tokens;
    const patronymicIndex = tokens.findIndex((token) => PATRONYMIC_RE.test(token) && token.length >= 4);
    if (patronymicIndex >= 0) {
        patronymic = tokens[patronymicIndex];
        rest = tokens.filter((_, index) => index !== patronymicIndex);
    }

    if (rest.length === 1) {
        return { firstName: rest[0], lastName: null, patronymic };
    }

    const firstLooksSurname = SURNAME_RE.test(rest[0]);
    const lastLooksSurname = SURNAME_RE.test(rest[rest.length - 1]);

    if (rest.length === 2) {
        // Western order "Ivan Petrov": first token is not a surname, last is.
        if (!firstLooksSurname && lastLooksSurname) {
            return { firstName: rest[0], lastName: rest[1], patronymic };
        }
        return { firstName: rest[1], lastName: rest[0], patronymic };
    }

    // 3+ tokens without/with patronymic: prefer explicit surname-shaped token.
    if (firstLooksSurname && !lastLooksSurname) {
        return { firstName: rest[1], lastName: rest[0], patronymic: patronymic || null };
    }
    if (lastLooksSurname && !firstLooksSurname) {
        return { firstName: rest[0], lastName: rest[rest.length - 1], patronymic: patronymic || null };
    }
    return { firstName: rest[1], lastName: rest[0], patronymic: patronymic || null };
}

export function detectEdoOperators(...texts) {
    const haystack = texts.filter(Boolean).map((text) => String(text)).join("\n");
    if (!haystack.trim()) return [];
    return EDO_OPERATORS.filter(({ re }) => re.test(haystack)).map(({ name }) => name);
}

export function detectConfidentiality(...texts) {
    const haystack = texts.filter(Boolean).map((text) => String(text)).join("\n");
    return Boolean(haystack.trim()) && CONFIDENTIALITY_RE.test(haystack);
}

function splitTermSegments(text) {
    const lines = String(text || "").split(/\r?\n/);
    const segments = [];
    for (const line of lines) {
        const trimmed = line.replace(/\s+/g, " ").trim();
        if (!trimmed) continue;
        segments.push(...trimmed.split(/(?<=[.!?;])\s+/).map((part) => part.trim()).filter(Boolean));
    }
    return segments;
}

export function extractCommercialTerms(...texts) {
    const haystack = texts.filter(Boolean).map((text) => String(text)).join("\n");
    const items = [];
    const seen = new Set();
    for (const segment of splitTermSegments(haystack)) {
        if (segment.length < 6 || segment.length > 320) continue;
        if (JOB_TITLE_NOISE_RE.test(segment) && !/(?:оплат|отсрочк|предоплат|поставк|доставк|наличи|под\s+заказ)/i.test(segment)) continue;
        const isPayment = PAYMENT_TERMS_RE.test(segment);
        const isPurchase = PURCHASE_TERMS_RE.test(segment);
        if (!isPayment && !isPurchase) continue;
        // Skip bank-account lines that accidentally contain "счёт"/"банк".
        if (/^(?:р\/?с|к\/?с|бик|корр\.?\s*сч[её]т|расч[её]тный\s+сч[её]т|банк\b)/i.test(segment) && !/(?:услови|оплат|отсрочк|предоплат|постоплат)/i.test(segment)) continue;
        const type = isPayment ? "payment" : "purchase";
        const key = `${type}:${segment.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ type, text: segment });
        if (items.length >= 12) break;
    }

    const positiveStock = IN_STOCK_RE.test(haystack);
    const negativeStock = ON_ORDER_RE.test(haystack);
    let wantsInStock = null;
    if (positiveStock && !negativeStock) wantsInStock = true;
    else if (negativeStock && !positiveStock) wantsInStock = false;

    let stockPreference = null;
    if (wantsInStock === true) stockPreference = "in_stock";
    else if (wantsInStock === false) stockPreference = "on_order";

    return {
        items,
        purchaseAndPaymentTerms: items.map((item) => item.text),
        wantsInStock,
        stockPreference
    };
}

export function classifyAttachmentKind(file = {}) {
    const filename = String(file.filename || file.name || file.safeName || "");
    const contentType = String(file.contentType || file.content_type || "").toLowerCase();
    const category = String(file.category || "").toLowerCase();
    if (contentType.startsWith("image/") || PHOTO_EXT_RE.test(filename)) return "photo";
    if (contentType.startsWith("video/") || VIDEO_EXT_RE.test(filename)) return "video";
    if (category === "requisites" || REQUISITES_FILENAME_RE.test(filename)) return "requisites";
    if (TABLE_EXT_RE.test(filename) || /spreadsheet|excel|csv|tab-separated/.test(contentType)) return "table";
    if (TEXT_EXT_RE.test(filename) || contentType.startsWith("text/") || /pdf|word|document|rtf/.test(contentType)) return "text";
    return "other";
}

function normalizeOkvedEntries(file) {
    const raw = Array.isArray(file.detectedOkved) ? file.detectedOkved : [];
    return raw.map((entry) => {
        if (typeof entry === "string") return { code: entry, title: null };
        return { code: entry?.code || null, title: entry?.title || null };
    }).filter((entry) => entry.code);
}

function buildAttachmentGroupData(attachmentAnalysis, attachmentFiles) {
    const groups = { requisites: [], photos: [], videos: [], text: [], tables: [], other: [] };
    const seen = new Set();
    const sourceFiles = Array.isArray(attachmentAnalysis?.files) && attachmentAnalysis.files.length > 0
        ? attachmentAnalysis.files
        : (Array.isArray(attachmentFiles) ? attachmentFiles : []);

    const pushRecord = (rawFile) => {
        const filename = cleanText(rawFile.filename || rawFile.name || rawFile.safeName || "");
        if (!filename) return;
        const key = `${filename.toLowerCase()}|${rawFile.size || 0}`;
        if (seen.has(key)) return;
        seen.add(key);
        const kind = classifyAttachmentKind(rawFile);
        const record = {
            filename,
            contentType: rawFile.contentType || rawFile.content_type || null,
            size: rawFile.size ?? null,
            kind
        };
        if (kind === "requisites") {
            record.inn = uniqueStrings(rawFile.detectedInn || []);
            record.kpp = uniqueStrings(rawFile.detectedKpp || []);
            record.okved = normalizeOkvedEntries(rawFile);
        }
        const groupKey = kind === "photo" ? "photos"
            : kind === "video" ? "videos"
            : kind === "table" ? "tables"
            : kind === "text" ? "text"
            : kind === "requisites" ? "requisites"
            : "other";
        groups[groupKey].push(record);
    };

    for (const file of sourceFiles) pushRecord(file);
    return groups;
}

function buildLineItems(lead = {}) {
    const productNames = Array.isArray(lead.productNames) ? lead.productNames : [];
    const nameByArticle = new Map();
    for (const p of productNames) {
        const key = cleanText(p?.article).toLowerCase();
        if (key && p?.name) nameByArticle.set(key, p.name);
    }
    const mainBrand = Array.isArray(lead.detectedBrands) && lead.detectedBrands.length === 1 ? lead.detectedBrands[0] : null;
    const rawItems = Array.isArray(lead.lineItems) ? lead.lineItems : [];
    const items = rawItems
        .filter((item) => item && (item.article || item.descriptionRu))
        .map((item) => {
            const article = item.article || null;
            const key = cleanText(article).toLowerCase();
            return {
                article,
                brand: item.brand || null,
                name: item.name || item.productName || nameByArticle.get(key) || null,
                description: item.descriptionRu || null,
                quantity: item.quantity ?? null,
                unit: item.unit || lead.quantityUnit || "шт",
                source: item.source || null
            };
        });
    if (items.length > 0) return items;
    if (productNames.length > 0) {
        return productNames.map((p) => ({
            article: p?.article || null,
            brand: mainBrand,
            name: p?.name || null,
            description: null,
            quantity: null,
            unit: lead.quantityUnit || null,
            source: "product_names"
        }));
    }
    const articles = Array.isArray(lead.articles) ? lead.articles : [];
    return articles.map((article) => ({
        article,
        brand: mainBrand,
        name: nameByArticle.get(cleanText(article).toLowerCase()) || null,
        description: null,
        quantity: null,
        unit: lead.quantityUnit || null,
        source: "articles"
    }));
}

/**
 * Build the full PDF-aligned email data tree from analyzeEmail state.
 */
export function attachEmailSchema(result, context = {}) {
    if (!result || typeof result !== "object") return null;
    const sender = result.sender || {};
    const lead = result.lead || {};
    const fullName = sender.fullName && !/^не\s*определен/i.test(String(sender.fullName)) ? sender.fullName : (context.fromName || null);
    const nameParts = parseNameParts(fullName || "");
    const terms = extractCommercialTerms(context.bodyText || "", context.signature || "");
    const attachmentGroups = buildAttachmentGroupData(result.attachmentAnalysis, context.attachmentFiles || []);
    const items = buildLineItems(lead);
    const brands = uniqueStrings([
        ...(Array.isArray(lead.detectedBrands) ? lead.detectedBrands : []),
        ...items.map((item) => item.brand).filter(Boolean)
    ]);
    const multiBrand = brands.length > 1 ? true : (brands.length === 1 ? false : null);
    const edoOperators = detectEdoOperators(context.bodyText || "", context.signature || "");
    const confidentiality = detectConfidentiality(context.bodyText || "", context.signature || "");
    const postscriptBrands = uniqueStrings(context.postscriptBrands || []).slice(0, 50);

    const signature = {
        fullName: fullName || null,
        firstName: nameParts.firstName,
        lastName: nameParts.lastName,
        patronymic: nameParts.patronymic,
        position: sender.position || null,
        phone: {
            city: sender.cityPhone || null,
            extension: sender.phoneExt || null,
            mobile: sender.mobilePhone || null
        },
        company: {
            name: sender.companyName || null,
            inn: sender.inn || null,
            kpp: sender.kpp || null,
            okved: sender.okved || null,
            okvedTitle: sender.okvedTitle || null
        },
        edoOperators,
        postscriptBrands,
        confidentiality
    };

    const schema = {
        envelope: {
            from: {
                name: fullName || context.fromName || null,
                email: sender.email || context.fromEmail || null,
                raw: context.fromRaw || null
            },
            to: parseAddressList(context.to),
            cc: parseAddressList(context.cc),
            subject: context.subject || ""
        },
        body: {
            text: {
                items,
                articles: uniqueStrings(lead.articles || []),
                brands,
                multiBrand,
                productName: lead.productNamePrimary || null,
                totalPositions: lead.totalPositions ?? items.length,
                primaryQuantity: lead.primaryQuantity ?? null,
                quantityUnit: lead.quantityUnit || null,
                totalQuantity: lead.totalQuantity ?? lead.totalQty ?? null,
                purchaseAndPaymentTerms: terms.purchaseAndPaymentTerms,
                wantsInStock: terms.wantsInStock,
                stockPreference: terms.stockPreference
            },
            attachments: attachmentGroups
        },
        signature
    };

    // Mirror the PDF leaf fields onto the existing flat objects for API consumers.
    sender.firstName = signature.firstName;
    sender.lastName = signature.lastName;
    sender.patronymic = signature.patronymic;
    sender.edoOperators = edoOperators;
    sender.confidentiality = confidentiality;
    sender.okved = sender.okved || signature.company.okved || null;
    sender.okvedTitle = sender.okvedTitle || signature.company.okvedTitle || null;
    lead.multiBrand = multiBrand;
    lead.purchaseAndPaymentTerms = terms.purchaseAndPaymentTerms;
    lead.wantsInStock = terms.wantsInStock;
    lead.stockPreference = terms.stockPreference;
    lead.signatureBrands = postscriptBrands;
    lead.confidentiality = confidentiality;

    result.emailSchema = schema;
    return schema;
}

/**
 * Convenience wrapper for consumers that only have sender/lead snapshots.
 */
export function buildEmailSchema(context = {}) {
    const holder = {
        sender: { ...(context.sender || {}) },
        lead: { ...(context.lead || {}) },
        attachmentAnalysis: context.attachmentAnalysis || null
    };
    return attachEmailSchema(holder, context);
}
