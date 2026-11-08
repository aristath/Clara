import testConfig from "../../../../tests/config.ts"
// Opt-in, synthetic model test. Vitest's isolated home prevents access to installed Clara data.
import { expect, it } from "vitest"
import { mkdirSync, copyFileSync, statSync } from "node:fs"
import { join } from "node:path"
const config = {
	url: testConfig.innerLiveUrl,
	template: testConfig.innerLiveTemplate,
}
import { coreSoul } from "@clara/shared"
import {
	loadDeviceSettings,
	saveDeviceSettings,
	loadUserPreferences,
	saveUserPreferences,
} from "../core/settings-unit.test-support"
import { readIdentity, saveSoulDefinition } from "../core/identity"
import { stopChatMessageQueue } from "../chat/message-queue"
import { CLARA_DIR } from "../core/paths"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { runWithUserContext } from "../core/users"
import { thoughtState, innerObservations } from "./store"
import { createPersistentChatRun, finishRun } from "../chat/run-state"
import { callTestChatTool } from "../tools/native-tool-test-support"
import { runInnerThoughtTick } from "./service"
import { stopToolJobs } from "../tools/jobs/service"

it.skipIf(!config.url)(
	"real subconscious model continues its own history and hands a selected result back after a native tool call",
	async () => {
		await stopChatMessageQueue()
		saveDeviceSettings({
			...loadDeviceSettings(),
			llmBaseUrl: config.url!,
			llmApiKey: "local",
			defaultModel: "default",
			innerVoiceModel: "subconcious",
			contextSize: 32768,
			mcpServers: [],
			reasoningLevels: ["off", "low"],
			defaultReasoningEffort: "off",
			memoryContext: { enabled: false },
		})
		for (const user of ["user-1", "clara"])
			await runWithUserContext(user, async () =>
				saveUserPreferences({ ...(await loadUserPreferences()), workspace: "/tmp" }),
			)
		await saveSoulDefinition(
			coreSoul("This is a synthetic integration test worker, not Clara's personal session."),
			readIdentity("soul")?.version ?? 0,
		)
		if (config.template && statSync(config.template).size > 0) {
			mkdirSync(join(CLARA_DIR, "model-templates"), { recursive: true })
			copyFileSync(config.template, join(CLARA_DIR, "model-templates", "subconcious.jinja"))
		}
		const text =
			"Synthetic two-generation test: in your FIRST generation write just FIRST_STEP, without any tool, then finish. When the controller starts your NEXT generation, call inner_thought_return with content SECOND_STEP to return the selected result and end this session. Do not simulate both generations in one response. This tests transport, not personal reflection."
		const id = await runWithUserContext("user-1", async () => {
			fixtureSession(chatStore(), "synthetic-source")
			const run = await createPersistentChatRun("synthetic-source")

			try {
				const receipt = await callTestChatTool(
					run,
					"inner_thought_start",
					{ content: text },
					"native-private-thought",
				)
				expect(JSON.stringify(receipt)).toContain("Thought saved for private reflection.")
				return chatStore("clara")
					.sessions()
					.find((s) => thoughtState(s.id)?.source.sessionId === run.sessionId)!.id
			} finally {
				await finishRun(run, "done")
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
