import { decodeGoValues } from "../core/go-values.ts"
import { GoTransportError } from "../core/go-engine.ts"
import { workspaceQuery, workspaceRequest } from "../files/workspace-engine.ts"

interface Reply<T> {
	result: T
	syntax?: string
}
interface Before {
	key: string
	root: string
	source?: { id: string }
	offset: number
}
const writes = new Map<string, Promise<unknown>>()
function result<T>(reply: Reply<T>): T {
	decodeGoValues(reply)
	if (reply.syntax !== undefined) JSON.parse(reply.syntax)
	return reply.result
}
function request(op: string, path: string, root: string, options: Record<string, unknown>) {
	return { ...options, domain: "scratchpad", op, path: String(path ?? ""), root }
}
export function scratchpadPath(path: string, root: string): string {
	const input = request("path", path, root, {})
	try {
		return result(workspaceQuery<Reply<string>>(input))
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return result(workspaceQuery<Reply<string>>(input))
	}
}
export async function scratchpadQuery<T>(
	op: string,
	path: string,
	root: string,
	options: Record<string, unknown> = {},
): Promise<T> {
	return result(await workspaceRequest<Reply<T>>(request(op, path, root, options)))
}
/** Keep writes to the same canonical target ordered while a worker reconnects. */
export async function scratchpadWrite<T>(
	op: string,
	path: string,
	root: string,
	options: Record<string, unknown>,
): Promise<T> {
	path = String(path ?? "")
	options = { ...options }
	let parent: string | undefined
	const prepare = () =>
		scratchpadQuery<Before>("prepare", path, root, {
			mode: options.mode,
			...(parent ? { before: { root: parent } } : {}),
		})
	for (;;) {
		const initial = await prepare()
		parent ??= initial.root
		const keys = [initial.key, ...(initial.source ? [`inode:${initial.source.id}`] : [])]
		const previous = [...new Set(keys.map((key) => writes.get(key)).filter((p) => p !== undefined))]
		const current = Promise.all(previous.map((p) => p.catch(() => undefined))).then(async () => {
			const before = previous.length ? await prepare() : initial
			if (before.key !== initial.key || before.source?.id !== initial.source?.id) return { retry: true } as const
			return scratchpadQuery<T & { retry?: boolean }>(op, path, root, { ...options, before })
		})
		for (const key of keys) writes.set(key, current)
		try {
			const value = await current
			if (!value.retry) return value
		} finally {
			for (const key of keys) if (writes.get(key) === current) writes.delete(key)
		}
	}
}
