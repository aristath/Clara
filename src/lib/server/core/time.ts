const MIN_EPOCH_SECONDS = 1_000_000_000
const MAX_EPOCH_SECONDS_EXCLUSIVE = 100_000_000_000
const MIN_EPOCH_MILLISECONDS = 1_000_000_000_000
const MAX_EPOCH_MILLISECONDS_EXCLUSIVE = 100_000_000_000_000

export function normalizeEpochTimestampMs(value: number, field = "timestamp"): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`${field} must be a finite epoch timestamp`)
	}

	const timestamp = Math.floor(value)
	if (timestamp >= MIN_EPOCH_SECONDS && timestamp < MAX_EPOCH_SECONDS_EXCLUSIVE) {
		return timestamp * 1000
	}
	if (timestamp >= MIN_EPOCH_MILLISECONDS && timestamp < MAX_EPOCH_MILLISECONDS_EXCLUSIVE) {
		return timestamp
	}
	throw new Error(`${field} must be an epoch timestamp in seconds or milliseconds`)
}
