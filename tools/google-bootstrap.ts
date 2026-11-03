import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { GoogleDriveAdapter, GoogleDriveError, googleCredentialsFromEnv } from '../server/google.js';

/**
 * Read-only provisioning check: npx tsx tools/google-bootstrap.ts
 *
 * First enable Drive API, configure an exact OAuth redirect URI and obtain an
 * offline refresh token as the My Drive owner via a trusted OAuth client using
 * state and PKCE. Use drive.file, and select the admin's folder through Google
 * Picker under the same OAuth app. An existing folder ID alone does not grant
 * drive.file access. Never fall back silently to the full drive scope.
 *
 * This command does not perform consent, create files, or print credentials,
 * account details or capability URLs. It cannot prove browser CORS. After this
 * passes, an operator must explicitly approve a browser/live upload gate from
 * APP_ORIGIN (308/Range/status query/final response) before production rollout.
 * Service accounts cannot satisfy personal My Drive ownership/quota simply by
 * being granted Editor access; the adapter rejects that configuration.
 */
export async function checkGoogleProvisioning(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const folderId = env.DRIVE_FOLDER_ID;
  if (!folderId) throw new GoogleDriveError('INVALID_FOLDER');
  const adapter = new GoogleDriveAdapter(googleCredentialsFromEnv(env), { appOrigin: env.APP_ORIGIN });
  await adapter.checkFolderAccess(folderId);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await checkGoogleProvisioning();
    process.stdout.write('Drive folder ownership and write-access check passed; browser/live gate still required.\n');
  } catch (error) {
    const code = error instanceof GoogleDriveError ? error.code : 'DRIVE_UNAVAILABLE';
    process.stderr.write(`Google provisioning failed: ${code}\n`);
    process.exitCode = 1;
  }
}
