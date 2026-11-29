import QtQuick
import org.kde.plasma.plasmoid

WallpaperItem {
    id: wallpaper

    TourView {
        anchors.fill: parent
        serverUrl: wallpaper.configuration.ServerUrl
    }
}
