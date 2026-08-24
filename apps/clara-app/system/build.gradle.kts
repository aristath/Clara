plugins {
	alias(libs.plugins.android.library)
	alias(libs.plugins.kotlin.android)
	alias(libs.plugins.kotlinx.serialization)
}

android {
	namespace = "clara.app.system"
	compileSdk = 36

	defaultConfig {
		minSdk = 36
	}

	compileOptions {
		sourceCompatibility = JavaVersion.VERSION_21
		targetCompatibility = JavaVersion.VERSION_21
	}
	kotlin {
		compilerOptions {
			jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
		}
	}
}

dependencies {
	implementation(project(":core"))
	implementation(libs.androidx.core.ktx)
	implementation(libs.kotlinx.coroutines.core)
	implementation(libs.kotlinx.serialization.json)
	// Tor (the phone's own client — the global door): the Guardian Project
	// binaries (same tor 0.4.9.11 as the box) + jtorctl (its control client).
	implementation("info.guardianproject:tor-android:0.4.9.11")
	implementation("info.guardianproject:jtorctl:0.4.5.7")
}
