package clara.app.ui.files

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import java.io.File
import java.util.concurrent.LinkedBlockingQueue

/** Debug-only host proving the exact full-resolution camera contract used by chat. */
class PhotoCaptureFixtureActivity : ComponentActivity() {
	private val launcher =
		registerForActivityResult(ActivityResultContracts.TakePicture()) { saved ->
			val path = pendingPath
			results.offer(PhotoCaptureContractResult(saved, path, path?.let(::File)?.length() ?: 0L))
			finish()
		}
	private var pendingPath: String? = null

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		pendingPath = savedInstanceState?.getString(STATE_PATH)
		if (savedInstanceState == null) {
			val target = PhotoCaptureStore(this).create()
			pendingPath = target.path
			launcher.launch(target.uri)
		}
	}

	override fun onSaveInstanceState(outState: Bundle) {
		outState.putString(STATE_PATH, pendingPath)
		super.onSaveInstanceState(outState)
	}

	companion object {
		private const val STATE_PATH = "pending_path"
		val results = LinkedBlockingQueue<PhotoCaptureContractResult>()
	}
}

data class PhotoCaptureContractResult(
	val saved: Boolean,
	val path: String?,
	val bytes: Long,
)
