import { beforeEach, describe, expect, it, vi } from "vitest"

const checkLLMHealthMock = vi.hoisted(() => vi.fn())
const loadSettingsMock = vi.hoisted(() => vi.fn())
const audioTranscriptionStatusMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/integrations/llm", () => ({ checkLLMHealth: checkLLMHealthMock }))
vi.mock("$lib/server/core/settings", () => ({ loadSettings: loadSettingsMock }))
vi.mock("$lib/server/audio/transcription", () => ({
	audioTranscriptionStatus: audioTranscriptionStatusMock,
}))

const { GET } = await import("./route")

beforeEach(() => {
	checkLLMHealthMock.mockReset().mockResolvedValue({ ok: true, models: ["model"] })
	loadSettingsMock.mockReset().mockResolvedValue({ llmBaseUrl: "http://llm/v1", llmApiKey: "local" })
	audioTranscriptionStatusMock.mockReset().mockResolvedValue({
		ok: true,
		model: "whisper-small-multilingual",
		threads: 6,
		modelSha256: "a".repeat(64),
	})
})

describe("/api/health", () => {
	it("reports LLM and verified local speech readiness", async () => {
		const response = await GET()

		await expect(response.json()).resolves.toEqual({
			llm: { ok: true, models: ["model"] },
			audioTranscription: {
				ok: true,
				model: "whisper-small-multilingual",
				threads: 6,
				modelSha256: "a".repeat(64),
			},
		})
	})
})
