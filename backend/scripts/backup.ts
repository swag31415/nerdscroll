// Writes a verified snapshot now. Safe while the app is running.
//   bun run scripts/backup.ts <directory>     (defaults to BACKUP_DIR)
import { env } from '../src/config';
import { createBackup } from '../src/services/backup';
import { db } from '../src/utils/db';

const directory = Bun.argv[2] || env.backupDir;
if (!directory) {
  console.error('Pass a directory or set BACKUP_DIR');
  process.exit(2);
}
const { path, pruned } = createBackup(db, directory, env.backupKeep);
console.log(`Backup written and verified: ${path} (${pruned.length} old removed)`);
