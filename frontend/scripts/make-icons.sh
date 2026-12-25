#!/bin/sh
# Rebuilds every icon from one square picture. Needs ffmpeg. To swap in final artwork:
#   sh scripts/make-icons.sh icon.png [mascot-cutout.png]
# Without a cut-out, the in-app mascot is a crop of the icon, whose background matches the page.
set -eu
[ $# -ge 1 ] || { echo "usage: make-icons.sh icon.png [mascot-cutout.png]" >&2; exit 1; }
icon=$1
out=$(cd "$(dirname "$0")/../public" && pwd)
night=0x141738
small="split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none"
make() { ffmpeg -v error -y -i "$1" -vf "$2" -frames:v 1 -update 1 "$out/$3"; }
for size in 192 512; do make "$icon" "scale=$size:$size:flags=lanczos" "icons/icon-$size.png"; done
make "$icon" "scale=180:180:flags=lanczos" icons/apple-touch-icon.png
make "$icon" "scale=48:48:flags=lanczos" icons/favicon-48.png
make "$icon" "scale=96:96:flags=lanczos" icons/mark-96.png
# Android may crop to a circle, so the maskable icon keeps the scroll further from the edge.
make "$icon" "scale=430:430:flags=lanczos,pad=512:512:41:41:$night" icons/icon-maskable-512.png
if [ $# -ge 2 ]; then
  make "$2" "scale=-2:540:flags=lanczos,$small" img/mascot.png
else
  make "$icon" "crop=iw*0.664:ih*0.811:iw*0.156:ih*0.098,scale=442:540:flags=lanczos,$small" img/mascot.png
fi
