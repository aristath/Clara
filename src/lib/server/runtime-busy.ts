export type RuntimeWorkKind = "chat" | "pipeline"

interface RuntimeWork {
	kind: RuntimeWorkKind
	id: string
	startedAt: number
}

const activeWork = new Map<string, RuntimeWork>()

export function beginRuntimeWork(kind: RuntimeWorkKind, id: string, now = Date.now()): () => void {
	const key = `${kind}:${id}`
	activeWork.set(key, { kind, id, startedAt: now })
	let finished = false
	return () => {
		if (finished) return
		finished = true
		activeWork.delete(key)
	}
}

export function isRuntimeIdle(): boolean {
	return activeWork.size === 0
}

export function listRuntimeWork(): RuntimeWork[] {
	return [...activeWork.values()].sort((a, b) => a.startedAt - b.startedAt)
}
