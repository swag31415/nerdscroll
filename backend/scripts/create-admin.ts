// Creates the first admin on a new install. The address must be in ADMIN_EMAILS.
// The password is read from stdin so it stays out of the process list:
//   bun run scripts/create-admin.ts admin@example.com
import { createAdmin } from '../src/services/auth';
import { initializeSchema } from '../src/utils/db';

const email = Bun.argv[2];
if (!email) {
  console.error('Usage: bun run scripts/create-admin.ts <email>   (password on stdin)');
  process.exit(2);
}
if (process.stdin.isTTY) process.stderr.write('Password (visible while typing): ');
let password = '';
for await (const line of console) {
  password = line;
  break;
}
try {
  initializeSchema();
  await createAdmin(email, password);
  console.log('Admin created.');
  process.exit(0);
} catch (error) {
  console.error(`Could not create the admin: ${(error as Error).message}`);
  process.exit(1);
}
