import { startTestPhoneDisplay } from "../../../server/native-display-test-support"
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import { once } from "node:events"
import { createServer } from "node:http"
import { join } from "node:path"
import { expect, it } from "vitest"
import { enableTestCoreEffects, restartTestCoreOwner, testCoreAppRoot } from "../../../server/test-core-owner"
import { saveAssetBuffer, renameAsset, getAsset } from "../chat/assets"
import { testChatFiles, fixtureSession, fixtureMessage } from "../chat/file-test-support"
import { postUserNotification } from "../notifications/system-channel"
import { readChatState } from "../chat/document"
import { chatStore } from "../chat/file-store"
import { mediaQuery } from "../chat/media-engine"
import { createPersistentChatRun, finishRun } from "../chat/run-state"
import { ensureAutonomySession } from "../autonomy/sessions.test-support"
import { autonomySchedules } from "../autonomy/schedule.test-support"
import { thoughtState } from "../inner-voice/store.test-support"
import { domainObservations, domainTransport, domainQueryAsync } from "../core/domain-client"
import { settingsMutation } from "../core/settings-engine"
import type { DeviceSettings } from "$lib/types/settings"
import { CLARA_DIR } from "../core/paths"
import { runWithUserContext, userDataDir } from "../core/users"

interface InvocationReply extends Record<string, unknown> {
	next?: Record<string, unknown>
}

it.each([
	{
		name: "run_shell",
		kind: "shell",
		args: { command: "Controlled process result" },
		raw: { stdout: "Accepted process output", stderr: "", exitCode: 0 },
	},
	{
		name: "read_url",
		kind: "url-summarizer",
		args: { url: "https://controlled.fixture/" },
		raw: {
			status: 200,
			body: {
				ok: true,
				url: "https://controlled.fixture/",
				summary: "Accepted article",
				content: "Saved body",
				contentChars: 10,
			},
		},
	},
])(
	"retains $name raw output before presentation through actual Core replacement",
	async ({ name, kind, args, raw }) => {
		await runWithUserContext("native-invoke-request", async () => {
			await enableTestCoreEffects(CLARA_DIR)
			const initial = {
				domain: "tool-invoke",
				op: name,
				user: "native-invoke-request",
				callId: `accepted-request-${name}`,
				args,
			}
			const prepared = await invoke(initial)
			expect(prepared.error).toBeUndefined()
			expect(prepared.next?.effect).toMatchObject({ kind })
			await restartTestCoreOwner()
			const held = await invoke({ ...initial, args: {} })
			expect(held.next?.effect).toEqual(prepared.next?.effect)
			const accepted = await domainTransport.async<InvocationReply>({
				...initial,
				context: { outcome: { result: raw } },
			})
			expect(accepted.error).toBeUndefined()
			expect(accepted.next).toMatchObject({ providerResult: raw, stage: `${kind}-result` })
			expect(accepted.next?.effect).toBeUndefined()
			await restartTestCoreOwner()
			const published = await invoke({ ...initial, args: {} })
			expect(published.error).toBeUndefined()
			expect(published.result).toMatchObject({ ok: true })
			const text = (published.result as { text: unknown }).text
			expect(typeof text).toBe("string")
			expect(text).toContain("Accepted")
			await restartTestCoreOwner()
			const replayed = await invoke({ ...initial, args: {} })
			expect(replayed.result).toEqual(published.result)
			expect(replayed.next?.effect).toBeUndefined()
			await invoke({ ...initial, context: { acknowledged: true } })
			expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		})
	},
)

it("retains isolated model preparation, known settings and accepted output across actual Core loss", async () => {
	await runWithUserContext("native-invoke-isolated", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const previous = await settingsMutation<DeviceSettings>("load-device")
		let metadataReads = 0
		const api = createServer((request, response) => {
			metadataReads++
			expect(request.headers.authorization).toBe("Bearer controlled-fixture-key")
			expect(["/api/models", "/api/aliases"]).toContain(request.url)
			response.setHeader("Content-Type", "application/json")
			response.end(request.url === "/api/models" ? '[{"id":"fixture-model","context":200000}]' : "[]")
		})
		api.listen(0, "127.0.0.1")
		await once(api, "listening")
		const address = api.address()
		if (!address || typeof address === "string") throw new Error("Model fixture has no TCP address")
		const path = join(CLARA_DIR, "shared/settings.json")
		try {
			await settingsMutation("save-device", {
				value: {
					...previous,
					llmBaseUrl: `http://127.0.0.1:${address.port}/v1`,
					llmApiKey: "controlled-fixture-key",
					defaultModel: "fixture-model",
				},
			})
			const initial = {
				domain: "tool-invoke",
				op: "spawn_agent",
				user: "native-invoke-isolated",
				callId: "accepted-isolated-model",
				args: { prompt: "Original isolated request" },
			}
			const prepared = await invoke(initial)
			expect(prepared.error).toBeUndefined()
			expect(prepared.next?.effect).toMatchObject({
				kind: "model-completion",
				options: { maxRetries: 0 },
				params: { messages: [{ role: "user", content: "Original isolated request" }] },
			})
			const reads = metadataReads
			expect(reads).toBeGreaterThan(0)
			renameSync(path, path + ".held")
			await restartTestCoreOwner()
			const unavailable = await domainQueryAsync({ domain: "settings", op: "load" })
			expect(unavailable.error).toBeDefined()
			renameSync(path + ".held", path)
			const recovered = await invoke({ ...initial, args: { prompt: "A newer request" } })
			expect(recovered.next?.effect).toEqual(prepared.next?.effect)
			expect(metadataReads).toBe(reads)
			const text = "\uFEFF Original accepted answer.\n"
			const accepted = await invoke({
				...initial,
				context: { outcome: { result: { choices: [{ finish_reason: "stop", message: { content: text } }] } } },
			})
			expect(accepted.result).toBe(text)
			await restartTestCoreOwner()
			const replayed = await invoke({ ...initial, args: {} })
			expect(replayed.result).toBe(text)
			expect(replayed.next?.effect).toBeUndefined()
			expect(metadataReads).toBe(reads)
			await invoke({ ...initial, context: { acknowledged: true } })
			expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		} finally {
			if (existsSync(path + ".held")) renameSync(path + ".held", path)
			await settingsMutation("save-device", { value: previous })
			api.closeAllConnections()
			await new Promise<void>((resolve, reject) => api.close((error) => (error ? reject(error) : resolve())))
		}
	})
})

