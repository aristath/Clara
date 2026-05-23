<script lang="ts">
	import { onMount } from "svelte"
	import { errorMessage } from "$lib/errors"
	import { formatLocalDateTime } from "$lib/local-datetime"
	import { editorLanguageForPath, editorLanguageLabel } from "$lib/code-editor-language"
	import MarkdownCodeEditor from "$lib/components/MarkdownCodeEditor.svelte"

	interface FileEntry {
		name: string
		path: string
		type: "file" | "dir"
		sizeBytes: number | null
		updatedAt: string | null
		extension: string
		textLike: boolean
		image: boolean
	}

	interface FileListResponse {
		path: string
		parentPath: string | null
		entries: FileEntry[]
	}

	interface FileContentResponse {
		path: string
		name: string
		sizeBytes: number
		updatedAt: string
		extension: string
		mimeType: string
		textLike: boolean
		image: boolean
		content: string
		truncated: boolean
	}

	let listing = $state<FileListResponse | null>(null)
	let selected = $state<FileEntry | null>(null)
	let preview = $state<FileContentResponse | null>(null)
	let editorContent = $state("")
	let loading = $state(false)
	let previewLoading = $state(false)
	let saving = $state(false)
	let error = $state("")
	let notice = $state("")
	let dirty = $state(false)
	let uploadInputEl: HTMLInputElement
	let previewRequestId = 0

	const currentPath = $derived(listing?.path ?? "")
	const entries = $derived(listing?.entries ?? [])
	const directories = $derived(entries.filter((entry) => entry.type === "dir"))
	const files = $derived(entries.filter((entry) => entry.type === "file"))
	const crumbs = $derived(pathCrumbs(currentPath))
	const rawUrl = $derived(selected ? `/api/files/raw?path=${encodeURIComponent(selected.path)}` : "")
	const editorLanguage = $derived(selected ? editorLanguageForPath(selected.path) : "plaintext")
	const editorLanguageName = $derived(editorLanguageLabel(editorLanguage))

	onMount(() => {
		void refresh("")
	})

	async function refresh(path = currentPath) {
		loading = true
		error = ""
		try {
			const res = await fetch(`/api/files?path=${encodeURIComponent(path)}`)
			if (!res.ok) throw new Error(await res.text())
			const nextListing: FileListResponse = await res.json()
			listing = nextListing
			if (selected && !nextListing.entries.some((entry) => entry.path === selected?.path)) {
				previewRequestId += 1
				selected = null
				preview = null
				editorContent = ""
				dirty = false
				previewLoading = false
			}
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			loading = false
		}
	}

	async function openEntry(entry: FileEntry) {
		if (entry.type === "dir") {
			previewRequestId += 1
			previewLoading = false
			await refresh(entry.path)
			selected = null
			preview = null
			editorContent = ""
			dirty = false
			return
		}
		await selectFile(entry)
	}

	async function selectEntry(entry: FileEntry) {
		if (entry.type === "dir") {
			previewRequestId += 1
			selected = entry
			preview = null
			editorContent = ""
			dirty = false
			previewLoading = false
			error = ""
			return
		}
		await selectFile(entry)
	}

	async function selectFile(entry: FileEntry) {
		const requestId = ++previewRequestId
		selected = entry
		preview = null
		editorContent = ""
		dirty = false
		previewLoading = true
		error = ""
		try {
			const res = await fetch(`/api/files/content?path=${encodeURIComponent(entry.path)}`)
			if (!res.ok) throw new Error(await res.text())
			const nextPreview: FileContentResponse = await res.json()
			if (requestId !== previewRequestId || selected?.path !== entry.path) return
			preview = nextPreview
			editorContent = nextPreview.textLike ? nextPreview.content : ""
		} catch (err: unknown) {
			if (requestId === previewRequestId) error = errorMessage(err)
		} finally {
			if (requestId === previewRequestId) previewLoading = false
		}
	}

	async function createFile() {
		const name = prompt("File name")
		if (!name?.trim()) return
		await runFileAction({ action: "file", path: joinPath(currentPath, name.trim()), content: "" })
	}

	async function createFolder() {
		const name = prompt("Folder name")
		if (!name?.trim()) return
		await runFileAction({ action: "mkdir", path: joinPath(currentPath, name.trim()) })
	}

	async function renameSelected() {
		if (!selected) return
		const nextName = prompt("Rename", selected.name)
		if (!nextName?.trim() || nextName.trim() === selected.name) return
		const nextPath = joinPath(parentPath(selected.path), nextName.trim())
		if (!await runFileAction({ action: "rename", path: selected.path, nextPath })) return
		previewRequestId += 1
		previewLoading = false
		selected = null
		preview = null
	}

	async function deleteSelected() {
		if (!selected) return
		const description = selected.type === "dir" ? "folder and everything inside" : "file"
		if (!confirm(`Delete ${description} @/${selected.path}?`)) return
		if (!await runFileAction({ action: "delete", path: selected.path })) return
		previewRequestId += 1
		previewLoading = false
		selected = null
		preview = null
		editorContent = ""
		dirty = false
	}

	async function openSelectedDirectory() {
		if (!selected || selected.type !== "dir") return
		await openEntry(selected)
	}

	async function runFileAction(body: Record<string, unknown>): Promise<boolean> {
		error = ""
		notice = ""
		try {
			const res = await fetch("/api/files", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			})
			if (!res.ok) throw new Error(await res.text())
			await refresh(currentPath)
			notice = "done"
			return true
		} catch (err: unknown) {
			error = errorMessage(err)
			return false
		}
	}

	async function saveSelected() {
		if (!selected || !preview?.textLike) return
		if (preview.truncated) {
			error = "Truncated files are preview-only."
			return
		}
		saving = true
		error = ""
		notice = ""
		try {
			const res = await fetch("/api/files/content", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ path: selected.path, content: editorContent }),
			})
			if (!res.ok) throw new Error(await res.text())
			dirty = false
			notice = "saved"
			await refresh(currentPath)
			const updated = entries.find((entry) => entry.path === selected?.path)
			if (updated) selected = updated
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			saving = false
		}
	}

	async function uploadFiles(files: FileList | null) {
		if (!files || files.length === 0) return
		const form = new FormData()
		form.set("path", currentPath)
		for (const file of files) form.append("files", file)
		error = ""
		notice = ""
		try {
			const res = await fetch("/api/files/upload", { method: "POST", body: form })
			if (!res.ok) throw new Error(await res.text())
			await refresh(currentPath)
			notice = "uploaded"
		} catch (err: unknown) {
			error = errorMessage(err)
		} finally {
			if (uploadInputEl) uploadInputEl.value = ""
		}
	}

	async function copySelectedPath() {
		if (!selected) return
		await navigator.clipboard.writeText(`@/${selected.path}`)
		notice = "copied"
	}

	function markDirty() {
		dirty = true
	}

	function formatSize(bytes: number | null): string {
		if (bytes === null) return "-"
		if (bytes < 1024) return `${bytes} B`
		if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
	}

	function formatDate(value: string | null): string {
		if (!value) return "-"
		return formatLocalDateTime(new Date(value))
	}

	function joinPath(path: string, name: string): string {
		return [path.replace(/\/+$/, ""), name.replace(/^\/+/, "")].filter(Boolean).join("/")
	}

	function parentPath(path: string): string {
		const parts = path.split("/").filter(Boolean)
		parts.pop()
		return parts.join("/")
	}

	function pathCrumbs(path: string): Array<{ label: string; path: string }> {
		const parts = path.split("/").filter(Boolean)
		const crumbs = [{ label: "@", path: "" }]
		let acc = ""
		for (const part of parts) {
			acc = joinPath(acc, part)
			crumbs.push({ label: part, path: acc })
		}
		return crumbs
	}
