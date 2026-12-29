import { Access } from './access.ts';
import { Fleet } from './collector.ts';
import { loadConfig } from './config.ts';
import { createApp } from './http.ts';
import { Settings } from './settings.ts';
import { Store } from './store.ts';
import { readTls } from './tls.ts';

const path = process.argv[2] ?? process.env['FLEET_CONFIG'] ?? 'fleet.json';
let config, tls;
try {
  config = loadConfig(path);
  tls = config.tls && readTls(config.tls);
} catch (e) {
  console.error(`Cannot use ${path}: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
const store = new Store(config.database);
const fleet = new Fleet(config, store);
const settings = new Settings(store, fleet, config);
const access = new Access(store);
const app = createApp(fleet, config.allowedHosts, settings, access, tls);
app.listen(config.port, config.host, () => {
  console.log(`Lemon Grove reads ${fleet.nodes.length} server(s): ${tls ? 'https' : 'http'}://${config.host}:${config.port}`);
  if (tls) console.log(`The certificate is valid until ${tls.until.toISOString().slice(0, 10)}. After replacing it, restart the console.`);
  if (!settings.fromFile && config.servers.length) console.log(`The servers come from the settings in ${config.database}; the ones in ${path} are no longer read.`);
  if (access.setupCode) console.log(`No user yet. Open the page and create the first one with this code: ${access.setupCode}`);
  fleet.start();
});
const stop = async (): Promise<void> => {
  if (fleet.stopping) return;
  const deadline = setTimeout(() => { console.error('Shutdown timed out. Pending commands will be marked interrupted on restart.'); process.exit(1); }, 30_000);
  settings.notifications.stop();
  fleet.stop();
  app.close();
  app.closeAllConnections();
  await fleet.drain();
  store.close();
  clearTimeout(deadline);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