it("retains a sound loop's accepted startup through actual Core loss", async () => {
	await runWithUserContext("native-invoke-sound", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const initial = {
			domain: "tool-invoke",
			op: "play_sfx",
			user: "native-invoke-sound",
			callId: "accepted-sound-loop",
			args: { sequence: "breathing", duration: "20s" },
			context: { messageId: 42 },
		}
		const prepared = await invoke(initial)
		expect(prepared.error).toBeUndefined()
		const { config, settings, ...operation } = prepared.next?.effect as Record<string, unknown>
		expect(operation).toEqual({
			kind: "sound",
			method: "play",
			sequence: "breathing",
			duration: "20s",
			messageId: 42,
		})
		expect(config).toMatchObject({
			appRoot: testCoreAppRoot(CLARA_DIR),
			audioConfigPath: join(testCoreAppRoot(CLARA_DIR), "data/audio.json"),
		})
		expect(settings).toMatchObject(await settingsMutation<DeviceSettings>("load-device"))
		await restartTestCoreOwner()
		const raw = { looping: true, name: "breathing", durationSeconds: 20 }
		const accepted = await invoke({ ...initial, context: { outcome: { result: raw } } })
		expect(accepted.error).toBeUndefined()
		expect(accepted.result).toEqual({
			ok: true,
			text: "Looping breathing for 20s unless replaced sooner; then the saved default breathing resumes.",
			data: raw,
		})
		await restartTestCoreOwner()
		const replay = await invoke({ ...initial, args: { sequence: "changed" }, context: {} })
		expect(replay.result).toEqual(accepted.result)
		expect(replay.next?.effect).toBeUndefined()
		await invoke({ ...initial, context: { acknowledged: true } })
		expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
	})
})

it("replays an accepted reader page after Core loss without moving a newer bookmark", async () => {
	await runWithUserContext("native-invoke-reader", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const files = testChatFiles()
		fixtureSession(files, "reader")
		const first = fixtureMessage(files, "reader", "user", "The first original message.")
		const second = fixtureMessage(files, "reader", "user", "The second original message.")
		const initial = {
			domain: "tool-invoke",
			op: "next_chat_message",
			user: files.userId,
			directory: files.directory,
			callId: "accepted-reader-page",
			args: {},
			context: { sessionId: "reader", invocationId: "reader-first" },
		}
		const accepted = await invoke(initial)
		expect(accepted.error).toBeUndefined()
		expect(accepted.result).toMatchObject({ ok: true, data: { message_id: first } })
		const later = {
			...initial,
			callId: "newer-reader-page",
			context: { ...initial.context, invocationId: "reader-second" },
		}
		const newer = await invoke(later)
		expect(newer.result).toMatchObject({ ok: true, data: { message_id: second } })
		await invoke({ ...later, context: { ...later.context, acknowledged: true } })
		const { before, after } = await restartTestCoreOwner()
		expect(after).not.toBe(before)
		const recovered = await invoke({ ...initial, args: { session_id: "missing" } })
		expect(recovered.error).toBeUndefined()
		expect(recovered.result).toEqual(accepted.result)
		expect(readChatState(files.directory, "reader", "reader")).toMatchObject({
			lastRead: second,
			invocation: "reader-second",
		})
		await invoke({ ...initial, context: { ...initial.context, acknowledged: true } })
		expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
	})
})

async function invoke(request: Record<string, unknown>): Promise<InvocationReply> {
	for (let count = 0; count < 16; count++) {
		const reply = await domainTransport.async<InvocationReply>(request)
		if (!reply.next || reply.next.completed || reply.next.effect || reply.next.stage === "registered") return reply
		expect(reply.error).toBeUndefined()
		request = reply.next
	}
	throw new Error("Native tool did not reach an outcome")
}

it("retains accepted file output through actual Core loss until canonical job settlement is acknowledged", async () => {
	await runWithUserContext("native-invoke-file", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const files = testChatFiles()
		const path = join(files.directory, "result.txt")
		writeFileSync(path, "Original ")
		const initial = {
			domain: "tool-invoke",
			op: "write_file",
			user: files.userId,
			callId: "native-accepted-file",
			args: { path, content: "accepted", append: "on" },
		}
		const accepted = await invoke(initial)
		expect(accepted.error).toBeUndefined()
		expect(readFileSync(path, "utf8")).toBe("Original accepted")
		const retained = domainObservations().active.find((pending) => pending.callId === initial.callId)
		expect(retained?.completed).toMatchObject({ result: accepted.result })
		expect(retained).not.toHaveProperty("conversation")
		expect(retained).not.toHaveProperty("source")
		expect(domainObservations().source).toMatchObject({ path: CLARA_DIR })
		writeFileSync(path, "A newer independent edit")
		const { before, after } = await restartTestCoreOwner()
		expect(after).not.toBe(before)
		const recovered = await invoke({ ...initial, args: {}, context: {} })
		expect(recovered.result).toEqual(accepted.result)
		expect(recovered.next?.completed).toMatchObject({ result: accepted.result })
		expect(readFileSync(path, "utf8")).toBe("A newer independent edit")
		expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(true)
		const settled = await invoke({
			...initial,
			args: {},
			context: { acknowledged: true },
		})
		expect(settled.result).toEqual(accepted.result)
		expect(settled.next).toBeUndefined()
		expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		const repeated = await invoke({ ...initial, context: { acknowledged: true } })
		expect(repeated.error).toBeUndefined()
		expect(repeated.next).toBeUndefined()
		expect(readFileSync(path, "utf8")).toBe("A newer independent edit")
	})
})

