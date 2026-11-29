package com.akawashiro.procinsh.wallpaper

import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.service.wallpaper.WallpaperService
import android.util.Log
import android.view.SurfaceHolder
import java.net.URI

class SpaceWallpaperService : WallpaperService() {
    override fun onCreateEngine(): Engine = SpaceEngine()

    private inner class SpaceEngine : Engine() {
        private val settings = WallpaperSettings(this@SpaceWallpaperService)
        private var size: Pair<Int, Int>? = null
        private var visible = false
        private var rendering: Rendering? = null

        override fun onCreate(surfaceHolder: SurfaceHolder) {
            super.onCreate(surfaceHolder)
            setTouchEventsEnabled(false)
            setOffsetNotificationsEnabled(false)
        }

        override fun onVisibilityChanged(visible: Boolean) {
            this.visible = visible
            updateRendering()
        }

        override fun onSurfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
            super.onSurfaceChanged(holder, format, width, height)
            size = (width to height).takeIf { width > 0 && height > 0 }
            updateRendering()
        }

        override fun onSurfaceRedrawNeeded(holder: SurfaceHolder) = updateRendering()

        override fun onSurfaceDestroyed(holder: SurfaceHolder) {
            size = null
            stopRendering()
            super.onSurfaceDestroyed(holder)
        }

        override fun onDestroy() {
            visible = false
            stopRendering()
            super.onDestroy()
        }

        private fun updateRendering() {
            val dimensions = size
            val holder = surfaceHolder
            if (!visible || dimensions == null || !holder.surface.isValid) {
                stopRendering()
                return
            }

            val address = settings.serverUrl?.let(::httpsAddress)
            if (rendering?.let { it.address == address && it.size == dimensions } == true) return
            stopRendering()
            val wallpaperContext = displayContext ?: this@SpaceWallpaperService
            val displays = wallpaperContext.getSystemService(DisplayManager::class.java)
            var display: VirtualDisplay? = null
            var presentation: SpacePresentation? = null
            try {
                // Let the compositor write the hardware-accelerated WebView to the wallpaper Surface.
                display = checkNotNull(
                    displays.createVirtualDisplay(
                        "procinsh Wallpaper",
                        dimensions.first,
                        dimensions.second,
                        wallpaperContext.resources.displayMetrics.densityDpi,
                        holder.surface,
                        DisplayManager.VIRTUAL_DISPLAY_FLAG_PRESENTATION or
                            DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY,
                    ),
                )
                presentation = SpacePresentation(wallpaperContext, display.display, address)
                presentation.show()
                rendering = Rendering(address, dimensions, display, presentation)
                presentation.setOnDismissListener {
                    if (rendering?.presentation === presentation) {
                        Log.w(TAG, "The wallpaper display closed unexpectedly")
                        stopRendering()
                    }
                }
            } catch (error: RuntimeException) {
                Log.w(TAG, "Could not start the wallpaper display", error)
                presentation?.close()
                display?.release()
            }
        }

        private fun stopRendering() {
            val previous = rendering ?: return
            rendering = null
            previous.presentation.close()
            previous.display.release()
        }
    }

    private class Rendering(
        val address: URI?,
        val size: Pair<Int, Int>,
        val display: VirtualDisplay,
        val presentation: SpacePresentation,
    )

    private companion object {
        const val TAG = "SpaceWallpaper"
    }
}
