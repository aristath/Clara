// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import { tick } from 'svelte';
import WorkflowBuilder from '../WorkflowBuilder.svelte';
import type { Workflow } from '$lib/types/workflow';

function workflowWithUntil(): Workflow {
	return {
		id: 'w',
		name: 'W',
		schedule: null,
		enabled: false,
		steps: [
			{
				type: 'until',
				id: 'review-loop',
				label: 'Review',
				config: { condition: 'Did MAGI approve?', maxIterations: 7 },
				body: [],
			},
		],
	};
}

function emptyWorkflow(): Workflow {
	return { id: 'w', name: 'W', schedule: null, enabled: false, steps: [] };
}

describe('WorkflowBuilder — until step UI', () => {
	it('toolbar exposes a + until button while editing', async () => {
		const { getAllByText } = render(WorkflowBuilder, {
			props: { workflow: emptyWorkflow(), onsave: vi.fn(), ondelete: vi.fn() },
		});
		await fireEvent.click(getAllByText('edit')[0]);
		await tick();
		expect(getAllByText('+ until').length).toBeGreaterThan(0);
	});

	it('edit panel exposes condition + maxIterations for an until step', async () => {
		const { getAllByText, getByDisplayValue, container } = render(WorkflowBuilder, {
			props: { workflow: workflowWithUntil(), onsave: vi.fn(), ondelete: vi.fn() },
		});
		await fireEvent.click(getAllByText('edit')[0]);
		await tick();

		// Click the row containing the until step's id
		const idCell = container.querySelector('.row.step .cell-id') as HTMLElement;
		expect(idCell).toBeTruthy();
		expect(idCell.textContent).toContain('review-loop');
		await fireEvent.click(idCell);
		await tick();

		expect(container.textContent).toContain('[until]');
		expect(getByDisplayValue('Did MAGI approve?')).toBeTruthy();
		expect(getByDisplayValue('7')).toBeTruthy();
	});
});
