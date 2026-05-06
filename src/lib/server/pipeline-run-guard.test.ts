import { describe, expect, it } from 'vitest'
import {
	acquirePipelineRun,
	getActivePipelineRun,
	listActivePipelineRuns,
	PipelineAlreadyRunningError,
} from './pipeline-run-guard'

describe('pipeline-run-guard', () => {
	it('prevents a second active run for the same pipeline', () => {
		const release = acquirePipelineRun('daily-research', {
			source: 'manual',
			runId: 'run-1',
			title: 'Daily Research',
			startedAt: 1000,
		})

		expect(getActivePipelineRun('daily-research')).toMatchObject({
			pipelineId: 'daily-research',
			source: 'manual',
			runId: 'run-1',
			startedAt: 1000,
		})
		expect(() => acquirePipelineRun('daily-research', {
			source: 'scheduled',
			runId: 'run-2',
		})).toThrow(PipelineAlreadyRunningError)

		release()
		expect(getActivePipelineRun('daily-research')).toBeNull()
	})

	it('allows different pipelines to run at the same time', () => {
		const releaseA = acquirePipelineRun('pipeline-a', { source: 'manual', runId: 'a', startedAt: 2000 })
		const releaseB = acquirePipelineRun('pipeline-b', { source: 'scheduled', runId: 'b', startedAt: 1000 })

		expect(listActivePipelineRuns().map((run) => run.pipelineId)).toEqual(['pipeline-b', 'pipeline-a'])

		releaseA()
		releaseB()
	})
})
