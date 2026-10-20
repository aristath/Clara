import type { OriginalAccount } from "./accounts"
import type { ContextSource } from "./source-context"
import type { MemoryOriginalAccount } from "@clara/shared"

interface MemoryMetadata {
	title?: string
	memory: string
}

export function validateStandalone(title: string | undefined, memory: string): void {
	if (!memory?.trim()) throw new Error("A standalone memory is required")
	if (/\p{Script=Greek}/u.test((title ?? "") + memory))
		throw new Error("Write the standalone memory in English with Latin names; original testimony stays verbatim")
}

const ACCOUNTS_MARKER = "\n\n## Original accounts — verbatim\n\n"

function renderMemory(metadata: MemoryMetadata, tail: string): string {
	// An explicit byte boundary keeps arbitrary memory text separate from its attachments.
	return `\n${metadata.title ? `# ${metadata.title}\n\n` : ""}## Memory\n\n<!-- clara-memory-summary-bytes:${Buffer.byteLength(metadata.memory, "utf8")} -->\n${metadata.memory}${tail}`
}

function originalSection(account: OriginalAccount, index: number): string {
	const runs = account.text.match(/`+/g) ?? []
	const fence = "`".repeat(runs.reduce((longest, run) => Math.max(longest, run.length + 1), 3))
	const attribution = account.source
		? `User message ${account.source.message_id}, part ${account.source.part}, conversation ${account.source.session_id}.`
		: "Supplied account; no verified chat source reference."
	// The added newline separates the closing fence; the account itself is never trimmed or rewritten.
	return `### Original account ${index + 1}\n\n${attribution}\n\n${fence}text\n${account.text}\n${fence}`
}

export function memoryBody(
	metadata: MemoryMetadata,
	accounts: OriginalAccount[],
	context: ContextSource[] = [],
): string {
	const provenance = context.length
		? `\n\n## Context references\n\n${context.map((source) => `${source.role === "user" ? "User" : "Assistant"} message ${source.message_id}, part ${source.part}, conversation ${source.session_id}.`).join("\n\n")}`
		: ""
	return renderMemory(metadata, `${ACCOUNTS_MARKER}${accounts.map(originalSection).join("\n\n")}${provenance}\n`)
}

/** Body arguments are always literal standalone text, never a storage document. */
export function replaceMemoryText(body: string, title: string | undefined, text: string): string {
	const previous = standaloneMemory(body)
	if (previous) return renderMemory({ title, memory: text }, body.slice(previous.endOffset))
	// A literal account can itself describe a complete memory document.
	return standaloneMemory(text) ? memoryBody({ title, memory: text }, []) : text
}

/** Extract the canonical standalone section, never a similarly named heading in testimony. */
export function standaloneMemory(
	body: string,
): { text: string; startLine: number; endLine: number; endOffset: number } | undefined {
	const header = /^\n?(?:# [^\n]+\n\n)?## Memory\n\n<!-- clara-memory-summary-bytes:(\d+) -->\n/.exec(body)
	if (header) {
		const length = Number(header[1])
		const bytes = Buffer.from(body.slice(header[0].length), "utf8")
		if (!Number.isSafeInteger(length) || length > bytes.length) return undefined
		const text = bytes.subarray(0, length).toString("utf8")
		const endOffset = header[0].length + text.length
		if (Buffer.byteLength(text, "utf8") !== length || !body.slice(endOffset).startsWith(ACCOUNTS_MARKER))
			return undefined
		const startLine = body.slice(0, header[0].length).split("\n").length
		return { text, startLine, endLine: startLine + text.split("\n").length - 1, endOffset }
	}
	// Read existing documents without rewriting them merely because they were opened.
	const match = /^\n?# [^\n]+\n\n## Memory\n\n([\s\S]+?)\n\n## Original accounts — verbatim\n\n/.exec(body)
	if (!match) return undefined
	const start = match[0].indexOf(match[1], match[0].indexOf("## Memory\n\n") + "## Memory\n\n".length)
	const startLine = body.slice(0, start).split("\n").length
	return {
		text: match[1],
		startLine,
		endLine: startLine + match[1].split("\n").length - 1,
		endOffset: start + match[1].length,
	}
}

/** Read attached accounts without exposing their Markdown representation to callers. */
export function originalAccounts(body: string, sources: Record<string, unknown>[] = []): MemoryOriginalAccount[] {
	const memory = standaloneMemory(body)
	if (!memory) return []
	const start = memory.endOffset
	const accounts: MemoryOriginalAccount[] = []
	const pattern = /^### Original account \d+\n\n([^\n]+)\n\n(`{3,})text\n([\s\S]*?)\n\2(?=\n|$)/gm
	for (const match of body.slice(start).matchAll(pattern)) {
		const reference = /^User message (\d+), part (\d+), conversation (.+)\.$/.exec(match[1])
		const source =
			reference &&
			sources.find(
				(item) =>
					item.message_id === Number(reference[1]) &&
					item.part === Number(reference[2]) &&
					item.session_id === reference[3] &&
					item.kind !== "context",
			)
		accounts.push({ text: match[3], ...(source ? { source } : {}) })
	}
	return accounts
}
