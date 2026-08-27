package clara.release.smoke

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle

/** Independent viewer proving Clara grants only the reviewed content URI to the selected Android target. */
class DocumentViewerActivity : Activity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		val result =
			runCatching {
				check(intent.action == Intent.ACTION_VIEW) { "wrong_action" }
				val uri = checkNotNull(intent.data) { "missing_uri" }
				check(uri.scheme == "content") { "unsafe_uri" }
				check(intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0) { "missing_read_grant" }
				check(intent.flags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION == 0) { "unexpected_write_grant" }
				check(intent.clipData?.getItemAt(0)?.uri == uri) { "missing_clip_identity" }
				val text = contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() }
				check(text == EXPECTED_TEXT) { "wrong_document_bytes" }
				"ok"
			}.getOrElse { "failed:${it.message.orEmpty().take(120)}" }
		getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().putString(RESULT, result).commit()
		finish()
	}

	companion object {
		const val PREFERENCES = "document-viewer"
		const val RESULT = "result"
		const val EXPECTED_TEXT = "Clara Tor document acceptance\nexact bytes\n"
	}
}
