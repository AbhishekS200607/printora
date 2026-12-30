import { randomToken } from '../utils/crypto.js';
import { realtimeHub } from './realtime.service.js';

class KioskQrService {
  constructor() {
    this.activeByStation = new Map();
    this.claimedTokens = new Set();
  }

  _buildQr(stationCode, kioskToken, origin = '') {
    const code = String(stationCode || '').trim().toUpperCase();
    const base = origin ? origin.replace(/\/$/, '') : '';
    const path = `/?station=${encodeURIComponent(code)}&kiosk_token=${encodeURIComponent(kioskToken)}`;
    return {
      stationCode: code,
      kioskToken,
      qrUrl: base ? `${base}${path}` : path,
      rotatedAt: new Date().toISOString()
    };
  }

  getOrCreateStationQr(stationCode, origin = '') {
    const code = String(stationCode || '').trim().toUpperCase();
    let entry = this.activeByStation.get(code);
    if (!entry) {
      entry = {
        kioskToken: `kt_${randomToken(8)}`,
        rotatedAt: new Date().toISOString()
      };
      this.activeByStation.set(code, entry);
    }
    return {
      ...this._buildQr(code, entry.kioskToken, origin),
      rotatedAt: entry.rotatedAt
    };
  }

  rotateStationQr(stationCode, reason = 'manual', origin = '') {
    const code = String(stationCode || '').trim().toUpperCase();
    const entry = {
      kioskToken: `kt_${randomToken(8)}`,
      rotatedAt: new Date().toISOString()
    };
    this.activeByStation.set(code, entry);
    const payload = {
      ...this._buildQr(code, entry.kioskToken, origin),
      rotatedAt: entry.rotatedAt,
      reason
    };
    realtimeHub.broadcast('kiosk.qr_rotated', payload, { public: true });
    return payload;
  }

  claimStationQr(stationCode, kioskToken, origin = '') {
    const code = String(stationCode || '').trim().toUpperCase();
    const token = String(kioskToken || '').trim();
    if (!code || !token) return { claimed: false, rotated: false };

    const active = this.activeByStation.get(code);
    if (active && active.kioskToken === token) {
      this.claimedTokens.add(token);
      if (this.claimedTokens.size > 1000) this.claimedTokens.clear();
      const nextQr = this.rotateStationQr(code, 'scanned', origin);
      return { claimed: true, rotated: true, nextQr };
    }
    return { claimed: false, rotated: false };
  }
}

export const kioskQrService = new KioskQrService();
