package com.akawashiro.procinsh.wallpaper

import android.app.Activity
import android.app.WallpaperManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import kotlin.math.roundToInt

class WallpaperSettingsActivity : Activity() {
    @Suppress("DEPRECATION") // Enable edge-to-edge on Android 12–14 as well.
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setDecorFitsSystemWindows(false)

        val settings = WallpaperSettings(this)
        val scroll = ScrollView(this)
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(32), dp(24), dp(24))
        }
        scroll.addView(content)
        scroll.setOnApplyWindowInsetsListener { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or
                    WindowInsets.Type.ime(),
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            windowInsets
        }

        val url = EditText(this).apply {
            id = R.id.server_url
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            setHint(R.string.url_hint)
            setText(settings.serverUrl.orEmpty())
        }
        content.addView(TextView(this).apply {
            setText(R.string.app_name)
            textSize = 28f
            isAccessibilityHeading = true
        })
        content.addView(TextView(this).apply {
            setText(R.string.settings_description)
            textSize = 16f
            setPadding(0, dp(12), 0, dp(24))
        })
        content.addView(TextView(this).apply {
            setText(R.string.url_label)
            labelFor = url.id
        })
        content.addView(url)
        content.addView(Button(this).apply {
            setText(R.string.preview_button)
            setOnClickListener {
                val address = httpsAddress(url.text.toString().trim())
                if (address == null) {
                    url.error = getString(R.string.invalid_url)
                } else {
                    settings.serverUrl = address.toASCIIString()
                    openWallpaperPreview()
                }
            }
        })
        setContentView(scroll)
    }

    private fun openWallpaperPreview() {
        val component = ComponentName(this, SpaceWallpaperService::class.java)
        val preview = Intent(WallpaperManager.ACTION_CHANGE_LIVE_WALLPAPER)
            .putExtra(WallpaperManager.EXTRA_LIVE_WALLPAPER_COMPONENT, component)
        try {
            startActivity(preview)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.preview_unavailable, Toast.LENGTH_LONG).show()
        }
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()
}
