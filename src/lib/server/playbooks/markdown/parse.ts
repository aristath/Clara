import { validatePlaybookDefinition } from "../validation"
import {
	asBoolean,
	asString,
	assertKnownKeys,
	COMMON_STEP_KEYS,
	optionalNumber,
	optionalString,
	outputType,
	parseFrontmatter,
	parseProperties,
	scheduleValue,
	stepType,
	playbookIdFromFilename,
} from "./frontmatter"
import type { FlatStep, FrontmatterValue, StepBlock, StepProps } from "./types"
import type {
	PlaybookConditionStep,
	PlaybookDefinition,
	PlaybookLoopStep,
	PlaybookStep,
	PlaybookUntilStep,
} from "$lib/types/playbook"

const STEP_OPEN_RE = /^---[ \t]+step[ \t]*$/
const BLOCK_CLOSE_RE = /^---[ \t]*$/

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
	const match = /^(`{3,}|~{3,})/.exec(line)
	if (!match) return fence
	if (!fence) return match[1]
	return match[1].startsWith(fence[0]) && match[1].length >= fence.length ? null : fence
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
				props: parseProperties(propLines, file),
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
	return value
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean)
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
	const fallback =
		optionalString(props.label, "label", file) ?? optionalString(props.type, "type", file) ?? `step-${index + 1}`
	return slug(fallback)
}

function baseStep(props: StepProps, file: string, index: number) {
	const label = optionalString(props.label, "label", file)
	return {
		id: stepId(props, file, index),
		label,
		dependsOn: stringList(props.dependsOn, "dependsOn", file),
		timeout: optionalNumber(props.timeout, "timeout", file),
		resumePolicy: optionalString(props.resumePolicy, "resumePolicy", file),
		idempotencyKey: optionalString(props.idempotencyKey, "idempotencyKey", file),
	}
}

function compactStep<T extends Record<string, unknown>>(step: T): T {
	for (const key of Object.keys(step)) {
		if (step[key] === undefined) delete step[key]
	}
	return step
}

function unfenceShellBody(body: string): string {
	const match = /^```(?:bash|sh|shell)?\r?\n([\s\S]*?)\r?\n```$/.exec(body)
	return match ? match[1] : body
}

function unfenceJsonBody(body: string): string {
	const match = /^```(?:json)?\r?\n([\s\S]*?)\r?\n```$/.exec(body)
	return match ? match[1] : body
}

function parseToolArgs(body: string, file: string, stepId: string): Record<string, unknown> | undefined {
	const raw = unfenceJsonBody(body).trim()
	if (!raw) return undefined
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		throw new Error(`Tool step "${stepId}" args must be valid JSON in ${file}: ${message}`, { cause: err })
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`Tool step "${stepId}" args must be a JSON object in ${file}`)
	}
	return parsed as Record<string, unknown>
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
			}) as PlaybookConditionStep,
		}
	}

	if (rawType === "loop") {
		assertKnownKeys(
			props,
			allowedStepKeys("stepId", "itemsFrom", "parseAs", "concurrency"),
			file,
			`step "${base.id}"`,
		)
		return {
			parent,
			branch: flatBranch,
			step: compactStep({
				...base,
				type: "loop",
				stepId: optionalString(props.stepId, "stepId", file),
				itemsFrom: optionalString(props.itemsFrom, "itemsFrom", file),
				parseAs: optionalString(props.parseAs, "parseAs", file) ?? "json-array",
				concurrency: optionalNumber(props.concurrency, "concurrency", file),
				body: [],
			}) as PlaybookLoopStep,
		}
	}

	if (rawType === "until") {
		assertKnownKeys(
			props,
			allowedStepKeys("condition", "stopStepId", "stopPath", "stopEquals", "maxIterations"),
			file,
			`step "${base.id}"`,
		)
		const condition = optionalString(props.condition, "condition", file) ?? (body.trim() ? body : undefined)
		return {
			parent,
			branch: flatBranch,
			step: compactStep({
				...base,
				type: "until",
				condition,
				stopStepId: optionalString(props.stopStepId, "stopStepId", file),
				stopPath: optionalString(props.stopPath, "stopPath", file),
				stopEquals: props.stopEquals,
				maxIterations: optionalNumber(props.maxIterations, "maxIterations", file) ?? 10,
				body: [],
			}) as PlaybookUntilStep,
		}
	}

	const inlineType = rawType ? stepType(props.type, file) : undefined
	if (inlineType) {
		if (inlineType === "shell") {
			assertKnownKeys(props, allowedStepKeys("cwd", "output", "outputType"), file, `step "${base.id}"`)
			return {
				parent,
				branch: flatBranch,
				step: compactStep({
					...base,
					type: inlineType,
					config: {
						command: unfenceShellBody(body),
						cwd: optionalString(props.cwd, "cwd", file),
						outputType: outputType(props.output ?? props.outputType, file),
					},
				}) as PlaybookStep,
			}
		}
		if (inlineType === "tool") {
			assertKnownKeys(props, allowedStepKeys("tool", "output", "outputType"), file, `step "${base.id}"`)
			return {
				parent,
				branch: flatBranch,
				step: compactStep({
					...base,
					type: inlineType,
					config: {
						tool: asString(props.tool, "tool", file),
						args: parseToolArgs(body, file, base.id),
						outputType: outputType(props.output ?? props.outputType, file),
					},
				}) as PlaybookStep,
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
			}) as PlaybookStep,
		}
	}

	throw new Error(
		`Step "${base.id}" must set type to "prompt", "magi", "shell", "tool", "condition", "loop", or "until" in ${file}`,
	)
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

function attachChild(
	parent: PlaybookStep,
	child: PlaybookStep,
	childBranch: "yes" | "no" | undefined,
	file: string,
): void {
	if (parent.type === "condition") {
		if (!childBranch)
			throw new Error(`Step "${child.id}" must set branch when parent "${parent.id}" is a condition in ${file}`)
		parent[childBranch].push(child)
		return
	}
	if (childBranch)
		throw new Error(`Step "${child.id}" sets branch but parent "${parent.id}" is not a condition in ${file}`)
	if (parent.type === "loop" || parent.type === "until") {
		parent.body.push(child)
		return
	}
	throw new Error(`Step "${child.id}" cannot use non-container parent "${parent.id}" in ${file}`)
}

function buildStepTree(blocks: StepBlock[], file: string): PlaybookStep[] {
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

	const roots: PlaybookStep[] = []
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

export function playbookMarkdownToDefinition(raw: string, file: string): PlaybookDefinition {
	const { data, body } = parseFrontmatter(raw, file)
	const id = playbookIdFromFilename(file)
	const explicitId = optionalString(data.id, "id", file)
	if (explicitId && explicitId !== id) {
		throw new Error(`Playbook id "${explicitId}" must match filename "${id}" in ${file}`)
	}
	const { description: bodyDescription, blocks } = splitStepBlocks(body, file)
	const description = optionalString(data.description, "description", file) ?? bodyDescription
	const tags = stringList(data.tags, "tags", file)
	const cwd = optionalString(data.cwd, "cwd", file)
	const statePath = optionalString(data.statePath, "statePath", file)
	const staleAfterSeconds = optionalNumber(data.staleAfterSeconds, "staleAfterSeconds", file)
	const runWhen = optionalString(data.runWhen, "runWhen", file)
	const priority = optionalNumber(data.priority, "priority", file)
	const schedulePolicy = {
		...(staleAfterSeconds !== undefined ? { staleAfterSeconds } : {}),
		...(runWhen ? { runWhen } : {}),
		...(priority !== undefined ? { priority } : {}),
	}

	return validatePlaybookDefinition({
		id,
		name: asString(data.name, "name", file).trim() || "Untitled playbook",
		description: description || undefined,
		tags,
		enabled: asBoolean(data.enabled, "enabled", file),
		schedule: scheduleValue(data.schedule, file),
		cwd,
		runAs: data.runAs,
		statePath,
		schedulePolicy: Object.keys(schedulePolicy).length > 0 ? schedulePolicy : undefined,
		steps: buildStepTree(blocks, file),
	})
}
