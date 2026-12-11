#!/usr/bin/env bash
# Builds the MAFIA CLAUDE Android app (a thin WebView shell that connects to your own server).
# Needs: JDK (javac), and Android build tools: aapt, dalvik-exchange (dx) or d8, zipalign, apksigner,
# plus an android.jar (API 23+). On Ubuntu:
#   sudo apt install aapt apksigner zipalign dalvik-exchange android-sdk-platform-23
# Signing: set KEYSTORE, KEYSTORE_PASS (and optionally KEY_ALIAS). Without them a throwaway debug key is made.
set -euo pipefail
cd "$(dirname "$0")/../android"
ANDROID_JAR="${ANDROID_JAR:-/usr/lib/android-sdk/platforms/android-23/android.jar}"
OUT="${OUT:-build}"
KEY_ALIAS="${KEY_ALIAS:-mafiaclaude}"
rm -rf "$OUT" && mkdir -p "$OUT/gen" "$OUT/classes"

aapt package -f -m -J "$OUT/gen" -M AndroidManifest.xml -S res -I "$ANDROID_JAR" -F "$OUT/app.unaligned.apk"
javac --release 8 -nowarn -Xlint:-options -encoding UTF-8 -classpath "$ANDROID_JAR" -d "$OUT/classes" \
  $(find src "$OUT/gen" -name '*.java')
if command -v d8 >/dev/null; then
  d8 --min-api 23 --lib "$ANDROID_JAR" --output "$OUT" $(find "$OUT/classes" -name '*.class')
else
  dalvik-exchange --dex --output="$OUT/classes.dex" "$OUT/classes"
fi
(cd "$OUT" && aapt add app.unaligned.apk classes.dex >/dev/null)
zipalign -f 4 "$OUT/app.unaligned.apk" "$OUT/app.aligned.apk"

if [ -z "${KEYSTORE:-}" ]; then
  KEYSTORE="$OUT/debug.jks"; KEYSTORE_PASS="debugpass"
  keytool -genkeypair -keystore "$KEYSTORE" -storepass "$KEYSTORE_PASS" -keypass "$KEYSTORE_PASS" -alias "$KEY_ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=MAFIA CLAUDE debug" >/dev/null 2>&1
  echo "WARNING: signed with a throwaway debug key; phones will not accept updates signed with a different key."
fi
apksigner sign --ks "$KEYSTORE" --ks-pass "pass:$KEYSTORE_PASS" --ks-key-alias "$KEY_ALIAS" \
  --out "$OUT/mafia-claude.apk" "$OUT/app.aligned.apk"
apksigner verify --print-certs "$OUT/mafia-claude.apk" | head -3
echo "Built android/$OUT/mafia-claude.apk"
