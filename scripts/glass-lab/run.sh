#!/usr/bin/env bash
# Glass lab: the system tab bar (SwiftUI TabView, iOS 26 Liquid Glass) next to
# our .glass-bar (src/index.css) in a WKWebView, over the same backdrops, on
# the same Simulator. Contact sheets are printed base64 into the log.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
OUT=${1:-$RUNNER_TEMP/glass}; mkdir -p "$OUT/shots"
APP="$OUT/GlassLab.app"; rm -rf "$APP"; mkdir -p "$APP"
python3 -m pip install --quiet --break-system-packages pillow 2>/dev/null || python3 -m pip install --quiet pillow
python3 "$HERE/scenes.py" "$APP"
python3 - "$ROOT/src/index.css" "$HERE/glass.html" "$APP/glass.html" <<'PY'
import sys
css=open(sys.argv[1]).read()
a=css.index(":root {\n  --tabbar-clearance"); b=css.index("/* Text-field rings")
open(sys.argv[3],'w').write(open(sys.argv[2]).read().replace("/*GLASS*/",css[a:b]))
PY
cp "$HERE/Info.plist" "$APP/"
xcrun -sdk iphonesimulator swiftc -parse-as-library -target arm64-apple-ios26.0-simulator \
  "$HERE/GlassLab.swift" -o "$APP/GlassLab"
codesign -s - --force "$APP"
UDID=$(xcrun simctl list devices available -j | python3 -c '
import json,sys
best=None
for rt,items in json.load(sys.stdin)["devices"].items():
  if "iOS" not in rt: continue
  v=tuple(int(x) for x in rt.rsplit("iOS-",1)[-1].split("-") if x.isdigit())
  for d in items:
    if d["name"]=="iPhone 17 Pro" or (d["name"].startswith("iPhone") and "Pro" in d["name"] and "Max" not in d["name"]):
      k=(v,d["name"]=="iPhone 17 Pro")
      if best is None or k>best[0]: best=(k,d["udid"],d["name"],rt)
print(best[1]); print(best[2],best[3],file=sys.stderr)')
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" -b >/dev/null
xcrun simctl status_bar "$UDID" override --time 9:41 --batteryLevel 100 --batteryState charged 2>/dev/null || true
xcrun simctl install "$UDID" "$APP"
ID=dev.lantern.glasslab
shot() { # name args...
  local n=$1; shift
  xcrun simctl terminate "$UDID" $ID 2>/dev/null || true
  xcrun simctl launch "$UDID" $ID "$@" >/dev/null
  sleep "${WAIT:-4}"
  xcrun simctl io "$UDID" screenshot "$OUT/shots/$n.png" >/dev/null 2>&1
  echo "shot $n"
}
# Variants: "label|css args..." ; tint alpha is the main knob.
VARIANTS_LIGHT=${VARIANTS_LIGHT:-"a10|--glass-tint=rgba(253,251,247,0.1)
a20|--glass-tint=rgba(253,251,247,0.2)
a30|--glass-tint=rgba(253,251,247,0.3)
a45|--glass-tint=rgba(253,251,247,0.45)
a20b10|--glass-tint=rgba(253,251,247,0.2) --glass-filter=blur(10px)saturate(180%)"}
VARIANTS_DARK=${VARIANTS_DARK:-"a10|--glass-tint=rgba(29,26,23,0.1)
a20|--glass-tint=rgba(29,26,23,0.2)
a30|--glass-tint=rgba(29,26,23,0.3)
a45|--glass-tint=rgba(29,26,23,0.45)
a20b10|--glass-tint=rgba(29,26,23,0.2) --glass-filter=blur(10px)saturate(180%)"}
for ap in light dark; do
  xcrun simctl ui "$UDID" appearance $ap; sleep 2
  for sc in shelf text photo; do
    s=$sc; dk=0
    if [ $ap = dark ]; then dk=1; [ $sc = photo ] || s=$sc-dark; fi
    shot "$ap-$sc-0native" scene=$s
    V=$VARIANTS_LIGHT; [ $ap = dark ] && V=$VARIANTS_DARK
    i=1
    while IFS='|' read -r label rest; do
      [ -n "$label" ] || continue
      # shellcheck disable=SC2086
      shot "$ap-$sc-$i$label" mode=web scene=$s dark=$dk $rest
      i=$((i+1))
    done <<<"$V"
  done
done
python3 - "$OUT" <<'PY'
import sys,glob,os,base64,io
from PIL import Image,ImageDraw
out=sys.argv[1]; shots=sorted(glob.glob(out+'/shots/*.png'))
groups={}
for p in shots:
  n=os.path.basename(p)[:-4]; ap,sc,rest=n.split('-',2); groups.setdefault((ap,sc),[]).append((rest,p))
for (ap,sc),items in groups.items():
  crops=[]
  for label,p in items:
    im=Image.open(p).convert('RGB'); w,h=im.size
    c=im.crop((0,h-420,w,h)).resize((w//2,210))
    d=ImageDraw.Draw(c); d.rectangle([0,0,170,26],fill=(255,0,255)); d.text((4,4),label,fill=(255,255,255))
    crops.append(c)
  sheet=Image.new('RGB',(crops[0].width,sum(c.height+6 for c in crops)),(255,0,255)); y=0
  for c in crops: sheet.paste(c,(0,y)); y+=c.height+6
  f=f'{out}/sheet-{ap}-{sc}.jpg'; sheet.save(f,quality=82)
  data=base64.b64encode(open(f,'rb').read()).decode()
  print(f'GLASS-FILE sheet-{ap}-{sc}.jpg')
  for i in range(0,len(data),4000): print(data[i:i+4000])
  print('GLASS-END')
# one full native screenshot per appearance, half size, for geometry
for ap in ('light','dark'):
  p=f'{out}/shots/{ap}-shelf-0native.png'
  if os.path.exists(p):
    im=Image.open(p).convert('RGB'); im=im.resize((im.width//3,im.height//3)); b=io.BytesIO(); im.save(b,'JPEG',quality=80)
    data=base64.b64encode(b.getvalue()).decode(); print(f'GLASS-FILE full-{ap}.jpg')
    for i in range(0,len(data),4000): print(data[i:i+4000])
    print('GLASS-END')
PY
