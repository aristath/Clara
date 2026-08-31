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
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { X509Certificate, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto"
import { CLARA_DIR } from "../core/paths"

const EDGE_DIR = join(CLARA_DIR, "edge")
const KEY_PATH = join(EDGE_DIR, "identity.key.pem")
const CERT_PATH = join(EDGE_DIR, "identity.cert.pem")
const PIPE_ROOT_PATH = join(EDGE_DIR, "pipe-root.pem")
const PIPE_LEAF_KEY_PATH = join(EDGE_DIR, "pipe-leaf.key")
const PIPE_LEAF_CERT_PATH = join(EDGE_DIR, "pipe-leaf.pem")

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

export interface PipeCert {
	leafKeyPem: string
	leafCertPem: string
	rootCertPem: string
}

/**
 * The pipe's TLS material: an Ed25519 identity CA + a P-256 leaf.
 *
 * pipe-root.pem — self-signed CA cert over the box's Ed25519 identity
 * key (the one permanent thing). pipe-leaf.key/.pem — a persisted random
 * P-256 key + a cert for it ISSUED BY THE IDENTITY KEY.
 *
 * Why the leaf is not the Ed25519 identity cert itself: Android's TLS
 * client (Conscrypt/BoringSSL) does NOT offer the `ed25519` signature
 * algorithm in the client hello's signature_algorithms, so OpenSSL cannot
 * choose a sigalg for an Ed25519 leaf and aborts the handshake with
 * ERR_SSL_NO_SUITABLE_SIGNATURE_ALGORITHM (field-verified from a Nothing
 * Phone 4a Pro — ~/.clara/edge/tls-events.log). An ECDSA P-256 leaf
 * handshakes with every client. Trust is unchanged: the phone pins the
 * Ed25519 identity pubkey (QR `pk`) and proves the leaf was issued by it
 * (leaf.verify(identityKey)) — a forged chain cannot pass.
 */
export function ensurePipeCert(): PipeCert {
	const identity = getBoxIdentity()
	mkdirSync(EDGE_DIR, { recursive: true })
	const idKeyPath = identity.keyPath
	// Root CA: self-signed Ed25519 (the identity key), 100 years.
	if (!certValidAgainstIdentity(PIPE_ROOT_PATH, idKeyPath, true)) {
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-new",
				"-key",
				idKeyPath,
				"-subj",
				"/CN=Clara Pipe Root",
				"-days",
				"36500",
				"-addext",
				"basicConstraints=critical,CA:TRUE",
				"-addext",
				"keyUsage=critical,keyCertSign,cRLSign",
				"-out",
				PIPE_ROOT_PATH,
			],
			{ stdio: "pipe" },
		)
	}
	// Leaf: a persisted random P-256 key (the leaf key is NOT in the pin —
	// only the issuing identity is — so random+persisted is safe).
	if (!existsSync(PIPE_LEAF_KEY_PATH)) {
		execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", PIPE_LEAF_KEY_PATH], {
			stdio: "pipe",
		})
		chmodSync(PIPE_LEAF_KEY_PATH, 0o600)
	}
	if (!certValidAgainstIdentity(PIPE_LEAF_CERT_PATH, idKeyPath, false)) {
		const csrPath = join(EDGE_DIR, "pipe-leaf.csr")
		const extPath = join(EDGE_DIR, "pipe-leaf-ext.cnf")
		try {
			execFileSync(
				"openssl",
				["req", "-new", "-key", PIPE_LEAF_KEY_PATH, "-out", csrPath, "-subj", "/CN=clara-pipe"],
				{
					stdio: "pipe",
				},
			)
			writeFileSync(extPath, "subjectAltName=DNS:clara-pipe\n")
			execFileSync(
				"openssl",
				[
					"x509",
					"-req",
					"-in",
					csrPath,
					"-CA",
					PIPE_ROOT_PATH,
					"-CAkey",
					idKeyPath,
					"-CAcreateserial",
					"-out",
					PIPE_LEAF_CERT_PATH,
					"-days",
					"36500",
					"-extfile",
					extPath,
				],
				{ stdio: "pipe" },
			)
		} finally {
			if (existsSync(csrPath)) unlinkSync(csrPath)
			if (existsSync(extPath)) unlinkSync(extPath)
		}
	}
	return {
		leafKeyPem: readFileSync(PIPE_LEAF_KEY_PATH, "utf8"),
		leafCertPem: readFileSync(PIPE_LEAF_CERT_PATH, "utf8"),
		rootCertPem: readFileSync(PIPE_ROOT_PATH, "utf8"),
	}
}

/** True if the cert exists, verifies against the identity key, and has the expected role. */
function certValidAgainstIdentity(certPath: string, idKeyPath: string, isRoot: boolean): boolean {
	if (!existsSync(certPath)) return false
	try {
		const cert = new X509Certificate(readFileSync(certPath, "utf8"))
		// verify() takes a PUBLIC key — derive it from the identity's private key.
		const identityPub = createPublicKey(createPrivateKey(readFileSync(idKeyPath)))
		if (!cert.verify(identityPub)) return false
		if (isRoot) {
			// The root must be the identity key itself (self-signed CA).
			const idSpki = identityPub.export({ type: "spki", format: "der" }) as Buffer
			const certSpki = cert.publicKey.export({ type: "spki", format: "der" }) as Buffer
			return cert.ca && certSpki.equals(idSpki)
		}
		return !cert.ca
	} catch {
		return false
	}
}

/**
 * The QR payload: a compact URL-style string the app parses at pairing.
 *
 * v3: carries the box identity (pk), the Tor onion (the sole transport and
 * the v3 hidden-service address Tor derived for the box; NOT derivable from
 * pk, so it must be carried here), its port, and a one-time
 * pairing token minted for the web session's user — scanning is the entire
 * pairing interaction (no PIN, no manual entry). The token is single-use +
 * 5-min TTL; the QR is only shown on an already-authenticated web screen,
 * so nothing in it leaks to strangers.
 */
export function pipeQrPayload(port: number, opts: { onion: string; token: string; expiresAt: number }): string {
	const identity = getBoxIdentity()
	const params = new URLSearchParams({
		pk: identity.publicKeyBase64,
		port: String(port),
		onion: opts.onion,
		token: opts.token,
		exp: String(opts.expiresAt),
	})
	return `clara-pipe://v3?${params.toString()}`
}

export function pipeCloudflareQrPayload(opts: {
	url: string
	user: string
	bearerToken: string
	token: string
	expiresAt: number
}): string {
	const identity = getBoxIdentity()
	const params = new URLSearchParams({
		pk: identity.publicKeyBase64,
		url: opts.url,
		user: opts.user,
		bearer: opts.bearerToken,
		token: opts.token,
		exp: String(opts.expiresAt),
	})
	return `clara-pipe://v4?${params.toString()}`
}
