#!/usr/bin/env node
/**
 * Live DHT de-risk probe: store + re-read a signed endpoint record on the
 * public torrent DHT using the @clara/pipe DHT module (BEP5 + put/get
 * extension, ed25519 signatures per the libtorrent dht_store spec).
 *
 * Uses a THROWAWAY key (never the box identity) so the real target slot
 * stays clean for the box announcer.
 *
 * Usage: node scripts/dht-probe.mjs [--verbose]
 */

import { generateKeyPairSync } from "node:crypto"
import { promises as dns } from "node:dns"
import { DhtClient } from "../packages/clara-pipe/src/dht-client.ts"
import { dhtTarget, hex } from "../packages/clara-pipe/src/dht.ts"

const verbose = process.argv.includes("--verbose")
const log = (msg) => console.log(msg)
const vlog = (msg) => verbose && console.log(`  ${msg}`)

const SEED_HOSTS = [
	"router.bittorrent.com",
	"dht.transmissionbt.com",
	"router.utorrent.com",
	"dht.aelitis.com",
	"dht.libtorrent.org",
	"dht.exprit.se",
]

async function resolveSeeds() {
	const out = []
	for (const host of SEED_HOSTS) {
		try {
			const ips = await dns.resolve4(host)
			for (const ip of ips) out.push({ host: ip, port: 6881 })
		} catch {
			out.push({ host, port: 6881 }) // fall back to hostname
		}
	}
	return out
}

const t0 = Date.now()
log("clara DHT probe — throwaway identity")

const seeds = await resolveSeeds()
log(`seeds  : ${seeds.length} resolved endpoints`)

const keypair = generateKeyPairSync("ed25519")
const pubkey = new Uint8Array(keypair.publicKey.export({ type: "spki", format: "der" }).subarray(12))
log(`pubkey : ${Buffer.from(pubkey).toString("base64")}`)
log(`target : ${hex(dhtTarget(pubkey))}`)

const client = new DhtClient({
	pubkey,
	privateKeyPem: keypair.privateKey.export({ type: "pkcs8", format: "pem" }),
	seeds,
	timeoutMs: 5_000,
})

try {
	// 1. k-closest walk from the public seeds
	log("\n[1] k-closest walk (find nodes holding this target)")
	const tWalk = Date.now()
	const nodes = await client.findClosest(8, 4)
	const v4 = nodes.filter((n) => n.ip.includes(".") && n.ip.split(".").length === 4)
	const v6 = nodes.filter((n) => n.ip.includes(":"))
	log(`    ${nodes.length} closest nodes in ${Date.now() - tWalk}ms (${v4.length} v4, ${v6.length} v6)`)
	for (const n of nodes) vlog(`    ${n.ip}:${n.port} ${hex(n.id)}`)

	if (nodes.length === 0) {
		log("    FATAL: no nodes discovered — probe aborting")
		log(
			`    diag: ${JSON.stringify({ responses: client.diag.responses, timeouts: client.diag.timeouts, errors: [...client.diag.errors] })}`,
		)
		process.exit(2)
	}

	// 2. Announce (put) our signed endpoint record
	const ep = {
		v: 1,
		ts: Math.floor(Date.now() / 1000),
		v6: "",
		v4: "203.0.113.9", // TEST-NET-3: never a real endpoint
		port: 4100,
		pp: 0,
	}
	log("\n[2] announce (put with write tokens)")
	const tAnn = Date.now()
	const ann = await client.announce(ep)
	log(`    stored on ${ann.stored}/${ann.tried} nodes in ${Date.now() - tAnn}ms`)

	// 3. Re-read + verify
	log("\n[3] re-read (get) + signature verify")
	await new Promise((r) => setTimeout(r, 2_000))
	const tVer = Date.now()
	const ver = await client.verify()
	log(`    found on ${ver.found}/${ver.tried} nodes, ${ver.verified} signature-verified in ${Date.now() - tVer}ms`)
	log(
		`    diag: responses=${client.diag.responses} timeouts=${client.diag.timeouts} errors=${JSON.stringify([...client.diag.errors])}`,
	)

	log(
		`\nresult: ${ver.verified > 0 ? "OK — DHT put/get works end-to-end" : "PARTIAL — nodes reachable but nothing stored/verified"}`,
	)
	log(`total: ${Date.now() - t0}ms`)
	process.exit(ver.verified > 0 ? 0 : 3)
} finally {
	client.close()
}
