# ecoNET dashboard

Local live dashboard for an ecoNET-300 / ecoMAX360i controller. Plain Node.js, no dependencies.

## Run it anywhere

```bash
ECONET_HOST=192.168.1.180 ECONET_USER=admin ECONET_PASS=admin npm start
```

Then open http://localhost:8080.

| Variable        | Default         | Meaning                                                          |
|-----------------|-----------------|------------------------------------------------------------------|
| `ECONET_HOST`   | `192.168.1.180` | Controller IP                                                    |
| `ECONET_USER`   | `admin`         | Controller login                                                 |
| `ECONET_PASS`   | `admin`         | Controller password                                              |
| `PORT`          | `8080`          | Dashboard port                                                   |
| `BIND`          | `127.0.0.1`     | Listen address; `0.0.0.0` to allow other devices on the LAN      |
| `ALLOWED_HOSTS` | (none)          | Hostnames besides IPs/localhost that may change settings         |
| `READONLY`      | `0`             | `1` disables changing settings                                   |
| `DATA_DIR`      | `./data`        | History and log directory                                        |

## How the data is read

`lib/model.js` is the single source of truth. It parses the controller's API responses and
derives everything the page shows: compressor runs, defrosts, the limit crossings shown as
start/stop reasons, and which tank a run heated. The server runs it on the recorded history and
pushes the result (`/api/analysis`, SSE `analysis`). The page loads the same file as `/model.js`
and only draws, so the chart and the cycle list can't disagree.

Rules it follows:

