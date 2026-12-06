#!/usr/bin/env bash
# The time zone this Mac is set to, for the checks that Lantern finds the
# device's zone (src/time.rs, src/platform/timezone.rs): https-tls.yml and
# e2e-ios-sim.yml.
#
#   scripts/mac-time-zone.sh <zone>
#
# On a GitHub-hosted runner the Mac is switched to <zone> first. maple's Mac
# (self-hosted) is never switched: its own zone is the one expected. Prints the
# zone the Mac is set to on stdout (what to expect), and says so on stderr.
#
# Fails when no zone can be read, or when a GitHub runner is not in <zone>
# afterwards: a switch that did not take would leave UTC, and an app that only
# ever finds UTC would then pass.
set -uo pipefail

want=${1:?usage: $0 <zone>}
zone_now() { readlink /etc/localtime 2>/dev/null | sed 's|.*/zoneinfo/||'; }

if [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ]; then
  # `systemsetup -settimezone` can answer 0 and change nothing on GitHub's
  # images (12-06: no /etc/localtime at all afterwards), so the link it should
  # have made is checked, and made here when it is missing. CoreFoundation
  # reads the zone from that link, in every process started after it.
  sudo systemsetup -settimezone "$want" 2>&1 | sed 's/^/systemsetup: /' >&2
  if [ "$(zone_now)" != "$want" ]; then
    rules=/var/db/timezone/zoneinfo/$want
    [ -e "$rules" ] || rules=/usr/share/zoneinfo/$want
    [ -e "$rules" ] || { echo "no zone rules for $want on this Mac" >&2; exit 1; }
    sudo ln -sfn "$rules" /etc/localtime
  fi
fi

zone=$(zone_now)
echo "Mac set to: ${zone:-nothing (no zone behind /etc/localtime)}" >&2
[ -n "$zone" ] || exit 1
if [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ "$zone" != "$want" ]; then
  echo "the runner did not switch to $want" >&2
  exit 1
fi
echo "$zone"
