/**
 * Torrent DHT client (Node) — BEP5 + put/get extension.
 *
 * Non-participating: we only ping/get/put (no bucket persistence, no serving
 * other lookups) — the box is an announcer, the phone a reader. Discovery is
 * a fresh k-closest walk from the public bootstrap seeds every time.
 */

import dgram from "node:dgram"
import { randomBytes } from "node:crypto"
import {
	closestTo,
	dhtPeerId,
	dhtNodeId,
	dhtTarget,
	encodeGet,
	encodeGetPeers,
	encodePing,
	encodePut,
	decodeDhtMessage,
	parseCompactNodes,
	bdecodeTopFields,
	bencode,
	endpointValueBytes,
	dhtSignBuffer,
	ed25519Sign,
	ed25519Verify,
	hex,
	type DhtNode,
	type DhtEndpointValue,
} from "./dht.ts"

export interface DhtSeed {
	host: string
	port: number
}

export interface DhtClientOptions {
	/** 32-byte Ed25519 public key (the store key). */
	pubkey: Uint8Array
	/** PKCS8 PEM private key (signing puts). */
	privateKeyPem: string
	/** Public bootstrap nodes. */
	seeds: DhtSeed[]
	/** Per-message timeout. */
	timeoutMs?: number
}

export interface DhtGetResult {
	node: DhtNode
	/** Verbatim bencoded `v` (present when the node holds the target). */
	value?: Uint8Array
	seq?: number
	sig?: Uint8Array
	pubkey?: Uint8Array
	/** Write token for a subsequent put to THIS node. */
	token?: Uint8Array
	/** New nodes close to the target. */
	nodes: DhtNode[]
}

interface Pending {
	resolve: (msg: Uint8Array | null) => void
	timer: NodeJS.Timeout
}

const nodeKey = (n: DhtNode): string => `${n.ip}:${n.port}`

export class DhtClient {
	private sock = dgram.createSocket("udp4")
	private pending = new Map<string, Pending>()
	private txCounter = 0
	private closed = false
	/** Diagnostic counters (probe/debugging). */
	readonly diag = { responses: 0, errors: new Map<string, number>(), timeouts: 0 }

	readonly target: Uint8Array
	readonly nodeId: Uint8Array
	readonly peerId: Uint8Array
	readonly pubkey: Uint8Array
	private readonly privateKeyPem: string
	private readonly seeds: DhtSeed[]
	private readonly timeoutMs: number

	constructor(opts: DhtClientOptions) {
		this.pubkey = opts.pubkey
		this.privateKeyPem = opts.privateKeyPem
		this.seeds = opts.seeds
		this.timeoutMs = opts.timeoutMs ?? 4_000
		this.peerId = dhtPeerId(opts.pubkey)
		this.nodeId = dhtNodeId(this.peerId)
		this.target = dhtTarget(opts.pubkey)
		this.sock.on("message", (msg) => this.onMessage(msg))
		this.sock.on("error", () => {
			/* socket-level errors (EMULTIHOP etc.) — individual txs time out */
		})
	}

	close(): void {
		if (this.closed) return
		this.closed = true
		for (const p of this.pending.values()) clearTimeout(p.timer)
		this.pending.clear()
		this.sock.close()
	}

	private onMessage(msg: Uint8Array): void {
		const decoded = decodeDhtMessage(msg)
		if (!decoded) return
		const key = decoded.t
		if (decoded.y === "e")
			this.diag.errors.set(
				`${decoded.e[0]} ${decoded.e[1]}`,
				(this.diag.errors.get(`${decoded.e[0]} ${decoded.e[1]}`) ?? 0) + 1,
			)
		const p = this.pending.get(key)
		if (!p) return
		this.pending.delete(key)
		clearTimeout(p.timer)
		p.resolve(msg)
	}

	private nextTx(): string {
		this.txCounter += 1
		return `c${(this.txCounter % 1296).toString(36)}${randomBytes(1).toString("hex").slice(0, 2)}`
	}

	private sendTo(node: { ip: string; port: number }, payload: Uint8Array, tx: string): Promise<Uint8Array | null> {
		return new Promise((resolve) => {
			if (this.closed) return resolve(null)
			const timer = setTimeout(() => {
				this.pending.delete(tx)
				this.diag.timeouts += 1
				resolve(null)
			}, this.timeoutMs)
			this.pending.set(tx, { resolve, timer })
			try {
				this.sock.send(payload, node.port, node.ip)
			} catch {
				this.pending.delete(tx)
				clearTimeout(timer)
				resolve(null)
			}
		})
	}

	async ping(nodes: DhtNode[]): Promise<{ ok: number; total: number }> {
		const results = await Promise.all(
			nodes.map((n) => {
				const tx = this.nextTx()
				return this.sendTo(n, encodePing(tx, this.nodeId), tx).then(
					(raw) => raw !== null && decodeDhtMessage(raw)?.y === "r",
				)
			}),
		)
		return { ok: results.filter(Boolean).length, total: nodes.length }
	}

