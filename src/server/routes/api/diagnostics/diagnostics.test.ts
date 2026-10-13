import { describe, expect, it, vi, beforeEach } from "vitest"
import { homedir } from "node:os"

const checkLLMHealthMock = vi.hoisted(() => vi.fn())
const loadSettingsMock = vi.hoisted(() => vi.fn())
const acquireMcpPoolMock = vi.hoisted(() => vi.fn())
const listPlaybookEntriesMock = vi.hoisted(() => vi.fn())
const getUserStateHandleMock = vi.hoisted(() => vi.fn())
const execFileMock = vi.hoisted(() => vi.fn())
const audioTranscriptionStatusMock = vi.hoisted(() => vi.fn())

vi.mock("node:child_process", () => ({
	execFile: execFileMock,
	exec: vi.fn(),
}))

vi.mock("$lib/server/integrations/llm", () => ({
	checkLLMHealth: checkLLMHealthMock,
}))

vi.mock("$lib/server/audio/transcription", () => ({
	audioTranscriptionStatus: audioTranscriptionStatusMock,
}))

vi.mock("$lib/server/core/settings", () => ({
	loadSettings: loadSettingsMock,
}))

vi.mock("$lib/server/playbooks/definitions", () => ({
	listPlaybookEntries: listPlaybookEntriesMock,
}))

vi.mock("$lib/server/integrations/mcp-pool", () => ({
	acquireMcpPool: acquireMcpPoolMock,
}))

vi.mock("$lib/model-capabilities", () => ({
	modelCapabilitiesFor: vi.fn(() => ({ supportsImages: false })),
	recommendedModels: vi.fn(() => []),
}))

vi.mock("$lib/server/core/user-db", () => ({
	getUserStateHandle: getUserStateHandleMock,
}))

const { GET } = await import("./route")
const CLARA = `${homedir()}/.clara`

beforeEach(() => {
	checkLLMHealthMock.mockReset()
	loadSettingsMock.mockReset()
	acquireMcpPoolMock.mockReset()
	listPlaybookEntriesMock.mockReset()
	getUserStateHandleMock.mockReset()
	execFileMock.mockReset()
	audioTranscriptionStatusMock.mockReset()

	checkLLMHealthMock.mockResolvedValue({ ok: true, models: ["m"] })
	audioTranscriptionStatusMock.mockResolvedValue({
		ok: true,
		model: "whisper-small-multilingual",
		threads: 6,
		modelSha256: "a".repeat(64),
	})
	acquireMcpPoolMock.mockResolvedValue({
		handles: () => [{ name: "local-toolbox", tools: [] }],
		states: () => [{ name: "local-toolbox", status: "available" }],
		release: vi.fn(() => Promise.resolve()),
	})
	listPlaybookEntriesMock.mockResolvedValue([])
	getUserStateHandleMock.mockReturnValue({
		db: {
			prepare: vi.fn(() => ({
				get: vi.fn(() => ({
					messages: 0,
					embeddings: 0,
					reviewCursors: 0,
					pendingReviewMessages: 0,
				})),
			})),
		},
	})
	execFileMock.mockImplementation(
		(
			_cmd: string,
			_args: string[],
			callback: (error: Error | null, result: { stdout: string; stderr: string }) => void,
		) => {
			callback(null, {
				stdout: "Filesystem Size Used Avail Use% Mounted on\n/dev/root 10G 1G 9G 10% /\n",
				stderr: "",
			})
		},
	)
})

describe("/api/diagnostics", () => {
	it("expands workspace shorthand before connecting MCP servers", async () => {
		loadSettingsMock.mockResolvedValue({
			llmBaseUrl: "http://llm/v1",
			llmApiKey: "local",
			defaultModel: "m",
			contextSize: 0,
			workspace: "/tmp/profile",
			mcpServers: [
				{
					name: "local-toolbox",
					command: "npx",
					args: ["-y", "@/bin/toolbox"],
					env: { TOOLBOX_PATH: "@/toolbox.sqlite" },
				},
			],
		})

		const res = await GET()
		expect(res.ok).toBe(true)

		expect(acquireMcpPoolMock).toHaveBeenCalledWith([
			{
				name: "local-toolbox",
				command: "npx",
				args: ["-y", `${CLARA}/bin/toolbox`],
				env: { TOOLBOX_PATH: `${CLARA}/toolbox.sqlite` },
			},
		])
	})

	it("reports the installed Core version", async () => {
		loadSettingsMock.mockResolvedValue({
			llmBaseUrl: "http://llm/v1",
			llmApiKey: "local",
			defaultModel: "m",
			contextSize: 0,
			workspace: "/tmp/profile",
			mcpServers: [],
		})

		const res = await GET()
		const body = (await res.json()) as { core?: { version?: string } }

		expect(body.core?.version).toBe("0.0.1")
	})

	it("reports unavailable MCP servers with only the safe categorized reason", async () => {
		loadSettingsMock.mockResolvedValue({
			llmBaseUrl: "http://llm/v1",
			llmApiKey: "local",
			defaultModel: "m",
			contextSize: 0,
			workspace: "/tmp/profile",
			mcpServers: [{ name: "private", command: "server" }],
		})
		acquireMcpPoolMock.mockResolvedValueOnce({
			handles: () => [],
			states: () => [{ name: "private", status: "unavailable", reason: "authentication_failed" }],
			release: vi.fn(() => Promise.resolve()),
		})

		const body = (await (await GET()).json()) as {
			mcp: { ok: boolean; servers: unknown[] }
		}

		expect(body.mcp).toEqual({
			ok: false,
			configured: 1,
			connected: [],
			servers: [{ name: "private", status: "unavailable", reason: "authentication_failed" }],
		})
	})

	it("reports the verified local speech runtime", async () => {
		loadSettingsMock.mockResolvedValue({
			llmBaseUrl: "http://llm/v1",
			llmApiKey: "local",
			defaultModel: "m",
			contextSize: 0,
			workspace: "/tmp/profile",
			mcpServers: [],
		})

		const body = (await (await GET()).json()) as Record<string, unknown>

		expect(body.audioTranscription).toEqual({
			ok: true,
			model: "whisper-small-multilingual",
			threads: 6,
			modelSha256: "a".repeat(64),
		})
	})
})
