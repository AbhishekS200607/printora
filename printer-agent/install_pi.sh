#!/usr/bin/env bash
set -euo pipefail

# Printora Raspberry Pi CUPS Agent Installer
APP_DIR="/opt/printora"
AGENT_DIR="${APP_DIR}/printer-agent"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "Installing CUPS and Python dependencies..."
sudo apt-get update
sudo apt-get install -y cups cups-client python3-venv python3-pip

sudo usermod -aG lpadmin "${USER}" || true
sudo systemctl enable --now cups

echo "Setting up ${AGENT_DIR}..."
sudo mkdir -p "${AGENT_DIR}"
sudo cp -r "${SRC_DIR}/." "${AGENT_DIR}/"
sudo chown -R "${USER}:${USER}" "${APP_DIR}"

python3 -m venv "${AGENT_DIR}/.venv"
"${AGENT_DIR}/.venv/bin/pip" install --upgrade pip
"${AGENT_DIR}/.venv/bin/pip" install -r "${AGENT_DIR}/requirements.txt"

if [ ! -f "${APP_DIR}/.env" ]; then
  cp "${AGENT_DIR}/.env.example" "${APP_DIR}/.env"
  echo "Created ${APP_DIR}/.env — edit it with your backend URL, station code, and rotated agent token."
fi

echo "Installing systemd service..."
sudo sed "s/^User=.*/User=${USER}/" "${AGENT_DIR}/printora-agent.service" | sudo tee /etc/systemd/system/printora-agent.service > /dev/null
sudo systemctl daemon-reload
sudo systemctl enable printora-agent.service

echo ""
echo "Done! Next steps:"
echo "  1. Plug in your USB printer and add it in CUPS (http://localhost:631 or lpadmin)."
echo "  2. Edit ${APP_DIR}/.env with SMARTPRINT_BACKEND_URL, SMARTPRINT_STATION_CODE, and SMARTPRINT_AGENT_TOKEN."
echo "  3. Run: ${AGENT_DIR}/.venv/bin/python ${AGENT_DIR}/check_hardware.py"
echo "  4. Start service: sudo systemctl start printora-agent.service"
echo "  5. Watch logs:    journalctl -u printora-agent.service -f"
