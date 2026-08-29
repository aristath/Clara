package clara.app.ui.screens

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.DriveFileMove
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.automirrored.outlined.NoteAdd
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.FileUpload
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.SaveAlt
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.system.sync.LOCAL_FILE_ENTRY
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.RemoteFileSource
import clara.app.ui.components.QuietCard
import clara.app.ui.files.AndroidWorkspaceFileUiActions
import clara.app.ui.files.PhoneFolderUiActions
import clara.app.ui.files.UPLOAD_DISCARD_FAILURE
import clara.app.ui.files.UploadDiscardPendingException
import clara.app.ui.files.UploadQueueCard
import clara.app.ui.files.WorkspaceFileUiActions
import clara.app.ui.files.resolveUploadCancellation
import clara.app.ui.model.string
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.nio.charset.StandardCharsets
import java.text.DecimalFormat

internal enum class CreateKind { FILE, FOLDER }
private enum class FilesSource { CLARA, PHONE }
private const val ACTIVE_FILE_DETAIL_KEY = "file:active-detail"
private const val ACTIVE_WORKSPACE_CREATE_KEY = "file:create-active"
private const val ACTIVE_WORKSPACE_RENAME_KEY = "file:rename-active"

internal data class WorkspaceCreateTarget(val kind: CreateKind, val directory: String)
internal data class WorkspaceCreateDraft(val name: String = "", val content: String = "")

@Composable
fun FilesScreen(
	repository: ClaraRepository,
	providedActions: WorkspaceFileUiActions? = null,
	providedPhoneActions: PhoneFolderUiActions? = null,
	startOnPhone: Boolean = false,
) {
	var source by rememberSaveable(startOnPhone) { mutableStateOf(if (startOnPhone) FilesSource.PHONE else FilesSource.CLARA) }
	var workspaceDirectory by rememberSaveable { mutableStateOf("") }
	Column(Modifier.fillMaxSize()) {
		TabRow(selectedTabIndex = source.ordinal) {
			Tab(selected = source == FilesSource.CLARA, onClick = { source = FilesSource.CLARA }, text = { Text("Clara") })
			Tab(selected = source == FilesSource.PHONE, onClick = { source = FilesSource.PHONE }, text = { Text("Phone") })
		}
		Box(Modifier.weight(1f)) {
			when (source) {
				FilesSource.CLARA ->
					WorkspaceFilesPane(
						repository = repository,
						providedActions = providedActions,
						currentPath = workspaceDirectory,
						onCurrentPath = { workspaceDirectory = it },
					)
				FilesSource.PHONE -> PhoneFoldersPane(repository, workspaceDirectory, providedPhoneActions)
			}
		}
	}
}

