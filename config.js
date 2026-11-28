require('dotenv').config();

// Matches -H 'name: value' (also -H $'...' and --header), case-insensitive on the header name.
function headerValue(curlString, name) {
    const re = new RegExp(`(?:-H|--header)\\s+\\$?'${name}:\\s*([^']*)'`, 'i');
    const m = curlString.match(re);
    return m ? m[1].trim() : "";
}

function parseCurlCommand(curlString) {
    // Tolerate a multi-line paste: drop "\" line continuations and newlines.
    curlString = curlString.replace(/\\\r?\n/g, ' ').replace(/\r?\n/g, ' ');

    const config = {
        apiKey: headerValue(curlString, 'apikey'),
        appVersion: headerValue(curlString, 'appversion'),
        browserName: headerValue(curlString, 'browsername'),
        osName: headerValue(curlString, 'osname'),
        timezone: headerValue(curlString, 'timezone'),
        userAgent: headerValue(curlString, 'user-agent'),
        referer: headerValue(curlString, 'referer'),
        cookies: ""
    };

    // Chrome puts cookies in -b '...' (sometimes -b $'...'); Firefox/Safari use -H 'Cookie: ...'.
    const cookieFlag = curlString.match(/(?:-b|--cookie)\s+\$?'([^']+)'/);
    config.cookies = cookieFlag ? cookieFlag[1] : headerValue(curlString, 'cookie');

    return config;
}

let config;

if (process.env.CURL_COMMAND) {
    config = parseCurlCommand(process.env.CURL_COMMAND);
} else if (process.env.COOKIES) {
    config = {
        apiKey: process.env.API_KEY || "",
        appVersion: process.env.APP_VERSION || "",
        browserName: process.env.BROWSER_NAME || "",
        osName: process.env.OS_NAME || "",
        timezone: process.env.TIMEZONE || "",
        cookies: process.env.COOKIES
    };
} else {
    console.error(
        "No credentials found. Add the CURL_COMMAND repository secret " +
        "(Settings -> Secrets and variables -> Actions)."
    );
    process.exit(1);
}

// Fall back to the values cult.fit's web app sends, if the copied request didn't carry them.
config.apiKey = config.apiKey || "9d153009-e961-4718-a343-2a36b0a1d1fd";
config.appVersion = config.appVersion || "7";
config.browserName = config.browserName || "Chrome";
config.osName = config.osName || "browser";
config.timezone = config.timezone || "Asia/Kolkata";

if (!config.cookies) {
    console.error(
        "CURL_COMMAND has no cookies in it. Copy the request again with " +
        "DevTools -> Network -> right-click a cult.fit request -> Copy as cURL (bash)."
    );
    process.exit(1);
}

const truthy = v => /^(1|true|yes)$/i.test((v || "").trim());

config.preferredCenter = process.env.PREFERRED_CENTER && process.env.PREFERRED_CENTER.trim()
    ? parseInt(process.env.PREFERRED_CENTER.trim(), 10)
    : null;
config.preferredSlots = process.env.PREFERRED_SLOTS && process.env.PREFERRED_SLOTS.trim()
    ? process.env.PREFERRED_SLOTS.split(',').map(s => s.trim()).filter(Boolean)
    : ['07:00:00', '08:00:00', '09:00:00'];
config.preferredWorkout = (process.env.PREFERRED_WORKOUT || "HRX WORKOUT").trim();
config.enableWaitlist = (process.env.ENABLE_WAITLIST || "").trim().toLowerCase() !== 'false';
config.debug = truthy(process.env.DEBUG);
config.dryRun = truthy(process.env.DRY_RUN);

module.exports = config;
