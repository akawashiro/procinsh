package com.akawashiro.procinsh.wallpaper

import android.content.Context
import android.net.Uri
import java.net.URI

internal class WallpaperSettings(context: Context) {
    private val preferences = context.getSharedPreferences("wallpaper", Context.MODE_PRIVATE)

    var serverUrl: String?
        get() = preferences.getString("server_url", null)
        set(value) = preferences.edit().putString("server_url", value).apply()
}

internal fun httpsAddress(value: String): URI? {
    val address = runCatching { URI(value).parseServerAuthority() }.getOrNull() ?: return null
    return address.takeIf {
        it.scheme.equals("https", ignoreCase = true) &&
            it.host != null && it.rawUserInfo == null &&
            (it.port == -1 || it.port in 1..65535)
    }
}

internal fun tourUrl(address: URI): String {
    val query = address.rawQuery.orEmpty().split('&').filter { parameter ->
        parameter.isNotEmpty() && Uri.decode(parameter.substringBefore('=')) != "tour"
    }
    return Uri.parse(address.toASCIIString()).normalizeScheme().buildUpon()
        .encodedQuery((query + "tour=1").joinToString("&"))
        .build().toString()
}

internal fun sameOrigin(address: URI, url: Uri): Boolean {
    val destination = httpsAddress(url.toString()) ?: return false
    val port = if (address.port == -1) 443 else address.port
    val destinationPort = if (destination.port == -1) 443 else destination.port
    return address.host.equals(destination.host, ignoreCase = true) && port == destinationPort
}
