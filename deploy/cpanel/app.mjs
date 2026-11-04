// Startup file for cPanel / LiteSpeed (CloudLinux Node.js Selector). See docs/deploy-cpanel.md.
// dist/server/main.js only calls main() when it is the process entry (argv[1]); under LiteSpeed the
// entry is the host's loader, so without this wrapper the app never listens and every request is a 503.
import { main } from './dist/server/main.js';

main().catch((error) => {
  process.stderr.write(`Startup failed: ${error?.message ?? error}\n`);
  process.exitCode = 1;
});
