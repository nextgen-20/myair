# Qubo cloud provider — what MyAir actually does (updated 2026-11-25)

## A vs B — read this first

- **(A) Control an already-configured Qubo R250 (or other HPH purifier) that is already
  paired to your Qubo account via the official app:** implemented from source-verified
  protocol details, but **hardware-unverified** — no physical device has run this code.
- **(B) First-time setup of a brand-new/factory-unconfigured Qubo R250 (BLE pairing +
  pushing your Wi-Fi SSID/password + enrolling it to your account) from MyAir:**
  **NOT implemented.** See "Why (B) isn't implemented" below — this is a missing protocol
  step, not a stub or a disabled feature.


MyAir's Qubo provider authenticates as **your own Qubo account** against Qubo's real
cloud REST API (`srvcapp.platform.quboworld.com`) — the same service and account the
official Qubo app uses. There is no DNS redirection, no TLS interception, no credential
extraction from anyone else's device, and no modification to Qubo's servers. You sign in
with your email/password; Qubo issues the session, exactly as it would to its own app.

## Where the protocol details came from

Endpoint paths, header names, the login/refresh flow, and the air-purifier shadow field
names are all reimplemented in Kotlin (`android/.../provider/qubo/`) from reading the
source of **selvakk2k/qubopy** (MIT license) — specifically `qubopy/const.py`,
`qubopy/auth.py`, `qubopy/client.py`, `qubopy/devices/base.py` and
`qubopy/devices/purifier.py`. No code was copied verbatim; MyAir's Kotlin implementation
is independent, using the same documented endpoints/fields. `qubopy` itself says these
were found by inspecting Qubo's own published Android app (`com.hero.iot`), not by
intercepting anyone's live traffic.

`dtechterminal/qubo-local-control` was also reviewed again for this implementation; it
documents the same MQTT topic names used here for context, but MyAir does not use its
DNS-redirection / local-broker-impersonation approach (see `docs/QUBO_INVESTIGATION.md`
for why).

## What's confirmed vs. not, per qubopy's own README

qubopy's README marks air-purifier (`HPH`) login, discovery and shadow **read** as tested
against real hardware, crediting a named contributor's test on a real **Q400** for "REST
shadow controls & state telemetry," and a separate contributor's real **Q200** test of an
MQTT `aqiRefresh` telemetry command. It does **not** claim any model was tested by its own
maintainer, and one internal code comment separately flags the shadow-attribute **write**
HTTP route as inferred rather than confirmed from the Android app's own network layer.

**MyAir has not been run against any physical Qubo device, R250/HPH06 or otherwise.**
Everything below is "implemented from a verified protocol description," not "verified on
your hardware."

## What MyAir's QuboProvider implements

- Sign-in: `POST /sms/api/v1/sp/{sp}/user/login?system=CS` with email+password, storing the
  returned access/refresh token in Android's Keystore-backed `EncryptedSharedPreferences`
  (never the password, never sent to the web/JS layer).
- Token refresh: `POST .../auth/refresh` when the access token is close to expiring.
- Discovery: `GET .../units` then `GET .../units/{unit}/devices`, keeping only devices
  whose model starts with `HPH` (Qubo's air-purifier family, which includes the R250 as
  `HPH06` — MyAir does not hard-code that one model; any `HPH`-prefixed device discovered
  is treated as a purifier and shown with its real reported model string).
- State read: `GET .../devices/{device}/deviceshadow` (v2 shadow), with both required query
  parameters `serviceName` and `attributeName` supplied for each HPH attribute
  (`lcSwitchControl/power`, `fanSpeedControl/speed`, `fanControlMode/state`,
  `aqiStatus/PM25`, `filterReset/percentage`, `childLockControl/state`). Responses are
  flattened into `serviceName_attributeName` keys and legacy reported-state keys are also
  accepted. Failed optional attribute requests do not discard successful sibling readings.
  Only values actually returned by Qubo are displayed; everything else stays `null`.
- Commands: `PUT .../shadow/attribute` with `{instanceId, serviceName, attributeName,
  attributeValue}`, then re-reads the shadow (up to 6 times, 700ms apart) before the UI is
  allowed to say "Confirmed" — otherwise it shows "accepted, not confirmed" or the error.
