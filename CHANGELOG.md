# Changelog — Homebridge plugin

The Home Assistant integration in `custom_components/` is unchanged from upstream and keeps its own history.

## 0.6.0-beta.5 — 2026-12-10

- Local purifiers: requests now use 2-byte tokens from a counter, exactly like aiocoap (used by aioairctrl, the Home Assistant integration and homebridge-philips-air-purifier-complete). It was the only byte-level difference from those clients: the AC4221 answered the key exchange but ignored status requests with the 4-byte tokens used so far.
- `philips-airplus-aircloud-probe`: also hides DeviceId, ProductId, the activation IP address and the serial number (D01S0D).

## 0.6.0-beta.4 — 2026-12-05

- Local purifiers: if the whole status never arrives, the observed status is requested in 512-byte and then 64-byte blocks (Block2), cancelling each failed observation first; the block size that works is kept. Newer models (AC4221) answer the key exchange and the device info but not the whole status, which is larger than one network packet.
- `philips-airplus-coap-probe`: also tries the observed status in 512- and 64-byte blocks, and sends an empty command that changes nothing, to check that commands are accepted.

## 0.6.0-beta.3 — 2026-12-04

- Local purifiers: these purifiers keep every status observation they are given and stop answering status requests when too many pile up (a known Philips firmware issue). The plugin now keeps a single observation on the same network port, cancels it before opening a new one, and checks that the purifier is reachable with `/sys/dev/info` instead of new status requests. Retries start after 30 s instead of 5 s.
- Removed the plain and block-wise status fallbacks of beta.1/beta.2: plain status requests are ignored by these purifiers, and every retry added another observation.
- The warning for a purifier that answers the key exchange but not the status now says what to do (unplug it for 10 seconds, stop other local integrations).
- `philips-airplus-coap-probe`: key exchange, device info and a single observed status request, cancelled at the end.

## 0.6.0-beta.2 — 2026-12-01

- Local purifiers: when the status gets no answer, the plugin now also asks for it in smaller pieces (CoAP Block2, 1024, 512 and 256 bytes) and keeps the first way that works. The encrypted status of the AC4236 is larger than one network packet; if the network drops the fragments, small replies such as the key exchange still arrive but the status does not.
- `philips-airplus-coap-probe` also tries the block sizes and shows which ones work.

## 0.6.0-beta.1 — 2026-11-30

- Local purifiers: if the purifier does not answer the observed status request, the plugin now tries a plain request and, if that works, polls the status every 15 s instead of waiting for pushed updates. A response that does not carry the request's token is still accepted when only one request is waiting.
- Local purifiers: when the status gets no answer, the warning lists what the purifier did send back, and debug logging shows every CoAP message.
- New read-only command `philips-airplus-coap-probe <IP>`: key exchange, plain and observed status request, and what the purifier answered to each.

## 0.6.0-beta.0 — 2026-11-29

