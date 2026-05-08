import pg, { type ClientConfig } from "pg"
import type { PgClientLike } from "./types"

export function createPgClient(config: ClientConfig): PgClientLike {
	const { Client } = pg
	return new Client(config) as PgClientLike
}