it("keeps queued context through Core loss without executing a path callback before host admission", async () => {
	await runWithUserContext("native-invoke-queued", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const files = testChatFiles()
		const initial = {
			domain: "tool-invoke",
			op: "write_file",
			user: "native-invoke-queued",
			callId: "held-native-context",
			args: { path: 'Playbook_CWD("queued")/note.txt', content: "Original queued content" },
			context: { prepareOnly: true, cwdResolver: true, modelFacing: true, maxResultBytes: 4096 },
		}
		const registered = await invoke(initial)
		expect(registered.next?.stage).toBe("registered")
		expect(registered.next?.effect).toBeUndefined()
		await restartTestCoreOwner()
		const held = await invoke({ ...initial, args: {}, context: { prepareOnly: false } })
		expect(held.next?.stage).toBe("registered")
		expect(held.next?.effect).toBeUndefined()
		expect(held.next?.context).toMatchObject({ modelFacing: true, maxResultBytes: 4096 })
		const started = await invoke({ ...initial, args: {}, context: { dispatch: true } })
		expect(started.next?.effect).toMatchObject({ kind: "playbook-cwd", playbookId: "queued" })
		const result = await invoke({ ...initial, args: {}, context: { outcome: { result: files.directory } } })
		expect(result.error).toBeUndefined()
		expect(readFileSync(join(files.directory, "note.txt"), "utf8")).toBe("Original queued content")
		await invoke({ ...initial, args: {}, context: { acknowledged: true } })
		expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
	})
})

it("retains an uncertain provider error and its partial output without requesting the physical effect again", async () => {
	await runWithUserContext("native-invoke-provider", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const initial = {
			domain: "tool-invoke",
			op: "propose_identity_edit",
			user: "native-invoke-provider",
			callId: "native-provider-error",
			args: { key: "user", content: "Proposed profile", rationale: "Review this change" },
			context: { agentRunner: true },
		}
		const prepared = await invoke(initial)
		expect(prepared.next?.effect).toMatchObject({ kind: "agent", options: { agent: "magi" } })
		await restartTestCoreOwner()
		const outcome = {
			error: "The provider outcome needs inspection",
			code: "PROVIDER_UNKNOWN",
			outcomeUnknown: true,
			result: { acceptedHandle: "opaque-provider-handle" },
		}
		const accepted = await invoke({ ...initial, context: { outcome } })
		expect(accepted.next?.completed).toEqual(outcome)
		const retained = domainObservations().active.find((pending) => pending.callId === initial.callId)
		expect(retained?.effect).toBeUndefined()
		await restartTestCoreOwner()
		const recovered = await invoke({ ...initial, args: {}, context: {} })
		expect(recovered).toMatchObject(outcome)
		expect(recovered.next?.completed).toEqual(outcome)
		expect(recovered.next?.effect).toBeUndefined()
		expect((await invoke({ ...initial, args: {}, context: { acknowledged: true } })).next).toBeUndefined()
		expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
	})
})

it("retains the original media result across actual Core loss and a newer catalog edit", async () => {
	await runWithUserContext("native-invoke-media", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const asset = await saveAssetBuffer(Buffer.from("image"), {
			id: "native-media-receipt",
			filename: "Original.png",
			mimeType: "image/png",
			source: "tool",
		})
		const initial = {
			domain: "tool-invoke",
			op: "media_get",
			user: "native-invoke-media",
			callId: "native-accepted-media",
			args: { id: asset.id },
		}
		const accepted = await invoke(initial)
		expect(accepted.error).toBeUndefined()
		expect(accepted.result).toMatchObject({ ok: true, data: { id: asset.id, filename: "Original.png" } })
		expect(accepted.next?.completed).toMatchObject({ result: accepted.result })
		expect(renameAsset(asset.id, "Newer.png")?.filename).toBe("Newer.png")
		const { before, after } = await restartTestCoreOwner()
		expect(after).not.toBe(before)
		const recovered = await invoke({ ...initial, args: { id: "missing" } })
		expect(recovered.error).toBeUndefined()
		expect(recovered.result).toEqual(accepted.result)
		expect(getAsset(asset.id)?.filename).toBe("Newer.png")
		const settled = await invoke({ ...initial, args: {}, context: { acknowledged: true } })
		expect(settled.error).toBeUndefined()
		expect(settled.result).toEqual(accepted.result)
		expect(settled.next).toBeUndefined()
		const repeated = await invoke({ ...initial, args: {}, context: { acknowledged: true } })
		expect(repeated.error).toBeUndefined()
		expect(repeated.next).toBeUndefined()
		expect(getAsset(asset.id)?.filename).toBe("Newer.png")
	})
})

it("retains a native file import through Core loss without reopening its removed source", async () => {
	await runWithUserContext("native-media-import-recovery", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const files = testChatFiles()
		const source = join(files.directory, "source.txt")
		writeFileSync(source, "Original import bytes")
		const initial = {
			domain: "tool-invoke",
			op: "save_media",
			user: files.userId,
			callId: "native-media-import",
			args: { path: source },
		}
		const prepared = await domainTransport.async<InvocationReply>(initial)
		expect(prepared.next?.stage).toBe("asset-publish")
		const published = await domainTransport.async<InvocationReply>(initial)
		expect(published.error).toBeUndefined()
		expect(published.next).toMatchObject({ stage: "asset-result", assetResult: { filename: "source.txt" } })
		const asset = published.next?.assetResult as { id: string }
		expect(renameAsset(asset.id, "Later.txt")?.filename).toBe("Later.txt")
		renameSync(source, source + ".held")
		await restartTestCoreOwner()
		const accepted = await invoke({ ...initial, args: { path: "missing" } })
		expect(accepted.error).toBeUndefined()
		expect(accepted.result).toMatchObject({ ok: true, data: { id: asset.id, filename: "source.txt" } })
		expect(getAsset(asset.id)?.filename).toBe("Later.txt")
		await restartTestCoreOwner()
		expect((await invoke({ ...initial, args: {} })).result).toEqual(accepted.result)
		await invoke({ ...initial, context: { acknowledged: true } })
		expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
	})
})

