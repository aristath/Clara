package clara.app.ui.screens

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.NoteAdd
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.FileUpload
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.system.files.LinkedPhoneFolder
import clara.app.system.files.PendingUpload
import clara.app.system.files.PhoneFolderDocument
import clara.app.system.files.PhoneFolderException
import clara.app.system.files.PhoneFolderListing
import clara.app.system.files.PhoneFolderState
import clara.app.system.files.phoneFolderErrorMessage
import clara.app.ui.files.AndroidPhoneFolderUiActions
import clara.app.ui.files.OpenPhoneFolderContract
import clara.app.ui.files.PhoneFolderUiActions
import clara.app.ui.files.UPLOAD_DISCARD_FAILURE
import clara.app.ui.files.UploadDiscardPendingException
import clara.app.ui.files.UploadQueueCard
import clara.app.ui.files.resolveUploadCancellation
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.nio.charset.StandardCharsets
import java.security.MessageDigest

private enum class PhoneCreateKind { FILE, FOLDER }

private data class PhoneTextEditor(
	val document: PhoneFolderDocument,
	val original: String,
	val text: String,
	val conflict: Boolean = false,
)

@Composable
internal fun PhoneFoldersPane(
	repository: ClaraRepository,
	workspaceDirectory: String,
	providedActions: PhoneFolderUiActions? = null,
) {
	val context = LocalContext.current
	val actions = providedActions ?: remember(context) { AndroidPhoneFolderUiActions(context) }
	val scope = rememberCoroutineScope()
	val revision by repository.revision.collectAsState()
	var folders by remember { mutableStateOf<List<LinkedPhoneFolder>>(emptyList()) }
	var loadingFolders by remember { mutableStateOf(true) }
	var activeFolderId by rememberSaveable { mutableStateOf<String?>(null) }
	val directoryStack = remember { mutableStateListOf<PhoneFolderDocument>() }
	var listing by remember { mutableStateOf<PhoneFolderListing?>(null) }
	var query by rememberSaveable { mutableStateOf("") }
	var refresh by remember { mutableIntStateOf(0) }
	var error by remember { mutableStateOf<String?>(null) }
	var notice by remember { mutableStateOf<String?>(null) }
	var reconnecting by remember { mutableStateOf<LinkedPhoneFolder?>(null) }
	var unlinking by remember { mutableStateOf<LinkedPhoneFolder?>(null) }
	var createKind by remember { mutableStateOf<PhoneCreateKind?>(null) }
	var renameTarget by remember { mutableStateOf<PhoneFolderDocument?>(null) }
	var deleteTarget by remember { mutableStateOf<PhoneFolderDocument?>(null) }
	var editor by remember { mutableStateOf<PhoneTextEditor?>(null) }
	var editorLoading by remember { mutableStateOf(false) }
	var editorError by remember { mutableStateOf<String?>(null) }
	var editorExitRequested by remember { mutableStateOf(false) }
	var pendingUploads by remember { mutableStateOf<List<PendingUpload>>(emptyList()) }
	var activeUpload by remember { mutableStateOf<PendingUpload?>(null) }
	var uploadSent by remember { mutableStateOf(0L) }
	var uploadTotal by remember { mutableStateOf(0L) }
	var uploadJob by remember { mutableStateOf<Job?>(null) }

	fun reloadFolders() {
		refresh += 1
	}

	fun reloadDirectory() {
		refresh += 1
	}

	fun updateEditor(next: PhoneTextEditor?): Boolean {
		next ?: return false
		editor = next
		clara.app.ui.DurableUiWrites.launch {
			if (persistPhoneTextState(repository, next).isFailure) {
				editorError = "Couldn’t save this phone-file draft securely. Free storage and try again."
			} else if (editorError?.startsWith("Couldn’t save this phone-file draft") == true) editorError = null
		}
		return true
	}

	fun leaveFolder() {
		activeFolderId = null
		directoryStack.clear()
		listing = null
		query = ""
		error = null
		notice = null
		reloadFolders()
	}

	suspend fun finishClosingEditor(discardDraft: Boolean): Boolean {
		val current = editor
		val updates = buildMap {
			put(PHONE_TEXT_ACTIVE_DETAIL, null)
			if (discardDraft && current != null) put(phoneTextDraftKey(current.document.uri), null)
		}
		if (repository.replaceSensitiveDrafts(updates).isFailure) {
			editorError = "Couldn’t ${if (discardDraft) "discard" else "close"} this phone-file draft securely. Free storage and try again."
			return false
		}
		editor = null
		editorError = null
		editorExitRequested = false
		return true
	}

	fun closeEditor() {
		val current = editor
		if (current != null && (current.text != current.original || current.conflict)) {
			editorExitRequested = true
		} else {
			scope.launch { finishClosingEditor(discardDraft = true) }
		}
	}

	fun openDocument(document: PhoneFolderDocument) {
		error = null
		notice = null
		if (!document.textLike) {
			runCatching { actions.open(document) }.onFailure { error = it.message ?: "No app can open ${document.displayName}" }
			return
		}
		editorLoading = true
		scope.launch {
			val result = runCatching { withContext(Dispatchers.IO) { actions.readText(document.folderId, document.uri) } }
			editorLoading = false
			result.onSuccess { text ->
				val saved = repository.loadSensitiveDraft(phoneTextDraftKey(document.uri))?.let(::parsePhoneTextDraft)
				val recoveredCompletedWrite = saved != null && saved.text == text
				val opened =
					PhoneTextEditor(
						document,
						text,
						if (recoveredCompletedWrite) text else saved?.text ?: text,
						conflict = !recoveredCompletedWrite && (saved?.conflict == true || (saved != null && saved.original != text)),
					)
				if (updateEditor(opened)) {
					if (opened.conflict) editorError = "This file changed outside Clara. Review both versions before replacing it."
				} else {
					error = "Couldn’t open this file because Clara couldn’t preserve its editor state securely. Free storage and try again."
				}
			}.onFailure { error = phoneFolderErrorMessage(it, "The file could not be read.") }
		}
	}

	fun startUpload(pending: PendingUpload) {
		if (pending.discardPending || pending.cancelPending) {
			error = if (pending.discardPending) UPLOAD_DISCARD_FAILURE else "This upload is waiting for Clara to confirm cancellation."
			return
		}
		if (uploadJob?.isActive == true) return
		activeUpload = pending
		uploadSent = 0
		uploadTotal = pending.file.length()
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
						else pendingUploads.map {
							if (it.uploadId == pending.uploadId) it.copy(discardPending = cleanup.exceptionOrNull() is UploadDiscardPendingException) else it
						}
					notice =
						if (cleanup.isSuccess) "${pending.filename} uploaded to Clara"
						else "${pending.filename} uploaded; its private staged copy still needs deletion"
					error = cleanup.exceptionOrNull()?.message
				} else {
					error = result.exceptionOrNull()?.message ?: "Upload failed"
					notice = "Upload kept on this phone — tap Retry when ready"
				}
				activeUpload = null
				uploadJob = null
				if (result.isSuccess) {
					pendingUploads.firstOrNull {
						it.uploadId != pending.uploadId && !it.discardPending && !it.cancelPending
					}?.let(::startUpload)
				}
			}
	}

	fun stageUpload(document: PhoneFolderDocument) {
		scope.launch {
			val result = runCatching { withContext(Dispatchers.IO) { actions.stageUpload(document, workspaceDirectory) } }
			result.onSuccess { pending ->
				pendingUploads = (pendingUploads.filterNot { it.uploadId == pending.uploadId } + pending)
				startUpload(pending)
			}.onFailure { error = phoneFolderErrorMessage(it, "The file could not be prepared for upload.") }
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
			error = deletion.exceptionOrNull()?.message ?: if (deletion.isFailure) UPLOAD_DISCARD_FAILURE else null
			if (deletion.isSuccess) notice = "Upload discarded"
		}
	}

	val picker =
		rememberLauncherForActivityResult(OpenPhoneFolderContract()) { selection ->
			if (selection != null) {
				val replacing = reconnecting
				reconnecting = null
				scope.launch {
					val result =
						runCatching {
							withContext(Dispatchers.IO) { actions.link(selection.uri, selection.grantedFlags) }
						}
					result.onSuccess { linked ->
						if (replacing != null && replacing.id != linked.id) {
							runCatching { withContext(Dispatchers.IO) { actions.unlink(replacing.id) } }
						}
						notice = "${linked.displayName} linked"
						error = null
						reloadFolders()
					}.onFailure { error = phoneFolderErrorMessage(it, "Android could not link that folder.") }
				}
			} else {
				reconnecting = null
			}
		}

	LaunchedEffect(actions, refresh, activeFolderId) {
		if (activeFolderId != null) return@LaunchedEffect
		loadingFolders = true
		val result = runCatching { withContext(Dispatchers.IO) { actions.folders() } }
		result.onSuccess { folders = it }.onFailure { error = phoneFolderErrorMessage(it, "Linked folders could not be loaded.") }
		loadingFolders = false
	}

	LaunchedEffect(actions, activeFolderId, directoryStack.lastOrNull()?.uri, refresh) {
		val folderId = activeFolderId ?: return@LaunchedEffect
		val target = directoryStack.lastOrNull()?.uri
		val result = runCatching { withContext(Dispatchers.IO) { actions.list(folderId, target) } }
		result.onSuccess { value ->
			listing = value
			if (directoryStack.isEmpty()) directoryStack += value.directory
			error = null
		}.onFailure { error = phoneFolderErrorMessage(it, "The folder could not be opened.") }
	}

	LaunchedEffect(actions, revision) {
		if (activeUpload == null) {
			pendingUploads = runCatching { withContext(Dispatchers.IO) { actions.pendingUploads() } }.getOrDefault(emptyList())
			pendingUploads.firstOrNull { it.completedResult != null && !it.discardPending && !it.cancelPending }?.let(::startUpload)
		}
	}

	LaunchedEffect(actions) {
		val saved = repository.loadSensitiveDraft(PHONE_TEXT_ACTIVE_DETAIL) ?: return@LaunchedEffect
		val active = parsePhoneTextActive(saved) ?: run {
			if (repository.replaceSensitiveDrafts(mapOf(PHONE_TEXT_ACTIVE_DETAIL to null)).isFailure) {
				error = "The saved phone-file editor state is damaged and couldn’t be retired securely."
			}
			return@LaunchedEffect
		}
		editorLoading = true
		val restored =
			runCatching {
				val document = withContext(Dispatchers.IO) { actions.inspect(active.folderId, active.uri) }
				val current = withContext(Dispatchers.IO) { actions.readText(active.folderId, active.uri) }
				val draft = repository.loadSensitiveDraft(phoneTextDraftKey(active.uri))?.let(::parsePhoneTextDraft)
				val recoveredCompletedWrite = draft != null && draft.text == current
				PhoneTextEditor(
					document,
					current,
					if (recoveredCompletedWrite) current else draft?.text ?: current,
					conflict = !recoveredCompletedWrite && (draft?.conflict == true || (draft != null && current != draft.original)),
				)
			}
		editorLoading = false
		restored.onSuccess { value ->
			editor = value
			activeFolderId = value.document.folderId
			if (persistPhoneTextState(repository, value).isFailure) {
				editorError = "The saved phone-file draft is available, but Clara couldn’t update its secure recovery state. Free storage and try again."
			} else if (value.conflict) {
				editorError = "This file changed outside Clara. Review both versions before replacing it."
			}
		}.onFailure {
			error = phoneFolderErrorMessage(it, "The saved phone-file draft could not be restored.")
		}
	}

	BackHandler(enabled = editor != null || activeFolderId != null) {
		when {
			editor != null -> closeEditor()
			directoryStack.size > 1 -> {
				directoryStack.removeAt(directoryStack.lastIndex)
				query = ""
			}
			else -> leaveFolder()
		}
	}

	if (editor != null || editorLoading) {
		PhoneTextEditorPane(
			editor = editor,
			loading = editorLoading,
			error = editorError,
			onBack = ::closeEditor,
			onText = { text -> updateEditor(editor?.copy(text = text)) },
			onResolveConflict = {
				if (updateEditor(editor?.copy(conflict = false))) editorError = null
			},
			onSave = {
				val current = editor ?: return@PhoneTextEditorPane
				scope.launch {
					val result =
						runCatching {
							withContext(Dispatchers.IO) {
								actions.writeText(current.document.folderId, current.document.uri, current.original, current.text)
							}
						}
					result.onSuccess {
						val saved = current.copy(original = current.text, conflict = false)
						if (updateEditor(saved)) {
							editorError = null
							notice = "${current.document.displayName} saved"
						} else {
							// The phone write is authoritative; restoration reconciles an old draft whose text equals the file.
							editor = saved
							editorError = "The file was saved, but Clara couldn’t retire its local draft securely. Free storage and try again."
						}
					}.onFailure { failure ->
						if ((failure as? PhoneFolderException)?.reason == "document_changed") {
							val latest = runCatching { withContext(Dispatchers.IO) { actions.readText(current.document.folderId, current.document.uri) } }.getOrNull()
							if (latest != null && !updateEditor(current.copy(original = latest, conflict = true))) {
								editorError = "The file changed outside Clara, and its conflict state couldn’t be saved securely. Free storage and try again."
								return@onFailure
							}
						}
						editorError = phoneFolderErrorMessage(failure, "The file could not be saved.")
					}
				}
			},
			onOpen = { editor?.document?.let { runCatching { actions.open(it) }.onFailure { error = it.message } } },
			onEdit = { editor?.document?.let { runCatching { actions.edit(it) }.onFailure { error = it.message } } },
			onShare = { editor?.document?.let { runCatching { actions.share(it) }.onFailure { error = it.message } } },
		)
		if (editorExitRequested) {
			val current = editor
			AlertDialog(
				onDismissRequest = { editorExitRequested = false },
				title = { Text("Keep changes for later?") },
				text = {
					Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
						Text("Clara can keep this unfinished phone-file edit encrypted on this phone.")
						editorError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
					}
				},
				confirmButton = {
					TextButton(onClick = { scope.launch {
						if (current != null && persistPhoneTextState(repository, current).isFailure) {
							editorError = "Couldn’t preserve this phone-file draft securely. Free storage and try again."
						} else {
							finishClosingEditor(discardDraft = false)
						}
					} }) { Text("Keep draft") }
				},
				dismissButton = {
					TextButton(onClick = { scope.launch { finishClosingEditor(discardDraft = true) } }) {
						Text("Discard changes", color = MaterialTheme.colorScheme.error)
					}
				},
			)
		}
		return
	}

	if (activeFolderId == null) {
		PhoneFolderRoots(
			folders = folders,
			loading = loadingFolders,
			error = error,
			notice = notice,
			workspaceDirectory = workspaceDirectory,
			pendingUploads = pendingUploads,
			activeUpload = activeUpload,
			uploadSent = uploadSent,
			uploadTotal = uploadTotal,
			onAdd = { reconnecting = null; picker.launch(null) },
			onRefresh = ::reloadFolders,
			onOpen = { folder ->
				if (folder.state == PhoneFolderState.AVAILABLE) {
					activeFolderId = folder.id
					directoryStack.clear()
					listing = null
					query = ""
					error = null
					notice = null
				}
			},
			onReconnect = { folder -> reconnecting = folder; picker.launch(Uri.parse(folder.treeUri)) },
			onUnlink = { unlinking = it },
			onRetryUpload = ::startUpload,
			onDiscardUpload = ::discardUpload,
		)
	} else {
		PhoneFolderDirectory(
			listing = listing,
			query = query,
			onQuery = { query = it },
			workspaceDirectory = workspaceDirectory,
			error = error,
			notice = notice,
			pendingUploads = pendingUploads,
			activeUpload = activeUpload,
			uploadSent = uploadSent,
			uploadTotal = uploadTotal,
			onBack = {
				if (directoryStack.size > 1) {
					directoryStack.removeAt(directoryStack.lastIndex)
					query = ""
					notice = null
				} else leaveFolder()
			},
			onRefresh = ::reloadDirectory,
			onCreateFile = { createKind = PhoneCreateKind.FILE },
			onCreateFolder = { createKind = PhoneCreateKind.FOLDER },
			onOpen = { document ->
				notice = null
				if (document.directory) {
					directoryStack += document
					query = ""
				} else openDocument(document)
			},
			onUpload = ::stageUpload,
			onExternalOpen = { document -> runCatching { actions.open(document) }.onFailure { error = it.message } },
			onExternalEdit = { document -> runCatching { actions.edit(document) }.onFailure { error = it.message } },
			onShare = { document -> runCatching { actions.share(document) }.onFailure { error = it.message } },
			onRename = { renameTarget = it },
			onDelete = { deleteTarget = it },
			onRetryUpload = ::startUpload,
			onDiscardUpload = ::discardUpload,
		)
	}

	unlinking?.let { folder ->
		AlertDialog(
			onDismissRequest = { unlinking = null },
			title = { Text("Unlink ${folder.displayName}?") },
			text = { Text("Clara will release Android's folder access. Files in the folder will not be deleted.") },
			confirmButton = {
				TextButton(onClick = {
					scope.launch {
						runCatching { withContext(Dispatchers.IO) { actions.unlink(folder.id) } }
							.onSuccess { notice = "${folder.displayName} unlinked"; error = null }
							.onFailure { error = phoneFolderErrorMessage(it, "The folder could not be unlinked.") }
						unlinking = null
						reloadFolders()
					}
				}) { Text("Unlink", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { unlinking = null }) { Text("Cancel") } },
		)
	}

	createKind?.let { kind ->
		PhoneCreateDialog(
			kind = kind,
			onDismiss = { createKind = null },
			onCreate = { name, content ->
				val parent = listing?.directory ?: return@PhoneCreateDialog
				scope.launch {
					val result =
						runCatching {
							withContext(Dispatchers.IO) {
								if (kind == PhoneCreateKind.FOLDER) actions.createDirectory(parent.folderId, parent.uri, name)
								else actions.createTextFile(parent.folderId, parent.uri, name, content)
							}
						}
					result.onSuccess { created ->
						createKind = null
						notice = "${created.displayName} created"
						error = null
						reloadDirectory()
					}.onFailure { error = phoneFolderErrorMessage(it, "The item could not be created.") }
				}
			},
		)
	}

	renameTarget?.let { document ->
		PhoneRenameDialog(
			document = document,
			onDismiss = { renameTarget = null },
			onRename = { name ->
				scope.launch {
					val result = runCatching { withContext(Dispatchers.IO) { actions.rename(document.folderId, document.uri, name) } }
					result.onSuccess { renamed ->
						renameTarget = null
						notice = "Renamed to ${renamed.displayName}"
						error = null
						reloadDirectory()
					}.onFailure { error = phoneFolderErrorMessage(it, "The item could not be renamed.") }
				}
			},
		)
	}

	deleteTarget?.let { document ->
		AlertDialog(
			onDismissRequest = { deleteTarget = null },
			title = { Text("Delete ${document.displayName}?") },
			text = { Text(if (document.directory) "Android will delete this folder and its contents from the phone." else "Android will delete this file from the phone.") },
			confirmButton = {
				TextButton(onClick = {
					scope.launch {
						val result = runCatching { withContext(Dispatchers.IO) { actions.delete(document.folderId, document.uri) } }
						result.onSuccess {
							deleteTarget = null
							notice = "${document.displayName} deleted"
							error = null
							reloadDirectory()
						}.onFailure { error = phoneFolderErrorMessage(it, "The item could not be deleted.") }
					}
				}) { Text("Delete", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { deleteTarget = null }) { Text("Cancel") } },
		)
	}
}

@Composable
private fun PhoneFolderRoots(
	folders: List<LinkedPhoneFolder>,
	loading: Boolean,
	error: String?,
	notice: String?,
	workspaceDirectory: String,
	pendingUploads: List<PendingUpload>,
	activeUpload: PendingUpload?,
	uploadSent: Long,
	uploadTotal: Long,
	onAdd: () -> Unit,
	onRefresh: () -> Unit,
	onOpen: (LinkedPhoneFolder) -> Unit,
	onReconnect: (LinkedPhoneFolder) -> Unit,
	onUnlink: (LinkedPhoneFolder) -> Unit,
	onRetryUpload: (PendingUpload) -> Unit,
	onDiscardUpload: (PendingUpload) -> Unit,
) {
	LazyColumn(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
		item {
			Row(
				Modifier.fillMaxWidth().padding(top = 12.dp, bottom = 4.dp),
				verticalAlignment = Alignment.CenterVertically,
			) {
				Column(Modifier.weight(1f)) {
					Text("Phone folders", style = MaterialTheme.typography.headlineSmall)
					Text("Only folders you choose", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
				}
				IconButton(onClick = onRefresh, enabled = !loading) { Icon(Icons.Outlined.Refresh, "Refresh phone folders") }
				IconButton(onClick = onAdd) { Icon(Icons.Outlined.Add, "Link a phone folder") }
			}
		}
		error?.let { item { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(vertical = 8.dp)) } }
		notice?.let { item { Text(it, color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(vertical = 8.dp)) } }
		if (pendingUploads.isNotEmpty()) {
			item {
				Text(
					"Uploading to ${if (workspaceDirectory.isBlank()) "Clara's workspace" else "@/$workspaceDirectory"}",
					style = MaterialTheme.typography.labelMedium,
					modifier = Modifier.padding(top = 4.dp),
				)
			}
			items(pendingUploads, key = { "phone-upload:${it.uploadId}" }) { pending ->
				UploadQueueCard(
					pending,
					activeUpload?.uploadId == pending.uploadId,
					if (activeUpload?.uploadId == pending.uploadId) uploadSent else 0,
					if (activeUpload?.uploadId == pending.uploadId) uploadTotal else pending.file.length(),
					{ onRetryUpload(pending) },
					{ onDiscardUpload(pending) },
				)
			}
		}
		when {
			loading && folders.isEmpty() -> item { Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }
			folders.isEmpty() -> item {
				Column(Modifier.fillMaxWidth().padding(vertical = 36.dp), horizontalAlignment = Alignment.CenterHorizontally) {
					Text("No linked folders", style = MaterialTheme.typography.titleMedium)
					Text("Choose a folder when Clara needs ongoing access to its files.", color = MaterialTheme.colorScheme.onSurfaceVariant)
					TextButton(onClick = onAdd) { Text("Choose folder") }
				}
			}
			else -> items(folders, key = LinkedPhoneFolder::id) { folder ->
				PhoneFolderRootRow(folder, { onOpen(folder) }, { onReconnect(folder) }, { onUnlink(folder) })
				HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
			}
		}
		item { Spacer(Modifier.height(16.dp)) }
	}
}

@Composable
private fun PhoneFolderRootRow(
	folder: LinkedPhoneFolder,
	onOpen: () -> Unit,
	onReconnect: () -> Unit,
	onUnlink: () -> Unit,
) {
	var menu by remember { mutableStateOf(false) }
	Row(
		Modifier.fillMaxWidth().clickable(enabled = folder.state == PhoneFolderState.AVAILABLE, role = Role.Button, onClick = onOpen).padding(vertical = 9.dp),
		verticalAlignment = Alignment.CenterVertically,
		horizontalArrangement = Arrangement.spacedBy(12.dp),
	) {
		Icon(Icons.Outlined.Folder, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(26.dp))
		Column(Modifier.weight(1f)) {
			Text(folder.displayName, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
			Text(
				when (folder.state) {
					PhoneFolderState.AVAILABLE -> if (folder.writable) "Read and write" else "Read-only"
					PhoneFolderState.PERMISSION_LOST -> "Access removed"
					PhoneFolderState.UNAVAILABLE -> "Unavailable"
				},
				style = MaterialTheme.typography.bodySmall,
				color = if (folder.state == PhoneFolderState.AVAILABLE) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.error,
			)
			folder.error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
		}
		Box {
			IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, "Actions for ${folder.displayName}") }
			DropdownMenu(menu, { menu = false }) {
				DropdownMenuItem(text = { Text("Choose again") }, onClick = { menu = false; onReconnect() })
				DropdownMenuItem(text = { Text("Unlink") }, leadingIcon = { Icon(Icons.Outlined.Delete, null) }, onClick = { menu = false; onUnlink() })
			}
		}
	}
}

