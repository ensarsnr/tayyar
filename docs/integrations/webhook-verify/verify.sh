#!/bin/sh
# Verifies a Tayyar webhook delivery with openssl (docs/integrations/WEBHOOKS.md).
#   TAYYAR_WEBHOOK_SECRET=… sh verify.sh <X-Tayyar-Timestamp> <X-Tayyar-Signature-256> <body file>
# Exit 0: genuine and recent. For scripts and checks by hand: the secret is on
# openssl's command line while it runs (visible in the process list), and the
# comparison is not constant-time. A receiver should use verify.mjs / verify.py.
set -eu
timestamp=$1 signature=$2 body=$3
case $timestamp in '' | *[!0-9]*) exit 1 ;; esac
age=$(( $(date +%s) - timestamp ))
[ "${age#-}" -le 300 ] || exit 1
mac=$( { printf '%s.' "$timestamp"; cat "$body"; } | openssl dgst -sha256 -hmac "$TAYYAR_WEBHOOK_SECRET" -r | cut -d' ' -f1)
[ "$signature" = "sha256=$mac" ]
