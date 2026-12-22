import importlib.util
import unittest
from email import encoders
from email.mime.base import MIMEBase
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("mailbox_file_runner", ROOT / "project 3" / "mailbox_file_runner.py")
mbr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mbr)


class MailboxHtmlParserTests(unittest.TestCase):
    def test_corrupted_plain_uses_clean_html_alternative(self):
        msg = MIMEMultipart("alternative")
        msg.attach(MIMEText("?????? ????,\r\n\r\n????? ??????", "plain", "utf-8"))
        msg.attach(MIMEText("<html><body><p>Добрый день!</p><p>Прошу выставить КП на насос.</p></body></html>", "html", "utf-8"))
        body, attachments, attachment_data = mbr.extract_body_and_attachments(msg)
        self.assertNotIn("????", body)
        self.assertIn("Добрый день!", body)
        self.assertIn("Прошу выставить КП на насос.", body)
        self.assertEqual(attachments, [])
        self.assertEqual(attachment_data, [])

    def test_clean_plain_remains_default_when_html_is_also_clean(self):
        msg = MIMEMultipart("alternative")
        msg.attach(MIMEText("Здравствуйте! Пришлите цену?", "plain", "utf-8"))
        msg.attach(MIMEText("<html><body><p>Здравствуйте! Пришлите цену?</p></body></html>", "html", "utf-8"))
        body, _, _ = mbr.extract_body_and_attachments(msg)
        self.assertEqual(body, "Здравствуйте! Пришлите цену?")

    def test_html_parser_strips_technical_blocks_and_decodes_entities(self):
        html = """
        <html><head><title>Служебный заголовок</title>
        <style>.x { color: red; }</style><script>alert('x')</script></head>
        <body><!-- комментарий --><p>ООО &laquo;Ромашка&raquo;</p>
        <div>Цена&nbsp;100&nbsp;руб. &amp; срок поставки</div>
        <p>Срок<br/>поставки — 5 дней</p><noscript>не показывать</noscript></body></html>
        """
        text = mbr.strip_html(html)
        self.assertIn("ООО «Ромашка»", text)
        self.assertIn("Цена 100 руб. & срок поставки", text)
        self.assertIn("Срок\nпоставки — 5 дней", text)
        self.assertNotIn("color: red", text)
        self.assertNotIn("alert", text)
        self.assertNotIn("Служебный заголовок", text)
        self.assertNotIn("не показывать", text)
        self.assertNotIn("комментарий", text)

    def test_inline_tags_do_not_split_or_corrupt_words(self):
        text = mbr.strip_html("<p><b>Насо</b>с центробежный <i>AP025</i></p>")
        self.assertEqual(text, "Насос центробежный AP025")

    def test_html_alternative_in_koi8_r_is_decoded(self):
        msg = MIMEMultipart("alternative")
        msg.attach(MIMEText("?????? ????!", "plain", "utf-8"))
        msg.attach(MIMEText("<p>Добрый день! Нужен насос.</p>", "html", "koi8-r"))
        body, _, _ = mbr.extract_body_and_attachments(msg)
        self.assertIn("Добрый день!", body)
        self.assertIn("Нужен насос.", body)
        self.assertNotIn("????", body)

    def test_when_both_parts_corrupted_the_cleaner_one_wins(self):
        self.assertEqual(mbr._choose_body(["?????? ???? ????"], ["Добрый ???!"]), "Добрый ???!")
        self.assertEqual(mbr._choose_body(["Добрый ???!"], ["?????? ???? ???? ????"]), "Добрый ???!")

    def test_non_multipart_html_body_is_stripped(self):
        msg = MIMEText("<div>Добрый день!</div><p>Нужен <b>насос</b>.</p>", "html", "utf-8")
        body, _, _ = mbr.extract_body_and_attachments(msg)
        self.assertIn("Добрый день!", body)
        self.assertIn("Нужен насос.", body)
        self.assertNotIn("<div>", body)

    def test_attachments_survive_alternative_selection(self):
        msg = MIMEMultipart("mixed")
        alt = MIMEMultipart("alternative")
        alt.attach(MIMEText("?????? ????!", "plain", "utf-8"))
        alt.attach(MIMEText("<p>Добрый день!</p><p>Запрос цены.</p>", "html", "utf-8"))
        msg.attach(alt)
        att = MIMEBase("application", "pdf")
        att.set_payload(b"%PDF-1.4 test")
        encoders.encode_base64(att)
        att.add_header("Content-Disposition", "attachment", filename="request.pdf")
        msg.attach(att)
        body, attachments, attachment_data = mbr.extract_body_and_attachments(msg)
        self.assertIn("Добрый день!", body)
        self.assertNotIn("????", body)
        self.assertEqual(attachments, ["request.pdf"])
        self.assertEqual(attachment_data[0]["filename"], "request.pdf")
        self.assertEqual(attachment_data[0]["size"], len(b"%PDF-1.4 test"))


if __name__ == "__main__":
    unittest.main()
