import test from "node:test";
import assert from "node:assert/strict";
import { applyVerifierSuggestedCorrections, isLlmRepairEnabled } from "../src/services/llm-repair.js";

test("repair flag is off unless LLM_REPAIR_ENABLED=true", () => {
    const saved = process.env.LLM_REPAIR_ENABLED;
    try {
        delete process.env.LLM_REPAIR_ENABLED;
        assert.equal(isLlmRepairEnabled(), false);
        process.env.LLM_REPAIR_ENABLED = "TRUE";
        assert.equal(isLlmRepairEnabled(), true);
    } finally {
        if (saved === undefined) delete process.env.LLM_REPAIR_ENABLED;
        else process.env.LLM_REPAIR_ENABLED = saved;
    }
});

test("applies structured verifier corrections to sender, articles, brands and request type", () => {
    const analysis = {
        classification: { label: "Клиент", detectedBrands: ["Profibus"] },
        detectedBrands: ["Profibus"],
        sender: {
            fullName: "Максим Версия", firstName: "Максим", lastName: "Версия", companyName: "ООО Старая", inn: "1111111111", kpp: "222222222",
            mobilePhone: "+7 900 000-00-00", sources: {}
        },
        lead: {
            requestType: "other",
            articles: ["027B0921", "DESC:027b0921-4000907351"], lineItems: [
                { article: "027B0921", brand: "Danfoss", descriptionRu: "Клапан", quantity: 1, unit: "шт", source: "body" },
                { article: "DESC:027b0921-4000907351", brand: null, descriptionRu: "Клапан 027B0921 16 шт", quantity: 16, unit: "шт", source: "freetext" }
            ],
            productNames: [{ article: "027B0921", name: "Клапан" }], productLineItems: [{ article: "027B0921" }],
            productNamePrimary: "Клапан", totalPositions: 2, positions: 2, detectedBrands: ["Profibus"]
        },
        llmExtraction: { processedAt: "2026-12-23T10:00:00.000Z", requestType: "other", isUrgent: false }
    };
    const verification = {
        suggestedCorrections: {
            request_type: "quotation", is_urgent: true,
            sender: { company_name: "ООО «Версия»", inn: "4826108929", kpp: "481701001", phone: "+7 960 159 63 95", name: "Земесев Максим Сергеевич" },
            articles: [{ code: "027B0921", brand: "Danfoss", description: "Пилотный клапан CVP-M (4-28 бар)", quantity: 16, unit: "шт" }],
            brands: ["Danfoss"]
        }
    };
    const report = applyVerifierSuggestedCorrections(analysis, verification);
    assert.equal(report.applied, true);
    assert.equal(analysis.sender.companyName, "ООО «Версия»");
    assert.equal(analysis.sender.inn, "4826108929");
    assert.equal(analysis.sender.kpp, "481701001");
    assert.equal(analysis.sender.fullName, "Земесев Максим Сергеевич");
    assert.equal(analysis.sender.firstName, null);
    assert.equal(analysis.sender.mobilePhone, "+7 960 159 63 95");
    assert.equal(analysis.sender.cityPhone, null);
    assert.equal(analysis.lead.requestType, "quotation");
    assert.equal(analysis.llmExtraction.requestType, "quotation");
    assert.equal(analysis.llmExtraction.isUrgent, true);
    assert.equal(analysis.lead.lineItems.length, 1);
    assert.equal(analysis.lead.lineItems[0].quantity, 16);
    assert.equal(analysis.lead.lineItems[0].source, "llm_verifier_repair");
    assert.deepEqual(analysis.lead.articles, ["027B0921"]);
    assert.equal(analysis.lead.totalPositions, 1);
    assert.deepEqual(analysis.detectedBrands, ["Danfoss"]);
    assert.deepEqual(analysis.lead.detectedBrands, ["Danfoss"]);
    assert.deepEqual(analysis.lead.productNames, []);
    assert.equal(analysis.lead.productNamePrimary, null);
    assert.ok(report.changed.includes("sender.inn"));
    assert.ok(report.changed.includes("articles"));
    assert.ok(report.changed.includes("brands"));
});

test("an empty suggested articles array never wipes existing positions", () => {
    const analysis = {
        classification: { label: "Клиент" }, sender: { sources: {} }, detectedBrands: [],
        lead: { lineItems: [{ article: "AP025", descriptionRu: "Насос", quantity: 5, unit: "шт" }], articles: ["AP025"] },
        llmExtraction: { requestType: "quotation" }
    };
    const report = applyVerifierSuggestedCorrections(analysis, { suggestedCorrections: { articles: [] } });
    assert.equal(report.applied, false);
    assert.equal(analysis.lead.lineItems.length, 1);
    assert.equal(analysis.lead.lineItems[0].article, "AP025");
});