- New: **local purifiers**. Purifiers that are not on the Philips cloud used by the plugin, such as the AC4236 (Series 4000i), can be added by IP address in Devices (`"host": "192.168.1.50", "model": "AC4236"`) and are controlled on the local network over encrypted CoAP, the protocol of aioairctrl. AC4236: power, Auto, Sleep, Speed 1, Speed 2, Turbo, PM2.5, allergen index, filter and pre-filter, display brightness and child lock. Other CoAP models get everything except fan speeds. No Philips login is needed for local purifiers. Not yet tested on a real AC4236.
- New: **child lock** ("Lock Physical Controls" in the purifier's settings in the Home app) on purifiers that report one: property `D03103` on Air+ cloud models, `cl` on local ones. Shown after the purifier first reports it; option `childLock` hides it.
- New option **Turn the display off with Sleep** (`sleepDisplayOff`, default off): turning Sleep on from HomeKit also turns the display off, and turning Sleep off restores its brightness. Only on purifiers that show the Display control.
- Beta: published on npm under the `beta` tag, so it is not installed by normal updates.

## 0.5.5 — 2026-11-29

- New diagnostic command `philips-airplus-aircloud-probe`: lists the purifiers on Philips' newer "Air+ cloud" — the one used by models the plugin does not find, such as the AC4236 — and what each one reports. It only reads, never sends commands, and hides identifiers, serial numbers, addresses and tokens so the output can be shared in an issue. First step towards supporting those models. No change to the plugin itself.

## 0.5.4 — 2026-11-23

- Diagnostics for accounts the Philips cloud refuses (HTTP 403 "explicit deny"): the login now logs the result of every step, including the fallback through the Philips HomeID app, and the startup warning explains how to run the login from a terminal to collect them. No change for working installations.

## 0.5.3 — 2026-11-21

- Fix: logging in from the settings panel failed with "Request a new code first" when the page was reloaded between "Send code" and "Log in" — typically on a phone, after switching to the mail app to read the code, because Homebridge UI then restarts the panel. The pending request is now kept by the page: after a reload the panel reopens on the code field and the code can still be verified.
- Fix: the login no longer fails if the Philips API refuses to return the account's user id; it is only used to name the cloud connection and has a fallback.

## 0.5.2 — 2026-11-21

- README: new "Filter notifications" section — how to turn on notifications for the filter alert sensors in the Home app, why a sensor that is already open does not notify, and how to name the sensors so "opened / closed" reads clearly. No code changes.

## 0.5.1 — 2026-11-21

- Fix: login and device discovery failed with HTTP 403 ("User is not authorized to access this resource…"). The Philips/Versuni API now rejects requests with the User-Agent the plugin used, `okhttp/4.12.0 (Android 14; Pixel 7)`, before even checking the login. The plugin now sends `okhttp/4.12.0`, as the upstream Home Assistant integration does since 1.1.7. The same API is used on every reconnect, so existing installations should update too.

## 0.5.0 — 2026-11-21

- New option **Filter alerts** (`filterAlerts`, default off): one contact sensor per filter, "Replace filter" and "Clean pre-filter", that opens when the filter drops to the alert threshold. The Home app never notifies about filter status, but it can notify when a contact sensor opens. A warning is also written to the Homebridge log.
- Fix: about once an hour, when the access token was renewed, the log showed "Not connected to the Philips cloud, command dropped" followed by "Connected to Philips cloud". During that reconnection the plugin still thought it was connected. HomeKit commands sent in that window are now queued and delivered as soon as the connection is back, status polls are skipped quietly, and the routine reconnection is logged at debug level only.

## 0.4.0 — 2026-10-25

- Added the Philips Air+ icon to the README.
- Now **Verified by Homebridge** (Homebridge Verified plugin).
- Added a PayPal Donate link and npm funding metadata.
- Fixed invalid JSON in `package.json` caused by a missing comma after `devDependencies`.

## 0.3.10 — 2026-10-20

- Requires Node.js 22, 24 or 26, the versions Homebridge supports; Node 18 and 20 are end-of-life. No functional changes.

## 0.3.9 — 2026-10-11

- New **Allergens** sensor on models that report the Philips allergen index (AC0651/10, AC1715/11, AC3221). HomeKit has no allergen reading, so the index (1–12) is shown as a second air quality sensor: 1 Excellent, 2–3 Good, 4–6 Fair, 7–9 Inferior, 10–12 Poor. Option `allergenSensor` (default on).

## 0.3.8 — 2026-10-11

- Homebridge verification: `supports-hap` keyword; config schema uses object-level `required` arrays instead of per-field `required: true`. No functional changes.

## 0.3.7 — 2026-10-11

- Removed the `labelRefresh` option added in 0.3.5: it did not help, the missing labels were caused by linked components (fixed in 0.3.6). A leftover `labelRefresh` value in the config is simply ignored.

## 0.3.6 — 2026-10-11

- Components (Sleep, Air Quality, Filter, Pre-filter, Display) are no longer linked to the purifier by default. The Home app draws linked components as controls of the purifier without their names; unlinked ones get their own labelled tile in the purifier's combined view. Existing links are removed on startup. Set `linkComponents: true` to link them again.

## 0.3.5 — 2026-10-11

- Option `labelRefresh`: if the Home app does not show the labels under the purifier's components in its combined view, set any new value and restart. About 40 s after startup the plugin renames the components in two steps (long name, then short label), replaying the rename that made Home show the labels before. Names set in the Home app are replaced by the defaults.

## 0.3.4 — 2026-10-11

- Fix (0.3.3 regression): on Homebridge 2.x a newly created accessory could be left out of HomeKit ("has the same UUID as existing accessory … Skipping duplicate"), because its settings were saved before it was registered. Accessories are now only updated after registration.

## 0.3.3 — 2026-10-11

- Fix: the plugin could stop updating when the cloud connection stayed open but stopped delivering data. If the purifier sends nothing for three status polls (at least 6 minutes), the connection is now rebuilt.
- Fix: a new accessory is announced to HomeKit only once all its services exist, so the Home app sees the labelled, linked components from the start.

## 0.3.2 — 2026-10-11

- Option `homekitIdentity`: gives the purifier a new HomeKit identity when the Home app keeps a stuck record of it (rooms and names cannot be changed). The previous accessory is removed automatically.

## 0.3.1 — 2026-10-11

- Fix: on a fresh install the purifier started with the reduced profile ("Model AC0651 is not in models.yaml") because the cloud device list gives the model without its `/10` suffix. The short code now matches its `models.yaml` entry, and an unknown code waits for the exact one reported by the device.

## 0.3.0 — 2026-10-11

- Published on npm as `homebridge-philips-airplus-cloud` (the name `homebridge-philips-airplus` belongs to an unrelated humidifier plugin). Installs from the earlier `.tgz` or git builds were named `homebridge-philips-airplus`: uninstall that first.
- Option `sleepSwitchStyle: "purifier"`: Sleep shown as a second air purifier (purifier icon in Home), linked to the main one.
- Diagnostics option `logDeviceData`: logs every port and the cloud shadow the purifier publishes.
- Display light also detected on `D03104` (0/115/123); manual override with `displayLightProperty`.
- Sleep, Display, Air Quality and filter services are linked to the purifier with short labels, so Home shows them as labelled controls inside the purifier.

## 0.2.0 — 2026-10-11

- Sleep mode switch.
- Display light as a dimmable light when the purifier reports it.
- Speed slider back to 0–100 %, one band per manual mode (the Home app always shows it as a percentage).

## 0.1.0 — 2026-10-10

- First version: email + code login (Homebridge UI panel or `philips-airplus-login`), automatic token refresh, MQTT over the Philips/Versuni cloud.
- HomeKit Air Purifier (power, Auto/Manual, speed), Air Quality Sensor (PM2.5), Filter Maintenance for filter and pre-filter with reset.
- Device definitions read from the shared `models.yaml`.
