// Opt-in, synthetic model test. Vitest's isolated home prevents access to installed Clara data.
import { expect, it, vi } from "vitest"
import { mkdirSync, copyFileSync, statSync } from "node:fs"
import { join } from "node:path"
const config = vi.hoisted(() => ({
	url: process.env.CLARA_INNER_LIVE_URL,
	template: process.env.CLARA_INNER_LIVE_TEMPLATE,
}))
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
import { startThought, thoughtState, innerObservations } from "./store"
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
		fixtureSession(chatStore("user-1"), "synthetic-source")
		const messageId = chatStore("user-1").appendMessage("synthetic-source", "assistant", {
			version: 1,
			parts: [{ type: "tool_call", name: "inner_thought_start", id: "synthetic", args: { content: text } }],
		})!.id
		const id = runWithUserContext("user-1", () =>
			startThought(text, { sessionId: "synthetic-source", messageId, invocationId: "synthetic:synthetic" }),
		)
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
