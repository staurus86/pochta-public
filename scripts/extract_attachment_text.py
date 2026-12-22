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


def _ocr_image_bytes(image_bytes: bytes) -> tuple[str, str | None]:
    """OCR one in-memory PNG/JPEG image. Returns (text, error)."""
    try:
        import pytesseract
        from PIL import Image
    except Exception as exc:
        return "", f"ocr_unavailable:{str(exc)[:160]}"
    try:
        image = Image.open(io.BytesIO(image_bytes))
        if image.mode not in ("RGB", "L"):
            image = image.convert("RGB")
        text = pytesseract.image_to_string(image, lang=_ocr_lang())
        return " ".join((text or "").split()), None
    except Exception as exc:
        message = str(exc)
        if any(marker in message.lower() for marker in ("tesseract is not installed", "tesseractnotfound", "tesseract not found")):
            return "", f"ocr_unavailable:{message[:160]}"
        return "", f"ocr_error:{message[:160]}"


def extract_image(file_path: str) -> dict:
    """OCR a raster image (including multi-frame TIFF) with pytesseract."""
    if not _ocr_enabled():
        return {"ok": False, "error": "ocr_unavailable:disabled"}
    try:
        from PIL import Image, ImageOps, ImageSequence
        import pytesseract  # noqa: F401
    except Exception as exc:
        return {"ok": False, "error": f"ocr_unavailable:{exc}"}
    try:
        with Image.open(file_path) as image:
            frames = list(ImageSequence.Iterator(image))[:_ocr_max_pages()]
            parts = []
            for frame in frames:
                frame = ImageOps.exif_transpose(frame)
                if frame.mode not in ("RGB", "L"):
                    frame = frame.convert("RGB")
                text = pytesseract.image_to_string(frame, lang=_ocr_lang())
                if text and text.strip():
                    parts.append(" ".join(text.split()))
            combined = "\n".join(parts).strip()
            return {
                "ok": True,
                "text": combined[:40000],
                "parser": "pytesseract",
                "needs_ocr": False,
                "ocr_used": bool(combined),
                "pages": len(frames),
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

    texts = []
    image_only_pages = 0
    image_only_indices = []
    total_pages = len(doc)

    for page_index, page in enumerate(doc):
        if page_index >= 20:
            break
        text = page.get_text("text") or ""
        normalized = " ".join(text.split())
        if normalized:
            texts.append(normalized)
        else:
            images = page.get_images(full=True)
            drawings = page.get_drawings()
            if images or drawings:
                image_only_pages += 1
                image_only_indices.append(page_index)

    # OCR fallback for scans / image-only pages. Pages with usable embedded text
    # are not re-OCRed; at most ATTACHMENT_OCR_MAX_PAGES (default 5) pages are
    # rendered, which keeps a single attachment within a predictable budget.
    ocr_used = False
    ocr_error = None
    ocr_pages_done = 0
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
                text, error = _ocr_image_bytes(pix.tobytes("png"))
                if text:
                    texts.append(text)
                    ocr_used = True
                    ocr_pages_done += 1
                elif error:
                    ocr_error = error
                    if error.startswith("ocr_unavailable:"):
                        break
            except Exception as exc:
                ocr_error = f"ocr_error:{str(exc)[:160]}"
                break

    doc.close()

    combined = "\n".join(texts).strip()
    needs_ocr = not combined and image_only_pages > 0
    return {
        "ok": True,
        "text": combined[:40000],
        "parser": "pymupdf+ocr" if ocr_used else "pymupdf",
        "needs_ocr": needs_ocr,
        "pages": total_pages,
        "image_only_pages": image_only_pages,
        "ocr_used": ocr_used,
        "ocr_pages": ocr_pages_done,
        "ocr_error": ocr_error,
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
