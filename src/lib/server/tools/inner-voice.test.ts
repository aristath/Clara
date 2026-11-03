import { afterEach, expect, it } from "vitest"
import { normalizeContent } from "@clara/shared"
import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { runWithUserContext } from "../core/users"
import { chatStore, FileChatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { createPersistentChatRun, emitRunParts, finishRun, type ChatRun } from "../chat/run-state"
import { executeToolCalls } from "../chat/tool-execution"
import { createRunToolExposure } from "../chat/tool-exposure"
import { innerObservations, thoughtState } from "../inner-voice/store"
import { loadShortcodeSnapshot } from "../shortcodes/snapshot"
import { ShortcodeStore } from "../shortcodes/store"
import { stopToolJobs } from "./jobs/service"

function toolsFor(run: ChatRun, profile: "chat" | "inner_thought") {
	return createRunToolExposure({
		mcpServers: [],
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
		toolContext: { sessionId: run.sessionId },
		permissionScope: { profile, settings: {}, sessionId: run.sessionId },
		signal: run.abort.signal,
	})
}

afterEach(stopToolJobs)

it("discovers and saves a native private thought once, preserving its source and selected-only return", async () => {
	await runWithUserContext("user-1", async () => {
		const files = chatStore()
		const sessionId = "native-inner-source"
		fixtureSession(files, sessionId)
		files.appendMessage(sessionId, "user", normalizeContent("Surrounding conversation stays here."))
		const run = createPersistentChatRun(sessionId)
		const exposure = toolsFor(run, "chat")
		const snapshot = loadShortcodeSnapshot(
			exposure.availableDefinitions!(),
			new ShortcodeStore(join(appRoot(), "data", "shortcodes")),
		)
		expect(snapshot.recipes.map(({ recipe }) => recipe.name)).not.toContain("inner-thought")
		exposure.setInlineActions!(snapshot.recipes)
		expect(exposure.inlineActionCorrection!("inner-thought")).toBeUndefined()
		const discovered = await exposure.execute("tools_list", { group: "inner-voice" })
		expect(JSON.stringify(discovered)).toContain("inner_thought_start")
		const content = "Why does this idea feel unfinished?"
		const execute = () =>
			executeToolCalls({
				run,
				requestIndex: 0,
				workspace: "/tmp",
				toolExposure: exposure,
				onParts: (parts) => emitRunParts(run, parts),
				toolCalls: [
					{
						index: 0,
						id: "native-thought",
						type: "function",
						function: {
							name: "inner_thought_start",
							arguments: JSON.stringify({ content }),
						},
					},
				],
			})
		try {
			const result = await execute()
			expect(result[0].content).toContain("Thought saved for private reflection.")
			expect(result[0].content).toContain('"status":"pending"')
			const thoughts = () =>
				chatStore("clara")
					.sessions()
					.filter((s) => thoughtState(s.id)?.source.sessionId === sessionId)
			expect(thoughts()).toHaveLength(1)
			const id = thoughts()[0].id
			expect(thoughtState(id)?.source).toMatchObject({
				userId: "user-1",
				sessionId,
				messageId: run.assistantMessageId,
				callId: "native-thought",
			})
			const saved = JSON.stringify(chatStore("clara").read(id))
			expect(saved).toContain(content)
			expect(saved).not.toContain("Surrounding conversation")
			await execute()
			expect(thoughts()).toHaveLength(1)
			exposure.completeStep!(["inner_thought_start"])
			await exposure.execute("tools_list", { group: "chat" })
			expect(
				exposure.visibleTools().some((d) => d.type === "function" && d.function.name === "inner_thought_start"),
			).toBe(true)
			finishRun(run, "done")
			await runWithUserContext("clara", async () => {
				const privateRun = createPersistentChatRun(id)
				const returning = toolsFor(privateRun, "inner_thought")
				const snapshot = loadShortcodeSnapshot(
					returning.availableDefinitions!(),
					new ShortcodeStore(join(appRoot(), "data", "shortcodes")),
				)
				expect(snapshot.recipes.map((r) => r.recipe.name)).not.toContain("bring-forward")
				returning.setInlineActions!(snapshot.recipes)
				expect(returning.inlineActionCorrection!("bring-forward")).toBeUndefined()
				expect(JSON.stringify(await returning.execute("tools_list", { group: "inner-voice" }))).toContain(
					"inner_thought_return",
				)
				try {
					const result = await executeToolCalls({
						run: privateRun,
						requestIndex: 0,
						workspace: "/tmp",
						toolExposure: returning,
						onParts: (parts) => emitRunParts(privateRun, parts),
						toolCalls: [
							{
								index: 0,
								id: "native-return",
								type: "function",
								function: {
									name: "inner_thought_return",
									arguments: JSON.stringify({ content: "A selected reflection." }),
								},
							},
						],
					})
					expect(result[0].content).toContain(
						"Reflection saved for the originating conversation; private session archived.",
					)
					expect(chatStore().session(id)?.archived_at).toBeTypeOf("number")
				} finally {
					finishRun(privateRun, "done")
				}
			})
			const reopened = new FileChatStore(files.directory, "user-1", false)
			const observations = innerObservations(sessionId, reopened)
			expect(observations).toHaveLength(1)
			expect(observations[0]).toMatchObject({ role: "system", name: "clara_inner_reflection" })
			expect(observations[0].content).toContain("A selected reflection.")
			expect(files.messages(sessionId)).toHaveLength(2)
			expect(thoughtState(id)?.status).toBe("returned")
		} finally {
			if (run.status === "running") finishRun(run, "done")
		}
	})
})
