import { Memory } from "mem0ai/oss"
import pg, { type ClientConfig } from "pg"
import type { ClosableMem0Runtime, Mem0Memory, PgClientLike } from "./types"

export function createMem0Memory(config: Record<string, unknown>): Mem0Memory {
	return new Memory(config) as Mem0Memory
}

export function createPgClient(config: ClientConfig): PgClientLike {
	const { Client } = pg
	return new Client(config) as PgClientLike
}

export async function closeMem0Memory(memory: Mem0Memory): Promise<void> {
	const runtime = memory as ClosableMem0Runtime
	await Promise.allSettled([
		closeMaybe(runtime._entityStore),
		closeMaybe(runtime.vectorStore),
		closeMaybe(runtime.db),
	])
}

async function closeMaybe(resource: { close?: () => unknown } | undefined): Promise<void> {
	if (typeof resource?.close !== "function") return
	await resource.close()
}
