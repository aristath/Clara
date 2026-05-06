import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { validatePipelineDefinition } from "./task-pipeline-validation"
import type {
	PipelineConditionStep,
	PipelineDefinition,
	PipelineLoopStep,
	PipelineStep,
	PipelineTaskStep,
	PipelineUntilStep,
	TaskOutputType,
	TaskType,
} from "$lib/types/task-pipeline"

type FrontmatterValue = string | number | boolean | null
type Frontmatter = Record<string, FrontmatterValue>
type StepProps = Record<string, FrontmatterValue>

interface StepBlock {
	props: StepProps
	body: string
	index: number
}

interface FlatStep {
	step: PipelineStep
	parent?: string
	branch?: "yes" | "no"
}

const PIPELINE_EXT = ".md"
const PIPELINE_ID_RE = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/
const STEP_OPEN_RE = /^---[ \t]+step[ \t]*$/
const BLOCK_CLOSE_RE = /^---[ \t]*$/

const PIPELINE_KEYS = new Set([
	"id",
	"name",
	"description",
	"enabled",
	"schedule",
	"staleAfterSeconds",
	"stale_after_seconds",
	"runWhen",
	"run_when",
	"priority",
])

const COMMON_STEP_KEYS = new Set([
	"id",
	"label",
	"dependsOn",
	"depends",
	"timeout",
	"parent",
	"branch",
	"type",
])

function pipelineIdFromFilename(filename: string): string {
	return basename(filename, PIPELINE_EXT)
}

function parseScalar(value: string): FrontmatterValue {
	const trimmed = value.trim()
	if (!trimmed) return ""
	if (/^"|-?\d|true$|false$|null$/.test(trimmed)) {
		try {
			const parsed = JSON.parse(trimmed)
			if (
				typeof parsed === "string" ||
				typeof parsed === "number" ||
				typeof parsed === "boolean" ||
				parsed === null
			) {
				return parsed
			}
		} catch {
			// Fall back to the raw scalar below.
		}
	}
	return trimmed
}

function parseProperties(lines: string[], file: string): Frontmatter {
	const data: Frontmatter = {}
	for (const [index, line] of lines.entries()) {
		if (!line.trim()) continue
		const parts = line.match(/^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/)
		if (!parts) throw new Error(`Invalid metadata line ${index + 1} in ${file}`)
		if (Object.hasOwn(data, parts[1])) throw new Error(`Duplicate metadata key "${parts[1]}" in ${file}`)
		data[parts[1]] = parseScalar(parts[2] ?? "")
	}
	return data
}

function assertKnownKeys(
	props: Frontmatter,
	allowed: Set<string>,
	file: string,
	context: string,
	allowInputs = false,
): void {
	for (const key of Object.keys(props)) {
		if (allowInputs && key.startsWith("input.") && key.length > "input.".length) continue
		if (allowed.has(key)) continue
		throw new Error(`Unknown ${context} key "${key}" in ${file}`)
	}
}

function parseFrontmatter(raw: string, file: string): { data: Frontmatter; body: string } {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
	if (!match) throw new Error(`Pipeline markdown ${file} must start with frontmatter`)

	const data = parseProperties(match[1].split(/\r?\n/), file)
	assertKnownKeys(data, PIPELINE_KEYS, file, "pipeline metadata")

	let body = match[2]
	if (body.startsWith("\r\n")) body = body.slice(2)
	else if (body.startsWith("\n")) body = body.slice(1)
	return { data, body }
}

