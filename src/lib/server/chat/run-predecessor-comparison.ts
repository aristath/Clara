import { createHash } from "node:crypto"
import { expect } from "vitest"
import { normalizeContent } from "@clara/shared"
import { parseMarkdownChat, serializeMarkdownChat } from "./markdown"
import type { MarkdownChat, FileChatMessage } from "./markdown"

interface Step {
	label: string
	live: MarkdownChat
	run: Record<string, unknown> & { pendingMessageEvents: unknown[]; status: string; streamEvents: unknown[] }
	files: Record<string, { text?: string }>
	canonical: MarkdownChat
	result: unknown
	events: { event: unknown; index?: number }[]
	completion: unknown[]
}
interface Scenario {
	name: string
	steps: Step[]
}
// These are publication counts, not general revision exemptions: registration and
// completion each become one write; flushes become durable; identical retries do not write.
function revisionOffset(name: string, label: string): number {
	if (name === "ephemeral") return 0
	if (label === "created") return -1
	if (name === "batched-text") return label === "timer" ? 0 : -1
	if (name === "threshold" || name === "mixed-output") return label === "finish" ? -1 : 0
	if (name.startsWith("split-")) return label === "split" ? -2 : -3
	// The fixture observes the native timer's final text flush before finishing.
	if (name === "retry-actions") return label === "retry" || label === "retry-again" || label === "finish" ? 2 : 1
	if (name === "accepted-job") return label === "accepted" ? 0 : -1
	if (name === "queue-linked") return label === "queue" ? -1 : -2
	return label === "finish" ? -2 : -1
}
function normalizeSourceMessage(message: FileChatMessage) {
	message.content = normalizeContent(message.content)
	if (message.request_id?.startsWith("mutation:")) {
		// Native append now gives the steer its own replay identity. The full
		// user row remains compared against the unchanged run predecessor.
		expect(message.role).toBe("user")
		expect(message.request_id).toMatch(/^mutation:uuid[1-9]\d*$/)
		delete message.request_id
	}
	if (message.request_id?.startsWith("run:run:after:")) {
		expect(message.request_id).toMatch(/^run:run:after:[1-9]\d*$/)
		delete message.request_id
	}
}
function normalizeMessage(chat: MarkdownChat) {
	chat.metadata.revision = 0
	for (const message of chat.messages) normalizeSourceMessage(message)
	return chat
}

function retryTimerCapture(before: Scenario): Scenario {
	const expected = structuredClone(before)
	const finish = expected.steps.at(-1)!
	const recovered = finish.events.filter(({ event }) => (event as { text?: string } | null)?.text === "Recovered")
	expect(recovered).toHaveLength(1)
	// This fixture now waits for Go's real timer: the text notification observes
	// the durable streaming row, before finish installs finalization/read state.
	const observed = recovered[0] as unknown as { canonical: MarkdownChat; live: FileChatMessage[] }
	for (const message of [...observed.canonical.messages, ...observed.live]) {
		if (message.id !== finish.run.assistantMessageId) continue
		message.state = "streaming"
		message.finalized_at = null
	}
	delete observed.canonical.state!.read
	Object.assign(observed.canonical.state!.runs!.run as object, { status: "running" })
	return expected
}