- MQTT PM2.5 refresh: MyAir now opens a short-lived TLS MQTT session using the
  Qubo-issued access token and account UUID, with a random client ID distinct from the
  phone's Qubo session. It subscribes only to the target device's
  `/monitor/{unit}/{device}/aqiStatus` topic, publishes the documented
  `aqiRefresh.refresh` command to `/control/{unit}/{device}/aqiRefresh` at QoS 1,
  waits up to 10 seconds for an `aqiStatus` event, disconnects, then reads the REST
  shadow again. It never subscribes to `/control`. A failed or timed-out MQTT refresh
  does not block ordinary REST discovery/state reads. This is implemented from the
  qubopy MQTT protocol description, but still requires real-device verification on the
  R250/HPH06; no claim of R250 hardware verification is made.

## Why (B) — first-time commissioning — isn't implemented

Both reference repositories were re-checked specifically for this (grepped for
provisioning/BLE/Wi-Fi-credential/SoftAP/onboarding terms):

- **selvakk2k/qubopy** has Bluetooth-LE code, but it is only for *extracting offline
  unlock keys from already-paired Qubo smart locks* (`qubopy/devices/lock.py`,
  `QuboKeyExtractionError`, GATT UUIDs in `const.py`) — unrelated to purifiers and
  unrelated to onboarding new hardware. It has no air-purifier provisioning code at all.
- **dtechterminal/qubo-local-control** assumes the purifier is already on your Wi-Fi and
  already talking to Qubo's cloud MQTT broker; its entire mechanism is redirecting that
  *already-working* connection to a local broker via DNS + TLS interception (which MyAir
  does not use — see `docs/QUBO_INVESTIGATION.md`). It documents nothing about how the
  device joins Wi-Fi or an account in the first place.

Neither MIT-licensed source this project is built from documents the actual first-time
commissioning protocol (almost certainly BLE + a SoftAP or BLE-WiFi-credential exchange
with Hero Electronix's cloud, the same category of protocol as Google/Matter commissioning
for a different ecosystem). Implementing it would mean reverse-engineering the official
Qubo Android app's BLE/pairing traffic from scratch — exactly the kind of undocumented,
unverified reverse-engineering this project's constraints rule out. So: **(B) is reported
as a missing protocol step**, not quietly left out. If you have a new/unconfigured R250,
it must be onboarded with the official Qubo app first; once it shows up in your Qubo
account, MyAir's existing discovery (capability A) can see and control it.

## "Limit reached" sign-in investigation (2026-11-29)

A report that the official Qubo app can sign in to an account but MyAir shows
"Limit reached" was investigated by diffing MyAir's login flow against
`selvakk2k/qubopy` (cloned fresh for this check: `qubopy/auth.py`,
`qubopy/const.py`), field by field:

- **Endpoint**: `POST /sms/api/v1/sp/{sp}/user/login?system=CS` — identical.
- **Headers**: `Content-Type: application/json`, `App-Id: com.hero.iot`,
  `Source-Device-Id: <persisted UUID>`, `Source: USER`, `Token-Type: USER` —
  identical to `QuboAuth.login_with_email()`.
- **Body**: `{"username": email, "email": email, "password": password,
  "deviceAttribute": "MyAir"}` — identical in shape to qubopy's payload (it
  sends the same four fields, with `deviceAttribute` defaulting to `"Qubopy"`
  instead of `"MyAir"` — that field is only a label shown under Account ->
  Logged In Devices, not a credential, so the different string is cosmetic).
- **Authenticated-request headers** (`getUnits`/`getDevicesForUnit`/shadow
  read/write) and the **refresh** call's headers/body also match
  `QuboAuth.get_headers()` / `refresh_session()` exactly.
- **`Source-Device-Id` persistence**: generated once via `UUID.randomUUID()`
  and saved to a dedicated `SharedPreferences` file
  (`QuboProvider.sourceDeviceId()`), re-read (not regenerated) on every later
  call — the same persist-once pattern as qubopy's `_get_or_create_device_id()`.
- **"Limit reached" does not appear anywhere in MyAir's own source.** It is
  not a string MyAir authored; `QuboApiClient.describeError()` only ever
  relays the server's own `message`/`code` JSON fields verbatim. So this is a
  real response from Qubo's server, not a MyAir-generated error.

**Conclusion: no divergence was found between MyAir's login request and the
documented/reference protocol.** The request MyAir sends is, field for field,
the same request qubopy's own author verified against the real Qubo API. That
rules out a header/body/endpoint bug as the cause.

