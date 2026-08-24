/**
 * Tor supervisor (M4 spike) — the box's Tor floor rung.
 *
 * Spawns + supervises a tor process with a v3 hidden service whose HS key IS
 * the box device key (Ed25519), so the onion address is deterministic —
 * derivable from the QR pubkey, no second identity. The hidden service maps
 * the onion's pipe port to the loopback pipe port.
 *
 * Guarantees:
 *  - restart on crash with backoff (death is the normal state)
 *  - no orphaned tor on core exit (stop() + synchronous kill on process 'exit')
 *  - ready = "Bootstrapped 100%" observed + hostname file present
 */

import { spawn, type ChildProcess } from "node:child_process"
import { createHash, createPrivateKey } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { edgeDir, getBoxIdentity } from "./identity"

const TOR_DIR = join(edgeDir(), "tor")
const HS_DIR = join(TOR_DIR, "hs")
const DATA_DIR = join(TOR_DIR, "data")
const TORRC_PATH = join(TOR_DIR, "torrc")
const DEFAULT_BACKOFF_MS = [5_000, 10_000, 30_000, 120_000]
const READY_TIMEOUT_MS = 90_000
const ONION_RE = /^[a-z0-9]{56}\.onion$/

// RFC 4648 base32, no padding, uppercase — Node's Buffer has no base32.
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
export function base32Encode(bytes: Buffer): string {
	let bits = 0
	let value = 0
	let out = ""
	for (const byte of bytes) {
		value = (value << 8) | byte
		bits += 8
		while (bits >= 5) {
			out += B32[(value >>> (bits - 5)) & 31]
			bits -= 5
		}
	}
	if (bits > 0) out += B32[(value << (5 - bits)) & 31]
	return out
}

/** Raw 32-byte Ed25519 seed from a PKCS8 private key PEM (last 32 bytes of the DER). */
export function seedFromKeyPem(pem: string): string {
	const der = createPrivateKey(pem).export({ type: "pkcs8", format: "der" }) as Buffer
	return der.subarray(der.length - 32).toString("base64")
}

/** The box identity's seed (the Tor HS key input). */
export function identitySeedBase64(): string {
	const identity = getBoxIdentity()
	return seedFromKeyPem(readFileSync(identity.keyPath, "utf8"))
}

/**
 * Tor's HS v3 secret key file content: a 66-byte seed in base32 (no
 * padding) — the standard `hs_ed25519_secret_key` format.
 *
 * The seed is DETERMINISTIC from the box identity:
 *   seed66 = identitySeed(32) || sha256("clara-pipe-v3-auth" || identitySeed)(32) || 00 00
 * tor derives the v3 ADDRESS from the first 32 bytes (a curve25519 key) and
 * the AUTH signing key from the next 32 — so the onion is a pure function
 * of the box identity: stable across containers, rebuilds, and restarts.
 *
 * (An earlier version wrote `ed25519:<base32(32 bytes)>` — NOT a valid tor
 * format. tor ignored it, generated a random key, and then the supervisor's
 * idempotent rewrite of the invalid file blocked any regeneration: the onion
 * silently died. Fixed by using the real seed format.)
 */
export function hsSecretKeyFileContent(seedBase64: string): string {
	const seed32 = Buffer.from(seedBase64, "base64")
	const authSeed = createHash("sha256").update("clara-pipe-v3-auth").update(seed32).digest()
	const seed66 = Buffer.concat([seed32, authSeed, Buffer.from([0x00, 0x00])])
	return base32Encode(seed66)
}

export function buildTorrc(pipePort: number): string {
	return [
		`DataDirectory ${DATA_DIR}`,
		"SocksPort 0",
		"ControlPort 0",
		"DNSPort 0",
		"CookieAuthentication 0",
		"SafeLogging 1",
		"Log notice stdout",
		`HiddenServiceDir ${HS_DIR}`,
		`HiddenServicePort ${pipePort} 127.0.0.1:${pipePort}`,
		"",
	].join("\n")
}

export interface TorState {
	running: boolean
	onionAddress: string | null
}

interface Supervisor {
	state: TorState
	stop(): Promise<void>
}

export interface TorSupervisorOptions {
	/** Override the tor binary (tests inject a stub). */
	torBinary?: string
	/** Backoff schedule for crash restarts (tests use short values). */
	backoffMs?: number[]
	/** Best-effort event sink (activity); never throws into the supervisor. */
	onEvent?: (type: string, payload: Record<string, unknown>) => void
}

let active: Supervisor | null = null
let currentChild: ChildProcess | null = null
let restartTimer: NodeJS.Timeout | null = null
let exitHookInstalled = false

/**
 * Kill the child's whole process group (detached: true makes it the group
 * leader) — a shebang-launched child (env → bash → …) must die as one unit,
 * otherwise SIGTERM to the wrapper leaves the real process orphaned.
 */