it("keeps a prepared native metadata edit pending through missing sidecar and Core replacement", async () => {
	await runWithUserContext("native-media-edit-recovery", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const asset = await saveAssetBuffer(Buffer.from("image"), {
			id: "native-pending-edit",
			filename: "Original.png",
			mimeType: "image/png",
			source: "tool",
		})
		const path = join(CLARA_DIR, "users/native-media-edit-recovery/assets", asset.id + ".meta.json")
		const initial = {
			domain: "tool-invoke",
			op: "media_update",
			user: "native-media-edit-recovery",
			callId: "native-media-edit",
			args: { id: asset.id, description: "Original pending description" },
		}
		try {
			const prepared = await domainTransport.async<InvocationReply>(initial)
			expect(prepared.next?.stage).toBe("asset-update")
			renameSync(path, path + ".held")
			await restartTestCoreOwner()
			const pending = await domainTransport.async<InvocationReply>(initial)
			expect(pending.error).toContain("Known media record is unavailable")
			expect(pending.next?.stage).toBe("asset-update")
			expect(pending.next?.completed).toBeUndefined()
			expect(existsSync(path)).toBe(false)
			renameSync(path + ".held", path)
			const accepted = await invoke({ ...initial, args: { id: "newer", description: "Changed" } })
			expect(accepted.error).toBeUndefined()
			expect(accepted.result).toMatchObject({ ok: true })
			expect(getAsset(asset.id)?.description).toBe("Original pending description")
			const bytes = readFileSync(path, "utf8")
			await restartTestCoreOwner()
			expect((await invoke(initial)).result).toEqual(accepted.result)
			expect(readFileSync(path, "utf8")).toBe(bytes)
			await invoke({ ...initial, context: { acknowledged: true } })
		} finally {
			if (existsSync(path + ".held")) renameSync(path + ".held", path)
		}
	})
})

it("retains accepted codec frames before lookup and keeps partial output through Core replacement", async () => {
	await runWithUserContext("native-media-codec-recovery", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const asset = await saveAssetBuffer(Buffer.from("frame"), {
			id: "native-accepted-frame",
			filename: "First.png",
			mimeType: "image/png",
			source: "tool",
		})
		const path = join(CLARA_DIR, "users/native-media-codec-recovery/assets", asset.id + ".meta.json")
		const unrelated = await saveAssetBuffer(Buffer.from("unrelated"), {
			filename: "Unrelated.png",
			mimeType: "image/png",
			source: "tool",
		})
		const initial = {
			domain: "tool-invoke",
			op: "media_extract_frames",
			user: "native-media-codec-recovery",
			callId: "native-media-codec",
			args: { id: "source-video" },
		}
		try {
			const prepared = await invoke(initial)
			expect(prepared.next?.effect).toMatchObject({
				kind: "media-process",
				request: { op: "extract-frame", id: "source-video", frame: "first" },
			})
			const accepted = await domainTransport.async<InvocationReply>({
				...initial,
				context: { outcome: { result: asset.id } },
			})
			expect(accepted.next).toMatchObject({ stage: "asset-codec-accepted", assetCodecRaw: asset.id })
			const references = await mediaQuery.async<{ pending: string }>({ op: "references" })
			expect(references.pending).toContain(asset.id)
			expect(references.pending).not.toContain(unrelated.id)
			renameSync(path, path + ".held")
			await restartTestCoreOwner()
			const pending = await domainTransport.async<InvocationReply>(initial)
			expect(pending.error).toContain("Known media record is unavailable")
			expect(pending.next?.effect).toBeUndefined()
			expect(pending.next?.stage).toBe("asset-codec-accepted")
			renameSync(path + ".held", path)
			const nextFrame = await invoke(initial)
			expect(nextFrame.next?.effect).toMatchObject({ kind: "media-process", request: { frame: "last" } })
			const failed = await invoke({
				...initial,
				context: { outcome: { error: "Controlled final-frame failure" } },
			})
			expect(failed.error).toBe("Controlled final-frame failure")
			expect(failed.result).toMatchObject({ ok: false, attachments: [{ assetId: asset.id }] })
			await restartTestCoreOwner()
			const replay = await invoke(initial)
			expect(replay.error).toBe(failed.error)
			expect(replay.result).toEqual(failed.result)
			expect(replay.next?.effect).toBeUndefined()
			await invoke({ ...initial, context: { acknowledged: true } })
		} finally {
			if (existsSync(path + ".held")) renameSync(path + ".held", path)
		}
	})
})

it.each(["run_playbook", "read_playbook_run"])(
	"retains %s raw outcome through unavailable output metadata and actual Core replacement",
	async (name) => {
		await runWithUserContext(`native-${name}-recovery`, async () => {
			await enableTestCoreEffects(CLARA_DIR)
			const asset = await saveAssetBuffer(Buffer.from("accepted image"), {
				id: "accepted-playbook-image",
				filename: "Accepted.png",
				mimeType: "image/png",
				source: "tool",
			})
			const path = join(CLARA_DIR, `users/native-${name}-recovery/assets`, asset.id + ".meta.json")
			const initial = {
				domain: "tool-invoke",
				op: name,
				user: `native-${name}-recovery`,
				callId: `accepted-${name}`,
				args: name === "run_playbook" ? { playbook_id: "generate-clara-image" } : { run_id: "existing-run" },
			}
			try {
				const prepared = await invoke(initial)
				expect(prepared.error).toBeUndefined()
				expect(prepared.next?.effect).toMatchObject({
					kind: name === "run_playbook" ? "playbook-run" : "playbook-read",
				})
				const raw = {
					run: {
						id: "existing-run",
						playbookId: "generate-clara-image",
						title: "Accepted workflow",
						status: "succeeded",
						currentStepId: null,
					},
					output: {
						stepId: "final",
						label: "Final step",
						output: JSON.stringify({
							type: "playbook-result",
							result: {
								ok: true,
								text: "Saved result",
								attachments: [{ assetId: asset.id }],
								data: { marker: 1 },
							},
						}),
					},
					waitedMs: 1500,
				}
				const accepted = await domainTransport.async<InvocationReply>({
					...initial,
					context: { outcome: { result: raw } },
				})
				expect(accepted.next).toMatchObject({ stage: "playbook-tool-result", playbookRaw: raw })
				expect(accepted.next?.effect).toBeUndefined()
				renameSync(path, path + ".held")
				await restartTestCoreOwner()
				const pending = await domainTransport.async<InvocationReply>(initial)
				expect(pending.error).toContain("Known media record is unavailable")
				expect(pending.next).toMatchObject({ stage: "playbook-tool-result", playbookRaw: raw })
				expect(pending.next?.effect).toBeUndefined()
				renameSync(path + ".held", path)
				const result = await invoke(initial)
				expect(result.error).toBeUndefined()
				expect(result.result).toMatchObject({
					ok: true,
					attachments: [{ assetId: asset.id }],
					data: { runId: "existing-run", final: true, waitedSeconds: 2, output: { marker: 1 } },
				})
				await restartTestCoreOwner()
				expect((await invoke({ ...initial, args: {} })).result).toEqual(result.result)
				await invoke({ ...initial, context: { acknowledged: true } })
				expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
			} finally {
				if (existsSync(path + ".held")) renameSync(path + ".held", path)
			}
		})
	},
)

