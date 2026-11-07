export class JobStorageError extends Error {}
export interface Payload {
	revision: number
	value: unknown
}
