import { describe, expect, it, vi } from 'vitest'
import type { Settings } from '$lib/types/settings'
import { textContent } from '$lib/types/chat'
import { buildSystemPrompt, slashSkillIdFromLatestUserMessage } from './context'
import { buildMemoryContext } from '../memory/context'
import { formatWorkingMemoryContext } from '../memory/working-memory'

vi.mock('../memory/context', () => ({
	buildMemoryContext: vi.fn(async () => '# Relevant Memory\nLong-term fact.'),
}))

vi.mock('../memory/working-memory', () => ({
	formatWorkingMemoryContext: vi.fn(async () => '# Memory\nShort-term fact.'),
}))

vi.mock('../core/identity', () => ({
	identityPaths: vi.fn(() => ({ soul: '/tmp/assistant/identity/SOUL.md', user: '/tmp/assistant/users/user-1/identity/USER.md' })),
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
	it('injects relevant memory and time-relevant memory as separate context blocks', async () => {
		const prompt = await buildSystemPrompt({
			settings,
			cleanMessages: [{ role: 'user', content: 'What is happening today?' }],
			agent: null,
			workspace: settings.workspace,
		})

		expect(buildMemoryContext).toHaveBeenCalled()
		expect(formatWorkingMemoryContext).toHaveBeenCalledWith('clara', { settings })
		expect(prompt).toContain('# Relevant Memory')
		expect(prompt).toContain('Long-term fact.')
		expect(prompt).toContain('# Memory')
		expect(prompt).toContain('Short-term fact.')
	})

	it('continues chat context construction when memory lookup fails', async () => {
		vi.mocked(formatWorkingMemoryContext).mockRejectedValueOnce(new Error('mem0 offline'))

		const prompt = await buildSystemPrompt({
			settings,
			cleanMessages: [{ role: 'user', content: 'Hello there' }],
			agent: null,
			workspace: settings.workspace,
		})

		expect(prompt).toContain('# Relevant Memory')
		expect(prompt).not.toContain('# Memory')
	})

	it('injects a forced slash-command skill into the system prompt', async () => {
		const prompt = await buildSystemPrompt({
			settings,
			cleanMessages: [{ role: 'user', content: 'Use this capability' }],
			agent: null,
			forcedSkill: {
				id: 'research',
				name: 'Research',
				description: 'Research things',
				content: 'Follow the research procedure.',
			},
			workspace: settings.workspace,
		})

		expect(prompt).toContain('## Skill: Research')
		expect(prompt).toContain('Follow the research procedure.')
	})

	it('infers a slash skill from the latest user message only', () => {
		expect(slashSkillIdFromLatestUserMessage([
			{ role: 'user', content: textContent('/research old request') },
			{ role: 'assistant', content: textContent('done') },
			{ role: 'user', content: textContent('/critic new request') },
		])).toBe('critic')

		expect(slashSkillIdFromLatestUserMessage([
			{ role: 'user', content: textContent('/research old request') },
			{ role: 'assistant', content: textContent('done') },
			{ role: 'user', content: textContent('normal follow-up') },
		])).toBeNull()

		expect(slashSkillIdFromLatestUserMessage([
			{ role: 'user', content: textContent('/clear') },
		])).toBeNull()

		expect(slashSkillIdFromLatestUserMessage([
			{ role: 'user', content: textContent('/foo.bar normal text') },
		])).toBeNull()
	})
})
