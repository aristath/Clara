import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { enableTestCoreEffects, restartTestCoreOwner } from "../../../server/test-core-owner"
import { getAsset, getAssetPath, renameAsset, saveAssetBuffer } from "../chat/assets"
import { testChatFiles } from "../chat/file-test-support"
import { domainObservations, domainTransport } from "../core/domain-client"
import { CLARA_DIR } from "../core/paths"
import { settingsMutation } from "../core/settings-engine"
import { runWithUserContext } from "../core/users"
import type { DeviceSettings } from "$lib/types/settings"

interface Reply extends Record<string, unknown> {
	next?: Record<string, unknown>
}

async function invoke(request: Record<string, unknown>): Promise<Reply> {
	for (let count = 0; count < 40; count++) {
		const reply = await domainTransport.async<Reply>(request)
		if (!reply.next || reply.next.completed || reply.next.effect) return reply
		expect(reply.error).toBeUndefined()
		request = reply.next
	}
	throw new Error("Speech tool did not reach its next physical boundary or outcome")
}

it("keeps accepted clone bytes through source removal, unavailable publication and Core replacement", async () => {
	await runWithUserContext("native-clone-publication", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		await saveAssetBuffer(Buffer.from("existing"), {
			id: "library-seed",
			filename: "Seed.txt",
			mimeType: "text/plain",
			source: "tool",
		})
		const source = join(testChatFiles().directory, "reference.wav")
		writeFileSync(source, "RIFFfixtureWAVE")
		const directory = join(CLARA_DIR, "users/native-clone-publication/assets")
		const initial = {
			domain: "tool-invoke",
			op: "create_speech_clone_prompt",
			user: "native-clone-publication",
			callId: "accepted-clone-publication",
			args: { reference_path: source, reference_text: "Exact reference" },
		}
		try {
			const prepared = await invoke(initial)
			expect(prepared.next?.effect).toMatchObject({
				kind: "audio-request",
				request: { op: "clone-prompt", input: { reference_text: "Exact reference" } },
			})
			const bytes = Buffer.from('{"speaker":"accepted-once","embedding":[0.1,0.2]}')
			const accepted = await domainTransport.async<Reply>({
				...initial,
				context: { outcome: { result: bytes.toString("base64") } },
			})
			expect(accepted.next).toMatchObject({ stage: "speech-clone-output", speechRaw: bytes.toString("base64") })
			const publishing = await domainTransport.async<Reply>(initial)
			expect(publishing.next?.stage).toBe("speech-publish")
			const publication = publishing.next?.speechPublication as { options: { id: string } }
			expect(publication.options.id).toEqual(expect.any(String))
			unlinkSync(source)
			renameSync(directory, directory + ".held")
			await restartTestCoreOwner()
			const waiting = await domainTransport.async<Reply>(initial)
			expect(waiting.error).toBeDefined()
			expect(waiting.next?.stage).toBe("speech-publish")
			expect(waiting.next?.effect).toBeUndefined()
			expect(waiting.next?.completed).toBeUndefined()
			expect(existsSync(directory)).toBe(false)
			renameSync(directory + ".held", directory)
			const result = await invoke({ ...initial, args: {} })
			expect(result.error).toBeUndefined()
			expect(result.result).toMatchObject({
				ok: true,
				data: { voice_clone_prompt: publication.options.id, filename: "clara-clone-prompt.json" },
			})
			expect(readFileSync(getAssetPath(publication.options.id)!)).toEqual(bytes)
			expect(renameAsset(publication.options.id, "Newer.json")?.filename).toBe("Newer.json")
			await restartTestCoreOwner()
			expect((await invoke(initial)).result).toEqual(result.result)
			expect(getAsset(publication.options.id)?.filename).toBe("Newer.json")
			await invoke({ ...initial, context: { acknowledged: true } })
			expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
		} finally {
			if (existsSync(directory + ".held")) renameSync(directory + ".held", directory)
		}
	})
})

