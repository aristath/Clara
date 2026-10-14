import { readFileSync } from "node:fs"
import { runHimalaya } from "../integrations/himalaya"
import { requiredStringArg, type ToolContext, type ToolResult } from "./types"

function names(value: unknown, field: string, required = false): string[] {
	if (value === undefined && !required) return []
	if (!Array.isArray(value) || (required && !value.length)) throw new Error(`${field} must be a nonempty array`)
	return [
		...new Set(
			value.map((item) => {
				const name = requiredStringArg(item, field)
				if ([...name].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
					throw new Error(`${field} must not contain control characters`)
				return name
			}),
		),
	]
}

function ids(args: Record<string, unknown>): string[] {
	return names(args.message_ids, "message_ids", true).map((id) => {
		if (!/^[1-9]\d*$/.test(id) || BigInt(id) > 4294967295n)
			throw new Error("Use mailbox-specific IMAP message IDs from envelope_list/search")
		return id
	})
}

function customTags(value: unknown, field: string, required = false): string[] {
	const tags = names(value, field, required)
	if (tags.some((tag) => tag.startsWith("\\") || /^\[(gmail|googlemail)\](?:\/|$)/i.test(tag)))
		throw new Error(
			"Use custom tag names; manage system folders and read/starred flags with the corresponding email tools",
		)
	return tags
}

// IMAP mailbox and Gmail label names use modified UTF-7, including ampersand escaping.
function encodedName(name: string): string {
	return name.replace(/&|[^\x20-\x7e]+/g, (chunk) =>
		chunk === "&"
			? "&-"
			: `&${Buffer.from(chunk, "utf16le").swap16().toString("base64").replaceAll("/", ",").replace(/=+$/, "")}-`,
	)
}
function decodedName(name: string): string {
	return name.replace(/&([A-Za-z0-9+,]*)-/g, (_, encoded: string) =>
		encoded ? Buffer.from(encoded.replaceAll(",", "/"), "base64").swap16().toString("utf16le") : "&",
	)
}
function quotedName(name: string): string {
	return `"${encodedName(name).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
}

function output(result: ToolResult): unknown {
	if (result.data?.output !== undefined) return result.data.output
	if (result.data?.stdoutTruncated && typeof result.data.stdoutPath === "string")
		return JSON.parse(readFileSync(result.data.stdoutPath, "utf8")) as unknown
	return result.data?.stdout
}
function rawText(result: ToolResult): string {
	const value = output(result)
	if (typeof value === "string") return value
	if (value && typeof value === "object" && "message" in value && typeof value.message === "string")
		return value.message
	return ""
}
function completed(response: string, tag: string): boolean {
	return new RegExp(`^${tag} OK(?: |$)`, "im").test(response)
}
function failure(result: ToolResult, text: string): ToolResult {
	return { ok: false, text, data: { error: result.data?.stderr ?? result.text, reason: result.data?.reason } }
}

interface TagSession {
	accountFlags: string[]
	mailbox: string
}

async function session(args: Record<string, unknown>, ctx?: ToolContext): Promise<TagSession | ToolResult> {
	const accountFlags = args.account === undefined ? [] : [`--account=${requiredStringArg(args.account, "account")}`]
	const capability = await runHimalaya(
		["imap", "raw", "--json", ...accountFlags],
		{ stdin: "clara0 CAPABILITY\r\n" },
		ctx?.signal,
	)
	if (!capability.ok) return failure(capability, "Could not open the configured IMAP account")
	const response = rawText(capability)
	if (!completed(response, "clara0")) return { ok: false, text: "The mail server rejected the capability check" }
	if (!/^\* CAPABILITY .*\bX-GM-EXT-1\b/im.test(response))
		return {
			ok: false,
			text: "This account does not support Gmail IMAP tags. Standard read/starred flags and folder operations remain available.",
		}
	const listed = await runHimalaya(["mailbox", "list", "--backend=imap", "--json", ...accountFlags], {}, ctx?.signal)
	if (!listed.ok) return failure(listed, "Could not resolve the source folder")
	const mailboxes = (output(listed) as { mailboxes?: { id: string; name: string; role?: string }[] })?.mailboxes
	if (!Array.isArray(mailboxes)) return { ok: false, text: "The mail server did not return a folder list" }
	const requested = requiredStringArg(args.mailbox ?? "inbox", "mailbox")
	const exact = mailboxes.find((folder) => folder.id === requested || folder.name === requested)
	const matchingRoles = mailboxes.filter((folder) => folder.role?.toLowerCase() === requested.toLowerCase())
	const inbox =
		requested.toLowerCase() === "inbox"
			? mailboxes.find((folder) => folder.name.toUpperCase() === "INBOX")
			: undefined
	if (!exact && !inbox && matchingRoles.length > 1)
		return { ok: false, text: "Several folders have that role; pass the exact folder name from mailbox_list" }
	const mailbox = exact?.name ?? inbox?.name ?? matchingRoles[0]?.name
	if (!mailbox) return { ok: false, text: "Source folder not found; use a folder name or role from mailbox_list" }
	return { accountFlags, mailbox }
}

function messages(response: string): { id: string; tags: string[] }[] {
	const found = new Map<string, { id: string; tags: string[] }>()
	for (const line of response.split(/\r?\n/)) {
		if (!/^\* \d+ FETCH /i.test(line)) continue
		const id = /\bUID (\d+)\b/i.exec(line)?.[1]
		const labels = /X-GM-LABELS \(((?:[^()"]|"(?:\\.|[^"\\])*")*)\)/i.exec(line)?.[1]
		if (!id || labels === undefined) continue
		const tags = [...labels.matchAll(/"((?:\\.|[^"\\])*)"|([^\s]+)/g)].map((match) =>
			decodedName(match[1] === undefined ? match[2] : match[1].replace(/\\([\\"])/g, "$1")),
		)
		found.set(id, {
			id,
			tags: tags.filter((tag) => !tag.startsWith("\\") && !/^\[(gmail|googlemail)\](?:\/|$)/i.test(tag)),
		})
	}
	return [...found.values()]
}

async function operate(
	args: Record<string, unknown>,
	commands: string[],
	ctx?: ToolContext,
	connection?: TagSession,
): Promise<ToolResult> {
	const resolved = connection ?? (await session(args, ctx))
	if ("ok" in resolved) return resolved
	const tagged = [
		`clara1 SELECT ${quotedName(resolved.mailbox)}`,
		...commands.map((command, index) => `clara${index + 2} ${command}`),
	]
	// Piped stdin preserves literal backslashes; the CLI decodes \r/\n in argv input.
	const result = await runHimalaya(
		["imap", "raw", "--json", ...resolved.accountFlags],
		{ stdin: tagged.join("\r\n") + "\r\n" },
		ctx?.signal,
	)
	if (!result.ok)
		return failure(result, "The tag operation failed; inspect the existing message tags before retrying")
	const response = rawText(result)
	const outcomes = tagged.map((_, index) => ({ step: index, ok: completed(response, `clara${index + 1}`) }))
	const fetched = messages(response)
	if (outcomes.some((step) => !step.ok))
		return {
			ok: false,
			text: "The server rejected part of the tag operation; completed steps and current tags are included",
			data: {
				mailbox: resolved.mailbox,
				steps: outcomes,
				messages: fetched,
				error: response
					.split(/\r?\n/)
					.filter((line) => /^clara\d+ (NO|BAD)\b/i.test(line))
					.join("\n"),
			},
		}
	return {
		ok: true,
		text: "Tag operation completed",
		data: { mailbox: resolved.mailbox, messages: fetched, response },
	}
}

function requestedMessages(result: ToolResult, requested: string[]): ToolResult {
	if (!result.ok) return result
	const fetched = result.data?.messages as { id: string; tags: string[] }[]
	const missing = requested.filter((id) => !fetched.some((message) => message.id === id))
	return {
		ok: missing.length === 0,
		text: missing.length ? "Some messages no longer exist in the source folder" : "Message tags retrieved",
		data: {
			mailbox: result.data?.mailbox,
			messages: fetched,
			...(missing.length ? { missing_message_ids: missing } : {}),
		},
	}
}

export async function readMessageTags(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
	const selected = ids(args)
	return requestedMessages(await operate(args, [`UID FETCH ${selected.join(",")} (UID X-GM-LABELS)`], ctx), selected)
}

export async function updateMessageTags(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
	const selected = ids(args)
	const add = customTags(args.add, "add"),
		remove = customTags(args.remove, "remove")
	if (!add.length && !remove.length) throw new Error("Supply tag names in add or remove")
	if (add.some((tag) => remove.includes(tag))) throw new Error("A tag cannot be added and removed in the same call")
	const uid = selected.join(",")
	const resolved = await session(args, ctx)
	if ("ok" in resolved) return resolved
	const before = requestedMessages(
		await operate(args, [`UID FETCH ${uid} (UID X-GM-LABELS)`], ctx, resolved),
		selected,
	)
	if (!before.ok) return before
	const commands = [
		...(add.length ? [`UID STORE ${uid} +X-GM-LABELS (${add.map(quotedName).join(" ")})`] : []),
		...(remove.length ? [`UID STORE ${uid} -X-GM-LABELS (${remove.map(quotedName).join(" ")})`] : []),
		`UID FETCH ${uid} (UID X-GM-LABELS)`,
	]
	const updated = await operate(args, commands, ctx, resolved)
	if (!updated.ok) return updated
	const fetched = updated.data?.messages as { id: string; tags: string[] }[]
	// Removing the source label intentionally removes its mailbox-specific IDs.
	if (remove.includes(resolved.mailbox))
		return {
			ok: true,
			text: "Message tags updated; messages may have left the source folder",
			data: {
				mailbox: resolved.mailbox,
				messages: fetched,
				removed_from_source_message_ids: selected.filter((id) => !fetched.some((message) => message.id === id)),
			},
		}
	const result = requestedMessages(updated, selected)
	if (result.ok) result.text = "Message tags updated"
	return result
}

export async function searchMessageTags(args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
	const tags = customTags(args.tags, "tags", true)
	const page = args.page ?? 1,
		size = args.page_size ?? 25
	if (
		!Number.isSafeInteger(page) ||
		Number(page) < 1 ||
		!Number.isSafeInteger(size) ||
		Number(size) < 1 ||
		Number(size) > 100
	)
		throw new Error("page must be positive and page_size must be between 1 and 100")
	const result = await operate(
		args,
		[`UID SEARCH ${tags.map((tag) => `X-GM-LABELS ${quotedName(tag)}`).join(" ")}`],
		ctx,
	)
	if (!result.ok) return result
	const response = result.data?.response as string
	const match = /^\* SEARCH([^\r\n]*)/im.exec(response)
	if (!match) return { ok: false, text: "The server did not return search results" }
	const found = match[1].trim().split(/\s+/).filter(Boolean)
	const offset = (Number(page) - 1) * Number(size)
	return {
		ok: true,
		text: "Tagged messages found",
		data: {
			mailbox: result.data?.mailbox,
			tags,
			message_ids: found.slice(offset, offset + Number(size)),
			total: found.length,
			page,
			page_size: size,
			has_more: offset + Number(size) < found.length,
		},
	}
}
