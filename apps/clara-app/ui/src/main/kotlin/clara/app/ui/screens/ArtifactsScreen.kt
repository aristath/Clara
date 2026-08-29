package clara.app.ui.screens

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.FileUpload
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.SaveAlt
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.data.ClaraRepository
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.RemoteFileSource
import clara.app.ui.components.QuietCard
import clara.app.ui.files.AndroidArtifactUiActions
import clara.app.ui.files.ArtifactUiActions
import clara.app.ui.files.UPLOAD_DISCARD_FAILURE
import clara.app.ui.files.UploadDiscardPendingException
import clara.app.ui.files.UploadQueueCard
import clara.app.ui.files.resolveUploadCancellation
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.text.DateFormat
import java.util.Date

private const val ACTIVE_ARTIFACT_DETAIL_KEY = "artifact:active-detail"

@Composable
fun ArtifactsScreen(
	repository: ClaraRepository,
	providedActions: ArtifactUiActions? = null,
) {
	val context = LocalContext.current
	val defaultActions = remember(context) { AndroidArtifactUiActions(context) }
	val actions = providedActions ?: defaultActions
	val scope = rememberCoroutineScope()
	val revision by repository.revision.collectAsState()
	val previewGate = remember { Semaphore(2) }
	val downloads = remember { mutableStateMapOf<String, DownloadedFile>() }
	val previews = remember { mutableStateMapOf<String, ImageBitmap>() }
	val previewFailures = remember { mutableStateMapOf<String, Boolean>() }
	val previewLoading = remember { mutableStateMapOf<String, Boolean>() }
	var artifacts by remember { mutableStateOf<List<ArtifactItem>>(emptyList()) }
	var query by rememberSaveable { mutableStateOf("") }
	var selectedId by remember(repository) { mutableStateOf("") }
	LaunchedEffect(repository) { selectedId = repository.loadDraft(ACTIVE_ARTIFACT_DETAIL_KEY).orEmpty() }
	var selectedDetail by remember { mutableStateOf<ArtifactItem?>(null) }
	var loading by remember { mutableStateOf(true) }
	var refresh by remember { mutableIntStateOf(0) }
	var error by remember { mutableStateOf<String?>(null) }
	var notice by remember { mutableStateOf<String?>(null) }
	var exportTarget by remember { mutableStateOf<DownloadedFile?>(null) }
	var pendingUploads by remember { mutableStateOf<List<PendingUpload>>(emptyList()) }
	var activeUpload by remember { mutableStateOf<PendingUpload?>(null) }
	var uploadSent by remember { mutableStateOf(0L) }
	var uploadTotal by remember { mutableStateOf(0L) }
	var uploadJob by remember { mutableStateOf<Job?>(null) }
	val selected = artifacts.firstOrNull { it.id == selectedId } ?: selectedDetail?.takeIf { it.id == selectedId }

	fun selectArtifact(id: String?) {
		scope.launch { repository.replaceDrafts(mapOf(ACTIVE_ARTIFACT_DETAIL_KEY to id)).fold(
			onSuccess = {
				selectedId = id.orEmpty()
				if (id == null) selectedDetail = null
				error = null
			},
			onFailure = {
				error =
					if (id == null) {
						"Couldn’t close this artifact because its recovery state could not be saved locally."
					} else {
						"Couldn’t open this artifact because its recovery state could not be saved locally."
					}
			},
		) }
	}

	fun loadArtifact(artifact: ArtifactItem, explicit: Boolean = false) {
		if (downloads.containsKey(artifact.id) || (!explicit && (!artifact.canDecodePreview() || previewFailures[artifact.id] == true))) return
		scope.launch {
			previewGate.withPermit {
				if (downloads.containsKey(artifact.id)) return@withPermit
				previewLoading[artifact.id] = true
				val result = withContext(Dispatchers.IO) { repository.download(RemoteFile(RemoteFileSource.ASSET, artifact.id)) }
				val download = result.getOrNull()
				if (download != null) {
					downloads[artifact.id] = download
					if (artifact.canDecodePreview()) {
						runCatching { actions.decodePreview(download) }.getOrNull()?.let { previews[artifact.id] = it }
							?: run { previewFailures[artifact.id] = true }
					}
				} else {
					previewFailures[artifact.id] = true
					if (explicit) error = result.exceptionOrNull()?.message ?: "Download failed"
				}
				previewLoading[artifact.id] = false
			}
		}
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
								if (activeUpload?.uploadId == pending.uploadId) { uploadSent = sent; uploadTotal = total }
							}
						}
					}
				if (result.isSuccess) {
					val cleanup = runCatching { withContext(Dispatchers.IO) { actions.discardUpload(pending.uploadId) } }
					pendingUploads =
						if (cleanup.isSuccess) pendingUploads.filterNot { it.uploadId == pending.uploadId }
						else pendingUploads.map {
							if (it.uploadId == pending.uploadId && cleanup.exceptionOrNull() is UploadDiscardPendingException) {
								it.copy(discardPending = true)
							} else {
								it
							}
						}
					parseArtifact(result.getOrNull()?.result)?.let { asset -> artifacts = listOf(asset) + artifacts.filterNot { it.id == asset.id } }
					notice =
						if (cleanup.isSuccess) "${pending.filename} added to Clara's artifacts"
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
		rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("image/*")) { destination ->
			val target = exportTarget
			exportTarget = null
			if (destination != null && target != null) {
				scope.launch {
					runCatching { actions.export(target, destination) }
						.onSuccess { notice = "Saved ${target.displayName} to your phone"; error = null }
						.onFailure { error = it.message ?: "Could not save the image" }
				}
			}
		}
	val uploadLauncher =
		rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
			if (uri != null) {
				scope.launch {
					runCatching { actions.stageUpload(uri) }
						.onSuccess { pending -> pendingUploads = pendingUploads + pending; startUpload(pending) }
						.onFailure { error = it.message ?: "Could not prepare the selected image" }
				}
			}
		}

	LaunchedEffect(refresh) {
		loading = true
		error = null
		val result = repository.read("assets.list", buildJsonObject { put("limit", 200) })
		if (result.isSuccess) artifacts = parseArtifacts(result.getOrNull()) else error = result.exceptionOrNull()?.message
		loading = false
	}
	LaunchedEffect(selectedId) {
		val id = selectedId.takeIf(String::isNotBlank) ?: return@LaunchedEffect
		if (artifacts.any { it.id == id } || selectedDetail?.id == id) return@LaunchedEffect
		val result = repository.read("assets.get", buildJsonObject { put("id", id) })
		selectedDetail = parseArtifact(result.getOrNull() as? JsonObject)
		if (selectedDetail == null) error = result.exceptionOrNull()?.message ?: "This artifact could not be restored"
	}
	LaunchedEffect(actions, revision) {
		if (activeUpload == null) {
			pendingUploads = runCatching { actions.pendingUploads() }.getOrDefault(emptyList())
			pendingUploads.firstOrNull { it.completedResult != null && !it.discardPending && !it.cancelPending }?.let(::startUpload)
		}
	}

	BackHandler(enabled = selectedId.isNotBlank()) { selectArtifact(null) }
	selected?.let { artifact ->
		ArtifactDetail(
			artifact = artifact,
			preview = previews[artifact.id],
			download = downloads[artifact.id],
			loading = previewLoading[artifact.id] == true,
			error = error,
			notice = notice,
			onBack = { selectArtifact(null) },
			onDownload = { loadArtifact(artifact, explicit = true) },
			onOpen = { downloads[artifact.id]?.let { runCatching { actions.open(it) }.onFailure { failure -> error = failure.message } } },
			onShare = { downloads[artifact.id]?.let { runCatching { actions.share(it) }.onFailure { failure -> error = failure.message } } },
			onSave = {
				downloads[artifact.id]?.let { download ->
					exportTarget = download
					exportLauncher.launch(download.displayName)
				}
			},
		)
		LaunchedEffect(artifact.id) { loadArtifact(artifact) }
		return
	}
	if (selectedId.isNotBlank()) {
		Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
			Row(verticalAlignment = Alignment.CenterVertically) {
				IconButton(onClick = { selectArtifact(null) }) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back to artifacts") }
				Text("Restoring artifact", style = MaterialTheme.typography.titleLarge)
			}
			error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
			if (error == null) Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
		}
		return
	}

	LazyVerticalGrid(
		columns = GridCells.Adaptive(150.dp),
		modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
		verticalArrangement = Arrangement.spacedBy(10.dp),
		horizontalArrangement = Arrangement.spacedBy(10.dp),
	) {
		item(span = { GridItemSpan(maxLineSpan) }) {
			Row(Modifier.fillMaxWidth().padding(top = 12.dp), verticalAlignment = Alignment.CenterVertically) {
				Column(Modifier.weight(1f)) {
					Text("Artifacts", style = MaterialTheme.typography.headlineSmall)
					Text("Images Clara can see and share", color = MaterialTheme.colorScheme.onSurfaceVariant)
				}
				IconButton(onClick = { refresh += 1 }, enabled = !loading) { Icon(Icons.Outlined.Refresh, contentDescription = "Refresh artifacts") }
			}
		}
		item(span = { GridItemSpan(maxLineSpan) }) {
			OutlinedTextField(
				query,
				{ query = it },
				modifier = Modifier.fillMaxWidth(),
				label = { Text("Search artifacts") },
				leadingIcon = { Icon(Icons.Outlined.Search, contentDescription = null) },
				singleLine = true,
			)
		}
		item(span = { GridItemSpan(maxLineSpan) }) {
			Button(onClick = { uploadLauncher.launch(arrayOf("image/*")) }, modifier = Modifier.fillMaxWidth()) {
				Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
					Icon(Icons.Outlined.FileUpload, contentDescription = null)
					Text("Upload image")
				}
			}
		}
		error?.let { item(span = { GridItemSpan(maxLineSpan) }) { Text(it, color = MaterialTheme.colorScheme.error) } }
		notice?.let { item(span = { GridItemSpan(maxLineSpan) }) { Text(it, color = MaterialTheme.colorScheme.primary) } }
		if (pendingUploads.isNotEmpty()) {
			item(span = { GridItemSpan(maxLineSpan) }) { Text("Phone uploads", style = MaterialTheme.typography.titleMedium) }
			items(pendingUploads, key = { "upload:${it.uploadId}" }, span = { GridItemSpan(maxLineSpan) }) { pending ->
				UploadQueueCard(
					pending,
					activeUpload?.uploadId == pending.uploadId,
					uploadSent,
					uploadTotal,
					{ startUpload(pending) },
					{ discardUpload(pending) },
				)
			}
		}
		if (loading && artifacts.isEmpty()) {
			item(span = { GridItemSpan(maxLineSpan) }) { Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() } }
		} else {
			val visible = artifacts.filteredArtifacts(query)
			if (visible.isEmpty()) {
				item(span = { GridItemSpan(maxLineSpan) }) { Text(if (query.isBlank()) "No artifacts yet." else "No artifacts match “${query.trim()}”.") }
			} else {
				items(visible, key = { it.id }) { artifact ->
					ArtifactTile(artifact, previews[artifact.id], previewFailures[artifact.id] == true, onOpen = { selectArtifact(artifact.id) })
					LaunchedEffect(artifact.id) { loadArtifact(artifact) }
				}
			}
		}
	}
}

