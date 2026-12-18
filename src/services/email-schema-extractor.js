/**
 * Email data schema (see e-mail_18.12.26.pdf) — turns the already extracted
 * sender/lead/attachment data into the complete, stable tree shown in the PDF:
 * envelope, body text/attachments, signature, EDO, confidentiality.
 *
 * Pure helper functions: no DB/network access. Wired into analyzeEmail.
 */

const PATRONYMIC_RE = /(?:ович|евич|ьевич|иевич|овна|евна|ьевна|иевна|ична|инична|кызы|улы|оглы)$/i;
const SURNAME_RE = /(?:ов|ева|ёва|ова|ина|ына|ская|цкая|ев|ёв|ин|ын|ский|цкий|ской|цкой|ой|ая|яя|ко|ук|юк|ян|дзе|швили|их|ых|чук|енко|берг|фельд|дорф|штейн|зон|ov|ev|in|ova|eva|ina|sky|ski|enko|uk|yuk|yan)$/i;
const KNOWN_FIRST_NAMES = new Set([
    "александр", "алексей", "анатолий", "андрей", "антон", "аркадий", "арсений", "артем", "артём", "борис", "вадим", "валентин", "валерий", "василий", "виктор", "виталий", "владимир", "владислав", "всеволод", "вячеслав", "геннадий", "георгий", "глеб", "григорий", "даниил", "данил", "денис", "дмитрий", "евгений", "егор", "иван", "игнат", "игорь", "илья", "кирилл", "константин", "лев", "леонид", "максим", "марк", "матвей", "михаил", "никита", "николай", "олег", "павел", "петр", "пётр", "роман", "руслан", "семен", "семён", "сергей", "станислав", "степан", "тимур", "тихон", "федор", "фёдор", "филипп", "эдуард", "юрий", "ярослав",
    "аделина", "алина", "алиса", "альбина", "анастасия", "ангелина", "анна", "анфиса", "арина", "валентина", "валерия", "варвара", "вера", "виктория", "галина", "гульнара", "дарья", "диана", "евгения", "екатерина", "елена", "зарина", "зина", "зоя", "инна", "ирина", "карина", "кристина", "ксения", "лариса", "лейла", "лиана", "лидия", "лилия", "любовь", "людмила", "марина", "мария", "милана", "млада", "надежда", "наталья", "наталия", "нина", "оксана", "оливия", "ольга", "полина", "раиса", "регина", "римма", "роза", "роксана", "светлана", "снежана", "софия", "софья", "таисия", "тамара", "татьяна", "ульяна", "фатима", "элина", "элла", "эльвира", "юлия", "яна",
    "andrey", "alexander", "alex", "dmitry", "ivan", "sergey", "mikhail", "maxim", "igor", "roman", "pavel", "vic", "victor", "anna", "elena", "maria", "mary", "natalia", "olga", "tatiana", "irina", "ekaterina", "julia", "yulia", "svetlana", "daria", "ksenia", "polina", "alina"
]);
const INITIAL_RE = /^[А-ЯЁA-Z]\.?$/;
const COMPANY_FORM_RE = /^(?:ООО|ОАО|ЗАО|ПАО|АО|ИП|ТОО|LLC|Ltd|Inc|GmbH|Corp|Group)$/i;
const NON_PERSON_SINGLE_RE = /^(?:instagram|facebook|youtube|telegram|whatsapp|vk|b2b|b2b-center|тендерный|русполимет|росполимет|инстаграм|фейсбук|ютуб|телеграм|ватсап|вконтакте)$/i;