function normalized(value: unknown, expected: boolean): unknown {
	if (Array.isArray(value)) return value.map((row) => normalized(row, expected))
	if (!value || typeof value !== "object") return value
	const row = structuredClone(value) as Record<string, unknown>
	// A native timer samples its own host clock. Keep canonical timestamps exact;
	// compare live ordering separately instead of equating two process clocks.
	if (row.run && typeof row.run === "object") {
		const run = row.run as Record<string, unknown>
		if (run.status === "running") {
			expect(Number.isFinite(run.updatedAt)).toBe(true)
			expect(Number(run.updatedAt)).toBeGreaterThanOrEqual(Number(run.createdAt))
			run.updatedAt = "<live-clock>"
		}
	}
	const live = row.live as MarkdownChat | FileChatMessage[] | undefined
	const visibleMessages = Array.isArray(live) ? live : live?.messages
	if (visibleMessages && row.canonical && expected) {
		const canonical = row.canonical as MarkdownChat
		for (const message of canonical.messages)
			if (message.state === "streaming") {
				const visible = visibleMessages.find((candidate) => candidate.id === message.id)
				if (visible) message.content = structuredClone(visible.content)
			}
	}
	if (live && !Array.isArray(live) && row.files)
		for (const [name, file] of Object.entries(row.files as Record<string, { text?: string }>)) {
			if (!name.endsWith(".md") || !file.text) continue
			const chat = parseMarkdownChat(file.text)
			// The codec is unchanged. Prove the original bytes round-trip before applying
			// only the explicitly intended streaming-content, receipt and revision changes.
			expect(serializeMarkdownChat(chat)).toBe(file.text)
			if (expected && chat.metadata.id === live.metadata.id)
				for (const message of chat.messages)
					if (message.state === "streaming") {
						const visible = visibleMessages!.find((candidate) => candidate.id === message.id)
						if (visible) message.content = structuredClone(visible.content)
					}
			file.text = serializeMarkdownChat(normalizeMessage(chat))
		}
	if (row.metadata && Array.isArray(row.messages)) normalizeMessage(row as unknown as MarkdownChat)
	if (typeof row.id === "number" && typeof row.session_id === "string" && row.content && row.role)
		normalizeSourceMessage(row as unknown as FileChatMessage)
	return Object.fromEntries(Object.entries(row).map(([key, item]) => [key, normalized(item, expected)]))
}

