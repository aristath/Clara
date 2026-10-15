import { randomBytes, randomUUID } from "node:crypto"
import { chmodSync, constants, closeSync, fstatSync, linkSync, lstatSync, openSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"

export interface AuthAttemptRecord {
	failures: number
	lockedUntil: number | null
	updatedAt: number
}
export type AuthAttemptState = Record<string, AuthAttemptRecord>
export interface AuthRecord {
	revision: number
	secret: string | null
	secretUpdatedAt: number | null
	attemptsUpdatedAt: number | null
	attempts: AuthAttemptState
}
export interface DeviceRecord {
	id: number
	pubkey: string
	label: string
	user: string
	token: string
	last_endpoint: string | null
	created_at: number
	last_seen: number | null
	revoked: number
}
export interface DeviceRegistry {
	revision: number
	nextId: number
	devices: DeviceRecord[]
}

const object = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value)
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const nullableTime = (value: unknown) => value === null || timestamp(value)
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT"
const clone = <T>(value: T): T => structuredClone(value)

export function parseAuthRecord(value: unknown): AuthRecord {
	if (
		!object(value) ||
		!integer(value.revision) ||
		!(value.secret === null || (typeof value.secret === "string" && value.secret.length >= 32)) ||
		!nullableTime(value.secretUpdatedAt) ||
		(value.secret === null && value.secretUpdatedAt !== null) ||
		!nullableTime(value.attemptsUpdatedAt) ||
		!object(value.attempts)
	)
		throw new Error("Invalid authentication record")
	for (const attempt of Object.values(value.attempts))
		if (
			!object(attempt) ||
			!integer(attempt.failures) ||
			!nullableTime(attempt.lockedUntil) ||
			!timestamp(attempt.updatedAt)
		)
			throw new Error("Invalid login-attempt record")
	return clone(value as unknown as AuthRecord)
}

export function parseDeviceRegistry(value: unknown): DeviceRegistry {
	if (
		!object(value) ||
		!integer(value.revision) ||
		!integer(value.nextId) ||
		value.nextId < 1 ||
		!Array.isArray(value.devices)
	)
		throw new Error("Invalid paired-device registry")
	const ids = new Set(),
		keys = new Set(),
		tokens = new Set()
	for (const device of value.devices) {
		if (
			!object(device) ||
			!integer(device.id) ||
			device.id < 1 ||
			device.id >= value.nextId ||
			!["pubkey", "label", "user", "token"].every((key) => typeof device[key] === "string") ||
			!device.pubkey ||
			!device.user ||
			!device.token ||
			!(device.last_endpoint === null || typeof device.last_endpoint === "string") ||
			!timestamp(device.created_at) ||
			!nullableTime(device.last_seen) ||
			![0, 1].includes(device.revoked as number) ||
			ids.has(device.id) ||
			keys.has(device.pubkey) ||
			tokens.has(device.token)
		)
			throw new Error("Invalid paired-device record")
		ids.add(device.id)
		keys.add(device.pubkey)
		tokens.add(device.token)
	}
	return clone(value as unknown as DeviceRegistry)
}

export function readSecurityFile<T>(path: string, parse: (value: unknown) => T): T {
	assertRealDirectory(dirname(path))
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		if (!fstatSync(fd).isFile()) throw new Error("Security records must be regular files")
		let value: unknown
		try {
			value = JSON.parse(readFileSync(fd, "utf8"))
		} catch {
			throw new Error("Unable to read valid security JSON")
		}
		return parse(value)
	} finally {
		closeSync(fd)
	}
}

export function preserveSecurityDamage(path: string, parse: (value: unknown) => unknown): void {
	assertRealDirectory(dirname(path))
	try {
		readSecurityFile(path, parse)
	} catch (error) {
		if (missing(error)) return
		const info = lstatSync(path)
		if (!info.isFile() || info.isSymbolicLink())
			throw new Error("Security records must be regular files", { cause: error })
		chmodSync(path, 0o600)
		linkSync(path, `${path}.${randomUUID()}.damaged`)
	}
}

/** Only these two security records share this persistence logic. Core is their single writer. */
export function securityInitializedPath(root: string) {
	return join(root, "shared", "security.initialized")
}

export class SecurityFiles {
	private cache = new Map<string, AuthRecord | DeviceRegistry>()
	private warned = new Set<string>()
	readonly root: string
	constructor(root: string) {
		this.root = root
	}
	path(name: "auth" | "paired-devices") {
		return join(this.root, "shared", `${name}.json`)
	}

