#!/usr/bin/env bash
# Offline tests for index.js against a fake cult.fit (test/mock-fetch.js). No network, no real credentials.
set -u
cd "$(dirname "$0")/.."

CHROME="curl 'https://www.cult.fit/api/user' -H 'accept: application/json' -H 'apikey: k' -b 'deviceId=x; at=TESTTOKEN; st=y' -H 'user-agent: UA'"
FIREFOX="curl 'https://www.cult.fit/api/user' -H 'Accept: application/json' -H 'Cookie: deviceId=x; at=TESTTOKEN; st=y'"
MULTILINE="curl 'https://www.cult.fit/api/user' \\
  -H 'apikey: k' \\
  -b 'at=TESTTOKEN'"

fail=0
# check <name> <expected exit> <must contain> <must NOT contain> -- env assignments...
check() {
    local name=$1 want=$2 has=$3 hasnt=$4; shift 5
    out=$(env -i PATH="$PATH" HOME="$HOME" "$@" node -r ./test/mock-fetch.js "${SCRIPT:-index.js}" 2>&1); code=$?
    if [ "$code" != "$want" ] || ! grep -qF -- "$has" <<<"$out" || { [ -n "$hasnt" ] && grep -qF -- "$hasnt" <<<"$out"; }; then
        echo "FAIL: $name (exit $code, want $want)"; echo "$out" | sed 's/^/    /'; fail=1
    else
        echo "ok:   $name"
    fi
}

check "no center: lists centers, books nothing" 1 "151  Cult Test Center  [indiranagar]" "MOCK POST" -- CURL_COMMAND="$CHROME" MOCK_SCENARIO=available
check "books preferred center, not other center"  0 "MOCK POST /api/cult/class/3/book" "class/1/" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=available
check "dry run books nothing"                     0 "DRY RUN: would book class 3" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 DRY_RUN=true
check "slots with spaces, lowercase workout"      0 "MOCK POST /api/cult/class/3/book" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_SLOTS="07:00:00, 08:00:00" PREFERRED_WORKOUT="hrx workout"
check "workout not in old hardcoded list"         0 "MOCK POST /api/cult/class/4/book" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_WORKOUT="Yoga"
check "full + waitlist on joins waitlist"         0 "Joined waitlist successfully" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=full
check "full + waitlist off books nothing"         1 "No bookable HRX WORKOUT" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=full ENABLE_WAITLIST=false
check "already booked skips"                      0 "Already booked" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=booked
check "expired session fails loudly"              1 "Login Required" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=expired
check "Firefox-style Cookie header parsed"        0 "MOCK POST /api/cult/class/3/book" "" -- CURL_COMMAND="$FIREFOX" PREFERRED_CENTER=151
check "multi-line paste parsed"                   0 "MOCK POST /api/cult/class/3/book" "" -- CURL_COMMAND="$MULTILINE" PREFERRED_CENTER=151
check "no cookies fails before any request"       1 "has no cookies" "MOCK POST" -- CURL_COMMAND="curl 'https://www.cult.fit/x' -H 'apikey: k'" PREFERRED_CENTER=151
check "debug lists classes"                       0 "[DEBUG]   - HRX WORKOUT: AVAILABLE" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 DEBUG=true DRY_RUN=true
check "range skips nearby-center class at 17:30"  0 "MOCK POST /api/cult/class/5/book" "class/7/" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_SLOTS="17:30:00-23:00:00"
check "weekday filter allows WED"                 0 "MOCK POST /api/cult/class/5/book" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_SLOTS="17:30-23:00" PREFERRED_DAYS="MON,TUE,WED,THU,FRI"
check "weekday filter skips non-matching day"     0 "WED is not in PREFERRED_DAYS" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_DAYS="SAT,SUN"
check "bad weekday rejected"                      1 "unknown day" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_DAYS="MONDAYY,XYZ"
check "waits for new day before booking"          0 "Booking for 2026-12-02" "Booking for 2026-12-01" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=opening WAIT_FOR_NEW_DAY=true WINDOW_OPEN=23:59:59 WAIT_UNTIL=23:59:59 WAIT_LEAD_MINUTES=1440 POLL_SECONDS=0.05
check "no wait outside the window"                0 "Booking for 2026-12-01" "Waiting" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=opening WAIT_FOR_NEW_DAY=false
check "signed-out cookies fail before booking"   1 "Login Required" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=anon
check "no membership warns"                       0 "no active membership" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=nomember DRY_RUN=true
check "center with no matching classes"           1 "No bookable HRX WORKOUT" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=42
check "exact times first, then rest of range"     0 "MOCK POST /api/cult/class/5/book" "class/6/" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_SLOTS="19:00:00,18:00:00,17:00:00-23:00:00"
check "falls back to range when priorities empty" 0 "MOCK POST /api/cult/class/6/book" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_SLOTS="19:00:00,20:00:00,17:00:00-23:00:00"
check "seat later beats waitlist at top priority" 0 "MOCK POST /api/cult/class/6/book" "class/3/" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=full PREFERRED_SLOTS="08:00:00,17:00:00-23:00:00"
check "logs skipped waitlist"                     0 "Skipping waitlist at 08:00:00: a seat is free at 17:00:00" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=full PREFERRED_SLOTS="08:00:00,17:00:00-23:00:00" DRY_RUN=true
check "waitlist used when no seat anywhere"       0 "MOCK POST /api/cult/class/3/book" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=full PREFERRED_SLOTS="08:00:00,09:00:00"
check "backwards range still matches"          0 "MOCK POST /api/cult/class/6/book" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_SLOTS="23:00:00-17:00:00"
check "target date: books that day"              0 "MOCK POST /api/cult/class/5/book" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 TARGET_DATE=2026-12-02 PREFERRED_SLOTS="17:30-23:00"
check "target date: ignores PREFERRED_DAYS"       0 "MOCK POST /api/cult/class/3/book" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 TARGET_DATE=2026-12-02 PREFERRED_DAYS=SAT
check "target date: older day, not the newest"    1 "No bookable HRX WORKOUT class at your slots on 2026-12-01" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 TARGET_DATE=2026-12-01
check "target date: day not open"                 1 "2026-12-09 is not open for booking" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 TARGET_DATE=2026-12-09
check "target date: bad format rejected"          1 "TARGET_DATE must look like" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 TARGET_DATE=tomorrow
check "target date: no wait even if enabled"      0 "Booking for 2026-12-01" "Waiting" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 TARGET_DATE=2026-12-01 MOCK_SCENARIO=opening WAIT_FOR_NEW_DAY=true WINDOW_OPEN=23:59:59 WAIT_UNTIL=23:59:59 WAIT_LEAD_MINUTES=1440
TG=(TELEGRAM_BOT_TOKEN=tok TELEGRAM_CHAT_ID=42)
check "telegram: booked"                          0 "MOCK TELEGRAM chat=42 ✅ Booked: HRX WORKOUT, Wed, 2 Dec 6:00 PM at Cult Test Center" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_SLOTS="17:30-23:00" "${TG[@]}"
check "telegram: waitlisted"                      0 "MOCK TELEGRAM chat=42 ⏳ Waitlisted" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=full "${TG[@]}"
check "telegram: dry run labelled as test"        0 "MOCK TELEGRAM chat=42 🧪 Test run (nothing booked)" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 DRY_RUN=true "${TG[@]}"
check "telegram: login expired"                   1 "MOCK TELEGRAM chat=42 🔑 Not booked: your cult.fit login expired" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=anon "${TG[@]}"
check "telegram: no class"                        1 "MOCK TELEGRAM chat=42 ❌ Not booked" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=42 "${TG[@]}"
check "telegram: already booked tells you"         0 "MOCK TELEGRAM chat=42 ℹ️ You already have a class" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=booked "${TG[@]}"
check "telegram: backup run stays quiet if booked" 0 "Already booked" "MOCK TELEGRAM" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=booked QUIET_IF_BOOKED=true "${TG[@]}"
check "telegram: run link included"               0 "| https://github.com/me/cultify/actions/runs/77" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 DRY_RUN=true GITHUB_RUN_ID=77 GITHUB_REPOSITORY=me/cultify "${TG[@]}"
check "telegram: quiet on skipped weekend"        0 "not in PREFERRED_DAYS" "MOCK TELEGRAM" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 PREFERRED_DAYS=SAT "${TG[@]}"
check "telegram: not configured sends nothing"    0 "Class booked successfully" "MOCK TELEGRAM" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151
check "telegram: bad token warns, still succeeds" 0 "Telegram notification failed" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 TELEGRAM_BOT_TOKEN=BADTOKEN TELEGRAM_CHAT_ID=42

