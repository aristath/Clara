import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatRun } from './run-state'

const mocks = vi.hoisted(() => ({
	beginAgentWork: vi.fn(),
	finishAgentWork: vi.fn(),
	interruptAutonomy: vi.fn(),
	wakeScheduler: vi.fn(),
	queueChatEmbeddingIndex: vi.fn(),
	prepareChatExecutionContext: vi.fn(),
	streamAssistantTurn: vi.fn(),
	executeToolCalls: vi.fn(),
	compactConversation: vi.fn(),
	estimateTokens: vi.fn(),
	emitChatActivity: vi.fn(),
	emitRunCompact: vi.fn(),
	emitRunError: vi.fn(),
	emitRunText: vi.fn(),
	finishRun: vi.fn(),
	persistAssistant: vi.fn(),
}))

vi.mock('../autonomy/service', () => ({
	interruptAutonomy: mocks.interruptAutonomy,
}))

vi.mock('../core/agent-busy', () => ({
	beginAgentWork: mocks.beginAgentWork,
}))

vi.mock('../scheduling/scheduler', () => ({
	wakeScheduler: mocks.wakeScheduler,
}))

vi.mock('./search', () => ({
	queueChatEmbeddingIndex: mocks.queueChatEmbeddingIndex,
}))

vi.mock('./context', () => ({
	prepareChatExecutionContext: mocks.prepareChatExecutionContext,
}))

vi.mock('./assistant-turn', () => ({
	streamAssistantTurn: mocks.streamAssistantTurn,
}))

vi.mock('./tool-execution', () => ({
	executeToolCalls: mocks.executeToolCalls,
}))

vi.mock('./compaction', () => ({
	compactConversation: mocks.compactConversation,
	estimateTokens: mocks.estimateTokens,
}))

vi.mock('./run-state', () => ({
	emitChatActivity: mocks.emitChatActivity,
	emitRunCompact: mocks.emitRunCompact,
	emitRunError: mocks.emitRunError,
	emitRunText: mocks.emitRunText,
	finishRun: mocks.finishRun,
	persistAssistant: mocks.persistAssistant,
}))

function fakeRun(): ChatRun {
	return {
		id: 'chat-run-1',
			sessionId: '',
			assistantMessageId: 0,
			abort: new AbortController(),
			streamEvents: [],
			listeners: new Set(),
		status: 'running',
		createdAt: 1000,
		updatedAt: 1000,
		persistedAt: 1000,
		persistedLength: 0,
		assistantContent: '',
	}
}

describe('chat execution', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.beginAgentWork.mockReturnValue(mocks.finishAgentWork)
		mocks.prepareChatExecutionContext.mockResolvedValue({
			settings: { defaultModel: 'model', contextSize: 0 },
			effectiveTemperature: undefined,
			cleanMessages: [],
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: '/tmp',
			systemMessages: [],
		})
		mocks.streamAssistantTurn.mockResolvedValue({
			emittedContent: 'hello',
			assistantContent: 'hello',
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [],
		})
	})

	it('interrupts autonomy before starting foreground chat work', async () => {
		const { executeChatRun } = await import('./execution')
		const run = fakeRun()

		await executeChatRun(run, {
			messages: [{ role: 'user', content: 'hello' }],
			mode: 'fast',
		})

		expect(mocks.interruptAutonomy).toHaveBeenCalledWith('User chat started')
		expect(mocks.beginAgentWork).toHaveBeenCalledWith('chat', 'chat-run-1')
		expect(mocks.interruptAutonomy.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.beginAgentWork.mock.invocationCallOrder[0],
		)
	})

	it('emits the latest user message to the activity stream', async () => {
		const { executeChatRun } = await import('./execution')
		const run = fakeRun()

		await executeChatRun(run, {
			messages: [
				{ role: 'user', content: 'old question' },
				{ role: 'assistant', content: 'old answer' },
				{
					role: 'user',
					content: {
						version: 1,
						parts: [
							{ type: 'text', text: 'what do you see?' },
							{ type: 'image', assetId: 'asset-1', mimeType: 'image/png', filename: 'screen.png' },
						],
					},
				},
			],
		})

		expect(mocks.emitChatActivity).toHaveBeenCalledWith(run, 'chat.user.message', {
			text: 'what do you see?\n[Image: screen.png]',
			messageCount: 3,
		})
		const activityTypes = mocks.emitChatActivity.mock.calls.map(([, type]) => type)
		expect(activityTypes.indexOf('chat.user.message')).toBeLessThan(activityTypes.indexOf('chat.started'))
	})

	it('streams detailed tool traces instead of a name-only marker', async () => {
		const { executeChatRun } = await import('./execution')
		const run = fakeRun()
		const toolCall = {
			id: 'tool-1',
			function: { name: 'run_shell', arguments: '{"cmd":"date"}' },
		}
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				emittedContent: '',
				assistantContent: '',
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [toolCall],
			})
			.mockResolvedValueOnce({
				emittedContent: 'done',
				assistantContent: 'done',
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockImplementationOnce(async (input) => {
			input.onTrace?.('\nTool call: `run_shell`\n')
			input.onTrace?.('\nTool result: `run_shell`\n')
			return [{ role: 'tool', tool_call_id: 'tool-1', content: 'ok' }]
		})

		await executeChatRun(run, {
			messages: [{ role: 'user', content: 'hello' }],
		})

		const chunks = mocks.emitRunText.mock.calls.map(([, chunk]) => chunk).join('')
		expect(chunks).toContain('Tool call: `run_shell`')
		expect(chunks).toContain('Tool result: `run_shell`')
		expect(chunks).not.toContain('[calling tools:')
		expect(mocks.executeToolCalls).toHaveBeenCalledWith(expect.objectContaining({
			onTrace: expect.any(Function),
		}))
	})
})
