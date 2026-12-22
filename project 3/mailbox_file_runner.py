#!/usr/bin/env python3

import json
import os
import re
import sys
import imaplib
import email
import html as html_module
from html.parser import HTMLParser
import base64
from pathlib import Path
from datetime import datetime, timedelta
from email.header import decode_header

MAX_ATTACHMENT_SIZE = int(os.environ.get("PROJECT3_MAX_ATTACHMENT_BYTES", str(24 * 1024 * 1024)))  # 24MB default


class _HTMLTextExtractor(HTMLParser):
    """Extract visible text without inserting spaces inside split words."""

    SKIP_TAGS = {"script", "style", "head", "title", "template", "svg", "noscript", "xml"}
    BLOCK_TAGS = {
        "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "hr",
        "table", "ul", "ol", "section", "article", "header", "footer", "address", "center",
        "form", "fieldset", "figcaption", "figure", "dl", "dt", "dd",
    }

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.skip_depth = 0

    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        if tag in self.SKIP_TAGS:
            self.skip_depth += 1
            return
        if self.skip_depth:
            return
        if tag == "br":
            self.parts.append("\n")
        elif tag in ("td", "th"):
            self.parts.append("\t")
        elif tag in self.BLOCK_TAGS:
            self.parts.append("\n")

    def handle_startendtag(self, tag, attrs):
        tag = tag.lower()
        if self.skip_depth or tag in self.SKIP_TAGS:
            return
        if tag == "br":
            self.parts.append("\n")
        elif tag in ("td", "th"):
            self.parts.append("\t")
        elif tag in self.BLOCK_TAGS:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        tag = tag.lower()
        if tag in self.SKIP_TAGS:
            if self.skip_depth:
                self.skip_depth -= 1
            return
        if self.skip_depth:
            return
        if tag in self.BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skip_depth and data:
            self.parts.append(data)

    def handle_comment(self, data):
        pass

    def handle_decl(self, decl):
        pass

    def unknown_decl(self, data):
        pass