function asString(value: FrontmatterValue | undefined, field: string, file: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string in ${file}`)
	return value
}

function optionalString(value: FrontmatterValue | undefined, field: string, file: string): string | undefined {
	if (value === undefined || value === null || value === "") return undefined
	return asString(value, field, file)
}

function asBoolean(value: FrontmatterValue | undefined, field: string, file: string, fallback = false): boolean {
	if (value === undefined || value === null || value === "") return fallback
	if (typeof value !== "boolean") throw new Error(`${field} must be a boolean in ${file}`)
	return value
}

function optionalNumber(value: FrontmatterValue | undefined, field: string, file: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (typeof value !== "number") throw new Error(`${field} must be a number in ${file}`)
	return value
}

function scheduleValue(value: FrontmatterValue | undefined, file: string): string | null {
	if (value === undefined || value === null || value === "") return null
	return asString(value, "schedule", file)
}

function outputType(value: FrontmatterValue | undefined, file: string): TaskOutputType | undefined {
	if (value === undefined || value === null || value === "") return undefined
	const output = asString(value, "output", file)
	if (output === "text" || output === "json") return output
	throw new Error(`output must be "text" or "json" in ${file}`)
}

function taskType(value: FrontmatterValue | undefined, file: string): TaskType | undefined {
	if (value === undefined || value === null || value === "") return undefined
	const type = asString(value, "type", file)
	if (type === "prompt" || type === "magi" || type === "shell") return type
	throw new Error(`type must be "prompt", "magi", or "shell" in ${file}`)
}

function slug(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "step"
	)
}

function trimOuterBlankLines(lines: string[]): string[] {
	let start = 0
	let end = lines.length
	while (start < end && !lines[start].trim()) start++
	while (end > start && !lines[end - 1].trim()) end--
	return lines.slice(start, end)
}

function updateFence(fence: string | null, line: string): string | null {
	const match = line.match(/^(`{3,}|~{3,})/)
	if (!match) return fence
	if (!fence) return match[1]
	return match[1][0] === fence[0] && match[1].length >= fence.length ? null : fence
}

function splitStepBlocks(body: string, file: string): { description: string; blocks: StepBlock[] } {
	const lines = body.split(/\r?\n/)
	const descriptionLines: string[] = []
	const blocks: { props: StepProps; bodyLines: string[]; index: number }[] = []
	let current: { props: StepProps; bodyLines: string[]; index: number } | null = null
	let fence: string | null = null
	let i = 0

	while (i < lines.length) {
		const line = lines[i]
		if (!fence && STEP_OPEN_RE.test(line)) {
			const propLines: string[] = []
			i++
			while (i < lines.length && !BLOCK_CLOSE_RE.test(lines[i])) {
				propLines.push(lines[i])
				i++
			}
			if (i >= lines.length) throw new Error(`Unclosed step metadata block in ${file}`)
			current = {
				props: parseProperties(propLines, file) as StepProps,
				bodyLines: [],
				index: blocks.length,
			}
			blocks.push(current)
			i++
			continue
		}

		const target = current ? current.bodyLines : descriptionLines
		target.push(line)
		fence = updateFence(fence, line)
		i++
	}
	if (fence) throw new Error(`Unclosed fenced block in ${file}`)

	return {
		description: trimOuterBlankLines(descriptionLines).join("\n").trim(),
		blocks: blocks.map((block) => ({
			props: block.props,
			body: trimOuterBlankLines(block.bodyLines).join("\n"),
			index: block.index,
		})),
	}
}

function stringList(value: FrontmatterValue | undefined, field: string, file: string): string[] | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (typeof value !== "string") throw new Error(`${field} must be a comma-separated string in ${file}`)
	return value.split(",").map((item) => item.trim()).filter(Boolean)
}

function stepInputs(props: StepProps, file: string): Record<string, string> | undefined {
	const inputs: Record<string, string> = {}
	for (const [key, value] of Object.entries(props)) {
		if (!key.startsWith("input.")) continue
		inputs[key.slice("input.".length)] = asString(value, key, file)
	}
	return Object.keys(inputs).length > 0 ? inputs : undefined
}

function branch(value: FrontmatterValue | undefined, file: string): "yes" | "no" | undefined {
	const raw = optionalString(value, "branch", file)
	if (!raw) return undefined
	const normalized = raw.toLowerCase()
	if (normalized === "yes" || normalized === "no") return normalized
	throw new Error(`branch must be "yes" or "no" in ${file}`)
}

function stepId(props: StepProps, file: string, index: number): string {
	const explicit = optionalString(props.id, "id", file)
	if (explicit) return explicit
	const fallback = optionalString(props.label, "label", file)
		?? optionalString(props.task, "task", file)
		?? optionalString(props.type, "type", file)
		?? `step-${index + 1}`
	return slug(fallback)
}

function baseStep(props: StepProps, file: string, index: number) {
	const label = optionalString(props.label, "label", file)
	return {
		id: stepId(props, file, index),
		label,
		dependsOn: stringList(props.dependsOn ?? props.depends, "dependsOn", file),
		timeout: optionalNumber(props.timeout, "timeout", file),
	}
}

function compactStep<T extends Record<string, unknown>>(step: T): T {
	for (const key of Object.keys(step)) {
		if (step[key] === undefined) delete step[key]
	}
	return step
}