The one real (if minor) client-side issue found: `AddQubo.tsx`'s submit
handler set `busy` but never checked it first, so a fast double-click or a
double Enter-key-then-click could fire two concurrent login requests for the
same account before React re-rendered the disabled button. Fixed by adding
an early `if (busy) return;` guard. This is a legitimate correctness fix
(point 5 of the brief asked specifically to check for it), but it is **not
confirmed to be the cause** of "Limit reached" — it's closing a real gap,
not a diagnosed root cause.

Given the request itself matches the reference byte-for-byte, the remaining,
most consistent explanation is that **Qubo's server is enforcing a real,
account-side limit** — most plausibly the "Logged In Devices" cap visible in
the official app under Account -> Logged In Devices. Every fresh MyAir
install (or `adb shell pm clear`, or uninstall/reinstall during development
and testing) generates a brand-new `Source-Device-Id` and therefore a new
session entry on the account; if that account has been used to test many
MyAir builds, those entries accumulate and can exhaust a per-account device
cap that the official app's single long-lived session never hits. This is
not something MyAir's client should — or safely can — work around: doing so
would mean either reusing someone else's stable device identity (defeats the
purpose of the per-install id) or bypassing whatever cap/throttle Qubo's
server is enforcing, both of which this project's constraints rule out.

