import { describe, it, expect, vi, afterEach } from 'vitest';
import { callBuiltinTool, getBuiltinToolDefinitions } from './registry';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('image tools', () => {
	it('exposes generic image edit and attachment tools', () => {
		const names = getBuiltinToolDefinitions()
			.filter((tool) => tool.type === 'function')
			.map((tool) => tool.function.name);
		expect(names).toContain('edit_image');
		expect(names).toContain('attach_image');
		expect(names).toContain('read_url');
		expect(names).not.toContain('fetch_url');
		expect(names).not.toContain('list_chat_memory_review_candidates');
		expect(names).not.toContain('mark_chat_memory_reviewed');
		expect(names).toContain('scratchpad_read');
		expect(names).toContain('scratchpad_queue_claim');
		expect(names).toContain('remember_memory');
		expect(names).toContain('search_memories');
		expect(names).toContain('list_memories');
		expect(names).toContain('query_memory_ids');
		expect(names).toContain('update_memory');
		expect(names).toContain('delete_memory');
		expect(names).toContain('list_tasks');
		expect(names).toContain('run_task');
		expect(names).not.toContain('remember_working_memory');
		expect(names).not.toContain('resolve_memory');
		expect(names).not.toContain('recolor_image');
		expect(names).toContain('avatar_list_expressions');
		expect(names).toContain('avatar_set_expression');
		expect(names).toContain('display_surface');
	});

	it('exposes read_url as the only built-in URL reader', () => {
		const byName = new Map(getBuiltinToolDefinitions()
			.filter((tool) => tool.type === 'function')
			.map((tool) => [tool.function.name, tool.function.description ?? '']));

		expect(byName.get('read_url')).toBeTruthy();
	});
});

describe('contextual tools', () => {
	it('exposes load_skill when skills are available', () => {
		const withoutContext = getBuiltinToolDefinitions()
			.filter((tool) => tool.type === 'function')
			.map((tool) => tool.function.name);
		expect(withoutContext).not.toContain('load_skill');

		const withContext = getBuiltinToolDefinitions({
			skills: [{ name: 'manage-skills', description: 'Manage skills.', content: 'Skill body.' }],
		})
			.filter((tool) => tool.type === 'function')
			.map((tool) => tool.function.name);
		expect(withContext).toContain('load_skill');
	});

	it('loads skill content by name', async () => {
		const out = await callBuiltinTool('load_skill', {
			name: 'manage-skills',
		}, {
			skills: [{ name: 'manage-skills', description: 'Manage skills.', content: 'Skill body.' }],
		});

		expect(out).toContain('# Skill: manage-skills');
		expect(out).toContain('Skill body.');
	});

	it('does not expose enqueue_task as an LLM tool', () => {
		const names = getBuiltinToolDefinitions({
			agentRunner: async () => '',
			skills: [{ name: 'manage-skills', description: 'Manage skills.', content: 'Skill body.' }],
		})
			.filter((tool) => tool.type === 'function')
			.map((tool) => tool.function.name);
		expect(names).not.toContain('enqueue_task');
		expect(names).toContain('run_task');
	});
});
