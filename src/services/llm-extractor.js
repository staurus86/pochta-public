/**
 * LLM-powered entity extraction (final pass) using OpenAI-compatible API.
 * Fills gaps left by rules-based extraction and logs detection improvement hints.
 *
 * Env vars:
 *   LLM_EXTRACT_ENABLED=true          — enable
 *   LLM_EXTRACT_API_KEY=sk-...        — API key
 *   LLM_EXTRACT_BASE_URL              — default: https://api.artemox.com/v1
 *   LLM_EXTRACT_MODEL                 — default: gpt-4o-mini
 *   LLM_EXTRACT_TIMEOUT_MS            — default: 20000
 *   LLM_EXTRACT_LOG_SUGGESTIONS=true  — write detection hints to data/llm-suggestions.jsonl
 */

import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeLlmCache } from "./llm-cache.js";

const __dir = path.dirname(fileURLToPath(import.meta.url));
const SUGGESTIONS_LOG = path.resolve(__dir, "../../data/llm-suggestions.jsonl");

// Read env vars lazily (at call time) so the module works correctly when
// env vars are set after module load (e.g. in test scripts).
function cfg() {
    return {
        enabled: process.env.LLM_EXTRACT_ENABLED === "true",
        apiKey: process.env.LLM_EXTRACT_API_KEY || "",
        baseUrl: process.env.LLM_EXTRACT_BASE_URL || "https://api.artemox.com/v1",
        model: process.env.LLM_EXTRACT_MODEL || "gpt-4o-mini",
        timeoutMs: Number(process.env.LLM_EXTRACT_TIMEOUT_MS || 30000),
        logSuggestions: process.env.LLM_EXTRACT_LOG_SUGGESTIONS !== "false"
    };
}

export function isLlmExtractEnabled() {
    const c = cfg();
    return c.enabled && c.apiKey.length > 0;
}

export function getLlmExtractConfig() {
    const c = cfg();
    return {
        enabled: c.enabled && c.apiKey.length > 0,
        model: c.model,
        baseUrl: c.baseUrl,
        logSuggestions: c.logSuggestions
    };
}

