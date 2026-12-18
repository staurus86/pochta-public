// email-schema-pdf.test.js
// PDF e-mail_18.12.26 schema regression suite: envelope (To/Cc), body text fields,
// attachments categories, OKVED, signature parts, EDO operators, postscript brands,
// confidentiality, multibrand, purchase/payment terms and stock preference.

import { test } from "node:test";
import assert from "node:assert/strict";

import { analyzeEmail } from "../src/services/email-analyzer.js";
import { extractOkvedEntries } from "../src/services/attachment-content.js";
import {
    parseAddressList,
    parseNameParts,
    detectEdoOperators,
    detectConfidentiality,
    extractCommercialTerms,
    classifyAttachmentKind,
    buildEmailSchema
} from "../src/services/email-schema-extractor.js";
import { buildSiderusCrmPayload } from "../src/services/siderus-crm-sender.js";

const PROJECT = {
    id: "project-test-schema",
    name: "Test schema project",
    mailbox: "inbox@example.com",
    brands: ["ABB", "Schneider Electric"],
    managerPool: { defaultMop: "A", defaultMoz: "B", brandOwners: [] },
    knownCompanies: []
};

const SAMPLE_EMAIL = {
    fromName: "Иванов Иван Иванович",
    fromEmail: "ivanov@example.ru",
    to: "sales@example.ru",
    cc: "boss@example.ru, other@example.ru",
    subject: "Запрос КП: автоматические выключатели",
    body: [
        "Здравствуйте!",
        "Просим выставить КП на автоматические выключатели:",
        "1. Автоматический выключатель ABB S203-C16, 16А, 3P - 10 шт.",
        "2. Контактор Schneider Electric LC1D18M7 - 5 шт.",
        "Условия оплаты: безнал, отсрочка 30 дней. Нужно из наличия.",
        "С уважением,",
        "Иванов Иван Иванович",
        "Инженер по закупкам",
        "ООО Ромашка",
        "Тел.: +7 (495) 123-45-67 доб. 123, моб. +7 (916) 555-66-77",
        "ЭДО: Контур.Диадок",
        "Бренды, по которым мы наиболее активно работаем. ABB, Schneider Electric",
        "Данное письмо конфиденциально."
    ].join("\n"),
    attachments: []
};

test("PDF schema: To/Cc envelope is stored in emailSchema", () => {
    const analysis = analyzeEmail(PROJECT, SAMPLE_EMAIL);
    const envelope = analysis.emailSchema.envelope;
    assert.equal(envelope.to.length, 1);
    assert.equal(envelope.to[0].email, "sales@example.ru");
    assert.equal(envelope.cc.length, 2);
    assert.deepEqual(envelope.cc.map((a) => a.email), ["boss@example.ru", "other@example.ru"]);
});

test("PDF schema: body text has article, brand, name, description, qty and multibrand", () => {
    const analysis = analyzeEmail(PROJECT, SAMPLE_EMAIL);
    const text = analysis.emailSchema.body.text;
    assert.equal(text.items.length, 2);
    const first = text.items.find((item) => item.article === "S203-C16");
    assert.ok(first, "first position must exist");
    assert.equal(first.brand, "ABB");
    assert.equal(first.quantity, 10);
    assert.equal(first.unit, "шт");
    assert.ok(first.name, "product name must be separated from description");
    assert.ok(first.description, "raw line description must be kept");
    assert.equal(text.multiBrand, true);
    assert.equal(analysis.lead.multiBrand, true);
    assert.deepEqual(text.brands.sort(), ["ABB", "Schneider Electric"]);
});

test("PDF schema: purchase/payment terms and stock preference are extracted without job-title noise", () => {
    const analysis = analyzeEmail(PROJECT, SAMPLE_EMAIL);
    const text = analysis.emailSchema.body.text;
    assert.ok(text.purchaseAndPaymentTerms.some((t) => /отсрочка/i.test(t)), "payment terms present");
    assert.ok(!text.purchaseAndPaymentTerms.some((t) => /Инженер по закупкам/i.test(t)), "job title must not leak into terms");
    assert.equal(text.wantsInStock, true);
    assert.equal(text.stockPreference, "in_stock");
    assert.equal(analysis.lead.wantsInStock, true);
});

