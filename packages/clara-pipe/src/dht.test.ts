import { createHash, generateKeyPairSync } from "node:crypto"
import { describe, expect, it } from "vitest"
import {
	bencode,
	bdecode,
	dhtPeerId,
	dhtNodeId,
	dhtTarget,
	dhtSignBuffer,
	ed25519Verify,
	encodeGet,
	encodePut,
	encodePing,
	decodeDhtMessage,
	parseCompactNodes,
	closestTo,
	hex,
} from "./dht.ts"

// The libtorrent dht_store spec's test keypair (hex in the spec).
const SPEC_PUB = Uint8Array.from(Buffer.from("77ff84905a91936367c01360803104f92432fcd904a43511876df5cdf3e7e548", "hex"))

// NOTE on the spec's "private key" (64 bytes): libtorrent's ed25519 stores
// h = SHA512(seed) — clamped first 32 bytes + nonce-prefix second 32 bytes —
// not the raw seed. Standard RFC 8032 (Node/OpenSSL) is bit-compatible: the
// box identity is a standard 32-byte seed, so Node signatures verify on
// libtorrent nodes and vice versa. We therefore pin the spec vectors by
// VERIFYING the spec's signature against its public key and our built buffer
// (a stronger interop proof: it proves our canonical sign-buffer construction
// matches what libtorrent actually signs).

describe("bencode", () => {
	it("encodes dicts with sorted keys and integers", () => {
		// d1:ai1e1:bl i1e i2e e 1:c 1:x e
		expect(hex(bencode({ a: 1, b: [1, 2], c: "x" }))).toBe("64313a61693165313a626c69316569326565313a63313a7865")
	})

	it("round-trips nested structures", () => {
		const v = { list: [1, "two", [3]], s: "héllo", n: 0 }
		const bytes = bencode(v)
		const { value, length } = bdecode(bytes)
		expect(length).toBe(bytes.length)
		const obj = value as Record<string, unknown>
		expect(obj.n).toBe(0)
		expect(new TextDecoder().decode(obj.s as Uint8Array)).toBe("héllo")
		const list = obj.list as unknown[]
		expect(list[0]).toBe(1)
		expect(new TextDecoder().decode(list[1] as Uint8Array)).toBe("two")
		expect((list[2] as unknown[])[0]).toBe(3)
	})

	it("round-trips binary strings", () => {
		const raw = Uint8Array.from([0, 1, 2, 250, 255])
		const bytes = bencode({ b: raw })
		const { value } = bdecode(bytes)
		const obj = value as Record<string, Uint8Array>
		expect(obj.b).toEqual(raw)
	})

	it("reports consumed length (trailing garbage detected by caller)", () => {
		const bytes = new Uint8Array([...bencode({ a: 1 }), 0x65])
		expect(bdecode(bytes).length).toBe(bytes.length - 1)
	})
})

describe("dht_store spec vectors (libtorrent)", () => {
	const helloWorld = bencode("Hello World!")

	it("test 1: mutable — sign buffer, target, and spec signature verifies", () => {
		const buf = dhtSignBuffer(1, helloWorld)
		expect(Buffer.from(buf).toString("utf8")).toBe("3:seqi1e1:v12:Hello World!")
		// Target = SHA1(pubkey)
		expect(hex(dhtTarget(SPEC_PUB))).toBe("4a533d47ec9c7d95b1ad75f576cffc641853b750")
		// The spec's own signature over this exact buffer verifies with the spec pubkey
		const specSig = Uint8Array.from(
			Buffer.from(
				"305ac8aeb6c9c151fa120f120ea2cfb923564e11552d06a5d856091e5e853cff" +
					"1260d3f39e4999684aa92eb73ffd136e6f4f3ecbfda0ce53a1608ecd7ae21f01",
				"hex",
			),
		)
		expect(ed25519Verify(SPEC_PUB, specSig, buf)).toBe(true)
		// A tampered buffer must fail
		const tampered = Uint8Array.from(buf)
		tampered[tampered.length - 1] ^= 0x01
		expect(ed25519Verify(SPEC_PUB, specSig, tampered)).toBe(false)
	})

	it("test 2: mutable with salt", () => {
		const salt = Buffer.from("foobar")
		const buf = dhtSignBuffer(1, helloWorld, salt)
		expect(Buffer.from(buf).toString("utf8")).toBe("4:salt6:foobar3:seqi1e1:v12:Hello World!")
		expect(hex(dhtTarget(SPEC_PUB, salt))).toBe("411eba73b6f087ca51a3795d9c8c938d365e32c1")
		const specSig = Uint8Array.from(
			Buffer.from(
				"6834284b6b24c3204eb2fea824d82f88883a3d95e8b4a21b8c0ded553d17d17d" +
					"df9a8a7104b1258f30bed3787e6cb896fca78c58f8e03b5f18f14951a87d9a08",
				"hex",
			),
		)
		expect(ed25519Verify(SPEC_PUB, specSig, buf)).toBe(true)
	})

	it("test 3: immutable target = SHA1(bencoded value)", () => {
		expect(createHash("sha1").update(Buffer.from("12:Hello World!")).digest("hex")).toBe(
			"e5f96f6f38320f0f33959cb4d3d656452117aadb",
		)
	})
})

