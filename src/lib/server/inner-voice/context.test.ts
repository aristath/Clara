import { expect, it, vi } from "vitest"
vi.mock("../core/settings", () => ({
	loadSettings: () =>
		Promise.resolve({
			defaultModel: "outer",
			innerVoiceModel: "chosen-inner",
			llmBaseUrl: "http://unused.invalid/v1",
			llmApiKey: "test",
			workspace: "/tmp",
			contextSize: 32768,
			mcpServers: [],
			memoryContext: { enabled: false },
		}),
}))
vi.mock("../integrations/llm", () => ({
	createLLMClient: () => ({}),
	fetchModelContextWindow: () => Promise.resolve(32768),
}))
vi.mock("../presence/context", () => ({ roomContext: () => Promise.resolve("") }))
vi.mock("../core/identity", () => ({ loadIdentity: () => ({ soul: "PROTECTED_SOUL", user: "USER_CONTEXT" }) }))
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { startThought, returnThought, innerObservations } from "./store"
import { prepareChatExecutionContext } from "../chat/context"
import { runWithUserContext } from "../core/users"
import { rollingContext } from "../chat/rolling-context"
import { tagMessageReference } from "../chat/message-projection"
import { normalizeContent, isRuntimeObservation } from "@clara/shared"

it.each(["inner_thought", "inner_autonomy"] as const)(
	"projects %s worker input as private runtime data while preserving the stored input",
	async (profile) => {
		await runWithUserContext("clara", async () => {
			const files = chatStore(),
				id = `private-worker-${profile}`
			fixtureSession(files, id)
			files.update(id, (chat) => {
				chat.metadata.meta.system = { kind: "worker", ownerUserId: "clara", jobId: "branch", profile }
			})
			files.appendMessage(id, "user", normalizeContent("PRIVATE_BRANCH_INPUT"))
			const before = files.messages(id)
			const context = await prepareChatExecutionContext({
				sessionId: id,
				messages: [],
				signal: new AbortController().signal,
			})
			try {
				expect(context.settings.defaultModel).toBe("chosen-inner")
				expect(context.contextFrame.template.path).toContain(
					profile === "inner_thought" ? "CONTEXT_SUBCONSCIOUS.md" : "CONTEXT_SUBCONSCIOUS_AUTONOMY.md",
				)
				expect(context.contextFrame.render()).not.toContain("USER_CONTEXT")
				expect(context.cleanMessages.filter((m) => m.role === "user")).toHaveLength(0)
				expect(
					context.cleanMessages.some(
						(m) => typeof m.content === "string" && m.content.includes('"kind":"private_branch"'),
					),
				).toBe(true)
				expect(JSON.stringify(context.autonomyInput)).toContain("PRIVATE_BRANCH_INPUT")
				expect(files.messages(id)).toEqual(before)
			} finally {
				await context.mcpLease.release()
			}
		})
	},
)

it("places a returned thought beside its delivery anchor without changing source messages or foreground model selection", async () => {
	const files = chatStore("user-1")
	fixtureSession(files, "context-source")
	const id = files.appendMessage("context-source", "assistant", {
		version: 1,
		parts: [
			{ type: "text", text: "Outer conversation." },
			{ type: "tool_call", id: "sc_context", name: "inner_thought_start", args: { content: "Selected thought" } },
		],
	})!.id
	const thought = runWithUserContext("user-1", () =>
		startThought("Selected thought", {
			sessionId: "context-source",
			messageId: id,
			invocationId: "run:sc_context",
		}),
	)
	returnThought(thought, "CONTRIBUTION_MARKER")
	files.appendMessage("context-source", "user", normalizeContent("LATEST_USER_MARKER"))
	const before = files.messages("context-source")
	const context = await runWithUserContext("user-1", () =>
		prepareChatExecutionContext({
			sessionId: "context-source",
			messages: [],
			signal: new AbortController().signal,
		}),
	)
	try {
		const history = context.cleanMessages
		const position = history.findIndex((m) => "name" in m && m.name === "clara_inner_reflection")
		expect(position).toBeGreaterThan(0)
		expect(history[position].content).toContain("CONTRIBUTION_MARKER")
		expect(
			history
				.slice(position + 1)
				.some((m) => typeof m.content === "string" && m.content.includes("LATEST_USER_MARKER")),
		).toBe(true)
		expect(history.filter((m) => m.role === "user")).toHaveLength(1)
		expect(context.settings.defaultModel).toBe("outer")
		expect(files.messages("context-source")).toEqual(before)
	} finally {
		await context.mcpLease.release()
	}
	const privateContext = await runWithUserContext("clara", () =>
		prepareChatExecutionContext({ sessionId: thought, messages: [], signal: new AbortController().signal }),
	)
	try {
		expect(privateContext.settings.defaultModel).toBe("chosen-inner")
		expect(JSON.stringify(privateContext.cleanMessages)).toContain("inner_thought")
		expect(JSON.stringify(privateContext.cleanMessages)).not.toContain("autonomy_cycle")
	} finally {
		await privateContext.mcpLease.release()
	}
})
it("evicts old returned thoughts with their source group rather than pinning them as system instructions", () => {
	const files = chatStore("user-1")
	fixtureSession(files, "budget-source")
	const id = files.appendMessage("budget-source", "assistant", {
		version: 1,
		parts: [
			{ type: "tool_call", id: "sc_budget", name: "inner_thought_start", args: { content: "Selected thought" } },
		],
	})!.id
	const thought = runWithUserContext("user-1", () =>
		startThought("Selected thought", {
			sessionId: "budget-source",
			messageId: id,
			invocationId: "budget:sc_budget",
		}),
	)
	returnThought(thought, "Old reflection ".repeat(200))
	const observations = innerObservations("budget-source", files)
	expect(isRuntimeObservation(observations[0])).toBe(true)
	expect(isRuntimeObservation({ role: "user", name: "clara_inner_reflection" })).toBe(true)
	const request = rollingContext(
		[
			{ role: "system", content: "Instructions" },
			tagMessageReference(
				{ role: "assistant", content: "Previous" },
				{ sessionId: "budget-source", messageId: id },
			),
			...observations,
			{ role: "user", content: "Current user turn" },
		],
		{ tokenLimit: 200 },
	)
	expect(request.messages.some((m) => "name" in m && m.name === "clara_inner_reflection")).toBe(false)
	expect(request.messages.at(-1)?.content).toBe("Current user turn")
})

