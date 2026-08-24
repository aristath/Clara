plugins {
	alias(libs.plugins.android.application)
	alias(libs.plugins.kotlin.android)
	alias(libs.plugins.kotlin.compose)
}

android {
	namespace = "clara.app.ui"
	compileSdk = 36

	defaultConfig {
		applicationId = "clara.app"
		minSdk = 36
		targetSdk = 36
		versionCode = 1
		versionName = "0.1.0"
		testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
	}

	buildTypes {
		release {
			isMinifyEnabled = false
		}
	}
	packaging {
		resources {
			// bcprov and jspecify both ship an OSGi manifest — the app ignores
			// OSGi metadata, so drop it from the merged resources.
			excludes += setOf("META-INF/versions/9/OSGI-INF/MANIFEST.MF")
		}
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
	buildFeatures {
		compose = true
	}
}

dependencies {
	implementation(project(":system"))
	implementation(project(":core"))
	implementation(libs.kotlinx.serialization.json)
	implementation(platform(libs.compose.bom))
	implementation(libs.compose.ui)
	implementation(libs.compose.ui.graphics)
	implementation(libs.compose.ui.tooling.preview)
	implementation(libs.compose.material3)
	implementation(libs.compose.material.icons.extended)
	implementation(libs.activity.compose)
	implementation(libs.zxing.core)
	implementation(libs.androidx.core.ktx)
	implementation(libs.androidx.lifecycle.runtime.ktx)
	implementation(libs.androidx.lifecycle.runtime.compose)
	implementation(libs.androidx.camera.core)
	implementation(libs.androidx.camera.camera2)
	implementation(libs.androidx.camera.lifecycle)
	implementation(libs.androidx.camera.view)
	testImplementation(libs.junit.jupiter)
	debugImplementation(libs.compose.ui.tooling)
	androidTestImplementation(platform(libs.compose.bom))
	androidTestImplementation(libs.compose.ui.test.junit4)
	androidTestImplementation(libs.androidx.test.runner)
	androidTestImplementation(libs.androidx.test.junit)
	debugImplementation(libs.compose.ui.test.manifest)
}

tasks.withType<Test>().configureEach {
	useJUnitPlatform()
}
