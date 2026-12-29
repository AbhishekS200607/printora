import { apiFetch } from './api.js';

/**
 * Single source of truth for station selection and live status.
 */
export function getStationDisplay(printer) {
  if (!printer) {
    return {
      isOnline: false,
      isBusy: false,
      pillClass: 'offline',
      label: 'Offline',
      queueText: 'Queue: 0 jobs'
    };
  }
  const status = String(printer.status || 'OFFLINE').toUpperCase();
  const isOnline = status === 'ONLINE';
  const isBusy = status === 'BUSY';
  const q = Number(printer.queueLength || 0);
  return {
    isOnline,
    isBusy,
    pillClass: isOnline ? 'online' : (isBusy ? 'busy' : 'offline'),
    label: isOnline ? 'Online' : (isBusy ? 'Busy' : 'Offline'),
    queueText: `Queue: ${q} ${q === 1 ? 'job' : 'jobs'}`
  };
}

export async function fetchSelectedStation(requestedCode) {
  const code = requestedCode || new URLSearchParams(window.location.search).get('station') || localStorage.getItem('sp_station_code') || 'LIB-01';
  const { printers = [] } = await apiFetch('/printers');
  const selected = printers.find((p) => p.station_code === code) || printers[0] || null;
  if (selected) {
    localStorage.setItem('sp_station_code', selected.station_code);
    localStorage.setItem('sp_printer_id', selected.id);
  }
  return { printers, selected };
}