</script>

<section class="files-panel">
	<header class="files-head">
		<div class="pathbar" aria-label="Current path">
			{#each crumbs as crumb, index}
				<button class:active={crumb.path === currentPath} onclick={() => refresh(crumb.path)}>{crumb.label}</button>
				{#if index < crumbs.length - 1}
					<span>/</span>
				{/if}
			{/each}
		</div>
		<div class="head-actions">
			<button onclick={() => refresh(currentPath)} disabled={loading}>{loading ? "..." : "refresh"}</button>
			<button onclick={createFolder}>folder</button>
			<button onclick={createFile}>file</button>
			<input
				bind:this={uploadInputEl}
				class="upload-input"
				type="file"
				multiple
				onchange={(event) => uploadFiles(event.currentTarget.files)}
			/>
			<button onclick={() => uploadInputEl?.click()}>upload</button>
		</div>
	</header>

	{#if error || notice}
		<div class:error class="status-line">{error || notice}</div>
	{/if}

	<div class="file-workbench">
		<aside class="folder-rail">
			<button class:active={!currentPath} onclick={() => refresh("")}>@/</button>
			{#if listing?.parentPath !== null && listing?.parentPath !== undefined}
				<button onclick={() => refresh(listing?.parentPath ?? "")}>../</button>
			{/if}
			{#each directories as dir}
				<button class:active={dir.path === currentPath} onclick={() => refresh(dir.path)}>
					<span>{dir.name}</span>
				</button>
			{/each}
		</aside>

		<div class="file-list" aria-label="Files">
			<div class="list-head">
				<span>Name</span>
				<span>Size</span>
				<span>Updated</span>
			</div>
			{#if entries.length === 0}
				<div class="empty-row">empty</div>
			{:else}
				{#each entries as entry}
					<button
						class="file-row"
						class:selected={selected?.path === entry.path}
						ondblclick={() => openEntry(entry)}
						onclick={() => selectEntry(entry)}
					>
						<span class="file-name" class:dir={entry.type === "dir"}>
							<span class="kind">{entry.type === "dir" ? "/" : "."}</span>
							<span>{entry.name}</span>
						</span>
						<span>{formatSize(entry.sizeBytes)}</span>
						<span>{formatDate(entry.updatedAt)}</span>
					</button>
				{/each}
			{/if}
		</div>

		<aside class="preview-pane">
			<div class="preview-toolbar">
				<div>
					<strong>{selected?.name ?? "@/"}</strong>
					<small>{selected ? `@/${selected.path}` : "workspace"}</small>
				</div>
				<div class="preview-actions">
					<button onclick={copySelectedPath} disabled={!selected}>copy</button>
					<button onclick={renameSelected} disabled={!selected}>rename</button>
					<button class="danger" onclick={deleteSelected} disabled={!selected}>delete</button>
				</div>
			</div>

			{#if previewLoading}
				<div class="preview-empty">loading</div>
			{:else if !selected}
				<div class="preview-empty">select a file or folder</div>
			{:else if selected.type === "dir"}
				<div class="directory-preview">
					<div class="directory-mark">/</div>
					<dl>
						<div><dt>Type</dt><dd>folder</dd></div>
						<div><dt>Updated</dt><dd>{formatDate(selected.updatedAt)}</dd></div>
						<div><dt>Path</dt><dd>@/{selected.path}</dd></div>
					</dl>
					<button onclick={openSelectedDirectory}>open</button>
				</div>
			{:else if preview?.image}
				<div class="image-preview">
					<img src={rawUrl} alt={selected.name} />
					<dl>
						<div><dt>Type</dt><dd>{preview.mimeType}</dd></div>
						<div><dt>Size</dt><dd>{formatSize(preview.sizeBytes)}</dd></div>
						<div><dt>Updated</dt><dd>{formatDate(preview.updatedAt)}</dd></div>
					</dl>
				</div>
			{:else if preview?.textLike}
				<div class="editor-bar">
					<span>{editorLanguageName} · {formatSize(preview.sizeBytes)}{preview.truncated ? " · truncated preview only" : ""}</span>
					<button onclick={saveSelected} disabled={!dirty || saving || preview.truncated}>{saving ? "saving" : dirty ? "save" : "saved"}</button>
				</div>
				{#if preview.truncated}
					<div class="readonly-note">Large files are preview-only here.</div>
				{/if}
				<div class="file-editor">
					{#key selected.path}
						<MarkdownCodeEditor
							bind:value={editorContent}
							documentId={selected.path}
							filename={selected.name}
							language={editorLanguage}
							disabled={preview.truncated}
							ariaLabel={`File content for ${selected.name}`}
							fillHeight
							onChange={markDirty}
						/>
					{/key}
				</div>
			{:else}
				<div class="preview-empty">
					<a href={rawUrl} target="_blank" rel="noreferrer">open</a>
					<span>{formatSize(selected.sizeBytes)}</span>
				</div>
			{/if}
		</aside>
	</div>
</section>

<style>
	.files-panel {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		background: #0d1110;
		color: var(--text);
		font-family: monospace;
	}

	.files-head,
	.preview-toolbar,
	.editor-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		border-bottom: 1px solid #26332f;
		background: #111716;
	}

	.files-head {
		min-height: 52px;
		padding: 0.55rem 0.75rem;
	}

	.pathbar,
	.head-actions,
	.preview-actions {
		display: flex;
		align-items: center;
		gap: 0.35rem;
		min-width: 0;
	}

	.pathbar {
		overflow: auto;
		color: #73857f;
	}

	button {
		min-height: 2rem;
		border: 1px solid #2b3a35;
		border-radius: 6px;
		background: #151d1a;
		color: #c9ddd5;
		cursor: pointer;
		font: inherit;
		padding: 0.35rem 0.55rem;
		white-space: nowrap;
	}

	button:hover:not(:disabled),
	button.active {
		border-color: #5a8d71;
		background: #1d2a24;
		color: #e9fff4;
	}

	button:disabled {
		cursor: default;
		opacity: 0.45;
	}

	button.danger {
		border-color: #4c2d2d;
		color: #f0a4a4;
	}

	.upload-input {
		display: none;
	}

	.status-line {
		padding: 0.4rem 0.75rem;
		border-bottom: 1px solid #26332f;
		color: #86d99a;
		font-size: 0.82rem;
	}

	.status-line.error {
		color: #ff8a8a;
	}

	.file-workbench {
		display: grid;
		grid-template-columns: minmax(9rem, 0.22fr) minmax(18rem, 0.48fr) minmax(20rem, 0.55fr);
		min-height: 0;
		flex: 1;
	}

	.folder-rail,
	.file-list,
	.preview-pane {
		min-width: 0;
		min-height: 0;
		overflow: auto;
	}

	.folder-rail {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		padding: 0.55rem;
		border-right: 1px solid #26332f;
		background: #0b0f0e;
	}

	.folder-rail button {
		justify-content: flex-start;
		text-align: left;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.list-head,
	.file-row {
		display: grid;
		grid-template-columns: minmax(10rem, 1fr) 6.5rem 12rem;
		gap: 0.65rem;
		align-items: center;
		width: 100%;
		border: 0;
		border-bottom: 1px solid #1d2925;
		border-radius: 0;
		background: transparent;
		color: #b9c9c3;
		text-align: left;
	}

	.list-head {
		position: sticky;
		top: 0;
		z-index: 1;
		padding: 0.5rem 0.7rem;
		background: #101614;
		color: #70837b;
		font-size: 0.74rem;
		text-transform: uppercase;
	}

	.file-row {
		padding: 0.48rem 0.7rem;
	}

	.file-row:hover,
	.file-row.selected {
		background: #15211c;
	}

	.file-name {
		display: flex;
		align-items: center;
		gap: 0.45rem;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.file-name.dir {
		color: #d6f2dd;
	}

	.kind {
		display: inline-grid;
		place-items: center;
		width: 1.2rem;
		color: #7ed39b;
	}

	.empty-row,
	.preview-empty {
		display: grid;
		place-items: center;
		min-height: 10rem;
		color: #687973;
	}

	.preview-pane {
		display: flex;
		flex-direction: column;
		border-left: 1px solid #26332f;
		background: #0e1312;
	}

	.preview-toolbar {
		min-height: 58px;
		padding: 0.55rem 0.65rem;
	}

	.preview-toolbar strong,
	.preview-toolbar small {
		display: block;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.preview-toolbar strong {
		max-width: 18rem;
		color: #f0fff8;
	}

	.preview-toolbar small {
		max-width: 18rem;
		color: #71847d;
		font-size: 0.74rem;
	}

	.editor-bar {
		padding: 0.45rem 0.65rem;
		color: #74867e;
		font-size: 0.78rem;
	}

	.readonly-note {
		padding: 0.45rem 0.65rem;
		border-bottom: 1px solid #26332f;
		color: #e3c46a;
		font-size: 0.78rem;
	}

	.file-editor {
		flex: 1;
		min-height: 0;
		padding: 0.55rem;
		background: #090d0c;
		overflow: hidden;
	}

	.file-editor :global(.editor-shell) {
		border-color: #26332f;
	}

	.image-preview {
		display: grid;
		gap: 0.8rem;
		padding: 0.8rem;
	}

	.directory-preview {
		display: grid;
		align-content: start;
		justify-items: start;
		gap: 0.8rem;
		padding: 0.9rem;
		color: #bfd0ca;
	}

	.directory-mark {
		display: grid;
		place-items: center;
		width: 3rem;
		height: 3rem;
		border: 1px solid #2d4339;
		border-radius: 6px;
		background: #132018;
		color: #88dfa2;
		font-size: 1.6rem;
	}

	.image-preview img {
		max-width: 100%;
		max-height: min(52vh, 34rem);
		object-fit: contain;
		background: #060807;
		border: 1px solid #26332f;
		border-radius: 6px;
	}

	dl {
		display: grid;
		gap: 0.35rem;
	}

	dl div {
		display: grid;
		grid-template-columns: 5rem minmax(0, 1fr);
		gap: 0.5rem;
	}

	dt {
		color: #72847d;
	}

	dd {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	a {
		color: #9fe0b1;
	}

	@media (max-width: 980px) {
		.file-workbench {
			grid-template-columns: 1fr;
		}

		.folder-rail {
			display: none;
		}

		.preview-pane {
			min-height: 45vh;
			border-left: 0;
			border-top: 1px solid #26332f;
		}
	}

	@media (max-width: 640px) {
		.files-head,
		.preview-toolbar {
			align-items: stretch;
			flex-direction: column;
		}

		.head-actions,
		.preview-actions {
			flex-wrap: wrap;
		}

		.list-head,
		.file-row {
			grid-template-columns: minmax(0, 1fr) 5rem;
		}

		.list-head span:last-child,
		.file-row span:last-child {
			display: none;
		}
	}
</style>