it.each(["clara", "phone"])(
	"retains %s speech preparation and accepted playback across Core and settings loss",
	async (output) => {
		await runWithUserContext(`native-speech-${output}`, async () => {
			await enableTestCoreEffects(CLARA_DIR)
			const previous = await settingsMutation<DeviceSettings>("load-device")
			const path = join(CLARA_DIR, "shared/settings.json")
			try {
				await settingsMutation("save-device", { value: { ...previous, audioAutoPlay: true } })
				const initial = {
					domain: "tool-invoke",
					op: "generate_speech",
					user: `native-speech-${output}`,
					callId: `accepted-speech-${output}`,
					args: { text: "Original words 🌿", mode: "design", voice_description: "Warm clarity", output },
					context: { sessionId: "embedded-speech", parentJobId: "original-parent-job" },
				}
				const prepared = await invoke(initial)
				expect(prepared.next?.effect).toMatchObject({ kind: "speech-prepare" })
				const input = {
					input: "Original words 🌿",
					mode: "design",
					language: "Greek",
					voice_description: "Warm clarity",
				}
				const accepted = await domainTransport.async<Reply>({
					...initial,
					context: { outcome: { result: input } },
				})
				expect(accepted.next).toMatchObject({ stage: "speech-prepared", speechRaw: input })
				await restartTestCoreOwner()
				const playback = await invoke({ ...initial, args: { text: "Do not replace accepted words" } })
				expect(playback.next?.effect).toEqual({
					kind: output === "phone" ? "display-speech" : "speech-playback",
					speech: {
						text: "Original words 🌿",
						mode: "design",
						language: "Greek",
						voice_description: "Warm clarity",
					},
					controls: {},
				})
				const metadata = { finish_reason: "length", played_ms: 1250 }
				const played = await domainTransport.async<Reply>({
					...initial,
					context: { outcome: { result: metadata } },
				})
				expect(played.next).toMatchObject({ stage: "speech-played", speechRaw: metadata })
				renameSync(path, path + ".held")
				const { before, after } = await restartTestCoreOwner()
				expect(after).not.toBe(before)
				const result = await invoke(initial)
				expect(result.error).toBeUndefined()
				expect(result.result).toMatchObject({
					ok: true,
					data: { speech_id: expect.any(String) as unknown, speech: true, played: true, ...metadata },
					attachments: [
						{
							transcript: "Original words 🌿",
							speech: { mode: "design", language: "Greek", voice_description: "Warm clarity" },
						},
					],
				})
				expect((result.result as { text: string }).text).toContain("The token budget was reached")
				await restartTestCoreOwner()
				expect((await invoke({ ...initial, args: {} })).result).toEqual(result.result)
				await invoke({ ...initial, context: { acknowledged: true } })
				expect(domainObservations().active.some((pending) => pending.callId === initial.callId)).toBe(false)
			} finally {
				if (existsSync(path + ".held")) renameSync(path + ".held", path)
				await settingsMutation("save-device", { value: previous })
			}
		})
	},
)

it("keeps completed speech clips after a later preparation failure and Core replacement", async () => {
	await runWithUserContext("native-speech-batch", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const previous = await settingsMutation<DeviceSettings>("load-device")
		try {
			await settingsMutation("save-device", { value: { ...previous, audioAutoPlay: true } })
			const initial = {
				domain: "tool-invoke",
				op: "generate_speech",
				user: "native-speech-batch",
				callId: "accepted-speech-batch",
				args: { text: ["First accepted clip", "Second clip"] },
				context: { sessionId: "original-batch-session" },
			}
			expect((await invoke(initial)).next?.effect).toMatchObject({ kind: "speech-prepare" })
			await domainTransport.async<Reply>({
				...initial,
				context: {
					outcome: {
						result: { input: "First accepted clip", mode: "custom", language: "English", voice: "Clara" },
					},
				},
			})
			expect((await invoke(initial)).next?.effect).toMatchObject({ kind: "speech-playback" })
			await domainTransport.async<Reply>({ ...initial, context: { outcome: { result: { played_ms: 900 } } } })
			const second = await invoke(initial)
			expect(second.next?.effect).toMatchObject({ kind: "speech-prepare", input: { input: "Second clip" } })
			const clips = second.next?.speechClips as { attachments: unknown[] }[]
			expect(clips).toHaveLength(1)
			await restartTestCoreOwner()
			const result = await invoke({
				...initial,
				context: { outcome: { error: "Controlled second preparation failure" } },
			})
			expect(result.error).toBeUndefined()
			expect(result.result).toMatchObject({ ok: true, attachments: clips[0].attachments })
			expect((result.result as { text: string }).text).toContain("Batch stopped after 1 completed clips")
			expect((result.result as { text: string }).text).toContain("do not regenerate the whole batch")
			await restartTestCoreOwner()
			const replay = await invoke({ ...initial, args: {} })
			expect(replay.result).toEqual(result.result)
			expect(replay.next?.effect).toBeUndefined()
			await invoke({ ...initial, context: { acknowledged: true } })
		} finally {
			await settingsMutation("save-device", { value: previous })
		}
	})
})

it("retains original invalid JSON for its compatibility diagnostic through Core replacement", async () => {
	await runWithUserContext("native-speech-syntax", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		const path = join(testChatFiles().directory, "invalid.json")
		writeFileSync(path, "not JSON")
		const initial = {
			domain: "tool-invoke",
			op: "create_speech_clone_prompt",
			user: "native-speech-syntax",
			callId: "accepted-speech-syntax",
			args: { reference_path: path, reference_text: "Original reference" },
		}
		const prepared = await invoke(initial)
		expect(prepared.next?.effect).toEqual({ kind: "json-error", text: "not JSON" })
		await restartTestCoreOwner()
		writeFileSync(path, '{"mode":"custom","language":"English","text":"A later edit"}')
		expect((await invoke(initial)).next?.effect).toEqual(prepared.next?.effect)
		let message = ""
		try {
			JSON.parse("not JSON")
		} catch (error) {
			message = (error as Error).message
		}
		expect(message).not.toBe("")
		const result = await invoke({ ...initial, context: { outcome: { result: message } } })
		expect(result.error).toBe(message)
		await restartTestCoreOwner()
		expect((await invoke(initial)).error).toBe(message)
		await invoke({ ...initial, context: { acknowledged: true } })
	})
})
