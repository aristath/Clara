import { beforeEach, describe, expect, it, vi } from "vitest"
import { readMessageTags, updateMessageTags, searchMessageTags } from "./himalaya-tags"
import { himalayaTools } from "./himalaya"
import type { ToolResult } from "./types"
import type { runHimalaya } from "../integrations/himalaya"

const run = vi.hoisted(() => vi.fn<typeof runHimalaya>())
vi.mock("../integrations/himalaya", () => ({ runHimalaya: run }))
function result(output: unknown): ToolResult {
	return { ok: true, text: "done", data: { output, stdout: JSON.stringify(output), processId: "hidden" } }
}
function raw(response: string): ToolResult {
	return result({ message: response })
}
function fetched(tags = 'invoices "follow up" "&ZcWITA-"') {
	return `* 1 FETCH (UID 42 X-GM-LABELS (${tags}))\r\n`
}
beforeEach(() => {
	run.mockReset()
	run.mockResolvedValueOnce(raw("* CAPABILITY IMAP4rev1 X-GM-EXT-1\r\nclara0 OK capability\r\n"))
	run.mockResolvedValueOnce(
		result({
			mailboxes: [
				{ id: "INBOX", name: "INBOX", role: "inbox" },
				{ id: "[Gmail]/Sent Mail", name: "[Gmail]/Sent Mail", role: "sent" },
				{ id: "Travel & Work", name: "Travel & Work" },
			],
		}),
	)
})
describe("message tags using the existing Gmail IMAP account", () => {
	it("reads and decodes labels, resolving localized special folders and forwarding cancellation", async () => {
		run.mockResolvedValueOnce(raw("clara1 OK selected\r\n" + fetched() + "clara2 OK fetched\r\n"))
		const controller = new AbortController()
		const outcome = await readMessageTags(
			{ account: "configured", mailbox: "sent", message_ids: ["42"] },
			{ signal: controller.signal },
		)
		expect(outcome).toMatchObject({
			ok: true,
			data: { mailbox: "[Gmail]/Sent Mail", messages: [{ id: "42", tags: ["invoices", "follow up", "旅行"] }] },
		})
		expect(outcome.data).not.toHaveProperty("response")
		expect(run.mock.calls[2]).toEqual([
			["imap", "raw", "--json", "--account=configured"],
			{ stdin: 'clara1 SELECT "[Gmail]/Sent Mail"\r\nclara2 UID FETCH 42 (UID X-GM-LABELS)\r\n' },
			controller.signal,
		])
	})
	it("adds and removes labels in bulk without changing flags or moving the source folder", async () => {
		run.mockResolvedValueOnce(
			raw(
				"clara1 OK selected\r\n* 1 FETCH (UID 42 X-GM-LABELS (old))\r\n* 2 FETCH (UID 43 X-GM-LABELS (old))\r\nclara2 OK fetched\r\n",
			),
		)
		run.mockResolvedValueOnce(
			raw(
				"clara1 OK selected\r\nclara2 OK added\r\nclara3 OK removed\r\n" +
					fetched("invoices") +
					"* 2 FETCH (X-GM-LABELS (invoices) UID 43)\r\nclara4 OK fetched\r\n",
			),
		)
		const outcome = await updateMessageTags({
			mailbox: "inbox",
			message_ids: ["42", "43"],
			add: ["invoices"],
			remove: ["follow up"],
		})
		expect(outcome.ok).toBe(true)
		expect(outcome.data?.messages).toHaveLength(2)
		const stdin = run.mock.calls[3][1]?.stdin ?? ""
		expect(stdin).toContain('UID STORE 42,43 +X-GM-LABELS ("invoices")')
		expect(stdin).toContain('UID STORE 42,43 -X-GM-LABELS ("follow up")')
		expect(stdin).not.toMatch(/FLAGS|\bMOVE\b|\bDELETE\b/)
	})
	it("quotes names safely, uses modified UTF-7, and keeps literal CLI escapes in stdin", async () => {
		run.mockResolvedValueOnce(
			raw("clara1 OK selected\r\n* 1 FETCH (UID 42 X-GM-LABELS (old))\r\nclara2 OK fetched\r\n"),
		)
		run.mockResolvedValueOnce(
			raw("clara1 OK selected\r\nclara2 OK added\r\n" + fetched() + "clara3 OK fetched\r\n"),
		)
		await updateMessageTags({
			mailbox: "Travel & Work",
			message_ids: ["42"],
			add: ["旅行", 'client "A"', String.raw`literal\nlabel`],
		})
		const stdin = run.mock.calls[3][1]?.stdin ?? ""
		expect(stdin).toContain('SELECT "Travel &- Work"')
		expect(stdin).toContain('"&ZcWITA-"')
		expect(stdin).toContain('"client \\"A\\""')
		expect(stdin).toContain(String.raw`"literal\\nlabel"`)
		expect(stdin.split("\r\n").filter(Boolean)).toHaveLength(3)
	})
	it.each(["42\r\nUID STORE 1", "1:*", "4294967296", "0"])(
		"rejects invalid mailbox IDs before opening mail: %s",
		async (id) => {
			await expect(updateMessageTags({ message_ids: [id], add: ["invoices"] })).rejects.toThrow(
				/message IDs|control characters/,
			)
			expect(run).not.toHaveBeenCalled()
		},
	)
	it("rejects injected labels, system labels, empty updates and contradictory updates before opening mail", async () => {
		for (const args of [
			{ add: ["x\r\nclara9 DELETE INBOX"] },
			{ add: ["\\Inbox"] },
			{ add: ["[Gmail]/Trash"] },
			{},
			{ add: ["x"], remove: ["x"] },
		])
			await expect(updateMessageTags({ message_ids: ["42"], ...args })).rejects.toThrow()
		expect(run).not.toHaveBeenCalled()
	})
	it("does not submit tag changes to an account without the Gmail label extension", async () => {
		run.mockReset().mockResolvedValueOnce(raw("* CAPABILITY IMAP4rev1\r\nclara0 OK capability\r\n"))
		const outcome = await updateMessageTags({ message_ids: ["42"], add: ["invoices"] })
		expect(outcome.ok).toBe(false)
		expect(outcome.text).toContain("does not support")
		expect(run).toHaveBeenCalledOnce()
	})
	it("reports tagged protocol failures even when the CLI exits successfully, retaining partial results", async () => {
		run.mockResolvedValueOnce(
			raw("clara1 OK selected\r\n* 1 FETCH (UID 42 X-GM-LABELS (old))\r\nclara2 OK fetched\r\n"),
		)
		run.mockResolvedValueOnce(
			raw(
				"clara1 OK selected\r\nclara2 OK added\r\nclara3 NO cannot remove\r\n" +
					fetched() +
					"clara4 OK fetched\r\n",
			),
		)
		const outcome = await updateMessageTags({ message_ids: ["42"], add: ["invoices"], remove: ["old"] })
		expect(outcome).toMatchObject({
			ok: false,
			data: { error: "clara3 NO cannot remove", messages: [{ id: "42" }] },
		})
		expect(outcome.data?.steps).toContainEqual({ step: 2, ok: false })
	})
	it("reports messages that disappeared instead of falsely claiming they were tagged", async () => {
		run.mockResolvedValueOnce(
			raw(
				"clara1 OK selected\r\n* 1 FETCH (UID 42 X-GM-LABELS (old))\r\n* 2 FETCH (UID 43 X-GM-LABELS (old))\r\nclara2 OK fetched\r\n",
			),
		)
		run.mockResolvedValueOnce(
			raw("clara1 OK selected\r\nclara2 OK added\r\n" + fetched() + "clara3 OK fetched\r\n"),
		)
		const outcome = await updateMessageTags({ message_ids: ["42", "43"], add: ["invoices"] })
		expect(outcome).toMatchObject({ ok: false, data: { missing_message_ids: ["43"], messages: [{ id: "42" }] } })
	})
	it("searches all requested tags and returns useful paginated message IDs", async () => {
		run.mockResolvedValueOnce(raw("clara1 OK selected\r\n* SEARCH 42 43 44\r\nclara2 OK searched\r\n"))
		const outcome = await searchMessageTags({ tags: ["invoices", "follow up"], page: 2, page_size: 2 })
		expect(outcome).toMatchObject({ ok: true, data: { message_ids: ["44"], total: 3, has_more: false } })
		expect(run.mock.calls[2][1]?.stdin).toContain('UID SEARCH X-GM-LABELS "invoices" X-GM-LABELS "follow up"')
	})
	it("returns an empty successful search without inventing an ID", async () => {
		run.mockResolvedValueOnce(raw("clara1 OK selected\r\n* SEARCH\r\nclara2 OK searched\r\n"))
		expect(await searchMessageTags({ tags: ["invoices"] })).toMatchObject({
			ok: true,
			data: { message_ids: [], total: 0 },
		})
	})
	it("checks all selected IDs before sending a tag mutation", async () => {
		run.mockResolvedValueOnce(raw("clara1 OK selected\r\n" + fetched() + "clara2 OK fetched\r\n"))
		const outcome = await updateMessageTags({ message_ids: ["42", "43"], add: ["invoices"] })
		expect(outcome).toMatchObject({ ok: false, data: { missing_message_ids: ["43"] } })
		expect(run).toHaveBeenCalledTimes(3)
		expect(run.mock.calls.map((call) => call[1]?.stdin).join("\n")).not.toContain("UID STORE")
	})
	it("treats removing the source label as successful even when its IDs disappear", async () => {
		run.mockResolvedValueOnce(raw("clara1 OK selected\r\n" + fetched('"Travel &- Work"') + "clara2 OK fetched\r\n"))
		run.mockResolvedValueOnce(raw("clara1 OK selected\r\nclara2 OK removed\r\nclara3 OK fetched\r\n"))
		const outcome = await updateMessageTags({
			mailbox: "Travel & Work",
			message_ids: ["42"],
			remove: ["Travel & Work"],
		})
		expect(outcome).toMatchObject({ ok: true, data: { messages: [], removed_from_source_message_ids: ["42"] } })
	})
	it("returns custom tags without duplicating system folder and state flags", async () => {
		run.mockResolvedValueOnce(
			raw("clara1 OK selected\r\n" + fetched(String.raw`\Inbox \Sent invoices`) + "clara2 OK fetched\r\n"),
		)
		expect(await readMessageTags({ message_ids: ["42"] })).toMatchObject({
			ok: true,
			data: { messages: [{ id: "42", tags: ["invoices"] }] },
		})
	})
})

