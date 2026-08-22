/**
 * Torrent DHT store client (BEP5 messages + libtorrent "put"/"get"
 * extension, ed25519 signatures per the libtorrent dht_store spec).
 *
 * Discovery design (one identity, no new QR fields):
 *  - k (the store key) = the box's raw 32-byte Ed25519 public key — the same
 *    key the phone pins from the QR.
 *  - target = SHA1(pubkey) (no salt) — the phone derives it from the pinned
 *    pubkey; nobody can guess it, and only the box can put under it.
 *  - signature = ed25519 over `3:seqi<seq>e1:v<canonical-bencoded-v>`.
 *
 * The pure parts (bencode, signing buffers, message codec) are ported to the
 * Kotlin `:core`; the UDP client is Node-only.
 */

import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto"

// ---------------------------------------------------------------------------
// bencode (strict, dict keys sorted — the canonical form)
// ---------------------------------------------------------------------------

export type BValue = number | Uint8Array | BValue[] | { [key: string]: BValue }

/** Input accepted by bencode (JS strings are encoded as UTF-8). */
export type BInput = string | number | Uint8Array | BInput[] | { [key: string]: BInput }

function digits(n: number): number[] {
	return n
		.toString()
		.split("")
		.map((c) => c.charCodeAt(0))
}

export function bencode(value: BInput): Uint8Array {
	const out: number[] = []
	const write = (v: BInput): void => {
		if (typeof v === "string") {
			const b = new TextEncoder().encode(v)
			out.push(...digits(b.length), 0x3a, ...Array.from(b))
		} else if (typeof v === "number") {
			if (!Number.isInteger(v)) throw new Error("bencode: non-integer number")
			out.push(...Array.from(`i${v}e`.split(""), (c) => c.charCodeAt(0)))
		} else if (v instanceof Uint8Array) {
			out.push(...digits(v.length), 0x3a, ...Array.from(v))
		} else if (Array.isArray(v)) {
			out.push(0x6c) // 'l'
			for (const item of v) write(item)
			out.push(0x65) // 'e'
		} else {
			out.push(0x64) // 'd'
			for (const key of Object.keys(v).sort()) {
				const kb = new TextEncoder().encode(key)
				out.push(...digits(kb.length), 0x3a, ...Array.from(kb))
				write(v[key])
			}
			out.push(0x65) // 'e'
		}
	}
	write(value)
	return Uint8Array.from(out)
}

function bdecodeAt(bytes: Uint8Array, start: number): { value: BValue; pos: number } {
	let pos = start
	const read = (): BValue => {
		const c = bytes[pos]
		const ch = String.fromCharCode(c)
		if (ch === "i") {
			const end = bytes.indexOf(0x65, pos)
			if (end < 0) throw new Error("bencode: unterminated int")
			const n = Number(new TextDecoder().decode(bytes.subarray(pos + 1, end)))
			if (!Number.isInteger(n)) throw new Error("bencode: bad int")
			pos = end + 1
			return n
		}
		if (ch >= "0" && ch <= "9") {
			const colon = bytes.indexOf(0x3a, pos)
			if (colon < 0) throw new Error("bencode: bad string length")
			const len = Number(new TextDecoder().decode(bytes.subarray(pos, colon)))
			const raw = bytes.subarray(colon + 1, colon + 1 + len)
			if (raw.length < len) throw new Error("bencode: truncated string")
			pos = colon + 1 + len
			// Bencoded strings are raw bytes (binary-safe; decode to text only at the app layer)
			return Uint8Array.from(raw)
		}
		if (ch === "l") {
			pos += 1
			const arr: BValue[] = []
			while (bytes[pos] !== 0x65) arr.push(read())
			pos += 1
			return arr
		}
		if (ch === "d") {
			pos += 1
			const obj: Record<string, BValue> = {}
			while (bytes[pos] !== 0x65) {
				const keyRaw = read()
				if (!(keyRaw instanceof Uint8Array)) throw new Error("bencode: non-string dict key")
				obj[new TextDecoder().decode(keyRaw)] = read()
			}
			pos += 1
			return obj
		}
		throw new Error(`bencode: bad byte 0x${c.toString(16)}`)
	}
	const value = read()
	return { value, pos }
}

export function bdecode(bytes: Uint8Array): { value: BValue; length: number } {
	const { value, pos } = bdecodeAt(bytes, 0)
	return { value, length: pos }
}

/**
 * Top-level dict fields with their VERBATIM encoded bytes — needed for
 * signature verification (the spec requires the bencoding exactly as it
 * appeared in the message; decode+re-encode is not an identity operation).
 */
