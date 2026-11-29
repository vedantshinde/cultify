#!/usr/bin/env bash
# Saves TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID as GitHub secrets for cultify.
# 1. Copy the bot token from @BotFather (copying the whole message is fine).
# 2. Send your bot any message in Telegram.
# 3. Run: bash scripts/setup-telegram.sh [owner/repo]
# The token is read from the clipboard and never printed.
set -u
REPO="${1:-$(gh repo view --json nameWithOwner --jq .nameWithOwner 2>/dev/null)}"
[ -n "$REPO" ] || { echo "Usage: bash scripts/setup-telegram.sh owner/repo"; exit 1; }

extract() { grep -oE '[0-9]{6,}:[A-Za-z0-9_-]{30,}' | head -1; }
TOKEN=$(pbpaste 2>/dev/null | extract)
if [ -z "$TOKEN" ]; then
    if [ -t 0 ]; then
        read -rs -p "Paste the bot token from @BotFather and press Enter (input hidden): " RAW; echo
        TOKEN=$(printf '%s' "$RAW" | extract); unset RAW
    fi
fi
if [ -z "$TOKEN" ]; then
    echo "No bot token found. In @BotFather send /mybots -> your bot -> API Token, copy it, and run this again."
    exit 1
fi

api() {
    local out
    if ! out=$(curl -sS --max-time 15 "https://api.telegram.org/bot$TOKEN/$1" 2>&1); then
        echo "Could not reach Telegram: $out" >&2; exit 1
    fi
    printf '%s' "$out"
}

BOT=$(api getMe | python3 -c 'import sys,json
d=json.load(sys.stdin)
print(d["result"]["username"] if d.get("ok") else "ERR:"+str(d.get("description")))') || exit 1
case "$BOT" in ERR:*) echo "Telegram rejected the token: ${BOT#ERR:}"; exit 1;; esac
echo "Token belongs to bot @$BOT"

HOOK=$(api getWebhookInfo | python3 -c 'import sys,json; print(json.load(sys.stdin).get("result",{}).get("url") or "")') || exit 1
if [ -n "$HOOK" ]; then
    echo "This bot has a webhook set, which hides messages from this script. Removing it."
    api deleteWebhook >/dev/null || exit 1
fi

CHAT=$(api getUpdates | python3 -c 'import sys,json
d=json.load(sys.stdin)
ids=[(u.get(k) or {}).get("chat",{}).get("id") for u in d.get("result",[]) for k in ("message","edited_message","my_chat_member")]
ids=[i for i in ids if i]
print(ids[-1] if ids else "")') || exit 1
if [ -z "$CHAT" ]; then
    echo "No messages found for @$BOT. Open https://t.me/$BOT in Telegram, tap Start, send \"hi\", then run this again."
    exit 1
fi

gh secret set TELEGRAM_BOT_TOKEN -R "$REPO" -b "$TOKEN" >/dev/null &&
gh secret set TELEGRAM_CHAT_ID -R "$REPO" -b "$CHAT" >/dev/null &&
echo "Saved TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID ($CHAT) for $REPO."