	/** A `get` toward the target at one node. */
	async getAt(node: DhtNode): Promise<DhtGetResult | null> {
		const tx = this.nextTx()
		const raw = await this.sendTo(node, encodeGet(tx, this.nodeId, this.target), tx)
		if (!raw) return null
		const decoded = decodeDhtMessage(raw)
		if (decoded?.y !== "r") return null
		const fields = responseFields(raw)
		const nodes: DhtNode[] = []
		const n4 = fields.get("nodes")?.value
		const n6 = fields.get("nodes6")?.value
		if (n4 instanceof Uint8Array) nodes.push(...parseCompactNodes(n4))
		if (n6 instanceof Uint8Array) nodes.push(...parseCompactNodes(n6))
		const out: DhtGetResult = { node: node, nodes }
		const v = fields.get("v")
		if (v) out.value = v.raw
		const seq = fields.get("seq")?.value
		if (typeof seq === "number") out.seq = seq
		const sig = fields.get("sig")?.value
		if (sig instanceof Uint8Array) out.sig = sig
		const k = fields.get("k")?.value
		if (k instanceof Uint8Array) out.pubkey = k
		const token = fields.get("token")?.value
		if (token instanceof Uint8Array) out.token = token
		return out
	}

	/** A classic `get_peers` toward the target at one node (discovery). */
	private async getPeersAt(node: DhtNode): Promise<DhtNode[] | null> {
		const tx = this.nextTx()
		const raw = await this.sendTo(node, encodeGetPeers(tx, this.nodeId, this.target), tx)
		if (!raw) return null
		const decoded = decodeDhtMessage(raw)
		if (decoded?.y !== "r") return null
		const fields = responseFields(raw)
		const nodes: DhtNode[] = []
		const n4 = fields.get("nodes")?.value
		const n6 = fields.get("nodes6")?.value
		if (n4 instanceof Uint8Array) nodes.push(...parseCompactNodes(n4))
		if (n6 instanceof Uint8Array) nodes.push(...parseCompactNodes(n6))
		return nodes
	}

	/**
	 * k-closest walk: start from the seeds, issue classic `get_peers`, harvest
	 * the `nodes`/`nodes6` from every reply, and converge on the k nodes
	 * closest to our target.
	 */
	async findClosest(k = 8, maxRounds = 4): Promise<DhtNode[]> {
		const seen = new Map<string, DhtNode>()
		const add = (n: DhtNode): void => {
			const key = nodeKey(n)
			if (!seen.has(key) && n.ip && n.port) seen.set(key, n)
		}
		for (const s of this.seeds) add({ id: new Uint8Array(20), ip: s.host, port: s.port })
		for (let round = 0; round < maxRounds; round++) {
			const batch = closestTo(this.target, [...seen.values()], k)
			const results = await Promise.all(batch.map((n) => this.getPeersAt(n)))
			let newCloser = false
			for (const r of results) {
				if (!r) continue
				for (const n of r) {
					if (!seen.has(nodeKey(n))) {
						add(n)
						newCloser = true
					}
				}
			}
			if (!newCloser) break
		}
		return closestTo(this.target, [...seen.values()], k)
	}

	/** Store our signed endpoint record on the k closest nodes (token round-trip). */
	async announce(ep: DhtEndpointValue, opts: { nodes?: DhtNode[] } = {}): Promise<{ stored: number; tried: number }> {
		const seq = Date.now()
		const value = endpointValueBytes(ep)
		const sig = ed25519Sign(this.privateKeyPem, dhtSignBuffer(seq, value))
		const nodes = opts.nodes ?? (await this.findClosest())
		let stored = 0
		await runConcurrent(nodes, async (n) => {
			const g = await this.getAt(n)
			if (g) {
				const tx = this.nextTx()
				const putMsg = encodePut(tx, this.nodeId, {
					pubkey: this.pubkey,
					seq,
					sig,
					value,
					token: g.token,
				})
				const raw = await this.sendTo(n, putMsg, tx)
				if (raw) {
					const d = decodeDhtMessage(raw)
					if (d?.y === "r") stored += 1
					// y === "e" counted as failed (301/302 etc.)
				}
			}
		})
		return { stored, tried: nodes.length }
	}

	/** Re-read the target from k closest nodes; verify the signature. */
	async verify(
		opts: { nodes?: DhtNode[] } = {},
	): Promise<{ verified: number; found: number; tried: number; ts?: number }> {
		const nodes = opts.nodes ?? (await this.findClosest())
		let verified = 0
		let found = 0
		let ts: number | undefined
		await runConcurrent(nodes, async (n) => {
			const g = await this.getAt(n)
			if (g?.value && g.sig && g.seq) {
				found += 1
				const ok = ed25519Verify(this.pubkey, g.sig, dhtSignBuffer(g.seq, g.value))
				if (ok) {
					verified += 1
					const fields = bdecodeTopFields(g.value)
					const t = fields.get("ts")?.value
					if (typeof t === "number") ts = t
				}
			}
		})
		return { verified, found, tried: nodes.length, ts }
	}
}

/** Fire fn at every node concurrently (for...of keeps array-callback lint clean). */
async function runConcurrent<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
	const tasks: Promise<void>[] = []
	for (const item of items) tasks.push(fn(item))
	await Promise.all(tasks)
}

function safeFields(raw: Uint8Array): Map<string, { raw: Uint8Array; value: unknown }> {
	try {
		return bdecodeTopFields(raw)
	} catch {
		return new Map<string, { raw: Uint8Array; value: unknown }>()
	}
}

/** Fields of the nested `r` dict in a response datagram (where nodes/v/token live). */
function responseFields(raw: Uint8Array): Map<string, { raw: Uint8Array; value: unknown }> {
	const top = safeFields(raw)
	const r = top.get("r")
	return r ? safeFields(r.raw) : new Map<string, { raw: Uint8Array; value: unknown }>()
}

/** Re-encode a parsed endpoint value to its canonical bytes (for comparisons). */
export function canonicalEndpointBytes(parsed: unknown): Uint8Array | null {
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || parsed instanceof Uint8Array)
		return null
	try {
		return bencode(parsed as Record<string, never>)
	} catch {
		return null
	}
}

export { hex }
