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
    out=$(env -i PATH="$PATH" HOME="$HOME" "$@" node -r ./test/mock-fetch.js index.js 2>&1); code=$?
    if [ "$code" != "$want" ] || ! grep -qF -- "$has" <<<"$out" || { [ -n "$hasnt" ] && grep -qF -- "$hasnt" <<<"$out"; }; then
        echo "FAIL: $name (exit $code, want $want)"; echo "$out" | sed 's/^/    /'; fail=1
    else
        echo "ok:   $name"
    fi
}

check "no center: lists centers, books nothing" 1 '"151"' "MOCK POST" -- CURL_COMMAND="$CHROME" MOCK_SCENARIO=available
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

exit $fail
