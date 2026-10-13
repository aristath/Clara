import type { TaskStep } from "$lib/types/task"

export type FrontmatterValue = string | number | boolean | null
export type Frontmatter = Record<string, FrontmatterValue>
export type StepProps = Record<string, FrontmatterValue>

export interface StepBlock {
	props: StepProps
	body: string
	index: number
}

export interface FlatStep {
	step: TaskStep
	parent?: string
	branch?: "yes" | "no"
}

export const TASK_EXT = ".md"
export const TASK_ID_RE = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/
