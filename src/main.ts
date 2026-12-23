import { Fleet } from './collector.ts';
import { loadConfig } from './config.ts';
import { createApp } from './http.ts';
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
const app = createApp(fleet, config.allowedHosts);
app.listen(config.port, config.host, () => {
  console.log(`Lemonade Fleet reads ${config.servers.length} server(s): http://${config.host}:${config.port}`);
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