it.each([false, true])(
	"retains microphone output through Core replacement when recognition fails=%s",
	async (recognitionFailed) => {
		await runWithUserContext(`native-capture-recovery-${recognitionFailed}`, async () => {
			await enableTestCoreEffects(CLARA_DIR)
			const asset = await saveAssetBuffer(Buffer.from("RIFFfixtureWAVE"), {
				id: "accepted-recording",
				filename: "Recording.wav",
				mimeType: "audio/wav",
				source: "tool",
			})
			const initial = {
				domain: "tool-invoke",
				op: "listen_to_speech",
				user: `native-capture-recovery-${recognitionFailed}`,
				callId: `accepted-capture-${recognitionFailed}`,
				args: { duration_seconds: "0.5", language: " auto ", context: "Exact recognition context" },
			}
			const prepared = await invoke(initial)
			expect(prepared.next?.effect).toMatchObject({
				kind: "audio-capture",
				seconds: 0.5,
				options: { context: "Exact recognition context" },
			})
			const raw = {
				asset,
				microphone: "Controlled microphone",
				transcript: recognitionFailed ? null : { transcript: "Exact saved words", language: "English" },
				error: recognitionFailed ? "Controlled recognition failure" : null,
			}
			const accepted = await domainTransport.async<InvocationReply>({
				...initial,
				context: { outcome: { result: raw } },
			})
			expect(accepted.next).toMatchObject({ stage: "audio-result", audioRaw: raw })
			expect(accepted.next?.effect).toBeUndefined()
			await restartTestCoreOwner()
			const result = await invoke({ ...initial, args: { duration_seconds: 60 } })
			expect(result.error).toBeUndefined()
			expect(result.result).toMatchObject({ ok: true, data: { asset_id: asset.id } })
			if (recognitionFailed)
				expect((result.result as { text: string }).text).toContain("Do not record again automatically")
			else expect((result.result as { text: string }).text).toBe("Exact saved words")
			await restartTestCoreOwner()
			const replay = await invoke(initial)
			expect(replay.result).toEqual(result.result)
			expect(replay.next?.effect).toBeUndefined()
			await invoke({ ...initial, context: { acknowledged: true } })
			expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		})
	},
)

it("retains the selected MCP generation and accepted raw image through actual Core replacement", async () => {
	await runWithUserContext("native-invoke-mcp", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const handle = {
			name: "fixture",
			generation: "selected-generation",
			tools: [{ name: "read", inputSchema: { type: "object", properties: { limit: { type: "number" } } } }],
		}
		const definition = {
			type: "function",
			function: { name: "mcp__fixture__read", parameters: handle.tools[0].inputSchema },
		}
		const initial = {
			domain: "tool-invoke",
			op: "mcp__fixture__read",
			user: "native-invoke-mcp",
			callId: "native-accepted-mcp",
			args: { limit: "2" },
			context: {
				invocationId: "mcp-physical-call",
				selectedMcp: { serverName: "fixture", rawToolName: "read", handle, definition },
			},
		}
		const connecting = await invoke(initial)
		expect(connecting.next?.effect).toMatchObject({ kind: "mcp-connect" })
		const latest = { ...handle, generation: "connected-generation" }
		// Stop after retaining the acquired generation, before native preparation.
		const ready = await domainTransport.async<InvocationReply>({
			...initial,
			context: { outcome: { result: latest } },
		})
		expect(ready.next).toMatchObject({ stage: "mcp-ready", mcpHandle: latest })
		await restartTestCoreOwner()
		const calling = await invoke({ ...initial, args: {}, context: {} })
		expect(calling.next?.effect).toMatchObject({
			kind: "mcp-call",
			selectedMcp: { handle: latest },
			args: { limit: 2 },
		})
		const raw = { text: "Accepted observation", isError: false, images: ["iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"] }
		// Retain the physical outcome before inspection; restarting must neither
		// repeat the provider call nor publish a copy into asset storage.
		const accepted = await domainTransport.async<InvocationReply>({
			...initial,
			context: { outcome: { result: raw } },
		})
		expect(accepted.next).toMatchObject({ stage: "mcp-result", mcpResult: raw })
		const assets = join(userDataDir(), "assets")
		const files = existsSync(assets) ? readdirSync(assets) : []
		await restartTestCoreOwner()
		const published = await invoke({ ...initial, args: {}, context: {} })
		expect(published.error).toBeUndefined()
		expect(published.result).toMatchObject({
			ok: true,
			text: raw.text,
			observations: [
				{
					role: "user",
					content: [
						{ type: "text" },
						{ type: "image_url", image_url: { url: "data:image/png;base64," + raw.images[0] } },
					],
				},
			],
		})
		expect((published.result as { attachments?: unknown }).attachments).toBeUndefined()
		expect(existsSync(assets) ? readdirSync(assets) : []).toEqual(files)
		await restartTestCoreOwner()
		const replayed = await invoke({ ...initial, args: {}, context: {} })
		expect(replayed.result).toEqual(published.result)
		expect(replayed.next?.effect).toBeUndefined()
		expect(existsSync(assets) ? readdirSync(assets) : []).toEqual(files)
		await invoke({ ...initial, context: { acknowledged: true } })
		expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
	})
})

