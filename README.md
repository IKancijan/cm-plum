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