@Composable
private fun WorkspaceFilesPane(
	repository: ClaraRepository,
	providedActions: WorkspaceFileUiActions?,
	currentPath: String,
	onCurrentPath: (String) -> Unit,
) {
	val context = LocalContext.current
	val defaultActions = remember(context) { AndroidWorkspaceFileUiActions(context) }
	val actions = providedActions ?: defaultActions
	val scope = rememberCoroutineScope()
	val revision by repository.revision.collectAsState()
	var query by rememberSaveable { mutableStateOf("") }
	var listing by remember { mutableStateOf<WorkspaceListing?>(null) }
	var openedPath by remember(repository) { mutableStateOf("") }
	LaunchedEffect(repository) { openedPath = repository.loadDraft(ACTIVE_FILE_DETAIL_KEY).orEmpty() }
	var openedEntry by remember { mutableStateOf<WorkspaceEntry?>(null) }
	var openedContent by remember { mutableStateOf<WorkspaceContent?>(null) }
	var editorText by remember { mutableStateOf("") }
	var originalText by remember { mutableStateOf("") }
	var loading by remember { mutableStateOf(true) }
	var error by remember { mutableStateOf<String?>(null) }
	var notice by remember { mutableStateOf<String?>(null) }
	var refresh by remember { mutableIntStateOf(0) }
	var createTarget by remember(repository) { mutableStateOf<WorkspaceCreateTarget?>(null) }
	var renameTarget by remember(repository) { mutableStateOf<WorkspaceEntry?>(null) }
	LaunchedEffect(repository) {
		createTarget = parseStoredWorkspaceCreateTarget(repository.loadDraft(ACTIVE_WORKSPACE_CREATE_KEY))
		renameTarget = parseStoredWorkspaceEntry(repository.loadDraft(ACTIVE_WORKSPACE_RENAME_KEY))
	}
	var deleteTarget by remember { mutableStateOf<WorkspaceEntry?>(null) }
	var downloaded by remember { mutableStateOf<DownloadedFile?>(null) }
	var downloading by remember { mutableStateOf(false) }
	var exportTarget by remember { mutableStateOf<DownloadedFile?>(null) }
	var pendingUploads by remember { mutableStateOf<List<PendingUpload>>(emptyList()) }
	var activeUpload by remember { mutableStateOf<PendingUpload?>(null) }
	var uploadSent by remember { mutableStateOf(0L) }
	var uploadTotal by remember { mutableStateOf(0L) }
	var uploadJob by remember { mutableStateOf<Job?>(null) }
	var showUploadDialog by remember { mutableStateOf(false) }
	var uploadOverwrite by rememberSaveable { mutableStateOf(false) }

	suspend fun openCreate(kind: CreateKind) {
		val target = WorkspaceCreateTarget(kind, currentPath)
		repository.replaceDrafts(mapOf(ACTIVE_WORKSPACE_CREATE_KEY to storedWorkspaceCreateTarget(target))).fold(
			onSuccess = {
				error = null
				createTarget = target
			},
			onFailure = { error = "Couldn’t open the creation form because its recovery state could not be saved locally." },
		)
	}

	suspend fun openRename(entry: WorkspaceEntry) {
		val draftKey = workspaceRenameDraftKey(entry.path)
		repository.replaceDrafts(
			mapOf(
				ACTIVE_WORKSPACE_RENAME_KEY to storedWorkspaceEntry(entry),
				draftKey to (repository.loadDraft(draftKey) ?: entry.path),
			),
		).fold(
			onSuccess = {
				error = null
				renameTarget = entry
			},
			onFailure = { error = "Couldn’t open the rename form because its recovery state could not be saved locally." },
		)
	}

	LaunchedEffect(createTarget?.directory, renameTarget?.path) {
		val targetDirectory = createTarget?.directory ?: renameTarget?.path?.substringBeforeLast('/', "")
		if (targetDirectory != null && currentPath != targetDirectory) onCurrentPath(targetDirectory)
	}

	fun startUpload(pending: PendingUpload) {
		if (pending.discardPending || pending.cancelPending) {
			error = if (pending.discardPending) UPLOAD_DISCARD_FAILURE else "This upload is waiting for Clara to confirm cancellation."
			return
		}
		uploadJob?.cancel()
		activeUpload = pending
		uploadSent = 0
		uploadTotal = pending.file.length()
		error = null
		uploadJob =
			scope.launch {
				val result =
					withContext(Dispatchers.IO) {
						repository.upload(pending) { sent, total ->
							scope.launch {
								if (activeUpload?.uploadId == pending.uploadId) {
									uploadSent = sent
									uploadTotal = total
								}
							}
						}
					}
				if (result.isSuccess) {
					val cleanup = runCatching { withContext(Dispatchers.IO) { actions.discardUpload(pending.uploadId) } }
					pendingUploads =
						if (cleanup.isSuccess) pendingUploads.filterNot { it.uploadId == pending.uploadId }
						else pendingUploads.map { if (it.uploadId == pending.uploadId) it.copy(discardPending = cleanup.exceptionOrNull() is UploadDiscardPendingException) else it }
					parseWorkspaceEntry(result.getOrNull()?.result)?.let { entry ->
						listing = listing?.apply(WorkspaceMutation.Create(entry))
					}
					notice =
						if (cleanup.isSuccess) "${pending.filename} uploaded to Clara"
						else "${pending.filename} uploaded; its private staged copy still needs deletion"
					error = cleanup.exceptionOrNull()?.message
					refresh += 1
				} else {
					error = result.exceptionOrNull()?.message ?: "Upload failed"
					notice = "Upload kept on this phone — tap Retry when ready"
				}
				activeUpload = null
				uploadJob = null
				if (result.isSuccess) pendingUploads.firstOrNull { it.completedResult != null && !it.discardPending && !it.cancelPending }?.let(::startUpload)
			}
	}

	fun discardUpload(pending: PendingUpload) {
		scope.launch {
			val wasActive = activeUpload?.uploadId == pending.uploadId
			if (wasActive) uploadJob?.cancelAndJoin()
			if (pendingUploads.none { it.uploadId == pending.uploadId } && activeUpload?.uploadId != pending.uploadId) return@launch
			activeUpload = null
			uploadJob = null
			if ((wasActive || pending.cancelPending) && !pending.discardPending) {
				val cancellation = withContext(Dispatchers.IO) { repository.cancelUpload(pending.uploadId) }
				if (cancellation.isFailure) {
					error = "Couldn’t save the upload cancellation on this phone. Free storage and try again."
					return@launch
				}
				val resolution = resolveUploadCancellation(pending, cancellation.getOrThrow())
				pendingUploads =
					if (resolution.pending == null) pendingUploads.filterNot { it.uploadId == pending.uploadId }
					else pendingUploads.map { if (it.uploadId == pending.uploadId) resolution.pending else it }
				notice = resolution.notice
				error = resolution.error
				resolution.completed?.let(::startUpload)
				return@launch
			}
			val deletion = runCatching { withContext(Dispatchers.IO) { actions.discardUpload(pending.uploadId) } }
			pendingUploads =
				if (deletion.isSuccess) pendingUploads.filterNot { it.uploadId == pending.uploadId }
				else pendingUploads.map {
					if (it.uploadId == pending.uploadId && deletion.exceptionOrNull() is UploadDiscardPendingException) it.copy(discardPending = true) else it
				}
			if (deletion.isSuccess) {
				notice = "Upload discarded"
				error = null
			} else {
				notice = null
				error = deletion.exceptionOrNull()?.message ?: UPLOAD_DISCARD_FAILURE
			}
		}
	}

	val exportLauncher =
		rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("*/*")) { destination ->
			val target = exportTarget
			exportTarget = null
			if (destination != null && target != null) {
				scope.launch {
					runCatching { actions.export(target, destination) }
						.onSuccess { notice = "Saved ${target.displayName} to your phone"; error = null }
						.onFailure { error = it.message ?: "Could not save the file" }
				}
			}
		}
	val uploadLauncher =
		rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
			if (uri != null) {
				scope.launch {
					val staged = runCatching { actions.stageUpload(uri, currentPath, uploadOverwrite) }
					staged.onSuccess { pending ->
						pendingUploads = (pendingUploads.filterNot { it.uploadId == pending.uploadId } + pending)
						startUpload(pending)
					}.onFailure { error = it.message ?: "Could not prepare the selected document" }
				}
			}
		}

	suspend fun closeFile() {
		repository.replaceDrafts(mapOf(ACTIVE_FILE_DETAIL_KEY to null)).fold(
			onSuccess = {
				openedPath = ""
				openedEntry = null
				openedContent = null
				editorText = ""
				originalText = ""
				downloaded = null
				downloading = false
				error = null
			},
			onFailure = { error = "Couldn’t close this file because its recovery state could not be saved locally." },
		)
	}

	suspend fun openFile(entry: WorkspaceEntry) {
		repository.replaceDrafts(mapOf(ACTIVE_FILE_DETAIL_KEY to entry.path)).fold(
			onSuccess = {
				notice = null
				error = null
				openedEntry = entry
				openedPath = entry.path
			},
			onFailure = { error = "Couldn’t open this file because its recovery state could not be saved locally." },
		)
	}

	LaunchedEffect(actions, revision) {
		if (activeUpload == null) {
			pendingUploads = runCatching { actions.pendingUploads() }.getOrDefault(emptyList())
			pendingUploads.firstOrNull { it.completedResult != null && !it.discardPending && !it.cancelPending }?.let(::startUpload)
		}
	}

	BackHandler(enabled = openedPath.isNotEmpty() || currentPath.isNotEmpty()) {
		if (openedPath.isNotEmpty()) {
			scope.launch { closeFile() }
		} else {
			onCurrentPath(listing?.parentPath.orEmpty())
			query = ""
		}
	}

	LaunchedEffect(currentPath, refresh, revision) {
		loading = true
		error = null
		val result = repository.read("files.list", buildJsonObject { put("path", currentPath) })
		val parsed = parseWorkspaceListing(result.getOrNull() as? JsonObject)
		if (parsed != null) {
			listing = parsed
		} else {
			error = result.exceptionOrNull()?.message ?: "Clara returned an invalid file listing"
		}
		loading = false
	}

	LaunchedEffect(openedPath) {
		val path = openedPath.takeIf(String::isNotBlank) ?: return@LaunchedEffect
		val storedDraft = repository.loadDraft(fileDraftKey(path))
		if (openedEntry?.path != path) {
			openedEntry = fallbackWorkspaceEntry(path, storedDraft != null)
			if (storedDraft != null) {
				openedContent = fallbackWorkspaceContent(path)
				editorText = storedDraft
				originalText = ""
				notice = "Unsaved draft restored"
			}
		}
		loading = true
		error = null
		val result = repository.read("files.read", buildJsonObject { put("path", path) })
		val parsed = parseWorkspaceContent(result.getOrNull() as? JsonObject)
		if (parsed != null) {
			openedEntry = parsed.toWorkspaceEntry()
			openedContent = parsed
			originalText = parsed.content
			editorText = storedDraft ?: parsed.content
			if (editorText != parsed.content) notice = "Unsaved draft restored"
		} else {
			error = result.exceptionOrNull()?.message ?: "Clara returned invalid file content"
		}
		loading = false
	}
	if (openedPath.isNotBlank() && openedEntry == null) {
		DetailRestoringHeader("Restoring file", "Back to files") { scope.launch { closeFile() } }
		return
	}

	if (openedPath.isNotBlank()) {
		FileDetail(
			entry = openedEntry ?: return,
			content = openedContent,
			text = editorText,
			dirty = editorText != originalText,
			onText = { next ->
				editorText = next
				val content = openedContent
				if (content != null) clara.app.ui.DurableUiWrites.launch {
					if (repository.replaceDrafts(mapOf(fileDraftKey(content.path) to next.takeIf { it != originalText })).isFailure) {
						error = "Couldn’t save this file draft locally. Free storage and try again."
					} else if (error?.startsWith("Couldn’t save this file draft") == true) error = null
				}
			},
			loading = loading,
			downloading = downloading,
			downloaded = downloaded,
			error = error,
			notice = notice,
			onBack = { scope.launch { closeFile() } },
			onDownload = {
				val entry = openedEntry ?: return@FileDetail
				downloading = true
				error = null
				scope.launch {
					val result = withContext(Dispatchers.IO) { repository.download(RemoteFile(RemoteFileSource.WORKSPACE, entry.path)) }
					if (openedEntry?.path == entry.path) {
						downloading = false
						downloaded = result.getOrNull()
						if (result.isFailure) error = result.exceptionOrNull()?.message ?: "Download failed"
					}
				}
			},
			onOpen = { downloaded?.let { file -> runCatching { actions.open(file) }.onFailure { error = it.message } } },
			onShare = { downloaded?.let { file -> runCatching { actions.share(file) }.onFailure { error = it.message } } },
			onExport = {
				downloaded?.let { file ->
					exportTarget = file
					exportLauncher.launch(file.displayName)
				}
			},
			onSave = { scope.launch {
				val content = openedContent ?: return@launch
				if (content.truncated) return@launch
				val queued =
					repository.mutateWithDraftUpdates(
						"file.write",
						buildJsonObject { put("path", content.path); put("content", editorText) },
						mapOf(fileDraftKey(content.path) to null),
					)
				if (queued.isSuccess) {
					originalText = editorText
					notice = if (repository.connection.value.connected) "Save queued — syncing with Clara" else "Saved offline — Clara will receive it when connected"
					error = null
				} else {
					error = queued.exceptionOrNull()?.message ?: "Could not queue the save"
				}
			} },
		)
		return
	}

	LazyColumn(
		modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
		verticalArrangement = Arrangement.spacedBy(10.dp),
	) {
		item {
			Row(
				Modifier.fillMaxWidth().padding(top = 12.dp),
				verticalAlignment = Alignment.CenterVertically,
				horizontalArrangement = Arrangement.spacedBy(8.dp),
			) {
				if (listing?.parentPath != null) {
					IconButton(onClick = { onCurrentPath(listing?.parentPath.orEmpty()); query = "" }) {
						Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Parent folder")
					}
				}
				Column(Modifier.weight(1f)) {
					Text(if (currentPath.isEmpty()) "Workspace" else currentPath.substringAfterLast('/'), style = MaterialTheme.typography.headlineSmall)
					Text(
						if (currentPath.isEmpty()) "Clara's shared files" else "@/$currentPath",
						style = MaterialTheme.typography.labelMedium,
						fontFamily = FontFamily.Monospace,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
				IconButton(onClick = { refresh += 1 }, enabled = !loading) {
					Icon(Icons.Outlined.Refresh, contentDescription = "Refresh files")
				}
			}
		}
		item {
			OutlinedTextField(
				value = query,
				onValueChange = { query = it },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Search this folder") },
				leadingIcon = { Icon(Icons.Outlined.Search, contentDescription = null) },
				singleLine = true,
			)
		}
		item {
			Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
				OutlinedButton(onClick = { scope.launch { openCreate(CreateKind.FOLDER) } }, modifier = Modifier.weight(1f)) {
					Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
						Icon(Icons.Outlined.CreateNewFolder, contentDescription = null)
						Text("New folder")
					}
				}
				Button(onClick = { scope.launch { openCreate(CreateKind.FILE) } }, modifier = Modifier.weight(1f)) {
					Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
						Icon(Icons.AutoMirrored.Outlined.NoteAdd, contentDescription = null)
						Text("New file")
					}
				}
			}
		}
		item {
			OutlinedButton(onClick = { showUploadDialog = true }, modifier = Modifier.fillMaxWidth()) {
				Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
					Icon(Icons.Outlined.FileUpload, contentDescription = null)
					Text("Upload document")
				}
			}
		}
		if (createTarget == null && renameTarget == null && deleteTarget == null) {
			error?.let { item { Text(it, color = MaterialTheme.colorScheme.error) } }
		}
		notice?.let { item { Text(it, color = MaterialTheme.colorScheme.primary) } }
		val visibleUploads = pendingUploads.filter { it.path?.substringBeforeLast('/', "") == currentPath }
		if (visibleUploads.isNotEmpty()) {
			item { Text("Phone uploads", style = MaterialTheme.typography.titleMedium) }
			items(visibleUploads, key = { "upload:${it.uploadId}" }) { pending ->
				UploadQueueCard(
					pending = pending,
					active = activeUpload?.uploadId == pending.uploadId,
					sent = uploadSent,
					total = uploadTotal,
					onRetry = { startUpload(pending) },
					onDiscard = { discardUpload(pending) },
				)
			}
		}
		if (loading && listing == null) {
			item { Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }
		} else {
			val rows = listing?.filtered(query).orEmpty()
			if (rows.isEmpty()) {
				item {
					Text(
						if (query.isBlank()) "This folder is empty." else "No files match “${query.trim()}”.",
						color = MaterialTheme.colorScheme.onSurfaceVariant,
						modifier = Modifier.padding(vertical = 24.dp),
					)
				}
			} else {
				items(rows, key = { it.path }) { entry ->
					WorkspaceRow(
						entry = entry,
						onOpen = {
							if (entry.directory) {
								onCurrentPath(entry.path)
								query = ""
							} else {
								scope.launch { openFile(entry) }
							}
						},
						onRename = { scope.launch { openRename(entry) } },
						onDelete = { error = null; deleteTarget = entry },
					)
				}
			}
		}
		item { Spacer(Modifier.height(16.dp)) }
	}

	createTarget?.let { target ->
		val draftKey = workspaceCreateDraftKey(target)
		var initialCreate by remember(draftKey) { mutableStateOf<WorkspaceCreateDraft?>(null) }
		LaunchedEffect(draftKey) { initialCreate = parseStoredWorkspaceCreateDraft(repository.loadDraft(draftKey)) ?: WorkspaceCreateDraft() }
		initialCreate?.let { loaded -> CreateWorkspaceDialog(
			kind = target.kind,
			initial = loaded,
			operationError = error,
			onDraft = {
				repository.replaceDrafts(mapOf(draftKey to storedWorkspaceCreateDraft(it))).fold(
					onSuccess = { error = null; true },
					onFailure = {
						error = "Couldn’t save this creation draft locally. Free storage and try again."
						false
					},
				)
			},
			onClose = { scope.launch {
				repository.replaceDrafts(mapOf(ACTIVE_WORKSPACE_CREATE_KEY to null)).fold(
					onSuccess = { error = null; createTarget = null },
					onFailure = { error = "Couldn’t close this creation form because its recovery state could not be saved locally." },
				)
			} },
			onDiscard = { scope.launch {
				repository.replaceDrafts(mapOf(draftKey to null, ACTIVE_WORKSPACE_CREATE_KEY to null)).fold(
					onSuccess = { error = null; createTarget = null },
					onFailure = { error = "Couldn’t discard this creation draft locally. Free storage and try again." },
				)
			} },
			onCreate = { name, content ->
				scope.launch {
				val pathResult = runCatching { workspaceChildPath(target.directory, name) }
				if (pathResult.isFailure) {
					error = pathResult.exceptionOrNull()?.message
					return@launch
				}
				val path = pathResult.getOrThrow()
				val op = if (target.kind == CreateKind.FOLDER) "file.mkdir" else "file.create"
				val payload = buildJsonObject { put("path", path); if (target.kind == CreateKind.FILE) put("content", content) }
				val queued =
					repository.mutateWithDraftUpdates(
						op,
						payload,
						mapOf(draftKey to null, ACTIVE_WORKSPACE_CREATE_KEY to null),
					)
				if (queued.isSuccess) {
					val extension = name.substringAfterLast('.', "").lowercase().let { if (it.isEmpty()) "" else ".$it" }
					val entry =
						WorkspaceEntry(
							name.trim(),
							path,
							target.kind == CreateKind.FOLDER,
							if (target.kind == CreateKind.FILE) content.toByteArray(StandardCharsets.UTF_8).size.toLong() else null,
							null,
							if (target.kind == CreateKind.FILE) extension else "",
							target.kind == CreateKind.FILE,
							false,
						)
					listing = listing?.apply(WorkspaceMutation.Create(entry))
					notice = if (repository.connection.value.connected) "Creation queued" else "Created offline — syncing when connected"
					error = null
					createTarget = null
				} else {
					error = "Could not save the creation locally. Try again."
				}
				}
			},
		)
		}
	}

	renameTarget?.let { entry ->
		val draftKey = workspaceRenameDraftKey(entry.path)
		var initialRename by remember(draftKey) { mutableStateOf<String?>(null) }
		LaunchedEffect(draftKey) { initialRename = repository.loadDraft(draftKey) ?: entry.path }
		initialRename?.let { loaded -> RenameWorkspaceDialog(
			entry = entry,
			initialPath = loaded,
			operationError = error,
			onDraft = {
				repository.replaceDrafts(mapOf(draftKey to it)).fold(
					onSuccess = { error = null; true },
					onFailure = {
						error = "Couldn’t save this rename draft locally. Free storage and try again."
						false
					},
				)
			},
			onClose = { scope.launch {
				repository.replaceDrafts(mapOf(ACTIVE_WORKSPACE_RENAME_KEY to null)).fold(
					onSuccess = { error = null; renameTarget = null },
					onFailure = { error = "Couldn’t close this rename form because its recovery state could not be saved locally." },
				)
			} },
			onDiscard = { scope.launch {
				repository.replaceDrafts(mapOf(draftKey to null, ACTIVE_WORKSPACE_RENAME_KEY to null)).fold(
					onSuccess = { error = null; renameTarget = null },
					onFailure = { error = "Couldn’t discard this rename draft locally. Free storage and try again." },
				)
			} },
			onRename = { rawPath ->
				scope.launch {
				val pathResult = runCatching { normalizeWorkspacePath(rawPath) }
				if (pathResult.isFailure) {
					error = pathResult.exceptionOrNull()?.message
					return@launch
				}
				val nextPath = pathResult.getOrThrow()
				if (nextPath == entry.path) {
					repository.replaceDrafts(mapOf(draftKey to null, ACTIVE_WORKSPACE_RENAME_KEY to null)).fold(
						onSuccess = { error = null; renameTarget = null },
						onFailure = { error = "Couldn’t discard this unchanged rename locally. Free storage and try again." },
					)
					return@launch
				}
				val queued =
					repository.mutateWithDraftUpdates(
						"file.rename",
						buildJsonObject {
							put("path", entry.path)
							put("nextPath", nextPath)
							put(
								LOCAL_FILE_ENTRY,
								buildJsonObject {
									put("name", entry.name)
									put("path", entry.path)
									put("type", if (entry.directory) "dir" else "file")
									entry.sizeBytes?.let { put("sizeBytes", it) }
									entry.updatedAt?.let { put("updatedAt", it) }
									put("extension", entry.extension)
									put("textLike", entry.textLike)
									put("image", entry.image)
								},
							)
						},
						mapOf(draftKey to null, ACTIVE_WORKSPACE_RENAME_KEY to null),
					)
				if (queued.isSuccess) {
					listing = listing?.apply(WorkspaceMutation.Rename(entry.path, nextPath))
					notice = "Rename or move queued"
					error = null
					renameTarget = null
				} else {
					error = "Could not save the rename locally. Try again."
				}
				}
			},
		)
		}
	}

	deleteTarget?.let { entry ->
		AlertDialog(
			onDismissRequest = { error = null; deleteTarget = null },
			title = { Text("Delete ${entry.name}?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text(if (entry.directory) "The folder and everything inside it will be deleted from Clara." else "This file will be deleted from Clara.")
					error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				TextButton(
					onClick = { scope.launch {
						val queued = repository.mutate("file.delete", buildJsonObject { put("path", entry.path) })
						if (queued.isSuccess) {
							listing = listing?.apply(WorkspaceMutation.Delete(entry.path))
							notice = "Deletion queued"
							error = null
							deleteTarget = null
						} else {
							error = "Could not save the deletion locally. Try again."
						}
					} },
				) { Text("Delete", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { error = null; deleteTarget = null }) { Text("Cancel") } },
		)
	}

	if (showUploadDialog) {
		AlertDialog(
			onDismissRequest = { showUploadDialog = false },
			title = { Text("Upload to Clara") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("The selected document will be uploaded to ${if (currentPath.isBlank()) "the workspace root" else "@/$currentPath"}.")
					Row(verticalAlignment = Alignment.CenterVertically) {
						Checkbox(checked = uploadOverwrite, onCheckedChange = { uploadOverwrite = it })
						Text("Replace a file with the same name")
					}
				}
			},
			confirmButton = {
				TextButton(
					onClick = {
						showUploadDialog = false
						uploadLauncher.launch(arrayOf("*/*"))
					},
				) { Text("Choose document") }
			},
			dismissButton = { TextButton(onClick = { showUploadDialog = false }) { Text("Cancel") } },
		)
	}
}

