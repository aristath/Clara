import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { MCPClientHandle } from './mcp';
import type { MCPServerConfig } from '$lib/types/settings';

const connectMock = vi.hoisted(() => vi.fn());
const disconnectMock = vi.hoisted(() => vi.fn());

vi.mock('./mcp', async () => ({
	connectAllMCPServers: connectMock,
	disconnectAllMCPServers: disconnectMock,
	toOpenAITools: vi.fn(),
	callMCPTool: vi.fn(),
}));

import { getOrCreatePool, shutdownPool, __resetPoolForTests } from './mcp-pool';

const fakeHandles = (tag: string): MCPClientHandle[] => [
	{ name: tag, client: {} as unknown as MCPClientHandle['client'], tools: [] },
];

beforeEach(() => {
	connectMock.mockReset();
	disconnectMock.mockReset();
	disconnectMock.mockResolvedValue(undefined);
	__resetPoolForTests();
});

describe('mcp-pool', () => {
	it('connects once for the same config and returns the same handles', async () => {
		connectMock.mockResolvedValue(fakeHandles('a'));
		const cfg: MCPServerConfig[] = [{ name: 's', command: 'x', args: [] }];
		const h1 = await getOrCreatePool(cfg);
		const h2 = await getOrCreatePool(cfg);
		expect(connectMock).toHaveBeenCalledTimes(1);
		expect(h1).toBe(h2);
	});

	it('tears down old handles and reconnects when config changes', async () => {
		connectMock
			.mockResolvedValueOnce(fakeHandles('a'))
			.mockResolvedValueOnce(fakeHandles('b'));
		await getOrCreatePool([{ name: 'a', command: 'x' }]);
		await getOrCreatePool([{ name: 'b', command: 'y' }]);
		// Yield once so the deferred disconnect of the first set fires
		await new Promise((r) => setTimeout(r, 0));
		expect(connectMock).toHaveBeenCalledTimes(2);
		expect(disconnectMock).toHaveBeenCalledTimes(1);
	});

	it('shutdownPool tears down the current handles and clears state', async () => {
		connectMock.mockResolvedValue(fakeHandles('a'));
		await getOrCreatePool([{ name: 's', command: 'x' }]);
		await shutdownPool();
		expect(disconnectMock).toHaveBeenCalledTimes(1);
		// After shutdown, next call reconnects
		connectMock.mockResolvedValueOnce(fakeHandles('a'));
		await getOrCreatePool([{ name: 's', command: 'x' }]);
		expect(connectMock).toHaveBeenCalledTimes(2);
	});

	it('drops the cached pool when a handle is marked unhealthy', async () => {
		connectMock
			.mockResolvedValueOnce(fakeHandles('a'))
			.mockResolvedValueOnce(fakeHandles('b'));
		const h1 = await getOrCreatePool([{ name: 's', command: 'x' }]);
		h1[0]?.markUnhealthy?.(new Error('stuck'));
		await new Promise((r) => setTimeout(r, 0));

		const h2 = await getOrCreatePool([{ name: 's', command: 'x' }]);

		expect(connectMock).toHaveBeenCalledTimes(2);
		expect(disconnectMock).toHaveBeenCalledTimes(1);
		expect(h2[0]?.name).toBe('b');
	});

	it('treats undefined and [] as the same config', async () => {
		connectMock.mockResolvedValue([]);
		await getOrCreatePool([]);
		await getOrCreatePool(undefined as unknown as MCPServerConfig[]);
		expect(connectMock).toHaveBeenCalledTimes(1);
	});
});
