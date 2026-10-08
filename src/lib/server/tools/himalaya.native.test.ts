import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { callBuiltinTool } from "./registry"
import { himalayaCommands } from "./himalaya"
import { himalayaProcessStatus, himalayaProcessInput, shutdownHimalaya } from "../integrations/himalaya"
import type { ToolResult } from "./types"
import { createServer, type Server } from "node:net"

const nativeState = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/users", async (importOriginal) => ({
	...(await importOriginal<typeof import("../core/users")>()),
	userDataDir: () => nativeState.root,
}))

// Enable explicitly for installation/deployment verification. Ordinary unit tests
// verify transport with local fixtures and require no mail credentials or binary.
const binary = process.env.CLARA_HIMALAYA_TEST_BIN
describe.runIf(Boolean(binary))("real Himalaya v2.2.1 tool contract", () => {
	let root: string
	let config: string
	let messageId: string
	let smtp: Server
	const deliveries: { recipients: string[]; raw: string }[] = []
	async function tool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
		const result = await callBuiltinTool(name, { config: [config], ...args })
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
		const mail = join(root, "mail")
		for (const folder of ["", "Archive", "Drafts", "Trash", "Sent"])
			for (const dir of ["cur", "new", "tmp"]) mkdirSync(join(mail, folder, dir), { recursive: true })
		config = join(root, "config.toml")
		writeFileSync(
			config,
			`[accounts.test]\ndefault = true\nemail = "clara@example.invalid"\nmaildir.root = "${mail}"\nmailbox.alias.inbox = "${mail}"\nmailbox.alias.archive = "Archive"\nmailbox.alias.drafts = "Drafts"\nmailbox.alias.trash = "Trash"\nmailbox.alias.sent = "Sent"\nsmtp.server = "smtp://127.0.0.1:${address.port}"\nsmtp.starttls = false\n`,
		)
		vi.stubEnv("CLARA_HIMALAYA_BIN", binary)
	})
	afterAll(async () => {
		await shutdownHimalaya()
		await new Promise<void>((resolve) => smtp.close(() => resolve()))
		vi.unstubAllEnvs()
		rmSync(root, { recursive: true, force: true })
	})
	it("matches every actual native command leaf, including optional m2dir", () => {
		expect(execFileSync(binary!, ["--version"], { encoding: "utf8" })).toMatch(/v2\.2\.1 .*\+m2dir/)
		const leaves: string[] = []
		function visit(path: string[]) {
			const help = execFileSync(binary!, [...path, "--help"], { encoding: "utf8" })
			const section = /\nCommands:\n([\s\S]*?)\n(?:Options:|Arguments:)/.exec(help)?.[1]
			if (!section) {
				const command = himalayaCommands.find((c) => c.path.join(" ") === path.join(" "))
				expect(command, path.join(" ")).toBeDefined()
				const flags = help.split("\n").flatMap((line) => {
					const flag = /^\s+(?:-\w, )?(--[a-z][a-z0-9-]*)/.exec(line)?.[1]
					return flag && !["--help", "--version"].includes(flag) ? [flag] : []
				})
				expect(flags.sort(), path.join(" ")).toEqual(
					command!.arguments.flatMap((a) => (a.flag ? [a.flag] : [])).sort(),
				)
				leaves.push(path.join(" "))
				return
			}
			for (const line of section.split("\n")) {
				const name = /^ {2}([a-z][a-z0-9-]*)\s/.exec(line)?.[1]
				if (name && name !== "help") visit([...path, name])
			}
		}
		visit([])
		expect(leaves.sort()).toEqual(himalayaCommands.map((c) => c.path.join(" ")).sort())
	}, 30000)
	it("imports, searches and reads MIME with opaque IDs and Unicode", async () => {
		const raw =
			'From: Alice <alice@example.invalid>\r\nReply-To: support@example.invalid\r\nTo: clara@example.invalid, carol@example.invalid\r\nCc: bob@example.invalid, carol@example.invalid\r\nSubject: Invoice\r\nMessage-ID: <fixture@example.invalid>\r\nDate: Thu, 08 Oct 2026 07:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="fixture"\r\n\r\n--fixture\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nΚαλημέρα invoice.\r\n--fixture\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="invoice.txt"\r\n\r\nYXR0YWNobWVudAo=\r\n--fixture--\r\n'
		messageId = output<{ id: string }>(await tool("himalaya_message_add", { mailbox: "inbox", stdin: raw })).id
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
		const composed = await tool("himalaya_message_compose", {
			to: ["bob@example.invalid"],
			subject: "Draft",
			body: "Draft body",
			json: false,
		})
		await tool("himalaya_message_add", { mailbox: "drafts", flag: ["draft"], stdin: composed.data?.stdout })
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
			config: [config],
			to: ["alice@example.invalid"],
			body: "Captured only",
			send: true,
			save: "MissingFolder",
		})
		expect(failedCopy).toMatchObject({ ok: false, data: { sent: true, saveCopyFailed: true } })
		expect(deliveries).toHaveLength(2)
	})
	it("creates, renames and deletes a folder through protocol tools", async () => {
		await tool("himalaya_maildir_create", { maildir_name: "Temporary" })
		await tool("himalaya_maildir_rename", { maildir: "Temporary", maildir_name: "Renamed" })
		await tool("himalaya_maildir_delete", { maildir: "Renamed" })
		const schema = await tool("himalaya_json_schema", { cmds: ["himalaya-message-send"] })
		expect(output<{ schema: { title: string } }>(schema).schema.title).toBe("MessageRouteOutput")
	})
	it("provides a real terminal to the configuration wizard", async () => {
		const r = await tool("himalaya_configure")
		const id = r.data?.processId as string
		await vi.waitFor(() => expect(himalayaProcessStatus(id).data?.stderr).toContain("Email:"))
		himalayaProcessInput(id, join(root, "mail") + "\r")
		await vi.waitFor(() => expect(himalayaProcessStatus(id).data?.running).toBe(false), { timeout: 10000 })
		const done = himalayaProcessStatus(id)
		expect(done.ok, JSON.stringify(done)).toBe(true)
		expect(output<{ document: string }>(done).document).toContain("maildir.root")
	}, 15000)
	it("allows the native terminal wizard to save its generated configuration", async () => {
		const target = join(root, "wizard.toml")
		const r = await tool("himalaya_configure", { config: [target], json: false })
		const id = r.data?.processId as string
		await vi.waitFor(() => expect(himalayaProcessStatus(id).data?.stderr).toContain("Email:"))
		himalayaProcessInput(id, join(root, "mail") + "\r")
		await vi.waitFor(() => expect(himalayaProcessStatus(id).data?.stderr).toContain("Save this account"))
		himalayaProcessInput(id, "\r")
		await vi.waitFor(() => expect(himalayaProcessStatus(id).data?.running).toBe(false), { timeout: 10000 })
		expect(himalayaProcessStatus(id).ok).toBe(true)
		expect(readFileSync(target, "utf8")).toContain("maildir.root")
	}, 15000)
})