@Composable
private fun WorkspaceRow(
	entry: WorkspaceEntry,
	onOpen: () -> Unit,
	onRename: () -> Unit,
	onDelete: () -> Unit,
) {
	var menu by remember { mutableStateOf(false) }
	QuietCard(onClick = onOpen) {
		Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
			Icon(fileIcon(entry), contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(28.dp))
			Column(Modifier.weight(1f)) {
				Text(entry.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
				Text(
					if (entry.directory) "Folder" else formatFileSize(entry.sizeBytes ?: 0),
					style = MaterialTheme.typography.bodySmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
			Box {
				IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, contentDescription = "Actions for ${entry.name}") }
				DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
					DropdownMenuItem(
						text = { Text("Rename or move") },
						leadingIcon = { Icon(Icons.AutoMirrored.Outlined.DriveFileMove, contentDescription = null) },
						onClick = { menu = false; onRename() },
					)
					DropdownMenuItem(
						text = { Text("Delete") },
						onClick = { menu = false; onDelete() },
					)
				}
			}
		}
	}
}

@Composable
private fun FileDetail(
	entry: WorkspaceEntry,
	content: WorkspaceContent?,
	text: String,
	dirty: Boolean,
	onText: (String) -> Unit,
	loading: Boolean,
	downloading: Boolean,
	downloaded: DownloadedFile?,
	error: String?,
	notice: String?,
	onBack: () -> Unit,
	onSave: () -> Unit,
	onDownload: () -> Unit,
	onOpen: () -> Unit,
	onShare: () -> Unit,
	onExport: () -> Unit,
) {
	Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
		Row(verticalAlignment = Alignment.CenterVertically) {
			IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back to files") }
			Column(Modifier.weight(1f)) {
				Text(entry.name, style = MaterialTheme.typography.titleLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
				Text("@/${entry.path}", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace)
			}
		}
		error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
		notice?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
		when {
			loading && content == null -> Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
			!entry.textLike -> {
				QuietCard {
					Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
						Icon(fileIcon(entry), contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(40.dp))
						Text("Binary file", style = MaterialTheme.typography.titleMedium)
						Text(formatFileSize(entry.sizeBytes ?: 0), color = MaterialTheme.colorScheme.onSurfaceVariant)
					}
				}
			}
			content != null -> {
				if (content.truncated) {
					Text("This file is larger than the safe editor limit. The visible prefix is read-only.", color = MaterialTheme.colorScheme.error)
				}
				OutlinedTextField(
					value = text,
					onValueChange = onText,
					modifier = Modifier.fillMaxWidth().weight(1f),
					readOnly = content.truncated,
					textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
					label = { Text(if (content.truncated) "Read-only prefix" else "File contents") },
				)
				Button(onClick = onSave, enabled = !content.truncated && dirty, modifier = Modifier.fillMaxWidth()) {
					Text("Save to Clara")
				}
			}
		}
		DownloadActions(
			downloading = downloading,
			downloaded = downloaded,
			onDownload = onDownload,
			onOpen = onOpen,
			onShare = onShare,
			onExport = onExport,
		)
	}
}

