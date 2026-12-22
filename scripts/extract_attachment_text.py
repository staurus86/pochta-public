import io
import json
import os
import sys
import re
import zipfile
from xml.etree import ElementTree as ET


def _ocr_enabled() -> bool:
    return os.environ.get("ATTACHMENT_OCR_ENABLED", "true").strip().lower() not in {"0", "false", "no", "off"}


def _ocr_lang() -> str:
    return os.environ.get("ATTACHMENT_OCR_LANG", "rus+eng")


def _ocr_max_pages() -> int:
    try:
        return max(1, min(20, int(os.environ.get("ATTACHMENT_OCR_MAX_PAGES", "5"))))
    except ValueError:
        return 5


def _ocr_min_conf() -> float:
    try:
        return max(0.0, min(100.0, float(os.environ.get("ATTACHMENT_OCR_MIN_CONF", "20"))))
    except ValueError:
        return 20.0


def _fix_merged(text: str) -> str:
    """Split glued CamelCase words (RacoНаружноеУплотнение) without touching codes."""
    value = str(text or "").strip()
    if any(ch.isspace() for ch in value) or len(value) < 10:
        return value
    out: list[str] = []
    for i, ch in enumerate(value):
        if i and ch.isupper() and (value[i - 1].islower() or value[i - 1].isdigit()):
            left = "".join(out)
            right = value[i:]
            if len(re.sub(r"[^A-Za-zА-Яа-яЁё]", "", left)) >= 3 and \
               len(re.sub(r"[^A-Za-zА-Яа-яЁё]", "", right)) >= 3:
                out.append(" ")
        out.append(ch)
    return "".join(out).strip()


def _tesseract_lines_from_data(data: dict) -> list[dict]:
    """Convert pytesseract image_to_data DICT into reading-order lines with bboxes."""
    texts = data.get("text") or []
    n = len(texts)

    def at(key: str, idx: int, default: str = "") -> str:
        values = data.get(key) or []
        return str(values[idx] if idx < len(values) and values[idx] is not None else default)

    groups: dict[tuple[int, int, int, int], list[dict]] = {}
    for i in range(n):
        word = at("text", i).strip()
        if not word:
            continue
        try:
            conf = float(at("conf", i, "-1"))
        except ValueError:
            continue
        if conf < 0:
            continue
        try:
            left = float(at("left", i, "0"))
            top = float(at("top", i, "0"))
            width = float(at("width", i, "0"))
            height = float(at("height", i, "0"))
            key = (
                int(float(at("page_num", i, "1"))),
                int(float(at("block_num", i, "0"))),
                int(float(at("par_num", i, "0"))),
                int(float(at("line_num", i, "0"))),
            )
        except ValueError:
            continue
        groups.setdefault(key, []).append({
            "word": word, "conf": conf,
            "bbox": (left, top, left + max(0.0, width), top + max(0.0, height)),
        })

    lines = []
    for key, words in groups.items():
        words.sort(key=lambda w: (w["bbox"][0], w["bbox"][1]))
        parts: list[str] = []
        prev = None
        for word in words:
            if prev is not None:
                gap = word["bbox"][0] - prev["bbox"][2]
                h = max(1.0, min(prev["bbox"][3] - prev["bbox"][1], word["bbox"][3] - word["bbox"][1]))
                # Tesseract may put several table columns into one "line".
                # Preserve a large x-gap as a tab so row extraction keeps it.
                parts.append("\t" if gap > max(18.0, 0.9 * h) else " ")
            parts.append(word["word"])
            prev = word
        text = _fix_merged("".join(parts))
        if not text:
            continue
        lines.append({
            "bbox": (
                min(w["bbox"][0] for w in words), min(w["bbox"][1] for w in words),
                max(w["bbox"][2] for w in words), max(w["bbox"][3] for w in words),
            ),
            "text": text,
            "conf": round(sum(w["conf"] for w in words) / len(words), 1),
            "page": key[0], "block": key[1], "par": key[2], "line": key[3],
        })
    # Tesseract's block order can differ from visual order on tables. Sort by
    # page, vertical center bucket then x; retain block/line as stable ties.
    lines.sort(key=lambda r: (
        r["page"],
        round((r["bbox"][1] + r["bbox"][3]) / 2.0 / 8.0),
        r["bbox"][0], r["block"], r["line"],
    ))
    return lines