test("PDF schema: signature FIO parts, phones, company, EDO, postscript brands, confidentiality", () => {
    const analysis = analyzeEmail(PROJECT, SAMPLE_EMAIL);
    const signature = analysis.emailSchema.signature;
    assert.equal(signature.lastName, "Иванов");
    assert.equal(signature.firstName, "Иван");
    assert.equal(signature.patronymic, "Иванович");
    assert.equal(signature.position, "Инженер по закупкам");
    assert.equal(signature.phone.city, "+7 (495) 123-45-67");
    assert.equal(signature.phone.extension, "123");
    assert.equal(signature.phone.mobile, "+7 (916) 555-66-77");
    assert.equal(signature.company.name, "ООО Ромашка");
    assert.deepEqual(signature.edoOperators, ["Контур"]);
    assert.ok(signature.postscriptBrands.includes("ABB"));
    assert.equal(signature.confidentiality, true);
    assert.equal(analysis.sender.firstName, "Иван");
    assert.equal(analysis.sender.lastName, "Иванов");
    assert.equal(analysis.sender.patronymic, "Иванович");
    assert.equal(analysis.sender.confidentiality, true);
    assert.deepEqual(analysis.sender.edoOperators, ["Контур"]);
});

test("PDF schema: contract / EDO / stock edge cases avoid false positives", () => {
    assert.deepEqual(parseAddressList('"Иванов, Иван" <ivan@example.ru>, second@example.ru'), [
        { name: "Иванов, Иван", email: "ivan@example.ru" },
        { name: null, email: "second@example.ru" }
    ]);
    assert.deepEqual(parseNameParts("Ivan Petrov"), { firstName: "Ivan", lastName: "Petrov", patronymic: null });
    assert.deepEqual(parseNameParts("Петрова Анна Сергеевна"), { firstName: "Анна", lastName: "Петрова", patronymic: "Сергеевна" });
    // Word order and feminine surnames are resolved without relying on "surname first".
    assert.deepEqual(parseNameParts("Елена Денисова"), { firstName: "Елена", lastName: "Денисова", patronymic: null });
    assert.deepEqual(parseNameParts("Алина Иванова"), { firstName: "Алина", lastName: "Иванова", patronymic: null });
    assert.deepEqual(parseNameParts("Иванова Алина"), { firstName: "Алина", lastName: "Иванова", patronymic: null });
    assert.deepEqual(parseNameParts("Иванов Иван"), { firstName: "Иван", lastName: "Иванов", patronymic: null });
    assert.deepEqual(parseNameParts("Сон Александр"), { firstName: "Александр", lastName: "Сон", patronymic: null });
    assert.deepEqual(parseNameParts("Валерия Александровна Ю."), { firstName: "Валерия", lastName: "Ю", patronymic: "Александровна" });
    // Non-person display names and signature tails must not become FIO parts.
    assert.deepEqual(parseNameParts("B2b-Center"), { firstName: null, lastName: null, patronymic: null });
    assert.deepEqual(parseNameParts("Https://kim.tektorg.ru"), { firstName: null, lastName: null, patronymic: null });
    assert.deepEqual(parseNameParts("Александр Из Stoking"), { firstName: "Александр", lastName: null, patronymic: null });

    assert.deepEqual(detectEdoOperators("Контур редуктора 100 мм"), []);
    assert.deepEqual(detectEdoOperators("Работаем через ЭДО СБИС"), ["СБИС"]);
    assert.deepEqual(detectEdoOperators("Отчётность: Астрал Отчет"), ["Астрал"]);
    assert.deepEqual(detectEdoOperators("Diadoc / СБИС / Астрал"), ["Контур", "СБИС", "Астрал"]);

    assert.equal(detectConfidentiality("Обычное письмо с реквизитами"), false);
    assert.equal(detectConfidentiality("Коммерческая тайна. Не подлежит разглашению."), true);

    const onOrder = extractCommercialTerms("Нужно только под заказ, срок поставки 30 дней.");
    assert.equal(onOrder.wantsInStock, false);
    assert.equal(onOrder.stockPreference, "on_order");
});

