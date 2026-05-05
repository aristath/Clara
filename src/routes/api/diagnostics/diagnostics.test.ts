import { describe, expect, it, vi, beforeEach } from 'vitest'

const checkLLMHealthMock = vi.hoisted(() => vi.fn())
const loadSettingsMock = vi.hoisted(() => vi.fn())
const listPipelinesMock = vi.hoisted(() => vi.fn())
const getOrCreatePoolMock = vi.hoisted(() => vi.fn())
const getSessionsHandleMock = vi.hoisted(() => vi.fn())
const execFileMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', () => ({
	execFile: execFileMock,
}))

vi.mock('$lib/server/llm', () => ({
	checkLLMHealth: checkLLMHealthMock,
}))

vi.mock('$lib/server/settings', () => ({
	loadSettings: loadSettingsMock,
}))

vi.mock('$lib/server/task-pipelines', () => ({
	listPipelines: listPipelinesMock,
}))

vi.mock('$lib/server/mcp-pool', () => ({
	getOrCreatePool: getOrCreatePoolMock,
}))

vi.mock('$lib/model-capabilities', () => ({
	modelCapabilitiesFor: vi.fn(() => ({ supportsImages: false })),
	recommendedModels: vi.fn(() => []),
}))

vi.mock('$lib/server/db', () => ({
	getSessionsHandle: getSessionsHandleMock,
}))

const { GET } = await import('./+server')

beforeEach(() => {
	checkLLMHealthMock.mockReset()
	loadSettingsMock.mockReset()
	listPipelinesMock.mockReset()
	getOrCreatePoolMock.mockReset()
	getSessionsHandleMock.mockReset()
	execFileMock.mockReset()

	checkLLMHealthMock.mockResolvedValue({ ok: true, models: ['m'] })
	listPipelinesMock.mockResolvedValue([])
	getOrCreatePoolMock.mockResolvedValue([{ name: 'openmemory', tools: [] }])
	getSessionsHandleMock.mockReturnValue({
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
	execFileMock.mockImplementation((_cmd, _args, callback) => {
		callback(null, {
			stdout: 'Filesystem Size Used Avail Use% Mounted on\n/dev/root 10G 1G 9G 10% /\n',
			stderr: '',
		})
	})
})

describe('/api/diagnostics', () => {
	it('expands workspace shorthand before connecting MCP servers', async () => {
		loadSettingsMock.mockResolvedValue({
			llmBaseUrl: 'http://llm/v1',
			llmApiKey: 'local',
			defaultModel: 'm',
			contextSize: 0,
			workspace: '/tmp/profile',
			mcpServers: [{
				name: 'openmemory',
				command: 'npx',
				args: ['-y', '@/bin/openmemory'],
				env: { OM_DB_PATH: '@/openmemory.sqlite' },
			}],
		})

		const res = await GET()
		expect(res.ok).toBe(true)

		expect(getOrCreatePoolMock).toHaveBeenCalledWith([{
			name: 'openmemory',
			command: 'npx',
			args: ['-y', '/tmp/profile/bin/openmemory'],
			env: { OM_DB_PATH: '/tmp/profile/openmemory.sqlite' },
		}])
	})
})