// DeepSeek's flash model spends the max_tokens budget on hidden reasoning by
// default. With small token caps this leaves empty or truncated JSON. Disable
// thinking for DeepSeek and give long item lists enough output budget; other
// OpenAI-compatible providers keep their existing request shape.
function isDeepSeekEndpoint(baseUrl) {
    try {
        return new URL(baseUrl).hostname.toLowerCase().endsWith("deepseek.com");
    } catch {
        return false;
    }
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `Ты — экстрактор структурированных данных для B2B дистрибьютора промышленного оборудования (Siderus/Коловрат). Работаешь с русскоязычной деловой перепиской: запросы КП, заказы, техзадания, реквизиты.

ДОМЕН. Что считается «оборудованием»: приборы КИПиА (датчики, контроллеры, регуляторы), электроника (частотные преобразователи, реле, УЗО), механика (подшипники, редукторы, муфты), трубопроводная арматура (клапаны, задвижки, краны), кабельная продукция (силовые/контрольные кабели, провода), электрооборудование (двигатели, щиты, автоматика), запчасти и расходники промышленного назначения.

ПОДХОД:
0) СНАЧАЛА выполни повторную проверку на спам (is_spam). Правила уже отсеяли типичный спам; ты проверяешь оставшиеся письма. Ставь is_spam=true только при явных признаках спама/массовой рассылки/рекламы/вебинара/автоответа/недоставки/SEO-предложения/подписки. Обычный запрос КП, заказ, уточнение клиента или коммерческое предложение поставщика — это НЕ спам.
1) Если is_spam=false, мысленно ответь на 3 вопроса — кто написал (клиент/поставщик/робот), чего хочет (запрос/заказ/коммерческое предложение/рассылка), какие позиции упомянуты.
2) Потом верни JSON строго по схеме без дополнительных полей.
3) Для каждого поля: если НЕ уверен — верни null, не выдумывай.

ФОРМАТ ОТВЕТА: только валидный JSON. Никакого markdown, никакого кода, никаких пояснений, никаких комментариев. Первый символ — «{», последний — «}».`;

const buildUserPrompt = (emailText, rulesFound) => `Письмо:
---
${emailText}
---

Что уже нашли правила (не включай это в detection_gaps):
${JSON.stringify(rulesFound, null, 2)}

Верни ровно такой JSON (все поля обязательны; если данных нет — null или []):
{
  "is_spam": true | false,
  "spam_reason": "краткая причина, если is_spam=true; иначе null",
  "articles": [
    {
      "code": "строка, никогда не null",
      "brand": "бренд позиции или null",
      "description": "название/описание позиции или null",
      "quantity": число или null,
      "unit": "шт|м|кг|л|компл|пара|рул|уп или null"
    }
  ],
  "brands": ["реальные промышленные бренды из письма"],
  "sender_name": "ФИО контакта или null",
  "sender_email": "email контакта или null",
  "sender_phone": "телефон как в письме или null",
  "company_name": "компания-отправитель с правовой формой или null",
  "inn": "ИНН 10 или 12 цифр или null",
  "kpp": "КПП 9 цифр или null",
  "ogrn": "ОГРН 13-15 цифр или null",
  "request_type": "quotation|order|info_request|complaint|vendor_offer|other",
  "is_urgent": true | false,
  "missing_for_processing": ["article"|"brand"|"quantity"|"contact_name"|"company"|"inn"],
  "detection_gaps": [
    {"type":"article|brand|phone|company|inn|name|quantity|unit","value":"...","context":"цитата ≤80 символов","suggestion":"regex или правило"}
  ]
}

=== ПРИОРИТЕТНАЯ ИЕРАРХИЯ (при конфликте сигналов — сверху вниз) ===
A. Пересылка (Fwd/Fw/Fwd:/Forwarded): извлекай данные из ОРИГИНАЛА внутри цитирования, не из заголовка пересылающего.
B. Автоответы / отбивки / доставки / out-of-office / «Сообщение не доставлено»: request_type="other", articles=[], brands=[], company=null, name=null. НЕ извлекай ничего из служебных писем.
C. Рекламные рассылки / вебинары / «подпишитесь» / «узнайте первым»: request_type="other", articles=[], brands=[].
D. Карточка контрагента / реквизиты без запроса товара: заполни только sender_*/company/inn/kpp/ogrn; articles=[], brands=[], request_type="info_request".
E. Реальный запрос с позициями: заполняй всё.

=== ЖЁСТКИЕ ПРАВИЛА ===
R0. ПОВТОРНАЯ ПРОВЕРКА СПАМА (is_spam). true — только очевидный спам: массовая рекламная рассылка, вебинар/форум/приглашение подписаться, SEO/маркетинговая кампания, автоответ/недоставка, явно нерелевантное письмо. Не считай спамом запрос КП/заказа, коммерческое предложение поставщика, ответ клиента, счёт или техническое уточнение. Если is_spam=true: spam_reason кратко; request_type="other"; articles=[]; brands=[]; sender_name=null; company_name=null; inn=null; kpp=null; sender_phone=null; missing_for_processing=[]; detection_gaps=[].
R1. articles[].code — СТРОКА, никогда null/пустая. Если код не ясен, но позиция явно упомянута — используй code="DESC:<транслит-латиницей-через-дефис-до-40-символов>" (пример: "DESC:sharovoy-kran-DN50-PN16"). Если позиции вообще нет — не включай запись.
R2. НЕ артикулы: номера счетов (Счёт № …), ИНН/ОГРН/КПП, номера заявок/тикетов (REQ-…, TK-…, JSW-…), трек-номера, банковские реквизиты, номера договоров, коды ЭДО (Диадок), номера телефонов и их фрагменты, номера пунктов списка (1.3.1, POS.12), единицы/параметры (380V, 75A, 100-240V, DN 65), случайные токены без прикладного смысла (4TUU4U, VY1TTJ).
R3. Кабели и провода: марка кабеля (ПВ1, КВВГ, ВВГнг, ВВГ, КГтп, РК-75) — это code. Каждое сечение — отдельный article с description, содержащим сечение (пример: code="ПВ1", description="ПВ1 1×2.5", unit="м").
R4. brands — ТОЛЬКО реальные промышленные бренды (Siemens, Festo, Endress+Hauser, ABB, Schneider, Danfoss, Phoenix Contact, WAGO, Пневмакс и т.п.). НЕ бренд: названия типов оборудования («ball valves», «автоматика», «кабель», «датчик»), общие прилагательные («power», «safety», «control», «smart»), домены, торговые марки Siderus/Коловрат (это мы сами).
R5. company_name — ТОЛЬКО компания-ОТПРАВИТЕЛЬ. Источники (в порядке надёжности): правовая форма в подписи → юр. адрес в подписи → email-домен → текст письма «от лица». НЕ бери название бренда продукта как компанию клиента (запрос на «Festo» → company_name ≠ "Festo GmbH"). НЕ Siderus/Коловрат.
R6. inn — 10 или 12 цифр, ТОЛЬКО при явной метке «ИНН». Казахский БИН/BIN — это не ИНН, верни null. Номера договоров/счетов похожей длины — не ИНН.
R7. sender_phone — как в письме (+7 (495) 123-45-67 оставь как есть), не нормализуй. Если несколько — бери личный (мобильный/прямой) из подписи, не корпоративный.
R8. sender_name — ФИО контакта из подписи, «С уважением», блока reply-from; не из local-part email если в теле есть живое имя. Игнорируй «info», «sales», «robot», «admin», «no-reply».
R9. request_type:
    • quotation — просят цену/КП/счёт/прайс на конкретный товар;
    • order — просят поставить/отгрузить/заказать с готовым списком;
    • info_request — уточняющий вопрос, аналоги, совместимость, срок поставки без конкретного заказа;
    • complaint — рекламация/возврат/брак;
    • vendor_offer — предлагают СВОИ услуги/товары (партнёрство, рассылка от завода, услуги логистики);
    • other — автоответ/спам/нерелевантно/пустое письмо.
R10. is_urgent=true только при явных маркерах: «срочно», «ASAP», «до конца дня», «максимально быстро», «тендер истекает», «оборудование встало». Длинный список без дедлайна — не urgent.
R11. detection_gaps — ТОЛЬКО то, что нашёл LLM и чего НЕТ в rulesFound. Не дублируй найденное правилами. Не пиши gaps для реально отсутствующих полей (если в письме нет КПП — это не gap). Suggestion должен быть конкретным regex или правилом, не общим советом.
R12. missing_for_processing — что реально нужно для обработки ИМЕННО этого письма как клиентской заявки. Для vendor_offer/other верни [].
R13. Банк/финструктура предлагает услуги ВЭД / валютного контроля / импортных расчётов / SWIFT → request_type="vendor_offer". company_name = банк-отправитель (Первоуральскбанк, Альфа-Банк и т.п.), НЕ ООО «КОЛОВРАТ»/«Siderus» из тела. articles=[], brands=[].
R14. Длинный перечень известных промбрендов через запятую БЕЗ артикулов и количеств («мы поставим / работаем с / наш ассортимент: IFM, SICK, E+H, PILZ, SEW, SMC, Siemens, Festo, ABB...») = каталог поставщика. brands=[] (это не запрос клиента), request_type="vendor_offer".
R15. Короткий ответ «Карточка/реквизиты во вложении», «Реквизиты для оплаты», «Данные компании» без нового запроса товара → request_type="info_request" (продолжение активной сделки). Извлекай company/INN/phone/sender_name из подписи и вложения, но articles=[], brands=[].
R16. Fwd:/FW:/Пересылаемое сообщение — извлекай company/sender_name/inn/phone/brands/articles из ОРИГИНАЛА внутри цитаты, а не из forwarder-заголовка. Если верхний header от info@siderus.ru/robot@siderus.ru, а внутри внешний отправитель — это переадресация клиентского письма, берём данные из оригинала.
R17. Различай приглашение на мероприятие vs тендер:
    • Тендер (request_type="quotation", извлекай brand/article из ТЗ): маркеры «открытый запрос предложений», «процедура №», «согласно ТЗ», «поставка ... для ООО X в 2026», «направить предложение».
    • СПАМ-рассылка (request_type="other", articles=[], brands=[]): маркеры «конференция», «форум», «вебинар», «регистрация по ссылке», «программа мероприятия», «спикеры», «докладов».

R18. Follow-up / сверка / уточнение по активной сделке без нового RFQ → request_type="info_request", НЕ "other". Маркеры: «уточните», «напомните», «по какой заявке», «прошу выслать ещё раз», «когда будет отгрузка», «Re:/Fwd: на свою переписку», «сверка по заказу №», «подтвердите получение», «акт сверки», «статус по заявке». Пустое письмо на Re: — это тоже "info_request" (продолжение треда), не "other".

R19. sender_phone — извлекай ЛЮБЫЕ международные номера из подписи/тела, не только +7:
    • +86 1XX XXXX XXXX (Китай, 11 национальных цифр)
    • +375 XX XXX-XX-XX (Беларусь)
    • +994 XX XXX XX XX (Азербайджан)
    • +380/+998/+374/+996/+992/+993 и аналогичные
    Не путай 13-значный ОГРН без «+» с телефоном. Признак телефона: явный «+», пробелы/скобки/дефисы как в номере, контекст («тел.», «моб.», «WhatsApp», «Teams»).

R20. sender_name — если header_from_name = ТОЛЬКО компания («ООО Ромашка», «Festo GmbH», «sales», «info», «robot»), НЕ сдавайся — ищи ФИО в порядке:
    1) блок подписи («С уважением, Иван Петров»),
    2) в теле («Меня Лариса зовут», «обращается менеджер Сидоров И.И.»),
    3) вложения (карточка с ФИО директора).
    Верни null ТОЛЬКО если нигде нет личного имени. «Отдел продаж», «Менеджер» — это position, не name.

R21. company_name — сохраняй ВЛОЖЕННЫЕ кавычки дословно. АО «Концерн «Моринсис-Агат»» → верни как есть (не обрезай до «АО Концерн» после первой «»). ASCII "Concern "Name"" — считай парность: если кавычек нечётное число и они явно обрамляют вложенное название — верни оригинал без добавления фантомной закрывающей кавычки.

=== ПРИМЕРЫ ===

Пример 1 — клиент с артикулами:
Вход: "Добрый день, нужно КП на ABB ACS580-01-09A5-4 — 2 шт. и Schneider ATV320U15N4B — 1 шт. Срок до пятницы. С уважением, Иван Петров, ООО «Механика», ИНН 7712345678, +7 (495) 111-22-33"
Выход (фрагмент):
{"articles":[{"code":"ACS580-01-09A5-4","brand":"ABB","description":"ABB ACS580-01-09A5-4","quantity":2,"unit":"шт"},{"code":"ATV320U15N4B","brand":"Schneider","description":"Schneider ATV320U15N4B","quantity":1,"unit":"шт"}],"brands":["ABB","Schneider"],"sender_name":"Иван Петров","sender_phone":"+7 (495) 111-22-33","company_name":"ООО «Механика»","inn":"7712345678","request_type":"quotation","is_urgent":true,"missing_for_processing":[]}

Пример 2 — описательная позиция без артикула:
Вход: "Нужны шаровые краны DN50 PN16 из нерж. стали — 5 штук"
Выход (articles фрагмент): [{"code":"DESC:sharovoy-kran-DN50-PN16","brand":null,"description":"Шаровой кран DN50 PN16 нержавеющая сталь","quantity":5,"unit":"шт"}]

Пример 3 — рассылка завода (vendor_offer):
Вход: "Dear partner, we are a manufacturer of explosion-proof LED lights with ATEX certification. Please find our catalog attached. Power options from 20W to 380W."
Выход: {"articles":[],"brands":[],"sender_name":null,"company_name":null,"request_type":"vendor_offer","is_urgent":false,"missing_for_processing":[],"detection_gaps":[]}

Пример 4 — автоответ:
Вход: "Письмо получено. Отвечу после 25.04. Менеджер Сидорова."
Выход: {"articles":[],"brands":[],"sender_name":null,"company_name":null,"request_type":"other","is_urgent":false,"missing_for_processing":[],"detection_gaps":[]}

Пример 5 — кабели:
Вход: "Прошу цену: ПВ3 1×1.5 — 200м, ПВ3 1×2.5 — 150м, КВВГ 5×1.5 — 80м"
Выход (articles): [{"code":"ПВ3","description":"ПВ3 1×1.5","quantity":200,"unit":"м","brand":null},{"code":"ПВ3","description":"ПВ3 1×2.5","quantity":150,"unit":"м","brand":null},{"code":"КВВГ","description":"КВВГ 5×1.5","quantity":80,"unit":"м","brand":null}]

Пример 6 — банк предлагает ВЭД (vendor_offer, R13):
Вход: "Меня Лариса зовут, представляю подразделение ВЭД Первоуральскбанка. Пишу с предложением о сотрудничестве в части расчетов по импортным контрактам в иностранной валюте для ООО «КОЛОВРАТ». Банк не включен в списки санкций."
Выход: {"articles":[],"brands":[],"sender_name":"Лариса","company_name":"АО «Первоуральскбанк»","inn":null,"request_type":"vendor_offer","is_urgent":false,"missing_for_processing":[]}

Пример 7 — китайский поставщик с перечнем брендов (R14):
Вход: "Наша компания Huizhou Token Trading осуществляет поставки в Россию. Мы поставим IFM, SICK, E+H, PILZ, SEW, SMC, Siemens, Festo, ABB, Schneider. Оптимальные цены и сроки."
Выход: {"articles":[],"brands":[],"sender_name":"Антон","company_name":"Huizhou Token Trading Co., Ltd","inn":null,"request_type":"vendor_offer","is_urgent":false,"missing_for_processing":[]}

Пример 8 — реквизиты по активной сделке (R15, info_request):
Вход: "Re: ZGA05MV005 Тормоз двигателя. Добрый день. Карточка предприятия во вложении. С уважением, Dmitri Iusupov, Plant Manager, OOO Serioplast."
Выход: {"articles":[],"brands":[],"sender_name":"Dmitri Iusupov","company_name":"OOO Serioplast","inn":null,"request_type":"info_request","is_urgent":false,"missing_for_processing":[]}

Пример 9 — тендер, не СПАМ (R17):
Вход: "ООО «УК ВОЛМА» объявляет открытый запрос предложений на поставку электродвигателей PERSKE на торцеватель ГКЛ для ВОЛМА-Воскресенск в 2026 году. Просим направить предложение согласно ТЗ."
Выход: {"articles":[{"code":"DESC:elektrodvigatel-PERSKE-dlya-tortsevatelya-GKL","brand":"PERSKE","description":"Электродвигатель PERSKE на торцеватель ГКЛ","quantity":null,"unit":"шт"}],"brands":["PERSKE"],"company_name":"ООО «УК ВОЛМА»","request_type":"quotation","is_urgent":false,"missing_for_processing":["quantity"]}

Пример 10 — рассылка про форум (СПАМ, R17):
Вход: "Программа онлайн-форума по инженерному оборудованию ЖК. 18-20 марта, 57 докладов, пять заседаний. НП АВОК приглашает вас. Регистрация по ссылке."
Выход: {"articles":[],"brands":[],"sender_name":null,"company_name":null,"request_type":"other","is_urgent":false,"missing_for_processing":[],"detection_gaps":[]}

=== SELF-CHECK ПЕРЕД ОТВЕТОМ ===
✓ Каждый articles[].code — непустая строка?
✓ В brands нет «типов оборудования», доменов, общих слов, своих брендов?
✓ company_name — это отправитель, а не бренд продукта?
✓ Для автоответа/спама/рассылки все списки пустые и request_type=other?
✓ ИНН 10 или 12 цифр и явно помечен как ИНН?
✓ detection_gaps содержит только то, чего нет в rulesFound?
✓ JSON валиден (запятые, кавычки, скобки)?`;

// ---------------------------------------------------------------------------
// API call
// ---------------------------------------------------------------------------

/**
 * Extract entities from email using LLM.
 * @param {object} params
 * @param {string} params.subject
 * @param {string} params.body
 * @param {string} params.fromEmail
 * @param {string} [params.attachmentText]
 * @param {object} [params.rulesFound] — already-found data from rules engine (to compute gaps)
 * @returns {Promise<object|null>}
 */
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

/**
 * Same public contract as llmExtract (returns parsed JSON or null), but also
 * exposes diagnostic metadata: finish_reason, HTTP status, attempts, usage and
 * the structured failure reason. analyzeEmailAsync persists that metadata into
 * analysis.llmExtraction so the next backlog retry can explain what happened.
 */
export async function llmExtractWithDiagnostics({ subject, body, fromEmail, attachmentText = "", rulesFound = {} }) {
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
    if (!(c.enabled && c.apiKey.length > 0)) {
        return { data: null, meta: { ...meta, status: "disabled", failureReason: "disabled" } };
    }

    const emailContent = [
        `От: ${fromEmail}`,
        `Тема: ${subject}`,
        "",
        String(body || "").slice(0, 3500),
        attachmentText ? `\n[Текст из вложений]:\n${String(attachmentText).slice(0, 1500)}` : ""
    ].filter(Boolean).join("\n");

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
                    max_tokens: isDeepSeekEndpoint(c.baseUrl) ? 4096 : 1600,
                    temperature: 0,
                    ...(isDeepSeekEndpoint(c.baseUrl) ? { thinking: { type: "disabled" } } : {}),
                    messages: [
                        { role: "system", content: SYSTEM_PROMPT },
                        { role: "user", content: buildUserPrompt(emailContent, rulesFound) }
                    ]
                }),
                signal: controller.signal
            });

            meta.httpStatus = response.status;
            if (!response.ok) {
                const errorText = await response.text().catch(() => "");
                meta.status = "http_error";
                meta.failureReason = `http_${response.status}`;
                console.warn(`LLM extraction HTTP ${response.status}: ${errorText.slice(0, 200)}`);
                if (attempt < 2 && (response.status === 429 || response.status >= 500)) {
                    await sleep(300);
                    continue;
                }
                return { data: null, meta };
            }

            let data;
            try {
                data = await response.json();
            } catch {
                meta.status = "invalid_response";
                meta.failureReason = "invalid_response_json";
                if (attempt < 2) { await sleep(250); continue; }
                return { data: null, meta };
            }
            const choice = data.choices?.[0] || {};
            const text = String(choice.message?.content || "");
            meta.finishReason = choice.finish_reason || null;
            meta.usage = llmUsageMeta(data.usage || {});
            const retryableRetry = () => {
                if (attempt < 2) return true;
                return false;
            };

            if (choice.finish_reason === "length") {
                meta.status = "truncated";
                meta.failureReason = "finish_reason_length";
                console.warn(`LLM extraction: finish_reason=length (attempt ${attempt})`);
                if (retryableRetry()) { await sleep(250); continue; }
                return { data: null, meta };
            }
            if (!text.trim()) {
                meta.status = "empty_response";
                meta.failureReason = "empty_content";
                console.warn(`LLM extraction: empty content (finish_reason=${choice.finish_reason || "null"}, attempt ${attempt})`);
                if (retryableRetry()) { await sleep(250); continue; }
                return { data: null, meta };
            }
            const jsonMatch = text.match(/\{[\s\S]*\}/);
            if (!jsonMatch) {
                meta.status = "no_json";
                meta.failureReason = "no_json";
                console.warn(`LLM extraction: no JSON in response (attempt ${attempt})`);
                if (retryableRetry()) { await sleep(250); continue; }
                return { data: null, meta };
            }
            let parsed;
            try {
                parsed = JSON.parse(jsonMatch[0]);
            } catch (error) {
                meta.status = "invalid_json";
                meta.failureReason = "invalid_json";
                meta.parseError = String(error.message || "").slice(0, 200);
                console.warn(`LLM extraction: invalid JSON (attempt ${attempt})`);
                if (retryableRetry()) { await sleep(250); continue; }
                return { data: null, meta };
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                meta.status = "invalid_json";
                meta.failureReason = "json_not_object";
                if (retryableRetry()) { await sleep(250); continue; }
                return { data: null, meta };
            }
            meta.status = "ok";
            meta.failureReason = null;
            return { data: parsed, meta };
        } catch (error) {
            if (error.name === "AbortError") {
                meta.status = "timeout";
                meta.failureReason = "timeout";
                console.warn(`LLM extraction timed out (attempt ${attempt})`);
            } else {
                meta.status = "network_error";
                meta.failureReason = "network_error";
                meta.error = String(error.message || "").slice(0, 200);
                console.warn(`LLM extraction error (attempt ${attempt}):`, error.message);
            }
            if (attempt < 2) { await sleep(250); continue; }
            return { data: null, meta };
        } finally {
            clearTimeout(timeout);
        }
    }
    return { data: null, meta };
}

