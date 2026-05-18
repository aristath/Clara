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
	emitRun: vi.fn(),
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
	COMPACT_SENTINEL: '__COMPACT__:',
	ERROR_SENTINEL: '__ERROR__:',
	compactConversation: mocks.compactConversation,
	estimateTokens: mocks.estimateTokens,
}))

vi.mock('./run-state', () => ({
	emitChatActivity: mocks.emitChatActivity,
	emitRun: mocks.emitRun,
	finishRun: mocks.finishRun,
	persistAssistant: mocks.persistAssistant,
}))

function fakeRun(): ChatRun {
	return {
		id: 'chat-run-1',
		sessionId: '',
		assistantMessageId: 0,
		abort: new AbortController(),
		chunks: [],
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
})
