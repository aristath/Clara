import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { describe, expect, it } from "vitest"
import { transcribePipeUploadAudio } from "./transcription"

const livePath = process.env.CLARA_AUDIO_ACCEPTANCE_PATH?.trim()

describe.runIf(Boolean(livePath))("live Clara audio transcription", () => {
	it("transcribes a real private upload with the deployed verified model", async () => {
		const path = livePath!
		const sha256 = await sha256File(path)
		const configuredMime = process.env.CLARA_AUDIO_ACCEPTANCE_MIME?.trim()
		const result = await transcribePipeUploadAudio(
			path,
			configuredMime?.length ? configuredMime : "audio/mp4",
			sha256,
		)
		const configuredText = process.env.CLARA_AUDIO_ACCEPTANCE_TEXT?.trim().toLowerCase()
		const expected = configuredText?.length ? configuredText : "ask not what your country can do for you"

		expect(result.transcriptionStatus).toBe("complete")
		expect(result.transcript.toLowerCase()).toContain(expected)
		expect(result.language).toBe("en")
		expect(result.durationMs).toBeGreaterThan(1_000)
		expect(result.transcriptionModel).toBe("whisper-small-multilingual")
	}, 120_000)
})

async function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256")
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
	return hash.digest("hex")
}
