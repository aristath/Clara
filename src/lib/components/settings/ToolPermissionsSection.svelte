<script lang="ts">
	import {
		defaultToolPermissionProfile,
		normalizeToolPermissions,
		toolPermissionFor,
		TOOL_PERMISSION_PROFILES,
	} from "$lib/tool-permissions"
	import type {
		ToolPermissionProfileId,
		ToolPermissionProfileSettings,
		ToolPermissionsSettings,
		ToolPermissionValue,
	} from "$lib/types/settings"
	import type { ToolCatalogItem } from "$lib/types/tools"

	let {
		permissions = $bindable<ToolPermissionsSettings>(normalizeToolPermissions(undefined)),
		tools = [],
		error = "",
	}: {
		permissions: ToolPermissionsSettings
		tools: ToolCatalogItem[]
		error?: string
	} = $props()

	const groups = $derived(groupTools(tools))

	function profileSettings(profile: ToolPermissionProfileId): ToolPermissionProfileSettings {
		return normalizeToolPermissions(permissions).profiles[profile] ?? defaultToolPermissionProfile(profile)
	}

	function defaultValue(profile: ToolPermissionProfileId): ToolPermissionValue {
		return profileSettings(profile).default
	}

	function isAllowed(profile: ToolPermissionProfileId, toolName: string): boolean {
		return toolPermissionFor({ toolPermissions: permissions }, profile, toolName) === "allow"
	}

	function updateProfile(profile: ToolPermissionProfileId, update: (profile: ToolPermissionProfileSettings) => void) {
		const next = normalizeToolPermissions(permissions)
		const current = next.profiles[profile] ?? defaultToolPermissionProfile(profile)
		const copy: ToolPermissionProfileSettings = {
			default: current.default,
			tools: { ...current.tools },
		}
		update(copy)
		permissions = {
			profiles: {
				...next.profiles,
				[profile]: copy,
			},
		}
	}

	function setDefault(profile: ToolPermissionProfileId, value: string) {
		if (value !== "allow" && value !== "deny") return
		updateProfile(profile, (settings) => {
			settings.default = value
		})
	}

	function setTool(profile: ToolPermissionProfileId, toolName: string, allowed: boolean) {
		updateProfile(profile, (settings) => {
			settings.tools[toolName] = allowed ? "allow" : "deny"
		})
	}

	function groupTools(items: ToolCatalogItem[]): Array<{ category: string; tools: ToolCatalogItem[] }> {
		const map = new Map<string, ToolCatalogItem[]>()
		for (const tool of items) {
			const category = tool.category || "Other"
			map.set(category, [...(map.get(category) ?? []), tool])
		}
		return [...map.entries()]
			.map(([category, group]) => ({
				category,
				tools: group.toSorted((a, b) => a.name.localeCompare(b.name)),
			}))
			.sort((a, b) => a.category.localeCompare(b.category))
	}
</script>