it("retains a media playbook outcome through Core loss and unavailable settings without running it again", async () => {
	await runWithUserContext("native-invoke-generated", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const settings = await settingsMutation<DeviceSettings>("load-device")
		await settingsMutation("save-device", { value: settings })
		const initial = {
			domain: "tool-invoke",
			op: "generate_image",
			user: "native-invoke-generated",
			callId: "accepted-media-playbook",
			args: { prompt: "Keep the original request", operation: "edit" },
		}
		const prepared = await invoke(initial)
		expect(prepared.error).toBeUndefined()
		expect(prepared.next?.effect).toMatchObject({
			kind: "tool-playbook",
			playbookId: "generate-clara-image",
			inputs: { prompt: "Keep the original request", operation: "generate" },
		})
		await restartTestCoreOwner()
		const held = await invoke({ ...initial, args: { prompt: "A newer request" } })
		expect(held.next?.effect).toEqual(prepared.next?.effect)
		const path = join(CLARA_DIR, "shared/settings.json")
		renameSync(path, path + ".held")
		try {
			const result = {
				ok: true,
				text: "Accepted media",
				attachments: [{ assetId: "retained-media", alt: "Original" }],
				data: { original: true },
				extra: "preserved",
			}
			const raw = {
				run: { id: "original-playbook-run", status: "succeeded" },
				output: {
					stepId: "final",
					label: "Final media",
					output: JSON.stringify({ type: "playbook-result", result }),
				},
				waitedMs: 1500,
			}
			const accepted = await invoke({ ...initial, context: { outcome: { result: raw } } })
			expect(accepted.error).toBeUndefined()
			expect(accepted.result).toEqual(result)
			await restartTestCoreOwner()
			const replayed = await invoke({ ...initial, args: {} })
			expect(replayed.error).toBeUndefined()
			expect(replayed.result).toEqual(result)
			expect(replayed.next?.effect).toBeUndefined()
			await invoke({ ...initial, context: { acknowledged: true } })
			expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		} finally {
			renameSync(path + ".held", path)
		}
	})
})

it("retains native private-thought creation across actual Core loss and source unavailability", async () => {
	await runWithUserContext("user-1", async () => {
		const files = chatStore()
		const sessionId = "native-thought-creation-source"
		const content = " Original directed private thought 🌿 "
		fixtureSession(files, sessionId)
		const messageId = fixtureMessage(files, sessionId, "assistant", {
			version: 1,
			parts: [
				{
					type: "tool_call",
					id: "private-create",
					name: "inner_thought_start",
					args: JSON.stringify({ content }),
				},
			],
		})
		await enableTestCoreEffects(CLARA_DIR)
		const initial = {
			domain: "tool-invoke",
			op: "inner_thought_start",
			user: "user-1",
			callId: "native-private-create",
			args: { content },
			context: { profile: "chat", sessionId, messageId, invocationId: "native-run:private-create" },
		}
		const plan = await domainTransport.async<InvocationReply>(initial)
		expect(plan.error).toBeUndefined()
		expect(plan.next).toMatchObject({ stage: "thought-call", thoughtFields: { command: "prepare-start", content } })
		const prepared = await domainTransport.async<InvocationReply>(initial)
		expect(prepared.error).toBeUndefined()
		expect(prepared.next).toMatchObject({
			stage: "thought-call",
			thoughtFields: { command: "start", recovering: true },
		})
		await restartTestCoreOwner()
		const accepted = await domainTransport.async<InvocationReply>(initial)
		expect(accepted.error).toBeUndefined()
		expect(accepted.next?.stage).toBe("thought-notify")
		const pending = accepted.next?.thoughtReply as { result: { data: { session_id: string } } }
		const id = pending.result.data.session_id
		expect(thoughtState(id)?.source).toMatchObject({
			userId: "user-1",
			sessionId,
			messageId,
			callId: "private-create",
		})
		const privateFiles = chatStore("clara")
		const bytes = readFileSync(privateFiles.path(id), "utf8")
		const sourcePath = files.path(sessionId)
		renameSync(sourcePath, sourcePath + ".held")
		try {
			await restartTestCoreOwner()
			const recovered = await invoke({ ...initial, args: { content: "Must not replace accepted thought" } })
			expect(recovered.error).toBeUndefined()
			expect(recovered.result).toEqual({
				ok: true,
				text: "Thought saved for private reflection.",
				data: { status: "pending", session_id: id },
			})
			expect(readFileSync(privateFiles.path(id), "utf8")).toBe(bytes)
			expect(existsSync(sourcePath)).toBe(false)
			await restartTestCoreOwner()
			const replay = await invoke({ ...initial, args: {} })
			expect(replay.result).toEqual(recovered.result)
			expect(readFileSync(privateFiles.path(id), "utf8")).toBe(bytes)
			await invoke({ ...initial, context: { acknowledged: true } })
			expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		} finally {
			renameSync(sourcePath + ".held", sourcePath)
		}
	})
})

it.each(["schedule", "conversation"] as const)(
	"retains native rest intent and a known unavailable %s across actual Core loss",
	async (missing) => {
		const user = `native-rest-${missing}`
		await runWithUserContext(user, async () => {
			const scope = { kind: "user" as const, userId: user }
			const sessionId = ensureAutonomySession("user", user)
			const run = await createPersistentChatRun(sessionId)
			const initial = {
				domain: "tool-invoke",
				op: "autonomy_rest",
				user,
				callId: `native-rest-recovery-${missing}`,
				args: { minutes: "0.5" },
				context: { sessionId, invocationId: "rest-recovery" },
			}
			const path =
				missing === "schedule"
					? join(CLARA_DIR, "users", user, "autonomy/user.json")
					: chatStore().path(sessionId)
			try {
				autonomySchedules.begin(scope, run.id, run.createdAt)
				await enableTestCoreEffects(CLARA_DIR)
				const plan = await domainTransport.async<InvocationReply>(initial)
				expect(plan.error).toBeUndefined()
				expect(plan.next).toMatchObject({
					stage: "rest-call",
					restFields: { runStatus: "running", runCreatedAt: run.createdAt, minutes: 0.5 },
				})
				renameSync(path, path + ".held")
				await restartTestCoreOwner()
				const held = await domainTransport.async<InvocationReply>({ ...initial, args: { minutes: 480 } })
				expect(held.error).toBeDefined()
				expect(held).toMatchObject({ next: { stage: "rest-call" } })
				expect(held.next?.completed).toBeUndefined()
				expect(existsSync(path)).toBe(false)
				renameSync(path + ".held", path)
				const accepted = await invoke({ ...initial, args: { minutes: 480 } })
				expect(accepted.error).toBeUndefined()
				expect(accepted.result).toMatchObject({ ok: true, data: { minutes: 0.5, next_wake_at: null } })
				const saved = readFileSync(path, "utf8")
				await restartTestCoreOwner()
				const replay = await invoke({ ...initial, args: { minutes: 20 } })
				expect(replay.result).toEqual(accepted.result)
				expect(readFileSync(path, "utf8")).toBe(saved)
				expect(autonomySchedules.read(scope)?.cycle?.requests).toEqual([{ id: "rest-recovery", minutes: 0.5 }])
				await invoke({ ...initial, context: { acknowledged: true } })
				expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
			} finally {
				if (existsSync(path + ".held")) renameSync(path + ".held", path)
				await finishRun(run, "done")
			}
		})
	},
)

