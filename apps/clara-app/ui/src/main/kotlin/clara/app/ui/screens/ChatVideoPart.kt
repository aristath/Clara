package clara.app.ui.screens

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import clara.app.system.chat.ChatPart
import clara.app.system.data.ClaraRepository
import clara.app.system.files.DownloadedFile
import clara.app.system.files.RemoteFile
import clara.app.system.files.RemoteFileSource
import clara.app.ui.components.QuietCard
import clara.app.ui.files.ChatAttachmentUiActions
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun ChatVideoPart(
	repository: ClaraRepository,
	part: ChatPart.Video,
	actions: ChatAttachmentUiActions,
	connected: Boolean,
) {
	val scope = rememberCoroutineScope()
	var download by remember(part.assetId) { mutableStateOf<DownloadedFile?>(null) }
	var loading by remember(part.assetId) { mutableStateOf(false) }
	var error by remember(part.assetId) { mutableStateOf<String?>(null) }
	QuietCard {
		Column {
			Text(part.filename)
			TextButton(
				enabled = !loading && (connected || download != null),
				onClick = {
					scope.launch {
						loading = true
						error = null
						try {
							val loaded = download ?: withContext(Dispatchers.IO) {
								repository.download(RemoteFile(RemoteFileSource.ASSET, part.assetId)).getOrThrow()
							}
							download = loaded
							actions.open(loaded)
						} catch (exception: Exception) {
							error = "Couldn’t open video. Try again."
						} finally {
							loading = false
						}
					}
				},
			) { Text(if (loading) "Opening…" else "Play video") }
			error?.let { Text(it) }
		}
	}
}
