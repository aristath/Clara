import type { FlowStep } from '$lib/types/workflow'

/**
 * A single row in the vertical-table workflow view. Each row corresponds to
 * either a real step (selectable, editable) or a structural pseudo-row (a
 * `YES` / `NO` branch label under a condition — purely visual).
 *
 * `prefix` is the box-drawing connector string that goes in front of the
 * step's id to render the tree shape. Top-level rows have an empty prefix;
 * nested rows use ` `, `│   `, `├─ `, `└─ ` pieces composed from ancestor
 * "is-last" flags. Multiple consecutive spaces collapse to one in the DOM
 * without `white-space: pre`, which is the tight indent we want.
 */
export type WorkflowRow =
	| { kind: 'step';   depth: number; prefix: string; step: FlowStep }
	| { kind: 'branch'; depth: number; prefix: string; label: 'YES' | 'NO'; parentId: string }

function makePrefix(ancestorsLast: boolean[], isLast: boolean): string {
	if (ancestorsLast.length === 0) return ''
	let s = ''
	// Skip the depth-0 ancestor (top-level steps render flush-left, with no
	// prefix), then for every deeper ancestor render `│   ` if its trunk
	// continues down past the current row, `    ` if it's the last child of
	// its own parent.
	for (let i = 1; i < ancestorsLast.length; i++) {
		s += ancestorsLast[i] ? '    ' : '│   '
	}
	s += isLast ? '└─ ' : '├─ '
	return s
}

function pushRows(
	steps: FlowStep[],
	depth: number,
	ancestorsLast: boolean[],
	out: WorkflowRow[],
): void {
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i]
		const isLast = i === steps.length - 1
		out.push({
			kind: 'step',
			depth,
			prefix: makePrefix(ancestorsLast, isLast),
			step,
		})

		const childAncestors = [...ancestorsLast, isLast]

		if (step.type === 'condition') {
			// The NO label row always renders (even when its body is empty),
			// so YES is never the last child of the condition — its connector
			// is always `├─` and its descendants always carry an ancestor
			// `isLast=false` (their column shows a continuing `│` trunk).
			out.push({
				kind: 'branch',
				depth: depth + 1,
				prefix: makePrefix(childAncestors, false),
				label: 'YES',
				parentId: step.id,
			})
			pushRows(step.yes, depth + 2, [...childAncestors, false], out)

			// NO branch is always last under the condition.
			out.push({
				kind: 'branch',
				depth: depth + 1,
				prefix: makePrefix(childAncestors, true),
				label: 'NO',
				parentId: step.id,
			})
			pushRows(step.no, depth + 2, [...childAncestors, true], out)
		} else if (step.type === 'loop' || step.type === 'until') {
			// Body indents directly under the loop/until — no `body` label.
			pushRows(step.body, depth + 1, childAncestors, out)
		}
	}
}

export function buildRows(steps: FlowStep[]): WorkflowRow[] {
	const rows: WorkflowRow[] = []
	pushRows(steps, 0, [], rows)
	return rows
}
