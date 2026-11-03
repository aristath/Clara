import { persistConversationState } from "$lib/server/chat/state-engine"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import * as bridge from "../chat/conversation-engine"
import { saveChatState } from "../chat/document"
import { chatStore, onChatMessageFinalized } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { followUpSourceHash, readFollowUp } from "../chat/follow-up-store"
import { runWithUserContext } from "../core/users"
import { GoTransportError } from "../core/go-engine"
import { callBuiltinTool } from "../tools/registry"
import {
	innerObservations,
	returnThought,
	sourcePrompt,
	startThought,
	thoughtState,
	thoughtSessions,
	updateThought,
	prepareThought,
} from "./store"

let sequence = 0
function action(user = "user-1", streaming = false, rawContent?: number | boolean) {
	const id = `recovery-source-${++sequence}`
	const files = chatStore(user),
		text = rawContent === undefined ? `A private reflection α🐶 ${id}` : String(rawContent)
	fixtureSession(files, id)
	const messageId = files.appendMessage(
		id,
		"assistant",
		{
			version: 1,
			parts: [
				{
					type: "tool_call",
					id: "sc_recovery",
					name: "inner_thought_start",
					args: rawContent === undefined ? { content: text } : JSON.stringify({ content: rawContent }),
				},
			],
		},
		{ state: streaming ? "streaming" : "final" },
	)!.id
	const ctx = { sessionId: id, messageId, invocationId: `run-${sequence}:sc_recovery`, profile: "chat" as const }
	return { files, text, ctx, user, start: () => runWithUserContext(user, () => startThought(text, ctx)) }
}
async function invokeReturn(id: string, text = "Selected recovery reflection") {
	return runWithUserContext("clara", () =>
		callBuiltinTool("inner_thought_return", { content: text }, { profile: "inner_thought", sessionId: id }),
	)
}
afterEach(() => vi.restoreAllMocks())

it.each([0, 3, 1e21, true, false])("binds content normalized by the actual tool boundary: %s", async (rawContent) => {
	const input = action("user-1", true, rawContent)
	const result = await runWithUserContext(input.user, () =>
		callBuiltinTool("inner_thought_start", { content: rawContent }, input.ctx),
	)
	expect(result).toMatchObject({ ok: true })
	const id = input.start()
	expect(chatStore("clara").messages(id)[0].content.parts).toEqual([{ type: "text", text: input.text }])
	expect(sourcePrompt(thoughtState(id)!.source)).toBe(input.text)
	await invokeReturn(id)
	expect(innerObservations(input.ctx.sessionId, input.files)).toHaveLength(1)
})

it("preserves a foreground follow-up while returning its private reflection", async () => {
	const input = action(),
		id = input.start()
	const pending = {
		sessionId: input.ctx.sessionId,
		sourceRunId: "foreground-run",
		sourceMessageId: input.ctx.messageId,
		startedAt: Date.now(),
		lastUserId: 0,
		requests: [{ id: "foreground-choice", seconds: 30 }],
		dueAt: null,
		sourceHash: followUpSourceHash(input.files.messages(input.ctx.sessionId)[0]),
		status: "pending" as const,
	}
	saveChatState(input.files.directory, input.ctx.sessionId, "followUp", pending)
	await invokeReturn(id)
	expect(readFollowUp(input.files.directory, input.ctx.sessionId)).toEqual(pending)
	expect(input.files.read(input.ctx.sessionId)!.metadata.meta.innerContributions).toHaveLength(1)
})

it("notifies existing memory preparation when the initial private prompt is published", () => {
	const input = action(),
		seen: { user: string; id: string }[] = []
	const unsubscribe = onChatMessageFinalized((files, id) => seen.push({ user: files.userId, id }))
	try {
		const id = input.start()
		expect(seen).toContainEqual({ user: "clara", id })
		expect(input.files.messages(input.ctx.sessionId)).toHaveLength(1)
	} finally {
		unsubscribe()
	}
})

it("retains accepted creation while its message ID allocator needs repair", async () => {
	action().start()
	const input = action(),
		files = chatStore("clara"),
		sequence = join(files.directory, ".message-sequence")
	renameSync(sequence, sequence + ".held")
	writeFileSync(sequence, "Allocator needs repair")
	let settled = false
	const pending = runWithUserContext(input.user, () =>
		callBuiltinTool("inner_thought_start", { content: input.text }, input.ctx),
	).then(
		(value) => {
			settled = true
			return value
		},
		(error: unknown) => {
			settled = true
			return error
		},
	)
	try {
		await vi.waitFor(() =>
			expect(files.sessions().some((row) => thoughtState(row.id)?.source.sessionId === input.ctx.sessionId)).toBe(
				true,
			),
		)
		expect(settled).toBe(false)
		expect(readFileSync(sequence, "utf8")).toBe("Allocator needs repair")
	} finally {
		rmSync(sequence)
		renameSync(sequence + ".held", sequence)
	}
	expect(await pending).toMatchObject({ ok: true })
	const saved = files.sessions().find((row) => thoughtState(row.id)?.source.sessionId === input.ctx.sessionId)!
	expect(files.messages(saved.id)).toHaveLength(1)
})

