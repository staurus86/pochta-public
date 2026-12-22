import { createHash, randomUUID } from "node:crypto";
import { access, readFile, mkdir, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { analyzeEmail } from "./email-analyzer.js";
import { parseMailboxConfigText } from "./mailbox-config-parser.js";
import { detectionKb } from "./detection-kb.js";

export async function getMailboxFileRuntime(project, rootDir) {
  const runtime = project.runtime || {};
  const sourceFile = path.resolve(rootDir, runtime.sourceFile || "1.txt");
  const scriptPath = path.resolve(rootDir, runtime.scriptPath || "project 3/mailbox_file_runner.py");

  const sourceExists = await exists(sourceFile);
  const scriptExists = await exists(scriptPath);
  const accounts = sourceExists ? parseMailboxConfigText(await readFile(sourceFile, "utf-8")) : [];

  return {
    projectId: project.id,
    kind: "mailbox-file-parser",
    sourceFile,
    sourceExists,
    scriptPath,
    scriptExists,
    accountCount: accounts.length,
    brands: unique(accounts.map((account) => account.brand).filter(Boolean)),
    mailboxesPreview: accounts.slice(0, 10).map((account) => ({
      mailbox: account.mailbox,
      brand: account.brand,
      siteUrl: account.siteUrl
    }))
  };
}

export async function runMailboxFileParser(project, rootDir, options = {}) {
  const runtime = project.runtime || {};
  const sourceFile = path.resolve(rootDir, runtime.sourceFile || "1.txt");
  const scriptPath = path.resolve(rootDir, runtime.scriptPath || "project 3/mailbox_file_runner.py");
  const days = Math.max(1, Number(options.days || project.schedule?.days || 1));
  const maxEmails = Math.max(1, Number(options.maxEmails || 100));
  const workingDirectory = path.resolve(rootDir, runtime.workingDirectory || "project 3");
  const startedAt = Date.now();

  const imapHost = runtime.imapHost || process.env.PROJECT3_IMAP_HOST || "mail.hosting.reg.ru";
  const imapPort = runtime.imapPort || process.env.PROJECT3_IMAP_PORT || "993";

  const result = await runPythonProcess(scriptPath, workingDirectory, {
    ...process.env,
    PROJECT3_SOURCE_FILE: sourceFile,
    PROJECT3_DAYS: String(days),
    PROJECT3_MAX_EMAILS: String(maxEmails),
    PROJECT3_IMAP_HOST: imapHost,
    PROJECT3_IMAP_PORT: imapPort,
    PROJECT3_MAX_ATTACHMENT_BYTES: process.env.PROJECT3_MAX_ATTACHMENT_BYTES || String(24 * 1024 * 1024)
  }, Number(options.timeoutMs || 900000), days);

  const payload = parsePayload(result.stdout) || { emails: [], accountCount: 0, fetchedEmailCount: 0, errorCount: 0 };
  const brands = unique((project.brands || []).concat(payload.emails.map((item) => item.brand).filter(Boolean)));
  const analysisProject = {
    mailbox: project.mailbox,
    brands,
    managerPool: project.managerPool || { defaultMop: "Не назначен", defaultMoz: "Не назначен", brandOwners: [] },
    knownCompanies: project.knownCompanies || []
  };

  const filteredEmails = payload.emails.filter((item) => item.body || item.error);
  const analyzedEmails = [];
  for (const item of filteredEmails) {
    const { fromName, fromEmail } = splitFromHeader(item.from);
    const messageKey = createMessageKey(item, fromEmail);

    // Save attachment files to disk before analysis so the analyzer can read them.
    const attachmentFiles = [];
    if (Array.isArray(item.attachmentData)) {
      for (const att of item.attachmentData) {
        if (att.base64) {
          try {
            const attDir = path.resolve(rootDir, "data", "attachments", messageKey);
            await mkdir(attDir, { recursive: true });
            const safeName = att.filename.replace(/[<>:"/\\|?*]/g, "_");
            await writeFile(path.join(attDir, safeName), Buffer.from(att.base64, "base64"));
            attachmentFiles.push({ filename: att.filename, safeName, contentType: att.contentType, size: att.size });
          } catch (error) {
            attachmentFiles.push({
              filename: att.filename,
              contentType: att.contentType || "",
              size: att.size || 0,
              safeName: null,
              skipReason: "save_failed",
              saveError: String(error?.message || error).slice(0, 200)
            });
          }
        } else {
          attachmentFiles.push({
            filename: att.filename,
            contentType: att.contentType || "",
            size: att.size || 0,
            safeName: null,
            skipReason: att.captureError === "too_large" ? "over_attachment_limit" : (att.captureError || "not_captured")
          });
        }
      }
    }

    const analysis = analyzeEmail(analysisProject, {
      messageKey,
      fromName,
      fromEmail,
      to: item.to || "",
      cc: item.cc || "",
      subject: item.subject,
      folder: item.folder ?? item.mailboxFolder ?? item.folderName ?? "",
      direction: item.direction ?? "",
      body: item.body || item.error,
      attachments: item.attachments || [],
      attachmentFiles
    });

    // Fallback: when customer writes to a branded mailbox (info@paulvahle.ru) without
    // mentioning the brand in body, use the mailbox-associated brand from config.
    // Only fires for client-classified emails with zero detected brands.
    if (
      item.brand &&
      analysis.classification?.label === "Клиент" &&
      analysis.lead &&
      (!analysis.lead.detectedBrands || analysis.lead.detectedBrands.length === 0)
    ) {
      analysis.lead.detectedBrands = [item.brand];
      analysis.lead.sources = analysis.lead.sources || {};
      analysis.lead.sources.brands = "mailbox_fallback";
      // Propagate to classification.detectedBrands if that field exists and is empty
      if (analysis.classification && (!analysis.classification.detectedBrands || analysis.classification.detectedBrands.length === 0)) {
        analysis.classification.detectedBrands = [item.brand];
      }
    }

    const pipelineStatus = item.error
      ? "fetch_error"
      : resolvePipelineStatus(null, analysis);

    analyzedEmails.push({
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      messageKey,
      mailbox: item.mailbox,
      brand: item.brand,
      siteUrl: item.siteUrl,
      subject: item.subject,
      from: item.from,
      to: item.to || null,
      cc: item.cc || null,
      bodyPreview: toPlainTextPreview(item.body || item.error || ""),
      attachments: item.attachments || [],
      attachmentFiles,
      error: item.error || null,
      pipelineStatus,
      analysis,
      emailMessageId: item.messageId || null,
      inReplyTo: item.inReplyTo || null,
      references: item.references || null
    });
  }

  // Deduplicate: skip emails that already exist in project messages
  const existingKeys = new Set((project.recentMessages || []).map((m) => m.messageKey));
  const newEmails = analyzedEmails.filter((item) => !existingKeys.has(item.messageKey));
  const duplicateCount = analyzedEmails.length - newEmails.length;

  // Thread resolution: assign threadId based on In-Reply-To / References / Message-ID
  resolveThreadIds([...newEmails, ...(project.recentMessages || [])]);
  applyThreadDuplicateStatuses(newEmails, project.recentMessages || []);
  const nonSpamMessages = newEmails.filter((item) => !isIgnoredPipelineStatus(item.pipelineStatus));
  detectionKb.ingestAnalyzedMessages(project.id, nonSpamMessages);

  // Merge: keep existing messages + add new ones (cap at 2000)
  const mergedMessages = [...newEmails, ...(project.recentMessages || [])].slice(0, 5000);

  return {
    id: randomUUID(),
    createdAt: new Date(startedAt).toISOString(),
    status: result.exitCode === 0 ? "ok" : "error",
    days,
    maxEmails,
    processed: nonSpamMessages.length,
    added: newEmails.length,
    skipped: analyzedEmails.filter((item) => item.pipelineStatus === "ignored_spam" || item.pipelineStatus === "ignored_duplicate").length,
    duplicates: duplicateCount,
    failed: payload.errorCount || 0,
    durationMs: Date.now() - startedAt,
    accountCount: payload.accountCount || 0,
    fetchedEmailCount: payload.fetchedEmailCount || 0,
    totalMessages: analyzedEmails.length,
    spamCount: analyzedEmails.filter((item) => item.pipelineStatus === "ignored_spam").length,
    duplicateReplyCount: analyzedEmails.filter((item) => item.pipelineStatus === "ignored_duplicate").length,
    readyForCrmCount: analyzedEmails.filter((item) => item.pipelineStatus === "ready_for_crm").length,
    clarificationCount: analyzedEmails.filter((item) => item.pipelineStatus === "needs_clarification").length,
    stdout: tailLines(result.stdout, 20),
    stderr: tailLines(result.stderr, 20),
    analysesPreview: nonSpamMessages.slice(0, 20),
    newMessages: newEmails,
    recentMessages: mergedMessages
  };
}

function toPlainTextPreview(value) {
  const text = String(value || "");
  if (!/<[a-zA-Z!/][^>]*>/.test(text)) {
    return cleanupPreviewText(text).slice(0, 4000);
  }

  const stripped = text
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|tr|li|h[1-6]|table|section|article|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  return cleanupPreviewText(decodeHtmlEntities(stripped)).slice(0, 4000);
}

function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function cleanupPreviewText(text) {
  return String(text || "")
    .replace(/\u00A0/g, " ")
    .replace(/\u200B/g, "")
    .replace(/\uFEFF/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function reprocessMailboxMessages(project, options = {}) {
  const startedAt = Date.now();
  const limit = Math.max(1, Number(options.limit || 500));
  const batchSize = normalizeBatchSize(options.batchSize, 100);
  const preserveStatus = options.preserveStatus !== false;
  const statusFilter = parseStatuses(options.status);
  const selectedKeys = new Set(normalizeStringArray(options.messageKeys));
  const analysisProject = buildAnalysisProject(project);
  const sourceMessages = (project.recentMessages || [])
    .filter((item) => statusFilter.length === 0 || statusFilter.includes(item.pipelineStatus))
    .filter((item) => selectedKeys.size === 0 || selectedKeys.has(item.messageKey || item.id))
    .slice(0, limit);

  const updatedByKey = new Map();
  const changesPreview = [];
  let changedCount = 0;
  let statusChangedCount = 0;
  const telemetry = createTelemetry();

  for (let index = 0; index < sourceMessages.length; index += batchSize) {
    const batch = sourceMessages.slice(index, index + batchSize);
    for (const message of batch) {
      const sampleStartedAt = Date.now();
      const { fromName, fromEmail } = splitFromHeader(message.from);
      const analysis = analyzeEmail(analysisProject, {
        messageKey: message.messageKey || message.id,
        fromName,
        fromEmail,
        to: message.to || "",
        cc: message.cc || "",
        subject: message.subject,
        folder: message.folder ?? message.folderName ?? message.analysis?.routing?.folder ?? "",
        direction: message.direction ?? message.analysis?.routing?.direction ?? "",
        body: message.bodyPreview || "",
        attachments: message.attachments || [],
        attachmentFiles: message.attachmentFiles || []
      });

      // Fallback: when customer writes to a branded mailbox (info@paulvahle.ru) without
      // mentioning the brand in body, use the mailbox-associated brand from config.
      // Only fires for client-classified emails with zero detected brands.
      if (
        message.brand &&
        analysis.classification?.label === "Клиент" &&
        analysis.lead &&
        (!analysis.lead.detectedBrands || analysis.lead.detectedBrands.length === 0)
      ) {
        analysis.lead.detectedBrands = [message.brand];
        analysis.lead.sources = analysis.lead.sources || {};
        analysis.lead.sources.brands = "mailbox_fallback";
        if (analysis.classification && (!analysis.classification.detectedBrands || analysis.classification.detectedBrands.length === 0)) {
          analysis.classification.detectedBrands = [message.brand];
        }
      }

      recordTelemetrySample(telemetry, Date.now() - sampleStartedAt);
      const computedStatus = resolvePipelineStatus(message.error, analysis);
      const nextStatus = preserveStatus ? message.pipelineStatus : computedStatus;
      const diff = diffAnalysis(message.analysis || {}, analysis, message.pipelineStatus, nextStatus);

      if (diff.changed) {
        changedCount += 1;
        if (changesPreview.length < 20) {
          changesPreview.push({
            messageKey: message.messageKey || message.id,
            subject: message.subject || "",
            before: diff.before,
            after: diff.after
          });
        }
      }

      if (nextStatus !== message.pipelineStatus) {
        statusChangedCount += 1;
      }

      updatedByKey.set(message.messageKey || message.id, {
        ...message,
        pipelineStatus: nextStatus,
        analysis,
        reprocessedAt: new Date().toISOString(),
        auditLog: [
          ...(message.auditLog || []),
          {
            action: "reprocess",
            at: new Date().toISOString(),
            preserveStatus,
            previousStatus: message.pipelineStatus || null,
            computedStatus,
            nextStatus
          }
        ]
      });
    }

    telemetry.batches += 1;
    if (index + batchSize < sourceMessages.length) {
      telemetry.yields += 1;
      await yieldToEventLoop();
    }
  }

  const recentMessages = (project.recentMessages || []).map((item) => updatedByKey.get(item.messageKey || item.id) || item);
  resolveThreadIds(recentMessages);
  applyThreadDuplicateStatuses(recentMessages);
  const nonSpamMessages = recentMessages.filter((item) => !isIgnoredPipelineStatus(item.pipelineStatus));
  detectionKb.ingestAnalyzedMessages(project.id, nonSpamMessages);

  return {
    id: randomUUID(),
    createdAt: new Date(startedAt).toISOString(),
    status: "ok",
    trigger: "manual-reprocess",
    reprocessed: sourceMessages.length,
    changed: changedCount,
    statusChanged: statusChangedCount,
    preserveStatus,
    statusFilter,
    limit,
    batchSize,
    durationMs: Date.now() - startedAt,
    telemetry: finalizeTelemetry(telemetry, Date.now() - startedAt),
    changesPreview,
    newMessages: [],
    recentMessages
  };
}

function splitFromHeader(value) {
  const text = String(value || "").trim();
  const match = text.match(/^(.*?)(?:<([^>]+)>)$/);
  if (match) {
    return {
      fromName: match[1].replace(/["']/g, "").trim(),
      fromEmail: match[2].trim().toLowerCase()
    };
  }

  return {
    fromName: "",
    fromEmail: text.toLowerCase()
  };
}

function buildAnalysisProject(project) {
  const inferredBrands = (project.recentMessages || []).flatMap((item) => [
    item.brand,
    ...(item.analysis?.detectedBrands || []),
    ...(item.analysis?.lead?.detectedBrands || [])
  ]).filter(Boolean);

  return {
    mailbox: project.mailbox,
    brands: unique((project.brands || []).concat(inferredBrands)),
    managerPool: project.managerPool || { defaultMop: "Не назначен", defaultMoz: "Не назначен", brandOwners: [] },
    knownCompanies: project.knownCompanies || []
  };
}

export function resolvePipelineStatus(error, analysis) {
  if (error) {
    return "fetch_error";
  }

  if (analysis.classification.label === "СПАМ") {
    return "ignored_spam";
  }

  if (analysis.crm?.needsClarification) {
    return "needs_clarification";
  }

  if (analysis.classification.label === "Клиент") {
    if (analysis.intakeFlow?.requiresReview || analysis.classification?.llmDowngraded) return "review";
    if (analysis.qualityGate && analysis.qualityGate.ok === false) return "review";
    if (analysis.routing?.isOutgoing || analysis.routing?.isOwnAddress) return "review";
    if (analysis.lead?.recognitionDiagnostics?.riskLevel === "high") return "review";
    return "ready_for_crm";
  }

  return "review";
}

function isIgnoredPipelineStatus(status) {
  return status === "ignored_spam" || status === "fetch_error" || status === "ignored_duplicate";
}

function applyThreadDuplicateStatuses(targetMessages, existingMessages = []) {
  const allMessages = [...targetMessages, ...existingMessages]
    .filter(Boolean)
    .sort((a, b) => {
      const byDate = String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
      if (byDate !== 0) return byDate;
      return String(a.messageKey || a.id || "").localeCompare(String(b.messageKey || b.id || ""));
    });
  const threadHistory = new Map();

  for (const message of allMessages) {
    const threadId = String(message.threadId || "").trim();
    const history = threadHistory.get(threadId) || [];
    const isTarget = targetMessages.includes(message);

    if (isTarget && shouldIgnoreAsReplyDuplicate(message, history)) {
      message.pipelineStatus = "ignored_duplicate";
      message.analysis = message.analysis || {};
      message.analysis.threadDedup = {
        isDuplicateReply: true,
        duplicateOfMessageKey: history[history.length - 1]?.messageKey || history[history.length - 1]?.id || null,
        reason: "reply_without_new_signal"
      };
    } else if (isTarget && message.analysis?.threadDedup?.isDuplicateReply) {
      delete message.analysis.threadDedup;
    }

    history.push(message);
    threadHistory.set(threadId, history);
  }
}

function shouldIgnoreAsReplyDuplicate(message, history = []) {
  if (!message || !history.length) return false;
  if (isIgnoredPipelineStatus(message.pipelineStatus)) return false;
  if (message.analysis?.classification?.label !== "Клиент") return false;
  if (!isReplyLikeMessage(message)) return false;

  const priorRelevant = history.filter((item) =>
    item &&
    !isIgnoredPipelineStatus(item.pipelineStatus) &&
    item.analysis?.classification?.label === "Клиент"
  );
  if (!priorRelevant.length) return false;

  const previousSignal = buildThreadSignal(priorRelevant);
  const currentSignal = buildThreadSignal([message]);

  if (hasMeaningfulSignalDelta(currentSignal, previousSignal)) return false;
  if (hasMeaningfulReplyText(message)) return false;

  return true;
}

function isReplyLikeMessage(message) {
  return Boolean(
    String(message.inReplyTo || "").trim() ||
    String(message.references || "").trim() ||
    /^(?:re|ответ)\s*:/i.test(String(message.subject || "").trim())
  );
}

function buildThreadSignal(messages = []) {
  const signal = {
    articles: new Set(),
    lineItems: new Set(),
    attachments: new Set(),
    requisites: new Set()
  };

  for (const message of messages) {
    const lead = message.analysis?.lead || {};
    const sender = message.analysis?.sender || {};
    for (const article of lead.articles || []) {
      const value = String(article || "").trim().toUpperCase();
      if (value) signal.articles.add(value);
    }
    for (const item of lead.lineItems || []) {
      const article = String(item.article || "").trim().toUpperCase();
      const name = String(item.descriptionRu || item.name || "").trim().toUpperCase();
      if (article || name) signal.lineItems.add(`${article}|${name}`);
    }
    for (const attachment of [...(message.attachments || []), ...(message.attachmentFiles || []).map((item) => item?.filename || item?.name || "")]) {
      const value = String(attachment || "").trim().toUpperCase();
      if (value) signal.attachments.add(value);
    }
    for (const value of [sender.companyName, sender.inn, sender.phone, sender.mobilePhone, sender.cityPhone]) {
      const normalized = String(value || "").trim().toUpperCase();
      if (normalized) signal.requisites.add(normalized);
    }
  }

  return signal;
}

function hasMeaningfulSignalDelta(currentSignal, previousSignal) {
  return ["articles", "lineItems", "attachments", "requisites"].some((key) => {
    for (const value of currentSignal[key]) {
      if (!previousSignal[key].has(value)) return true;
    }
    return false;
  });
}

function hasMeaningfulReplyText(message) {
  const body = String(message.bodyPreview || "").replace(/\s+/g, " ").trim();
  if (!body) return false;
  if (body.length >= 120) return true;

  const acknowledgementOnly = /^(?:re\s*:)?\s*(?:спасибо|благодарю|принято|ок|ok|получили|получено|принял|приняли|добрый день[,! ]*)[\s!.]*$/i;
  return !acknowledgementOnly.test(body) && body.length >= 40;
}

function diffAnalysis(previous, next, previousStatus, nextStatus) {
  const before = {
    pipelineStatus: previousStatus || null,
    brands: unique([...(previous.detectedBrands || []), ...(previous.lead?.detectedBrands || [])]),
    articles: previous.lead?.articles || [],
    inn: previous.sender?.inn || null,
    kpp: previous.sender?.kpp || null,
    ogrn: previous.sender?.ogrn || null,
    cityPhone: previous.sender?.cityPhone || null,
    mobilePhone: previous.sender?.mobilePhone || null
  };
  const after = {
    pipelineStatus: nextStatus || null,
    brands: unique([...(next.detectedBrands || []), ...(next.lead?.detectedBrands || [])]),
    articles: next.lead?.articles || [],
    inn: next.sender?.inn || null,
    kpp: next.sender?.kpp || null,
    ogrn: next.sender?.ogrn || null,
    cityPhone: next.sender?.cityPhone || null,
    mobilePhone: next.sender?.mobilePhone || null
  };

  return {
    changed: JSON.stringify(before) !== JSON.stringify(after),
    before,
    after
  };
}

function parseStatuses(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeStringArray(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }

  if (typeof value === "string") {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }

  return [];
}

function parsePayload(stdout) {
  const line = String(stdout || "")
    .split(/\r?\n/)
    .find((entry) => entry.startsWith("PROJECT3_JSON="));

  if (!line) {
    return null;
  }

  try {
    return JSON.parse(line.slice("PROJECT3_JSON=".length));
  } catch {
    return null;
  }
}

function runPythonProcess(scriptPath, workingDirectory, env, timeoutMs, days) {
  return new Promise((resolve, reject) => {
    const child = spawn("python", [scriptPath, String(days)], {
      cwd: workingDirectory,
      env,
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        resolve({ exitCode: -1, stdout, stderr: `${stderr}\nTimeout after ${timeoutMs}ms` });
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf-8");
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf-8");
    });

    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });

    child.on("close", (exitCode) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode, stdout, stderr });
      }
    });
  });
}

function tailLines(text, count) {
  return String(text || "")
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-count);
}