HISTORY_DIR=$(mktemp -d)
H=(CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 BOOKING_HISTORY_FILE="$HISTORY_DIR/dates" BOOKING_HISTORY_KEY=test-history-key)
check "history: books a fresh date"                   0 "Class booked successfully" "" -- "${H[@]}"
check "history: skips the date after cancellation"    0 "Previously booked on 2026-12-02" "MOCK POST" -- "${H[@]}" MOCK_SCENARIO=full
check "history: also checks explicit dates"           0 "Previously booked on 2026-12-02" "MOCK POST" -- "${H[@]}" TARGET_DATE=2026-12-02
check "history: observes an existing booking"         0 "Already booked" "MOCK POST" -- "${H[@]}" BOOKING_HISTORY_FILE="$HISTORY_DIR/observed" MOCK_SCENARIO=booked
check "history: remembers an observed booking"        0 "Previously booked on 2026-12-02" "MOCK POST" -- "${H[@]}" BOOKING_HISTORY_FILE="$HISTORY_DIR/observed"
check "history: dry run does not use up a date"       0 "DRY RUN: would book" "MOCK POST" -- "${H[@]}" BOOKING_HISTORY_FILE="$HISTORY_DIR/dry" DRY_RUN=true
check "history: live booking after dry run"           0 "Class booked successfully" "" -- "${H[@]}" BOOKING_HISTORY_FILE="$HISTORY_DIR/dry"
check "history: successful POST survives body error"  0 "Class booked successfully" "" -- "${H[@]}" BOOKING_HISTORY_FILE="$HISTORY_DIR/body" MOCK_SCENARIO=booking-body-error
check "history: remembers successful POST without body" 0 "Previously booked on 2026-12-02" "MOCK POST" -- "${H[@]}" BOOKING_HISTORY_FILE="$HISTORY_DIR/body"
check "history: reports a storage failure after booking" 0 "Booking succeeded, but its date could not be saved" "Not booked:" -- "${H[@]}" BOOKING_HISTORY_FILE="$HISTORY_DIR/missing/dates"
check "blocked dates: newest day is skipped"          0 "Blocked booking date: 2026-12-02" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 BLOCKED_DATES=2026-12-01..2026-12-02
check "blocked dates: explicit day is skipped"        0 "Blocked booking date: 2026-12-02" "MOCK POST" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 BLOCKED_DATES=2026-12-02 TARGET_DATE=2026-12-02
check "blocked dates: day after range can book"       0 "Class booked successfully" "" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 BLOCKED_DATES=2026-11-30..2026-12-01
CAL_BLOCKS=(CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 CULT_CALENDAR_BLOCKS_ENABLED=true GOOGLE_CALENDAR_ID=test@group.calendar.google.com GOOGLE_OAUTH_CLIENT_ID=id GOOGLE_OAUTH_CLIENT_SECRET=secret GOOGLE_OAUTH_REFRESH_TOKEN=refresh)
check "calendar block: skips explicit class date" 0 "Blocked booking date: 2026-12-02" "MOCK POST" -- "${CAL_BLOCKS[@]}" MOCK_SCENARIO=calendar-blocked TARGET_DATE=2026-12-02
check "calendar block: removes legacy date blocks in calendar mode" 0 "Class booked successfully" "" -- "${CAL_BLOCKS[@]}" BLOCKED_DATES=2026-12-02
check "calendar block: unavailable calendar prevents booking" 1 "Booking failed:" "MOCK POST" -- "${CAL_BLOCKS[@]}" MOCK_SCENARIO=calendar-unavailable
rm -rf "$HISTORY_DIR"

