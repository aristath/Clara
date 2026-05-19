<script lang="ts">
	import { onMount } from "svelte"
	import { errorMessage } from "$lib/errors"
	import MarkdownCodeEditor from "$lib/components/MarkdownCodeEditor.svelte"

	interface SkillRecord {
		id: string
		name: string
		description: string
		content: string
		source: "core" | "overlay"
		disabled?: boolean
		hasCore?: boolean
		hasOverlay?: boolean
	}

	let skills = $state<SkillRecord[]>([])
	let selectedId = $state("")
	let loading = $state(true)
	let saving = $state(false)
	let message = $state("")
	let draftName = $state("")
	let draftDescription = $state("")
	let draftContent = $state("")
	let draftDisabled = $state(false)

	const selected = $derived(skills.find((skill) => skill.id === selectedId) ?? null)
	const dirty = $derived(selected ? (
		draftName !== selected.name ||
		draftDescription !== selected.description ||
		draftContent !== selected.content ||
		draftDisabled !== Boolean(selected.disabled)
	) : false)

	onMount(() => {
		void loadSkills()
	})

	$effect(() => {
		if (!selected) return
		draftName = selected.name
		draftDescription = selected.description
		draftContent = selected.content
		draftDisabled = Boolean(selected.disabled)
		message = ""
	})

	function selectSkill(id: string) {
		if (id === selectedId) return
		if (dirty && selected && !confirm(`Discard unsaved changes to "${selected.name}"?`)) return
		selectedId = id
	}

	async function loadSkills(selectId = selectedId) {
		loading = true
		try {
			const res = await fetch("/api/skills")
			if (!res.ok) throw new Error(await res.text())
			skills = await res.json()
			if (selectId && skills.some((skill) => skill.id === selectId)) selectedId = selectId
			else selectedId = skills[0]?.id ?? ""
		} catch (err: unknown) {
			message = errorMessage(err, "Failed to load skills")
		} finally {
			loading = false
		}
	}

	async function createSkill() {
		saving = true
		try {
			const res = await fetch("/api/skills", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: "new-skill",
					description: "Describe when this skill should be used.",
					content: "# New Skill\n\nDescribe the repeatable procedure this skill teaches.",
				}),
			})
			if (!res.ok) throw new Error(await res.text())
			const skill: SkillRecord = await res.json()
			await loadSkills(skill.id)
		} catch (err: unknown) {
			message = errorMessage(err, "Failed to create skill")
		} finally {
			saving = false
		}
	}

	async function saveSelected() {
		if (!selected) return
		saving = true
		try {
			const res = await fetch(`/api/skills/${encodeURIComponent(selected.id)}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: draftName,
					description: draftDescription,
					content: draftContent,
					disabled: draftDisabled,
				}),
			})
			if (!res.ok) throw new Error(await res.text())
			await loadSkills(selected.id)
			message = "saved"
		} catch (err: unknown) {
			message = errorMessage(err, "Failed to save skill")
		} finally {
			saving = false
		}
	}

	async function deleteSelected() {
		if (!selected) return
		const action = selected.hasCore ? "Disable this bundled skill locally?" : "Delete this skill?"
		if (!confirm(action)) return
		saving = true
		try {
			const res = await fetch(`/api/skills/${encodeURIComponent(selected.id)}`, { method: "DELETE" })
			if (!res.ok) throw new Error(await res.text())
			await loadSkills(selected.id)
			message = selected.hasCore ? "disabled" : "deleted"
		} catch (err: unknown) {
			message = errorMessage(err, "Failed to delete skill")
		} finally {
			saving = false
		}
	}

	async function resetSelected() {
		if (!selected?.hasOverlay) return
		if (!confirm("Remove the local override for this skill?")) return
		saving = true
		try {
			const res = await fetch(`/api/skills/${encodeURIComponent(selected.id)}?reset=1`, { method: "DELETE" })
			if (!res.ok) throw new Error(await res.text())
			await loadSkills(selected.id)
			message = "reset"
		} catch (err: unknown) {
			message = errorMessage(err, "Failed to reset skill")
		} finally {
			saving = false
		}
	}
</script>

<div class="skills-panel">
	<header class="skills-top">
		<div>
			<h1>Skills</h1>
			<span>{skills.length} configured</span>
		</div>
		<button onclick={createSkill} disabled={saving}>+ new skill</button>
	</header>

	<div class="skills-body">
		<aside class="skills-list" aria-label="Skills">
			{#if loading}
				<div class="empty">loading skills</div>
			{:else if skills.length === 0}
				<div class="empty">no skills</div>
			{:else}
				{#each skills as skill (skill.id)}
					<button
						class:selected={skill.id === selectedId}
						class:disabled-skill={skill.disabled}
						onclick={() => selectSkill(skill.id)}
						title={skill.description}
					>
						<span class="skill-name">{skill.name}</span>
						<span class="skill-meta">
							{skill.id} · {skill.disabled ? "disabled" : skill.source}
						</span>
					</button>
				{/each}
			{/if}
		</aside>

		<section class="skill-editor">
			{#if selected}
				<div class="editor-head">
					<div>
						<h2>{selected.id}</h2>
						<span>{selected.source}{selected.hasOverlay && selected.hasCore ? " override" : ""}</span>
					</div>
					<div class="editor-actions">
						{#if selected.hasOverlay}
							<button class="secondary" onclick={resetSelected} disabled={saving}>reset</button>
						{/if}
						<button class="danger" onclick={deleteSelected} disabled={saving}>
							{selected.hasCore ? "disable" : "delete"}
						</button>
						<button onclick={saveSelected} disabled={saving || !dirty}>{saving ? "saving" : "save"}</button>
					</div>
				</div>

				<label>
					<span>Name</span>
					<input bind:value={draftName} />
				</label>
				<label>
					<span>Description</span>
					<textarea class="description" bind:value={draftDescription}></textarea>
				</label>
				<label class="toggle">
					<input type="checkbox" bind:checked={draftDisabled} />
					<span>Disabled locally</span>
				</label>
				<label class="content-field">
					<span>Instructions</span>
					{#key selected.id}
						<MarkdownCodeEditor
							bind:value={draftContent}
							documentId={selected.id}
							ariaLabel="Skill Instructions"
							minHeight="260px"
						/>
					{/key}
				</label>
				{#if message}
					<div class="message">{message}</div>
				{/if}
			{:else}
				<div class="empty editor-empty">select or create a skill</div>
			{/if}
		</section>
	</div>
</div>

<style>
	.skills-panel {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		background: var(--surface);
	}

	.skills-top,
	.editor-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		border-bottom: 1px solid #1a4a1a;
		padding: 0.75rem;
	}

	h1,
	h2 {
		margin: 0;
		font-size: 1rem;
		letter-spacing: 0.08em;
		text-transform: uppercase;
	}

	.skills-top span,
	.editor-head span,
	.skill-meta,
	.empty,
	.message {
		color: #1a8a1a;
		font-family: monospace;
		font-size: 0.78rem;
	}

	button {
		background: transparent;
		border: 1px solid #1a4a1a;
		border-radius: 6px;
		color: #33ff33;
		cursor: pointer;
		font-family: monospace;
		padding: 0.35rem 0.55rem;
	}

	button:hover:not(:disabled) { border-color: #33ff33; }
	button:disabled { cursor: default; opacity: 0.45; }
	button.secondary { color: #bddfbd; }
	button.danger { color: #ff9a9a; border-color: #5a2525; }

	.skills-body {
		display: grid;
		grid-template-columns: minmax(180px, 280px) minmax(0, 1fr);
		flex: 1;
		min-height: 0;
	}

	.skills-list {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		min-height: 0;
		overflow-y: auto;
		border-right: 1px solid #1a4a1a;
		padding: 0.5rem;
	}

	.skills-list button {
		display: grid;
		gap: 0.25rem;
		border-color: transparent;
		color: #dff6df;
		text-align: left;
	}

	.skills-list button.selected {
		background: #17251b;
		border-color: #315031;
	}

	.skills-list button.disabled-skill {
		opacity: 0.62;
	}

	.skill-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.skill-editor {
		display: flex;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
	}

	.editor-actions {
		display: flex;
		gap: 0.4rem;
		flex-wrap: wrap;
		justify-content: flex-end;
	}

	label {
		display: grid;
		gap: 0.35rem;
		padding: 0.75rem;
		border-bottom: 1px solid #163416;
		color: #8ccf8c;
		font-family: monospace;
		font-size: 0.78rem;
		text-transform: uppercase;
	}

	input,
	textarea {
		width: 100%;
		border: 1px solid #1a4a1a;
		border-radius: 6px;
		background: #050805;
		color: #dff6df;
		font-family: monospace;
		font-size: 0.9rem;
		padding: 0.55rem;
		text-transform: none;
	}

	textarea.description {
		min-height: 76px;
		resize: vertical;
	}

	.toggle {
		display: flex;
		align-items: center;
		gap: 0.55rem;
	}

	.toggle input {
		width: auto;
	}

	.content-field {
		flex: 1;
		min-height: 0;
		border-bottom: 0;
		grid-template-rows: auto minmax(260px, 1fr);
		overflow: hidden;
	}

	.content-field :global(.editor-shell) {
		flex: 1;
		height: 100%;
		min-height: 260px;
	}

	.content-field :global(.cm-editor) {
		height: 100%;
	}

	.message,
	.empty {
		padding: 0.75rem;
	}

	.editor-empty {
		margin: auto;
	}

	@media (max-width: 768px) {
		.skills-body {
			grid-template-columns: 1fr;
		}

		.skills-list {
			max-height: 34vh;
			border-right: 0;
			border-bottom: 1px solid #1a4a1a;
		}
	}
</style>
