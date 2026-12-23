// Gives a user a temporary password: node src/recover.ts <configuration file> <user name>
import { Access } from './access.ts';
import { loadConfig } from './config.ts';
import { Store } from './store.ts';

const [path, name] = process.argv.slice(2);
if (!path || !name) {
  console.error('Usage: node src/recover.ts <configuration file> <user name>');
  process.exit(2);
}
try {
  const store = new Store(loadConfig(path).database);
  const password = await new Access(store).recover(name);
  store.close();
  console.log(`Temporary password for ${name}: ${password}\nIt must be replaced at the next login. The user's open sessions were ended.`);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