# ---- check-focus.js (muscle-focus warnings). The mock's booked class is Yoga, Wed 2 Dec 8:00 AM, cancel by 7:00 AM.
STATE=$(mktemp -d)/warned.json
F=(CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=booked BLOCKED_FOCUS="Back,Chest" FOCUS_STATE_FILE="$STATE" FAKE_NOW=2026-12-01T20:00:00+05:30 "${TG[@]}")
export SCRIPT=check-focus.js
check "focus: warns on chest day"                 0 "MOCK TELEGRAM chat=42 ⚠️ Chest & Triceps day: Yoga, Wed, 2 Dec 8:00 AM at Cult Test Center. | Cancel in the cult.fit app by 7:00 AM" "" -- "${F[@]}"
check "focus: lists moves"                         0 "Moves: Bench Press, Push-ups" "" -- "${F[@]}" FOCUS_STATE_FILE="$STATE.2"
check "focus: does not warn twice"                0 "Already warned" "MOCK TELEGRAM" -- "${F[@]}"
check "focus: quiet on other focus"               0 'focus "Legs". OK.' "MOCK TELEGRAM" -- "${F[@]}" MOCK_FOCUS=Legs FOCUS_STATE_FILE="$STATE.3"
check "focus: case-insensitive match"             0 "MOCK TELEGRAM chat=42 ⚠️ upper BACK day" "" -- "${F[@]}" MOCK_FOCUS="upper BACK" FOCUS_STATE_FILE="$STATE.4"
check "focus: plan not published yet"             0 "workout plan not published yet" "MOCK TELEGRAM" -- "${F[@]}" MOCK_FOCUS=none FOCUS_STATE_FILE="$STATE.5"
check "focus: too late to cancel, no warning"     0 "deadline (7:00 AM) has passed" "MOCK TELEGRAM" -- "${F[@]}" FAKE_NOW=2026-12-02T07:30:00+05:30 FOCUS_STATE_FILE="$STATE.6"
check "focus: past class ignored"                 0 "Upcoming bookings at Cult Test Center: 0" "MOCK TELEGRAM" -- "${F[@]}" FAKE_NOW=2026-12-03T09:00:00+05:30 FOCUS_STATE_FILE="$STATE.7"
check "focus: no bookings, nothing sent"          0 "Upcoming bookings at Cult Test Center: 0" "MOCK TELEGRAM" -- "${F[@]}" MOCK_SCENARIO=available FOCUS_STATE_FILE="$STATE.8"
check "focus: not configured does nothing"        0 "BLOCKED_FOCUS is not set" "MOCK TELEGRAM" -- CURL_COMMAND="$CHROME" PREFERRED_CENTER=151 MOCK_SCENARIO=booked "${TG[@]}"
check "focus: expired login fails"                1 "Login Required" "MOCK TELEGRAM" -- "${F[@]}" MOCK_SCENARIO=anon
check "focus: never books or cancels"             0 "Sent 1 warning" "MOCK POST" -- "${F[@]}" FOCUS_STATE_FILE="$STATE.9"
unset SCRIPT

exit $fail
