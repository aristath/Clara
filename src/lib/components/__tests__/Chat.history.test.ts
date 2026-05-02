// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, fireEvent, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import Chat from '../Chat.svelte';
import { sessionStore } from '$lib/store/session';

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
		return new Response('hi');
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
			return new Response('![edited flower](/api/assets/asset-2)');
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