def _strip_html_legacy(text: str) -> str:
    text = re.sub(r"<style[^>]*>[\s\S]*?</style>", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"<script[^>]*>[\s\S]*?</script>", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"</(?:p|div|tr|li|h[1-6])>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html_module.unescape(text)
    text = re.sub(r"mj-[\w-]+", " ", text, flags=re.IGNORECASE)
    return text


def _normalize_html_text(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = text.replace("\xa0", " ").replace("\u00ad", "").replace("\u200b", "").replace("\ufeff", "")
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def strip_html(text: str) -> str:
    """Convert email HTML to readable plain text.

    HTMLParser keeps words split by inline tags together, ignores comments,
    styles, scripts and hidden technical blocks, decodes all entities and adds
    line breaks only for block tags / <br>.
    """
    if not text or not re.search(r"<[a-zA-Z!]", text):
        return text or ""
    try:
        extractor = _HTMLTextExtractor()
        extractor.feed(text)
        extractor.close()
        return _normalize_html_text("".join(extractor.parts))
    except Exception:
        return _normalize_html_text(_strip_html_legacy(text))


def parse_accounts(file_path: Path):
    accounts = []
    contents = file_path.read_text(encoding="utf-8")
    for line in contents.splitlines():
        line = line.strip()
        if "@" not in line or "\t" not in line:
            continue

        parts = [part.strip() for part in line.split("\t")]
        if len(parts) < 6:
            continue

        accounts.append({
            "mailbox": parts[0],
            "webmail_url": parts[1],
            "password": parts[2],
            "collector_email": parts[3],
            "site_url": parts[4],
            "brand": parts[5],
        })

    return accounts


def decode_value(raw_value):
    if not raw_value:
        return ""

    result = ""
    for part, encoding in decode_header(raw_value):
        if isinstance(part, bytes):
            result += part.decode(encoding or "utf-8", errors="ignore")
        else:
            result += part
    return result


def _decode_part_text(part) -> str:
    """Decode a MIME text part using its declared charset, then safe fallbacks."""
    try:
        raw = part.get_payload(decode=True)
    except Exception:
        return ""
    if raw is None:
        payload = part.get_payload()
        return payload if isinstance(payload, str) else ""
    if isinstance(raw, str):
        return raw
    declared = part.get_content_charset()
    seen = set()
    for encoding in [declared, "utf-8", "windows-1251", "koi8-r"]:
        if not encoding:
            continue
        key = encoding.lower()
        if key in seen:
            continue
        seen.add(key)
        try:
            return raw.decode(encoding)
        except (LookupError, UnicodeDecodeError):
            continue
    return raw.decode(declared or "utf-8", errors="replace")


_HTML_QUESTION_RUN_RE = re.compile(r"\?{3,}")


def _body_corruption_score(text: str):
    """Compare alternatives: replacement chars first, then literal ??? runs."""
    text = text or ""
    runs = _HTML_QUESTION_RUN_RE.findall(text)
    return (text.count("\ufffd"), len(runs), sum(len(run) for run in runs))


def _choose_body(plain_candidates, html_candidates) -> str:
    """Prefer plain text unless the HTML alternative is materially cleaner.

    Some emails carry a corrupted text/plain part (literal ASCII '?' bytes)
    while the parallel text/html alternative is intact.  A normal plain text
    with isolated question marks wins ties and stays the default, preserving
    the old behaviour for healthy mail.
    """
    plain = [text.strip() for text in plain_candidates if text and text.strip()]
    html = [text.strip() for text in html_candidates if text and text.strip()]
    if not plain:
        return html[0] if html else ""
    if not html:
        return plain[0]
    plain_text, html_text = plain[0], html[0]
    if _body_corruption_score(html_text) < _body_corruption_score(plain_text):
        return html_text
    return plain_text


def extract_body_and_attachments(message):
    body = ""
    attachments = []
    attachment_data = []
    forwarded_body = ""
    plain_candidates = []
    html_candidates = []

    if message.is_multipart():
        for part in message.walk():
            content_type = part.get_content_type()
            disposition = part.get("Content-Disposition", "")
            filename = decode_value(part.get_filename())

            if filename:
                attachments.append(filename)
                # Save attachment content as base64 (up to MAX_ATTACHMENT_SIZE)
                try:
                    raw = part.get_payload(decode=True)
                    if raw and len(raw) <= MAX_ATTACHMENT_SIZE:
                        attachment_data.append({
                            "filename": filename,
                            "contentType": content_type,
                            "size": len(raw),
                            "base64": base64.b64encode(raw).decode("ascii"),
                        })
                    else:
                        attachment_data.append({
                            "filename": filename,
                            "contentType": content_type,
                            "size": len(raw) if raw else 0,
                            "base64": None,
                            "captureError": "too_large" if raw else "empty",
                        })
                except Exception:
                    attachment_data.append({
                        "filename": filename,
                        "contentType": content_type,
                        "size": 0,
                        "base64": None,
                        "captureError": "decode_error",
                    })

            # Handle forwarded message (message/rfc822)
            if content_type == "message/rfc822":
                try:
                    inner = part.get_payload()
                    if isinstance(inner, list):
                        inner = inner[0]
                    if inner:
                        fwd_body, fwd_att, fwd_data = extract_body_and_attachments(inner)
                        if fwd_body:
                            fwd_from = decode_value(inner.get("From", ""))
                            fwd_subj = decode_value(inner.get("Subject", ""))
                            forwarded_body = f"--- Пересланное письмо ---\nОт: {fwd_from}\nТема: {fwd_subj}\n\n{fwd_body}"
                        attachments.extend(fwd_att)
                        attachment_data.extend(fwd_data)
                except Exception:
                    pass
                continue

            if content_type == "text/plain" and "attachment" not in disposition.lower() and not filename:
                text = _decode_part_text(part)
                if text.strip():
                    plain_candidates.append(text)
            elif content_type == "text/html" and "attachment" not in disposition.lower() and not filename:
                text = strip_html(_decode_part_text(part))
                if text.strip():
                    html_candidates.append(text)
    else:
        raw_text = _decode_part_text(message)
        if message.get_content_type() == "text/html":
            body = strip_html(raw_text)
        else:
            body = raw_text

    if not body:
        body = _choose_body(plain_candidates, html_candidates)

    # Append forwarded body if main body is short or empty
    if forwarded_body:
        if body:
            body = body + "\n\n" + forwarded_body
        else:
            body = forwarded_body

    body = re.sub(r"[ \t]+", " ", body).strip()
    # Preserve line breaks for readability but collapse excessive blank lines
    body = re.sub(r"\n{3,}", "\n\n", body)
    return body, attachments, attachment_data


def fetch_account_emails(account, host, port, days, max_emails):
    result = []
    mail = None
    try:
        mail = imaplib.IMAP4_SSL(host, port)
        mail.login(account["mailbox"], account["password"])
        mail.select("INBOX")

        since_date = (datetime.now() - timedelta(days=days)).strftime("%d-%b-%Y")
        status, messages = mail.search(None, f'SINCE {since_date}')
        if status != "OK":
            return result

        email_ids = messages[0].split()[-max_emails:]
        for email_id in reversed(email_ids):
            status, msg_data = mail.fetch(email_id, "(RFC822)")
            if status != "OK":
                continue

            message = email.message_from_bytes(msg_data[0][1])
            body, attachments, attachment_data = extract_body_and_attachments(message)
            result.append({
                "mailbox": account["mailbox"],
                "brand": account["brand"],
                "siteUrl": account["site_url"],
                "subject": decode_value(message.get("Subject")),
                "from": decode_value(message.get("From")),
                "to": decode_value(message.get("To") or message.get("Delivered-To") or message.get("X-Original-To") or ""),
                "cc": decode_value(message.get("Cc") or ""),
                "date": decode_value(message.get("Date")),
                "body": body,
                "attachmentData": attachment_data,
                "attachments": attachments,
                "messageId": message.get("Message-ID", "").strip(),
                "inReplyTo": message.get("In-Reply-To", "").strip(),
                "references": message.get("References", "").strip(),
            })
    except Exception as error:
        result.append({
            "mailbox": account["mailbox"],
            "brand": account["brand"],
            "siteUrl": account["site_url"],
            "subject": "",
            "from": "",
            "to": "",
            "cc": "",
            "date": "",
            "body": "",
            "attachments": [],
            "error": str(error),
        })
    finally:
        if mail:
            try:
                mail.close()
            except Exception:
                pass
            try:
                mail.logout()
            except Exception:
                pass

    return result


def main():
    source_file = Path(os.getenv("PROJECT3_SOURCE_FILE", Path(__file__).resolve().parents[1] / "1.txt"))
    host = os.getenv("PROJECT3_IMAP_HOST", "mail.hosting.reg.ru")
    port = int(os.getenv("PROJECT3_IMAP_PORT", "993"))
    days = int(os.getenv("PROJECT3_DAYS", "1"))
    max_emails = int(os.getenv("PROJECT3_MAX_EMAILS", "100"))

    if len(sys.argv) > 1 and sys.argv[1].isdigit():
        days = int(sys.argv[1])

    accounts = parse_accounts(source_file)
    emails = []
    for account in accounts:
        emails.extend(fetch_account_emails(account, host, port, days, max_emails))

    summary = {
        "status": "ok",
        "sourceFile": str(source_file),
        "accountCount": len(accounts),
        "fetchedEmailCount": len([item for item in emails if not item.get("error")]),
        "errorCount": len([item for item in emails if item.get("error")]),
        "emails": emails,
    }

    output = f"PROJECT3_JSON={json.dumps(summary, ensure_ascii=False)}"
    try:
        print(output)
    except UnicodeEncodeError:
        safe_output = output.encode("cp1251", errors="replace").decode("cp1251", errors="replace")
        print(safe_output)


if __name__ == "__main__":
    main()
