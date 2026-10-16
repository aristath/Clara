import { createHash, randomUUID } from "node:crypto"
import { currentUserId } from "../core/users"

/** Stable operation input, never mutable memory wording. */
export function memoryId(operationId: string = randomUUID()): string {
	return createHash("sha256").update(`clara-memory-v1\0${currentUserId()}\0${operationId}`).digest("hex")
}
