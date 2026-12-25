// Restores a backup. Stop the app first; the current file is kept beside the target.
//   bun run scripts/restore.ts <backup.sqlite> <target.sqlite>
import { restoreBackup } from '../src/services/backup';

const [source, target] = Bun.argv.slice(2);
if (!source || !target) {
  console.error('Usage: bun run scripts/restore.ts <backup.sqlite> <target.sqlite>');
  process.exit(2);
}
try {
  const { previous, users, version } = restoreBackup(source, target);
  console.log(`Restored schema v${version} with ${users} user(s).${previous ? ` Previous file: ${previous}` : ''}`);
} catch (error) {
  console.error(`Restore failed: ${(error as Error).message}`);
  process.exit(1);
}