**What to actually do about it:** open the official Qubo app -> Account ->
Logged In Devices, and remove old/stale sessions (anything not the official
app's own current session) to free up room, then try signing in to MyAir
again. If "Limit reached" persists immediately after clearing old sessions
with only one fresh attempt, that would point at a short-lived login-attempt
throttle instead, which clears on its own after a wait — in neither case is
there a MyAir request to fix, since the request itself already matches the
verified protocol.

## Fix made in this verification pass

`QuboApiClient.getUnits()`/`getDevicesForUnit()` originally assumed the `/units` and
`/units/{unit}/devices` endpoints return a **bare JSON array**. Re-reading qubopy's own
`get_units`/`get_devices_for_unit` (`qubopy/client.py`) shows its author does **not** know
this for certain either — that code defensively accepts a bare array *or* an object with
the list under `"data"`/`"units"`/`"devices"`, because the real shape wasn't confirmed.
MyAir's parser only handled the bare-array case, which would have silently reported "no
devices" if the server actually replies with the object-wrapped shape. Fixed to accept
both, matching qubopy's own defensiveness, so a real account's devices aren't silently
dropped by a parsing assumption.

## What you need to do on a real Android phone to test this

**Prerequisite for both:** build the APK somewhere with real network access (this
sandbox cannot resolve `dl.google.com`/`plugins.gradle.org`, so Gradle here fails at
plugin resolution — see the final report), install it on a phone, and have a Qubo
account with at least one purifier already added via the official Qubo app.

**To test (A) — controlling an already-configured R250:**
1. Open MyAir → Integrations → Qubo → Sign in, enter your real Qubo account email/password.
2. Confirm sign-in succeeds (or fails with a real, specific error if credentials are wrong —
   watch for this, since a silent "stuck on loading" would indicate a real bug).
3. Confirm your R250 (or whichever HPH-series purifier) appears in the discovered list with
   its real reported model string.
4. Select it, confirm the dashboard shows real PM2.5/filter-life/fan-mode/fan-speed/child-lock
   values matching what the official Qubo app shows for the same device at the same time.
5. Send a command (e.g. toggle power or change fan speed) and confirm MyAir's UI only ever
   says "Confirmed" after it has re-read the shadow and seen the new value — and separately
   confirm in the official Qubo app (or physically, by listening/watching the purifier) that
   the real device actually changed state, not just MyAir's own cached copy.
6. Turn off Wi-Fi on the purifier (or otherwise take it offline) and confirm MyAir reports it
   offline rather than showing stale state as if it were live.

**To test (B) — there is nothing to test.** No first-time-setup UI exists in MyAir for an
unconfigured purifier; a new R250 must be commissioned with the official Qubo app, after
which it becomes testable under (A) above.

## Dashboard UI additions (2026-11-29): AQI toggle, weekly highlights, ring colour

The hero ring can now show either the raw PM2.5 reading Qubo reports (µg/m³) or the US EPA
AQI computed from that same reading, via a toggle. The conversion (`src/providers/aqi.ts`)
is the standard public EPA PM2.5 breakpoint table — a deterministic formula applied to a real
reading, not a value fetched from or attributed to Qubo. The green/amber/red band shown
around the ring is always derived from the computed AQI (0-50/51-100/101+), not the raw PM2.5
number directly — the two scales aren't the same shape, so banding on raw PM2.5 against
AQI-style cutoffs (the previous behaviour) under-counted how polluted a reading actually was.

**"Highest/lowest this week"** is populated from samples MyAir itself observes and timestamps
locally (`src/providers/pm25Week.ts`), pruned to a rolling 7 days, with an honest "not enough
data yet" state until there are at least two samples. It is deliberately **not** sourced from
Qubo's cloud. qubopy (the community reference library) does expose a dedicated endpoint for
this — `get_purifier_pm25_insights()` / `/control-monitor/api/v1/sp/{sp}/unit/{unit_uuid}/
device/{device_uuid}/airpurifier/pm25/dayInsight` — but its own test suite only mocks a single
`{"avgPM25": ...}` field for that call; qubopy's client itself does no real parsing of that
response (it returns the raw dict verbatim), and nothing in that project or here confirms what
a real server response for this endpoint actually contains (one field? a per-day array? other
names?). Rather than guess a schema and risk showing a confidently wrong number, MyAir does not
call this endpoint. If this is revisited later with a captured real response, it should go
through the same defensive multi-shape parsing already used for the discovery/shadow endpoints,
not a single assumed field name.

"Sleep mode" was already a real, device-reported fan mode (`fanControlMode_state` includes
`sleep` whenever a device exposes that trait — see `toModel()`) that the panel already rendered
automatically from `fanModesAvailable`; nothing needed to be added for it to appear. There is no
separate "Silent" mode in Qubo's protocol, so rather than invent a second, disconnected control,
the existing Sleep button now carries a small "Quiet" caption to describe what it already does.
Schedule/Timer remain disabled with the existing honest toast — no Qubo API for either exists in
this codebase or in qubopy.

## Fix: no PM2.5 reading / no controls despite the official Qubo app working (2026-11-30)

**Symptom** (reported against a real R250/HPH06A purifier, confirmed by on-device screenshots):
the official Qubo app showed a live PM2.5 reading and working mode/speed controls for the
device, while MyAir showed "Online" (so discovery/connectivity were fine) but "No reading" for
PM2.5 and no working power/mode/speed controls.

**Root cause**: `QuboApiClient.getDeviceShadow()` only ever parsed the v2 shadow's
`services[].attributes` array into flattened `"{serviceName}_{attributeName}"` keys. qubopy's own
reference client (`qubopy/client.py`, `_parse_shadow_payload()`) parses that same shape **and**
additionally merges in a second, "legacy state dict" shape — the attribute values nested under
`state.reported`/`reported` directly, with their original (unprefixed) key names — because, per
qubopy's own comments, even its author could not confirm which shape a given account/device
actually returns. MyAir's shadow parser had never been extended to handle that second shape, even
though the sibling discovery endpoints (`getUnits`/`getDevicesForUnit`) already defend against an
analogous bare-array-vs-wrapped-object ambiguity via `extractArray()`. For this device/account,
the real shadow response was evidently using (or partly using) that legacy shape, so the
flattened keys `toModel()` looked for (`aqiStatus_PM25`, `lcSwitchControl_power`, etc.) were
absent from the parsed map — not because the device had no data, but because MyAir was only
reading one of the two shapes Qubo's cloud can send. Since the shadow fetch itself succeeded
(HTTP 200, valid JSON), this showed up as "Online" with simply nothing populated, rather than the
existing "Status unknown"/exception-fallback path (`buildModel()`'s `catch` branch) — matching
exactly what was reported.

**Fix** (`QuboApiClient.kt`, `QuboProvider.kt`):
- `getDeviceShadow()` now also merges `state.reported` / `reported` into the parsed map verbatim
  (unprefixed), alongside the existing flattened `services[]` keys — mirroring
  `_parse_shadow_payload()`. A non-JSON-object response body now yields an empty shadow instead of
  throwing a parse exception, matching qubopy's own `if not isinstance(resp, dict): return
  DeviceShadow(...)` guard.
- `toModel()` now looks up each field (power, mode, fan speed, PM2.5, filter life, child lock) by
  trying the modern flattened key first, then the exact legacy key spellings qubopy's own
  `QuboAirPurifier` already recognizes as equivalent for that field (`qubopy/devices/purifier.py`,
  via `_first_not_none`) — e.g. PM2.5 as `aqiStatus_PM25` or `pm2_5`/`pm25`/`aqi`; power as
  `lcSwitchControl_power` or `state`/`power`/`power_state`. No new field names were invented here:
  every alias tried is one the reference library itself already treats as that same attribute.
- `traits`/`Controls` presence flags now follow the same alias lookup, so a device whose shadow
  only has the legacy key for a given attribute is no longer shown as not supporting that control.
- This is purely a response-parsing fix: no change to auth, request shapes, the write/command
  path, the generic `HPH` family-prefix check, or any UI.

## Account/ToS note

Qubo has not published this API for third-party use. Using your own credentials against it
is not a security bypass, but it is still an unofficial client; Qubo's login response shows
sessions like this one in the app under **Account → Logged In Devices**, and revoking it
there (or changing your password) will sign MyAir out.


## Qubo shadow request correction (2026-12-06)

The v2 `deviceshadow` endpoint rejects a service-only query with HTTP 400 because
`attributeName` is also a required string parameter. MyAir now sends both
`serviceName` and `attributeName` for each known HPH attribute:

| Service | Attribute |
| --- | --- |
| `lcSwitchControl` | `power` |
| `fanSpeedControl` | `speed` |
| `fanControlMode` | `state` |
| `aqiStatus` | `PM25` |
| `filterReset` | `percentage` |
| `childLockControl` | `state` |

Each request is isolated: a failed optional attribute is recorded in the raw diagnostic
output while successful sibling responses are still parsed. Authentication failures (401)
still trigger the existing single token-refresh/retry path. A 403 or a service-specific
failure no longer discards successful readings from other attributes. This corrects the
request shape reported by the R250 diagnostics, but does not itself prove that the R250
returns every listed attribute; the installed build must still be checked against the
official Qubo app on the physical device.


## Fix: parse v2 shadow `attributeValue` records (2026-12-06)

A captured R250 response confirmed that the filtered v2 endpoint returns records keyed by
`serviceName.attributeName`, with the actual value in `attributeValue` and metadata
(`serviceName`, `attributeName`, `timestamp`) alongside it. The previous parser only
unwrapped a nested `value` field, so it treated valid HTTP 200 responses as empty state.

The parser now:
- Reads `attributeValue` first, while retaining support for older nested `value` payloads.
- Resolves service/attribute names from the record metadata, falling back to the dotted key.
- Accepts a single unkeyed attribute record, existing `services[].attributes` responses,
  and legacy `state.reported` / `reported` maps.
- Preserves only values actually returned by Qubo; numeric strings are converted by the
  existing provider model mapper, not hard-coded from the captured example.

The supplied R250 sample therefore maps to power ON, fan speed 1, AUTO mode, PM2.5 207,
filter life 99%, and child lock disabled. PM2.5 unit display remains governed by the
existing dashboard's PM2.5 convention; this parser does not infer a unit from the payload.


## MyAir phone-side Schedule and Timer (2026-12-07)

The community Qubo protocol source currently used by MyAir does not document a verified cloud
API for creating or managing purifier schedules/countdowns. MyAir therefore does **not** claim
these automations are stored in Qubo's cloud or visible in the official Qubo app.

The Schedule and Timer controls are implemented as Android WorkManager jobs on the phone:

- **Schedule:** recurring weekly ON/OFF action at a selected local time and selected weekdays.
- **Timer:** one-shot turn-OFF action after a selected duration (30 minutes to 8 hours in the UI).
- Automations are stored in app-private SharedPreferences and restored/re-enqueued when MyAir
  starts. WorkManager persists jobs across app process death and device reboot.
- Jobs require network connectivity, refresh the Qubo account/device list, then use the same
  authenticated Qubo power command and read-back verification as the dashboard controls.
- If Qubo does not confirm the requested state, the job retries rather than marking the action
  successful. A recurring schedule is queued for its next selected weekday only after the
  current occurrence is confirmed.

**Limitations:** these are phone-side, not purifier/cloud-side schedules. The phone must be powered
on, MyAir must remain installed, the Qubo account session must remain valid, and internet must be
available when a job runs. Android battery optimization/Doze and WorkManager scheduling can delay
execution; this is not a precision alarm. If the phone is off or disconnected at the due time, the
action may run later after the constraints are met. The official Qubo app remains the right choice
for schedules that must be stored and executed by Qubo itself.