@Composable
private fun PhoneFolderDirectory(
	listing: PhoneFolderListing?,
	query: String,
	onQuery: (String) -> Unit,
	workspaceDirectory: String,
	error: String?,
	notice: String?,
	pendingUploads: List<PendingUpload>,
	activeUpload: PendingUpload?,
	uploadSent: Long,
	uploadTotal: Long,
	onBack: () -> Unit,
	onRefresh: () -> Unit,
	onCreateFile: () -> Unit,
	onCreateFolder: () -> Unit,
	onOpen: (PhoneFolderDocument) -> Unit,
	onUpload: (PhoneFolderDocument) -> Unit,
	onExternalOpen: (PhoneFolderDocument) -> Unit,
	onExternalEdit: (PhoneFolderDocument) -> Unit,
	onShare: (PhoneFolderDocument) -> Unit,
	onRename: (PhoneFolderDocument) -> Unit,
	onDelete: (PhoneFolderDocument) -> Unit,
	onRetryUpload: (PendingUpload) -> Unit,
	onDiscardUpload: (PendingUpload) -> Unit,
) {
	var menu by remember { mutableStateOf(false) }
	val entries =
		listing?.entries.orEmpty().filter { query.isBlank() || it.displayName.contains(query.trim(), ignoreCase = true) }
	LazyColumn(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
		item {
			Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
				IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back from phone folder") }
				Column(Modifier.weight(1f)) {
					Text(listing?.directory?.displayName ?: "Opening folder…", style = MaterialTheme.typography.headlineSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
					Text("This phone", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
				}
				IconButton(onClick = onRefresh) { Icon(Icons.Outlined.Refresh, "Refresh this phone folder") }
				if (listing?.directory?.canCreate == true) {
					Box {
						IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, "Phone folder actions") }
						DropdownMenu(menu, { menu = false }) {
							DropdownMenuItem(text = { Text("New folder") }, leadingIcon = { Icon(Icons.Outlined.CreateNewFolder, null) }, onClick = { menu = false; onCreateFolder() })
							DropdownMenuItem(text = { Text("New text file") }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.NoteAdd, null) }, onClick = { menu = false; onCreateFile() })
						}
					}
				}
			}
		}
		item {
			OutlinedTextField(
				query,
				onQuery,
				Modifier.fillMaxWidth().padding(bottom = 6.dp),
				label = { Text("Search this folder") },
				leadingIcon = { Icon(Icons.Outlined.Search, null) },
				singleLine = true,
			)
		}
		error?.let { item { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(vertical = 6.dp)) } }
		notice?.let { item { Text(it, color = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(vertical = 6.dp)) } }
		if (pendingUploads.isNotEmpty()) {
			item {
				Text(
					"Uploading to ${if (workspaceDirectory.isBlank()) "Clara's workspace" else "@/$workspaceDirectory"}",
					style = MaterialTheme.typography.labelMedium,
					modifier = Modifier.padding(top = 4.dp),
				)
			}
			items(pendingUploads, key = { "phone-upload:${it.uploadId}" }) { pending ->
				UploadQueueCard(
					pending,
					activeUpload?.uploadId == pending.uploadId,
					if (activeUpload?.uploadId == pending.uploadId) uploadSent else 0,
					if (activeUpload?.uploadId == pending.uploadId) uploadTotal else pending.file.length(),
					{ onRetryUpload(pending) },
					{ onDiscardUpload(pending) },
				)
			}
		}
		if (listing == null) {
			item { Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }
		} else if (entries.isEmpty()) {
			item { Text(if (query.isBlank()) "This folder is empty." else "No files match “${query.trim()}”.", color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(vertical = 24.dp)) }
		} else {
			items(entries, key = PhoneFolderDocument::uri) { document ->
				PhoneDocumentRow(document, { onOpen(document) }, { onUpload(document) }, { onExternalOpen(document) }, { onExternalEdit(document) }, { onShare(document) }, { onRename(document) }, { onDelete(document) })
				HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
			}
		}
		if (listing?.truncated == true) {
			item { Text("This folder contains more than 10,000 items. Clara stopped loading before Android became unresponsive.", color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(vertical = 12.dp)) }
		}
		item { Spacer(Modifier.height(16.dp)) }
	}
}