it("retains attention and its speech phases through actual Core loss without another phone request", async () => {
	await runWithUserContext("user-1", async () => {
		const files = chatStore()
		const id = "native-display-public-source"
		fixtureSession(files, id)
		mkdirSync(join(CLARA_DIR, "shared"), { recursive: true })
		await enableTestCoreEffects(CLARA_DIR)
		const initial = {
			domain: "tool-invoke",
			op: "display_attention",
			user: "user-1",
			callId: "native-attention-recovery",
			args: { message: "Original message", chat_id: id, speak: true, instructions: "Soft voice" },
		}
		const request = await invoke(initial)
		expect(request.error).toBeUndefined()
		expect(request.next?.effect).toMatchObject({
			kind: "display-request",
			path: "/attention",
			body: { message: "Original message" },
		})
		const path = join(CLARA_DIR, "shared/phone-display-link.json")
		const saved = readFileSync(path, "utf8")
		await restartTestCoreOwner()
		const held = await invoke({ ...initial, args: { message: "Changed input" } })
		expect(held.next?.effect).toEqual(request.next?.effect)
		expect(readFileSync(path, "utf8")).toBe(saved)
		const status = {
			online: true,
			mode: "face",
			availability: "available",
			attention: { id: "accepted", message: "Original message", acknowledged: false },
		}
		const accepted = await domainTransport.async<InvocationReply>({
			...initial,
			context: { outcome: { result: status } },
		})
		expect(accepted.error).toBeUndefined()
		expect(accepted.next).toMatchObject({ stage: "display-attention-accepted", displayStatus: status })
		expect(accepted.next?.effect).toBeUndefined()
		const source = files.path(id)
		renameSync(source, source + ".held")
		try {
			await restartTestCoreOwner()
			const preparation = await invoke({ ...initial, args: { speak: false } })
			expect(preparation.error).toBeUndefined()
			expect(preparation.next?.effect).toMatchObject({
				kind: "speech-prepare",
				input: { input: "Original message", mode: "custom", language: "English", instructions: "Soft voice" },
			})
			const speaking = await invoke({
				...initial,
				context: { outcome: { result: { input: "Prepared speech", mode: "custom", language: "English" } } },
			})
			expect(speaking.error).toBeUndefined()
			expect(speaking.next?.effect).toMatchObject({
				kind: "display-speech",
				speech: { text: "Original message", input: "Prepared speech", mode: "custom", language: "English" },
			})
			await restartTestCoreOwner()
			const done = await invoke({
				...initial,
				context: { outcome: { result: { device: "controlled", output: "phone" } } },
			})
			expect(done.error).toBeUndefined()
			expect(done.result).toMatchObject({
				ok: true,
				data: { ...status, speech: { played: true, device: "controlled", output: "phone" } },
			})
			expect(readFileSync(path, "utf8")).toBe(saved)
			expect(existsSync(source)).toBe(false)
			await restartTestCoreOwner()
			const replay = await invoke({ ...initial, args: {} })
			expect(replay.result).toEqual(done.result)
			expect(replay.next?.effect).toBeUndefined()
			await invoke({ ...initial, context: { acknowledged: true } })
			expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		} finally {
			renameSync(source + ".held", source)
		}
	})
})

it("retains a phone API's known public conversation through actual Core loss and source repair", async () => {
	const phone = await startTestPhoneDisplay({ online: true, availability: "quiet" })
	try {
		await runWithUserContext("user-1", async () => {
			const files = chatStore(),
				id = "native-display-api-public"
			fixtureSession(files, id)
			await enableTestCoreEffects(CLARA_DIR)
			const request = {
				domain: "display-application",
				op: "perform",
				name: "display_attention",
				args: { chat_id: id },
			}
			const original = await domainQueryAsync<Record<string, unknown>>(request)
			expect(original.result).toMatchObject({ online: true })
			const path = files.path(id)
			renameSync(path, path + ".held")
			try {
				await restartTestCoreOwner()
				const held = await domainTransport.async<InvocationReply>({ ...request, user: "user-1" })
				expect(held.error).toBeDefined()
				expect(held.storage).toBe(true)
				expect(held.next).toMatchObject({
					domain: "display-application",
					op: "perform",
					name: "display_attention",
				})
				expect(existsSync(path)).toBe(false)
				renameSync(path + ".held", path)
				const repaired = await domainQueryAsync<Record<string, unknown>>(request)
				expect(repaired.error).toBeUndefined()
				expect(repaired.result).toMatchObject({ online: true })
			} finally {
				if (existsSync(path + ".held")) renameSync(path + ".held", path)
			}
		})
	} finally {
		await phone.close()
	}
})

