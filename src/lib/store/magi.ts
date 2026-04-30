import { writable } from 'svelte/store'

export interface MagiOutput {
	stepId: string
	label: string
	output: string
	timestamp: string
}

export const magiStore = writable<MagiOutput | null>(null)
