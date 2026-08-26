package clara.app.ui.components

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

@Composable
fun QuietTab(
	selected: Boolean,
	label: String,
	onClick: () -> Unit,
) {
	TextButton(
		onClick = onClick,
		modifier = Modifier.semantics { this.selected = selected },
		contentPadding = PaddingValues(horizontal = 8.dp),
	) {
		Text(
			label,
			style = MaterialTheme.typography.labelLarge,
			fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
			color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
		)
	}
}