- A value with no name from the controller is shown by its number (`#142`). It gets a label only
  after being checked against the panel (#212 PUMP_i, #35 valve, #33 preset temperature), or when
  it always equals a named reading.
- The tank a run heated comes only from the valve (#35). Without a valve reading the run says
  "Valve not recorded".
- A start or stop reason is listed only when the recorded data crosses a controller limit, or an
  alarm is active. Otherwise the reason is left blank.
- A defrost is a stretch where the compressor runs while the water leaves the heat pump at least
  2 °C colder than it came in, for at least a minute. Both thresholds come from the recording in
  `test/fixtures/logs`. The outdoor temperature plays no part, because the weather sensor doesn't
  see the air at the outdoor coil. Live values #171 and #176 switched on and off with every one of
  those defrosts and at no other time, and are now recorded. Once confirmed on the panel, one of
  them can replace this rule (`DEFROST_FLAG` in `lib/model.js`).

## Heating curve view

`/curve` is a heating curve page for Circuit 2, linked from the Circuit 2 details on the dashboard.
It's built from hourly averages kept in
`data/hourly.jsonl` for 90 days: outdoor temperature, the controller's calculated flow temperature
(live value #62, checked against the panel), the measured flow and Room 2, plus the curve settings
in force.

- Each stretch of hours with the same settings gets a colour and a line fitted to its hours. The
  line is drawn only over the outdoor range those hours saw.
- A second chart shows Room 2 against outdoor, with the comfort and eco setpoints. That's the
  relationship the controller manual's tuning rules are about (quoted below the charts).
- The manual shows the curve only as a chart, and no formula tried fits the recorded #62. So a
  "what-if" line for new curve/shift values appears only once the recorded data supports one: at
  least two curve/shift settings, each with 24 h of data over a 3 °C outdoor range, and a model
  that reproduces every one of them within 0.5 °C.
- By default the recorded charts show only the last two settings stretches; "All" shows every
  stretch, and tapping one in the list shows or hides it. A fitted line is drawn only when a stretch
  covers at least 3 °C of outdoor temperature.
- "Delete" on a stretch removes its hours from `data/hourly.jsonl` after confirming on the page.
  The removed lines are appended to `data/hourly-deleted.jsonl` (put them back by hand if needed),
  the deletion is logged in `data/changes.log`, and it's unavailable with `READONLY=1`.
- Settings are shown there read-only; "Change" opens the dashboard's editor for that setting
  (`/#edit=<name>`), so every change goes through the same checks.

## Recordings and test data

Besides `history.json` (24 h of chart samples), the server writes daily logs to `DATA_DIR`, kept
for 14 days:

- `info-<day>.jsonl`: every live value (`editParams.informationParams`).
- `reg-<day>.jsonl`: every `regParams` value.

Each log starts the day with a full snapshot, then records only what changed.

### Controller endpoints

The dashboard calls only `regParams`, `sysParams` and `editParams` (polling), plus `newParam`
when you change a setting. `lib/device.js` refuses any other endpoint before opening a
connection, and `npm test` checks that no code names one. Requests to other endpoints
(`regParamsData` and the `rm*` family) have brought the heat pump to a complete stop.

### Test fixtures

To turn what the dashboard has already recorded into test fixtures, run this on the Pi while the
dashboard is running:

```bash
cd ~/econet-dashboard && npm run capture
```

It sends nothing to the controller. It saves the last `regParams`, `sysParams` and `editParams`
answers the dashboard polled (from its `/api/raw`) to `test/fixtures/api/`, and copies the
recordings to `test/fixtures/logs/`. The controller's uid, Wi-Fi name, IP and cloud address are
replaced with `REDACTED` first.

To see the defrosts in a recording, and any logged value that changes only at defrosts:

```bash
npm run find-flags
```

### Tests

```bash
npm test
```

Uses Node's built-in test runner, so there's nothing to install. Tests that need a captured
fixture are reported as skipped until the fixture exists. `test/fixtures/logs/expected.json`
lists the defrosts confirmed in a recording, for example:

```json
{ "window": { "from": "2026-11-24T17:34:00+01:00", "to": "2026-11-25T01:59:00+01:00" },
  "defrosts": [{ "start": "2026-11-24T18:12:30+01:00" }] }
```

## Raspberry Pi

Works on any Pi running Raspberry Pi OS (Bookworm or newer); a Pi Zero 2 W is plenty.

1. Install Node.js 18+ and git. Bookworm's `nodejs` package is v18:

   ```bash
   sudo apt update && sudo apt install -y nodejs git
   ```

   On older releases, or for a newer Node, use [NodeSource](https://github.com/nodesource/distributions).

2. Get the code:

   ```bash
   git clone https://github.com/IKancijan/cm-plum.git ~/econet-dashboard
   ```

3. Install the service:

   ```bash
   cd ~/econet-dashboard && sudo ./deploy/install.sh
   ```

   This creates `/etc/econet-dashboard.env`, installs a systemd service that runs as your
   user, and starts it on boot.

4. Set the controller address and password:

   ```bash
   sudo nano /etc/econet-dashboard.env
   ```

   ```bash
   sudo systemctl restart econet-dashboard
   ```

5. Open `http://<pi-ip>:8080` (or `http://raspberrypi.local:8080`) from any device on your network.
   If you use a different hostname, add it to `ALLOWED_HOSTS` or setting changes are refused.

### Day to day

```bash
systemctl status econet-dashboard
```

```bash
journalctl -u econet-dashboard -f
```

Update to the latest code:

```bash
cd ~/econet-dashboard && git pull && sudo systemctl restart econet-dashboard
```

### Notes

- The dashboard has no login. Anyone on your LAN can view it and change settings that have a
  min..max range. Set `READONLY=1` if that's a concern, and don't port-forward it to the internet;
  use a VPN (e.g. Tailscale or WireGuard) for remote access. With Tailscale, add the Pi's
  Tailscale name to `ALLOWED_HOSTS`.
- Give the Pi and the controller fixed IPs (DHCP reservations in your router) so the
  dashboard keeps finding the controller.
- History is saved to the SD card once a minute (~a few MB/day of logs, pruned after 14 days),
  which is light wear.
- **Saved parameters** (bottom of the page) writes every setting, live value and reading to
  `data/snapshots/<time>.json`. Compare shows which settings differ from the controller now;
  Restore re-sends the ticked ones (only settings that have a min..max range, same checks as a
  manual edit) and logs each write to `data/changes.log`.