def _ocr_rows(lines: list[dict], min_conf: float | None = None) -> list[list[dict]]:
    """Group OCR lines into visual rows by y-overlap, preserving column order."""
    threshold = _ocr_min_conf() if min_conf is None else min_conf
    filtered = [ln for ln in lines if float(ln.get("conf") or 0) >= threshold and str(ln.get("text") or "").strip()]
    rows: list[list[dict]] = []
    for line in sorted(filtered, key=lambda r: ((r["bbox"][1] + r["bbox"][3]) / 2.0, r["bbox"][0])):
        cy = (line["bbox"][1] + line["bbox"][3]) / 2.0
        height = max(1.0, line["bbox"][3] - line["bbox"][1])
        placed = False
        for row in rows:
            # Compare with the last line of the row: row members are already
            # in the same visual band and do not need a transitive union-find.
            ref = row[-1]
            ref_cy = (ref["bbox"][1] + ref["bbox"][3]) / 2.0
            ref_h = max(1.0, ref["bbox"][3] - ref["bbox"][1])
            if abs(cy - ref_cy) <= max(4.0, 0.55 * max(height, ref_h)):
                row.append(line)
                placed = True
                break
        if not placed:
            rows.append([line])
    for row in rows:
        row.sort(key=lambda r: r["bbox"][0])
    rows.sort(key=lambda row: min((r["bbox"][1] + r["bbox"][3]) / 2.0 for r in row))
    return rows


def _ocr_lines_to_text(lines: list[dict], min_conf: float | None = None) -> tuple[str, dict]:
    """Build tab-separated table rows from OCR lines and return text + stats."""
    rows = _ocr_rows(lines, min_conf)
    text_rows: list[str] = []
    kept: list[dict] = []
    for row in rows:
        parts: list[str] = []
        for idx, line in enumerate(row):
            if idx:
                prev = row[idx - 1]
                gap = line["bbox"][0] - prev["bbox"][2]
                h = max(1.0, min(prev["bbox"][3] - prev["bbox"][1], line["bbox"][3] - line["bbox"][1]))
                # Large horizontal gap = separate table columns; small gap = words
                # of one visual line split by Tesseract into separate blocks.
                parts.append("\t" if gap > max(12.0, 0.65 * h) else " ")
            parts.append(str(line.get("text") or "").strip())
            kept.append(line)
        row_text = "".join(parts).strip()
        if row_text:
            text_rows.append(row_text)
    if not kept:
        return "", {"confidence": None, "lines": 0, "rows": 0}
    weight = sum(len(str(x.get("text") or "")) for x in kept) or 1
    conf = round(sum(float(x.get("conf") or 0) * len(str(x.get("text") or "")) for x in kept) / weight, 1)
    return "\n".join(text_rows), {"confidence": conf, "lines": len(kept), "rows": len(text_rows)}


def _ocr_image_bytes(image_bytes: bytes) -> tuple[str, str | None, dict]:
    """OCR one in-memory PNG/JPEG image. Returns (text, error, metadata)."""
    try:
        import pytesseract
        from PIL import Image
    except Exception as exc:
        return "", f"ocr_unavailable:{str(exc)[:160]}", {"confidence": None, "lines": 0, "rows": 0}
    try:
        image = Image.open(io.BytesIO(image_bytes))
        if image.mode not in ("RGB", "L"):
            image = image.convert("RGB")
        data = pytesseract.image_to_data(image, lang=_ocr_lang(), output_type=pytesseract.Output.DICT)
        text, meta = _ocr_lines_to_text(_tesseract_lines_from_data(data))
        return text, None, meta
    except Exception as exc:
        message = str(exc)
        if any(marker in message.lower() for marker in ("tesseract is not installed", "tesseractnotfound", "tesseract not found")):
            return "", f"ocr_unavailable:{message[:160]}", {"confidence": None, "lines": 0, "rows": 0}
        return "", f"ocr_error:{message[:160]}", {"confidence": None, "lines": 0, "rows": 0}