const EDO_OPERATORS = [
    {
        name: "Контур",
        re: /(?:контур(?:\.|\s*)?(?:диадок|эдо|отч[её]т|бухгалтер[а-яёa-z]*)|диадок|diadoc|скб\s+контур|контур\s*[-—]?\s*эдо|(?:эдо|электронн[а-яёa-z]+\s+документооборот)[^.\n]{0,40}(?:контур|diadoc))/i
    },
    {
        name: "СБИС",
        re: /(?<![А-ЯЁа-яёA-Za-z])(?:сбис|sbis)(?![А-ЯЁа-яёA-Za-z])/i
    },
    {
        name: "Астрал",
        re: /(?:астрал\s*[-—]?\s*(?:эдо|отч[её]т|онлайн)|астрал[^.\n]{0,40}(?:эдо|отч[её]т)|(?:эдо|отч[её]т)[^.\n]{0,40}астрал|(?<![А-Яа-яЁёA-Za-z])астрал(?![А-Яа-яЁёA-Za-z])|astral\s*[-—]?\s*(?:edo|report|online)?)/i
    }
];

const CONFIDENTIALITY_RE = /(?:конфиденциальн(?:ая|ое|ый|о|ость)?|коммерческ(?:ая|ой)\s+тайн|не\s+подлежит\s+разглашению|предназначен[оа]?\s+(?:только\s+)?для\s+(?:внутреннего|личного)|только\s+для\s+внутреннего\s+использования|do\s+not\s+(?:distribute|forward|share)|confidential(?:ity)?|privileged\s+and\s+confidential|intended\s+(?:solely|only)\s+for)/i;

const PAYMENT_TERMS_RE = /(?:услови[яе]\s+(?:оплаты|расч[её]тов)|порядок\s+оплаты|форм[аыуе]\s+оплаты|предоплат|постоплат|отсрочк|рассрочк|безналичн[а-яёa-z]*\s+(?:расч[её]т|оплат)|наличн[а-яёa-z]*\s+(?:расч[её]т|оплат)|(?:работаем|цена|стоимость|оплата|плат[её]ж)[^.\n]{0,25}(?:без\s+НДС|с\s+НДС|НДС\s*\d+)|(?<![А-Яа-яЁёA-Za-z])НДС(?![А-Яа-яЁёA-Za-z])|оплат[аыуе]\s+(?:по\s+факту|частями|в\s+течение|после|при\s+получении|предоплат|безнал|налич)|оплата\s+по\s+факту|оплата\s+частями|сч[её]т\s+на\s+оплату|выставить\s+сч[её]т|(?:прошу|просим|просьба)\s+(?:выставить|направить|сформировать|прислать)[^.\n]{0,25}сч[её]т|сч[её]т-фактур|срок\s+оплаты|скидк[а-яёa-z]*[^.\n]{0,15}оплат)/i;
const PURCHASE_TERMS_RE = /(?:услови[яе]\s+(?:закупки|поставки|доставки|приобретения)|срок[а-яёa-z]*\s+(?:поставки|изготовления|отгрузки|доставки)|периодичность\s+поставки|график\s+поставки|минимальн[а-яёa-z]*\s+(?:парти[а-яёa-z]*|заказ[а-яёa-z]*)|парти[а-яёa-z]*\s+(?:товар[а-яёa-z]*|заказа|поставки)|объ[её]м\s+(?:закупки|поставки|заказа)|самовывоз|(?:доставк[а-яё]*|доставляете)[^.\n]{0,50}(?:до(?![А-Яа-яЁёA-Za-z])|в(?![А-Яа-яЁёA-Za-z])|на(?![А-Яа-яЁёA-Za-z])|по(?![А-Яа-яЁёA-Za-z])|осуществляется|включена|включить|необходима|нужна|за\s+сч[её]т|транспортн|терминал|склад|пвз|адрес)|стоимость\s+доставки|стоимость\s+товара\s+прошу\s+включить\s+доставку|(?:прошу|просим|просьба)[^.\n]{0,60}(?:указать|сообщить|учитывать|включить|рассмотреть)[^.\n]{0,60}(?:доставк|срок[а-яёa-z]*\s+поставки)|возможность\s+поставки|поставка\s+(?:одной\s+партией|осуществляется|в\s+течение|до)|(?:подскажите|интересует|уточните|сообщите|прошу|просим)[^.\n]{0,50}(?:срок[а-яёa-z]*\s+поставки|доставк)|информация\s+по\s+доставк|доставляете\s+ли|возможность\s+доставки)/i;