describe("ordinary email output", () => {
	it("retains a single parsed output and removes process and duplicated stream metadata", async () => {
		run.mockReset().mockResolvedValueOnce(result({ envelopes: [{ id: "42", subject: "Invoice" }] }))
		const outcome = await himalayaTools.find((tool) => tool.name === "himalaya_envelope_list")!.execute({})
		expect(outcome).toEqual({
			ok: true,
			text: "done",
			data: { output: { envelopes: [{ id: "42", subject: "Invoice" }] } },
		})
	})
	it("retains SMTP already-sent evidence when saving the copy failed", async () => {
		run.mockReset().mockResolvedValueOnce({
			ok: false,
			text: "copy failed",
			data: { sent: true, saveCopyFailed: true, stderr: "Sent, but copy failed", stdout: "" },
		})
		const outcome = await himalayaTools
			.find((tool) => tool.name === "himalaya_message_send")!
			.execute({ stdin: "raw MIME" })
		expect(outcome).toMatchObject({ ok: false, data: { sent: true, saveCopyFailed: true } })
	})
	it("preserves cancellation evidence for the normal tool-job outcome classifier", async () => {
		run.mockReset().mockResolvedValueOnce({
			ok: false,
			text: "cancelled",
			data: { reason: "cancelled", stdout: "" },
		})
		const outcome = await himalayaTools
			.find((tool) => tool.name === "himalaya_message_send")!
			.execute({ stdin: "raw MIME" })
		expect(outcome).toMatchObject({ ok: false, data: { reason: "cancelled" } })
	})
})