	private initialize(): void {
		const paths = [this.path("auth"), this.path("paired-devices")]
		const guard = lstatSync(securityInitializedPath(this.root), { throwIfNoEntry: false })
		// An existing record, recovery copy, guard, or process history means this is not fresh.
		if (
			this.cache.size ||
			guard ||
			paths.some(
				(path) =>
					lstatSync(path, { throwIfNoEntry: false }) ?? lstatSync(`${path}.bak`, { throwIfNoEntry: false }),
			)
		) {
			// Retry a guard publication that failed after both initial records became visible.
			if (!guard && paths.every((path) => lstatSync(path, { throwIfNoEntry: false })))
				writeAtomicFile(securityInitializedPath(this.root), "initialized\n", true)
			return
		}
		this.save(
			"auth",
			{
				revision: 0,
				secret: randomBytes(32).toString("base64url"),
				secretUpdatedAt: Date.now(),
				attemptsUpdatedAt: null,
				attempts: {},
			},
			parseAuthRecord,
		)
		this.save("paired-devices", { revision: 0, nextId: 1, devices: [] }, parseDeviceRegistry)
		writeAtomicFile(securityInitializedPath(this.root), "initialized\n", true)
	}

	private load<T extends AuthRecord | DeviceRegistry>(
		name: "auth" | "paired-devices",
		parse: (value: unknown) => T,
	): T {
		this.initialize()
		const path = this.path(name)
		let primary: T | undefined, backup: T | undefined
		try {
			primary = readSecurityFile(path, parse)
		} catch {
			/* Recover below without replacing damaged data. */
		}
		try {
			backup = readSecurityFile(`${path}.bak`, parse)
		} catch {
			/* Primary/cache can remain available. */
		}
		const cached = this.cache.get(path) as T | undefined
		// Cold reads need both copies: a lone copy could predate an interrupted update.
		let next = primary && (backup || cached) ? primary : cached
		if (backup && next && backup.revision > next.revision) next = backup
		// A published update must never be replaced by an older on-disk replica.
		if (cached && (!next || cached.revision > next.revision)) next = cached
		if (!next)
			throw new Error(`Security state unavailable: ${name}; restore the saved record before authenticating`)
		if ((!primary || !backup) && !this.warned.has(path)) {
			console.warn(`Security record ${name} unavailable; retaining the last observed state. Files are preserved.`)
			this.warned.add(path)
		} else if (primary && backup) this.warned.delete(path)
		this.cache.set(path, clone(next))
		return clone(next)
	}

	private save<T extends AuthRecord | DeviceRegistry>(
		name: "auth" | "paired-devices",
		record: T,
		parse: (value: unknown) => T,
	): T {
		const path = this.path(name),
			next = parse(record)
		preserveSecurityDamage(path, parse)
		preserveSecurityDamage(`${path}.bak`, parse)
		let published = false
		const applied = () => {
			published = true
			this.cache.set(path, clone(next))
		}
		try {
			// Both copies hold the CURRENT state, never an older authorization snapshot.
			const text = JSON.stringify(next, null, 2) + "\n"
			writeAtomicFile(`${path}.bak`, text, false, applied)
			writeAtomicFile(path, text, false, applied)
		} catch (error) {
			if (!published) throw new Error(`Unable to save security state: ${name}`, { cause: error })
			// The update is visible. Let revocation cleanup/login accounting finish; retry the replica on the next update.
			console.warn(`Security state ${name} was applied; finishing its redundant save needs retry.`)
		}
		return clone(next)
	}

	readAuth(): AuthRecord {
		return this.load("auth", parseAuthRecord)
	}
	readDevices(): DeviceRegistry {
		return this.load("paired-devices", parseDeviceRegistry)
	}
	updateAuth(edit: (record: AuthRecord) => void): AuthRecord {
		const record = this.readAuth()
		edit(record)
		record.revision++
		return this.save("auth", record, parseAuthRecord)
	}
	updateDevices(edit: (record: DeviceRegistry) => void): DeviceRegistry {
		const record = this.readDevices(),
			previous = clone(record)
		edit(record)
		if (isDeepStrictEqual(record, previous)) return record
		record.revision++
		return this.save("paired-devices", record, parseDeviceRegistry)
	}
}

const files = new Map<string, SecurityFiles>()
export function securityFiles(root: string): SecurityFiles {
	let store = files.get(root)
	if (!store) {
		store = new SecurityFiles(root)
		files.set(root, store)
	}
	return store
}
