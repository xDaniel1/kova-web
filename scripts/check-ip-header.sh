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
#
# Every probe uses IPv4 (curl -4), so a dual-stack network can't change the address between
# probes and look like a forged header. IP_FAMILY=6 runs the same check over IPv6.
set -euo pipefail
KEY="${1:?usage: check-ip-header.sh <publishable key>}"
URL="${GOOGLE_PROXY_URL:-https://fbumdslhguoytlhlrkyr.supabase.co/functions/v1/google}/places/photo?name=rollout-check"

FAMILY="-${IP_FAMILY:-4}"
probe() { # extra curl args → "<status> <source> <bucket>"
  curl "$FAMILY" -s -o /dev/null -D - "$URL" -H "apikey: $KEY" "$@" | tr -d '\r' | awk '
    /^HTTP/ { status = $2 }
    tolower($1) == "x-kova-ip-source:" { $1 = ""; source = substr($0, 2) }
    tolower($1) == "x-kova-ip-bucket:" { bucket = $2 }
    END { printf "%s|%s|%s\n", status, source, bucket }'
}

# Every probe must be the refused-before-spend 400, tagged with a known source and a 12-hex bucket.
valid() { # status source bucket label
  [ "$1" = 400 ] || { echo "ERROR ($4): status ${1:-none}, want 400. Is the function deployed, and is this the publishable key?"; exit 2; }
  [[ "$3" =~ ^[0-9a-f]{12}$ ]] || { echo "ERROR ($4): no X-Kova-Ip-Bucket tag. Is this deploy older than the rollout check?"; exit 2; }
  [ -n "$2" ] || { echo "ERROR ($4): no X-Kova-Ip-Source header"; exit 2; }
}

IFS='|' read -r status source bucket <<<"$(probe)"
valid "$status" "$source" "$bucket" baseline
echo "Baseline: bucket $bucket, set by: $source"
if [ "$source" = none ]; then
  echo
  echo "FAIL: no caller IP header reaches the function, so every caller shares one bucket and the"
  echo "      per-IP limits can't work. Log req.headers from the function once to find the header"
  echo "      the platform sets, then supabase secrets set GOOGLE_IP_HEADER=<header> and run this again."
  exit 1
fi

# The usual candidates, plus whatever header the function is actually using (a custom pinned one).
active="${source%% *}"
candidates=(cf-connecting-ip x-real-ip x-forwarded-for)
[[ " ${candidates[*]} " == *" $active "* ]] || candidates+=("$active")

spoofable=()
for header in "${candidates[@]}"; do
  IFS='|' read -r st1 s1 b1 <<<"$(probe -H "$header: 192.0.2.1")"
  IFS='|' read -r st2 s2 b2 <<<"$(probe -H "$header: 192.0.2.2")"
  valid "$st1" "$s1" "$b1" "forged $header"
  valid "$st2" "$s2" "$b2" "forged $header"
  if [ "$s1" != "$source" ] || [ "$s2" != "$source" ]; then
    echo "SPOOFABLE: a made-up $header changed which header sets the bucket ($source → $s1 / $s2)"
    spoofable+=("$header")
  elif [ "$b1" != "$b2" ] || [ "$b1" != "$bucket" ]; then
    echo "SPOOFABLE: a made-up $header moved the bucket (set by: $s1 / $s2)"
    spoofable+=("$header")
  else
    echo "ok: a made-up $header was ignored"
  fi
done

if [ ${#spoofable[@]} -eq 0 ]; then
  echo
  echo "PASS: callers can't pick their bucket. Pin the header in use: supabase secrets set GOOGLE_IP_HEADER=${source%% *}"
  echo "      Then run this from a second network: its baseline bucket must differ from $bucket."
else
  echo
  echo "FAIL: pin a header the platform overwrites (one not listed above as SPOOFABLE) with"
  echo "      supabase secrets set GOOGLE_IP_HEADER=<header>, wait a minute or two, and run this again."
  exit 1
fi