function unfenceShellBody(body: string): string {
	const match = body.match(/^```(?:bash|sh|shell)?\r?\n([\s\S]*?)\r?\n```$/)
	return match ? match[1] : body
}

function allowedStepKeys(...keys: string[]): Set<string> {
	return new Set([...COMMON_STEP_KEYS, ...keys])
}

function flatStepFromBlock(block: StepBlock, file: string): FlatStep {
	const { props, body, index } = block
	const rawType = optionalString(props.type, "type", file)
	const parent = optionalString(props.parent, "parent", file)
	const flatBranch = branch(props.branch, file)
	const base = baseStep(props, file, index)

	if (rawType === "condition") {
		assertKnownKeys(props, allowedStepKeys("question"), file, `step "${base.id}"`)
		return {
			parent,
			branch: flatBranch,
			step: compactStep({
				...base,
				type: "condition",
				question: optionalString(props.question, "question", file) ?? body,
				yes: [],
				no: [],
			}) as PipelineConditionStep,
		}
	}

	if (rawType === "loop") {
		assertKnownKeys(props, allowedStepKeys("stepId", "step_id", "parseAs", "parse_as", "concurrency"), file, `step "${base.id}"`)
		return {
			parent,
			branch: flatBranch,
			step: compactStep({
				...base,
				type: "loop",
				stepId: asString(props.stepId ?? props.step_id, "stepId", file),
				parseAs: optionalString(props.parseAs ?? props.parse_as, "parseAs", file) ?? "json-array",
				concurrency: optionalNumber(props.concurrency, "concurrency", file),
				body: [],
			}) as PipelineLoopStep,
		}
	}

	if (rawType === "until") {
		assertKnownKeys(props, allowedStepKeys("condition", "maxIterations", "max_iterations"), file, `step "${base.id}"`)
		return {
			parent,
			branch: flatBranch,
			step: compactStep({
				...base,
				type: "until",
				condition: optionalString(props.condition, "condition", file) ?? body,
				maxIterations: optionalNumber(props.maxIterations ?? props.max_iterations, "maxIterations", file) ?? 10,
				body: [],
			}) as PipelineUntilStep,
		}
	}

	const inlineType = rawType && rawType !== "task" ? taskType(props.type, file) : undefined
	if (inlineType) {
		if (inlineType === "shell") {
			assertKnownKeys(props, allowedStepKeys("cwd"), file, `step "${base.id}"`)
			return {
				parent,
				branch: flatBranch,
				step: compactStep({
					...base,
					type: inlineType,
					config: {
						command: unfenceShellBody(body),
						cwd: optionalString(props.cwd, "cwd", file),
					},
				}) as PipelineStep,
			}
		}
		assertKnownKeys(props, allowedStepKeys("output", "outputType"), file, `step "${base.id}"`)
		return {
			parent,
			branch: flatBranch,
			step: compactStep({
				...base,
				type: inlineType,
				config: {
					prompt: body,
					outputType: outputType(props.output ?? props.outputType, file),
				},
			}) as PipelineStep,
		}
	}

	assertKnownKeys(props, allowedStepKeys("task", "forEach", "for_each"), file, `step "${base.id}"`, true)
	return {
		parent,
		branch: flatBranch,
		step: compactStep({
			...base,
			type: rawType === "task" ? "task" : undefined,
			task: asString(props.task, "task", file),
			inputs: stepInputs(props, file),
			forEach: optionalString(props.forEach ?? props.for_each, "forEach", file),
		}) as PipelineTaskStep,
	}
}

function assertNoParentCycle(item: FlatStep, byId: Map<string, FlatStep>, file: string): void {
	const seen = new Set([item.step.id])
	let parentId = item.parent
	while (parentId) {
		if (seen.has(parentId)) throw new Error(`Parent cycle involving step "${item.step.id}" in ${file}`)
		seen.add(parentId)
		parentId = byId.get(parentId)?.parent
	}
}

function attachChild(parent: PipelineStep, child: PipelineStep, childBranch: "yes" | "no" | undefined, file: string): void {
	if (parent.type === "condition") {
		if (!childBranch) throw new Error(`Step "${child.id}" must set branch when parent "${parent.id}" is a condition in ${file}`)
		parent[childBranch].push(child)
		return
	}
	if (childBranch) throw new Error(`Step "${child.id}" sets branch but parent "${parent.id}" is not a condition in ${file}`)
	if (parent.type === "loop" || parent.type === "until") {
		parent.body.push(child)
		return
	}
	throw new Error(`Step "${child.id}" cannot use non-container parent "${parent.id}" in ${file}`)
}

