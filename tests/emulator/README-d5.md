# D5 rules suite — real Firebase RTDB emulator

> **3.2.8 release contract:** `firebase-rules.json` is the ONE authoritative rules file
> (`firebase.json` → `firebase-rules.json`; the stale `firebaserules.json` was removed). It is
> built from the LIVE Production rules (`fixtures/live-rules-27b6d30a.json`) and keeps
> `priceReportsPublic/v1` **read-only** for clients. `rg03-groups.emulator.mjs` (+ `rg03-client.mjs`)
> verifies the RG-03 group/invitation rules the same way:
> `firebase emulators:exec --only database --project demo-rg03 "node tests/emulator/rg03-groups.emulator.mjs"`.

`d5-rules.emulator.mjs` loads the authoritative repository rules file (`firebase-rules.json`)
**verbatim** into a local Realtime Database emulator and
tests them with the real rules engine (REST + the real Firebase JS SDK 10.12.0).

It refuses to run unless the project id starts with `demo-` and the host is
`127.0.0.1`/`localhost` — a `demo-*` project can never reach a real Firebase project.
It is not part of the offline `tests/*.test.*` regression (it needs Java + the emulator).

```bash
# one-time, outside the repo (does not touch package.json):
mkdir fbtools && cd fbtools && npm init -y
npm install firebase-tools@13.29.1 firebase@10.12.0
npx firebase setup:emulators:database

# emulator config WITHOUT a rules file (the suite installs the repo rules itself):
echo '{ "emulators": { "database": { "host": "127.0.0.1", "port": 9311 }, "ui": { "enabled": false }, "singleProjectMode": true } }' > emu.json

D5_FIREBASE_SDK_DIR="$PWD" npx firebase emulators:exec --config emu.json --only database \
  --project demo-d5 "node <repo>/tests/emulator/d5-rules.emulator.mjs"
```

Exit codes: 0 pass, 1 failure, 2 NOT VERIFIED (emulator/SDK unavailable), 3 refused target.
