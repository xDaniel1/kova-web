#!/usr/bin/env bash
# Rollout check for the Google proxy's per-caller limits: can a caller choose their own bucket by
# sending a made-up IP header? Run after deploying the function, before relying on the limits.
#
#   bash scripts/check-ip-header.sh <publishable key>
#
# Every request asks for a malformed photo name, which the function refuses (400) after counting
# the caller but before reserving any spend, so this makes no Google calls and costs nothing.
# Each reply carries X-Kova-Ip-Source (which header set the bucket) and X-Kova-Ip-Bucket (a short
# one-way tag of the bucket); neither contains an address.
#
# Run it from two different networks too (home Wi-Fi, a phone hotspot): the baseline bucket tags
# must differ. If they're the same, the header in use is the platform's own address.
set -euo pipefail
KEY="${1:?usage: check-ip-header.sh <publishable key>}"
URL="${GOOGLE_PROXY_URL:-https://fbumdslhguoytlhlrkyr.supabase.co/functions/v1/google}/places/photo?name=rollout-check"

probe() { # extra curl args → "<status> <source> <bucket>"
  curl -s -o /dev/null -D - "$URL" -H "apikey: $KEY" "$@" | tr -d '\r' | awk '
    /^HTTP/ { status = $2 }
    tolower($1) == "x-kova-ip-source:" { $1 = ""; source = substr($0, 2) }
    tolower($1) == "x-kova-ip-bucket:" { bucket = $2 }
    END { printf "%s|%s|%s\n", status, source, bucket }'
}

IFS='|' read -r status source bucket <<<"$(probe)"
[ "$status" = 400 ] || { echo "Unexpected status $status (want 400). Is the function deployed with this key?"; exit 1; }
echo "Baseline: bucket $bucket, set by: $source"
[ "$source" = none ] && echo "WARNING: no IP header reached the function; every caller shares one bucket."

spoofable=()
for header in cf-connecting-ip x-real-ip x-forwarded-for; do
  IFS='|' read -r _ s1 b1 <<<"$(probe -H "$header: 192.0.2.1")"
  IFS='|' read -r _ s2 b2 <<<"$(probe -H "$header: 192.0.2.2")"
  if [ "$b1" != "$b2" ] || [ "$b1" != "$bucket" ]; then
    echo "SPOOFABLE: a made-up $header moved the bucket (set by: $s1 / $s2)"
    spoofable+=("$header")
  else
    echo "ok: a made-up $header was ignored"
  fi
done

if [ ${#spoofable[@]} -eq 0 ]; then
  echo
  echo "PASS: callers can't pick their bucket. Pin the header in use: supabase secrets set GOOGLE_IP_HEADER=${source%% *}"
else
  echo
  echo "FAIL: pin a header the platform overwrites (one not listed above as SPOOFABLE) with"
  echo "      supabase secrets set GOOGLE_IP_HEADER=<header>, redeploy, and run this again."
  exit 1
fi