export function bdecodeTopFields(bytes: Uint8Array): Map<string, { raw: Uint8Array; value: BValue }> {
	if (bytes[0] !== 0x64) throw new Error("bencode: not a dict")
	const out = new Map<string, { raw: Uint8Array; value: BValue }>()
	let pos = 1
	while (bytes[pos] !== 0x65) {
		const colon = bytes.indexOf(0x3a, pos)
		const klen = Number(new TextDecoder().decode(bytes.subarray(pos, colon)))
		const key = new TextDecoder().decode(bytes.subarray(colon + 1, colon + 1 + klen))
		const valueStart = colon + 1 + klen
		const { value, pos: valueEnd } = bdecodeAt(bytes, valueStart)
		out.set(key, { raw: bytes.subarray(valueStart, valueEnd), value })
		pos = valueEnd
	}
	return out
}

// ---------------------------------------------------------------------------
// Identity + targets
// ---------------------------------------------------------------------------

/** libtorrent-style peer ID for an ed25519 key: "a" + SHA1(pubkey) + pubkey. */
export function dhtPeerId(pubkey: Uint8Array): Uint8Array {
	if (pubkey.length !== 32) throw new Error("dht: pubkey must be 32 bytes")
	return new Uint8Array([...Buffer.from("a"), ...createHash("sha1").update(pubkey).digest(), ...pubkey])
}

/** 20-byte Kademlia node id = SHA1(peer id). */
export function dhtNodeId(peerId: Uint8Array): Uint8Array {
	return new Uint8Array(createHash("sha1").update(peerId).digest())
}

/** Store/lookup target = SHA1(pubkey || salt) — 20 bytes. */
export function dhtTarget(pubkey: Uint8Array, salt = new Uint8Array(0)): Uint8Array {
	return new Uint8Array(
		createHash("sha1")
			.update(new Uint8Array([...pubkey, ...salt]))
			.digest(),
	)
}

/** XOR distance for Kademlia ordering. */
export function xorDistance(a: Uint8Array, b: Uint8Array): bigint {
	if (a.length !== b.length) throw new Error("dht: length mismatch")
	let d = 0n
	for (let i = 0; i < a.length; i++) d = (d << 8n) | BigInt(a[i] ^ b[i])
	return d
}

/** Closest `k` nodes to the target. */
export function closestTo<T extends { id: Uint8Array }>(target: Uint8Array, nodes: T[], k = 8): T[] {
	return [...nodes]
		.sort((x, y) => {
			const dx = xorDistance(target, x.id)
			const dy = xorDistance(target, y.id)
			return dx < dy ? -1 : dx > dy ? 1 : 0
		})
		.slice(0, k)
}

// ---------------------------------------------------------------------------
// Mutable-item signing (libtorrent dht_store §signature-verification)
// ---------------------------------------------------------------------------

/** The exact buffer signed: `3:seqi<seq>e1:v<encoded-value>` (+ optional salt). */
export function dhtSignBuffer(seq: number, encodedValue: Uint8Array, salt = new Uint8Array(0)): Uint8Array {
	const parts: number[] = []
	const pushStr = (s: string): void => {
		parts.push(...Buffer.from(s))
	}
	const pushBytes = (b: Uint8Array): void => {
		parts.push(...b)
	}
	if (salt.length > 0) {
		pushStr("4:salt")
		pushStr(salt.length.toString())
		pushStr(":")
		pushBytes(salt)
	}
	pushStr("3:seqi")
	pushStr(seq.toString())
	pushStr("e1:v")
	pushBytes(encodedValue)
	return Uint8Array.from(parts)
}

export function ed25519Sign(privateKeyPem: string, data: Uint8Array): Uint8Array {
	const key = createPrivateKey(privateKeyPem)
	return new Uint8Array(sign(null, Buffer.from(data), key))
}

export function ed25519Verify(pubkey: Uint8Array, signature: Uint8Array, data: Uint8Array): boolean {
	const key = createPublicKey({
		key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pubkey]),
		format: "der",
		type: "spki",
	})
	return verify(null, Buffer.from(data), key, Buffer.from(signature))
}

/** Build the signed put payload for an endpoint record. */
export interface DhtEndpointValue {
	/** Record schema version (1). */
	v: number
	/** Unix seconds. */
	ts: number
	/** IPv6 literal (or ""). */
	v6: string
	/** IPv4 literal (or ""). */
	v4: string
	/** Pipe TCP port. */
	port: number
	/** Punch port (or 0). */
	pp: number
}

export function endpointValueBytes(ep: DhtEndpointValue): Uint8Array {
	return bencode({ pp: ep.pp, port: ep.port, ts: ep.ts, v: ep.v, v4: ep.v4, v6: ep.v6 })
}

