#!/usr/bin/env bash
# Usage: android-manifest-check.sh <aapt2> <apk>
# Fails if the built APK's manifest drifts from the platform-hardening rules:
# secrets.db excluded from backup/transfer, HTTPS only, minimal permissions.
set -euo pipefail
aapt2=$1; apk=$2
perms=$("$aapt2" dump permissions "$apk" | sed -n 's/^uses-permission: name=.\([^'"'"']*\).*/\1/p' | sort)
echo "permissions: $(echo $perms)"
# VIBRATE comes from the haptics plugin (a normal permission, no prompt).
allowed=$'android.permission.INTERNET\nandroid.permission.VIBRATE'
extra=$(echo "$perms" | grep -v -x -F "$allowed" | grep -v -E '^[a-z.]+\.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION$' || true)
[ -z "$extra" ] || { echo "unexpected permissions:"; echo "$extra"; exit 1; }
manifest=$("$aapt2" dump xmltree --file AndroidManifest.xml "$apk")
for attr in fullBackupContent dataExtractionRules networkSecurityConfig; do
  grep -q "$attr" <<<"$manifest" || { echo "manifest lacks $attr"; exit 1; }
done
grep -q 'usesCleartextTraffic.*=true' <<<"$manifest" && { echo "cleartext allowed in release"; exit 1; }
for name in backup_rules data_extraction_rules; do
  # Release builds rename res/xml/*.xml; find the file by its root element.
  rules=""
  while read -r f; do
    out=$("$aapt2" dump xmltree --file "$f" "$apk" 2>/dev/null || true)
    case "$name" in
      backup_rules) tag="full-backup-content" ;;
      *) tag="data-extraction-rules" ;;
    esac
    if grep -qF "E: $tag" <<<"$out"; then rules=$out; break; fi
  done < <(unzip -Z1 "$apk" | grep '^res/.*\.xml$')
  [ -n "$rules" ] || { echo "no $name file in the APK"; exit 1; }
  grep -qF 'secrets.db' <<<"$rules" || { echo "no secrets.db exclusion found ($name)"; exit 1; }
done
echo "manifest check ok"
