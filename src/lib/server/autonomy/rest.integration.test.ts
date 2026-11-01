import { afterEach, describe, expect, it, vi } from "vitest"
import restRecipe from "../../../../data/shortcodes/rest.json"
import { ensureAutonomySession } from "./sessions"
import { autonomySchedules } from "./schedule"
import { runWithUserContext } from "../core/users"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { createPersistentChatRun, finishRun } from "../chat/run-state"
import { createRunToolExposure } from "../chat/tool-exposure"
import { callBuiltinTool } from "../tools/registry"
import { stopToolJobs } from "../tools/jobs/service"
import { executeShortcode } from "../shortcodes/runtime"
import { ShortcodeParser, type ShortcodeInvocation } from "../shortcodes/parser"
import { validateRecipe } from "../shortcodes/recipes"
import { ShortcodeStore } from "../shortcodes/store"
import { shortcodeInstructions } from "../shortcodes/instructions"
import { loadShortcodeSnapshot } from "../shortcodes/snapshot"
import { appRoot } from "../core/app-root"
import { join } from "node:path"
import { autonomySessionMetadata } from "../chat/internal-sessions"

afterEach(async () => {
	await stopToolJobs()
	vi.useRealTimers()
})
describe("rest through the existing recipe and real tool pipeline", () => {
	it.each(["foreground", "inner_thought", "worker", "archived"] as const)(
		"omits rest from %s instructions, discovery, corrections and available backends",
		async (kind) => {
			await runWithUserContext("clara", async () => {
				const sessionId = `rest-availability-${kind}`
				fixtureSession(chatStore(), sessionId)
				chatStore().update(sessionId, (chat) => {
					if (kind === "inner_thought") chat.metadata.meta.system = { kind, ownerUserId: "clara" }
					if (kind === "worker")
						chat.metadata.meta.system = {
							kind,
							ownerUserId: "clara",
							jobId: "branch",
							profile: "inner_autonomy",
						}
					if (kind === "archived") {
						chat.metadata.meta.system = autonomySessionMetadata("generic", "clara").system
						chat.metadata.archived_at = Date.now()
					}
				})
				const tools = createRunToolExposure({
					toolContext: { sessionId },
					mcpServers: [],
					mcpLease: {
						handles: () => [],
						states: () => [],
						ensureConnected: () => Promise.resolve(null),
						release: () => Promise.resolve(),
					},
				})
				const snapshot = loadShortcodeSnapshot(
					tools.availableDefinitions!(),
					new ShortcodeStore(join(appRoot(), "data", "shortcodes")),
				)
				tools.setInlineActions!(snapshot.recipes)
				expect(snapshot.recipes.map(({ recipe }) => recipe.name)).not.toContain("rest")
				expect(snapshot.instructions).not.toContain("<rest")
				expect(tools.inlineActionCorrection!("rest")).toBeUndefined()
				expect(
					tools.availableDefinitions!().some(
						(tool) => tool.type === "function" && tool.function.name === "autonomy_rest",
					),
				).toBe(false)
				expect(await tools.execute("tools_list", {})).not.toContain('"id":"autonomy"')
				await expect(tools.execute("autonomy_rest", {})).rejects.toThrow()
			})
		},
	)
	it.each(["generic", "user"] as const)(
		"infers %s scope and returns a saved-choice receipt without continuing the model",
		async (kind) => {
			const userId = kind === "generic" ? "clara" : "user-1"
			await runWithUserContext(userId, async () => {
				const scope = { kind, userId }
				const sessionId = ensureAutonomySession(kind, userId)
				const run = createPersistentChatRun(sessionId)
				autonomySchedules.begin(scope, run.id, run.createdAt)
				const exposure = createRunToolExposure({
					mcpLease: {
						handles: () => [],
						states: () => [],
						ensureConnected: () => Promise.resolve(null),
						release: () => Promise.resolve(),
					},
					mcpServers: [],
					toolContext: { sessionId },
					permissionScope: { profile: "chat", settings: {}, sessionId },
					signal: run.abort.signal,
				})
				const snapshot = await new ShortcodeStore().save("rest", restRecipe)
				const available = loadShortcodeSnapshot(exposure.availableDefinitions!())
				expect(available.recipes.map(({ recipe }) => recipe.name)).toContain("rest")
				exposure.setInlineActions!(available.recipes)
				expect(exposure.inlineActionCorrection!("rest")?.text).toContain("Minimal: <rest/>")
				expect(shortcodeInstructions([snapshot])).toContain("Minimal: <rest/>")
				let requestIndex = 0
				try {
					for (const [raw, minutes] of [
						["<rest/>", 5],
						['<rest minutes="0"/>', 0],
						['<rest minutes="30"/>', 30],
						['<rest minutes="480"/>', 480],
						['<rest minutes="900"/>', 480],
						['<rest minutes="-2"/>', 0],
						['<rest minutes="confused"/>', 5],
					] as const) {
						let invocation: ShortcodeInvocation | undefined
						const parser = new ShortcodeParser(
							[snapshot],
							() => undefined,
							(value) => {
								invocation = value
							},
						)
						await parser.push(raw)
						await parser.finish()
						const execution = await executeShortcode(invocation!, {
							run,
							requestIndex: requestIndex++,
							workspace: "/tmp",
							toolExposure: exposure,
						})
						expect(execution.continue).toBe(false)
						expect(JSON.stringify(execution.messages)).toContain("inline_action_result")
						expect(autonomySchedules.read(scope)?.cycle?.requests.at(-1)?.minutes).toBe(minutes)
						expect(autonomySchedules.read(scope)?.nextWakeAt).toBeNull()
					}
					const result = autonomySchedules.complete(scope, 1000, run.createdAt + 60000)
					expect(result.nextWakeAt).toBe(run.createdAt + 60000 + 5 * 60000)
				} finally {
					finishRun(run, "done")
				}
			})
		},
	)
	it("clearly rejects foreground and forged scopes without changing an autonomy schedule", async () => {
		await runWithUserContext("user-1", async () => {
			fixtureSession(chatStore(), "foreground-rest")
			await expect(
				callBuiltinTool(
					"autonomy_rest",
					{ minutes: 0 },
					{ sessionId: "foreground-rest", invocationId: "foreground" },
				),
			).rejects.toThrow("Foreground chats")
			const before = autonomySchedules.read({ kind: "generic", userId: "clara" })
			await expect(
				callBuiltinTool(
					"autonomy_rest",
					{ minutes: 0 },
					{ sessionId: "system_autonomy_generic", invocationId: "forged" },
				),
			).rejects.toThrow("Foreground chats")
			expect(autonomySchedules.read({ kind: "generic", userId: "clara" })).toEqual(before)
		})
	})
	it("keeps the shipped recipe declarative with a valid default for every prop", () => {
		const recipe = validateRecipe("rest", restRecipe)
		expect(recipe.props.minutes.default).toBe(5)
		expect(recipe.tool_call).toBe("autonomy_rest")
		expect(recipe.continue_on_result).toBe(false)
	})
	it("saves rest in the new active conversation and rejects the archived one", async () => {
		await runWithUserContext("clara", async () => {
			vi.useFakeTimers()
			const completed = Date.now()
			const old = ensureAutonomySession("generic", "clara", completed)
			vi.setSystemTime(completed + 6 * 60 * 60 * 1000)
			const fresh = ensureAutonomySession("generic", "clara", Date.now(), chatStore(), completed)
			expect(fresh).not.toBe(old)
			const scope = { kind: "generic" as const, userId: "clara" }
			const run = createPersistentChatRun(fresh)
			autonomySchedules.begin(scope, run.id, run.createdAt)
			try {
				await expect(
					callBuiltinTool(
						"autonomy_rest",
						{ minutes: 20 },
						{
							sessionId: fresh,
							invocationId: "fresh-rest",
						},
					),
				).resolves.toMatchObject({ ok: true, data: { minutes: 20 } })
				await expect(
					callBuiltinTool(
						"autonomy_rest",
						{ minutes: 480 },
						{
							sessionId: old,
							invocationId: "archived-rest",
						},
					),
				).rejects.toThrow("Foreground chats")
			} finally {
				finishRun(run, "done")
			}
		})
	})
})
