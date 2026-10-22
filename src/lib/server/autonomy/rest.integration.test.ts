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

afterEach(async () => {
	await stopToolJobs()
	vi.useRealTimers()
})
describe("rest through the existing recipe and real tool pipeline", () => {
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
				const snapshot = new ShortcodeStore().save("rest", restRecipe)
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
						parser.push(raw)
						parser.finish()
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
