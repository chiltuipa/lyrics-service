#!/bin/sh
# Checks a running service from the outside, the way Chilpa calls it.
#
#   sh test/smoke.sh                             # a daemon on port 8787
#   sh test/smoke.sh https://lyrics.chilpa.app   # the deployed worker
#
# It goes out to the real providers, so it needs the network.

set -u

BASE=${1:-http://127.0.0.1:8787}
BODY=$(mktemp)
trap 'rm -f "$BODY"' EXIT
FAILURES=0
UA=Chilpa/smoke

# call <user-agent> <http-method> <path> [json-body] -> status in $STATUS
call() {
    if [ $# -ge 4 ]; then
        STATUS=$(curl -s -m 20 -o "$BODY" -w '%{http_code}' -A "$1" -X "$2" \
            -H 'Content-Type: application/json' --data "$4" "$BASE$3")
    else
        STATUS=$(curl -s -m 20 -o "$BODY" -w '%{http_code}' -A "$1" -X "$2" "$BASE$3")
    fi
}

# expect <name> <status> [text the body must contain]
expect() {
    if [ "$STATUS" != "$2" ]; then
        echo "FAIL $1: status $STATUS, expected $2: $(head -c 200 "$BODY")"
        FAILURES=$((FAILURES + 1))
    elif [ $# -ge 3 ] && ! grep -qF -- "$3" "$BODY"; then
        echo "FAIL $1: body lacks $3: $(head -c 200 "$BODY")"
        FAILURES=$((FAILURES + 1))
    else
        echo "PASS $1"
    fi
}

RESOLVE=/v1/lyrics/resolve

call "$UA" GET /
expect 'the service says what it is' 200 'Chilpa Lyrics'

call curl/8 GET /
expect 'only Chilpa is served' 403

call "$UA" GET /v1/health
expect 'health lists LRCLIB' 200 '"id":"lrclib"'
expect 'health lists Musixmatch' 200 '"id":"musixmatch"'

call "$UA" GET "$RESOLVE"
expect 'resolve is a POST' 405

call "$UA" POST "$RESOLVE" '{"schema":1}'
expect 'a request without a track is refused' 400 'track is required'

call "$UA" POST "$RESOLVE" '{"schema":2,"track":{"title":"a","artist":"b"}}'
expect 'another schema is refused' 400 'schema'

call "$UA" POST "$RESOLVE" '{"schema":1,"track":{"title":"Wasted Years","artist":"Iron Maiden","album":"Somewhere in Time","duration_ms":306834},"preferences":{"minimum_sync":"unsynced","language":null}}'
expect 'a known song is found' 200 '"status":"found"'
expect 'and it is timed' 200 '"start_ms"'
expect 'and it says who gave it' 200 '"source":{"provider":"'

call "$UA" POST "$RESOLVE" '{"schema":1,"track":{"title":"Wasted Years","artist":"Iron Maiden","duration_ms":306834}}'
expect 'the second time it is still found' 200 '"status":"found"'

call "$UA" POST "$RESOLVE" '{"schema":1,"track":{"title":"Zzqx Vvkw Nonexistent Song 918273","artist":"Qqzz No Such Artist 5647","duration_ms":123000}}'
if [ "$STATUS" = 200 ]; then
    expect 'a song nobody has is none' 200 '"status":"none"'
else
    expect 'a song nobody has is none, or a provider is down' 503 'could not be asked'
fi

TRANSLATE=/v1/lyrics/translate

call "$UA" GET /v1/health
expect 'health shows the translator' 200 '"translator":{'

call "$UA" GET "$TRANSLATE"
expect 'translate is a POST' 405

call "$UA" POST "$TRANSLATE" '{"schema":1,"language":"es"}'
expect 'a request without lines is refused' 400 'lines'

call "$UA" POST "$TRANSLATE" '{"schema":1,"language":"es","from":"en","track":{"title":"Wasted Years","artist":"Iron Maiden"},"lines":["From the coast of gold, across the seven seas","I am travelling on, far and wide"]}'
if [ "$STATUS" = 200 ]; then
    expect 'two lines are translated, or there is no translator' 200 '"status":"'
else
    expect 'or the translator could not be asked' 503 'could not be asked'
fi

if [ "$FAILURES" -gt 0 ]; then
    echo "$FAILURES failed"
    exit 1
fi
echo 'all passed'