function buildStepTree(blocks: StepBlock[], file: string): PipelineStep[] {
	const flat = blocks.map((block) => flatStepFromBlock(block, file))
	const byId = new Map<string, FlatStep>()
	for (const item of flat) {
		if (byId.has(item.step.id)) throw new Error(`Duplicate step id "${item.step.id}" in ${file}`)
		byId.set(item.step.id, item)
	}
	for (const item of flat) {
		if (item.parent && !byId.has(item.parent)) {
			throw new Error(`Step "${item.step.id}" references missing parent "${item.parent}" in ${file}`)
		}
		assertNoParentCycle(item, byId, file)
	}

	const roots: PipelineStep[] = []
	for (const item of flat) {
		if (!item.parent) {
			if (item.branch) throw new Error(`Top-level step "${item.step.id}" cannot set branch in ${file}`)
			roots.push(item.step)
			continue
		}
		attachChild(byId.get(item.parent)!.step, item.step, item.branch, file)
	}
	return roots
}

export function pipelineMarkdownToDefinition(raw: string, file: string): PipelineDefinition {
	const { data, body } = parseFrontmatter(raw, file)
	const id = pipelineIdFromFilename(file)
	const explicitId = optionalString(data.id, "id", file)
	if (explicitId && explicitId !== id) {
		throw new Error(`Pipeline id "${explicitId}" must match filename "${id}" in ${file}`)
	}
	const { description: bodyDescription, blocks } = splitStepBlocks(body, file)
	const description = optionalString(data.description, "description", file) ?? bodyDescription
	const staleAfterSeconds = optionalNumber(data.staleAfterSeconds ?? data.stale_after_seconds, "staleAfterSeconds", file)
	const runWhen = optionalString(data.runWhen ?? data.run_when, "runWhen", file)
	const priority = optionalNumber(data.priority, "priority", file)
	const schedulePolicy = {
		...(staleAfterSeconds !== undefined ? { staleAfterSeconds } : {}),
		...(runWhen ? { runWhen } : {}),
		...(priority !== undefined ? { priority } : {}),
	}

	return validatePipelineDefinition({
		id,
		name: asString(data.name, "name", file).trim() || "Untitled pipeline",
		description: description || undefined,
		enabled: asBoolean(data.enabled, "enabled", file),
		schedule: scheduleValue(data.schedule, file),
		schedulePolicy: Object.keys(schedulePolicy).length > 0 ? schedulePolicy : undefined,
		steps: buildStepTree(blocks, file),
	})
}

export function readPipelineMarkdownFile(file: string): PipelineDefinition {
	return pipelineMarkdownToDefinition(readFileSync(file, "utf8"), file)
}

export function readPipelineMarkdownSource(dir: string, id: string): string | null {
	const file = pipelineMarkdownPath(dir, id)
	if (!existsSync(file)) return null
	return readFileSync(file, "utf8")
}

export function readPipelineMarkdownDir(dir: string): PipelineDefinition[] {
	if (!existsSync(dir)) return []
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(PIPELINE_EXT))
		.map((entry) => entry.name)
		.sort((a, b) => a.localeCompare(b))
		.map((filename) => readPipelineMarkdownFile(join(dir, filename)))
}

function formatScalar(value: FrontmatterValue): string {
	if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value)
	return JSON.stringify(value)
}

function pipelineFrontmatter(pipeline: PipelineDefinition): Frontmatter {
	const data: Frontmatter = {
		name: pipeline.name,
		enabled: pipeline.enabled,
		schedule: pipeline.schedule,
	}
	if (pipeline.description) data.description = pipeline.description
	if (pipeline.schedulePolicy?.staleAfterSeconds !== undefined) data.staleAfterSeconds = pipeline.schedulePolicy.staleAfterSeconds
	if (pipeline.schedulePolicy?.runWhen) data.runWhen = pipeline.schedulePolicy.runWhen
	if (pipeline.schedulePolicy?.priority !== undefined) data.priority = pipeline.schedulePolicy.priority
	return data
}

