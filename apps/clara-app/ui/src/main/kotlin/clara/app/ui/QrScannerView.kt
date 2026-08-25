package clara.app.ui

import android.graphics.ImageFormat
import android.os.Handler
import android.os.Looper
import android.util.Size
import android.view.Surface
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.concurrent.Executors

/**
 * Live camera preview with QR decode — CameraX (the documented camera
 * stack) + ZXing.
 *
 * Per the CameraX docs, [PreviewView] owns the preview geometry: it
 * letterboxes the sensor's aspect ratio (FIT_CENTER) and applies the
 * correct rotation for the current device orientation itself — no manual
 * `setRotation` math, no stretch. Decoding runs on an [ImageAnalysis]
 * use case (KEEP_ONLY_LATEST backpressure, so a slow decode never
 * backpressures the camera) over the Y plane of each YUV_420_888 frame,
 * throttled to ~4 fps.
 */
@Composable
fun QrScannerView(
	onResult: (String) -> Unit,
	onCameraError: (String) -> Unit,
	modifier: Modifier = Modifier.fillMaxSize(),
) {
	val lifecycleOwner = LocalLifecycleOwner.current
	var settled by remember { mutableStateOf(false) }
	val decodeExecutor = remember { Executors.newSingleThreadExecutor() }
	val main = remember { Handler(Looper.getMainLooper()) }
	DisposableEffect(decodeExecutor) {
		onDispose { decodeExecutor.shutdownNow() }
	}

	Box(modifier = modifier) {
		AndroidView(
			modifier = Modifier.fillMaxSize(),
			factory = { ctx ->
				val previewView = PreviewView(ctx)
				// Default scale type is FIT_CENTER: letterboxed, never
				// stretched — the whole class of "distorted preview" bugs
				// from hand-rolled aspect math doesn't exist.
				var lastDecodeAtNs = 0L

				val analysis =
					ImageAnalysis
						.Builder()
						.setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
						.setResolutionSelector(
							ResolutionSelector
								.Builder()
								.setResolutionStrategy(
									ResolutionStrategy(
										Size(1280, 720),
										ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER,
									),
								)
								.build(),
						)
						.build()
						.also { useCase ->
							useCase.setAnalyzer(decodeExecutor) { proxy ->
								if (settled) {
									proxy.close()
									return@setAnalyzer
								}
								val now = System.nanoTime()
								if (now - lastDecodeAtNs < 250_000_000L) {
									// ~4 fps decode throttle
									proxy.close()
									return@setAnalyzer
								}
								lastDecodeAtNs = now
								val raw =
									try {
										decodeQr(proxy)
									} finally {
										proxy.close()
									}
								if (!raw.isNullOrEmpty()) {
									main.post {
										if (!settled) {
											settled = true
											onResult(raw)
										}
									}
								}
							}
						}
				val preview =
					Preview
						.Builder()
						// The scanner screen is portrait; PreviewView still
						// applies the device-rotation correction on top.
						.setTargetRotation(Surface.ROTATION_0)
						.build()
						.also { it.setSurfaceProvider(previewView.surfaceProvider) }

				// Docs: bindToLifecycle must run on the main thread; the
				// provider future resolves off-main.
				ProcessCameraProvider
					.getInstance(ctx)
					.addListener(
						{
							val provider = ProcessCameraProvider.getInstance(ctx).get()
							runCatching {
								provider.unbindAll()
								provider.bindToLifecycle(
									lifecycleOwner,
									CameraSelector.DEFAULT_BACK_CAMERA,
									preview,
									analysis,
								)
							}.onFailure { e ->
								main.post { onCameraError(e.message ?: "camera failed to start") }
							}
						},
						ContextCompat.getMainExecutor(ctx),
					)
				previewView
			},
			onRelease = { view ->
				// Stop the camera when the scanner overlay leaves the
				// composition (the activity lifecycle outlives the overlay).
				ProcessCameraProvider
					.getInstance(view.context)
					.addListener(
						{
							runCatching { ProcessCameraProvider.getInstance(view.context).get().unbindAll() }
						},
						ContextCompat.getMainExecutor(view.context),
					)
			},
		)
	}
}

/**
 * ZXing decode of the Y plane of a YUV_420_888 [ImageProxy]. Handles
 * `rowStride` padding (the CameraX-documented pattern) so frames whose
 * stride differs from the width decode correctly.
 */
private fun decodeQr(proxy: ImageProxy): String? {
	// The platform image-format values are identical in android.graphics
	// and android.media ImageFormat; the media class is hidden in API 36.
	if (proxy.format != ImageFormat.YUV_420_888) return null
	val plane = proxy.planes[0]
	val buffer = plane.buffer
	val stride = plane.rowStride
	val width = proxy.width
	val height = proxy.height
	val data = ByteArray(buffer.remaining())
	buffer.get(data)
	return decodeQrLuminance(data, width, height, stride)
}

/** Decode one CameraX Y plane, including frames whose rows contain padding. */
internal fun decodeQrLuminance(
	data: ByteArray,
	width: Int,
	height: Int,
	rowStride: Int,
): String? {
	if (width <= 0 || height <= 0 || rowStride < width || data.size < (height - 1) * rowStride + width) return null
	val source =
		object : LuminanceSource(width, height) {
			override fun getRow(
				y: Int,
				row: ByteArray?,
			): ByteArray {
				val target = row?.takeIf { it.size >= width } ?: ByteArray(width)
				System.arraycopy(data, y * rowStride, target, 0, width)
				return target
			}

			override fun getMatrix(): ByteArray {
				val matrix = ByteArray(width * height)
				for (y in 0 until height) {
					System.arraycopy(data, y * rowStride, matrix, y * width, width)
				}
				return matrix
			}
		}
	val reader = QRCodeReader()
	val bitmap = BinaryBitmap(HybridBinarizer(source))
	for (hints in listOf(HINTS, PURE_HINTS)) {
		try {
			return reader.decode(bitmap, hints)?.text
		} catch (_: Exception) {
			reader.reset()
		}
	}
	return null
}

private val HINTS =
	mapOf<DecodeHintType, Any>(
		DecodeHintType.TRY_HARDER to true,
	)

private val PURE_HINTS =
	mapOf<DecodeHintType, Any>(
		DecodeHintType.PURE_BARCODE to true,
	)
