import type { WorkflowNode, WorkflowEdge, LoopNodeConfig } from '$lib/types/workflow'

export type LayoutItem =
	| { kind: 'node'; node: WorkflowNode }
	| { kind: 'branch'; condition: WorkflowNode; yes: LayoutItem[]; no: LayoutItem[] }
	| { kind: 'loop'; node: WorkflowNode; body: LayoutItem[] }

export function buildLayout(nodes: WorkflowNode[], edges: WorkflowEdge[]): LayoutItem[] {
	if (nodes.length === 0) return []

	const outgoing = new Map<string, { target: string; handle?: string }[]>()
	const inDegree = new Map<string, number>()
	for (const n of nodes) { outgoing.set(n.id, []); inDegree.set(n.id, 0) }
	for (const e of edges) {
		outgoing.get(e.source)?.push({ target: e.target, handle: e.sourceHandle })
		inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1)
	}

	const nodeMap = new Map(nodes.map(n => [n.id, n]))
	const topoOrder = topoSort(nodes, outgoing)
	const topoIdx = new Map(topoOrder.map((id, i) => [id, i]))

	function reachable(startId: string): Set<string> {
		const visited = new Set<string>()
		const queue = [startId]
		while (queue.length) {
			const id = queue.shift()!
			if (visited.has(id)) continue
			visited.add(id)
			for (const { target } of outgoing.get(id) ?? []) queue.push(target)
		}
		return visited
	}

	function findConvergence(a: string | undefined, b: string | undefined): string | null {
		if (!a || !b) return null
		const ra = reachable(a)
		const rb = reachable(b)
		const common = [...ra].filter(id => rb.has(id))
		if (!common.length) return null
		common.sort((x, y) => (topoIdx.get(x) ?? 0) - (topoIdx.get(y) ?? 0))
		return common[0]
	}

	function buildChain(startId: string | undefined, stopId: string | undefined, visited: Set<string>): LayoutItem[] {
		const items: LayoutItem[] = []
		let cur = startId
		while (cur && cur !== stopId && !visited.has(cur)) {
			const node = nodeMap.get(cur)
			if (!node) break
			visited.add(cur)
			const outs = outgoing.get(cur) ?? []

			if (node.type === 'condition' && outs.length >= 2) {
				const yesEdge = outs.find(o => o.handle === 'true') ?? outs[0]
				const noEdge  = outs.find(o => o.handle === 'false') ?? outs[1]
				const conv    = findConvergence(yesEdge?.target, noEdge?.target)
				const stop    = conv ?? stopId
				const yes     = buildChain(yesEdge?.target, stop, new Set(visited))
				const no      = buildChain(noEdge?.target,  stop, new Set(visited))
				items.push({ kind: 'branch', condition: node, yes, no })
				if (conv) { cur = conv } else break
			} else if (node.type === 'loop') {
				const cfg  = node.config as LoopNodeConfig
				const body = buildLayout(cfg.body?.nodes ?? [], cfg.body?.edges ?? [])
				items.push({ kind: 'loop', node, body })
				cur = outs[0]?.target
			} else {
				items.push({ kind: 'node', node })
				cur = outs[0]?.target
			}
		}
		return items
	}

	const sources = nodes.filter(n => (inDegree.get(n.id) ?? 0) === 0)
	if (sources.length === 1) return buildChain(sources[0].id, undefined, new Set())
	return sources.flatMap(s => buildChain(s.id, undefined, new Set()))
}

function topoSort(nodes: WorkflowNode[], outgoing: Map<string, { target: string }[]>): string[] {
	const inDeg = new Map(nodes.map(n => [n.id, 0]))
	for (const outs of outgoing.values())
		for (const { target } of outs)
			inDeg.set(target, (inDeg.get(target) ?? 0) + 1)
	const queue = nodes.filter(n => (inDeg.get(n.id) ?? 0) === 0).map(n => n.id)
	const result: string[] = []
	while (queue.length) {
		const id = queue.shift()!
		result.push(id)
		for (const { target } of outgoing.get(id) ?? []) {
			const d = (inDeg.get(target) ?? 1) - 1
			inDeg.set(target, d)
			if (d === 0) queue.push(target)
		}
	}
	return result
}
