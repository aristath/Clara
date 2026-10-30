"""Live, read-only IMAP tools using the account and OAuth login owned by EDS."""

import asyncio
import base64
import imaplib
import json
import re
import ssl
from contextlib import contextmanager
from email import policy
from email.parser import BytesParser
from email.utils import parsedate_to_datetime

from eds_mcp.calendar import EDataServer
from eds_mcp.mail_parser import (
    MAX_BODY_LENGTH,
    clean_html,
    list_attachments_from_message,
    save_attachment_from_message,
)


def quoted(value):
    if b"\r" in value or b"\n" in value:
        raise ValueError("IMAP names and search terms cannot contain line breaks")
    return b'"' + value.replace(b"\\", b"\\\\").replace(b'"', b'\\"') + b'"'


def mailbox_name(value, encode=False):
    """IMAP mailbox names use modified UTF-7, independently of message encoding."""
    if encode:
        return re.sub(
            r"[^\x20-\x7e]+|&",
            lambda m: (
                "&-"
                if m[0] == "&"
                else "&"
                + base64.b64encode(m[0].encode("utf-16-be")).decode().rstrip("=").replace("/", ",")
                + "-"
            ),
            value,
        ).encode("ascii")
    return re.sub(
        rb"&([^-]*)-",
        lambda m: (
            b"&"
            if not m[1]
            else base64.b64decode(m[1].replace(b",", b"/") + b"=" * (-len(m[1]) % 4))
            .decode("utf-16-be")
            .encode()
        ),
        value,
    ).decode()


def checked(response):
    status, data = response
    if status != "OK":
        raise RuntimeError(f"Mail server rejected the request: {data}")
    return data


@contextmanager
def connection(account_uid):
    registry = EDataServer.SourceRegistry.new_sync(None)
    source = registry.ref_source(account_uid)
    if not source or not source.get_enabled() or not source.has_extension("Mail Account"):
        raise ValueError("Selected mail account is unavailable")
    auth = source.get_extension("Authentication")
    if source.get_extension("Mail Account").get_backend_name() != "imapx":
        raise ValueError("Live mail reading requires an IMAP account")
    if source.get_extension("Security").get_method() != "ssl-on-alternate-port":
        raise ValueError("Live mail reading requires an IMAP account with TLS")
    success, token, _expiry = source.get_oauth2_access_token_sync(None)
    if not success or not token:
        raise RuntimeError("Could not obtain the account's OAuth token from EDS")
    with imaplib.IMAP4_SSL(
        auth.get_host(),
        auth.get_port() or 993,
        ssl_context=ssl.create_default_context(),
        timeout=30,
    ) as client:
        credentials = f"user={auth.get_user()}\x01auth=Bearer {token}\x01\x01".encode()
        client.authenticate("XOAUTH2", lambda challenge: credentials if not challenge else b"")
        yield client


def select(client, folder):
    checked(client.select(quoted(mailbox_name(folder, encode=True)), readonly=True))


def folders(client):
    result = []
    for item in checked(client.list()):
        line = item[0] if isinstance(item, tuple) else item
        if not line:
            continue
        match = re.fullmatch(rb'\((.*?)\) (?:NIL|"(?:[^"\\]|\\.)*") (.*)', line)
        if not match:
            raise RuntimeError("Mail server returned an unreadable folder listing")
        if b"\\noselect" in match[1].lower().split():
            continue
        name = item[1] if isinstance(item, tuple) else match[2]
        if name.startswith(b'"') and name.endswith(b'"'):
            name = re.sub(rb"\\(.)", rb"\1", name[1:-1])
        result.append(mailbox_name(name))
    return result


def summaries(client, uids):
    if not uids:
        return []
    data = checked(
        client.uid("fetch", b",".join(uids), "(UID BODY.PEEK[HEADER.FIELDS (SUBJECT FROM DATE)])")
    )
    result = {}
    for item in data:
        if not isinstance(item, tuple):
            continue
        uid = re.search(rb"\bUID (\d+)\b", item[0])
        if not uid:
            raise RuntimeError("Mail server returned a message without its UID")
        message = BytesParser(policy=policy.default).parsebytes(item[1])
        result[uid[1]] = {
            "uid": uid[1].decode(),
            "subject": str(message.get("Subject", "")),
            "from": str(message.get("From", "")),
            "date": str(message.get("Date", "")),
        }
    return [result[uid] for uid in reversed(uids) if uid in result]


def received_order(item):
    try:
        return parsedate_to_datetime(item[1]["date"]).timestamp()
    except (TypeError, ValueError, OverflowError):
        return 0


