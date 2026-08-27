import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const roots: string[] = []

afterEach(() => {
	vi.resetModules()
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function loadUploads() {
	const root = mkdtempSync(join(tmpdir(), "clara-upload-audio-"))
	roots.push(root)
	vi.doMock("../core/paths.ts", () => ({
		CLARA_DIR: root,
		USERS_DIR: join(root, "users"),
		SHARED_DIR: join(root, "shared"),
	}))
	return { root, uploads: await import("./uploads"), audio: await import("../audio/transcription") }
}

describe("voice-note pipe upload", () => {
	it("publishes verified audio and returns its local transcript idempotently", async () => {
		const { root, uploads } = await loadUploads()
		const bytes = Buffer.from("verified voice bytes")
		const sha256 = createHash("sha256").update(bytes).digest("hex")
		const uploadId = "11111111-2222-4333-8444-555555555555"
		const transcribeAudio = vi.fn(() =>
			Promise.resolve({
				transcript: "Buy olive oil.",
				language: "en",
				durationMs: 1_200,
				transcriptionModel: "test",
				transcriptionStatus: "complete" as const,
			}),
		)
		const init = {
			uploadId,
			source: "workspace" as const,
			path: `Incoming/Android/${uploadId}/Voice note.m4a`,
			filename: "Voice note.m4a",
			mimeType: "audio/mp4",
			sizeBytes: bytes.length,
			fileSha256: sha256,
			overwrite: false,
			transcribeAudio: true,
		}

		await expect(uploads.beginPipeUpload("user-1", init)).resolves.toMatchObject({ nextOffset: 0 })
		const complete = await uploads.appendPipeUpload("user-1", uploadId, 0, bytes, true, { transcribeAudio })
		const replay = await uploads.beginPipeUpload("user-1", init)

		expect(complete).toMatchObject({
			complete: true,
			nextOffset: bytes.length,
			result: { transcript: "Buy olive oil.", language: "en", transcriptionStatus: "complete" },
		})
		expect(replay).toEqual(complete)
		expect(transcribeAudio).toHaveBeenCalledOnce()
		expect(transcribeAudio).toHaveBeenCalledWith(
			expect.stringMatching(new RegExp(`${uploadId}\\.part$`)),
			"audio/mp4",
			sha256,
			"voice_note",
			expect.any(AbortSignal),
		)
		expect(readFileSync(join(root, init.path))).toEqual(bytes)
	})

	it("keeps a verified staged upload retryable when transcription is temporarily unavailable", async () => {
		const { root, uploads, audio } = await loadUploads()
		const bytes = Buffer.from("retryable voice bytes")
		const sha256 = createHash("sha256").update(bytes).digest("hex")
		const uploadId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
		const init = {
			uploadId,
			source: "workspace" as const,
			path: `Incoming/Android/${uploadId}/Voice note.m4a`,
			filename: "Voice note.m4a",
			mimeType: "audio/mp4",
			sizeBytes: bytes.length,
			fileSha256: sha256,
			overwrite: false,
			transcribeAudio: true,
		}
		await uploads.beginPipeUpload("user-1", init)

		await expect(
			uploads.appendPipeUpload("user-1", uploadId, 0, bytes, true, {
				transcribeAudio: () => Promise.reject(new audio.AudioTranscriptionError("transcription_unavailable")),
			}),
		).rejects.toMatchObject({ reason: "transcription_unavailable", nextOffset: bytes.length })
		expect(readFileSync(join(root, "edge", "uploads", "user-1", `${uploadId}.part`))).toEqual(bytes)
		expect(() => readFileSync(join(root, init.path))).toThrow()

		await expect(
			uploads.appendPipeUpload("user-1", uploadId, bytes.length, Buffer.alloc(0), true, {
				transcribeAudio: () =>
					Promise.resolve({
						transcript: "Recovered.",
						language: "en",
						durationMs: 900,
						transcriptionModel: "test",
						transcriptionStatus: "complete",
					}),
			}),
		).resolves.toMatchObject({ complete: true, result: { transcript: "Recovered." } })
		expect(readFileSync(join(root, init.path))).toEqual(bytes)
	})

	it("passes the durable meeting profile into long-form transcription", async () => {
		const { uploads } = await loadUploads()
		const bytes = Buffer.from("meeting audio")
		const sha256 = createHash("sha256").update(bytes).digest("hex")
		const uploadId = "12121212-3434-4567-8abc-121212121212"
		const transcribeAudio = vi.fn(() =>
			Promise.resolve({
				transcript: "Opening remarks.",
				language: "en",
				durationMs: 2_000,
				transcriptionModel: "test",
				transcriptionStatus: "complete" as const,
				segments: [{ startMs: 0, endMs: 2_000, text: "Opening remarks." }],
			}),
		)
		await uploads.beginPipeUpload("user-1", {
			uploadId,
			source: "workspace",
			path: `Incoming/Android/${uploadId}/Meeting.m4a`,
			filename: "Meeting.m4a",
			mimeType: "audio/mp4",
			sizeBytes: bytes.length,
			fileSha256: sha256,
			overwrite: false,
			transcribeAudio: true,
			transcriptionProfile: "meeting",
		})

		await expect(
			uploads.appendPipeUpload("user-1", uploadId, 0, bytes, true, { transcribeAudio }),
		).resolves.toMatchObject({
			complete: true,
			result: { segments: [{ startMs: 0, endMs: 2_000, text: "Opening remarks." }] },
		})
		expect(transcribeAudio).toHaveBeenCalledWith(
			expect.stringMatching(new RegExp(`${uploadId}\\.part$`)),
			"audio/mp4",
			sha256,
			"meeting",
			expect.any(AbortSignal),
		)
	})

	it("validates short and long transcription profiles before reserving space", async () => {
		const { uploads } = await loadUploads()
		const base = {
			uploadId: "99999999-2222-4333-8444-555555555555",
			source: "workspace" as const,
			path: "Incoming/file.txt",
			filename: "file.txt",
			sizeBytes: 1,
			fileSha256: "f".repeat(64),
			overwrite: false,
			transcribeAudio: true,
		}
		await expect(uploads.beginPipeUpload("user-1", { ...base, mimeType: "text/plain" })).rejects.toMatchObject({
			reason: "invalid_transcription_source",
		})
		await expect(
			uploads.beginPipeUpload("user-1", {
				...base,
				uploadId: "88888888-2222-4333-8444-555555555555",
				filename: "large.m4a",
				path: "Incoming/large.m4a",
				mimeType: "audio/mp4",
				sizeBytes: 64 * 1024 * 1024 + 1,
			}),
		).rejects.toMatchObject({ reason: "audio_size_invalid" })
		await expect(
			uploads.beginPipeUpload("user-1", {
				...base,
				uploadId: "77777777-2222-4333-8444-555555555555",
				filename: "meeting.m4a",
				path: "Incoming/meeting.m4a",
				mimeType: "audio/mp4",
				sizeBytes: 64 * 1024 * 1024 + 1,
				transcriptionProfile: "meeting",
			}),
		).resolves.toMatchObject({ nextOffset: 0 })
		await expect(
			uploads.beginPipeUpload("user-1", {
				...base,
				uploadId: "66666666-2222-4333-8444-555555555555",
				filename: "meeting.m4a",
				path: "Incoming/meeting-too-large.m4a",
				mimeType: "audio/mp4",
				sizeBytes: 256 * 1024 * 1024 + 1,
				transcriptionProfile: "meeting",
			}),
		).rejects.toMatchObject({ reason: "audio_size_invalid" })
		await expect(
			uploads.beginPipeUpload("user-1", {
				...base,
				uploadId: "55555555-2222-4333-8444-555555555555",
				mimeType: "audio/mp4",
				transcribeAudio: false,
				transcriptionProfile: "meeting",
			}),
		).rejects.toMatchObject({ reason: "invalid_transcription_profile" })
	})

	it("aborts transcription immediately and removes staging on explicit cancellation", async () => {
		const { root, uploads, audio } = await loadUploads()
		const bytes = Buffer.from("cancel this voice note")
		const sha256 = createHash("sha256").update(bytes).digest("hex")
		const uploadId = "77777777-2222-4333-8444-555555555555"
		const path = `Incoming/Android/${uploadId}/Voice note.m4a`
		let markStarted!: () => void
		const started = new Promise<void>((resolve) => (markStarted = resolve))
		const transcribeAudio = vi.fn(
			(
				_stagedPath: string,
				_mimeType: string,
				_sha256: string,
				_profile: "voice_note" | "meeting",
				signal?: AbortSignal,
			) =>
				new Promise<never>((_resolve, reject) => {
					markStarted()
					signal?.addEventListener(
						"abort",
						() => reject(new audio.AudioTranscriptionError("transcription_cancelled")),
						{ once: true },
					)
				}),
		)
		await uploads.beginPipeUpload("user-1", {
			uploadId,
			source: "workspace",
			path,
			filename: "Voice note.m4a",
			mimeType: "audio/mp4",
			sizeBytes: bytes.length,
			fileSha256: sha256,
			overwrite: false,
			transcribeAudio: true,
		})
		const finishing = uploads.appendPipeUpload("user-1", uploadId, 0, bytes, true, { transcribeAudio })
		await started

		const cancelling = uploads.cancelPipeUpload("user-1", uploadId)

		await expect(finishing).rejects.toMatchObject({ reason: "transcription_cancelled" })
		await expect(cancelling).resolves.toMatchObject({ uploadId, cancelled: true })
		expect(() => readFileSync(join(root, path))).toThrow()
		expect(() => readFileSync(join(root, "edge", "uploads", "user-1", `${uploadId}.part`))).toThrow()
	})
})