<section>
	<h3>Tool Permissions</h3>

	<div class="defaults">
		{#each TOOL_PERMISSION_PROFILES as profile}
			<label>
				<span>{profile.label} default</span>
				<select value={defaultValue(profile.id)} onchange={(e) => setDefault(profile.id, (e.target as HTMLSelectElement).value)}>
					<option value="allow">Allow</option>
					<option value="deny">Deny</option>
				</select>
			</label>
		{/each}
	</div>

	{#if error}
		<p class="notice">{error}</p>
	{/if}

	{#if tools.length === 0}
		<p class="empty">No tools found.</p>
	{:else}
		<div class="tool-groups">
			{#each groups as group}
				<details class="tool-group" open>
					<summary>
						<span>{group.category}</span>
						<span>{group.tools.length}</span>
					</summary>
					<div class="tool-grid" style={`--permission-profile-count: ${TOOL_PERMISSION_PROFILES.length}`}>
						<div class="grid-head tool-name-head">Tool</div>
						{#each TOOL_PERMISSION_PROFILES as profile}
							<div class="grid-head profile-head">{profile.label}</div>
						{/each}

						{#each group.tools as tool}
							<div class="tool-name">
								<code>{tool.name}</code>
								{#if tool.source === "mcp"}
									<small>{tool.serverName ?? "MCP"}</small>
								{/if}
							</div>
							{#each TOOL_PERMISSION_PROFILES as profile}
								<label class="toggle">
									<input
										type="checkbox"
										checked={isAllowed(profile.id, tool.name)}
										onchange={(e) => setTool(profile.id, tool.name, (e.target as HTMLInputElement).checked)}
										aria-label={`${profile.label} ${tool.name}`}
									/>
									<span>{isAllowed(profile.id, tool.name) ? "Allow" : "Deny"}</span>
								</label>
							{/each}
						{/each}
					</div>
				</details>
			{/each}
		</div>
	{/if}
</section>

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	h3 {
		margin: 0;
		font-size: 0.75rem;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--muted);
		border-bottom: 1px solid var(--border);
		padding-bottom: 0.35rem;
	}

	.defaults {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
		gap: 0.6rem;
	}

	label {
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
	}

	label span {
		font-size: 0.85rem;
		color: var(--muted);
		text-transform: uppercase;
		letter-spacing: 0.05em;
	}

	select {
		background: var(--bg);
		border: 1px solid var(--border);
		color: var(--text);
		padding: 0.5rem 0.6rem;
		border-radius: 4px;
		font-family: inherit;
		font-size: 1rem;
		width: 100%;
		box-sizing: border-box;
	}

	select:focus {
		outline: 1px solid var(--primary);
		border-color: var(--primary);
	}

	.tool-groups {
		display: flex;
		flex-direction: column;
		gap: 0.45rem;
	}

	.tool-group {
		border: 1px solid var(--border);
		border-radius: 4px;
		overflow: hidden;
	}

	.tool-group summary {
		display: flex;
		justify-content: space-between;
		gap: 0.75rem;
		padding: 0.5rem 0.65rem;
		cursor: pointer;
		color: var(--muted);
		user-select: none;
		font-size: 0.85rem;
	}

	.tool-group summary:hover {
		color: var(--text);
	}

	.tool-grid {
		display: grid;
		grid-template-columns: minmax(0, 1fr) repeat(var(--permission-profile-count), 88px);
		border-top: 1px solid var(--border);
	}

	.grid-head {
		font-size: 0.68rem;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--muted);
		background: color-mix(in srgb, var(--bg) 86%, var(--surface));
		border-bottom: 1px solid var(--border);
		padding: 0.35rem 0.5rem;
	}

	.profile-head {
		text-align: center;
		border-left: 1px solid var(--border);
	}

	.tool-name,
	.toggle {
		min-height: 38px;
		border-bottom: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
		padding: 0.35rem 0.5rem;
		box-sizing: border-box;
	}

	.tool-name {
		display: flex;
		flex-direction: column;
		gap: 0.08rem;
		min-width: 0;
	}

	.tool-name code {
		font-size: 0.78rem;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.tool-name small {
		color: var(--muted);
		font-size: 0.68rem;
	}

	.toggle {
		flex-direction: row;
		align-items: center;
		justify-content: center;
		gap: 0.3rem;
		border-left: 1px solid var(--border);
	}

	.toggle input {
		width: auto;
		flex: 0 0 auto;
	}

	.toggle span {
		font-size: 0.68rem;
		letter-spacing: 0;
		text-transform: none;
		color: var(--text);
	}

	.empty,
	.notice {
		font-size: 0.8rem;
		color: var(--muted);
		margin: 0;
		font-style: italic;
	}

	@media (max-width: 560px) {
		.defaults {
			grid-template-columns: 1fr;
		}

		.tool-grid {
			grid-template-columns: minmax(0, 1fr) repeat(var(--permission-profile-count), 52px);
		}

		.toggle span {
			display: none;
		}
	}
</style>