// ---------------------------------------------------------------------------
// Messages (classic bencode form, BEP5 + put/get extension)
// ---------------------------------------------------------------------------

export interface DhtNode {
	id: Uint8Array
	ip: string
	port: number
}

export type DhtMessage =
	| { y: "q"; t: string; q: "ping" | "get" | "put"; a: Record<string, BValue> }
	| { y: "r"; t: string; r: Record<string, BValue> }
	| { y: "e"; t: string; e: [number, string] }

export function encodePing(tx: string, nodeId: Uint8Array): Uint8Array {
	return bencode({
		y: "q",
		t: tx,
		a: { id: nodeId, q: "ping", to: nodeId },
	})
}

export function encodeGet(tx: string, nodeId: Uint8Array, target: Uint8Array): Uint8Array {
	return bencode({
		y: "q",
		t: tx,
		a: { id: nodeId, q: "get", target },
	})
}

/**
 * Classic BEP5 discovery message — universally supported (unlike the
 * `get` extension), and its `nodes`/`nodes6` response gives the k closest
 * to the target even for an unknown info-hash. We use our DHT target as the
 * info-hash so discovery converges on the right neighbourhood.
 */
export function encodeGetPeers(tx: string, nodeId: Uint8Array, target: Uint8Array): Uint8Array {
	return bencode({
		y: "q",
		t: tx,
		a: { id: nodeId, q: "get_peers", target },
	})
}

export function encodePut(
	tx: string,
	nodeId: Uint8Array,
	args: { pubkey: Uint8Array; seq: number; sig: Uint8Array; value: Uint8Array; token?: Uint8Array },
): Uint8Array {
	const a: Record<string, BInput> = {
		id: nodeId,
		k: args.pubkey,
		q: "put",
		seq: args.seq,
		sig: args.sig,
		v: args.value,
	}
	if (args.token && args.token.length > 0) a.token = args.token
	return bencode({ y: "q", t: tx, a })
}

/** Parse a raw DHT datagram. Returns null for anything unparseable. */
export function decodeDhtMessage(bytes: Uint8Array): DhtMessage | null {
	try {
		const { value, length } = bdecode(bytes)
		if (length !== bytes.length) return null
		if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Uint8Array)
			return null
		const msg = value as Record<string, BValue>
		const t = msg.t
		const y = msg.y
		if (t instanceof Uint8Array && y instanceof Uint8Array) {
			const tStr = new TextDecoder().decode(t)
			const yStr = new TextDecoder().decode(y)
			if (yStr === "q") {
				const a = msg.a
				if (typeof a !== "object" || a === null || Array.isArray(a) || a instanceof Uint8Array) return null
				const aObj = a as Record<string, BValue>
				const q = aObj.q
				if (q instanceof Uint8Array) {
					const qStr = new TextDecoder().decode(q)
					if (qStr === "ping" || qStr === "get" || qStr === "put") {
						return { y: "q", t: tStr, q: qStr, a: aObj }
					}
				}
				return null
			}
			if (yStr === "r") {
				const r = msg.r
				if (typeof r !== "object" || r === null || Array.isArray(r) || r instanceof Uint8Array) return null
				return { y: "r", t: tStr, r: r }
			}
			if (yStr === "e") {
				const e = msg.e
				if (Array.isArray(e) && typeof e[0] === "number" && e[1] instanceof Uint8Array) {
					return { y: "e", t: tStr, e: [e[0], new TextDecoder().decode(e[1])] }
				}
				return null
			}
			return null
		}
		return null
	} catch {
		return null
	}
}

/** Parse a compact `nodes`/`nodes6` field (26-byte v4 entries / 38-byte v6). */
export function parseCompactNodes(bytes: Uint8Array): DhtNode[] {
	const out: DhtNode[] = []
	if (bytes.length % 26 === 0) {
		for (let i = 0; i + 26 <= bytes.length; i += 26) {
			const b = bytes.subarray(i, i + 26)
			out.push({
				id: b.subarray(0, 20),
				ip: `${b[20]}.${b[21]}.${b[22]}.${b[23]}`,
				port: (b[24] << 8) | b[25],
			})
		}
		return out
	}
	if (bytes.length % 38 === 0) {
		for (let i = 0; i + 38 <= bytes.length; i += 38) {
			const b = bytes.subarray(i, i + 38)
			const parts: string[] = []
			for (let g = 0; g < 8; g++) parts.push(((b[g * 2] << 8) | b[g * 2 + 1]).toString(16).padStart(4, "0"))
			out.push({ id: b.subarray(0, 20), ip: parts.join(":"), port: (b[36] << 8) | b[37] })
		}
		return out
	}
	return out
}

export function hex(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("hex")
}

export { randomBytes }
