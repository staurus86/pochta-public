#!/usr/bin/env python3

import json
import os
import re
import sys
import imaplib
import email
import html as html_module
import base64
from pathlib import Path
from datetime import datetime, timedelta
from email.header import decode_header

MAX_ATTACHMENT_SIZE = int(os.environ.get("PROJECT3_MAX_ATTACHMENT_BYTES", str(24 * 1024 * 1024)))  # 24MB default


def strip_html(text: str) -> str:
    """Thorough HTML stripping: removes style/script blocks, MJML artifacts,
    decodes HTML entities, collapses whitespace."""
    if not re.search(r"<[a-zA-Z]", text):
        return text
    # Remove style and script blocks entirely
    text = re.sub(r"<style[^>]*>[\s\S]*?</style>", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"<script[^>]*>[\s\S]*?</script>", " ", text, flags=re.IGNORECASE)
    # Convert <br> to newline
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.IGNORECASE)
    # Convert block-closing tags to newline
    text = re.sub(r"</(?:p|div|tr|li|h[1-6])>", "\n", text, flags=re.IGNORECASE)
    # Remove all remaining HTML tags
    text = re.sub(r"<[^>]+>", " ", text)
    # Decode HTML entities (&nbsp; &amp; &#123; etc.)
    text = html_module.unescape(text)
    # Remove MJML/CSS artifacts
    text = re.sub(r"mj-[\w-]+", " ", text, flags=re.IGNORECASE)
    # Collapse whitespace
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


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


def extract_body_and_attachments(message):
    body = ""
    attachments = []
    attachment_data = []
    forwarded_body = ""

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
                try:
                    body = part.get_payload(decode=True).decode(part.get_content_charset() or "utf-8", errors="ignore")
                except Exception:
                    pass
            elif content_type == "text/html" and not body and not filename:
                try:
                    html = part.get_payload(decode=True).decode(part.get_content_charset() or "utf-8", errors="ignore")
                    body = strip_html(html)
                except Exception:
                    pass
    else:
        try:
            body = message.get_payload(decode=True).decode(message.get_content_charset() or "utf-8", errors="ignore")
        except Exception:
            body = ""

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