def message(client, folder, uid):
    select(client, folder)
    if not str(uid).isdigit():
        raise ValueError("Message UID must be numeric")
    data = checked(client.uid("fetch", str(uid), "(BODY.PEEK[])"))
    for item in data:
        if isinstance(item, tuple):
            return BytesParser(policy=policy.default).parsebytes(item[1])
    raise ValueError("Message no longer exists in the selected folder")


async def list_mail_folders_logic(account_uid):
    def run():
        with connection(account_uid) as client:
            result = []
            for folder in folders(client):
                status = checked(
                    client.status(quoted(mailbox_name(folder, encode=True)), "(MESSAGES UNSEEN)")
                )
                counts = dict(re.findall(rb"(MESSAGES|UNSEEN) (\d+)", b" ".join(status)))
                if b"MESSAGES" not in counts or b"UNSEEN" not in counts:
                    raise RuntimeError("Mail server did not return complete folder counts")
                result.append(
                    {
                        "name": folder,
                        "unread": int(counts[b"UNSEEN"]),
                        "total": int(counts[b"MESSAGES"]),
                    }
                )
            return json.dumps(result, ensure_ascii=False)

    return await asyncio.to_thread(run)


async def get_emails_logic(account_uid, folder_name="Inbox", limit=10, format="json"):
    def run():
        with connection(account_uid) as client:
            select(client, folder_name)
            uids = checked(client.uid("search", None, "ALL"))[0].split()[-max(1, int(limit)) :]
            result = summaries(client, uids)
            if format == "summary":
                return (
                    "\n".join(
                        [
                            f"## Recent emails in {folder_name}",
                            *(
                                f"* UID {m['uid']}: **{m['subject']}** "
                                f"(from: {m['from']}, {m['date']})"
                                for m in result
                            ),
                        ]
                    )
                    if result
                    else f"No emails found in {folder_name}."
                )
            return json.dumps(result, ensure_ascii=False)

    return await asyncio.to_thread(run)


async def search_emails_logic(account_uid, query, folder_name=None, limit=10):
    def run():
        with connection(account_uid) as client:
            found = []
            for folder in [folder_name] if folder_name else folders(client):
                select(client, folder)
                # A literal handles Unicode and IMAP metacharacters without
                # interpolating the user's query into a protocol expression.
                client.literal = query.encode("utf-8")
                uids = checked(client.uid("search", "CHARSET", "UTF-8", "TEXT"))[0].split()[
                    -max(1, int(limit)) :
                ]
                found.extend((folder, item) for item in summaries(client, uids))
            result = {}
            for folder, item in sorted(found, key=received_order, reverse=True)[
                : max(1, int(limit))
            ]:
                result.setdefault(folder, []).append(item)
            return json.dumps(result, ensure_ascii=False)

    return await asyncio.to_thread(run)


async def get_email_body_logic(account_uid, message_uid, folder_name="INBOX"):
    def run():
        with connection(account_uid) as client:
            msg = message(client, folder_name, message_uid)
            body = msg.get_body(preferencelist=("plain", "html"))
            text = body.get_content() if body else "No readable text content found."
            if body and body.get_content_type() == "text/html":
                text = clean_html(text)
            if len(text) > MAX_BODY_LENGTH:
                text = text[:MAX_BODY_LENGTH] + "\n\n[... content truncated due to length ...]"
            return (
                "\n".join(f"{key}: {msg.get(key, '')}" for key in ("From", "To", "Subject", "Date"))
                + "\n"
                + "-" * 40
                + "\n"
                + text
            )

    return await asyncio.to_thread(run)


async def list_attachments_logic(account_uid, message_uid, folder_name="INBOX"):
    def run():
        with connection(account_uid) as client:
            return json.dumps(
                list_attachments_from_message(message(client, folder_name, message_uid).as_string())
            )

    return await asyncio.to_thread(run)


async def save_attachment_logic(account_uid, message_uid, folder_name, attachment_name):
    def run():
        with connection(account_uid) as client:
            path = save_attachment_from_message(
                message(client, folder_name, message_uid).as_string(), attachment_name
            )
            if path is None:
                raise ValueError("Attachment not found in the selected message")
            return f"Attachment saved to: {path}"

    return await asyncio.to_thread(run)


def install_mail(server):
    """Keep the upstream tools and resources, replacing their cache-only readers."""
    for operation in (
        list_mail_folders_logic,
        get_emails_logic,
        search_emails_logic,
        get_email_body_logic,
        list_attachments_logic,
        save_attachment_logic,
    ):
        setattr(server, operation.__name__, operation)