function compareCorrection(before: Scenario, after: Scenario): void {
	expect(after.steps.map((step) => step.label)).toEqual(before.steps.map((step) => step.label))
	expect(normalized(after.steps[0], false)).toEqual(normalized(before.steps[0], true))
	// Recovered flushes now finish before their caller is acknowledged, so that
	// successful publication exists in both the flush and final snapshots.
	const offsets =
		before.name === "recovery"
			? [-1, 0, -2]
			: before.name === "failed-flush"
				? [-1, 0, 0]
				: before.steps.map(() => -1)
	for (const [index, step] of after.steps.entries()) {
		const old = before.steps[index]
		expect(Number(step.canonical.metadata.revision) - Number(old.canonical.metadata.revision)).toBe(offsets[index])
		expect({ ...step.canonical.metadata, revision: 0 }).toEqual({ ...old.canonical.metadata, revision: 0 })
		const mutable = ["status", "error", "assistantContent", "streamEvents", "pendingMessageEvents", "toolParts"]
		const stable = (value: Step) => {
			const run = { ...value.run }
			if (run.status === "running") {
				expect(Number.isFinite(run.updatedAt)).toBe(true)
				expect(Number(run.updatedAt)).toBeGreaterThanOrEqual(Number(run.createdAt))
				run.updatedAt = "<live-clock>"
			}
			return Object.fromEntries(Object.entries(run).filter(([key]) => !mutable.includes(key)))
		}
		expect(stable(step)).toEqual(stable(old))
		expect(Object.keys(step.files)).toEqual(Object.keys(old.files))
		for (const [path, file] of Object.entries(step.files)) {
			if (!path.endsWith(".md")) expect(file).toEqual(old.files[path])
			else {
				expect({ ...file, text: undefined }).toEqual({ ...old.files[path], text: undefined })
				expect(serializeMarkdownChat(parseMarkdownChat(file.text!))).toBe(file.text)
			}
		}
	}
	const final = after.steps.at(-1)!
	if (before.name === "recovery") {
		expect(normalized({ run: final.run }, false)).toEqual(normalized({ run: before.steps.at(-1)!.run }, true))
		expect(final.canonical).toEqual(after.steps[1].canonical)
		expect(final.live).toEqual(after.steps[1].live)
		expect(final.files).toEqual(after.steps[1].files)
		expect(final.completion).toEqual([])
		expect(final.events.map(({ event, index }) => ({ event, index }))).toEqual(
			before.steps.at(-1)!.events.map(({ event, index }) => ({ event, index })),
		)
		return
	}
	const text = before.name === "failed-flush" ? "Retained" : "Pending reply"
	const events =
		before.name === "failed-flush"
			? [
					{ type: "tool_result", id: "accepted", name: "fixture", result: "Saved" },
					{ type: "text", text },
				]
			: [{ type: "text", text }]
	const parts = structuredClone(events)
	const expected = structuredClone(after.steps[0].canonical.messages[0])
	expected.content = { version: before.name === "failed-flush" ? 2 : 1, parts } as FileChatMessage["content"]
	expected.state = "final"
	expected.finalized_at = 1700000000000
	expect(final.canonical.messages).toEqual([expected])
	expect(final.run.streamEvents).toEqual(events)
	expect(final.run.pendingMessageEvents).toEqual([])
	expect(final.events.map(({ event, index }) => ({ event, index }))).toEqual([
		...events.map((event, index) => ({ event, index })),
		{ event: null, index: undefined },
	])
	expect(final.completion).toEqual([{ id: "run", status: "done", content: text }])
	const state = structuredClone(after.steps[0].canonical.state!)
	Object.assign(state.runs!.run as object, { status: "done", error: null, updatedAt: 1700000000000 })
	state.read = {
		version: 1,
		throughId: 0,
		pending: {
			[expected.id]: createHash("sha256")
				.update(JSON.stringify([{ type: "text", text }]))
				.digest("hex"),
		},
	}
	expect(final.canonical.state).toEqual(state)
}
/** The immutable capture remains the oracle; intentional durability repairs are asserted separately. */
export function compareRunPredecessor(actual: unknown[], captured: unknown[]): void {
	expect(actual).toHaveLength(captured.length)
	for (let index = 0; index < captured.length; index++) {
		const before = captured[index] as Scenario,
			after = actual[index] as Scenario
		expect(after.name).toBe(before.name)
		if (["failed-flush", "failed-finalization", "recovery"].includes(before.name)) compareCorrection(before, after)
		if (before.name === "failed-flush") {
			expect(before.steps[1].result).toEqual({ value: null })
			expect(after.steps[1].result).toEqual({ value: null })
			expect(after.steps[1].events.map(({ event, index }) => ({ event, index }))).toEqual([
				{ event: { type: "tool_result", id: "accepted", name: "fixture", result: "Saved" }, index: 0 },
			])
			expect(after.steps[1].run.pendingMessageEvents).toEqual([])
			expect(after.steps[1].canonical.messages[0].content.parts).toEqual([
				{ type: "tool_result", id: "accepted", name: "fixture", result: "Saved" },
			])
			expect(after.steps.at(-1)!.run.status).toBe("done")
			expect(after.steps.at(-1)!.canonical.messages[0].content.parts).toMatchObject([
				{ type: "tool_result" },
				{ type: "text", text: "Retained" },
			])
			continue
		}
		if (before.name === "failed-finalization") {
			expect(before.steps.at(-1)!.run.status).toBe("error")
			expect(after.steps.at(-1)!.run.status).toBe("done")
			expect(after.steps.at(-1)!.canonical.messages[0].content.parts).toEqual([
				{ type: "text", text: "Pending reply" },
			])
			continue
		}
		if (before.name === "recovery") {
			expect(before.steps.at(-1)!.canonical.messages).toEqual([])
			expect(after.steps.at(-1)!.canonical.messages[0]).toMatchObject({
				state: "streaming",
				content: { parts: [{ type: "text", text: "Partial" }] },
			})
			expect(after.steps.at(-1)!.canonical.state?.runs?.run).toMatchObject({ status: "running" })
			continue
		}
		for (let position = 0; position < before.steps.length; position++) {
			const old = before.steps[position],
				current = after.steps[position]
			expect(current.live.metadata.revision, `${before.name}/${old.label} publications`).toBe(
				Number(old.live.metadata.revision) + revisionOffset(before.name, old.label),
			)
		}
		expect(normalized(after, false), before.name).toEqual(
			normalized(before.name === "retry-actions" ? retryTimerCapture(before) : before, true),
		)
	}
}