def extract_image(file_path: str) -> dict:
    """OCR a raster image (including multi-frame TIFF) line-by-line with Tesseract."""
    if not _ocr_enabled():
        return {"ok": False, "error": "ocr_unavailable:disabled"}
    try:
        from PIL import Image, ImageOps, ImageSequence
        import pytesseract
    except Exception as exc:
        return {"ok": False, "error": f"ocr_unavailable:{exc}"}
    try:
        with Image.open(file_path) as image:
            frames = list(ImageSequence.Iterator(image))[:_ocr_max_pages()]
            parts = []
            total_lines = 0
            total_rows = 0
            weighted_conf = 0.0
            weighted_chars = 0
            for frame in frames:
                frame = ImageOps.exif_transpose(frame)
                if frame.mode not in ("RGB", "L"):
                    frame = frame.convert("RGB")
                data = pytesseract.image_to_data(frame, lang=_ocr_lang(), output_type=pytesseract.Output.DICT)
                text, meta = _ocr_lines_to_text(_tesseract_lines_from_data(data))
                if text and text.strip():
                    parts.append(text)
                    total_lines += meta["lines"]
                    total_rows += meta["rows"]
                    chars = len(text)
                    weighted_chars += chars
                    weighted_conf += (meta["confidence"] or 0.0) * chars
            combined = "\n".join(parts).strip()
            confidence = round(weighted_conf / weighted_chars, 1) if weighted_chars else None
            return {
                "ok": True,
                "text": combined[:40000],
                "parser": "pytesseract",
                "ocr_mode": "lines",
                "needs_ocr": False,
                "ocr_used": bool(combined),
                "pages": len(frames),
                "ocr_confidence": confidence,
                "ocr_lines": total_lines,
                "ocr_rows": total_rows,
            }
    except Exception as exc:
        return {"ok": False, "error": f"ocr_error:{str(exc)[:200]}"}


def _column_ref_to_index(ref: str) -> int:
    letters = re.match(r"([A-Za-z]+)", ref or "")
    if not letters:
        return -1
    index = 0
    for ch in letters.group(1).upper():
        index = index * 26 + (ord(ch) - 64)
    return index - 1


