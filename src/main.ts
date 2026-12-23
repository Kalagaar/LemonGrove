import { Access } from './access.ts';
import { Fleet } from './collector.ts';
import { loadConfig } from './config.ts';
import { createApp } from './http.ts';
import { Settings } from './settings.ts';
import { Store } from './store.ts';

const path = process.argv[2] ?? process.env['FLEET_CONFIG'] ?? 'fleet.json';
let config;
try {
  config = loadConfig(path);
} catch (e) {
  console.error(`Cannot use ${path}: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
const store = new Store(config.database);
const fleet = new Fleet(config, store);
const settings = new Settings(store, fleet, config);
const access = new Access(store);
const app = createApp(fleet, config.allowedHosts, settings, access);
app.listen(config.port, config.host, () => {
  console.log(`Lemonade Fleet reads ${fleet.nodes.length} server(s): http://${config.host}:${config.port}`);
  if (!settings.fromFile && config.servers.length) console.log(`The servers come from the settings in ${config.database}; the ones in ${path} are no longer read.`);
  if (access.setupCode) console.log(`No user yet. Open the page and create the first one with this code: ${access.setupCode}`);
  fleet.start();
});
const stop = (): void => {
  fleet.stop();
  app.close();
  app.closeAllConnections();
  store.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
