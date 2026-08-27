package clara.app.ui.files

import android.app.Activity
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import java.util.concurrent.LinkedBlockingQueue

/** Debug-only host proving the Google Play services scanner launch and result contract. */
class DocumentScannerFixtureActivity : ComponentActivity() {
	private val launcher =
		registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
			val scan = if (result.resultCode == Activity.RESULT_OK) GmsDocumentScanningResult.fromActivityResultIntent(result.data) else null
			results.offer(DocumentScannerContractResult(result.resultCode, scan?.pages?.size ?: 0, scan?.pdf != null, null))
			finish()
		}

	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		if (savedInstanceState != null) return
		val options =
			GmsDocumentScannerOptions.Builder()
				.setGalleryImportAllowed(true)
				.setPageLimit(2)
				.setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_JPEG, GmsDocumentScannerOptions.RESULT_FORMAT_PDF)
				.setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)
				.build()
		GmsDocumentScanning.getClient(options).getStartScanIntent(this)
			.addOnSuccessListener { sender -> launcher.launch(IntentSenderRequest.Builder(sender).build()) }
			.addOnFailureListener { error ->
				results.offer(DocumentScannerContractResult(null, 0, false, error.message ?: error.javaClass.simpleName))
				finish()
			}
	}

	companion object {
		val results = LinkedBlockingQueue<DocumentScannerContractResult>()
	}
}

data class DocumentScannerContractResult(
	val resultCode: Int?,
	val pageCount: Int,
	val hasPdf: Boolean,
	val error: String?,
)
