package clara.app.ui.health

import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import androidx.health.connect.client.HealthConnectClient
import clara.app.ui.assistant.assistantSettingsIntent
import clara.app.ui.design.ClaraPalettePreference
import clara.app.ui.design.ClaraTheme

/** Android's required Health Connect permission-use disclosure, reachable from Health Connect itself. */
class HealthPermissionUsageActivity : FragmentActivity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		setContent {
			ClaraTheme(ClaraPalettePreference.load(this@HealthPermissionUsageActivity)) {
				Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
					HealthPermissionUsageScreen(
						onManageClara = { startActivity(assistantSettingsIntent(this@HealthPermissionUsageActivity)) },
						onManageAndroid = {
							startActivity(HealthConnectClient.getHealthConnectManageDataIntent(this@HealthPermissionUsageActivity))
						},
					)
				}
			}
		}
	}
}

@Composable
internal fun HealthPermissionUsageScreen(
	onManageClara: () -> Unit,
	onManageAndroid: () -> Unit,
) {
	Column(
		Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 28.dp),
		verticalArrangement = Arrangement.spacedBy(14.dp),
	) {
		Text("How Clara uses health data", style = MaterialTheme.typography.headlineSmall)
		Text("Clara reads and writes only the Health Connect record types you select. Read access helps Clara answer questions, identify trends, prepare summaries, and support routines and reminders.")
		Text("Approved records sync only to your paired Clara over Tor. Clara preserves their source, encrypts sensitive phone state, and never sells or shares this information with an advertising service.")
		Text("Writing is separately authorized by record type. Clara can add a record only as its legitimate source, after you review the exact values and confirm with a strong biometric.")
		Text("You choose the history range and how long Clara retains its copy. You can preview access, stop collection, or delete Clara’s retained copies at any time. Those actions never delete original records from Health Connect.")
		Text(
			"Clara can assist with health context, but it is not medical diagnosis, medical advice, or emergency monitoring.",
			style = MaterialTheme.typography.bodyMedium,
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
		Button(onClick = onManageClara, modifier = Modifier.fillMaxWidth()) { Text("Manage in Clara") }
		OutlinedButton(onClick = onManageAndroid, modifier = Modifier.fillMaxWidth()) { Text("Manage in Health Connect") }
	}
}
