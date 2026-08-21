/**
 * Test-vector runner (see ../vectors/ and SPEC §9).
 *
 * Pure helpers that turn the frozen JSON vectors into executable checks. The
 * vector FILES are the cross-language contract: the Kotlin app's CI loads the
 * same JSON and asserts the same expectations with its own implementation.
 * This module stays Node-builtin-free so it could in principle run anywhere;
 * the test file loads the JSON.
 */

import { computeChangelog, type MemoryStore, type Tombstone } from "./changelog.ts"
import type { SyncCursors } from "./types.ts"

// ---------------------------------------------------------------------------
// canonical
// ---------------------------------------------------------------------------

export interface CanonicalVectorCase {
	name: string
	input: unknown
	expect: { canonical: string; sha256: string }
}

// ---------------------------------------------------------------------------
// frames
// ---------------------------------------------------------------------------

export interface FrameVectorCase {
	name: string
	/** Full frame bytes as hex (used when `chunks` is absent). */
	hex: string
	/** Alternative delivery: the same bytes split into irregular chunks (hex each). */
	chunks?: string[]
	expect: { frames: Record<string, unknown>[] } | { error: string }
}

export function hexToBytes(hex: string): Uint8Array {
	const out = new Uint8Array(hex.length / 2)
	for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
	return out
}

// ---------------------------------------------------------------------------
// sync
// ---------------------------------------------------------------------------

export interface StoreFixture {
	log: { messages?: Record<string, unknown>[]; runs?: Record<string, unknown>[] }
	state: Record<string, Record<string, unknown>[]>
	tombstones: { messages?: { id: number }[]; runs?: { id: number }[] }
}

export interface SyncVectorStep {
	cursors: SyncCursors
	batchCap: number
	expect: {
		truncated: boolean
		/** canonicalJson(entities) — the cross-language byte-for-byte pin. */
		canonical: string
		/** sha256 hex over the canonical form. */
		batchSha256: string
		[entity: string]: unknown
	}
}

export interface SyncVectorCase {
	name: string
	store: StoreFixture
	steps: SyncVectorStep[]
}

/** Build the in-memory reference store from a vector fixture. */
export function buildStore(fixture: StoreFixture): MemoryStore {
	const tomb = (list?: { id: number }[]): Tombstone[] => (list ?? []).map((t, i) => ({ seq: i + 1, id: t.id }))
	return {
		log: {
			messages: new Map((fixture.log.messages ?? []).map((r) => [r.id as number, r])),
			runs: new Map((fixture.log.runs ?? []).map((r) => [r.rowid as number, r])),
		},
		state: { ...fixture.state },
		tombstones: {
			messages: tomb(fixture.tombstones.messages),
			runs: tomb(fixture.tombstones.runs),
		},
	}
}

/** Run one vector step against the reference store (the box's semantics). */
export async function runSyncStep(store: MemoryStore, step: SyncVectorStep) {
	return computeChangelog(store, step.cursors, step.batchCap)
}