@Composable
private fun DownloadActions(
	downloading: Boolean,
	downloaded: DownloadedFile?,
	onDownload: () -> Unit,
	onOpen: () -> Unit,
	onShare: () -> Unit,
	onExport: () -> Unit,
) {
	if (downloaded == null) {
		OutlinedButton(onClick = onDownload, enabled = !downloading, modifier = Modifier.fillMaxWidth()) {
			Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
				if (downloading) {
					CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
					Text("Downloading…")
				} else {
					Icon(Icons.Outlined.Download, contentDescription = null)
					Text("Download verified copy")
				}
			}
		}
	} else {
		Text("Verified on this phone · ${formatFileSize(downloaded.sizeBytes)}", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
		Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
			OutlinedButton(onClick = onOpen, modifier = Modifier.weight(1f)) {
				Column(horizontalAlignment = Alignment.CenterHorizontally) {
					Icon(Icons.AutoMirrored.Outlined.OpenInNew, contentDescription = null)
					Text("Open")
				}
			}
			OutlinedButton(onClick = onShare, modifier = Modifier.weight(1f)) {
				Column(horizontalAlignment = Alignment.CenterHorizontally) {
					Icon(Icons.Outlined.Share, contentDescription = null)
					Text("Share")
				}
			}
			OutlinedButton(onClick = onExport, modifier = Modifier.weight(1f)) {
				Column(horizontalAlignment = Alignment.CenterHorizontally) {
					Icon(Icons.Outlined.SaveAlt, contentDescription = null)
					Text("Save")
				}
			}
		}
	}
}