it("acknowledges a completed creation after its reply is lost and the foreground source changes", async () => {
	const input = action(),
		original = bridge.conversationQuery
	let lost = false
	vi.spyOn(bridge, "conversationQuery").mockImplementation((request) => {
		const reply = original(request)
		if (!lost && request.action === "thought" && request.command === "start") {
			lost = true
			input.files.updateMessage(input.ctx.sessionId, input.ctx.messageId, (message) => {
				message.content = {
					version: 1,
					parts: [{ type: "text", text: "Foreground edited after accepted creation" }],
				}
			})
			throw new GoTransportError("Creation completed before source edit; reply lost")
		}
		return reply
	})
	const result = await runWithUserContext(input.user, () =>
		callBuiltinTool("inner_thought_start", { content: input.text }, input.ctx),
	)
	expect(result).toMatchObject({ ok: true })
	if (!result || typeof result !== "object" || typeof result.data?.session_id !== "string")
		throw new Error("Missing private session receipt")
	const id = result.data.session_id
	expect(chatStore("clara").messages(id)).toHaveLength(1)
	expect(thoughtState(id)?.source.sessionId).toBe(input.ctx.sessionId)
	expect(prepareThought(id)).toBeNull()
	expect(thoughtState(id)?.status).toBe("source_missing")
})

it("reconciles repeated lost resume receipts instead of rejecting an already completed resume", async () => {
	const input = action(),
		id = input.start(),
		original = bridge.conversationQuery
	updateThought(id, { status: "paused", repetitions: 3, failures: 2, pauseReason: "Repeated execution failures" })
	let losses = 2
	vi.spyOn(bridge, "conversationQuery").mockImplementation((request) => {
		const reply = original(request)
		if (request.action === "thought" && request.command === "resume" && losses-- > 0)
			throw new GoTransportError("Resume completed; reply lost")
		return reply
	})
	const result = await runWithUserContext("clara", () =>
		callBuiltinTool("inner_thought_sessions", { session_id: id }, { profile: "inner_autonomy" }),
	)
	expect(result).toMatchObject({ ok: true })
	expect(thoughtState(id)).toMatchObject({ status: "active", repetitions: 0, failures: 0 })
	expect(thoughtState(id)?.pauseReason).toBeUndefined()
})

it("does not let an old resume receipt reset a newer generation's technical pause", async () => {
	const input = action(),
		id = input.start(),
		original = bridge.conversationQuery
	updateThought(id, { status: "paused", lastRunId: "old-run", failures: 3, pauseReason: "Old failure" })
	let losses = 2
	vi.spyOn(bridge, "conversationQuery").mockImplementation((request) => {
		const result = original(request)
		if (request.action === "thought" && request.command === "resume" && losses-- > 0) {
			if (losses === 1)
				updateThought(id, {
					status: "paused",
					lastRunId: "new-run",
					failures: 3,
					pauseReason: "New generation failure",
				})
			throw new GoTransportError("Old resume reply lost while the private session continued")
		}
		return result
	})
	await runWithUserContext("clara", () =>
		callBuiltinTool("inner_thought_sessions", { session_id: id }, { profile: "inner_autonomy" }),
	)
	expect(thoughtState(id)).toMatchObject({
		status: "paused",
		lastRunId: "new-run",
		failures: 3,
		pauseReason: "New generation failure",
	})
})

it("validates the actual live source without persisting its streaming transcript", async () => {
	const input = action("user-1", true)
	const canonical = readFileSync(input.files.path(input.ctx.sessionId), "utf8")
	expect(canonical).not.toContain(input.text)
	const id = input.start()
	expect(sourcePrompt(thoughtState(id)!.source)).toBe(input.text)
	await invokeReturn(id)
	expect(innerObservations(input.ctx.sessionId, input.files)).toHaveLength(1)
	expect(readFileSync(input.files.path(input.ctx.sessionId), "utf8")).not.toContain(input.text)
})

it("reconciles repeated lost create replies and a real worker restart without duplicate prompts", async () => {
	const input = action()
	const original = bridge.conversationQuery
	let losses = 2
	vi.spyOn(bridge, "conversationQuery").mockImplementation((request) => {
		const reply = original(request)
		if (request.action === "thought" && request.command === "start" && losses-- > 0)
			throw new GoTransportError("Completed thought reply lost")
		return reply
	})
	const id = await persistConversationState(input.start)
	expect(chatStore("clara").messages(id)).toHaveLength(1)
	const [pid] = execFileSync("pgrep", ["-P", String(process.pid), "-x", "conversations"], { encoding: "utf8" })
		.trim()
		.split(/\s+/)
		.map(Number)
	expect(pid).toBeGreaterThan(0)
	process.kill(pid, "SIGKILL")
	await vi.waitFor(() => {
		let pids: number[] = []
		try {
			pids = execFileSync("pgrep", ["-P", String(process.pid), "-x", "conversations"], { encoding: "utf8" })
				.trim()
				.split(/\s+/)
				.map(Number)
		} catch {
			/* No worker remains until the next native operation. */
		}
		expect(pids).not.toContain(pid)
	})
	expect(await persistConversationState(input.start)).toBe(id)
	expect(chatStore("clara").messages(id)).toHaveLength(1)
})

