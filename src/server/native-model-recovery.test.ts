import { afterEach, expect, it } from "vitest"
import { modelTestClient } from "$lib/server/llm/http-test-support"
import { callTestTool, testToolContext } from "$lib/server/tools/native-tool-test-support"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { loadDeviceSettings } from "$lib/server/core/settings"
import { settingsMutation } from "$lib/server/core/settings-engine"
import { CLARA_DIR } from "$lib/server/core/paths"
import { domainObservations } from "$lib/server/core/domain-client"
import { enableTestCoreEffects, interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"

afterEach(() => interceptTestCoreEffect())

it.each(["started", "in-flight", "returned", "returned-late-registration"])(
	"preserves an isolated model's %s receipt through actual Go process loss",
	async (phase) => {
		let requests = 0
		let release!: () => void
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		const client = await modelTestClient(async () => {
			requests++
			if (phase === "in-flight" && requests === 1) await held
			return {
				id: "original-native",
				choices: [{ finish_reason: "stop", message: { content: "Accepted native answer α🐾" } }],
			}
		})
		await settingsMutation("write-device", {
			value: {
				...loadDeviceSettings(),
				llmBaseUrl: client.baseURL,
				llmApiKey: client.apiKey,
				defaultModel: "native-fixture",
			},
		})
		await enableTestCoreEffects(CLARA_DIR)
		let interrupted = false
		let startedFrame: Record<string, unknown> | undefined
		const returned = phase.startsWith("returned")
		interceptTestCoreEffect(async (request) => {
			const pending = (request.args as { pending?: Record<string, unknown> } | undefined)?.pending
			const model = pending?.nativeModel as { reply?: unknown } | undefined
			if (request.action === "domainObservations" && model && !model.reply)
				startedFrame = structuredClone(pending)
			if (
				phase === "in-flight" ||
				interrupted ||
				request.action !== "domainObservations" ||
				!model ||
				returned !== !!model.reply
			)
				return
			interrupted = true
			if (phase === "returned-late-registration") {
				expect(startedFrame).toBeDefined()
				domainObservations({ pending: startedFrame })
			}
			// The real callback has already retained this opaque native frame.
			// Lose only its acknowledgement and the Go execution process.
			const replaced = await restartTestCoreOwner()
			expect(replaced.after).not.toBe(replaced.before)
		})
		const context = testToolContext()
		const accepted = callTestTool("spawn_agent", { prompt: "Keep this literal input." }, context)
		void accepted.catch(() => undefined)
		try {
			if (phase === "in-flight") {
				await expect.poll(() => requests).toBe(1)
				const replaced = await restartTestCoreOwner()
				expect(replaced.after).not.toBe(replaced.before)
				interrupted = true
			}
		} finally {
			release()
		}
		if (returned) {
			await expect(accepted).resolves.toBe("Accepted native answer α🐾")
			expect(requests).toBe(1)
		} else {
			await expect(accepted).rejects.toThrow("Model exchange was interrupted")
			await expect(accepted).rejects.toMatchObject({ outcomeUnknown: true })
			await expect(
				callTestTool("spawn_agent", { prompt: "Keep this literal input." }, context),
			).rejects.toMatchObject({
				message: "Model exchange was interrupted; its stored input and accepted tool results remain available",
				outcomeUnknown: true,
			})
			expect(requests).toBe(phase === "started" ? 0 : 1)
			const jobs = getToolJobStore()
			const unknown = jobs.listMetadata(["unknown"]).find((job) => job.callId === context.invocation!.callId)
			expect(unknown).toBeDefined()
			expect(jobs.getArguments(unknown!.id)).toEqual({ prompt: "Keep this literal input." })
			expect(jobs.getResult(unknown!.id)).toMatchObject({ ok: false, data: { outcomeUnknown: true } })
		}
		expect(interrupted).toBe(true)
		interceptTestCoreEffect()
		// An uncertain exchange does not block independent useful work.
		await expect(callTestTool("spawn_agent", { prompt: "Independent healthy input." })).resolves.toBe(
			"Accepted native answer α🐾",
		)
		expect(requests).toBe(phase === "started" ? 1 : 2)
	},
	20000,
)
