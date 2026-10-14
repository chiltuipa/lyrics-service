#!/bin/sh
# Loads the worker's secrets from the owner's secrets file into Cloudflare.
#
#   sh scripts/put-secrets.sh
#
# The file is the secrets file at the root of the Chilpa folder, two levels
# up (CHILPA_SECRETS_FILE overrides it), with lines such as
# ANTHROPIC_API_KEY=... Each value goes through a pipe straight into
# `wrangler secret put`. Nothing here prints a value: an agent may run this
# script, and whatever it prints reaches the agent's servers.
#
# Every secret is optional: a value left empty in the file is skipped, and
# what needs it stays unconfigured until it is filled in and this runs again.
#
# Run it after the first `npx wrangler deploy`: each secret publishes a new
# version of a worker that must already exist.

set -eu
set +x

HERE=$(cd "$(dirname "$0")" && pwd)
FILE=${CHILPA_SECRETS_FILE:-"$HERE/../../.env"}

# NAME:shape. The shape is checked before anything reaches Cloudflare.
SECRETS='
MUSIXMATCH_API_KEY:token
ANTHROPIC_API_KEY:anthropic
ANTHROPIC_WORKSPACE_ID:workspace
'

if [ ! -f "$FILE" ]; then
    echo "No secrets file at $FILE" >&2
    exit 1
fi

# The last NAME=value line, without `export`, quotes or a carriage return.
value_of() {
    sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1=//p" "$FILE" \
        | tail -n 1 \
        | tr -d '\r' \
        | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

shape_of() {
    case $1 in
        token) echo '^[A-Za-z0-9._~+/=-]{8,256}$' ;;
        anthropic) echo '^sk-ant-[A-Za-z0-9_-]{20,300}$' ;;
        workspace) echo '^wrkspc_[A-Za-z0-9]{8,64}$' ;;
    esac
}

describe() {
    case $1 in
        token) echo 'one word of 8 to 256 characters' ;;
        anthropic) echo 'a key that starts with sk-ant-' ;;
        workspace) echo 'a workspace id that starts with wrkspc_' ;;
    esac
}

# Check every value before touching Cloudflare.
LOAD=''
for entry in $SECRETS; do
    name=${entry%%:*}
    shape=${entry#*:}
    value=$(value_of "$name")
    if [ -z "$value" ]; then
        echo "$name: empty, skipped"
        continue
    fi
    # In the C locale, so a range means the bytes it says.
    if ! printf '%s' "$value" | LC_ALL=C grep -Eq "$(shape_of "$shape")"; then
        echo "$name does not look right (expected $(describe "$shape")); check it in the file" >&2
        # What kind of wrong, never the value.
        if printf '%s' "$value" | grep -q '[[:space:]]'; then
            echo "  it contains spaces: a comment after the value, or a stray space?" >&2
        fi
        exit 1
    fi
    echo "$name: looks right"
    LOAD="$LOAD $name"
done

cd "$HERE/.."
for name in $LOAD; do
    value_of "$name" | tr -d '\n' | npx wrangler secret put "$name"
done
