package clara.app.ui.screen

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts

/** Deliberately visible only while Android owns the per-session consent UI. */
class ScreenProjectionRequestActivity : ComponentActivity() {
	private val recorder by lazy { AndroidScreenRecorder(this) }
	private val permission =
		registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
			recorder.start(result.resultCode, result.data)
			finish()
		}

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		if (savedInstanceState == null) {
			runCatching { permission.launch(recorder.captureIntent()) }
				.onFailure {
					ScreenRecordingService.reportCommandFailure(it)
					finish()
				}
		}
	}
}
