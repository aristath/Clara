import type { PlaybookStep } from "$lib/types/playbook"

export type FrontmatterValue = string | number | boolean | null
export type Frontmatter = Record<string, FrontmatterValue>
export type StepProps = Record<string, FrontmatterValue>

export interface StepBlock {
	props: StepProps
	body: string
	index: number
}

export interface FlatStep {
	step: PlaybookStep
	parent?: string
	branch?: "yes" | "no"
}

export const PLAYBOOK_EXT = ".md"
export const PLAYBOOK_ID_RE = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/
