require('dotenv').config();
const { parseBlockedDateRanges } = require('./blocked-dates');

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

// Only book when the target date falls on one of these days (e.g. "MON,TUE,WED,THU,FRI"). Empty = every day.
const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
config.preferredDays = (process.env.PREFERRED_DAYS || "")
    .split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    .map(s => DAY_NAMES.find(d => s === d || s === { SUN: 'SUNDAY', MON: 'MONDAY', TUE: 'TUESDAY', WED: 'WEDNESDAY', THU: 'THURSDAY', FRI: 'FRIDAY', SAT: 'SATURDAY' }[d]) || s);
const badDays = config.preferredDays.filter(d => !DAY_NAMES.includes(d));
if (badDays.length) {
    console.error(`PREFERRED_DAYS has unknown day(s): ${badDays.join(', ')}. Use MON,TUE,WED,THU,FRI,SAT,SUN.`);
    process.exit(1);
}

// Block classes whose calendar date falls within any of these inclusive ranges.
try {
    config.blockedDateRanges = parseBlockedDateRanges(process.env.BLOCKED_DATES);
} catch (err) {
    console.error(err.message);
    process.exit(1);
}

// Some forks needed a city cookie because GitHub's servers are outside India.
if (process.env.PREFERRED_CITY && !/(^|;\s*)city=/.test(config.cookies)) {
    config.cookies += `; city=${process.env.PREFERRED_CITY.trim()}`;
}

// Booking-window wait: when the run starts shortly before cult.fit opens the next day's
// schedule (~10:00 PM IST), poll until that new day appears instead of booking an older one.
const hms = (v, d) => {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec((v || d).trim());
    if (!m) { console.error(`Bad time "${v}", expected HH:MM:SS`); process.exit(1); }
    return (+m[1]) * 3600 + (+m[2]) * 60 + (+(m[3] || 0));
};
config.waitForNewDay = truthy(process.env.WAIT_FOR_NEW_DAY);
config.windowOpen = hms(process.env.WINDOW_OPEN, '22:00:00');   // IST
config.waitUntil = hms(process.env.WAIT_UNTIL, '22:20:00');     // IST, give up waiting after this
config.waitLeadMinutes = parseFloat(process.env.WAIT_LEAD_MINUTES || '45');
config.pollSeconds = parseFloat(process.env.POLL_SECONDS || '10');

// Optional: book this date (YYYY-MM-DD) instead of the newest open day. Used for manual test runs.
// It skips the booking-window wait and PREFERRED_DAYS, since the date was chosen on purpose.
config.targetDate = (process.env.TARGET_DATE || "").trim() || null;
if (config.targetDate && !/^\d{4}-\d{2}-\d{2}$/.test(config.targetDate)) {
    console.error(`TARGET_DATE must look like 2026-12-01, got "${config.targetDate}".`);
    process.exit(1);
}

module.exports = config;
