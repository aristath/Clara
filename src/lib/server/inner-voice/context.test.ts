import { afterAll, beforeAll, expect, it } from "vitest"
import { coreSoul, type ChatContextSnapshot } from "../../../../apps/clara-ui/src/browser/index.js"
import { nativeChatModel } from "../chat/native-model-test-support"
import { stopChatMessageQueue } from "../chat/message-queue"
import { domainQueryAsync } from "../core/domain-client"
import { loadDeviceSettings, saveDeviceSettings } from "../core/settings-unit.test-support"
import { readIdentity, saveIdentity, saveSoulDefinition } from "../core/identity-test-support"

let model: Awaited<ReturnType<typeof nativeChatModel>>
beforeAll(async () => {
	await stopChatMessageQueue()
	model = await nativeChatModel()
	saveDeviceSettings({
		...loadDeviceSettings(),
		defaultModel: "outer",
		innerVoiceModel: "chosen-inner",
		// Placement tests keep their anchor; eviction is exercised with an explicit small budget below.
		recentHistoryPercent: 100,
	})
	await saveSoulDefinition(coreSoul("PROTECTED_SOUL"), readIdentity("soul")?.version ?? 0)
	await saveIdentity("user", "USER_CONTEXT", readIdentity("user")?.version ?? 0)
})
afterAll(async () => {
	await model?.close()
})

async function contextFor(sessionId: string) {
	const reply = await domainQueryAsync<ChatContextSnapshot>({
		domain: "chat-background",
		command: "preview-context",
		body: { sessionId, messages: [] },
	})
	if (reply.error) throw new Error(reply.error)
	const snapshot = reply.result
	expect(model.requests).toHaveLength(0)
	return { ...snapshot, messages: snapshot.request.messages as { role: string; name?: string; content?: unknown }[] }
}

import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { startThought, returnThought, innerObservations } from "./store.test-support"
import { runWithUserContext } from "../core/users"
import { rollingContext } from "../chat/rolling-context"
import { tagMessageReference } from "../chat/message-projection"
import { normalizeContent, isRuntimeObservation } from "../../../../apps/clara-ui/src/browser/index.js"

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
			const context = await contextFor(id)
			expect(context.request.model).toBe("chosen-inner")
			expect(context.template?.path).toContain(
				profile === "inner_thought" ? "CONTEXT_SUBCONSCIOUS.md" : "CONTEXT_SUBCONSCIOUS_AUTONOMY.md",
			)
			expect(context.messages[0].content).not.toContain("USER_CONTEXT")
			expect(context.messages.filter((m) => m.role === "user")).toHaveLength(0)
			expect(
				context.messages.some(
					(m) => typeof m.content === "string" && m.content.includes('"kind":"private_branch"'),
				),
			).toBe(true)
			expect(JSON.stringify(context.messages)).toContain("PRIVATE_BRANCH_INPUT")
			expect(files.messages(id)).toEqual(before)
		})
	},
)

it("places a source-bound returned thought at the template slot without changing source messages or foreground model selection", async () => {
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
	const context = await runWithUserContext("user-1", () => contextFor("context-source"))
	const history = context.messages
	const position = history.findIndex((m) => m.name === "clara_inner_reflection")
	expect(position).toBeGreaterThan(0)
	expect(history[position].content).toContain("CONTRIBUTION_MARKER")
	const latest = history.findIndex((m) => typeof m.content === "string" && m.content.includes("LATEST_USER_MARKER"))
	expect(latest).toBeGreaterThan(0)
	expect(position).toBeGreaterThan(latest)
	expect(history.filter((m) => m.name === "clara_inner_reflection")).toHaveLength(1)
	expect(history[position].content).toContain(thought)
	expect(files.read("context-source")!.metadata.meta.innerContributions).toHaveLength(1)
	expect(files.read("context-source")!.metadata.meta.innerContributions).toMatchObject([
		{ id: thought, source: { userId: "user-1", sessionId: "context-source", messageId: id } },
	])
	expect(history.filter((m) => m.role === "user")).toHaveLength(1)
	expect(context.request.model).toBe("outer")
	expect(files.messages("context-source")).toEqual(before)
	fixtureSession(files, "unrelated-reflection")
	expect(
		JSON.stringify((await runWithUserContext("user-1", () => contextFor("unrelated-reflection"))).messages),
	).not.toContain("CONTRIBUTION_MARKER")
	const privateContext = await runWithUserContext("clara", () => contextFor(thought))
	expect(privateContext.request.model).toBe("chosen-inner")
	expect(JSON.stringify(privateContext.messages)).toContain("inner_thought")
	expect(JSON.stringify(privateContext.messages)).not.toContain("autonomy_cycle")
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

it("keeps a returned reflection source-bound at the template slot when foreground responses contain only completed tool actions", async () => {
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
	const snapshot = await runWithUserContext("user-1", () => contextFor(sessionId))
	const wire = JSON.stringify(snapshot.request.messages)
	expect(wire).toContain("TOOL_ONLY_SELECTED_REFLECTION")
	expect(wire).toContain("later_private")
	expect(wire.indexOf("TOOL_ONLY_SELECTED_REFLECTION")).toBeGreaterThan(wire.indexOf("later_private"))
	expect(snapshot.messages.filter((m) => m.name === "clara_inner_reflection")).toHaveLength(1)
	expect(files.read(sessionId)!.metadata.meta.innerContributions).toHaveLength(1)
	expect(files.read(sessionId)!.metadata.meta.innerContributions).toMatchObject([
		{ id: thought, source: { userId: "user-1", sessionId, messageId: first.id } },
	])
})

it("reloads only the current conversation's notes on initial context, tool continuation and fresh assembly", async () => {
	const { writeWorkingMemory } = await import("../chat/working-memory")
	for (const user of ["user-1", "clara"]) {
		await runWithUserContext(user, async () => {
			fixtureSession(chatStore(), "notes-context")
			fixtureSession(chatStore(), "other-conversation")
			await writeWorkingMemory("other-conversation", "UNRELATED_NOTE")
			await writeWorkingMemory("notes-context", `${user}: first note`)
			const context = await contextFor("notes-context")
			const wire = JSON.stringify(context.messages)
			expect(wire).toContain(`${user}: first note`)
			expect(wire).not.toContain("UNRELATED_NOTE")
			await writeWorkingMemory("notes-context", `${user}: updated note`)
			const refreshed = await contextFor("notes-context")
			expect(JSON.stringify(refreshed.messages)).toContain(`${user}: updated note`)
			expect(JSON.stringify(refreshed.messages)).not.toContain("UNRELATED_NOTE")
			expect(refreshed.messages[0].content).toBe(context.messages[0].content)
			expect(refreshed.messages[0].content).not.toContain(`${user}: updated note`)
			expect(JSON.stringify(context.messages)).toContain(`${user}: first note`)
			const restarted = await contextFor("notes-context")
			expect(JSON.stringify(restarted.messages)).toContain(`${user}: updated note`)
		})
	}
})
