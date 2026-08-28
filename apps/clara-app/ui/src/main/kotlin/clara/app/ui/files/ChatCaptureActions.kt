package clara.app.ui.files

import android.content.Context
import android.graphics.Rect
import android.net.Uri
import androidx.core.content.FileProvider
import com.googlecode.tesseract.android.TessBaseAPI
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID

data class AttachmentCandidate(
	val uri: Uri,
	val mimeType: String? = null,
)

data class DocumentScanSelection(
	val pages: List<Uri>,
	val pdf: Uri?,
)

data class OcrPage(
	val pageNumber: Int,
	val text: String,
	val confidence: Int,
)

data class TextContextReview(
	val title: String,
	val label: String,
	val source: String,
	val text: String,
	val capturedAt: Long,
)

interface TextReviewStore {
	suspend fun save(review: TextContextReview): String
	suspend fun load(id: String): TextContextReview?
	suspend fun discard(id: String?): Boolean
}

interface ChatOcrActions {
	suspend fun recognize(
		pages: List<Uri>,
		onProgress: suspend (completed: Int, total: Int) -> Unit = { _, _ -> },
	): List<OcrPage>
}

data class PhotoCaptureTarget(
	val uri: Uri,
	val path: String,
)

/** App-private, short-lived output targets for Android's full-resolution camera contract. */
class PhotoCaptureStore(
	private val context: Context,
) {
	private val root = File(context.cacheDir, CAPTURE_DIRECTORY)

	fun create(): PhotoCaptureTarget {
		pruneStale()
		if (!root.mkdirs() && !root.isDirectory) error("Camera storage is unavailable")
		val file = File(root, "photo-${System.currentTimeMillis()}-${UUID.randomUUID()}.jpg")
		if (!file.createNewFile()) error("Could not prepare a photo")
		return PhotoCaptureTarget(
			uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file),
			path = file.absolutePath,
		)
	}

	fun restore(path: String?): PhotoCaptureTarget? {
		val file = path?.takeIf(String::isNotBlank)?.let(::File) ?: return null
		if (!file.isFile || !insideRoot(file)) return null
		return PhotoCaptureTarget(
			uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file),
			path = file.absolutePath,
		)
	}

	fun discard(path: String?) {
		val file = path?.takeIf(String::isNotBlank)?.let(::File) ?: return
		if (insideRoot(file)) file.delete()
	}

	private fun insideRoot(file: File): Boolean =
		runCatching { file.canonicalFile.parentFile == root.canonicalFile }.getOrDefault(false)

	private fun pruneStale(now: Long = System.currentTimeMillis()) {
		root.listFiles()?.filter { now - it.lastModified() > STALE_CAPTURE_AGE_MS }?.forEach(File::delete)
	}

	private companion object {
		const val CAPTURE_DIRECTORY = "clara-captures"
		const val STALE_CAPTURE_AGE_MS = 24L * 60L * 60L * 1_000L
	}
}

/** Durable pending review so configuration changes or process death never silently approve or lose OCR/QR text. */
class TextContextReviewStore(
	context: Context,
) : TextReviewStore {
	private val root = File(context.noBackupFilesDir, "chat-text-reviews")

	override suspend fun save(review: TextContextReview): String =
		withContext(Dispatchers.IO) {
			pruneStale()
			if (!root.mkdirs() && !root.isDirectory) error("Review storage is unavailable")
			val id = UUID.randomUUID().toString()
			write(id, review)
			id
		}

	override suspend fun load(id: String): TextContextReview? =
		withContext(Dispatchers.IO) {
			if (!REVIEW_ID.matches(id)) return@withContext null
			val file = File(root, "$id.json")
			if (!file.isFile) return@withContext null
			runCatching {
				val value = Json.parseToJsonElement(file.readText()).jsonObject
				TextContextReview(
					title = value.requiredString("title"),
					label = value.requiredString("label"),
					source = value.requiredString("source"),
					text = value.requiredString("text"),
					capturedAt = value.getValue("capturedAt").jsonPrimitive.long,
				)
			}.getOrNull()
		}

	suspend fun updateText(
		id: String,
		text: String,
	) = withContext(Dispatchers.IO) {
		val review = load(id) ?: return@withContext
		write(id, review.copy(text = text))
	}

	override suspend fun discard(id: String?): Boolean =
		withContext(Dispatchers.IO) {
			if (id == null || !REVIEW_ID.matches(id)) return@withContext true
			val file = File(root, "$id.json")
			!file.exists() || file.delete()
		}

	private fun write(
		id: String,
		review: TextContextReview,
	) {
		check(REVIEW_ID.matches(id)) { "Invalid review id" }
		val value =
			buildJsonObject {
				put("title", review.title)
				put("label", review.label)
				put("source", review.source)
				put("text", review.text)
				put("capturedAt", review.capturedAt)
			}
		val temporary = File(root, "$id.json.part")
		val destination = File(root, "$id.json")
		try {
			FileOutputStream(temporary).use { output ->
				output.write(value.toString().toByteArray(Charsets.UTF_8))
				output.fd.sync()
			}
			runCatching {
				Files.move(
					temporary.toPath(),
					destination.toPath(),
					StandardCopyOption.ATOMIC_MOVE,
					StandardCopyOption.REPLACE_EXISTING,
				)
			}.getOrElse {
				Files.move(temporary.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING)
			}
		} finally {
			temporary.delete()
		}
	}

	private fun pruneStale(now: Long = System.currentTimeMillis()) {
		root.listFiles()?.filter { now - it.lastModified() > STALE_REVIEW_AGE_MS }?.forEach(File::delete)
	}

	private fun JsonObject.requiredString(name: String): String = getValue(name).jsonPrimitive.content

	private companion object {
		val REVIEW_ID = Regex("^[0-9a-f-]{36}$")
		const val STALE_REVIEW_AGE_MS = 7L * 24L * 60L * 60L * 1_000L
	}
}