@Composable
private fun PhoneDocumentRow(
	document: PhoneFolderDocument,
	onOpen: () -> Unit,
	onUpload: () -> Unit,
	onExternalOpen: () -> Unit,
	onExternalEdit: () -> Unit,
	onShare: () -> Unit,
	onRename: () -> Unit,
	onDelete: () -> Unit,
) {
	var menu by remember { mutableStateOf(false) }
	Row(
		Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onOpen).padding(vertical = 8.dp),
		verticalAlignment = Alignment.CenterVertically,
		horizontalArrangement = Arrangement.spacedBy(12.dp),
	) {
		Icon(if (document.directory) Icons.Outlined.Folder else Icons.Outlined.Description, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(26.dp))
		Column(Modifier.weight(1f)) {
			Text(document.displayName, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
			Text(if (document.directory) "Folder" else formatFileSize(document.sizeBytes ?: 0), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
		Box {
			IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, "Actions for ${document.displayName}") }
			DropdownMenu(menu, { menu = false }) {
				if (!document.directory) {
					DropdownMenuItem(text = { Text("Upload to Clara") }, leadingIcon = { Icon(Icons.Outlined.FileUpload, null) }, onClick = { menu = false; onUpload() })
					DropdownMenuItem(text = { Text("Open in another app") }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.OpenInNew, null) }, onClick = { menu = false; onExternalOpen() })
					if (document.canWrite) DropdownMenuItem(text = { Text("Edit in another app") }, leadingIcon = { Icon(Icons.Outlined.Edit, null) }, onClick = { menu = false; onExternalEdit() })
					DropdownMenuItem(text = { Text("Share") }, leadingIcon = { Icon(Icons.Outlined.Share, null) }, onClick = { menu = false; onShare() })
				}
				if (document.canRename) DropdownMenuItem(text = { Text("Rename") }, onClick = { menu = false; onRename() })
				if (document.canDelete) DropdownMenuItem(text = { Text("Delete") }, leadingIcon = { Icon(Icons.Outlined.Delete, null) }, onClick = { menu = false; onDelete() })
			}
		}
	}
}

