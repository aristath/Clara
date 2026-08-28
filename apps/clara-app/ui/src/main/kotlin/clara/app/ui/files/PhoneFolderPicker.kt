package clara.app.ui.files

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import androidx.activity.result.contract.ActivityResultContract

data class PhoneFolderSelection(
	val uri: Uri,
	val grantedFlags: Int,
)

/** Preserves the exact read/write grant returned by Android's folder picker. */
class OpenPhoneFolderContract : ActivityResultContract<Uri?, PhoneFolderSelection?>() {
	override fun createIntent(context: Context, input: Uri?): Intent =
		Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
			.addFlags(
				Intent.FLAG_GRANT_READ_URI_PERMISSION or
					Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
					Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
					Intent.FLAG_GRANT_PREFIX_URI_PERMISSION,
			)
			.apply { if (input != null) putExtra(DocumentsContract.EXTRA_INITIAL_URI, input) }

	override fun parseResult(resultCode: Int, intent: Intent?): PhoneFolderSelection? {
		if (resultCode != Activity.RESULT_OK) return null
		val uri = intent?.data ?: return null
		val grantedFlags =
			intent.flags and
				(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
		return PhoneFolderSelection(uri, grantedFlags)
	}
}
