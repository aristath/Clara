import testConfig from "../../../../tests/config.ts"
// Opt-in, synthetic model test. Vitest's isolated home prevents access to installed Clara data.
import { expect, it, vi } from "vitest"
import { mkdirSync, copyFileSync, statSync } from "node:fs"
import { join } from "node:path"
const config = {
	url: testConfig.innerLiveUrl,
	template: testConfig.innerLiveTemplate,
}
vi.mock("../core/settings", () => ({
	loadSettings: () =>
		Promise.resolve({
			llmBaseUrl: config.url,
			llmApiKey: "local",
			defaultModel: "default",
			innerVoiceModel: "subconcious",
			workspace: "/tmp",
			contextSize: 32768,
			mcpServers: [],
			reasoningLevels: ["off", "low"],
			defaultReasoningEffort: "off",
			memoryContext: { enabled: false },
		}),
}))
vi.mock("../core/identity", () => ({
	loadIdentity: () => ({
		soul: "This is a synthetic integration test worker, not Clara's personal session.",
		user: "",
	}),
}))
vi.mock("../presence/context", () => ({ roomContext: () => Promise.resolve("") }))
import { CLARA_DIR } from "../core/paths"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { runWithUserContext } from "../core/users"
import { thoughtState, innerObservations } from "./store"
import { createPersistentChatRun, finishRun } from "../chat/run-state"
import { createRunToolExposure } from "../chat/tool-exposure"
import { executeShortcode } from "../shortcodes/runtime"
import { ShortcodeParser, type ShortcodeInvocation } from "../shortcodes/parser"
import { validateRecipe } from "../shortcodes/recipes"
import innerThoughtRecipe from "../../../../data/shortcodes/inner-thought.json"
import { runInnerThoughtTick } from "./service"
import { installInnerRecipes } from "./instructions"
import { stopToolJobs } from "../tools/jobs/service"

it.skipIf(!config.url)(
	"real subconscious model continues its own history and hands a selected result back through the inline runtime",
	async () => {
		if (config.template && statSync(config.template).size > 0) {
			mkdirSync(join(CLARA_DIR, "model-templates"), { recursive: true })
			copyFileSync(config.template, join(CLARA_DIR, "model-templates", "subconcious.jinja"))
		}
		installInnerRecipes()
		const text =
			"Synthetic two-generation test: in your FIRST generation write just FIRST_STEP, without any inline element or tool, then finish. When the controller starts your NEXT generation, use <bring-forward>SECOND_STEP</bring-forward> to return the selected result and end this session. Do not simulate both generations in one response. This tests transport, not personal reflection."
		const id = await runWithUserContext("user-1", async () => {
			fixtureSession(chatStore(), "synthetic-source")
			const run = createPersistentChatRun("synthetic-source")
			const toolExposure = createRunToolExposure({
				mcpLease: {
					handles: () => [],
					states: () => [],
					ensureConnected: () => Promise.resolve(null),
					release: () => Promise.resolve(),
				},
				mcpServers: [],
				toolContext: { sessionId: run.sessionId },
				permissionScope: { profile: "chat", settings: {}, sessionId: run.sessionId },
				signal: run.abort.signal,
			})
			let invocation: ShortcodeInvocation | undefined
			const parser = new ShortcodeParser(
				[{ recipe: validateRecipe("inner-thought", innerThoughtRecipe), revision: "installed" }],
				() => undefined,
				(value) => (invocation = value),
			)
			await parser.push(`<inner-thought>${text}</inner-thought>`)
			await parser.finish()
			try {
				const receipt = await executeShortcode(invocation!, {
					run,
					requestIndex: 0,
					workspace: "/tmp",
					toolExposure,
				})
				expect(JSON.stringify(receipt.messages)).toContain("Private thought saved.")
				return chatStore("clara")
					.sessions()
					.find((s) => thoughtState(s.id)?.source.sessionId === run.sessionId)!.id
			} finally {
				finishRun(run, "done")
			}
		})
		try {
			await runInnerThoughtTick(AbortSignal.timeout(180_000))
			expect(thoughtState(id)?.status).toBe("active")
			expect(JSON.stringify(chatStore("clara").messages(id))).toContain("FIRST_STEP")
			await runInnerThoughtTick(AbortSignal.timeout(180_000))
			expect(thoughtState(id)?.status).toBe("returned")
			expect(innerObservations("synthetic-source", chatStore("user-1"))[0]?.content).toContain("SECOND_STEP")
			expect(chatStore("user-1").messages("synthetic-source")).toHaveLength(1)
		} finally {
			await stopToolJobs()
		}
	},
	390_000,
)
