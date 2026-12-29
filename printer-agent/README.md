# Printora Raspberry Pi Hardware Agent

Runs on a Raspberry Pi connected to a USB printer via **CUPS**, polls the Printora backend with a station token, prints paid PDF jobs one at a time (FIFO), tracks real IPP completion state, deletes temporary PDFs only after `completed`, and recovers cleanly after reboots or network drops.

## Quick Setup on Raspberry Pi

1. **Connect the USB printer** to the Raspberry Pi and clone this repo.
2. **Run the installer**:
   ```bash
   cd printer-agent
   chmod +x install_pi.sh
   ./install_pi.sh
   ```
3. **Generate a station token** in Printora Admin → **Printers** → **Rotate Agent Token**.
4. **Configure `/opt/printora/.env`** (copied from `.env.example`):
   ```env
   SMARTPRINT_BACKEND_URL=https://your-printora-server
   SMARTPRINT_STATION_CODE=LIB-01
   SMARTPRINT_AGENT_TOKEN=your-rotated-token
   SMARTPRINT_DRIVER_MODE=cups
   SMARTPRINT_CUPS_PRINTER=
   ```
5. **Add your printer in CUPS** (`http://localhost:631` or `lpstat -p -d` to check the queue name).
6. **Verify hardware & backend connection**:
   ```bash
   /opt/printora/printer-agent/.venv/bin/python /opt/printora/printer-agent/check_hardware.py
   ```
7. **Start auto-boot service**:
   ```bash
   sudo systemctl start printora-agent.service
   journalctl -u printora-agent.service -f
   ```

## Unit Tests

```bash
python -m unittest discover -s printer-agent -p "test_*.py" -v
```
