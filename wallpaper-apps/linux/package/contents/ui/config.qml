import QtQuick
import QtQuick.Controls as Controls
import org.kde.kirigami as Kirigami
import "TourUrl.js" as TourUrl

Kirigami.FormLayout {
    property alias cfg_ServerUrl: address.text
    property string cfg_ServerUrlDefault

    Controls.TextField {
        id: address
        Kirigami.FormData.label: qsTr("procinsh Space HTTPS URL:")
        inputMethodHints: Qt.ImhUrlCharactersOnly | Qt.ImhNoPredictiveText
        placeholderText: "https://host.example:9090/"
    }

    Kirigami.InlineMessage {
        visible: address.text.trim().length > 0 && !TourUrl.httpsUrl(address.text)
        type: Kirigami.MessageType.Warning
        text: qsTr("Enter a valid HTTPS URL without credentials.")
    }
}
