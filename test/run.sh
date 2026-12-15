#!/bin/sh
# Run the browser test suite in headless Chrome. Usage: web/test/run.sh [path-to-chrome]
set -e
cd "$(dirname "$0")/.."
CHROME=${1:-${CHROME:-$(command -v google-chrome || command -v chromium || echo "$HOME/.local/opt/chrome-for-testing/chrome-linux64/chrome")}}
PORT=${PORT:-8765}
python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1 &
SRV=$!
trap 'kill $SRV' EXIT
sleep 1
STATUS=0
for page in index.html ui.html; do
  echo "== test/$page"
  OUT=$("$CHROME" --headless=new --disable-gpu --no-first-run --virtual-time-budget=120000 \
    --window-size=900,900 --dump-dom "http://127.0.0.1:$PORT/test/$page" 2>/dev/null)
  echo "$OUT" | sed -n '/<pre id="out">/,/<\/pre>/p' | sed 's/<[^>]*>//g; s/&gt;/>/g; s/&lt;/</g; s/&amp;/\&/g'
  echo "$OUT" | grep -q '<title>PASS' || STATUS=1
done
[ $STATUS = 0 ] || echo "TESTS FAILED"
exit $STATUS
