import { calculationQuery } from "../core/agenda-engine"

/** The existing tool execution host calls the single Go application owner. */
export function cookingQuery(
	operation: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	signal?.throwIfAborted()
	return calculationQuery("cooking", { operation, args }, signal)
}