@Composable
private fun CreateWorkspaceDialog(
	kind: CreateKind,
	initial: WorkspaceCreateDraft,
	operationError: String?,
	onDraft: suspend (WorkspaceCreateDraft) -> Boolean,
	onClose: () -> Unit,
	onDiscard: () -> Unit,
	onCreate: (name: String, content: String) -> Unit,
) {
	var draft by remember(initial) { mutableStateOf(initial) }
	fun updateDraft(value: WorkspaceCreateDraft) {
		draft = value
		clara.app.ui.DurableUiWrites.launch { onDraft(value) }
	}
	AlertDialog(
		onDismissRequest = onClose,
		title = { Text(if (kind == CreateKind.FOLDER) "New folder" else "New text file") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
				OutlinedTextField(draft.name, { updateDraft(draft.copy(name = it)) }, label = { Text("Name") }, singleLine = true)
				if (kind == CreateKind.FILE) {
					OutlinedTextField(draft.content, { updateDraft(draft.copy(content = it)) }, label = { Text("Initial contents") }, minLines = 4)
				}
				operationError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = { onCreate(draft.name, draft.content) }) { Text("Create") } },
		dismissButton = { TextButton(onClick = onDiscard) { Text("Cancel") } },
	)
}

@Composable
private fun RenameWorkspaceDialog(
	entry: WorkspaceEntry,
	initialPath: String,
	operationError: String?,
	onDraft: suspend (String) -> Boolean,
	onClose: () -> Unit,
	onDiscard: () -> Unit,
	onRename: (path: String) -> Unit,
) {
	var path by remember(initialPath) { mutableStateOf(initialPath) }
	fun updatePath(value: String) {
		path = value
		clara.app.ui.DurableUiWrites.launch { onDraft(value) }
	}
	AlertDialog(
		onDismissRequest = onClose,
		title = { Text("Rename or move") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				Text("Enter a path relative to Clara's workspace.", color = MaterialTheme.colorScheme.onSurfaceVariant)
				OutlinedTextField(path, ::updatePath, label = { Text("Destination path") }, singleLine = true)
				operationError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			}
		},
		confirmButton = { TextButton(onClick = { onRename(path) }) { Text("Move") } },
		dismissButton = { TextButton(onClick = onDiscard) { Text("Cancel") } },
	)
}

