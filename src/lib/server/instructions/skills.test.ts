import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { chdir, cwd } from 'node:process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSkills, loadSkill } from './skills';
import { resolveAgent } from './agents';

describe('skills', () => {
	it('does not expose implementation hashes as skill metadata', async () => {
		const skills = await listSkills();
		for (const skill of skills) {
			expect(skill).not.toHaveProperty('version');
		}
	});

	it('teaches chat how to consult MAGI with the correct agent id', async () => {
		const skill = await loadSkill('consult-magi');
		expect(skill?.description).toContain('MAGI');
		expect(skill?.content).toContain('spawn_agent');
		expect(skill?.content).toContain('"agent": "magi"');
	});

	it('teaches checked-in skill creation to write to the shared skill overlay', async () => {
		const content = await readFile('data/skills/create-skill/SKILL.md', 'utf8');
		expect(content).toContain('~/.assistant/skills/<skill-name>/SKILL.md');
		expect(content).not.toContain('@/skills/<skill-name>');
	});

	it('loads checked-in skills and agents even when the process cwd changes', async () => {
		const original = cwd();
		const other = mkdtempSync(join(tmpdir(), 'assistant-other-cwd-'));
		try {
			chdir(other);
			expect(await loadSkill('consult-magi')).toMatchObject({ id: 'consult-magi' });
			expect(await resolveAgent('magi')).toMatchObject({ id: 'magi' });
		} finally {
			chdir(original);
			rmSync(other, { recursive: true, force: true });
		}
	});
});