/**
 * Fully local OCR. The official fast English and Modern Greek Tesseract models are bundled
 * with the APK, verified while installing into app-private storage, and never downloaded at
 * runtime. Recognition is intentionally serialized because TessBaseAPI is not thread-safe.
 */
class AndroidChatOcrActions(
	private val context: Context,
) : ChatOcrActions {
	override suspend fun recognize(
		pages: List<Uri>,
		onProgress: suspend (completed: Int, total: Int) -> Unit,
	): List<OcrPage> =
		withContext(OCR_DISPATCHER) {
			if (pages.isEmpty()) return@withContext emptyList()
			val dataRoot = installModels()
			val engines = OCR_LANGUAGES.associateWith { language -> createEngine(dataRoot, language) }
			try {
				pages.mapIndexed { index, uri ->
					currentCoroutineContext().ensureActive()
					onProgress(index, pages.size)
					val image = copyInput(uri, index)
					try {
						val lines = engines.flatMap { (language, tess) -> recognizeLines(tess, language, image) }
						val selected = mergeScriptLines(lines)
						OcrPage(
							pageNumber = index + 1,
							text = selected.joinToString("\n") { it.text }.trim(),
							confidence = selected.map(OcrLine::confidence).average().takeIf(Double::isFinite)?.toInt() ?: 0,
						)
					} finally {
						image.delete()
					}
				}.also { onProgress(pages.size, pages.size) }
			} finally {
				engines.values.forEach(TessBaseAPI::recycle)
			}
		}

	private fun createEngine(
		dataRoot: File,
		language: String,
	): TessBaseAPI =
		TessBaseAPI().also { tess ->
			check(tess.init(dataRoot.absolutePath, language, TessBaseAPI.OEM_LSTM_ONLY)) {
				"The $language text reader could not start"
			}
			tess.pageSegMode = TessBaseAPI.PageSegMode.PSM_AUTO
		}

	private fun recognizeLines(
		tess: TessBaseAPI,
		language: String,
		image: File,
	): List<OcrLine> {
		try {
			tess.setImage(image)
			val fallbackText = tess.utF8Text.orEmpty().trim()
			val iterator = tess.resultIterator ?: return listOfNotNull(
				fallbackText.takeIf(String::isNotBlank)?.let { OcrLine(language, Rect(), it, tess.meanConfidence()) },
			)
			return try {
				val level = TessBaseAPI.PageIteratorLevel.RIL_TEXTLINE
				val lines = mutableListOf<OcrLine>()
				iterator.begin()
				do {
					val text = iterator.getUTF8Text(level)?.trim().orEmpty()
					val bounds = iterator.getBoundingRect(level)
					if (text.isNotBlank() && bounds != null) {
						lines += OcrLine(language, bounds, text, iterator.confidence(level).toInt().coerceIn(0, 100))
					}
				} while (iterator.next(level))
				lines.ifEmpty {
					listOfNotNull(fallbackText.takeIf(String::isNotBlank)?.let { OcrLine(language, Rect(), it, tess.meanConfidence()) })
				}
			} finally {
				iterator.delete()
			}
		} finally {
			tess.clear()
		}
	}

	private fun mergeScriptLines(lines: List<OcrLine>): List<OcrLine> {
		val english = lines.filter { it.language == "eng" }.toMutableList()
		val selected = mutableListOf<OcrLine>()
		lines.filter { it.language == "Greek" }.forEach { greek ->
			val match = english.maxByOrNull { candidate -> overlapRatio(greek.bounds, candidate.bounds) }
			if (match != null && overlapRatio(greek.bounds, match.bounds) >= MIN_LINE_OVERLAP) {
				english.remove(match)
				selected += if (match.confidence > greek.confidence) match else greek
			} else {
				selected += greek
			}
		}
		selected += english
		return selected.sortedWith(compareBy<OcrLine>({ it.bounds.top }, { it.bounds.left }))
	}

	private fun overlapRatio(
		first: Rect,
		second: Rect,
	): Double {
		if (first.isEmpty || second.isEmpty) return if (first.isEmpty && second.isEmpty) 1.0 else 0.0
		val intersection = Rect(first)
		if (!intersection.intersect(second)) return 0.0
		val intersectionArea = intersection.width().toLong() * intersection.height().toLong()
		val smallerArea = minOf(first.width().toLong() * first.height(), second.width().toLong() * second.height())
		return if (smallerArea <= 0L) 0.0 else intersectionArea.toDouble() / smallerArea
	}

	private fun installModels(): File {
		val dataRoot = File(context.filesDir, "tesseract")
		val modelRoot = File(dataRoot, "tessdata")
		if (!modelRoot.mkdirs() && !modelRoot.isDirectory) error("OCR storage is unavailable")
		File(modelRoot, "ell.traineddata").delete()
		MODELS.forEach { model ->
			val destination = File(modelRoot, model.filename)
			if (destination.isFile && sha256(destination) == model.sha256) return@forEach
			val temporary = File(modelRoot, "${model.filename}.part")
			try {
				context.assets.open("tessdata/${model.filename}").use { input ->
					FileOutputStream(temporary).use { output -> input.copyTo(output) }
				}
				check(sha256(temporary) == model.sha256) { "The bundled OCR model is damaged" }
				if (destination.exists() && !destination.delete()) error("Could not replace the OCR model")
				if (!temporary.renameTo(destination)) error("Could not install the OCR model")
			} finally {
				temporary.delete()
			}
		}
		return dataRoot
	}

	private fun copyInput(uri: Uri, index: Int): File {
		val root = File(context.cacheDir, "clara-ocr")
		if (!root.mkdirs() && !root.isDirectory) error("OCR workspace is unavailable")
		val destination = File(root, "page-${UUID.randomUUID()}-${index + 1}.image")
		try {
			context.contentResolver.openInputStream(uri)?.use { input ->
				FileOutputStream(destination).use { output ->
					val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
					var total = 0L
					while (true) {
						val read = input.read(buffer)
						if (read < 0) break
						total += read
						if (total > MAX_OCR_IMAGE_BYTES) error("A scanned page is too large to read")
						output.write(buffer, 0, read)
					}
				}
			} ?: error("A scanned page is no longer available")
			if (destination.length() == 0L) error("A scanned page is empty")
			return destination
		} catch (error: Throwable) {
			destination.delete()
			throw error
		}
	}

	private fun sha256(file: File): String {
		val digest = MessageDigest.getInstance("SHA-256")
		file.inputStream().use { input ->
			val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
			while (true) {
				val read = input.read(buffer)
				if (read < 0) break
				digest.update(buffer, 0, read)
			}
		}
		return digest.digest().joinToString("") { "%02x".format(it) }
	}

	private data class Model(
		val filename: String,
		val sha256: String,
	)

	private data class OcrLine(
		val language: String,
		val bounds: Rect,
		val text: String,
		val confidence: Int,
	)

	private companion object {
		val OCR_LANGUAGES = listOf("eng", "Greek")
		const val MAX_OCR_IMAGE_BYTES = 50L * 1024L * 1024L
		const val MIN_LINE_OVERLAP = 0.45
		val OCR_DISPATCHER = Dispatchers.Default.limitedParallelism(1)
		val MODELS =
			listOf(
				Model("eng.traineddata", "7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2"),
				Model("Greek.traineddata", "52e201e4a22336d89ee202b579aca04f15ffd6e5e6af1fe164498f2c7de898e6"),
			)
	}
}

internal fun reviewedOcrText(pages: List<OcrPage>): String =
	pages
		.filter { it.text.isNotBlank() }
		.joinToString("\n\n") { page ->
			if (pages.size == 1) page.text else "Page ${page.pageNumber}\n${page.text}"
		}