private fun fileIcon(entry: WorkspaceEntry): ImageVector =
	when {
		entry.directory -> Icons.Outlined.Folder
		entry.image -> Icons.Outlined.Image
		entry.textLike -> Icons.Outlined.Description
		else -> Icons.AutoMirrored.Outlined.InsertDriveFile
	}

internal fun storedWorkspaceCreateTarget(target: WorkspaceCreateTarget): String =
	buildJsonObject {
		put("kind", target.kind.name)
		put("directory", target.directory)
	}.toString()

internal fun parseStoredWorkspaceCreateTarget(value: String?): WorkspaceCreateTarget? =
	runCatching {
		val objectValue = Json.parseToJsonElement(value ?: return null).jsonObject
		WorkspaceCreateTarget(
			kind = CreateKind.valueOf(objectValue.string("kind") ?: return null),
			directory = objectValue.string("directory") ?: return null,
		)
	}.getOrNull()

internal fun workspaceCreateDraftKey(target: WorkspaceCreateTarget): String =
	"file:create:${target.kind.name}:${target.directory}"

internal fun storedWorkspaceCreateDraft(draft: WorkspaceCreateDraft): String =
	buildJsonObject {
		put("name", draft.name)
		put("content", draft.content)
	}.toString()

internal fun parseStoredWorkspaceCreateDraft(value: String?): WorkspaceCreateDraft? =
	runCatching {
		val objectValue = Json.parseToJsonElement(value ?: return null).jsonObject
		WorkspaceCreateDraft(
			name = objectValue.string("name").orEmpty(),
			content = objectValue.string("content").orEmpty(),
		)
	}.getOrNull()