it.each([false, true])("retains identity-reference %s outcome through actual Core loss", async (failure) => {
	await runWithUserContext("native-reference-recovery", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const previous = await settingsMutation<DeviceSettings>("load-device")
		const path = join(CLARA_DIR, "shared/settings.json")
		try {
			await settingsMutation("save-device", { value: previous })
			const initial = {
				domain: "tool-invoke",
				op: "select_identity_references",
				user: "native-reference-recovery",
				callId: `reference-recovery-${failure}`,
				args: { prompt: "Original reference request" },
			}
			const prepared = await invoke(initial)
			expect(prepared.error).toBeUndefined()
			expect(prepared.next?.effect).toMatchObject({
				kind: "subconscious-completion",
				params: { max_tokens: 512, temperature: 0, chat_template_kwargs: { enable_thinking: false } },
				options: { maxRetries: 0 },
			})
			renameSync(path, path + ".held")
			await restartTestCoreOwner()
			const recovered = await invoke({ ...initial, args: { prompt: "Changed request" } })
			expect(recovered.next?.effect).toEqual(prepared.next?.effect)
			const body = "x" + "🐶".repeat(260)
			const outcome = failure
				? { error: "Controlled provider error", status: 429, body }
				: {
						result: {
							completion: {
								model: "selected",
								choices: [
									{
										message: {
											content: " Original references 🌿 ",
											reasoning_content: "Retained reasoning",
										},
										finish_reason: "length",
									},
								],
							},
							elapsed_ms: 25.5,
						},
					}
			const accepted = await invoke({ ...initial, context: { outcome } })
			if (failure) expect(accepted.error).toBe(`subconscious model router HTTP 429: ${body.slice(0, 500)}`)
			else
				expect(accepted.result).toEqual({
					ok: true,
					text: "Identity reference selection completed.",
					data: {
						model: "selected",
						output: " Original references 🌿 ",
						reasoning: "Retained reasoning",
						finish_reason: "length",
						elapsed_ms: 25.5,
					},
				})
			await restartTestCoreOwner()
			const replay = await invoke({ ...initial, args: {} })
			expect(replay.result).toEqual(accepted.result)
			expect(replay.error).toEqual(accepted.error)
			expect(replay.next?.effect).toBeUndefined()
			await invoke({ ...initial, context: { acknowledged: true } })
			expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		} finally {
			if (existsSync(path + ".held")) renameSync(path + ".held", path)
			await settingsMutation("save-device", { value: previous })
		}
	})
})

it("retains follow-up source and run intent through actual Core loss and source repair", async () => {
	await runWithUserContext("native-follow-up-recovery", async () => {
		const files = chatStore(),
			sessionId = "native-follow-source"
		fixtureSession(files, sessionId)
		fixtureMessage(files, sessionId, "user", "Original user request")
		const run = await createPersistentChatRun(sessionId)
		const path = files.path(sessionId)
		try {
			await enableTestCoreEffects(CLARA_DIR)
			const initial = {
				domain: "tool-invoke",
				op: "chat_follow_up",
				user: files.userId,
				callId: "follow-up-source-recovery",
				args: { seconds: "0.5" },
				context: { sessionId, messageId: run.assistantMessageId, invocationId: "original-follow-up" },
			}
			const prepared = await domainTransport.async<InvocationReply>(initial)
			expect(prepared.error).toBeUndefined()
			expect(prepared.next).toMatchObject({
				stage: "follow-up-call",
				followUpFields: { run: { id: run.id, status: "running" } },
			})
			renameSync(path, path + ".held")
			await restartTestCoreOwner()
			const waiting = await domainTransport.async<InvocationReply>({ ...initial, args: { seconds: 80 } })
			expect(waiting.error).toBeDefined()
			expect(waiting.next).toMatchObject({ stage: "follow-up-call" })
			expect(waiting.next?.completed).toBeUndefined()
			expect(existsSync(path)).toBe(false)
			renameSync(path + ".held", path)
			const accepted = await invoke({ ...initial, args: { seconds: 80 } })
			expect(accepted.error).toBeUndefined()
			expect(accepted.result).toEqual({
				ok: true,
				text: "Follow-up scheduled: 0.5s after this turn finishes.",
				data: { seconds: 0.5, due_at: null },
			})
			const bytes = readFileSync(path, "utf8")
			await restartTestCoreOwner()
			const replay = await invoke({ ...initial, args: { seconds: 90 } })
			expect(replay.result).toEqual(accepted.result)
			expect(readFileSync(path, "utf8")).toBe(bytes)
			await invoke({ ...initial, context: { acknowledged: true } })
			expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		} finally {
			if (existsSync(path + ".held")) renameSync(path + ".held", path)
			await finishRun(run, "done")
		}
	})
})

it("retains notification publication through source repair and actual Core replacement", async () => {
	await runWithUserContext("native-notification-recovery", async () => {
		const files = chatStore()
		postUserNotification({ message: "Earlier notification", dedupeKey: "notification-seed" })
		const path = files.path("system_notifications")
		try {
			await enableTestCoreEffects(CLARA_DIR)
			const initial = {
				domain: "tool-invoke",
				op: "notify_user",
				user: files.userId,
				callId: "notification-source-recovery",
				args: { message: " Original accepted notification 🌿 " },
				context: { invocationId: "original-notification" },
			}
			const prepared = await domainTransport.async<InvocationReply>(initial)
			expect(prepared.error).toBeUndefined()
			expect(prepared.next).toMatchObject({
				stage: "notification-call",
				notificationFields: { message: "Original accepted notification 🌿" },
			})
			renameSync(path, path + ".held")
			await restartTestCoreOwner()
			const waiting = await domainTransport.async<InvocationReply>({
				...initial,
				args: { message: "Changed message" },
			})
			expect(waiting.error).toBeDefined()
			expect(waiting.next).toMatchObject({ stage: "notification-call" })
			expect(waiting.next?.completed).toBeUndefined()
			expect(existsSync(path)).toBe(false)
			renameSync(path + ".held", path)
			const posted = await domainTransport.async<InvocationReply>(initial)
			expect(posted.error).toBeUndefined()
			expect(posted.next).toMatchObject({ stage: "notification-notify", notificationResult: { posted: true } })
			const bytes = readFileSync(path, "utf8")
			await restartTestCoreOwner()
			const accepted = await invoke({ ...initial, args: { message: "Changed message" } })
			expect(accepted.error).toBeUndefined()
			expect(accepted.result).toMatchObject({ ok: true, data: { messageId: expect.any(Number) as unknown } })
			expect(readFileSync(path, "utf8")).toBe(bytes)
			await restartTestCoreOwner()
			const replay = await invoke({ ...initial, args: {} })
			expect(replay.result).toEqual(accepted.result)
			expect(readFileSync(path, "utf8")).toBe(bytes)
			await invoke({ ...initial, context: { acknowledged: true } })
			expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		} finally {
			if (existsSync(path + ".held")) renameSync(path + ".held", path)
		}
	})
})
