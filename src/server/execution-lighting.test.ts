import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { LightingEngine, lightingController } from "$lib/server/lighting/engine"
import { sdkServer } from "$lib/server/lighting/test-sdk"
import { settingsMutation } from "$lib/server/core/settings-engine"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession } from "$lib/server/chat/file-test-support"
import { dispatchToolJob, stopToolJobs } from "$lib/server/tools/jobs/service"
import { restartTestCoreOwner } from "./test-core-owner"

it("keeps an accepted lighting action and its real SDK result through Core replacement", async () => {
	const sdk = await sdkServer()
	const directory = mkdtempSync(join(tmpdir(), "clara-native-job-lighting-"))
	const engine = new LightingEngine({ directory, address: sdk.address })
	let release!: () => void
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	const apply = vi.spyOn(lightingController, "set").mockImplementation(async (...args) => {
		const state = await engine.set(...args)
		await held
		return state
	})
	try {
		await settingsMutation("write-device", {
			value: { toolPermissions: { profiles: { chat: { default: "allow", tools: {} } } } },
		})
		const sessionId = randomUUID()
		fixtureSession(chatStore(), sessionId)
		chatStore().update(sessionId, (chat) => {
			chat.metadata.meta.advanced_tools_enabled = true
		})
		const pending = dispatchToolJob({
			name: "led_set",
			callId: randomUUID(),
			args: { color: "#aaaaaa", target: "top" },
			owner: { userId: "user-1", sessionId, runId: randomUUID(), workspace: directory },
			resources: ["case:lighting"],
			dependencies: [],
		})
		const output = pending.then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		)
		await vi.waitFor(() => expect(sdk.colors().slice(0, 12)).toEqual(Array<string>(12).fill("aaaaaa")), {
			timeout: 5000,
		})
		expect(apply).toHaveBeenCalledOnce()
		expect(sdk.writes).toHaveLength(1)
		await restartTestCoreOwner()
		release()
		await expect(output).resolves.toMatchObject({ value: { ok: true } })
		expect(apply).toHaveBeenCalledOnce()
		expect(sdk.writes).toHaveLength(1)
		expect(sdk.colors().slice(12)).toEqual(Array<string>(12).fill("000080"))
	} finally {
		release()
		await stopToolJobs()
		apply.mockRestore()
		await engine.shutdown()
		await sdk.close()
		rmSync(directory, { recursive: true, force: true })
	}
})
