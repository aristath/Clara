import testConfig from "../../../../tests/config.ts"
import runtime from "../core/runtime-config"
const originalBinary = runtime.himalayaBinary
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { callBuiltinTool } from "./registry"
import { himalayaCommands } from "./himalaya"
import { shutdownHimalaya } from "../integrations/himalaya"
import type { ToolResult } from "./types"
import { createServer, type Server } from "node:net"

const nativeState = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/users", async (importOriginal) => ({
	...(await importOriginal<typeof import("../core/users")>()),
	userDataDir: () => nativeState.root,
}))

// Enable explicitly for installation/deployment verification. Ordinary unit tests
// verify transport with local fixtures and require no mail credentials or binary.
const binary = testConfig.himalayaTestBin
describe.runIf(Boolean(binary))("real Himalaya v2.2.1 tool contract", () => {
	let root: string
	let config: string
	let messageId: string
	let smtp: Server
	let imap: Server
	const folders = new Set(["INBOX", "[Gmail]/Sent Mail"])
	const labels = new Map([
		["42", new Set<string>()],
		["43", new Set<string>()],
	])
	const deliveries: { recipients: string[]; raw: string }[] = []
	async function tool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
		const result = await callBuiltinTool(name, args)
		if (!result || typeof result === "string") throw new Error("Missing structured Himalaya result")
		expect(result.ok, JSON.stringify(result)).toBe(true)
		return result
	}
	function output<T>(result: ToolResult): T {
		return (result.data?.output ?? JSON.parse(readFileSync(result.data?.stdoutPath as string, "utf8"))) as T
	}
	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "clara-himalaya-native-"))
		nativeState.root = root
		smtp = createServer((socket) => {
			socket.setEncoding("utf8")
			socket.write("220 localhost fixture\r\n")
			let buffer = "",
				dataMode = false,
				raw = ""
			const recipients: string[] = []
			socket.on("data", (chunk: string) => {
				buffer += chunk
				while (buffer.includes("\r\n")) {
					const boundary = buffer.indexOf("\r\n")
					const line = buffer.slice(0, boundary)
					buffer = buffer.slice(boundary + 2)
					if (dataMode) {
						if (line === ".") {
							deliveries.push({ recipients: [...recipients], raw })
							dataMode = false
							raw = ""
							socket.write("250 captured locally\r\n")
						} else raw += (line.startsWith("..") ? line.slice(1) : line) + "\r\n"
					} else if (/^(EHLO|HELO)/i.test(line)) socket.write("250-localhost\r\n250 8BITMIME\r\n")
					else if (/^RCPT/i.test(line)) {
						recipients.push(line)
						socket.write("250 recipient\r\n")
					} else if (/^DATA/i.test(line)) {
						dataMode = true
						socket.write("354 data\r\n")
					} else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n")
					else socket.write("250 OK\r\n")
				}
			})
		})
		await new Promise<void>((resolve) => smtp.listen(0, "127.0.0.1", resolve))
		const address = smtp.address()
		if (!address || typeof address === "string") throw new Error("No SMTP port")
		imap = createServer((socket) => {
			socket.setEncoding("utf8")
			socket.write("* PREAUTH [CAPABILITY IMAP4rev1 X-GM-EXT-1] local Gmail fixture\r\n")
			let buffer = ""
			socket.on("data", (chunk: string) => {
				buffer += chunk
				while (buffer.includes("\r\n")) {
					const boundary = buffer.indexOf("\r\n")
					const line = buffer.slice(0, boundary)
					buffer = buffer.slice(boundary + 2)
					const split = line.indexOf(" "),
						tag = line.slice(0, split),
						command = line.slice(split + 1)
					const values = [...command.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((match) =>
						match[1].replace(/\\([\\"])/g, "$1"),
					)
					if (/^CAPABILITY$/i.test(command)) socket.write("* CAPABILITY IMAP4rev1 X-GM-EXT-1\r\n")
					else if (/^LIST\b/i.test(command))
						for (const name of folders)
							socket.write(`* LIST (\\HasNoChildren) "/" ${JSON.stringify(name)}\r\n`)
					else if (/^SELECT\b/i.test(command))
						socket.write("* FLAGS (\\Seen \\Flagged)\r\n* 2 EXISTS\r\n* OK [UIDVALIDITY 1] valid\r\n")
					else if (/^CREATE\b/i.test(command)) folders.add(values[0] ?? command.split(" ")[1])
					else if (/^RENAME\b/i.test(command)) {
						folders.delete(values[0] ?? command.split(" ")[1])
						folders.add(values[1] ?? command.split(" ")[2])
					} else if (/^DELETE\b/i.test(command)) folders.delete(values[0] ?? command.split(" ")[1])
					else if (/^UID STORE\b/i.test(command)) {
						const selected = command.split(" ")[2].split(",")
						for (const id of selected)
							for (const value of values)
								if (command.includes("+X-GM-LABELS")) labels.get(id)?.add(value)
								else labels.get(id)?.delete(value)
					} else if (/^UID FETCH\b/i.test(command)) {
						for (const id of command.split(" ")[2].split(","))
							if (labels.has(id))
								socket.write(
									`* 1 FETCH (UID ${id} X-GM-LABELS (${[...labels.get(id)!].map((name) => JSON.stringify(name)).join(" ")}))\r\n`,
								)
					} else if (/^UID SEARCH\b/i.test(command)) {
						const found = [...labels]
							.filter(([, tags]) => values.every((value) => tags.has(value)))
							.map(([id]) => id)
						socket.write(`* SEARCH ${found.join(" ")}\r\n`)
					} else if (/^LOGOUT$/i.test(command)) {
						socket.end(`* BYE fixture\r\n${tag} OK bye\r\n`)
						continue
					} else {
						socket.write(`${tag} BAD unexpected fixture command\r\n`)
						continue
					}
					socket.write(`${tag} OK completed\r\n`)
				}
			})
		})
		await new Promise<void>((resolve) => imap.listen(0, "127.0.0.1", resolve))
		const imapAddress = imap.address()
		if (!imapAddress || typeof imapAddress === "string") throw new Error("No IMAP port")
		const mail = join(root, "mail")
		for (const folder of ["", "Archive", "Drafts", "Trash", "Sent"])
			for (const dir of ["cur", "new", "tmp"]) mkdirSync(join(mail, folder, dir), { recursive: true })
		config = join(root, "config.toml")
		writeFileSync(
			config,
			`[accounts.test]\ndefault = true\nemail = "clara@example.invalid"\nmaildir.root = "${mail}"\nmailbox.alias.inbox = "${mail}"\nmailbox.alias.archive = "Archive"\nmailbox.alias.drafts = "Drafts"\nmailbox.alias.trash = "Trash"\nmailbox.alias.sent = "Sent"\nsmtp.server = "smtp://127.0.0.1:${address.port}"\nsmtp.starttls = false\n[accounts.gmail_fixture]\nemail = "fixture@example.invalid"\nimap.server = "imap://127.0.0.1:${imapAddress.port}"\nimap.starttls = false\n`,
		)
		const wrapper = join(root, "himalaya-fixture")
		writeFileSync(
			wrapper,
			`#!/usr/bin/env python3\nimport os,sys\nos.execv(${JSON.stringify(binary)}, [${JSON.stringify(binary)}, ${JSON.stringify("--config=" + config)}] + sys.argv[1:])\n`,
			{ mode: 0o700 },
		)
		runtime.himalayaBinary = wrapper
	})
	afterAll(async () => {
		await shutdownHimalaya()
		await new Promise<void>((resolve) => smtp.close(() => resolve()))
		await new Promise<void>((resolve) => imap.close(() => resolve()))
		runtime.himalayaBinary = originalBinary
		vi.unstubAllEnvs()
		rmSync(root, { recursive: true, force: true })
	})
	it("maps every retained native operation to real CLI flags", () => {
		expect(execFileSync(binary!, ["--version"], { encoding: "utf8" })).toMatch(/v2\.2\.1/)
		for (const command of himalayaCommands) {
			const help = execFileSync(binary!, [...command.path, "--help"], { encoding: "utf8" })
			for (const argument of command.arguments)
				if (argument.flag) expect(help, command.name).toContain(argument.flag)
		}
	}, 30000)
	it("imports, searches and reads MIME with opaque IDs and Unicode", async () => {
		const raw =
			'From: Alice <alice@example.invalid>\r\nReply-To: support@example.invalid\r\nTo: clara@example.invalid, carol@example.invalid\r\nCc: bob@example.invalid, carol@example.invalid\r\nSubject: Invoice\r\nMessage-ID: <fixture@example.invalid>\r\nDate: Thu, 08 Oct 2026 07:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="fixture"\r\n\r\n--fixture\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nΚαλημέρα invoice.\r\n--fixture\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="invoice.txt"\r\n\r\nYXR0YWNobWVudAo=\r\n--fixture--\r\n'
		// Seed an isolated mailbox through the CLI; raw imports are not Clara tools.
		messageId = (
			JSON.parse(
				execFileSync(binary!, ["message", "add", "--json", "--config=" + config, "--mailbox=inbox"], {
					input: raw,
					encoding: "utf8",
				}),
			) as { id: string }
		).id
		expect(typeof messageId).toBe("string")
		const matches = output<{ envelopes: { id: string; flags: unknown[] }[] }>(
			await tool("himalaya_envelope_search", { query: ["body", "Καλημέρα"] }),
		)
		expect(matches.envelopes[0].id).toBe(messageId)
		const read = await tool("himalaya_message_read", { id: messageId })
		expect(JSON.stringify(output(read))).toContain("Καλημέρα")
		expect(matches.envelopes[0].flags).toEqual([])
	})
	it("lists and downloads exact attachment bytes", async () => {
		const a = output<{ attachments: { id: string; filename: string }[] }>(
			await tool("himalaya_attachment_list", { message_id: messageId }),
		)
		expect(a.attachments[0].filename).toBe("invoice.txt")
		const dir = join(root, "downloads")
		mkdirSync(dir)
		await tool("himalaya_attachment_download", {
			message_id: messageId,
			attachment_ids: [a.attachments[0].id],
			dir,
		})
		expect(readFileSync(join(dir, "invoice.txt"), "utf8")).toBe("attachment\n")
	})
	it("derives reply-all recipients and preserves native thread headers", async () => {
		const result = await tool("himalaya_message_reply_all", {
			id: messageId,
			body: "Reply body",
			json: false,
			posting_style: "none",
		})
		const raw = result.data?.stdout as string
		expect(raw).toMatch(/To:.*support@example\.invalid.*carol@example\.invalid/)
		expect(raw).toMatch(/Cc:.*bob@example\.invalid/)
		expect(raw).not.toMatch(/(?:To|Cc):.*clara@example\.invalid/)
		expect(raw).toContain("In-Reply-To: <fixture@example.invalid>")
		expect(raw).toContain("References: <fixture@example.invalid>")
	})
	it("saves a correctly flagged draft, changes flags, copies, moves, and deletes", async () => {
		await tool("himalaya_message_compose", {
			to: ["bob@example.invalid"],
			subject: "Draft",
			body: "Draft body",
			save: "drafts",
		})
		const saved = output<{ envelopes: { id: string }[] }>(
			await tool("himalaya_envelope_list", { mailbox: "drafts" }),
		)
		await tool("himalaya_flag_add", { mailbox: "drafts", message_ids: [saved.envelopes[0].id], flag: ["draft"] })
		const drafts = output<{ envelopes: { flags: { iana: string }[] }[] }>(
			await tool("himalaya_envelope_list", { mailbox: "drafts" }),
		)
		expect(drafts.envelopes[0].flags.some((f) => f.iana === "draft")).toBe(true)
		await tool("himalaya_flag_add", { message_ids: [messageId], flag: ["seen", "flagged"] })
		await tool("himalaya_flag_remove", { message_ids: [messageId], flag: ["seen"] })
		await tool("himalaya_message_copy", { message_ids: [messageId], from: "inbox", to: "archive" })
		await tool("himalaya_message_move", { message_ids: [messageId], from: "inbox", to: "archive" })
		const a = output<{ envelopes: { id: string }[] }>(await tool("himalaya_envelope_list", { mailbox: "archive" }))
		expect(a.envelopes).toHaveLength(2)
		await tool("himalaya_message_delete", { message_ids: [a.envelopes[0].id], mailbox: "archive" })
		const t = output<{ envelopes: { id: string }[] }>(await tool("himalaya_envelope_list", { mailbox: "trash" }))
		await tool("himalaya_message_delete", { message_ids: [t.envelopes[0].id], mailbox: "trash" })
		expect(
			output<{ envelopes: unknown[] }>(await tool("himalaya_envelope_list", { mailbox: "trash" })).envelopes,
		).toEqual([])
	})
	it("sends through a local capture server with Bcc and accurate partial-success results", async () => {
		const sent = await tool("himalaya_message_compose", {
			to: ["alice@example.invalid"],
			bcc: ["blind@example.invalid"],
			subject: "Captured only",
			body: "Body",
			send: true,
			save: "sent",
		})
		expect(sent.ok).toBe(true)
		expect(deliveries).toHaveLength(1)
		expect(deliveries[0].recipients.some((r) => r.includes("blind@example.invalid"))).toBe(true)
		expect(deliveries[0].raw).not.toMatch(/^Bcc:/im)
		const failedCopy = await callBuiltinTool("himalaya_message_compose", {
			to: ["alice@example.invalid"],
			body: "Captured only",
			send: true,
			save: "MissingFolder",
		})
		expect(failedCopy).toMatchObject({ ok: false, data: { sent: true, saveCopyFailed: true } })
		expect(deliveries).toHaveLength(2)
	})
	it("manages folders and tags through the real CLI against a local Gmail-like IMAP server", async () => {
		const account = "gmail_fixture"
		await tool("himalaya_mailbox_create", { account, name: "Temporary" })
		expect(folders.has("Temporary")).toBe(true)
		await tool("himalaya_mailbox_rename", { account, name: "Temporary", new_name: "Renamed" })
		expect(folders.has("Renamed")).toBe(true)
		await tool("himalaya_mailbox_delete", { account, name: "Renamed" })
		expect(folders.has("Renamed")).toBe(false)
		const updated = await tool("himalaya_message_tags_update", {
			account,
			message_ids: ["42", "43"],
			add: ["invoices", "follow-up"],
		})
		expect(updated.data?.messages).toEqual([
			{ id: "42", tags: ["invoices", "follow-up"] },
			{ id: "43", tags: ["invoices", "follow-up"] },
		])
		const searched = await tool("himalaya_message_tags_search", { account, tags: ["invoices", "follow-up"] })
		expect(searched.data?.message_ids).toEqual(["42", "43"])
		await tool("himalaya_message_tags_update", { account, message_ids: ["42"], remove: ["follow-up"] })
		const read = await tool("himalaya_message_tags_get", { account, message_ids: ["42"] })
		expect(read.data?.messages).toEqual([{ id: "42", tags: ["invoices"] }])
	})
})
