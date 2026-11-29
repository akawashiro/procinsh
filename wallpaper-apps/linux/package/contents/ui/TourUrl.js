function httpsUrl(input) {
    try {
        const address = new URL(input.toString().trim());
        if (address.protocol === "https:" && address.hostname && !address.username && !address.password) {
            return address;
        }
    } catch (_) {
        // Configuration fields can contain partially entered URLs.
    }
    return null;
}

function tourUrl(source) {
    const address = httpsUrl(source);
    if (address) {
        const parameters = address.search.slice(1).split("&").filter(part => {
            try {
                return part.length > 0 && decodeURIComponent(part.split("=")[0]) !== "tour";
            } catch (_) {
                return true;
            }
        });
        parameters.push("tour=1");
        address.search = "?" + parameters.join("&");
    }
    return address;
}
