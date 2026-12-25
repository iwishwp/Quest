import os from 'node:os';
import path from 'node:path';
import { startDaemonServer } from './server.js';
import { QuestStore } from './store.js';

const host = process.env.QUEST_HOST ?? '127.0.0.1';
const port = Number(process.env.QUEST_PORT ?? '4317');
const dbPath =
  process.env.QUEST_DB_PATH ?? path.join(os.homedir(), '.quest', 'quest.sqlite');
const credentialsPath = process.env.QUEST_CREDENTIALS_PATH?.trim() || undefined;
const explicitPairingToken = process.env.QUEST_PAIRING_TOKEN?.trim() || undefined;
// Scrub pairing credential from process.env immediately after reading so no child process inherits it.
delete process.env.QUEST_PAIRING_TOKEN;
const webOrigin = process.env.QUEST_WEB_ORIGIN?.trim().replace(/\/+$/, '') || undefined;

const store = new QuestStore({ dbPath, seedDemo: true, pairingToken: explicitPairingToken });
const daemon = await startDaemonServer({ host, port, store, credentialsPath });

console.log(`[quest-daemon] listening on ${daemon.baseUrl}`);
console.log(`[quest-daemon] sqlite db: ${dbPath}`);
console.log(`[quest-daemon] one-time bootstrap code: ${daemon.bootstrapCode}`);
if (webOrigin) {
  console.log(`[quest-daemon] web bootstrap URL: ${webOrigin}/#bootstrap=${daemon.bootstrapCode}`);
} else {
  console.log('[quest-daemon] open your Quest Web origin and paste the one-time bootstrap code above (or set QUEST_WEB_ORIGIN)');
}
console.log('[quest-daemon] note: GET /api/local-bootstrap is disabled; exchange one-time code via POST /api/local-bootstrap/exchange');

const shutdown = async () => {
  console.log('\n[quest-daemon] shutting down...');
  await daemon.close();
  store.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