@Composable
private fun PhoneTextEditorPane(
	editor: PhoneTextEditor?,
	loading: Boolean,
	error: String?,
	onBack: () -> Unit,
	onText: (String) -> Unit,
	onResolveConflict: () -> Unit,
	onSave: () -> Unit,
	onOpen: () -> Unit,
	onEdit: () -> Unit,
	onShare: () -> Unit,
) {
	Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
		Row(verticalAlignment = Alignment.CenterVertically) {
			IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back to phone folder") }
			Column(Modifier.weight(1f)) {
				Text(editor?.document?.displayName ?: "Restoring file…", style = MaterialTheme.typography.titleLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
				Text("This phone", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
		}
		error?.let { SelectionContainer { Text(it, color = MaterialTheme.colorScheme.error) } }
		if (loading || editor == null) {
			Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
		} else {
			if (editor.conflict) {
				OutlinedButton(onClick = onResolveConflict, modifier = Modifier.fillMaxWidth()) { Text("Use saved draft") }
			}
			OutlinedTextField(
				editor.text,
				onText,
				Modifier.fillMaxWidth().weight(1f),
				label = { Text("File contents") },
				textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
			)
			Button(onClick = onSave, enabled = editor.document.canWrite && editor.text != editor.original && !editor.conflict, modifier = Modifier.fillMaxWidth()) { Text("Save to phone") }
			Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
				OutlinedButton(onClick = onOpen, modifier = Modifier.weight(1f)) { Text("Open") }
				if (editor.document.canWrite) OutlinedButton(onClick = onEdit, modifier = Modifier.weight(1f)) { Text("External edit") }
				OutlinedButton(onClick = onShare, modifier = Modifier.weight(1f)) { Text("Share") }
			}
		}
	}
}

@Composable
private fun PhoneCreateDialog(
	kind: PhoneCreateKind,
	onDismiss: () -> Unit,
	onCreate: (String, String) -> Unit,
) {
	var name by rememberSaveable { mutableStateOf("") }
	var content by rememberSaveable { mutableStateOf("") }
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text(if (kind == PhoneCreateKind.FOLDER) "New phone folder" else "New phone text file") },
		text = {
			Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
				OutlinedTextField(name, { name = it }, label = { Text("Name") }, singleLine = true)
				if (kind == PhoneCreateKind.FILE) OutlinedTextField(content, { content = it }, label = { Text("Initial contents") }, minLines = 4)
			}
		},
		confirmButton = { TextButton(onClick = { onCreate(name, content) }) { Text("Create") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

@Composable
private fun PhoneRenameDialog(
	document: PhoneFolderDocument,
	onDismiss: () -> Unit,
	onRename: (String) -> Unit,
) {
	var name by rememberSaveable(document.uri) { mutableStateOf(document.displayName) }
	AlertDialog(
		onDismissRequest = onDismiss,
		title = { Text("Rename on phone") },
		text = { OutlinedTextField(name, { name = it }, label = { Text("Name") }, singleLine = true) },
		confirmButton = { TextButton(onClick = { onRename(name) }) { Text("Rename") } },
		dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
	)
}

private data class StoredPhoneTextDraft(
	val original: String,
	val text: String,
	val conflict: Boolean,
)

private data class StoredPhoneTextActive(
	val folderId: String,
	val uri: String,
)

private suspend fun persistPhoneTextState(
	repository: ClaraRepository,
	editor: PhoneTextEditor,
): Result<Unit> {
	val draftKey = phoneTextDraftKey(editor.document.uri)
	val active =
		buildJsonObject {
			put("folderId", editor.document.folderId)
			put("uri", editor.document.uri)
		}.toString()
	val draft =
		if (editor.text == editor.original && !editor.conflict) {
			null
		} else {
			buildJsonObject {
				put("original", editor.original)
				put("text", editor.text)
				put("conflict", editor.conflict)
			}.toString()
		}
	return repository.replaceSensitiveDrafts(mapOf(PHONE_TEXT_ACTIVE_DETAIL to active, draftKey to draft))
}

private fun parsePhoneTextDraft(value: String): StoredPhoneTextDraft? =
	runCatching {
		val row = Json.parseToJsonElement(value).jsonObject
		StoredPhoneTextDraft(
			original = row.getValue("original").jsonPrimitive.content,
			text = row.getValue("text").jsonPrimitive.content,
			conflict = row["conflict"]?.jsonPrimitive?.booleanOrNull ?: false,
		)
	}.getOrNull()

private fun parsePhoneTextActive(value: String): StoredPhoneTextActive? =
	runCatching {
		val row = Json.parseToJsonElement(value).jsonObject
		StoredPhoneTextActive(
			folderId = row.getValue("folderId").jsonPrimitive.content,
			uri = row.getValue("uri").jsonPrimitive.content,
		)
	}.getOrNull()

internal fun phoneTextDraftKey(uri: String): String {
	val digest = MessageDigest.getInstance("SHA-256").digest(uri.toByteArray(StandardCharsets.UTF_8))
	return "phone-folder:text-draft:" + digest.joinToString("") { byte -> "%02x".format(byte.toInt() and 0xff) }
}

internal const val PHONE_TEXT_ACTIVE_DETAIL = "phone-folder:text-active-v2"
