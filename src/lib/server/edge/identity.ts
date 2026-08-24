/**
 * Pipe box identity (M3) — the one permanent thing.
 *
 * Born at first boot: an Ed25519 keypair (node:crypto) whose public key is
 * the box's pipe identity. Everything derives from it: the TLS certificate
 * (self-signed, pubkey = device key — what the phone pins from the QR), the
 * DHT peer key (M5: SHA1 of the pubkey), and the Tor v3 onion address
 * (M5: the HS key IS the device key).
 *
 * Storage: `~/.clara/edge/identity.key.pem` (0600) + `identity.cert.pem`,
 * created once and reused forever. Regenerating the key would strand every
 * paired device and the phone's pinned identity — never done automatically.
 */

import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { X509Certificate, generateKeyPairSync } from "node:crypto"
import { CLARA_DIR } from "../core/paths"

const EDGE_DIR = join(CLARA_DIR, "edge")
const KEY_PATH = join(EDGE_DIR, "identity.key.pem")
const CERT_PATH = join(EDGE_DIR, "identity.cert.pem")

export interface BoxIdentity {
	/** SPKI PEM — the TLS certificate's public key (what the phone pins). */
	publicKeyPem: string
	/** Base64 of the raw 32-byte Ed25519 public key (QR + registry + DHT key input). */
	publicKeyBase64: string
	keyPath: string
	certPath: string
}

export function edgeDir(): string {
	return EDGE_DIR
}

export function identityKeyPath(): string {
	return KEY_PATH
}

export function identityCertPath(): string {
	return CERT_PATH
}

function ensureCert(keyPath: string): void {
	// One-time self-signed cert (100 years) carrying the Ed25519 device key.
	// Requires openssl on the box (present on Fedora; the edge degrades to
	// pipe-disabled with a clear error if it is ever missing).
	execFileSync(
		"openssl",
		["req", "-x509", "-new", "-key", keyPath, "-subj", "/CN=clara-pipe", "-days", "36500", "-out", CERT_PATH],
		{ stdio: "pipe" },
	)
}

let cached: BoxIdentity | null = null

/** Load the box identity, creating it (key + cert) on first boot. */
export function getBoxIdentity(): BoxIdentity {
	if (cached) return cached
	if (!existsSync(KEY_PATH)) {
		mkdirSync(dirname(KEY_PATH), { recursive: true })
		const { publicKey, privateKey } = generateKeyPairSync("ed25519")
		const keyPem = privateKey.export({ type: "pkcs8", format: "pem" })
		writeFileSync(KEY_PATH, keyPem, { mode: 0o600 })
		const pubRaw = publicKey.export({ type: "spki", format: "der" }) as Buffer
		// Raw Ed25519 pubkey = last 32 bytes of the SPKI DER encoding.
		const rawPub = pubRaw.subarray(pubRaw.length - 32).toString("base64")
		writeFileSync(join(EDGE_DIR, "identity.pub.b64"), rawPub)
		if (!existsSync(CERT_PATH)) ensureCert(KEY_PATH)
		cached = {
			publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
			publicKeyBase64: rawPub,
			keyPath: KEY_PATH,
			certPath: CERT_PATH,
		}
	} else {
		const certPem = readFileSync(CERT_PATH, "utf8")
		const pubRawFile = join(EDGE_DIR, "identity.pub.b64")
		const publicKeyBase64 = existsSync(pubRawFile) ? readFileSync(pubRawFile, "utf8") : extractPubKeyBase64(certPem)
		cached = {
			publicKeyPem: certPem,
			publicKeyBase64,
			keyPath: KEY_PATH,
			certPath: CERT_PATH,
		}
	}
	return cached
}

/** Fallback: parse the SPKI pubkey out of the PEM certificate via X509. */
function extractPubKeyBase64(certPem: string): string {
	const cert = new X509Certificate(certPem)
	// X509Certificate.publicKey is a KeyObject — export SPKI DER, take last 32 bytes.
	const spkiDer = cert.publicKey.export({ type: "spki", format: "der" }) as Buffer
	return spkiDer.subarray(spkiDer.length - 32).toString("base64")
}

/**
 * The QR payload: a compact URL-style string the app parses at pairing.
 *
 * v3: carries the box identity (pk), the LAN endpoint (host:port — a
 * convenience hint; the app dials the onion, not the LAN address), the
 * Tor onion (the global door — the v3 HS address tor derived for the
 * box; NOT derivable from pk, so it must be carried here), and a one-time
 * pairing token minted for the web session's user — scanning is the entire
 * pairing interaction (no PIN, no manual entry). The token is single-use +
 * 5-min TTL; the QR is only shown on an already-authenticated web screen,
 * so nothing in it leaks to strangers.
 */
export function pipeQrPayload(
	port: number,
	opts: { host: string; onion: string | null; token: string; expiresAt: number },
): string {
	const identity = getBoxIdentity()
	const params = new URLSearchParams({
		pk: identity.publicKeyBase64,
		host: opts.host,
		port: String(port),
		token: opts.token,
		exp: String(opts.expiresAt),
	})
	if (opts.onion) params.set("onion", opts.onion)
	return `clara-pipe://v3?${params.toString()}`
}