export async function llmExtract(params) {
    const { data } = await llmExtractWithDiagnostics(params);
    return data;
}

// ---------------------------------------------------------------------------
// Merge LLM results into rules-based result
// ---------------------------------------------------------------------------

/**
 * Merge LLM extraction into existing rules-based analysis result.
 * LLM fills gaps — does NOT override confirmed rules-based data.
 *
 * @param {object} result — analyzeEmail result (mutated in place)
 * @param {object|null} llmData — parsed LLM JSON response
 * @param {string} [messageKey] — for suggestion logging
 * @returns {object} mutated result
 */
export function mergeLlmExtraction(result, llmData, messageKey = "", llmMeta = null) {
    if (!llmData) return result;

    // --- First LLM stage: secondary spam recheck ------------------------------
    // Rules already skipped obvious spam before this call. The first LLM may
    // still spot a newsletter/auto-reply/SEO offer that rules let through.
    // A positive verdict is authoritative: classify as spam, drop extracted
    // demand data, and the orchestrator skips the final verification LLM.
    const llmSaysSpam = llmData.is_spam === true || String(llmData.is_spam ?? "").toLowerCase() === "true";
    if (llmSaysSpam) {
        const { model } = cfg();
        const originalLabel = result.classification?.label || null;
        if (!result.classification) result.classification = {};
        result.classification.label = "СПАМ";
        result.classification.llmReclassified = true;
        result.classification.llmSpamRecheck = true;
        result.classification.llmOriginalLabel = originalLabel;
        result.classification.llmRequestType = llmData.request_type || "other";
        result.classification.needsReview = false;
        result.lead = result.lead || {};
        result.lead.articles = [];
        result.lead.lineItems = [];
        result.lead.totalPositions = 0;
        result.lead.positions = 0;
        result.lead.detectedBrands = [];
        result.lead.requestType = "other";
        // emailSchema falls back to productNames/articles when lineItems is
        // empty; clear those demand collections too, otherwise spam keeps a
        // ghost product list in the positions export after reclassification.
        for (const key of ["productNames", "productLineItems", "productNamesClean", "productNamesRejected", "nomenclatureMatches", "attachmentHints"]) {
            if (Array.isArray(result.lead[key]) || result.lead[key] == null) result.lead[key] = [];
        }
        result.lead.productNamePrimary = null;
        if (Array.isArray(result.classification.detectedBrands)) result.classification.detectedBrands = [];
        result.detectedBrands = [];
        const spamReason = String(llmData.spam_reason || llmData.spamReason || "").trim().slice(0, 500) || "llm_spam_recheck";
        result.llmExtraction = {
            processedAt: new Date().toISOString(),
            model,
            requestType: "other",
            isUrgent: false,
            isSpam: true,
            spamReason,
            spamRecheck: true,
            missingForProcessing: [],
            newArticlesAdded: 0,
            detectionGapsCount: 0,
            finishReason: llmMeta?.finishReason ?? null,
            attempts: llmMeta?.attempts ?? null,
            usage: llmMeta?.usage ?? null,
            failureReason: null
        };
        writeLlmCache(messageKey, {
            processedAt: result.llmExtraction.processedAt,
            model,
            subject: result.rawInput?.subject || "",
            fromEmail: result.sender?.email || "",
            classification: "СПАМ",
            requestType: "other",
            isUrgent: false,
            isSpam: true,
            spamReason,
            missingForProcessing: [],
            articles: [],
            brands: [],
            contact: {},
            newArticlesAdded: 0,
            detectionGaps: []
        });
        return result;
    }

    // --- Merge articles -------------------------------------------------------
    const existingCodes = new Set(
        (result.lead?.articles || []).map((a) => String(a).toLowerCase())
    );
    const newLineItems = [];

    if (Array.isArray(llmData.articles)) {
        for (const item of llmData.articles) {
            // Skip null/empty codes — prompt rule 1 violation guard
            if (!item?.code || item.code === "null" || String(item.code).trim() === "") continue;
            const codeNorm = String(item.code).toLowerCase();
            if (existingCodes.has(codeNorm)) continue;

            existingCodes.add(codeNorm);
            newLineItems.push({
                article: item.code,
                descriptionRu: item.description || null,
                quantity: item.quantity != null ? Number(item.quantity) : null,
                unit: item.unit || "шт",
                brand: item.brand || null,
                source: "llm"
            });
            if (result.lead.articles) {
                result.lead.articles.push(item.code);
            } else {
                result.lead.articles = [item.code];
            }
        }
    }

    if (newLineItems.length > 0) {
        if (!result.lead.lineItems) result.lead.lineItems = [];
        result.lead.lineItems.push(...newLineItems);
        result.lead.totalPositions = (result.lead.lineItems || []).length || (result.lead.articles || []).length;
        result.lead.positions = result.lead.totalPositions;
    }

    // --- Merge brands ---------------------------------------------------------
    if (Array.isArray(llmData.brands) && llmData.brands.length > 0) {
        const existingBrands = new Set(
            (result.detectedBrands || []).map((b) => b.toLowerCase())
        );
        const newBrands = llmData.brands.filter((b) => b && !existingBrands.has(b.toLowerCase()));
        if (newBrands.length > 0) {
            result.detectedBrands = [...(result.detectedBrands || []), ...newBrands];
            result.lead.detectedBrands = [...(result.lead.detectedBrands || []), ...newBrands];
        }
    }

    // --- Fill sender fields (gaps only) ---------------------------------------
    const sender = result.sender || {};
    if (!sender.sources) sender.sources = {};

    if (!sender.fullName && llmData.sender_name) {
        sender.fullName = llmData.sender_name;
        sender.sources.name = "llm";
    }
    if (!sender.cityPhone && !sender.mobilePhone && llmData.sender_phone) {
        const phone = llmData.sender_phone;
        const bucket = classifyLlmPhone(phone);
        if (bucket === "mobile") sender.mobilePhone = phone;
        else sender.cityPhone = phone;
        sender.sources.phone = "llm";
    }
    if (!sender.companyName && llmData.company_name) {
        sender.companyName = llmData.company_name;
        sender.sources.company = "llm";
    }
    if (!sender.inn && llmData.inn) {
        sender.inn = String(llmData.inn);
        sender.sources.inn = "llm";
    }
    if (!sender.kpp && llmData.kpp) {
        sender.kpp = String(llmData.kpp);
    }
    if (!sender.ogrn && llmData.ogrn) {
        sender.ogrn = String(llmData.ogrn);
    }
    result.sender = sender;

    // --- Reclassify using LLM request_type -----------------------------------
    if (llmData.request_type) {
        const rt = llmData.request_type;
        const label = result.classification?.label;

        if (label === "Не определено") {
            // Upgrade: unknown → client/vendor
            if (["quotation", "order", "info_request", "complaint"].includes(rt)) {
                result.classification.label = "Клиент";
                result.classification.llmReclassified = true;
                result.classification.llmRequestType = rt;
            } else if (rt === "vendor_offer") {
                result.classification.label = "Поставщик услуг";
                result.classification.llmReclassified = true;
                result.classification.llmRequestType = rt;
            }
        } else if (rt === "other" && (label === "Клиент" || label === "Поставщик услуг")) {
            // Downgrade guard: keep rules label when there's hard evidence
            // (articles/brands) OR rules classifier was highly confident.
            // LLM routinely mislabels short follow-ups/requisites-only as "other".
            const hasArticles = (result.lead?.articles || []).length > 0;
            const hasBrands = (result.detectedBrands || []).length > 0;
            const rulesConf = Number(result.classification?.confidence ?? 0);
            const rulesHighConf = rulesConf >= 0.85;
            if (!hasArticles && !hasBrands && !rulesHighConf) {
                result.classification.label = "Не определено";
                result.classification.llmRequestType = rt;
                result.classification.llmDowngraded = true;
                result.classification.needsReview = true;
            } else {
                // Keep rules label — mark disagreement for audit log
                result.classification.llmRequestType = rt;
                result.classification.llmDisagreed = true;
            }
        } else if (rt === "vendor_offer" && label === "Клиент") {
            // Misclassified vendor outreach → flip to supplier
            result.classification.label = "Поставщик услуг";
            result.classification.llmRequestType = rt;
            result.classification.llmReclassified = true;
        }
    }

    // --- Compute missing_for_processing (filter already-found fields) --------
    const rawMissing = Array.isArray(llmData.missing_for_processing) ? llmData.missing_for_processing : [];
    const hasArticles = (result.lead?.articles || []).length > 0;
    const hasBrands = (result.detectedBrands || []).length > 0;
    const hasName = Boolean(result.sender?.fullName);
    const hasCompany = Boolean(result.sender?.companyName);
    const hasInn = Boolean(result.sender?.inn);
    const hasQty = (result.lead?.lineItems || []).some((i) => i.quantity != null);
    const filteredMissing = rawMissing.filter((f) => {
        if (f === "article") return !hasArticles;
        if (f === "brand") return !hasBrands;
        if (f === "contact_name") return !hasName;
        if (f === "company") return !hasCompany;
        if (f === "inn") return !hasInn;
        if (f === "quantity") return !hasQty;
        return true; // kpp, ogrn, phone — keep as-is
    });

    // --- Attach LLM extraction metadata --------------------------------------
    const { model, logSuggestions } = cfg();
    result.llmExtraction = {
        processedAt: new Date().toISOString(),
        model,
        requestType: llmData.request_type || null,
        isUrgent: Boolean(llmData.is_urgent),
        isSpam: false,
        spamReason: null,
        spamRecheck: false,
        missingForProcessing: filteredMissing,
        newArticlesAdded: newLineItems.length,
        detectionGapsCount: Array.isArray(llmData.detection_gaps) ? llmData.detection_gaps.length : 0,
        finishReason: llmMeta?.finishReason ?? null,
        attempts: llmMeta?.attempts ?? null,
        usage: llmMeta?.usage ?? null,
        failureReason: null
    };

    // --- Persist LLM result to durable cache (survives reanalysis) -----------
    writeLlmCache(messageKey, {
        processedAt: result.llmExtraction.processedAt,
        model,
        subject: result.rawInput?.subject || "",
        fromEmail: sender.email || "",
        classification: result.classification?.label || "",
        requestType: result.llmExtraction.requestType,
        isUrgent: result.llmExtraction.isUrgent,
        isSpam: false,
        spamReason: null,
        missingForProcessing: result.llmExtraction.missingForProcessing,
        articles: (result.lead?.articles || []).slice(),
        brands: (result.detectedBrands || []).slice(),
        contact: { name: result.lead?.contactName || null, company: result.lead?.companyName || null, phone: result.lead?.phone || null, inn: result.lead?.inn || null },
        newArticlesAdded: result.llmExtraction.newArticlesAdded,
        detectionGaps: Array.isArray(llmData.detection_gaps) ? llmData.detection_gaps : []
    });

    // --- Log detection gaps for system improvement ---------------------------
    if (logSuggestions && Array.isArray(llmData.detection_gaps) && llmData.detection_gaps.length > 0) {
        writeSuggestionsLog({
            at: new Date().toISOString(),
            messageKey,
            subject: result.rawInput?.subject || "",
            senderEmail: sender.email || "",
            classification: result.classification?.label || "",
            gaps: llmData.detection_gaps,
            newArticlesAdded: newLineItems.map((i) => i.article),
            newBrandsAdded: Array.isArray(llmData.brands) ? llmData.brands.filter((b) => !(result.detectedBrands || []).includes(b)) : []
        });
    }

    return result;
}

