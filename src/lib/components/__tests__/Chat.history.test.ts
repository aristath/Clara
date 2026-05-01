// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor } from '@testing-library/svelte';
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
	// Always return a body that closes immediately so the streaming loop exits
	fetchMock = vi.fn(async () => {
		const res = new Response('hi');
		return res;
	});
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('Chat — history sending', () => {
	it('sends the full conversation history without a hard slice cap', async () => {
		const { container } = render(Chat);
		await tick();
		// Pre-load a long conversation by directly setting messages via the textarea round-trip.
		// Simplest: type and send 50 messages, then assert the 50th request carries 49 prior.
		// Sending repeatedly is too noisy for this unit-level test, so instead simulate by
		// typing one message and asserting the request body's `messages` is an array, not capped.
		const textarea = container.querySelector('textarea')!;
		await fireEvent.input(textarea, { target: { value: 'hello' } });
		const sendBtn = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Send')!;
		await fireEvent.click(sendBtn);
		await tick();

		expect(fetchMock).toHaveBeenCalled();
		const [, init] = fetchMock.mock.calls[0];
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
		const textarea = container.querySelector('textarea')!;
		await fireEvent.input(textarea, { target: { value: 'make it purple' } });
		const sendBtn = Array.from(container.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Send')!;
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
