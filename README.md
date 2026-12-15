# Smart BMS – web app

Monitor and configure JBD / Xiaoxiang and Daly smart BMS over Bluetooth from
Chrome on Android (also Chrome / Edge on Windows, macOS, ChromeOS).

**Open:** https://emilssturitis.github.io/SmartBMS-web/ in Chrome, then
Chrome menu → *Add to Home screen* / *Install app*. Try it without hardware:
https://emilssturitis.github.io/SmartBMS-web/?demo=3 (charging table:
`?demo=4&scenario=charging`)

- Menu → Batteries → *Add battery*, pick the BMS in Chrome's list (use *show
  all devices* if it isn't listed). Close the phone's BMS app first: each BMS
  accepts only one connection.
- One overview for all packs: total state of charge, current, power, runtime
  (or time until all are full while charging), a notice when a pack is full
  or faults, and the parallel check before connecting packs together. While
  2+ packs share a discharge load (UGV bank) it also shows the load share and
  warns when a pack carries too little or drops out.
- Per pack: dashboard, error history, error reset, BMS settings (range and
  consistency checks, read-back verified writes), CSV export.
- Polls only while the app is open and the screen is on (Options → *Keep the
  screen on*). Not on iPhone: Safari has no Web Bluetooth.

Run locally: `python3 -m http.server 8000`, open http://localhost:8000.
Tests: `test/run.sh` (headless Chrome).

This repository is published from the `web/` folder of the main project;
changes are made there.