const JOB_TITLE_NOISE_RE = /^(?:инженер|менеджер|специалист|начальник|руководитель|директор|заместитель|главный|ведущий|старший|руководитель\s+отдела|офис-менеджер)(?![А-Яа-яЁёA-Za-z])/i;
const HEADER_LINE_RE = /^(?:From|Sent|To|Cc|Bcc|Subject|Date|Reply-To|Return-Path|От|Отправлено|Кому|Копия|Скрытая\s+копия|Тема|Дата)\s*:/i;
const BOILERPLATE_SEGMENT_RE = /(?:Заполнена\s+форма|WEB_FORM_NAME|RESULT_ID|bitrix\/admin|Просмотр\s+результата\s+на\s+сайте|Запрос\s+отправлен\s*:)/i;
const LABEL_ONLY_RE = /^(?:условия\s+(?:оплаты|закупки|поставки|доставки|расч[её]тов)|порядок\s+оплаты|форма\s+оплаты|оплата|предоплата|доставка|срок\s+(?:поставки|оплаты|изготовления|отгрузки|доставки)|сроки\s+(?:поставки|оплаты|доставки)|минимальная\s+партия|наличие)\s*[:\-–—]?\s*$/i;

const STOCK_REQUEST_RE = /(?:(?:нужн[оыа]?|необходим[оыа]?|требуется|интересует|просим|прошу|подскажите|уточните|сообщите|укажите|указать|есть\s+ли|есть\s+у\s+вас|по\s+возможности|желательн[а-яёa-z]*|предпочтительн[а-яёa-z]*|срочно|готовы?\s+купить|информация\s+о)[^.\n]{0,80}(?:наличи|из\s+наличия|со\s+склада|на\s+складе|склад[а-яёa-z]*)|(?:интересует|нужн[оыа]?|необходим[оыа]?|требуется)[^.\n]{0,30}(?:товар\s+)?из\s+наличия|(?:наличие|наличи[ея])\s*(?:[?]|,?\s*(?:или|либо)\s*(?:срок|доставк|цен)|и\s+срок|товара\s+на\s+складе|на\s+складе)|(?:есть|имеется)(?:\s+ли)?(?:\s+у\s+вас)?\s+в\s+наличи(?:[ея])?\s*\?|наличие\s+на\s+складе|(?:сообщить|указать|подтвердить|уточнить)\s+(?:о\s+)?наличи|(?:нужен|нужно|нужны|необходим[оыа]?|требуется)[^.\n]{0,50}(?:со\s+склада|из\s+наличия|наличие)|готов[а-яёa-z]*\s+к\s+отгрузке)/i;
const STOCK_NEGATIVE_RE = /(?:(?:не\s+нужно|не\s+нужен|не\s+требуется|не\s+интересует|не\s+надо)[^.\n]{0,30}(?:налич|из\s+наличия)|(?:из\s+наличия|наличие|наличия)\s+не\s+(?:нужно|нужен|нужна|требуется|интересует)|наличие\s+не\s+(?:обязательно|требуется|нужно)|только\s+под\s+заказ|нужен\s+(?:только\s+)?под\s+заказ|необходимо\s+(?:только\s+)?под\s+заказ|интересует\s+под\s+заказ|в\s+наличии\s+нет|нет\s+в\s+наличии|отсутствует\s+в\s+наличии)/i;

const POSTSCRIPT_BRAND_MARKER_RE = /(?:Бренды\s*(?:[,\s]*(?:по\s+которым|с\s+которыми|по\s+к-рым)\s+мы(?![А-Яа-яЁёA-Za-z])|[:—–-])|(?:мы\s+)?наиболее\s+активно\s+работаем|Brands?\s+we\s+(?:work\s+with|represent)|Brands?\s*[:—–-]|Наши\s+бренды|Работаем\s+(?:с\s+)?брендами|Официальный\s+(?:дилер|дистрибьютор|представитель)|Авторизованный\s+(?:дилер|дистрибьютор|партн[её]р)|Представляем\s+бренды|Поставляем\s+бренды)/i;

