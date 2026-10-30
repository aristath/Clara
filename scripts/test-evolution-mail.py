"""Mail protocol regressions without connecting to or modifying an account."""

import asyncio
import json
import tempfile
import unittest
from contextlib import contextmanager
from email.message import EmailMessage
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import evolution_mail as mail


class MailTests(unittest.TestCase):
    def setUp(self):
        self.client = MagicMock()
        self.client.select.return_value = ("OK", [b"2"])

        @contextmanager
        def connection(_uid):
            yield self.client

        self.connection = patch.object(mail, "connection", connection)
        self.connection.start()
        self.addCleanup(self.connection.stop)

    def run_tool(self, name, *args, **kwargs):
        return asyncio.run(getattr(mail, name)(*args, **kwargs))

    def test_mailbox_names_round_trip(self):
        for name in ("INBOX", "[Gmail]/All Mail", "Δουλειά & φίλοι", "台北/日本語"):
            with self.subTest(name=name):
                self.assertEqual(mail.mailbox_name(mail.mailbox_name(name, encode=True)), name)

    def test_live_folders_and_counts_including_literals(self):
        self.client.list.return_value = (
            "OK",
            [
                b'(\\HasNoChildren) "/" "INBOX"',
                b'(\\Noselect) "/" "[Gmail]"',
                (b'(\\HasNoChildren) "/" {6}', b"Quotes"),
            ],
        )
        self.client.status.return_value = ("OK", [b'"INBOX" (MESSAGES 12 UNSEEN 3)'])
        result = json.loads(self.run_tool("list_mail_folders_logic", "account"))
        self.assertEqual([m["name"] for m in result], ["INBOX", "Quotes"])
        self.assertEqual(result[0], {"name": "INBOX", "unread": 3, "total": 12})

    def test_latest_messages_use_uids_peek_and_decode_headers(self):
        self.client.uid.side_effect = [
            ("OK", [b"10 20 30"]),
            (
                "OK",
                [
                    (b"1 (UID 20 BODY[HEADER] {1}", b"Subject: older\r\n\r\n"),
                    b")",
                    (
                        b"2 (UID 30 BODY[HEADER] {1}",
                        b"Subject: =?utf-8?b?zprOsc67zrfOvM6tz4HOsQ==?=\r\n\r\n",
                    ),
                    b")",
                ],
            ),
        ]
        result = json.loads(self.run_tool("get_emails_logic", "account", limit="2"))
        self.assertEqual([m["uid"] for m in result], ["30", "20"])
        self.assertEqual(result[0]["subject"], "Καλημέρα")
        self.client.select.assert_called_once_with(b'"Inbox"', readonly=True)
        self.assertEqual(self.client.uid.call_args.args[1], b"20,30")
        self.assertIn("BODY.PEEK", self.client.uid.call_args.args[2])

    def test_search_preserves_global_limit_and_sends_utf8_literal(self):
        self.client.list.return_value = ("OK", [b'() "/" "INBOX"', b'() "/" "Archive"'])
        self.client.uid.side_effect = [
            ("OK", [b"10"]),
            (
                "OK",
                [(b"1 (UID 10 BODY[HEADER] {1}", b"Date: Thu, 29 Oct 2026 10:00:00 +0000\r\n\r\n")],
            ),
            ("OK", [b"20"]),
            (
                "OK",
                [(b"1 (UID 20 BODY[HEADER] {1}", b"Date: Fri, 30 Oct 2026 10:00:00 +0000\r\n\r\n")],
            ),
        ]
        query = 'Ιβάν "N"\\notes'
        result = json.loads(self.run_tool("search_emails_logic", "account", query, limit=1))
        self.assertEqual(list(result), ["Archive"])
        self.assertEqual(result["Archive"][0]["uid"], "20")
        args = self.client.uid.call_args_list[0].args
        self.assertEqual(args, ("search", "CHARSET", "UTF-8", "TEXT"))
        self.assertEqual(self.client.literal, query.encode())

    def test_provider_failure_is_not_empty_search(self):
        self.client.uid.return_value = ("NO", [b"Temporary provider failure"])
        with self.assertRaisesRegex(RuntimeError, "Temporary provider failure"):
            self.run_tool("search_emails_logic", "account", "XERJ", "INBOX")

    def test_missing_message_is_not_empty_body(self):
        self.client.uid.return_value = ("OK", [None])
        with self.assertRaisesRegex(ValueError, "no longer exists"):
            self.run_tool("get_email_body_logic", "account", "123")

    def test_body_and_attachments_are_read_without_flags_or_bridge(self):
        msg = EmailMessage()
        msg["Subject"] = "Καλημέρα"
        msg.set_content("A message body")
        msg.add_attachment(
            b"attachment bytes",
            maintype="application",
            subtype="octet-stream",
            filename="sample.bin",
        )
        self.client.uid.return_value = ("OK", [(b"1 (BODY[] {1}", msg.as_bytes())])
        body = self.run_tool("get_email_body_logic", "account", "123")
        self.assertIn("Subject: Καλημέρα", body)
        self.assertIn("A message body", body)
        attachments = json.loads(self.run_tool("list_attachments_logic", "account", "123"))
        self.assertEqual(attachments[0]["filename"], "sample.bin")
        with tempfile.TemporaryDirectory() as directory:
            with patch("eds_mcp.mail_parser.tempfile.mkdtemp", return_value=directory):
                result = self.run_tool(
                    "save_attachment_logic", "account", "123", "INBOX", "sample.bin"
                )
            self.assertEqual(result, f"Attachment saved to: {directory}/sample.bin")
            self.assertEqual((Path(directory) / "sample.bin").read_bytes(), b"attachment bytes")
        self.assertTrue(
            all(call.kwargs == {"readonly": True} for call in self.client.select.call_args_list)
        )
        self.assertTrue(
            all(
                call.args == ("fetch", "123", "(BODY.PEEK[])")
                for call in self.client.uid.call_args_list
            )
        )

    def test_install_keeps_calendar_functions(self):
        calendar = object()
        server = SimpleNamespace(calendar_sync_snapshot=calendar)
        mail.install_mail(server)
        self.assertIs(server.get_emails_logic, mail.get_emails_logic)
        self.assertIs(server.calendar_sync_snapshot, calendar)

    def test_tls_oauth_and_token_failures(self):
        self.connection.stop()
        auth = MagicMock()
        auth.get_host.return_value = "imap.gmail.com"
        auth.get_port.return_value = 993
        auth.get_user.return_value = "account@example.org"
        source = MagicMock()
        source.get_extension.side_effect = lambda name: auth
        auth.get_backend_name.return_value = "imapx"
        auth.get_method.return_value = "ssl-on-alternate-port"
        source.get_oauth2_access_token_sync.return_value = (True, "test-token", 3600)
        with patch.object(mail.EDataServer.SourceRegistry, "new_sync") as registry:
            registry.return_value.ref_source.return_value = source
            with patch.object(mail.imaplib, "IMAP4_SSL") as constructor:
                with mail.connection("account"):
                    pass
                client = constructor.return_value.__enter__.return_value
                mechanism, callback = client.authenticate.call_args.args
                self.assertEqual(mechanism, "XOAUTH2")
                self.assertIn(b"Bearer test-token", callback(b""))
                self.assertEqual(callback(b"authentication error"), b"")
                self.assertTrue(constructor.call_args.kwargs["ssl_context"].check_hostname)
                source.get_oauth2_access_token_sync.side_effect = RuntimeError(
                    "Token refresh failed"
                )
                with (
                    self.assertRaisesRegex(RuntimeError, "Token refresh failed"),
                    mail.connection("account"),
                ):
                    self.fail("Authentication failure must not open a connection")
                self.assertEqual(constructor.call_count, 1)


if __name__ == "__main__":
    unittest.main()