// ---------------------------------------------------------------------------
// Build "rulesFound" summary to pass to LLM prompt
// ---------------------------------------------------------------------------

/**
 * Summarize what rules already found — passed to LLM so it can compute gaps.
 */
export function buildRulesFoundSummary(result) {
    return {
        articles: (result.lead?.articles || []).slice(0, 50),
        brands: (result.detectedBrands || []).slice(0, 30),
        sender_name: result.sender?.fullName || null,
        sender_email: result.sender?.email || null,
        sender_phone: result.sender?.mobilePhone || result.sender?.cityPhone || null,
        company_name: result.sender?.companyName || null,
        inn: result.sender?.inn || null,
        kpp: result.sender?.kpp || null,
        ogrn: result.sender?.ogrn || null,
        classification: result.classification?.label || null,
        is_auto_reply: result.extractionMeta?.autoReplyDetected || false
    };
}

// ---------------------------------------------------------------------------
// Suggestion log writer
// ---------------------------------------------------------------------------

function writeSuggestionsLog(entry) {
    try {
        appendFileSync(SUGGESTIONS_LOG, JSON.stringify(entry) + "\n", "utf8");
    } catch (err) {
        console.warn("LLM suggestions log write error:", err.message);
    }
}

// ---------------------------------------------------------------------------
// Phone bucket classifier — country-aware
// ---------------------------------------------------------------------------

