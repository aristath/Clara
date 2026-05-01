import { describe, expect, it } from 'vitest';
import { listSkills } from './skills';

describe('skills', () => {
	it('includes stable content versions', async () => {
		const skills = await listSkills();
		for (const skill of skills) {
			expect(skill.version).toMatch(/^[a-f0-9]{12}$/);
		}
	});
});
