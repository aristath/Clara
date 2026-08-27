package clara.app.ui.contacts

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.ContactsContract
import java.util.concurrent.LinkedBlockingQueue

/** Debug-only caller that receives the temporary URI grant issued by Android's contact picker. */
class ContactPickerFixtureActivity : Activity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		current = this
		if (savedInstanceState == null) {
			startActivityForResult(Intent(Intent.ACTION_PICK, ContactsContract.Contacts.CONTENT_URI), REQUEST_CONTACT)
		}
	}

	@Suppress("DEPRECATION")
	override fun onActivityResult(
		requestCode: Int,
		resultCode: Int,
		data: Intent?,
	) {
		super.onActivityResult(requestCode, resultCode, data)
		if (requestCode != REQUEST_CONTACT) return
		results.offer(data?.data)
	}

	override fun onDestroy() {
		if (current === this) current = null
		super.onDestroy()
	}

	companion object {
		private const val REQUEST_CONTACT = 41
		val results = LinkedBlockingQueue<Uri?>()
		@Volatile var current: ContactPickerFixtureActivity? = null
	}
}