test("PDF schema: terms/stock ignore form boilerplate, marketing copy and quoted history", () => {
    const formOnly = extractCommercialTerms([
        'Заполнена форма "Товар под заказ" на сайте SIDERUS (8477)',
        "Имя посетителя: Игорь",
        "Телефон: +7 999 000-00-00",
        "Запрос отправлен: 20.04.2026"
    ].join("\n"));
    assert.equal(formOnly.wantsInStock, null);
    assert.equal(formOnly.stockPreference, null);
    assert.deepEqual(formOnly.purchaseAndPaymentTerms, []);

    const askAvailability = extractCommercialTerms("Здравствуйте! Подскажите наличие и срок поставки фильтра FG 80.");
    assert.equal(askAvailability.wantsInStock, true);
    assert.equal(askAvailability.stockPreference, "in_stock");
    assert.ok(askAvailability.purchaseTerms.length > 0);

    const explicitlyOnOrder = extractCommercialTerms("Нужен товар только под заказ, наличие не обязательно.");
    assert.equal(explicitlyOnOrder.wantsInStock, false);
    assert.equal(explicitlyOnOrder.stockPreference, "on_order");

    const fromStockNo = extractCommercialTerms("Из наличия не нужно, интересует только под заказ.");
    assert.equal(fromStockNo.wantsInStock, false);
    assert.equal(fromStockNo.stockPreference, "on_order");

    const quotedHistory = extractCommercialTerms([
        "Спасибо, вопрос решён.",
        "From: SIDERUS <info@siderus.ru>",
        "Sent: Tuesday, April 14, 2026 10:00 AM",
        "В наличии нет, можем поставить под заказ. Срок поставки 10 дней, предоплата 50%."
    ].join("\n"));
    assert.equal(quotedHistory.wantsInStock, null);
    assert.deepEqual(quotedHistory.purchaseAndPaymentTerms, []);

    const marketing = extractCommercialTerms([
        "Уважаемые поставщики, приглашаем вас к участию в закупке.",
        "Поставщик несёт ответственность за получение лицензий при осуществлении поставки.",
        "Раньше, чтобы собрать всё необходимое, приходилось заказывать у десятки поставщиков:",
        "В наличии большой выбор пластикового трубопровода! Звоните!"
    ].join("\n"));
    assert.deepEqual(marketing.purchaseAndPaymentTerms, []);
    assert.equal(marketing.wantsInStock, null);

    const structured = extractCommercialTerms("Работаем с НДС, отсрочка 30 дней, доставка до склада за наш счет. Уточните сроки поставки и форму оплаты.");
    assert.ok(structured.paymentTerms.some((t) => /отсрочка/i.test(t)));
    assert.ok(structured.purchaseTerms.some((t) => /доставка/i.test(t)));
    assert.ok(structured.paymentTerms.some((t) => /форму оплаты/i.test(t)));
    assert.ok(structured.purchaseTerms.some((t) => /сроки поставки/i.test(t)));
});

