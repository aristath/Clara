import type { FlowStep } from '$lib/types/workflow'

export type LayoutItem =
	| { kind: 'node';   step: Extract<FlowStep, { type: 'prompt' }> }
	| { kind: 'branch'; step: Extract<FlowStep, { type: 'condition' }>; yes: LayoutItem[]; no: LayoutItem[] }
	| { kind: 'loop';   step: Extract<FlowStep, { type: 'loop' }>; body: LayoutItem[] }

export function buildLayout(steps: FlowStep[]): LayoutItem[] {
	return steps.map(step => {
		if (step.type === 'prompt')    return { kind: 'node',   step }
		if (step.type === 'condition') return { kind: 'branch', step, yes: buildLayout(step.yes), no: buildLayout(step.no) }
		return                                { kind: 'loop',   step, body: buildLayout(step.body) }
	})
}
