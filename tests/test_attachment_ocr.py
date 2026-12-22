import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

import extract_attachment_text as eat  # noqa: E402


class OcrLayoutTests(unittest.TestCase):
    def test_fix_merged_splits_glued_words_but_not_codes(self):
        self.assertEqual(
            eat._fix_merged("RacoНаружноеУплотнениеПоверхности"),
            "Raco Наружное Уплотнение Поверхности",
        )
        self.assertEqual(eat._fix_merged("PartNumbering System"), "PartNumbering System")
        self.assertEqual(eat._fix_merged("1180-334-1-0"), "1180-334-1-0")

    def test_tesseract_lines_group_words_and_confidence(self):
        data = {
            "text": ["Насос", "AP025", "10", "шт.", ""],
            "conf": ["95", "90", "92", "90", "-1"],
            "left": [10, 88, 176, 204, 0],
            "top": [20, 20, 20, 20, 0],
            "width": [70, 80, 20, 40, 0],
            "height": [20, 20, 20, 20, 0],
            "page_num": [1, 1, 1, 1, 1],
            "block_num": [1, 1, 1, 1, 1],
            "par_num": [1, 1, 1, 1, 1],
            "line_num": [1, 1, 1, 1, 1],
        }
        lines = eat._tesseract_lines_from_data(data)
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["text"], "Насос AP025 10 шт.")
        self.assertEqual(lines[0]["bbox"], (10.0, 20.0, 244.0, 40.0))
        self.assertGreater(lines[0]["conf"], 90)

    def test_large_word_gap_becomes_column_tab(self):
        data = {
            "text": ["AP025", "Насос", "10"],
            "conf": ["95", "93", "90"],
            "left": [10, 220, 600],
            "top": [20, 20, 20],
            "width": [80, 120, 30],
            "height": [30, 30, 30],
            "page_num": [1, 1, 1],
            "block_num": [1, 1, 1],
            "par_num": [1, 1, 1],
            "line_num": [1, 1, 1],
        }
        lines = eat._tesseract_lines_from_data(data)
        self.assertEqual(lines[0]["text"], "AP025\tНасос\t10")

    def test_rows_reconstruct_table_columns_and_drop_low_confidence(self):
        lines = [
            {"bbox": (10, 20, 60, 40), "text": "Насос", "conf": 95, "page": 1, "block": 1, "line": 1},
            {"bbox": (400, 21, 470, 39), "text": "10 шт.", "conf": 90, "page": 1, "block": 2, "line": 1},
            {"bbox": (10, 80, 70, 100), "text": "Клапан", "conf": 92, "page": 1, "block": 3, "line": 1},
            {"bbox": (400, 81, 460, 99), "text": "2 шт.", "conf": 30, "page": 1, "block": 4, "line": 1},
            {"bbox": (10, 150, 80, 170), "text": "Низкая", "conf": 10, "page": 1, "block": 5, "line": 1},
        ]
        text, meta = eat._ocr_lines_to_text(lines, min_conf=20)
        self.assertEqual(text, "Насос\t10 шт.\nКлапан\t2 шт.")
        self.assertEqual(meta["lines"], 4)
        self.assertEqual(meta["rows"], 2)
        self.assertGreater(meta["confidence"], 70)
        self.assertLess(meta["confidence"], 90)

    def test_same_row_small_gap_joins_with_space(self):
        lines = [
            {"bbox": (10, 20, 80, 40), "text": "Насос", "conf": 95, "page": 1, "block": 1, "line": 1},
            {"bbox": (85, 20, 150, 40), "text": "AP025", "conf": 91, "page": 1, "block": 1, "line": 2},
            {"bbox": (10, 90, 120, 110), "text": "Клапан", "conf": 93, "page": 1, "block": 2, "line": 1},
        ]
        text, _ = eat._ocr_lines_to_text(lines, min_conf=20)
        self.assertEqual(text, "Насос AP025\nКлапан")

    def test_empty_tesseract_data(self):
        self.assertEqual(eat._tesseract_lines_from_data({"text": []}), [])
        self.assertEqual(eat._ocr_lines_to_text([], min_conf=20)[1], {"confidence": None, "lines": 0, "rows": 0})


if __name__ == "__main__":
    unittest.main()