const PHOTO_EXT_RE = /\.(?:jpe?g|png|gif|bmp|webp|tiff?|heic|heif|svg)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|m4v|mov|avi|mkv|webm|3gp|wmv|flv|mpe?g)$/i;
const TABLE_EXT_RE = /\.(?:csv|tsv|xlsx|xls|ods|numbers)$/i;
const TEXT_EXT_RE = /\.(?:txt|rtf|md|json|xml|html?|eml|log|docx?|odt|pdf)$/i;
const REQUISITES_FILENAME_RE = /реквиз|реквизит|карточк|карт[аы]?(?:[-_ ]|$)|контрагент|регистрационн|егрюл|выписк|свидетельств|(?:^|[-_ ])(?:ООО|ОАО|ЗАО|ПАО|ИП|ТОО|LLP|LLC|GmbH)(?:[-_ ]|$)|(?:^|[-_ ])ТК(?:[-_ ]|$)|details|банк|requisites|company.?card/i;

function cleanText(value) {
    return String(value == null ? "" : value).replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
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

function escapeRegExp(value) {
    return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
 * Morphology + a compact dictionary of common first names resolve name order:
 * accepts "Иванов Иван Иванович", "Иван Иванович Иванов", "Елена Денисова",
 * "Иванов Иван", "Ivan Petrov". Rejects URL/company display strings that are
 * clearly not person names.
 */
export function parseNameParts(fullName) {
    const raw = cleanText(fullName).replace(/[.,;:]+$/g, "");
    if (!raw || /^не\s*определен/i.test(raw)) {
        return { firstName: null, lastName: null, patronymic: null };
    }
    const tokens = raw.split(/\s+/).filter(Boolean).map((token) => token.replace(/^["']|["']$/g, "").replace(/[,;]+$/g, ""));
    if (tokens.length === 0) return { firstName: null, lastName: null, patronymic: null };
    if (tokens.some((token) => /[0-9@/\\]|https?:\/\//i.test(token) || token.length > 40)) {
        return { firstName: null, lastName: null, patronymic: null };
    }
    if (tokens.length === 1) {
        const token = tokens[0];
        if (!/^[A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё'’.-]*$/.test(token)) {
            return { firstName: null, lastName: null, patronymic: null };
        }
        if (token.length < 2 || NON_PERSON_SINGLE_RE.test(token)) {
            return { firstName: null, lastName: null, patronymic: null };
        }
        return { firstName: token, lastName: null, patronymic: null };
    }
    if (tokens.some((token) => COMPANY_FORM_RE.test(token))) {
        return { firstName: null, lastName: null, patronymic: null };
    }
    if (tokens.some((token) => /^(?:regards?|best|sincerely|thanks|уважением|спасибо|wrote|sent)$/i.test(token))) {
        return { firstName: null, lastName: null, patronymic: null };
    }
    // Signature suffix such as "Александр из Stoking" / "Иван from SIDERUS":
    // only the name before the preposition is a person name.
    const prepStop = new Set(["из", "from", "of", "для", "от", "with"]);
    let workingTokens = tokens;
    const prepIndex = tokens.findIndex((token, index) => index > 0 && prepStop.has(token.toLowerCase()));
    if (prepIndex > 0) workingTokens = tokens.slice(0, prepIndex);

    let patronymic = null;
    let rest = workingTokens;
    const patronymicIndex = workingTokens.findIndex((token) => PATRONYMIC_RE.test(token) && token.length >= 4);
    if (patronymicIndex >= 0) {
        patronymic = workingTokens[patronymicIndex];
        rest = workingTokens.filter((_, index) => index !== patronymicIndex);
    }

    if (rest.length === 1) {
        return { firstName: rest[0], lastName: null, patronymic };
    }

    const isInitial = (token) => INITIAL_RE.test(token) && token.length <= 2;
    const isKnownFirstName = (token) => KNOWN_FIRST_NAMES.has(String(token || "").toLowerCase().replace(/^[^A-Za-zА-Яа-яЁё]+|[^A-Za-zА-Яа-яЁё]+$/g, ""));
    const firstLooksSurname = SURNAME_RE.test(rest[0]);
    const lastLooksSurname = SURNAME_RE.test(rest[rest.length - 1]);

    if (rest.length === 2) {
        const [a, b] = rest;
        const aKnown = isKnownFirstName(a);
        const bKnown = isKnownFirstName(b);
        // Initials: "Иванов И." or "И. Иванов"; with a patronymic,
        // "Валерия Александровна Ю." means first name + initial of surname.
        if (isInitial(b) && !isInitial(a) && patronymic) {
            return { firstName: a, lastName: b, patronymic };
        }
        if (isInitial(b) && !isInitial(a)) {
            return { firstName: b, lastName: a, patronymic };
        }
        if (isInitial(a) && !isInitial(b)) {
            return { firstName: a, lastName: b, patronymic };
        }
        // "Валерия Александровна Ю." (patronymic already removed): first + initial surname.
        if (isInitial(b) && !firstLooksSurname) {
            return { firstName: a, lastName: b, patronymic };
        }
        // Dictionary of common first names resolves "Иванов Иван" vs "Иван Иванов",
        // "Елена Денисова" vs "Денисова Елена" without relying on word order.
        if (aKnown && !bKnown) return { firstName: a, lastName: b, patronymic };
        if (bKnown && !aKnown) return { firstName: b, lastName: a, patronymic };
        if (aKnown && bKnown) return { firstName: a, lastName: b, patronymic };
        if (firstLooksSurname && !lastLooksSurname) {
            return { firstName: b, lastName: a, patronymic };
        }
        if (!firstLooksSurname && lastLooksSurname) {
            return { firstName: a, lastName: b, patronymic };
        }
        return { firstName: a, lastName: b, patronymic };
    }

    // 3+ tokens after patronymic removal (e.g. a trailing descriptor).
    const knownIndex = rest.findIndex(isKnownFirstName);
    if (knownIndex === 0) {
        const surname = rest.slice(1).find((token) => SURNAME_RE.test(token)) || rest[1];
        return { firstName: rest[0], lastName: surname, patronymic: patronymic || null };
    }
    if (knownIndex === 1) {
        return { firstName: rest[1], lastName: rest[0], patronymic: patronymic || null };
    }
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

/**
 * Portion of signature/body that contains the informational postscript
 * (brands list) after the signature, e.g. SIDERUS' "Бренды, по которым мы
 * наиболее активно работаем...". The caller runs brand detection on it.
 */
export function getPostscriptBrandText(signature = "", fullText = "") {
    const source = [signature, fullText].filter(Boolean).map((text) => String(text)).join("\n");
    if (!source.trim()) return "";
    const marker = POSTSCRIPT_BRAND_MARKER_RE.exec(source);
    if (marker) return source.slice(marker.index);
    return String(signature || "");
}

const QUOTED_HEADER_RE = /^(?:From|Sent|To|Cc|Bcc|Subject|Date|Reply-To|Return-Path|От|Отправлено|Кому|Копия|Скрытая\s+копия|Тема|Дата)\s*:/i;
const QUOTED_DIVIDER_RE = /^(?:-{2,}\s*(?:Кому|От|Тема|From|To|Subject|Sent)(?![А-Яа-яЁёA-Za-z])|(?:-{2,}\s*)?(?:Original\s+Message|Forwarded\s+message|Пересылаемое\s+сообщение|Исходное\s+сообщение|Вперед|Начало\s+пересылаемого))/i;

/**
 * Ignore the quoted thread/history below a reply. The analyzer normally passes
 * primaryBody (already quote-free), but legacy snapshots/reanalysis payloads can
 * contain raw reply text with old quoted messages — those must not contribute
 * terms or stock preferences to the new email.
 */
function stripQuotedHistory(text) {
    const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let hasContent = false;
    for (const rawLine of lines) {
        const line = rawLine.replace(/\u00a0/g, " ");
        const trimmed = line.trim();
        if (!trimmed) {
            if (hasContent) out.push("");
            continue;
        }
        if (/^\s*(?:>|>>|›)/.test(line)) continue;
        if (QUOTED_DIVIDER_RE.test(trimmed)) break;
        if (/^(?:On\s+.+wrote:|.+ пишет:)\s*$/i.test(trimmed)) break;
        if (/^-{2,}\s*(?:Original\s+Message|Forwarded\s+message|Пересылаемое\s+сообщение|Исходное\s+сообщение)\s*-*$/i.test(trimmed)) break;
        if (QUOTED_HEADER_RE.test(trimmed)) {
            if (hasContent) break;
            // A forwarded message may start with headers; keep scanning its body.
            continue;
        }
        if (hasContent && /^\d{1,2}[./]\d{1,2}[./]\d{2,4}[^.]*(?<![А-Яа-яЁёA-Za-z])(?:пишет|wrote)(?![А-Яа-яЁёA-Za-z]).*:?\s*$/i.test(trimmed)) break;
        out.push(line);
        hasContent = true;
    }
    return out.join("\n");
}

function getCleanSegments(rawText, { splitSentences = true } = {}) {
    const lines = stripQuotedHistory(rawText).split("\n");
    const kept = [];
    for (const rawLine of lines) {
        let line = rawLine.replace(/\u00a0/g, " ").trim();
        if (!line) continue;
        if (BOILERPLATE_SEGMENT_RE.test(line)) continue;
        if (/^--\s*$/.test(line)) continue;
        line = line.replace(/^[-*•\s]+/, "").replace(/^\d{1,2}[.)\-–—]\s+/, "").replace(/\s+/g, " ").trim();
        if (!line) continue;
        if (HEADER_LINE_RE.test(line)) continue;
        kept.push(line);
    }
    const merged = [];
    for (let i = 0; i < kept.length; i += 1) {
        const line = kept[i];
        if (LABEL_ONLY_RE.test(line) && i + 1 < kept.length && !LABEL_ONLY_RE.test(kept[i + 1])) {
            merged.push(`${line} ${kept[i + 1]}`);
            i += 1;
        } else {
            merged.push(line);
        }
    }
    const segments = [];
    for (const line of merged) {
        if (!splitSentences) {
            segments.push(line);
            continue;
        }
        const parts = line.split(/(?<=[.!?;])\s+/).map((part) => part.trim()).filter(Boolean);
        segments.push(...parts);
    }
    return segments;
}

export function extractCommercialTerms(...texts) {
    const haystack = texts.filter(Boolean).map((text) => String(text)).join("\n");
    const items = [];
    const seen = new Set();
    for (const rawSegment of getCleanSegments(haystack)) {
        const segment = rawSegment.replace(/\s+/g, " ").trim();
        if (segment.length < 6 || segment.length > 420) continue;
        if (JOB_TITLE_NOISE_RE.test(segment) && !/(?:оплат|отсрочк|предоплат|поставк|доставк|наличи|под\s+заказ)/i.test(segment)) continue;
        const isPayment = PAYMENT_TERMS_RE.test(segment);
        const isPurchase = PURCHASE_TERMS_RE.test(segment);
        if (!isPayment && !isPurchase) continue;
        if (/^(?:р\/?с|к\/?с|бик|корр\.?\s*сч[её]т|расч[её]тный\s+сч[её]т|банк(?![А-Яа-яЁёA-Za-z]))/i.test(segment) && !/(?:услови|оплат|отсрочк|предоплат|постоплат)/i.test(segment)) continue;
        const key = segment.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const type = isPayment ? "payment" : "purchase";
        items.push({ type, text: segment.slice(0, 320), isPayment, isPurchase });
        if (items.length >= 14) break;
    }

    const cleanedText = getCleanSegments(haystack, { splitSentences: false }).join("\n");
    const positiveStock = STOCK_REQUEST_RE.test(cleanedText);
    const negativeStock = STOCK_NEGATIVE_RE.test(cleanedText);
    let wantsInStock = null;
    if (negativeStock) wantsInStock = false;
    else if (positiveStock) wantsInStock = true;

    let stockPreference = null;
    if (wantsInStock === true) stockPreference = "in_stock";
    else if (wantsInStock === false) stockPreference = "on_order";

    return {
        items: items.map(({ type, text }) => ({ type, text })),
        purchaseAndPaymentTerms: items.map((item) => item.text),
        paymentTerms: items.filter((item) => item.isPayment).map((item) => item.text),
        purchaseTerms: items.filter((item) => item.isPurchase).map((item) => item.text),
        wantsInStock,
        stockPreference
    };
}

export function classifyAttachmentKind(file = {}) {
    const filename = String(file.filename || file.name || file.safeName || "");
    const contentType = String(file.contentType || file.content_type || "").toLowerCase();
    const category = String(file.category || "").toLowerCase();
    if (contentType.startsWith("image/") || PHOTO_EXT_RE.test(filename) || category === "image") return "photo";
    if (contentType.startsWith("video/") || VIDEO_EXT_RE.test(filename) || category === "video") return "video";
    if (category === "requisites" || REQUISITES_FILENAME_RE.test(filename)) return "requisites";
    if (TABLE_EXT_RE.test(filename) || category === "product_request" || category === "price_list" || /spreadsheet|excel|csv|tab-separated/.test(contentType)) return "table";
    if (TEXT_EXT_RE.test(filename) || category === "office_document" || category === "phase3_document" || category === "pdf" || category === "text" || contentType.startsWith("text/") || /pdf|word|document|rtf/.test(contentType)) return "text";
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
    const analysisFiles = Array.isArray(attachmentAnalysis?.files) ? attachmentAnalysis.files : [];
    const rawFiles = Array.isArray(attachmentFiles) ? attachmentFiles : [];
    const analysisByKey = new Map();
    for (const file of analysisFiles) {
        const key = cleanText(file?.safeName || file?.filename).toLowerCase();
        if (key) analysisByKey.set(key, file);
    }
    const sourceFiles = [];
    for (const file of analysisFiles) {
        if (file && typeof file === "object") sourceFiles.push(file);
    }
    for (const file of rawFiles) {
        if (typeof file === "string") {
            const key = cleanText(file).toLowerCase();
            if (key && !sourceFiles.some((f) => cleanText(f.safeName || f.filename).toLowerCase() === key)) {
                sourceFiles.push(analysisByKey.get(key) || { filename: file });
            }
            continue;
        }
        if (!file || typeof file !== "object") continue;
        const key = cleanText(file.safeName || file.filename || file.name).toLowerCase();
        if (!key) continue;
        if (!sourceFiles.some((f) => cleanText(f.safeName || f.filename).toLowerCase() === key)) {
            sourceFiles.push({ ...(analysisByKey.get(key) || {}), ...file });
        }
    }

    const pushRecord = (rawFile) => {
        if (!rawFile || typeof rawFile !== "object") return;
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

function findBrandInText(text, brands) {
    const source = cleanText(text);
    if (!source) return null;
    const matches = [];
    for (const brand of brands) {
        const value = cleanText(brand);
        if (value.length < 2) continue;
        const re = new RegExp(`(?<![A-Za-zА-Яа-яЁё0-9])${escapeRegExp(value)}(?![A-Za-zА-Яа-яЁё0-9])`, "i");
        if (re.test(source)) matches.push(value);
    }
    if (matches.length === 0) return null;
    matches.sort((a, b) => b.length - a.length);
    return matches[0];
}

function deriveProductName(description, article) {
    let text = cleanText(description);
    if (!text) return null;
    text = text.replace(/^\s*(?:[-*•]+|\d+[.)])\s*/, "");
    // Remove trailing quantity/price fragments such as "- 10 шт." or "; 5 pcs".
    text = text.replace(/\s*[-–—,:;(]?\s*\d+(?:[.,]\d+)?\s*(?:шт|штук[аи]?|ед\.?|pcs|компл|к-т|пар|м|кг|л|уп|рул|бух)\.?\s*\)?\s*$/i, "");
    text = text.replace(/\s*\(\s*(?:id|арт\.?|артикул)\s*[:#]?\s*[^)]{1,40}\)\s*$/i, "");
    if (article) {
        const articleText = cleanText(article);
        if (articleText) {
            text = text.replace(new RegExp(`(?<![A-Za-zА-Яа-яЁё0-9])${escapeRegExp(articleText)}(?![A-Za-zА-Яа-яЁё0-9])`, "ig"), " ");
        }
    }
    text = cleanText(text).replace(/^[\s:;,./\-–—]+|[\s:;,./\-–—]+$/g, "");
    if (text.length < 3 || !/[A-Za-zА-Яа-яЁё]{2}/.test(text)) return null;
    return text.slice(0, 200);
}

function buildLineItems(lead = {}) {
    const productNames = Array.isArray(lead.productNames) ? lead.productNames : [];
    const nameByArticle = new Map();
    for (const p of productNames) {
        const key = cleanText(p?.article).toLowerCase();
        if (key && p?.name) nameByArticle.set(key, p.name);
    }
    const detectedBrands = uniqueStrings(Array.isArray(lead.detectedBrands) ? lead.detectedBrands : []);
    const rawItems = Array.isArray(lead.lineItems) ? lead.lineItems : [];
    const items = rawItems
        .filter((item) => item && (item.article || item.descriptionRu))
        .map((item) => {
            const article = item.article || null;
            const key = cleanText(article).toLowerCase();
            const description = item.descriptionRu || null;
            const name = item.name || item.productName || nameByArticle.get(key) || deriveProductName(description, article);
            let brand = item.brand || null;
            if (!brand) {
                brand = findBrandInText([description, name].filter(Boolean).join(" "), detectedBrands);
                if (!brand && detectedBrands.length === 1) brand = detectedBrands[0];
            }
            return {
                article,
                brand,
                name: name ? cleanText(name).slice(0, 200) : null,
                description,
                quantity: item.quantity ?? null,
                unit: item.unit || lead.quantityUnit || "шт",
                source: item.source || null
            };
        });
    if (items.length > 0) return items;
    if (productNames.length > 0) {
        const mainBrand = detectedBrands.length === 1 ? detectedBrands[0] : null;
        return productNames.map((p) => ({
            article: p?.article || null,
            brand: mainBrand || findBrandInText(p?.name || "", detectedBrands),
            name: p?.name ? cleanText(p.name).slice(0, 200) : null,
            description: null,
            quantity: null,
            unit: lead.quantityUnit || null,
            source: "product_names"
        }));
    }
    const articles = Array.isArray(lead.articles) ? lead.articles : [];
    const mainBrand = detectedBrands.length === 1 ? detectedBrands[0] : null;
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
    const bodyText = context.bodyText || "";
    const signatureText = context.signature || "";
    const terms = extractCommercialTerms(bodyText, signatureText);
    const attachmentGroups = buildAttachmentGroupData(result.attachmentAnalysis, context.attachmentFiles || []);
    const items = buildLineItems(lead);
    const brands = uniqueStrings([
        ...(Array.isArray(lead.detectedBrands) ? lead.detectedBrands : []),
        ...items.map((item) => item.brand).filter(Boolean)
    ]);
    const multiBrand = brands.length > 1 ? true : (brands.length === 1 ? false : null);
    const edoOperators = detectEdoOperators(bodyText, signatureText);
    const confidentiality = detectConfidentiality(bodyText, signatureText);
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

    const text = {
        items,
        articles: uniqueStrings([
            ...(Array.isArray(lead.articles) ? lead.articles : []),
            ...items.map((item) => item.article).filter(Boolean)
        ]),
        brands,
        multiBrand,
        productName: lead.productNamePrimary || null,
        totalPositions: lead.totalPositions ?? items.length,
        primaryQuantity: lead.primaryQuantity ?? null,
        quantityUnit: lead.quantityUnit || null,
        totalQuantity: lead.totalQuantity ?? lead.totalQty ?? null,
        purchaseAndPaymentTerms: terms.purchaseAndPaymentTerms,
        paymentTerms: terms.paymentTerms,
        purchaseTerms: terms.purchaseTerms,
        wantsInStock: terms.wantsInStock,
        stockPreference: terms.stockPreference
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
            text,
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
    lead.paymentTerms = terms.paymentTerms;
    lead.purchaseTerms = terms.purchaseTerms;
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
