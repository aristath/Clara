import type { EventItem } from "./model.ts"

export interface EventRecord extends EventItem {
	revision: number
	createdAt: number
	updatedAt: number
}
