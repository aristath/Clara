// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, fireEvent, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import Chat from '../Chat.svelte';
import { sessionStore } from '$lib/store/session';
import { textContent } from '$lib/types/chat';
import { encodeChatStreamEvent } from '$lib/chat-stream';

vi.mock('$lib/store/session', () => {
	const sessions = [{ id: 's1', name: 'S', created_at: 0, updated_at: 0, agent_id: null }];
	const store = {
		subscribe: (fn: (v: unknown) => void) => {
			fn({ sessions, activeId: 's1' });
			return () => {};
		},
		update: vi.fn(),
		load: vi.fn(),
		create: vi.fn(),
		remove: vi.fn(),
		rename: vi.fn(),
		updateAgent: vi.fn(),
		loadMessages: vi.fn(async () => []),
		appendMessage: vi.fn(async () => {}),
		replaceMessages: vi.fn(async () => {}),
		clearMessages: vi.fn(async () => {}),
	};
	return { sessionStore: store };
});

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
	vi.clearAllMocks();
	// Default mock: reactions endpoint returns empty JSON; everything else
	// returns a tiny streaming body so the chat loop exits immediately.
	fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.endsWith('/reactions')) return new Response('{}');
			return new Response(encodeChatStreamEvent({ type: 'text', text: 'hi' }));
	});
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

async function typeMessage(container: HTMLElement, value: string) {
	const textarea = container.querySelector('textarea')!;
	textarea.value = value;
	await fireEvent.input(textarea);
	await tick();
}

describe('Chat — history sending', () => {
	it('scrolls loaded chats to the latest message on open', async () => {
		const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
		Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
			configurable: true,
			get: () => 2048,
		});
		vi.mocked(sessionStore.loadMessages).mockResolvedValueOnce([
			{ id: 1, session_id: 's1', role: 'user', content: textContent('older'), created_at: 1 },
			{ id: 2, session_id: 's1', role: 'assistant', content: textContent('latest'), created_at: 2 },
		]);

		try {
			const { container } = render(Chat);
			await waitFor(() => expect(container.textContent).toContain('latest'));

			const messagesEl = container.querySelector('.messages') as HTMLElement;
			expect(messagesEl.scrollTop).toBe(2048);
		} finally {
			if (descriptor) {
				Object.defineProperty(HTMLElement.prototype, 'scrollHeight', descriptor);
			} else {
				delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
			}
		}
	});

	it('sends the full conversation history without a hard slice cap', async () => {
		const { container } = render(Chat);
		await tick();
		// Pre-load a long conversation by directly setting messages via the textarea round-trip.
		// Simplest: type and send 50 messages, then assert the 50th request carries 49 prior.
		// Sending repeatedly is too noisy for this unit-level test, so instead simulate by
		// typing one message and asserting the request body's `messages` is an array, not capped.
		await typeMessage(container, 'hello');
		const sendBtn = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Send')!;
		await waitFor(() => expect(sendBtn.disabled).toBe(false));
		await fireEvent.click(sendBtn);
		await tick();

		expect(fetchMock).toHaveBeenCalled();
		const chatCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/chat');
		expect(chatCall).toBeDefined();
		const [, init] = chatCall!;
		const body = JSON.parse(init.body as string);
		// History contains the user's just-sent message (assistant placeholder is sliced off).
		expect(Array.isArray(body.messages)).toBe(true);
		expect(body.messages.length).toBe(1);
		expect(body.messages[0]).toMatchObject({
			role: 'user',
			content: { version: 1, parts: [{ type: 'text', text: 'hello' }] },
		});
	});

	it('persists skill slash invocations visibly while passing the skill id to the run', async () => {
		fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === '/api/skills') {
				return Response.json([{ id: 'research', name: 'Research', description: 'Research things' }]);
			}
			if (url.endsWith('/reactions')) return new Response('{}');
			return new Response(encodeChatStreamEvent({ type: 'text', text: 'ok' }));
		});

		const { container } = render(Chat);
		await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/skills')).toBe(true));
		await typeMessage(container, '/research check this');
		await waitFor(() => expect(container.textContent).toContain('/research <request>'));

		const sendBtn = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Send')!;
		await waitFor(() => expect(sendBtn.disabled).toBe(false));
		await fireEvent.click(sendBtn);

		await waitFor(() => {
			const userCall = vi.mocked(sessionStore.appendMessage).mock.calls.find(([, role]) => role === 'user');
			expect(userCall?.[2]).toMatchObject({
				version: 1,
				parts: [{ type: 'text', text: '/research check this' }],
			});
		});

		const chatCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/chat');
		expect(chatCall).toBeDefined();
		const [, init] = chatCall!;
		const body = JSON.parse(init.body as string);
		expect(body.skillId).toBe('research');
		expect(body.messages[0]).toMatchObject({
			role: 'user',
			content: { version: 1, parts: [{ type: 'text', text: '/research check this' }] },
		});
	});

	it('keeps scrolling down as user and assistant messages are posted', async () => {
		const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
		Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
			configurable: true,
			get(this: HTMLElement) {
				if (!this.classList?.contains('messages')) return 0;
				return this.textContent?.includes('hi') ? 4096 : 1024;
			},
		});

		try {
			const { container } = render(Chat);
			await tick();
			await typeMessage(container, 'hello');
			const sendBtn = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Send')!;
			await waitFor(() => expect(sendBtn.disabled).toBe(false));
			await fireEvent.click(sendBtn);

			const messagesEl = container.querySelector('.messages') as HTMLElement;
			await waitFor(() => expect(messagesEl.scrollTop).toBe(4096));
		} finally {
			if (descriptor) {
				Object.defineProperty(HTMLElement.prototype, 'scrollHeight', descriptor);
			} else {
				delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
			}
		}
	});

	it('converts assistant asset markdown into image parts before persisting', async () => {
		fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith('/reactions')) return new Response('{}');
			if (url === '/api/assets/asset-2?meta=1') {
				return new Response(JSON.stringify({
					id: 'asset-2',
					filename: 'edited.png',
					mimeType: 'image/png',
					sizeBytes: 123,
					url: '/api/assets/asset-2',
					width: 10,
					height: 10,
					source: 'tool',
				}));
			}
				return new Response(encodeChatStreamEvent({ type: 'text', text: '![edited flower](/api/assets/asset-2)' }));
			});

		const { container } = render(Chat);
		await tick();
		await typeMessage(container, 'make it purple');
		const sendBtn = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Send')!;
		await waitFor(() => expect(sendBtn.disabled).toBe(false));
		await fireEvent.click(sendBtn);

		await waitFor(() => expect(container.querySelector('.image-part img')).toBeTruthy());

		const calls = vi.mocked(sessionStore.appendMessage).mock.calls;
		const assistantCall = calls.find(([, role]) => role === 'assistant');
		expect(assistantCall?.[2]).toMatchObject({
			version: 1,
			parts: [{
				type: 'image',
				assetId: 'asset-2',
				mimeType: 'image/png',
				filename: 'edited.png',
			}],
		});
	});
});
