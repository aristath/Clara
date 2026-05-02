import { describe, expect, it } from 'vitest';
import { listSkills, loadSkill } from './skills';

describe('skills', () => {
	it('includes stable content versions', async () => {
		const skills = await listSkills();
		for (const skill of skills) {
			expect(skill.version).toMatch(/^[a-f0-9]{12}$/);
		}
	});

	it('teaches chat how to consult MAGI with the correct agent id', async () => {
		const skill = await loadSkill('consult-magi');
		expect(skill?.description).toContain('MAGI');
		expect(skill?.content).toContain('spawn_agent');
		expect(skill?.content).toContain('"agent": "magi"');
	});
});