internal fun storedWorkspaceEntry(entry: WorkspaceEntry): String =
	buildJsonObject {
		put("name", entry.name)
		put("path", entry.path)
		put("type", if (entry.directory) "dir" else "file")
		entry.sizeBytes?.let { put("sizeBytes", it) }
		entry.updatedAt?.let { put("updatedAt", it) }
		put("extension", entry.extension)
		put("textLike", entry.textLike)
		put("image", entry.image)
	}.toString()

internal fun parseStoredWorkspaceEntry(value: String?): WorkspaceEntry? =
	runCatching { parseWorkspaceEntry(Json.parseToJsonElement(value ?: return null).jsonObject) }.getOrNull()

internal fun workspaceRenameDraftKey(path: String): String = "file:rename:$path"

private fun fileDraftKey(path: String): String = "file:$path"

private fun fallbackWorkspaceEntry(path: String, textLike: Boolean): WorkspaceEntry =
	WorkspaceEntry(
		name = path.substringAfterLast('/'),
		path = path,
		directory = false,
		sizeBytes = null,
		updatedAt = null,
		extension = path.substringAfterLast('.', "").let { if (it.isBlank()) "" else ".$it" },
		textLike = textLike,
		image = false,
	)

private fun fallbackWorkspaceContent(path: String): WorkspaceContent =
	WorkspaceContent(
		path = path,
		name = path.substringAfterLast('/'),
		sizeBytes = 0,
		updatedAt = "",
		mimeType = "text/plain; charset=utf-8",
		textLike = true,
		image = false,
		content = "",
		truncated = false,
	)

private fun WorkspaceContent.toWorkspaceEntry(): WorkspaceEntry =
	WorkspaceEntry(
		name = name,
		path = path,
		directory = false,
		sizeBytes = sizeBytes,
		updatedAt = updatedAt,
		extension = path.substringAfterLast('.', "").let { if (it.isBlank()) "" else ".$it" },
		textLike = textLike,
		image = image,
	)

@Composable
private fun DetailRestoringHeader(title: String, backDescription: String, onBack: () -> Unit) {
	Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
		Row(verticalAlignment = Alignment.CenterVertically) {
			IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = backDescription) }
			Text(title, style = MaterialTheme.typography.titleLarge)
		}
		Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
	}
}

internal fun formatFileSize(bytes: Long): String {
	if (bytes < 1024) return "$bytes B"
	val units = arrayOf("KB", "MB", "GB")
	var value = bytes.toDouble()
	var unit = -1
	while (value >= 1024 && unit < units.lastIndex) {
		value /= 1024
		unit += 1
	}
	return "${DecimalFormat("0.#").format(value)} ${units[unit]}"
}
