/**
 * Defensive CRM boundary. pipelineStatus is the primary gate, but older stored
 * messages may still be `ready_for_crm` after rules changed (high recognition
 * risk, Sent/own address, or a quality-gate error). Sync/send paths must not
 * export those until a manager re-checks the message.
 */
export function crmBlockReason(message) {
    if (!message || message.pipelineStatus !== "ready_for_crm") return "not_ready";
    const analysis = message.analysis || {};
    if (analysis.qualityGate && analysis.qualityGate.ok === false) return "quality_gate";
    if (analysis.intakeFlow?.requiresReview || analysis.classification?.llmDowngraded) return "requires_review";
    if (analysis.routing?.isOutgoing || analysis.routing?.isOwnAddress) return "outgoing_or_own_address";
    if (analysis.lead?.recognitionDiagnostics?.riskLevel === "high") return "high_risk";
    return null;
}

export function isMessageReadyForCrm(message) {
    return crmBlockReason(message) === null;
}