it.skipIf(process.getuid?.() === 0).each(["active", "paused"] as const)(
	"finishes an accepted contribution after archive storage recovers with private state %s",
	async (status) => {
		const input = action(),
			id = input.start(),
			privateFiles = chatStore("clara")
		chmodSync(privateFiles.directory, 0o500)
		let settled = false
		const pending = invokeReturn(id).then((value) => {
			settled = true
			return value
		})
		try {
			await vi.waitFor(() =>
				expect(input.files.read(input.ctx.sessionId)!.metadata.meta.innerContributions).toHaveLength(1),
			)
			expect(settled).toBe(false)
			expect(thoughtState(id)?.status).toBe("active")
			// This edit follows an accepted delivery and must not cause replay or
			// erase that effect while its private archive is awaiting storage repair.
			input.files.updateMessage(input.ctx.sessionId, input.ctx.messageId, (message) => {
				message.content = { version: 1, parts: [{ type: "text", text: "Edited after accepted delivery" }] }
			})
		} finally {
			chmodSync(privateFiles.directory, 0o700)
		}
		if (status === "paused")
			updateThought(id, { status: "paused", failures: 3, pauseReason: "Interrupted execution" })
		expect(await pending).toMatchObject({ ok: true })
		expect(thoughtState(id)?.status).toBe("returned")
		expect(input.files.read(input.ctx.sessionId)!.metadata.meta.innerContributions).toHaveLength(1)
		expect(privateFiles.path(id)).toContain("/archived/")
	},
)

it.skipIf(process.getuid?.() === 0)(
	"does not acknowledge an archive whose publication is visible but placement failed",
	async () => {
		const input = action(),
			id = input.start(),
			files = chatStore("clara")
		const archived = join(files.directory, "archived")
		mkdirSync(archived, { recursive: true })
		chmodSync(archived, 0o500)
		let settled = false
		const pending = invokeReturn(id).then((value) => {
			settled = true
			return value
		})
		try {
			await vi.waitFor(() => expect(thoughtState(id)?.status).toBe("returned"))
			expect(settled).toBe(false)
			expect(files.path(id)).not.toContain("/archived/")
		} finally {
			chmodSync(archived, 0o700)
		}
		await pending
		expect(files.path(id)).toContain("/archived/")
		expect(input.files.read(input.ctx.sessionId)!.metadata.meta.innerContributions).toHaveLength(1)
	},
)

it("holds a return while its source directory is unavailable instead of declaring the source removed", async () => {
	const input = action(),
		id = input.start(),
		directory = input.files.directory
	renameSync(directory, directory + ".held")
	let settled = false
	const pending = invokeReturn(id).then((value) => {
		settled = true
		return value
	})
	try {
		await new Promise((resolve) => setTimeout(resolve, 30))
		expect(settled).toBe(false)
		expect(thoughtState(id)?.status).toBe("active")
		const healthy = action("other")
		expect(thoughtState(healthy.start())?.status).toBe("active")
	} finally {
		renameSync(directory + ".held", directory)
	}
	await pending
	expect(thoughtState(id)?.status).toBe("returned")
	expect(input.files.read(input.ctx.sessionId)!.metadata.meta.innerContributions).toHaveLength(1)
})

it("preserves a foreign private directory and resumes accepted creation only in the original tree", async () => {
	const first = action()
	first.start()
	const input = action(),
		directory = chatStore("clara").directory
	renameSync(directory, directory + ".held")
	mkdirSync(directory)
	writeFileSync(join(directory, "foreign.txt"), "Unrelated storage")
	let settled = false
	const pending = persistConversationState(input.start).then((value) => {
		settled = true
		return value
	})
	try {
		await new Promise((resolve) => setTimeout(resolve, 30))
		expect(settled).toBe(false)
		expect(() => thoughtSessions()).toThrow("Runtime directory changed")
		expect(readdirSync(directory)).toEqual(["foreign.txt"])
		expect(readFileSync(join(directory, "foreign.txt"), "utf8")).toBe("Unrelated storage")
	} finally {
		rmSync(directory, { recursive: true })
		renameSync(directory + ".held", directory)
	}
	const id = await pending
	expect(chatStore("clara").messages(id)).toHaveLength(1)
	returnThought(id, "Completed after original tree restored")
})