function stepFrontmatter(step: PipelineStep, parent?: string, branchValue?: "yes" | "no"): StepProps {
	const props: StepProps = { id: step.id }
	if (step.label) props.label = step.label
	if (parent) props.parent = parent
	if (branchValue) props.branch = branchValue
	if (step.dependsOn?.length) props.dependsOn = step.dependsOn.join(", ")
	if (step.timeout !== undefined) props.timeout = step.timeout

	if (!step.type || step.type === "task") {
		props.task = step.task
		if (step.type === "task") props.type = "task"
		if (step.forEach) props.forEach = step.forEach
		for (const [key, value] of Object.entries(step.inputs ?? {})) {
			props[`input.${key}`] = value
		}
		return props
	}

	if (step.type === "prompt" || step.type === "magi" || step.type === "shell") {
		props.type = step.type
		if ("prompt" in step.config && step.config.outputType) props.output = step.config.outputType
		if ("command" in step.config && step.config.cwd) props.cwd = step.config.cwd
		return props
	}

	props.type = step.type
	if (step.type === "condition") {
		props.question = step.question
	} else if (step.type === "loop") {
		props.stepId = step.stepId
		props.parseAs = step.parseAs
		if (step.concurrency !== undefined) props.concurrency = step.concurrency
	} else if (step.type === "until") {
		props.condition = step.condition
		props.maxIterations = step.maxIterations
	}
	return props
}

function inlineStepBody(step: PipelineStep): string[] {
	if (step.type === "prompt" || step.type === "magi") {
		return "prompt" in step.config && step.config.prompt ? ["", step.config.prompt] : []
	}
	if (step.type === "shell") {
		return "command" in step.config && step.config.command
			? ["", "```bash", step.config.command, "```"]
			: []
	}
	return []
}

function writeStep(lines: string[], step: PipelineStep, parent?: string, branchValue?: "yes" | "no"): void {
	lines.push("", "--- step")
	for (const [key, value] of Object.entries(stepFrontmatter(step, parent, branchValue))) {
		lines.push(`${key}: ${formatScalar(value)}`)
	}
	lines.push("---", ...inlineStepBody(step))

	if (step.type === "condition") {
		for (const child of step.yes) writeStep(lines, child, step.id, "yes")
		for (const child of step.no) writeStep(lines, child, step.id, "no")
	} else if (step.type === "loop" || step.type === "until") {
		for (const child of step.body) writeStep(lines, child, step.id)
	}
}

export function pipelineToMarkdown(pipeline: PipelineDefinition): string {
	const normalized = validatePipelineDefinition(pipeline)
	const lines = [
		"---",
		...Object.entries(pipelineFrontmatter(normalized)).map(([key, value]) => `${key}: ${formatScalar(value)}`),
		"---",
	]
	for (const step of normalized.steps) writeStep(lines, step)
	return `${lines.join("\n")}\n`
}

export function pipelineMarkdownPath(dir: string, id: string): string {
	if (!PIPELINE_ID_RE.test(id)) throw new Error(`Invalid pipeline id "${id}"`)
	return join(dir, `${id}${PIPELINE_EXT}`)
}

function writeFileAtomic(file: string, content: string): void {
	const temp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`)
	try {
		writeFileSync(temp, content, "utf8")
		renameSync(temp, file)
	} catch (err) {
		try {
			if (existsSync(temp)) unlinkSync(temp)
		} catch {
			// Preserve the original write/rename failure.
		}
		throw err
	}
}

export function writePipelineMarkdownFile(dir: string, pipeline: PipelineDefinition): PipelineDefinition {
	const normalized = validatePipelineDefinition(pipeline)
	mkdirSync(dir, { recursive: true })
	writeFileAtomic(pipelineMarkdownPath(dir, normalized.id), pipelineToMarkdown(normalized))
	return normalized
}

export function writePipelineMarkdownSource(dir: string, id: string, source: string): PipelineDefinition {
	mkdirSync(dir, { recursive: true })
	const file = pipelineMarkdownPath(dir, id)
	const normalized = pipelineMarkdownToDefinition(source, file)
	writeFileAtomic(file, source.endsWith("\n") ? source : `${source}\n`)
	return normalized
}

export function deletePipelineMarkdownFile(dir: string, id: string): boolean {
	const file = pipelineMarkdownPath(dir, id)
	if (!existsSync(file)) return false
	unlinkSync(file)
	return true
}
