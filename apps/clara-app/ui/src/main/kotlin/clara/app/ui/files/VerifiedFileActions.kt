package clara.app.ui.files

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import clara.app.system.files.DownloadedFile
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

/** Exposes only hash-verified downloads through Android's temporary URI grants. */
object VerifiedFileActions {
	fun contentUri(
		context: Context,
		download: DownloadedFile,
	): Uri {
		requireVerifiedLocation(context, download)
		return FileProvider.getUriForFile(context, "${context.packageName}.files", download.file)
	}

	fun openIntent(
		context: Context,
		download: DownloadedFile,
	): Intent {
		val uri = contentUri(context, download)
		return Intent(Intent.ACTION_VIEW).apply {
			setDataAndType(uri, androidIntentMimeType(download.mimeType))
			clipData = ClipData.newUri(context.contentResolver, download.displayName, uri)
			addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
		}
	}

	fun shareIntent(
		context: Context,
		download: DownloadedFile,
	): Intent {
		val uri = contentUri(context, download)
		return Intent(Intent.ACTION_SEND).apply {
			type = androidIntentMimeType(download.mimeType)
			putExtra(Intent.EXTRA_STREAM, uri)
			clipData = ClipData.newUri(context.contentResolver, download.displayName, uri)
			addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
		}
	}

	suspend fun export(
		context: Context,
		download: DownloadedFile,
		destination: Uri,
	) = withContext(Dispatchers.IO) {
		requireVerifiedLocation(context, download)
		val output = context.contentResolver.openOutputStream(destination, "w") ?: error("The selected destination is unavailable")
		output.use { sink -> download.file.inputStream().buffered().use { source -> source.copyTo(sink) } }
	}

	private fun requireVerifiedLocation(
		context: Context,
		download: DownloadedFile,
	) {
		val root = File(context.cacheDir, "clara-downloads").canonicalFile
		val file = download.file.canonicalFile
		require(file.isFile) { "The verified download is missing" }
		require(file.toPath().startsWith(root.toPath())) { "Only verified Clara downloads can be shared" }
		require(file.length() == download.sizeBytes) { "The verified download changed" }
	}
}

/** Android intent filters match media types, not optional MIME parameters such as a text charset. */
internal fun androidIntentMimeType(mimeType: String): String =
	mimeType.substringBefore(';').trim().ifBlank { "application/octet-stream" }