@Composable
private fun ArtifactTile(
	artifact: ArtifactItem,
	preview: ImageBitmap?,
	failed: Boolean,
	onOpen: () -> Unit,
) {
	QuietCard(onClick = onOpen) {
		Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
			Box(Modifier.fillMaxWidth().aspectRatio(1f), contentAlignment = Alignment.Center) {
				when {
					preview != null -> Image(preview, contentDescription = "Preview of ${artifact.filename}", modifier = Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
					failed || !artifact.canDecodePreview() -> Icon(Icons.Outlined.Image, contentDescription = null, modifier = Modifier.size(44.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
					else -> CircularProgressIndicator(Modifier.size(26.dp), strokeWidth = 2.dp)
				}
			}
			Text(artifact.filename, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
			Text(artifactDimensions(artifact), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
		}
	}
}

@Composable
private fun ArtifactDetail(
	artifact: ArtifactItem,
	preview: ImageBitmap?,
	download: DownloadedFile?,
	loading: Boolean,
	error: String?,
	notice: String?,
	onBack: () -> Unit,
	onDownload: () -> Unit,
	onOpen: () -> Unit,
	onShare: () -> Unit,
	onSave: () -> Unit,
) {
	Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
		Row(verticalAlignment = Alignment.CenterVertically) {
			IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, contentDescription = "Back to artifacts") }
			Text(artifact.filename, style = MaterialTheme.typography.titleLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
		}
		Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
			when {
				preview != null -> Image(preview, contentDescription = artifact.filename, modifier = Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
				loading -> CircularProgressIndicator()
				else -> Icon(Icons.Outlined.Image, contentDescription = null, modifier = Modifier.size(72.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
			}
		}
		Text(artifactDimensions(artifact), style = MaterialTheme.typography.bodyMedium)
		Text("${artifact.mimeType} · ${formatArtifactSize(artifact.sizeBytes)} · ${formatArtifactDate(artifact.createdAt)}", color = MaterialTheme.colorScheme.onSurfaceVariant)
		error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
		notice?.let { Text(it, color = MaterialTheme.colorScheme.primary) }
		if (download == null) {
			OutlinedButton(onClick = onDownload, enabled = !loading, modifier = Modifier.fillMaxWidth()) {
				Icon(Icons.Outlined.Download, contentDescription = null)
				Text("Download verified copy")
			}
		} else {
			Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
				OutlinedButton(onClick = onOpen, modifier = Modifier.weight(1f)) { Icon(Icons.AutoMirrored.Outlined.OpenInNew, null); Text("Open") }
				OutlinedButton(onClick = onShare, modifier = Modifier.weight(1f)) { Icon(Icons.Outlined.Share, null); Text("Share") }
				OutlinedButton(onClick = onSave, modifier = Modifier.weight(1f)) { Icon(Icons.Outlined.SaveAlt, null); Text("Save") }
			}
		}
	}
}

private fun artifactDimensions(artifact: ArtifactItem): String =
	if (artifact.width != null && artifact.height != null) "${artifact.width} × ${artifact.height} px" else "Dimensions unavailable"

private fun formatArtifactSize(bytes: Long): String =
	when {
		bytes < 1024 -> "$bytes B"
		bytes < 1024 * 1024 -> "${bytes / 1024} KB"
		else -> String.format("%.1f MB", bytes / (1024.0 * 1024.0))
	}

private fun formatArtifactDate(value: Long): String =
	if (value <= 0) "date unavailable" else DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(value))