function normalizeBatchSize(value, fallback = 100) {
  const numeric = Number(value || fallback);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(10, Math.min(500, Math.round(numeric)));
}

function createTelemetry() {
  return {
    batches: 0,
    yields: 0,
    processed: 0,
    totalAnalysisMs: 0,
    maxAnalysisMs: 0
  };
}

function recordTelemetrySample(telemetry, durationMs) {
  telemetry.processed += 1;
  telemetry.totalAnalysisMs += Number(durationMs || 0);
  telemetry.maxAnalysisMs = Math.max(telemetry.maxAnalysisMs, Number(durationMs || 0));
}

function finalizeTelemetry(telemetry, durationMs) {
  const processed = telemetry.processed || 0;
  return {
    batches: telemetry.batches,
    yields: telemetry.yields,
    processed,
    avgAnalysisMs: processed ? Number((telemetry.totalAnalysisMs / processed).toFixed(2)) : 0,
    maxAnalysisMs: telemetry.maxAnalysisMs,
    totalAnalysisMs: telemetry.totalAnalysisMs,
    messagesPerSecond: durationMs > 0 ? Number((processed / (durationMs / 1000)).toFixed(2)) : 0
  };
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createMessageKey(item, fromEmail) {
  return createHash("sha1")
    .update([item.mailbox, fromEmail, item.subject, item.date].join("|"))
    .digest("hex");
}

function unique(items) {
  return [...new Set(items)];
}

/**
 * Resolve thread IDs for a list of messages based on RFC 2822 threading headers.
 * Uses Message-ID, In-Reply-To, References to build a thread graph.
 * Falls back to normalized subject + sender domain for messages without headers.
 */
function resolveThreadIds(messages) {
  // Map: Message-ID → threadId
  const messageIdToThread = new Map();
  // Map: threadId → Set of Message-IDs
  let nextThreadNum = 1;

  // Pass 1: Build thread graph from headers
  for (const msg of messages) {
    if (msg.threadId) continue; // already resolved

    const msgId = (msg.emailMessageId || "").trim();
    const inReplyTo = (msg.inReplyTo || "").trim();
    const refs = (msg.references || "").trim().split(/\s+/).filter(Boolean);

    // Find existing thread from In-Reply-To or References
    let threadId = null;
    if (inReplyTo && messageIdToThread.has(inReplyTo)) {
      threadId = messageIdToThread.get(inReplyTo);
    }
    if (!threadId) {
      for (const ref of refs) {
        if (messageIdToThread.has(ref)) {
          threadId = messageIdToThread.get(ref);
          break;
        }
      }
    }

    // Create new thread if not found
    if (!threadId) {
      threadId = `thread-${nextThreadNum++}`;
    }

    msg.threadId = threadId;
    if (msgId) messageIdToThread.set(msgId, threadId);
    // Also register all references under same thread
    for (const ref of refs) {
      if (!messageIdToThread.has(ref)) {
        messageIdToThread.set(ref, threadId);
      }
    }
  }

  // Pass 2: Fallback — group messages without headers by normalized subject + sender domain
  const subjectThreads = new Map();
  for (const msg of messages) {
    if (msg.emailMessageId || msg.inReplyTo || msg.references) continue;
    if (msg.threadId) continue;

    const normSubject = (msg.subject || "")
      .replace(/^(re|fwd?|ответ|переслано)\s*[:]\s*/gi, "")
      .replace(/^(re|fwd?|ответ|переслано)\s*[:]\s*/gi, "")
      .trim().toLowerCase();
    const senderDomain = ((msg.analysis?.sender?.email || msg.from || "").match(/@([^>]+)/) || [])[1] || "";
    const fallbackKey = `${normSubject}|${senderDomain.toLowerCase()}`;

    if (subjectThreads.has(fallbackKey)) {
      msg.threadId = subjectThreads.get(fallbackKey);
    } else {
      msg.threadId = `thread-${nextThreadNum++}`;
      subjectThreads.set(fallbackKey, msg.threadId);
    }
  }
}

async function exists(filePath) {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