function killChildGroup(child: ChildProcess, signal: NodeJS.Signals): void {
	try {
		if (child.pid) process.kill(-child.pid, signal)
		else child.kill(signal)
	} catch {
		try {
			child.kill(signal)
		} catch {
			/* already dead */
		}
	}
}

function installExitHook(): void {
	if (exitHookInstalled) return
	exitHookInstalled = true
	// No orphan tor on core exit: synchronous SIGKILL as the last line of
	// defense (the service cgroup kill is the first).
	process.once("exit", () => {
		try {
			if (currentChild) killChildGroup(currentChild, "SIGKILL")
		} catch {
			/* already dead */
		}
	})
}

export function torState(): TorState {
	return active ? active.state : { running: false, onionAddress: null }
}

function readOnion(): string | null {
	try {
		const raw = readFileSync(join(HS_DIR, "hostname"), "utf8").trim()
		return ONION_RE.test(raw) ? raw : null
	} catch {
		return null
	}
}

/**
 * Start the tor supervisor (idempotent). Non-blocking: bootstrap runs in the
 * background; state + events reflect readiness.
 */
export function startTorSupervisor(pipePort: number, opts: TorSupervisorOptions = {}): TorState {
	if (active) return active.state
	const backoff = opts.backoffMs ?? DEFAULT_BACKOFF_MS
	const emit = (type: string, payload: Record<string, unknown>): void => {
		try {
			opts.onEvent?.(type, payload)
		} catch {
			/* activity is best-effort */
		}
	}

	mkdirSync(HS_DIR, { recursive: true })
	mkdirSync(DATA_DIR, { recursive: true })
	// tor refuses to start if the HS dir (which holds the secret key) is
	// group/world readable.
	chmodSync(HS_DIR, 0o700)
	writeFileSync(join(HS_DIR, "hs_ed25519_secret_key"), hsSecretKeyFileContent(identitySeedBase64()), { mode: 0o600 })
	writeFileSync(TORRC_PATH, buildTorrc(pipePort))

	const state: TorState = { running: false, onionAddress: null }
	let stopping = false
	let attempt = 0

	function scheduleRestart(): void {
		if (stopping || restartTimer) return
		const delay = backoff[Math.min(attempt, backoff.length - 1)]
		attempt += 1
		restartTimer = setTimeout(() => {
			restartTimer = null
			spawnTor()
		}, delay)
		restartTimer.unref?.()
	}

	function spawnTor(): void {
		if (stopping) return
		const child = spawn(opts.torBinary ?? "tor", ["-f", TORRC_PATH], {
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		})
		currentChild = child
		let ready = false
		const readyTimeout = setTimeout(() => {
			if (!ready) {
				emit("edge.tor.slow", { pipePort, attempt: attempt + 1 })
				killChildGroup(child, "SIGTERM")
			}
		}, READY_TIMEOUT_MS)
		readyTimeout.unref?.()

		let buf = ""
		child.stdout?.on("data", (chunk: Buffer) => {
			buf += chunk.toString("utf8")
			let idx: number
			while ((idx = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, idx)
				buf = buf.slice(idx + 1)
				if (!ready && line.includes("Bootstrapped 100% (")) {
					ready = true
					clearTimeout(readyTimeout)
					const onion = readOnion()
					attempt = 0
					state.running = true
					state.onionAddress = onion
					emit(onion ? "edge.tor.ready" : "edge.tor.no_onion", { onion, pipePort })
				}
			}
		})
		child.on("error", (err) => {
			clearTimeout(readyTimeout)
			if (currentChild === child) currentChild = null
			emit("edge.tor.failed", { error: err.message, pipePort, attempt: attempt + 1 })
			scheduleRestart()
		})
		child.on("exit", (code) => {
			clearTimeout(readyTimeout)
			if (currentChild === child) currentChild = null
			state.running = false
			if (stopping) return
			emit("edge.tor.restarting", { code, pipePort, attempt: attempt + 1 })
			scheduleRestart()
		})
	}

	const supervisor: Supervisor = {
		state,
		stop: () => {
			stopping = true
			state.running = false
			const child = currentChild
			if (!child) return Promise.resolve()
			return new Promise<void>((resolve) => {
				const killTimer = setTimeout(() => {
					killChildGroup(child, "SIGKILL")
				}, 5_000)
				killTimer.unref?.()
				child.once("exit", () => {
					clearTimeout(killTimer)
					resolve()
				})
				killChildGroup(child, "SIGTERM")
			})
		},
	}
	active = supervisor
	installExitHook()
	spawnTor()
	return state
}

export async function stopTorSupervisor(): Promise<void> {
	const sup = active
	active = null
	if (restartTimer) {
		clearTimeout(restartTimer)
		restartTimer = null
	}
	if (sup) await sup.stop()
}
