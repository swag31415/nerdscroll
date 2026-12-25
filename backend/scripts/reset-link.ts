// For an owner who is locked out. Prints a one-time link to set a new password:
//   bun run scripts/reset-link.ts admin@example.com
import { createResetLinkByEmail } from '../src/services/account';

const email = Bun.argv[2];
if (!email) {
  console.error('Usage: bun run scripts/reset-link.ts <email>');
  process.exit(2);
}
try {
  const { path, expiresAt } = createResetLinkByEmail(email);
  console.log(`Open this on your NerdScroll address before ${expiresAt}:\n${path}`);
  process.exit(0);
} catch (error) {
  console.error(`Could not make a link: ${(error as Error).message}`);
  process.exit(1);
}
