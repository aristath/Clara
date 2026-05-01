import { describe, expect, it, vi } from 'vitest'

vi.mock('$lib/server/db', () => ({
	stmts: {
		getAsset: {
			get: vi.fn(() => ({
				id: 'asset-1',
				storage_key: 'asset-1.png',
				filename: 'flower.png',
				mime_type: 'image/png',
				size_bytes: 1,
				sha256: 'x',
				width: 1,
				height: 1,
				source: 'upload',
				created_at: 1,
			})),
		},
	},
}))

vi.mock('node:fs/promises', async () => {
	const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
	return {
		...real,
		readFile: vi.fn(async () => Buffer.from('png')),
	}
})

const { toOpenAIMessage } = await import('$lib/server/chat-messages')

describe('chat multimodal conversion', () => {
	it('includes local asset paths for image editing tools', async () => {
		const msg = await toOpenAIMessage({
			role: 'user',
			content: {
				version: 1,
				parts: [
					{ type: 'text', text: 'Make it purple' },
					{ type: 'image', assetId: 'asset-1', filename: 'flower.png', mimeType: 'image/png' },
				],
			},
		})

		expect(msg.role).toBe('user')
		expect(Array.isArray(msg.content)).toBe(true)
		const parts = msg.content as Array<{ type: string; text?: string }>
		expect(parts[0].text).toContain('local_path=')
		expect(parts[0].text).toContain('edit_image')
		expect(parts[0].text).toContain('flower.png')
		expect(parts.some((part) => part.type === 'image_url')).toBe(true)
	})
})
