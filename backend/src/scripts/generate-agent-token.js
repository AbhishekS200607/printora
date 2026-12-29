import { repo } from '../repositories/store.repository.js';
import { randomToken, sha256 } from '../utils/crypto.js';

const stationCode = process.argv[2];
if (!stationCode) {
  console.error('Usage: node src/scripts/generate-agent-token.js <STATION_CODE>');
  process.exit(1);
}

const printer = await repo.getPrinterByIdOrCode(stationCode);
if (!printer) {
  console.error(`Printer station "${stationCode}" not found.`);
  process.exit(1);
}

const plainToken = `pnt_${randomToken(24)}`;
await repo.updatePrinter(printer.id, { agent_token_hash: sha256(plainToken) });

console.log(`Generated new agent token for ${printer.station_code} (${printer.name}):`);
console.log(`SMARTPRINT_STATION_CODE=${printer.station_code}`);
console.log(`SMARTPRINT_AGENT_TOKEN=${plainToken}`);
console.log('Store this token securely on the Raspberry Pi. Only its SHA-256 hash is saved in the database.');
