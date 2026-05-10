import { describe, expect, it, vi } from 'vitest'
import type { Settings } from '$lib/types/settings'
import { buildSystemPrompt } from './context'
import { buildMemoryContext } from '../memory/context'
import { formatWorkingMemoryContext } from '../memory/working-memory'

vi.mock('../memory/context', () => ({
	buildMemoryContext: vi.fn(async () => '# Relevant Memory\nLong-term fact.'),
}))

vi.mock('../memory/working-memory', () => ({
	formatWorkingMemoryContext: vi.fn(async () => '# Working Memory\nShort-term fact.'),
}))

vi.mock('../core/identity', () => ({
	loadIdentity: vi.fn(async () => ({ soul: '', user: '' })),
}))

vi.mock('../core/users', () => ({
	currentUserId: vi.fn(() => 'user-1'),
	userDataDir: vi.fn(() => '/tmp/assistant/users/user-1'),
}))

const settings: Settings = {
	llmBaseUrl: 'http://localhost:8080/v1',
	llmApiKey: 'local',
	defaultModel: 'model',
	mcpServers: [],
	contextSize: 0,
	workspace: '/tmp/assistant/users/user-1',
}

describe('chat context', () => {
	it('injects long-term memory and active working memory as separate context blocks', async () => {
		const prompt = await buildSystemPrompt({
			settings,
			cleanMessages: [{ role: 'user', content: 'What is happening today?' }],
			agent: null,
			runMode: 'balanced',
			workspace: settings.workspace,
		})

		expect(buildMemoryContext).toHaveBeenCalled()
		expect(formatWorkingMemoryContext).toHaveBeenCalledWith('user-1', { settings })
		expect(prompt).toContain('# Relevant Memory')
		expect(prompt).toContain('Long-term fact.')
		expect(prompt).toContain('# Working Memory')
		expect(prompt).toContain('Short-term fact.')
	})

	it('continues chat context construction when working-memory lookup fails', async () => {
		vi.mocked(formatWorkingMemoryContext).mockRejectedValueOnce(new Error('mem0 offline'))

		const prompt = await buildSystemPrompt({
			settings,
			cleanMessages: [{ role: 'user', content: 'Hello there' }],
			agent: null,
			runMode: 'balanced',
			workspace: settings.workspace,
		})

		expect(prompt).toContain('# Relevant Memory')
		expect(prompt).not.toContain('# Working Memory')
	})
})