describe("identity + ordering", () => {
	const keypair = generateKeyPairSync("ed25519")
	const pubkey = new Uint8Array((keypair.publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(12))

	it("peer id / node id / target shapes", () => {
		// peer id = "a" + SHA1(pubkey) + pubkey = 1 + 20 + 32
		expect(dhtPeerId(pubkey).length).toBe(53)
		expect(dhtNodeId(dhtPeerId(pubkey)).length).toBe(20)
		expect(dhtTarget(pubkey).length).toBe(20)
	})

	it("closestTo orders by xor distance", () => {
		const target = new Uint8Array(20).fill(0x7f)
		const mk = (label: string, b: number, i: number): { id: Uint8Array; ip: string; port: number } => {
			const id = new Uint8Array(20).fill(b)
			id[i] = i
			return { id, ip: label, port: 1 }
		}
		const near = mk("10.0.0.1", 0x7f, 0)
		const mid = mk("10.0.0.2", 0x3f, 1)
		const far = mk("10.0.0.3", 0x00, 2)
		expect(closestTo(target, [far, mid, near], 2).map((n) => n.ip)).toEqual(["10.0.0.2", "10.0.0.1"])
	})
})

describe("message codec", () => {
	const keypair = generateKeyPairSync("ed25519")
	const pubkey = new Uint8Array((keypair.publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(12))
	const nodeId = dhtNodeId(dhtPeerId(pubkey))
	const target = dhtTarget(pubkey)

	it("get request round-trips", () => {
		const msg = decodeDhtMessage(encodeGet("ab", nodeId, target))
		expect(msg?.y).toBe("q")
		if (msg?.y !== "q") throw new Error("expected q")
		expect(msg.q).toBe("get")
		expect((msg.a as { target: Uint8Array }).target).toEqual(target)
	})

	it("ping + put round-trip", () => {
		const ping = decodeDhtMessage(encodePing("tx", nodeId))
		expect(ping?.y).toBe("q")
		if (ping?.y !== "q") throw new Error("expected q")
		expect(ping.q).toBe("ping")
		const put = decodeDhtMessage(
			encodePut("tx2", nodeId, {
				pubkey,
				seq: 123,
				sig: new Uint8Array(64).fill(1),
				value: bencode({ v: 1 }),
				token: new Uint8Array([9]),
			}),
		)
		expect(put?.y).toBe("q")
		if (put?.y !== "q") throw new Error("expected q")
		expect(put.q).toBe("put")
	})

	it("parses a response with v4/v6 compact nodes", () => {
		const n4 = new Uint8Array(26)
		n4.set([1, 2, 3], 0) // partial node id
		n4[20] = 192
		n4[21] = 168
		n4[25] = 6881
		const n6 = new Uint8Array(38)
		n6[36] = 0x1a
		n6[37] = 0xe1 // 6881 = 0x1AE1
		const resp = {
			y: "r",
			t: "ab",
			r: { nodes: n4, nodes6: n6, token: new Uint8Array([1, 2]), v: bencode({ v: 1 }) },
		}
		const msg = decodeDhtMessage(bencode(resp))
		expect(msg?.y).toBe("r")
		expect(parseCompactNodes(n4)[0].ip).toBe("192.168.0.0")
		expect(parseCompactNodes(n6)[0].port).toBe(6881)
	})
})