test("PDF schema: attachment categories and requisites OKVED extraction", () => {
    assert.equal(classifyAttachmentKind({ filename: "photo.jpg", contentType: "image/jpeg" }), "photo");
    assert.equal(classifyAttachmentKind({ filename: "video.mp4", contentType: "video/mp4" }), "video");
    assert.equal(classifyAttachmentKind({ filename: "spec.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "table");
    assert.equal(classifyAttachmentKind({ filename: "Реквизиты_ООО.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }), "requisites");
    assert.equal(classifyAttachmentKind({ filename: "letter.pdf", contentType: "application/pdf" }), "text");

    const okved = extractOkvedEntries("ОКВЭД 46.69.5 Торговля оптовая производственным оборудованием\nКПП 770801001");
    assert.deepEqual(okved[0], { code: "46.69.5", title: "Торговля оптовая производственным оборудованием" });
    // Table/multiline layouts: label line, code line, title on the next line.
    assert.deepEqual(extractOkvedEntries("ОКВЭД\n46.69.5\nТорговля оптовая прочими машинами и оборудованием\nИНН 7701234567"), [
        { code: "46.69.5", title: "Торговля оптовая прочими машинами и оборудованием" }
    ]);
    assert.deepEqual(extractOkvedEntries("Основной вид деятельности: 28.15.1 Производство редукторов\nОГРН 1027700000000"), [
        { code: "28.15.1", title: "Производство редукторов" }
    ]);
    assert.deepEqual(extractOkvedEntries("Код ОКВЭД: 33.12\nРемонт машин и оборудования"), [
        { code: "33.12", title: "Ремонт машин и оборудования" }
    ]);
    // Requisites on the same line must not become the OKVED title.
    assert.deepEqual(extractOkvedEntries("ОКВЭД 46.69.5 ИНН 7712345678 КПП 771201001"), [
        { code: "46.69.5", title: null }
    ]);
    assert.equal(classifyAttachmentKind({ filename: "video.mp4", contentType: "video/mp4" }), "video");
    assert.equal(classifyAttachmentKind({ filename: "Карта предприятия ООО ПТП.docx" }), "requisites");

    const inferred = buildEmailSchema({
        sender: { fullName: "Иванов Иван", email: "ivanov@example.ru" },
        lead: {
            detectedBrands: ["ABB"],
            lineItems: [{ article: "S203-C16", descriptionRu: "Автоматический выключатель ABB S203-C16 - 3 шт", quantity: 3, unit: "шт" }]
        },
        subject: "Запрос",
        body: "Прошу КП.",
        signature: ""
    });
    assert.equal(inferred.body.text.items[0].brand, "ABB");
    assert.equal(inferred.body.text.items[0].name, "Автоматический выключатель ABB");
    assert.equal(inferred.body.text.items[0].description, "Автоматический выключатель ABB S203-C16 - 3 шт");
    assert.equal(inferred.body.text.multiBrand, false);

    const schema = buildEmailSchema({
        sender: { fullName: "Петров Пётр Петрович", position: "Директор", okved: "46.69.5", okvedTitle: "Торговля оптовая оборудованием" },
        lead: { detectedBrands: ["ABB"], articles: ["S203-C16"], lineItems: [], productNames: [] },
        subject: "Тест",
        body: "Добрый день!",
        signature: "",
        fromEmail: "petrov@example.ru",
        attachmentAnalysis: {
            files: [
                { filename: "Реквизиты.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 100, category: "requisites", detectedInn: ["7701234567"], detectedKpp: ["770801001"], detectedOkved: [{ code: "46.69.5", title: "Торговля оптовая оборудованием" }] },
                { filename: "photo.png", contentType: "image/png", size: 50 },
                { filename: "spec.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 200 }
            ]
        }
    });
    assert.equal(schema.body.attachments.requisites.length, 1);
    assert.deepEqual(schema.body.attachments.requisites[0].okved, [{ code: "46.69.5", title: "Торговля оптовая оборудованием" }]);
    assert.equal(schema.body.attachments.photos.length, 1);
    assert.equal(schema.body.attachments.tables.length, 1);
    assert.equal(schema.signature.company.okved, "46.69.5");
});

test("PDF schema: CRM payload exposes new schema fields and attachment types", () => {
    const analysis = analyzeEmail(PROJECT, {
        ...SAMPLE_EMAIL,
        attachments: ["photo.png", "spec.xlsx"],
        attachmentFiles: [
            { filename: "photo.png", safeName: "photo.png", contentType: "image/png", size: 120 },
            { filename: "spec.xlsx", safeName: "spec.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 400 }
        ]
    });
    analysis.sender.okved = "46.69.5";
    analysis.sender.okvedTitle = "Торговля оптовая оборудованием";
    const message = {
        id: "msg-1",
        messageKey: "msg-1",
        subject: SAMPLE_EMAIL.subject,
        from: "Иванов Иван Иванович <ivanov@example.ru>",
        to: "sales@example.ru",
        cc: "boss@example.ru",
        mailbox: "inbox@example.com",
        attachmentFiles: [
            { filename: "photo.png", safeName: "photo.png", contentType: "image/png", size: 120 },
            { filename: "spec.xlsx", safeName: "spec.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 400 }
        ],
        analysis
    };
    const payload = buildSiderusCrmPayload(PROJECT, message, "https://example.test", "tok");
    assert.equal(payload.recipient, "sales@example.ru");
    assert.equal(payload.copy, "boss@example.ru");
    assert.equal(payload.first_name, "Иван");
    assert.equal(payload.last_name, "Иванов");
    assert.equal(payload.patronymic, "Иванович");
    assert.equal(payload.okved, "46.69.5");
    assert.equal(payload.okved_title, "Торговля оптовая оборудованием");
    assert.deepEqual(payload.edo_operators, ["Контур"]);
    assert.equal(payload.confidentiality, true);
    assert.equal(payload.is_multibrand, true);
    assert.ok(payload.purchase_and_payment_terms.some((t) => /отсрочка/i.test(t)));
    assert.equal(payload.wants_in_stock, true);
    assert.equal(payload.stock_preference, "in_stock");
    assert.ok(payload.signature_brands.includes("ABB"));
    assert.equal(payload.order_from_mail.length, 2);
    assert.ok(payload.order_from_mail.every((row) => row.name && row.unit === "шт"));
    assert.deepEqual(payload.attachments.map((a) => a.attachment_type), ["photo", "table"]);
    assert.ok(payload.attachments.every((a) => a.download_url));
    assert.deepEqual(payload.recipients, [{ name: null, email: "sales@example.ru" }]);
    assert.deepEqual(payload.copy_recipients, [{ name: null, email: "boss@example.ru" }]);
    assert.ok(payload.payment_terms.some((t) => /отсрочка/i.test(t)));
    assert.deepEqual(payload.purchase_terms, []);
});

test("PDF schema: CRM payload merges attachment analysis metadata for requisites", () => {
    const analysis = analyzeEmail(PROJECT, SAMPLE_EMAIL);
    analysis.attachmentAnalysis = {
        files: [
            {
                filename: "Реквизиты_ООО.docx",
                safeName: "Реквизиты_ООО.docx",
                contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                size: 512,
                category: "requisites",
                detectedInn: ["7701234567"],
                detectedKpp: ["770801001"],
                detectedOkved: [{ code: "46.69.5", title: "Торговля оптовая производственным оборудованием" }]
            }
        ]
    };
    const message = {
        id: "msg-requisites",
        messageKey: "msg-requisites",
        subject: SAMPLE_EMAIL.subject,
        from: "Иванов Иван Иванович <ivanov@example.ru>",
        mailbox: "inbox@example.com",
        attachmentFiles: [
            {
                filename: "Реквизиты_ООО.docx",
                safeName: "Реквизиты_ООО.docx",
                contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                size: 512
            }
        ],
        analysis
    };
    const payload = buildSiderusCrmPayload(PROJECT, message, "https://example.test", "tok");
    assert.equal(payload.attachments.length, 1);
    assert.equal(payload.attachments[0].attachment_type, "requisites");
    assert.deepEqual(payload.attachments[0].requisites, {
        inn: ["7701234567"],
        kpp: ["770801001"],
        okved: [{ code: "46.69.5", title: "Торговля оптовая производственным оборудованием" }]
    });
});