def extract_pdf(file_path: str) -> dict:
    try:
        import fitz  # PyMuPDF
    except Exception as exc:
        return {"ok": False, "error": f"fitz_unavailable:{exc}"}

    try:
        doc = fitz.open(file_path)
    except Exception as exc:
        return {"ok": False, "error": f"pdf_open_failed:{exc}"}

    try:
        min_text_chars = max(1, int(os.environ.get("ATTACHMENT_PDF_TEXT_MIN_CHARS", "16")))
    except ValueError:
        min_text_chars = 16
    page_texts: dict[int, str] = {}
    weak_page_texts: dict[int, str] = {}
    image_only_pages = 0
    image_only_indices = []
    total_pages = len(doc)

    for page_index, page in enumerate(doc):
        if page_index >= 20:
            break
        text = page.get_text("text") or ""
        normalized = " ".join(text.split())
        if len(normalized) >= min_text_chars:
            page_texts[page_index] = normalized
        else:
            images = page.get_images(full=True)
            drawings = page.get_drawings()
            if images or drawings:
                image_only_pages += 1
                image_only_indices.append(page_index)
                if normalized:
                    # A few chars of text on a scan are often a stamp/footer,
                    # not a usable text layer. Keep them only as a fallback if
                    # OCR is unavailable or returns nothing.
                    weak_page_texts[page_index] = normalized
            elif normalized:
                page_texts[page_index] = normalized

    # OCR fallback for scans / weak-text pages. Pages with a real text layer are
    # not re-OCRed; at most ATTACHMENT_OCR_MAX_PAGES (default 5) pages are
    # rendered, which keeps a single attachment within a predictable budget.
    ocr_used = False
    ocr_error = None
    ocr_pages_done = 0
    ocr_lines = 0
    ocr_rows = 0
    ocr_conf_weighted = 0.0
    ocr_conf_chars = 0
    if image_only_indices and _ocr_enabled():
        try:
            dpi = max(110, min(300, int(os.environ.get("ATTACHMENT_OCR_DPI", "200"))))
        except ValueError:
            dpi = 200
        matrix = fitz.Matrix(dpi / 72.0, dpi / 72.0)
        for page_index in image_only_indices[:_ocr_max_pages()]:
            try:
                page = doc.load_page(page_index)
                pix = page.get_pixmap(matrix=matrix, alpha=False)
                text, error, meta = _ocr_image_bytes(pix.tobytes("png"))
                if text:
                    page_texts[page_index] = text
                    ocr_used = True
                    ocr_pages_done += 1
                    ocr_lines += meta.get("lines") or 0
                    ocr_rows += meta.get("rows") or 0
                    if meta.get("confidence") is not None:
                        ocr_conf_weighted += float(meta["confidence"]) * max(1, len(text))
                        ocr_conf_chars += max(1, len(text))
                elif error:
                    ocr_error = error
                    if error.startswith("ocr_unavailable:"):
                        break
            except Exception as exc:
                ocr_error = f"ocr_error:{str(exc)[:160]}"
                break

    # Preserve tiny text from scans only when OCR did not produce text for it.
    for page_index, weak in weak_page_texts.items():
        if page_index not in page_texts:
            page_texts[page_index] = weak

    doc.close()

    combined = "\n".join(page_texts[i] for i in sorted(page_texts)).strip()
    needs_ocr = not combined and image_only_pages > 0
    ocr_confidence = round(ocr_conf_weighted / ocr_conf_chars, 1) if ocr_conf_chars else None
    return {
        "ok": True,
        "text": combined[:40000],
        "parser": "pymupdf+ocr" if ocr_used else "pymupdf",
        "ocr_mode": "lines" if ocr_used else None,
        "needs_ocr": needs_ocr,
        "pages": total_pages,
        "image_only_pages": image_only_pages,
        "ocr_used": ocr_used,
        "ocr_pages": ocr_pages_done,
        "ocr_error": ocr_error,
        "ocr_confidence": ocr_confidence,
        "ocr_lines": ocr_lines,
        "ocr_rows": ocr_rows,
    }


def _strip_xml_namespaces(root: ET.Element) -> None:
    for elem in root.iter():
        if "}" in elem.tag:
            elem.tag = elem.tag.split("}", 1)[1]


def _safe_zip_read(zf: zipfile.ZipFile, name: str) -> str:
    try:
        with zf.open(name) as fh:
            return fh.read().decode("utf-8", errors="ignore")
    except Exception:
        return ""


def extract_docx(file_path: str) -> dict:
    try:
        with zipfile.ZipFile(file_path, "r") as zf:
            targets = [
                name for name in zf.namelist()
                if re.match(r"^word/(document|header\d+|footer\d+)\.xml$", name, re.I)
            ][:8]
            parts = []
            for name in targets:
                xml = _safe_zip_read(zf, name)
                if not xml:
                    continue
                try:
                    root = ET.fromstring(xml)
                    _strip_xml_namespaces(root)
                    texts = [t.text.strip() for t in root.iter("t") if t.text and t.text.strip()]
                    if texts:
                        parts.append(" ".join(texts))
                except Exception:
                    texts = re.findall(r"<w:t[^>]*>([\s\S]*?)</w:t>", xml, re.I)
                    texts = [re.sub(r"\s+", " ", t).strip() for t in texts if t and t.strip()]
                    if texts:
                        parts.append(" ".join(texts))
    except Exception as exc:
        return {"ok": False, "error": f"docx_open_failed:{exc}"}

    combined = "\n".join(parts).strip()
    return {
        "ok": True,
        "text": combined[:40000],
        "parser": "python_zip_docx",
        "needs_ocr": False,
    }


