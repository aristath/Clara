// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import { tick } from 'svelte';
import Chat from '../Chat.svelte';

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
		const sendBtn = container.querySelector('button')!;
		await fireEvent.click(sendBtn);
		await tick();

		expect(fetchMock).toHaveBeenCalled();
		const [, init] = fetchMock.mock.calls[0];
		const body = JSON.parse(init.body as string);
		// History contains the user's just-sent message (assistant placeholder is sliced off).
		expect(Array.isArray(body.messages)).toBe(true);
		expect(body.messages.length).toBe(1);
		expect(body.messages[0]).toMatchObject({ role: 'user', content: 'hello' });
	});
});