it("keeps a returned reflection anchored when the foreground responses contain only completed tool actions", async () => {
	const files = chatStore("user-1"),
		sessionId = "tool-only-source"
	fixtureSession(files, sessionId)
	const first = files.appendMessage(sessionId, "assistant", {
		version: 1,
		parts: [
			{
				type: "tool_call",
				id: "first_private",
				name: "inner_thought_start",
				args: { content: "First selected thought" },
			},
			{ type: "tool_result", id: "first_private", name: "inner_thought_start", result: "Private thought saved" },
		],
	})!
	const thought = runWithUserContext("user-1", () =>
		startThought("First selected thought", { sessionId, messageId: first.id, invocationId: "run:first_private" }),
	)
	returnThought(thought, "TOOL_ONLY_SELECTED_REFLECTION")
	files.appendMessage(sessionId, "assistant", {
		version: 1,
		parts: [
			{
				type: "tool_call",
				id: "later_private",
				name: "inner_thought_start",
				args: { content: "LATER_SOURCE_ACTION_MARKER" },
			},
			{ type: "tool_result", id: "later_private", name: "inner_thought_start", result: "Later thought saved" },
		],
	})
	const { previewChatContext } = await import("../chat/context-preview")
	const snapshot = await runWithUserContext("user-1", () => previewChatContext(sessionId, new AbortController().signal))
	const wire = JSON.stringify(snapshot.request.messages)
	expect(wire).toContain("TOOL_ONLY_SELECTED_REFLECTION")
	expect(wire).toContain("later_private")
	expect(wire.indexOf("TOOL_ONLY_SELECTED_REFLECTION")).toBeLessThan(wire.indexOf("later_private"))
})

it("reloads only the current conversation's notes on initial context, tool continuation and fresh assembly", async () => {
	const { writeWorkingMemory } = await import("../chat/working-memory")
	for (const user of ["user-1", "clara"]) {
		await runWithUserContext(user, async () => {
			fixtureSession(chatStore(), "notes-context")
			fixtureSession(chatStore(), "other-conversation")
			await writeWorkingMemory("other-conversation", "UNRELATED_NOTE")
			await writeWorkingMemory("notes-context", `${user}: first note`)
			const context = await prepareChatExecutionContext({
				sessionId: "notes-context",
				messages: [],
				signal: new AbortController().signal,
			})
			try {
				expect(context.contextFrame.runtime!()).toContain(`${user}: first note`)
				expect(context.contextFrame.runtime!()).not.toContain("UNRELATED_NOTE")
				await writeWorkingMemory("notes-context", `${user}: updated note`)
				const refreshed = await context.systemContext()
				expect(refreshed.runtime!()).toContain(`${user}: updated note`)
				expect(refreshed.render()).toBe(context.contextFrame.render())
				expect(refreshed.render()).not.toContain(`${user}: updated note`)
				expect(context.contextFrame.runtime!()).toContain(`${user}: first note`)
			} finally {
				await context.mcpLease.release()
			}
			const restarted = await prepareChatExecutionContext({
				sessionId: "notes-context",
				messages: [],
				signal: new AbortController().signal,
			})
			try {
				expect(restarted.contextFrame.runtime!()).toContain(`${user}: updated note`)
			} finally {
				await restarted.mcpLease.release()
			}
		})
	}
})
