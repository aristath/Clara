<script lang="ts">
	import type { DatabaseDefinition, TableDefinition, ColumnDefinition, ColumnType } from "$lib/types/database"

	let { databases = $bindable<DatabaseDefinition[]>([]) } = $props()

	let selected = $state<DatabaseDefinition | null>(null)
	let draft = $state<DatabaseDefinition | null>(null)
	let saving = $state(false)
	let deleting = $state(false)
	let creating = $state(false)
	let activeTable = $state<string | null>(null)
	let tableRows = $state<Record<string, unknown>[]>([])
	let tableError = $state("")
	let loadingRows = $state(false)

	const COLUMN_TYPES: ColumnType[] = ["TEXT", "INTEGER", "REAL", "BLOB"]

	function select(db: DatabaseDefinition) {
		selected = db
		draft = JSON.parse(JSON.stringify(db))
		activeTable = db.tables[0]?.name ?? null
		tableRows = []
		tableError = ""
		if (activeTable) loadTable(db.id, activeTable)
	}

	function deselect() {
		selected = null
		draft = null
		activeTable = null
		tableRows = []
	}

	async function loadTable(dbId: string, tableName: string) {
		loadingRows = true
		tableError = ""
		try {
			const res = await fetch(`/api/databases/${dbId}/query`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ sql: `SELECT * FROM "${tableName}" LIMIT 200` }),
			})
			if (!res.ok) { tableError = await res.text(); tableRows = []; return }
			const data = await res.json()
			tableRows = data.result
		} catch (e: any) {
			tableError = e.message
			tableRows = []
		} finally {
			loadingRows = false
		}
	}

	function switchTable(name: string) {
		activeTable = name
		tableRows = []
		tableError = ""
		if (selected) loadTable(selected.id, name)
	}

	async function createDb() {
		creating = true
		try {
			const res = await fetch("/api/databases", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "New Database" }),
			})
			if (!res.ok) return
			const db: DatabaseDefinition = await res.json()
			databases = [...databases, db]
			select(db)
		} finally {
			creating = false
		}
	}

	async function save() {
		if (!draft) return
		saving = true
		try {
			const res = await fetch(`/api/databases/${draft.id}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(draft),
			})
			if (!res.ok) return
			const updated: DatabaseDefinition = await res.json()
			databases = databases.map((d) => (d.id === updated.id ? updated : d))
			selected = updated
			draft = JSON.parse(JSON.stringify(updated))
		} finally {
			saving = false
		}
	}

	async function deleteDb() {
		if (!selected) return
		if (!confirm(`Delete database "${selected.name}"? The .db file will be kept.`)) return
		deleting = true
		try {
			const res = await fetch(`/api/databases/${selected.id}`, { method: "DELETE" })
			if (!res.ok) return
			databases = databases.filter((d) => d.id !== selected!.id)
			deselect()
		} finally {
			deleting = false
		}
	}

	function addTable() {
		if (!draft) return
		const name = `table_${draft.tables.length + 1}`
		draft.tables = [...draft.tables, { name, columns: [], primaryKey: [] }]
		activeTable = name
	}

	function removeTable(name: string) {
		if (!draft) return
		draft.tables = draft.tables.filter((t) => t.name !== name)
		if (activeTable === name) activeTable = draft.tables[0]?.name ?? null
	}

	function addColumn(table: TableDefinition) {
		table.columns = [...table.columns, { name: `col${table.columns.length + 1}`, type: "TEXT" }]
		draft = draft // trigger reactivity
	}

	function removeColumn(table: TableDefinition, idx: number) {
		const colName = table.columns[idx].name
		table.columns = table.columns.filter((_, i) => i !== idx)
		table.primaryKey = (table.primaryKey ?? []).filter((k) => k !== colName)
		draft = draft
	}

	function togglePK(table: TableDefinition, colName: string) {
		const pk = table.primaryKey ?? []
		table.primaryKey = pk.includes(colName) ? pk.filter((k) => k !== colName) : [...pk, colName]
		draft = draft
	}

	let activeTableDef = $derived(draft?.tables.find((t) => t.name === activeTable))

	function isDirty(): boolean {
		return JSON.stringify(selected) !== JSON.stringify(draft)
	}
</script>

<div class="db-manager">
	<div class="db-list-panel">
		<div class="db-toolbar">
			<button class="db-new" onclick={createDb} disabled={creating}>
				{creating ? "…" : "+ new database"}
			</button>
		</div>
		<div class="db-list">
			{#each databases as db (db.id)}
				<button
					class="db-item"
					class:active={selected?.id === db.id}
					onclick={() => select(db)}
				>
					<span class="db-item-name">{db.name}</span>
					<span class="db-item-meta">{db.tables.length} table{db.tables.length !== 1 ? "s" : ""}</span>
				</button>
			{/each}
			{#if databases.length === 0}
				<div class="db-empty">no databases yet</div>
			{/if}
		</div>
	</div>

	{#if draft}
		<div class="db-editor">
			<div class="db-editor-header">
				<div class="db-meta-fields">
					<input class="db-name-input" bind:value={draft.name} placeholder="Database name" />
					<input class="db-desc-input" bind:value={draft.description} placeholder="Description (optional)" />
				</div>
				<div class="db-editor-actions">
					<span class="db-id">id: {draft.id}</span>
					{#if isDirty()}
						<button class="btn-save" onclick={save} disabled={saving}>{saving ? "…" : "save"}</button>
					{/if}
					<button class="btn-delete" onclick={deleteDb} disabled={deleting}>{deleting ? "…" : "delete"}</button>
				</div>
			</div>

			<div class="db-body">
				<div class="schema-panel">
					<div class="schema-header">
						<span class="schema-title">schema</span>
						<button class="btn-add-table" onclick={addTable}>+ table</button>
					</div>
					<div class="table-tabs">
						{#each draft.tables as table (table.name)}
							<button
								class="table-tab"
								class:active={activeTable === table.name}
								onclick={() => { activeTable = table.name }}
							>
								{table.name}
							</button>
						{/each}
					</div>

					{#if activeTableDef}
						<div class="table-editor">
							<div class="table-name-row">
								<span class="col-label">table name</span>
								<input
									class="table-name-input"
									bind:value={activeTableDef.name}
									oninput={() => { activeTable = activeTableDef.name; draft = draft }}
								/>
								<button class="btn-remove-table" onclick={() => removeTable(activeTableDef.name)}>✕</button>
							</div>

							<div class="columns-header">
								<span class="col-h col-h-name">column</span>
								<span class="col-h col-h-type">type</span>
								<span class="col-h col-h-nn">not null</span>
								<span class="col-h col-h-pk">pk</span>
								<span class="col-h col-h-rm"></span>
							</div>
							{#each activeTableDef.columns as col, i (i)}
								<div class="column-row">
									<input class="col-name" bind:value={col.name} />
									<select class="col-type" bind:value={col.type}>
										{#each COLUMN_TYPES as ct}
											<option value={ct}>{ct}</option>
										{/each}
									</select>
									<input type="checkbox" bind:checked={col.notNull} class="col-nn" />
									<input
										type="checkbox"
										class="col-pk"
										checked={activeTableDef.primaryKey?.includes(col.name) ?? false}
										onchange={() => togglePK(activeTableDef, col.name)}
									/>
									<button class="col-rm" onclick={() => removeColumn(activeTableDef, i)}>✕</button>
								</div>
							{/each}
							<button class="btn-add-col" onclick={() => addColumn(activeTableDef!)}>+ column</button>
						</div>
					{:else if draft.tables.length === 0}
						<div class="schema-empty">no tables — click + table to add one</div>
					{/if}
				</div>

				<div class="data-panel">
					<div class="data-header">
						<span class="data-title">data</span>
						<div class="data-tabs">
							{#each (selected?.tables ?? []) as table (table.name)}
								<button
									class="data-tab"
									class:active={activeTable === table.name}
									onclick={() => switchTable(table.name)}
								>{table.name}</button>
							{/each}
						</div>
					</div>
					{#if loadingRows}
						<div class="data-status">loading…</div>
					{:else if tableError}
						<div class="data-error">{tableError}</div>
					{:else if tableRows.length === 0}
						<div class="data-status">no rows</div>
					{:else}
						<div class="data-scroll">
							<table class="data-table">
								<thead>
									<tr>
										{#each Object.keys(tableRows[0]) as col}
											<th>{col}</th>
										{/each}
									</tr>
								</thead>
								<tbody>
									{#each tableRows as row}
										<tr>
											{#each Object.values(row) as val}
												<td>{val ?? "null"}</td>
											{/each}
										</tr>
									{/each}
								</tbody>
							</table>
						</div>
					{/if}
				</div>
			</div>
		</div>
	{/if}
</div>

<style>
	.db-manager {
		display: flex;
		height: 100%;
		overflow: hidden;
		font-family: monospace;
	}

	/* ── List panel ── */
	.db-list-panel {
		width: 220px;
		flex-shrink: 0;
		border-right: 1px solid #1a4a1a;
		display: flex;
		flex-direction: column;
		background: #0a0a0a;
	}

	.db-toolbar {
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid #1a4a1a;
		flex-shrink: 0;
	}

	.db-new {
		background: transparent;
		border: 1px solid #1a4a1a;
		color: #33ff33;
		font-family: monospace;
		font-size: 0.85rem;
		padding: 0.2rem 0.4rem;
		cursor: pointer;
		width: 100%;
	}
	.db-new:hover:not(:disabled) { border-color: #33ff33; }
	.db-new:disabled { opacity: 0.4; }

	.db-list { flex: 1; overflow-y: auto; }

	.db-item {
		display: flex;
		flex-direction: column;
		gap: 0.1rem;
		padding: 0.5rem 0.75rem;
		background: none;
		border: none;
		border-bottom: 1px solid #111;
		color: #33ff33;
		font-family: monospace;
		font-size: 0.85rem;
		cursor: pointer;
		text-align: left;
		width: 100%;
	}
	.db-item:hover { background: #0d1a0d; }
	.db-item.active { background: #0a200a; border-left: 2px solid #33ff33; }

	.db-item-name { color: #33ff33; }
	.db-item-meta { color: #1a6a1a; font-size: 0.75rem; }

	.db-empty {
		padding: 1rem 0.75rem;
		color: #1a4a1a;
		font-size: 0.85rem;
	}

	/* ── Editor ── */
	.db-editor {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}

	.db-editor-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.5rem 0.75rem;
		border-bottom: 1px solid #1a4a1a;
		flex-shrink: 0;
		background: #0a0a0a;
	}

	.db-meta-fields {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		flex: 1;
	}

	.db-name-input, .db-desc-input {
		background: transparent;
		border: none;
		border-bottom: 1px solid #1a4a1a;
		color: #33ff33;
		font-family: monospace;
		outline: none;
		padding: 0.1rem 0;
	}
	.db-name-input { font-size: 1rem; font-weight: bold; }
	.db-desc-input { font-size: 0.8rem; color: #1a8a1a; }
	.db-name-input:focus, .db-desc-input:focus { border-bottom-color: #33ff33; }

	.db-editor-actions {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		flex-shrink: 0;
	}

	.db-id { color: #1a4a1a; font-size: 0.7rem; max-width: 180px; overflow: hidden; text-overflow: ellipsis; }

	.btn-save {
		background: transparent;
		border: 1px solid #33ff33;
		color: #33ff33;
		font-family: monospace;
		font-size: 0.8rem;
		padding: 0.2rem 0.5rem;
		cursor: pointer;
	}
	.btn-save:disabled { opacity: 0.4; }

	.btn-delete {
		background: transparent;
		border: 1px solid #4a1a1a;
		color: #ff4444;
		font-family: monospace;
		font-size: 0.8rem;
		padding: 0.2rem 0.5rem;
		cursor: pointer;
	}
	.btn-delete:hover:not(:disabled) { border-color: #ff4444; }
	.btn-delete:disabled { opacity: 0.4; }

	.db-body {
		flex: 1;
		display: flex;
		overflow: hidden;
	}

	/* ── Schema panel ── */
	.schema-panel {
		width: 340px;
		flex-shrink: 0;
		border-right: 1px solid #1a4a1a;
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}

	.schema-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 0.4rem 0.75rem;
		border-bottom: 1px solid #1a4a1a;
		flex-shrink: 0;
	}

	.schema-title { color: #1a8a1a; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.05em; }

	.btn-add-table {
		background: transparent;
		border: 1px solid #1a4a1a;
		color: #33ff33;
		font-family: monospace;
		font-size: 0.75rem;
		padding: 0.15rem 0.4rem;
		cursor: pointer;
	}
	.btn-add-table:hover { border-color: #33ff33; }

	.table-tabs {
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem;
		padding: 0.4rem 0.75rem;
		border-bottom: 1px solid #111;
		flex-shrink: 0;
	}

	.table-tab {
		background: transparent;
		border: 1px solid #1a4a1a;
		color: #1a8a1a;
		font-family: monospace;
		font-size: 0.75rem;
		padding: 0.1rem 0.4rem;
		cursor: pointer;
	}
	.table-tab.active { border-color: #33ff33; color: #33ff33; }
	.table-tab:hover { color: #33ff33; }

	.table-editor {
		flex: 1;
		overflow-y: auto;
		padding: 0.5rem 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
	}

	.table-name-row {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		margin-bottom: 0.5rem;
	}

	.col-label { color: #1a6a1a; font-size: 0.75rem; flex-shrink: 0; }

	.table-name-input {
		flex: 1;
		background: #0d1a0d;
		border: 1px solid #1a4a1a;
		color: #33ff33;
		font-family: monospace;
		font-size: 0.85rem;
		padding: 0.2rem 0.4rem;
		outline: none;
	}
	.table-name-input:focus { border-color: #33ff33; }

	.btn-remove-table {
		background: transparent;
		border: none;
		color: #4a1a1a;
		font-family: monospace;
		font-size: 0.85rem;
		cursor: pointer;
		padding: 0;
	}
	.btn-remove-table:hover { color: #ff4444; }

	.columns-header {
		display: grid;
		grid-template-columns: 1fr 80px 52px 36px 24px;
		gap: 0.25rem;
		padding-bottom: 0.2rem;
		border-bottom: 1px solid #1a4a1a;
	}

	.col-h {
		color: #1a6a1a;
		font-size: 0.7rem;
		text-transform: uppercase;
	}

	.column-row {
		display: grid;
		grid-template-columns: 1fr 80px 52px 36px 24px;
		gap: 0.25rem;
		align-items: center;
	}

	.col-name, .col-type {
		background: #0d1a0d;
		border: 1px solid #1a3a1a;
		color: #33ff33;
		font-family: monospace;
		font-size: 0.8rem;
		padding: 0.15rem 0.3rem;
		outline: none;
	}
	.col-name:focus, .col-type:focus { border-color: #33ff33; }
	.col-type { appearance: none; }

	.col-nn, .col-pk { justify-self: center; accent-color: #33ff33; cursor: pointer; }

	.col-rm {
		background: none;
		border: none;
		color: #3a1a1a;
		font-size: 0.75rem;
		cursor: pointer;
		padding: 0;
		justify-self: center;
	}
	.col-rm:hover { color: #ff4444; }

	.btn-add-col {
		background: transparent;
		border: 1px dashed #1a4a1a;
		color: #1a8a1a;
		font-family: monospace;
		font-size: 0.75rem;
		padding: 0.2rem 0.4rem;
		cursor: pointer;
		align-self: flex-start;
		margin-top: 0.25rem;
	}
	.btn-add-col:hover { border-color: #33ff33; color: #33ff33; }

	.schema-empty {
		padding: 1rem 0.75rem;
		color: #1a4a1a;
		font-size: 0.85rem;
	}

	/* ── Data panel ── */
	.data-panel {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}

	.data-header {
		display: flex;
		align-items: center;
		gap: 0.75rem;
		padding: 0.4rem 0.75rem;
		border-bottom: 1px solid #1a4a1a;
		flex-shrink: 0;
	}

	.data-title { color: #1a8a1a; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.05em; flex-shrink: 0; }

	.data-tabs { display: flex; gap: 0.25rem; flex-wrap: wrap; }

	.data-tab {
		background: transparent;
		border: 1px solid #1a4a1a;
		color: #1a8a1a;
		font-family: monospace;
		font-size: 0.75rem;
		padding: 0.1rem 0.4rem;
		cursor: pointer;
	}
	.data-tab.active { border-color: #33ff33; color: #33ff33; }
	.data-tab:hover { color: #33ff33; }

	.data-status, .data-error {
		padding: 1rem 0.75rem;
		font-size: 0.85rem;
		color: #1a6a1a;
	}
	.data-error { color: #ff4444; }

	.data-scroll { flex: 1; overflow: auto; }

	.data-table {
		width: 100%;
		border-collapse: collapse;
		font-size: 0.8rem;
	}

	.data-table th {
		background: #0d1a0d;
		color: #1a8a1a;
		text-align: left;
		padding: 0.3rem 0.5rem;
		border-bottom: 1px solid #1a4a1a;
		position: sticky;
		top: 0;
		white-space: nowrap;
	}

	.data-table td {
		color: #33ff33;
		padding: 0.25rem 0.5rem;
		border-bottom: 1px solid #0d1a0d;
		max-width: 240px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.data-table tr:hover td { background: #0a1a0a; }
</style>
