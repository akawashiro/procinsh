import QtQuick
import QtWebEngine
import "TourUrl.js" as TourUrl

Rectangle {
    id: root

    required property string serverUrl
    readonly property var address: TourUrl.tourUrl(serverUrl)
    property string statusText: ""
    property bool ready: false
    color: "#03090e"

    function openTour() {
        const target = address ? address.href : "about:blank";
        if (address && browser.url.toString() === target) browser.reload();
        else browser.url = target;
    }

    function applyAddress() {
        retry.stop();
        statusText = address ? qsTr("Connecting to procinsh…") : "";
        openTour();
    }

    onAddressChanged: {
        if (ready) applyAddress();
    }
    Component.onCompleted: {
        ready = true;
        applyAddress();
    }

    WebEngineView {
        id: browser
        anchors.fill: parent
        enabled: false
        focus: false
        activeFocusOnPress: false
        audioMuted: true
        backgroundColor: root.color
        url: "about:blank"
        profile: WebEngineProfile {
            offTheRecord: true
            onDownloadRequested: request => request.cancel()
        }
        settings.javascriptCanOpenWindows: false
        settings.javascriptCanAccessClipboard: false
        settings.localContentCanAccessFileUrls: false
        settings.webGLEnabled: true

        userScripts.collection: [{
            name: "procinsh wallpaper style",
            sourceUrl: Qt.resolvedUrl("wallpaper-style.js"),
            injectionPoint: WebEngineScript.DocumentReady,
        }]

        onNavigationRequested: request => {
            if (!request.isMainFrame || request.url.toString() === "about:blank") return;
            const destination = TourUrl.httpsUrl(request.url);
            if (!destination || destination.origin !== root.address?.origin) {
                request.action = WebEngineNavigationRequest.IgnoreRequest;
            }
        }

        onLoadingChanged: load => {
            const address = root.address;
            const destination = TourUrl.httpsUrl(load.url);
            if (!address || destination?.origin !== address.origin) return;
            if (load.status === WebEngineView.LoadSucceededStatus) {
                retry.stop();
                browser.runJavaScript(`(() => {
                    if (!document.querySelector('#world') || !document.querySelector('#tour')) return 'missing';
                    const failure = document.querySelector('#failure');
                    if (failure && !failure.hidden && failure.textContent.startsWith('WebGL2')) return 'webgl';
                    return 'ready';
                })()`, result => {
                        if (address !== root.address) return;
                        if (result === "webgl") {
                            root.statusText = qsTr("This wallpaper requires WebGL2 in Qt WebEngine.");
                        } else {
                            root.statusText = result === "ready" ? "" : qsTr("This URL did not load procinsh Space.");
                        }
                    });
            } else if (load.status === WebEngineView.LoadFailedStatus) {
                root.statusText = qsTr("Can't load procinsh. Check the HTTPS URL and your Tailscale connection.");
                retry.restart();
            }
        }

        onRenderProcessTerminated: {
            root.statusText = qsTr("The procinsh renderer stopped. Retrying…");
            retry.restart();
        }
    }

    Timer {
        id: retry
        interval: 5000
        onTriggered: root.openTour()
    }

    Rectangle {
        anchors.fill: parent
        color: root.color
        visible: !root.address || root.statusText.length > 0

        Text {
            anchors.centerIn: parent
            width: parent.width * 0.85
            horizontalAlignment: Text.AlignHCenter
            wrapMode: Text.Wrap
            color: "white"
            text: root.address ? root.statusText
                : qsTr("Set the procinsh HTTPS URL in the wallpaper settings.")
        }
    }
}
