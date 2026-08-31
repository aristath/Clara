package clara.app.ui.tile

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import clara.app.system.service.DataSyncService
import clara.app.ui.MainActivity
import clara.app.ui.invocation.ClaraInvocationActions

class QuickPromptTileService : TileService() {
	override fun onStartListening() {
		super.onStartListening()
		qsTile?.apply {
			state = Tile.STATE_ACTIVE
			label = "Clara"
			subtitle = if (DataSyncService.connectionState.value.connected) "Clara connected" else "Quick prompt"
			contentDescription = "Ask Clara"
			updateTile()
		}
	}

	override fun onClick() {
		super.onClick()
		startActivityAndCollapse(
			PendingIntent.getActivity(
				this,
				REQUEST_CODE,
				activityIntent(this),
				PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
			),
		)
	}

	companion object {
		private const val REQUEST_CODE = 201

		internal fun activityIntent(context: Context): Intent =
			Intent(context, MainActivity::class.java)
				.setAction(ClaraInvocationActions.QUICK_PROMPT)
				.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
	}
}
