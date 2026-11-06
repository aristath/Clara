import { afterEach, expect, it, vi } from "vitest"
const native = vi.hoisted(() => ({ audio: vi.fn(), playbooks: vi.fn(), acquire: vi.fn() }))
vi.mock("$lib/server/audio/transcription", () => ({ audioTranscriptionStatus: native.audio }))
vi.mock("$lib/server/playbooks/definitions", () => ({ listPlaybookEntries: native.playbooks }))
vi.mock("$lib/server/integrations/mcp-pool", () => ({ acquireMcpPool: native.acquire }))
import { diagnosticEffect } from "./diagnostic-effects"
afterEach(() => vi.resetAllMocks())

it("returns actual execution facts without another diagnostic projection", async () => {
	const audio = { ok: true, model: "Qwen3-ASR-1.7B", device: "cpu", models: { revision: "pinned" } }
	const playbooks = [{ id: "broken", invalid: true, error: "Invalid definition" }]
	native.audio.mockResolvedValue(audio)
	native.playbooks.mockReturnValue(playbooks)
	expect(await diagnosticEffect("diagnosticAudio", {})).toBe(audio)
	expect(await diagnosticEffect("diagnosticPlaybooks", {})).toBe(playbooks)
})
it.each([false, true])("releases the existing MCP pool lease after a diagnostic read fails: %s", async (fail) => {
	const configs = [{ name: "private", command: "/expanded/server" }]
	const release = vi.fn().mockResolvedValue(undefined)
	const servers = [{ name: "private", status: "unavailable", reason: "authentication_failed" }]
	native.acquire.mockResolvedValue({
		handles: () => [{ name: "local-toolbox", tools: ["tool"] }],
		states: () => {
			if (fail) throw new Error("State unavailable")
			return servers
		},
		release,
	})
	const reading = diagnosticEffect("diagnosticMcp", { configs })
	if (fail) await expect(reading).rejects.toThrow("State unavailable")
	else expect(await reading).toEqual({ connected: [{ name: "local-toolbox", tools: 1 }], servers })
	expect(native.acquire).toHaveBeenCalledWith(configs)
	expect(release).toHaveBeenCalledOnce()
})
