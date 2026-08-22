#!/usr/bin/env node
/**
 * DHT field study v2: how much of the LIVE public DHT supports the
 * put/get extension (BEP5 + libtorrent dht_store)?
 *
 * 1. Deep k-closest walk from ~10 public bootstrap servers (big pool).
 * 2. Ping-sweep the pool → liveness rate.
 * 3. `get`-sweep the live nodes → put/get support rate.
 * 4. If any support it: full announce + verify round-trip on those.
 *
 * Usage: node scripts/dht-study.mjs
 */

import { generateKeyPairSync } from "node:crypto"
import { promises as dns } from "node:dns"
import { DhtClient } from "../packages/clara-pipe/src/dht-client.ts"
import { dhtTarget, hex } from "../packages/clara-pipe/src/dht.ts"

const log = (msg) => console.log(msg)
const t0 = Date.now()
const ms = () => Date.now() - t0

const SEED_HOSTS = [
	"router.bittorrent.com",
	"dht.transmissionbt.com",
	"router.utorrent.com",
	"dht.aelitis.com",
	"dht.libtorrent.org",
	"dht.exprit.se",
	"dht.sorion.me",
	"dht.oneanderson.com",
	"dht.44lci.com",
	"nodes.dht.libtorrent.org",
]

const seeds = []
for (const host of SEED_HOSTS) {
	try {
		const ips = await dns.resolve4(host)
		for (const ip of ips) seeds.push({ host: ip, port: 6881 })
	} catch {
		// unresolvable → skip
	}
}
log(`seeds: ${seeds.length} endpoints`)

const keypair = generateKeyPairSync("ed25519")
const pubkey = new Uint8Array(keypair.publicKey.export({ type: "spki", format: "der" }).subarray(12))
log(`pubkey: ${Buffer.from(pubkey).toString("base64")}`)
log(`target: ${hex(dhtTarget(pubkey))}`)

const client = new DhtClient({
	pubkey,
	privateKeyPem: keypair.privateKey.export({ type: "pkcs8", format: "pem" }),
	seeds,
	timeoutMs: 4_000,
})

try {
	// 1. Deep walk — bigger pool, more rounds
	log(`\n[1] deep walk (k=64 pool, 8 rounds)`)
	const nodes = await client.findClosest(64, 8)
	const v4 = nodes.filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n.ip))
	const v6 = nodes.filter((n) => n.ip.includes(":"))
	log(`    ${nodes.length} unique nodes (${v4.length} v4, ${v6.length} v6) in ${ms()}ms`)

	// 2. Ping sweep
	log(`\n[2] ping sweep`)
	const ping = await client.ping(nodes)
	log(`    live: ${ping.ok}/${ping.total} in ${ms()}ms`)

	// 3. get sweep on live nodes (put/get extension support)
	log(`\n[3] get sweep (put/get extension probe)`)
	let extSupported = 0
	let tokens = 0
	for (const n of nodes) {
		const g = await client.getAt(n)
		if (g) {
			extSupported += 1
			if (g.token) tokens += 1
		}
	}
	log(`    put/get-supported: ${extSupported}/${nodes.length} (tokens: ${tokens}) in ${ms()}ms`)

	// 4. Full round-trip on the supporting nodes
	if (extSupported > 0) {
		const ep = { v: 1, ts: Math.floor(Date.now() / 1000), v6: "", v4: "203.0.113.9", port: 4100, pp: 0 }
		log(`\n[4] announce + verify on supporting nodes`)
		const ann = await client.announce(ep)
		await new Promise((r) => setTimeout(r, 2_000))
		const ver = await client.verify()
		log(`    stored ${ann.stored}/${ann.tried}, verified ${ver.verified} in ${ms()}ms`)
	}

	log(`\nsummary:`)
	log(`  seeds=${seeds.length} pool=${nodes.length} live=${ping.ok} ext=${extSupported}`)
	log(`  diag: timeouts=${client.diag.timeouts} errors=${JSON.stringify([...client.diag.errors])}`)
	log(`  total ${ms()}ms`)
} finally {
	client.close()
}