def extract_xlsx(file_path: str) -> dict:
    try:
        with zipfile.ZipFile(file_path, "r") as zf:
            shared_strings = []
            shared_xml = _safe_zip_read(zf, "xl/sharedStrings.xml")
            if shared_xml:
                try:
                    root = ET.fromstring(shared_xml)
                    _strip_xml_namespaces(root)
                    for si in root.iter("si"):
                        texts = [t.text or "" for t in si.iter("t")]
                        shared_strings.append("".join(texts).strip())
                except Exception:
                    pass

            worksheet_names = [
                name for name in zf.namelist()
                if re.match(r"^xl/worksheets/sheet\d+\.xml$", name, re.I)
            ][:10]
            lines = []
            for name in worksheet_names:
                xml = _safe_zip_read(zf, name)
                if not xml:
                    continue
                try:
                    root = ET.fromstring(xml)
                    _strip_xml_namespaces(root)
                    for row in root.iter("row"):
                        cells = {}
                        next_col = 0
                        for cell in row.iter("c"):
                            cell_type = cell.attrib.get("t", "")
                            value = ""
                            inline = cell.find("is")
                            if inline is not None:
                                value = "".join((t.text or "") for t in inline.iter("t")).strip()
                            else:
                                v = cell.find("v")
                                if v is not None and v.text:
                                    value = v.text.strip()
                                    if cell_type == "s" and value.isdigit():
                                        idx = int(value)
                                        value = shared_strings[idx] if 0 <= idx < len(shared_strings) else ""
                            value = re.sub(r"\s+", " ", value).strip()
                            # Position-aware placement: parse the cell reference (r="B5")
                            # so empty/gap cells keep column alignment.
                            ref = cell.attrib.get("r", "")
                            col = _column_ref_to_index(ref) if ref else next_col
                            if col < 0:
                                col = next_col
                            cells[col] = value
                            next_col = col + 1
                        if not cells:
                            continue
                        # Drop trailing empties only; keep interior/leading gaps.
                        end = max(cells) + 1
                        while end > 0 and not cells.get(end - 1):
                            end -= 1
                        if end == 0:
                            continue
                        values = [cells.get(i, "") for i in range(end)]
                        lines.append("\t".join(values))
                except Exception:
                    continue
    except Exception as exc:
        return {"ok": False, "error": f"xlsx_open_failed:{exc}"}

    combined = "\n".join(lines).strip()
    return {
        "ok": True,
        "text": combined[:40000],
        "parser": "python_zip_xlsx",
        "needs_ocr": False,
    }


def main() -> int:
    if len(sys.argv) < 2:
      print(json.dumps({"ok": False, "error": "usage: extract_attachment_text.py <kind> <file_path>"}))
      return 1

    kind = sys.argv[1]
    file_path = sys.argv[2] if len(sys.argv) > 2 else ""

    if kind == "ocr-status":
        info = {"ok": False, "pytesseract": False, "PIL": False, "tesseract": False}
        try:
            import pytesseract
            from PIL import Image  # noqa: F401
            info["pytesseract"] = True
            info["PIL"] = True
            try:
                info["tesseract_version"] = str(pytesseract.get_tesseract_version())
                info["tesseract"] = True
            except Exception as exc:
                info["tesseract_error"] = str(exc)[:160]
            info["ok"] = True
        except Exception as exc:
            info["error"] = str(exc)[:160]
        print(json.dumps(info, ensure_ascii=False))
        return 0
    if kind == "pdf":
        print(json.dumps(extract_pdf(file_path), ensure_ascii=False))
        return 0
    if kind == "image":
        print(json.dumps(extract_image(file_path), ensure_ascii=False))
        return 0
    if kind == "docx":
        print(json.dumps(extract_docx(file_path), ensure_ascii=False))
        return 0
    if kind == "xlsx":
        print(json.dumps(extract_xlsx(file_path), ensure_ascii=False))
        return 0

    print(json.dumps({"ok": False, "error": f"unsupported_kind:{kind}"}))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