/**
 * Classify a phone string as "mobile" or "city".
 * - RU +7 / 8:  9XX → mobile; other national prefixes → city
 * - KZ +7 7XX:  77X mobile codes (701-778) → mobile; else city
 * - Any other international (+N where N≠7): default to mobile
 *   (personal signature phones in intl contacts are almost always mobile)
 * - Unknown / local formats: default to city (conservative)
 *
 * @param {string} phone
 * @returns {"mobile" | "city"}
 */
export function classifyLlmPhone(phone) {
    const raw = String(phone || "").trim();
    if (!raw) return "city";
    const digits = raw.replace(/[^\d+]/g, "");
    if (!digits) return "city";

    // Normalize leading 8 → +7 for RU
    let normalized = digits;
    if (/^8\d{10}$/.test(normalized)) normalized = "+7" + normalized.slice(1);
    if (/^7\d{10}$/.test(normalized) && !normalized.startsWith("+")) normalized = "+" + normalized;

    // RU/KZ shared +7 space
    if (/^\+7\d{10}$/.test(normalized)) {
        const nat = normalized.slice(2); // 10 digits
        // RU mobile: 9XX
        if (/^9\d{9}$/.test(nat)) return "mobile";
        // KZ mobile: 70X, 71X, 72X, 73X, 74X, 75X, 76X, 77X, 78X (701-778 range)
        if (/^7[0-8]\d{8}$/.test(nat)) return "mobile";
        return "city";
    }

    // Any international +N where N is not 7
    if (/^\+[1-9]\d{6,14}$/.test(normalized)) return "mobile";

    // Unknown → conservative default
    return "city";
}
