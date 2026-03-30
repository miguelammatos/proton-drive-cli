import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import * as fs from 'fs-extra';
import * as crypto from 'crypto';
import * as readline from 'readline/promises';
import { SessionManager } from '../auth/session';
import { DriveApiClient } from '../api/drive';
import { handleError } from '../errors/handler';
import { SessionCredentials } from '../types/auth';

/**
 * Session sync format - base64 encoded JSON with optional encryption
 */
interface ExportedSession {
  version: 1;
  encrypted: boolean;
  data: string; // base64 encoded session JSON (or encrypted)
  iv?: string;  // IV for encryption
  salt?: string; // Salt for key derivation
  checksum: string; // SHA256 of original data for integrity
}

/**
 * Encrypt data with a passphrase using AES-256-GCM
 */
function encryptData(data: string, passphrase: string): { encrypted: string; iv: string; salt: string } {
  const salt = crypto.randomBytes(32);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const iv = crypto.randomBytes(16);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(data, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  const authTag = cipher.getAuthTag();

  // Append auth tag to encrypted data
  const combined = Buffer.concat([Buffer.from(encrypted, 'base64'), authTag]);

  return {
    encrypted: combined.toString('base64'),
    iv: iv.toString('base64'),
    salt: salt.toString('base64'),
  };
}

/**
 * Decrypt data with a passphrase
 */
function decryptData(encrypted: string, iv: string, salt: string, passphrase: string): string {
  const key = crypto.scryptSync(passphrase, Buffer.from(salt, 'base64'), 32);
  const combined = Buffer.from(encrypted, 'base64');

  // Extract auth tag (last 16 bytes)
  const authTag = combined.subarray(-16);
  const ciphertext = combined.subarray(0, -16);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(ciphertext);
  decrypted = Buffer.concat([decrypted, decipher.final()]);

  return decrypted.toString('utf8');
}

/**
 * Compute SHA256 checksum
 */
function computeChecksum(data: string): string {
  return crypto.createHash('sha256').update(data).digest('hex').substring(0, 16);
}

/**
 * Create readline interface for prompts
 */
async function prompt(question: string, hidden: boolean = false): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  if (hidden) {
    // For password input, we need to handle it differently
    process.stdout.write(question);
    const answer = await new Promise<string>((resolve) => {
      let input = '';
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding('utf8');

      const onData = (char: string) => {
        if (char === '\n' || char === '\r') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(input);
        } else if (char === '\u0003') {
          // Ctrl+C
          process.exit(1);
        } else if (char === '\u007F' || char === '\b') {
          // Backspace
          if (input.length > 0) {
            input = input.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else {
          input += char;
          process.stdout.write('*');
        }
      };

      process.stdin.on('data', onData);
    });
    rl.close();
    return answer;
  }

  const answer = await rl.question(question);
  rl.close();
  return answer;
}

/**
 * Create the sync-session command group
 */
export function createSyncSessionCommand(): Command {
  const command = new Command('session');

  command
    .description('Manage session synchronization between machines')
    .addCommand(createExportCommand())
    .addCommand(createImportCommand())
    .addCommand(createVerifyCommand());

  return command;
}

/**
 * Export session to portable format
 */
function createExportCommand(): Command {
  const command = new Command('export');

  command
    .description('Export session for transfer to another machine')
    .option('-e, --encrypt', 'Encrypt the exported session with a passphrase')
    .option('-o, --output <file>', 'Write to file instead of stdout')
    .option('-c, --compact', 'Output compact format (single line, for piping)')
    .action(async (options) => {
      try {
        const session = await SessionManager.loadSession();

        if (!session) {
          console.error(chalk.red('No session found. Please login first.'));
          process.exit(1);
        }

        // Serialize session
        const sessionJson = JSON.stringify(session);
        const checksum = computeChecksum(sessionJson);

        let exported: ExportedSession;

        if (options.encrypt) {
          // Prompt for passphrase
          const passphrase = await prompt('Enter passphrase for encryption: ', true);
          const confirm = await prompt('Confirm passphrase: ', true);

          if (passphrase !== confirm) {
            console.error(chalk.red('Passphrases do not match.'));
            process.exit(1);
          }

          if (passphrase.length < 8) {
            console.error(chalk.red('Passphrase must be at least 8 characters.'));
            process.exit(1);
          }

          const { encrypted, iv, salt } = encryptData(sessionJson, passphrase);

          exported = {
            version: 1,
            encrypted: true,
            data: encrypted,
            iv,
            salt,
            checksum,
          };

          console.error(chalk.green('✓ Session encrypted'));
        } else {
          exported = {
            version: 1,
            encrypted: false,
            data: Buffer.from(sessionJson).toString('base64'),
            checksum,
          };

          console.error(chalk.yellow('⚠ Session exported without encryption'));
          console.error(chalk.dim('  Use -e/--encrypt for secure transfer'));
        }

        const exportString = Buffer.from(JSON.stringify(exported)).toString('base64');

        if (options.output) {
          await fs.writeFile(options.output, exportString);
          console.error(chalk.green(`✓ Session exported to ${options.output}`));
        } else if (options.compact) {
          console.log(exportString);
        } else {
          console.error(chalk.cyan('\n─── Exported Session ───'));
          console.error(chalk.dim('Copy this entire string to the target machine:\n'));
          console.log(exportString);
          console.error(chalk.cyan('\n────────────────────────'));
          console.error(chalk.dim('\nOn target machine, run:'));
          console.error(chalk.bold('  proton-drive session import'));
        }

        process.exit(0);
      } catch (error) {
        handleError(error, process.env.DEBUG === 'true');
        process.exit(1);
      }
    });

  return command;
}

/**
 * Import session from another machine
 */
function createImportCommand(): Command {
  const command = new Command('import');

  command
    .description('Import session from another machine')
    .option('-i, --input <file>', 'Read from file instead of stdin')
    .option('-f, --force', 'Overwrite existing session without prompting')
    .action(async (options) => {
      try {
        let exportString: string;

        if (options.input) {
          // Read from file
          if (!await fs.pathExists(options.input)) {
            console.error(chalk.red(`File not found: ${options.input}`));
            process.exit(1);
          }
          exportString = (await fs.readFile(options.input, 'utf8')).trim();
        } else {
          // Read from stdin or prompt
          if (process.stdin.isTTY) {
            console.log(chalk.cyan('Paste the exported session string (then press Enter):'));
            exportString = await prompt('> ');
          } else {
            // Read from piped stdin
            exportString = await new Promise<string>((resolve) => {
              let data = '';
              process.stdin.setEncoding('utf8');
              process.stdin.on('data', (chunk) => data += chunk);
              process.stdin.on('end', () => resolve(data.trim()));
              process.stdin.resume();
            });
          }
        }

        if (!exportString) {
          console.error(chalk.red('No session data provided.'));
          process.exit(1);
        }

        // Parse exported session
        let exported: ExportedSession;
        try {
          exported = JSON.parse(Buffer.from(exportString, 'base64').toString('utf8'));
        } catch {
          console.error(chalk.red('Invalid session format. Make sure you copied the entire string.'));
          process.exit(1);
        }

        if (exported.version !== 1) {
          console.error(chalk.red(`Unsupported session format version: ${exported.version}`));
          process.exit(1);
        }

        // Decrypt if needed
        let sessionJson: string;
        if (exported.encrypted) {
          if (!exported.iv || !exported.salt) {
            console.error(chalk.red('Invalid encrypted session: missing IV or salt.'));
            process.exit(1);
          }

          const passphrase = await prompt('Enter passphrase: ', true);

          try {
            sessionJson = decryptData(exported.data, exported.iv, exported.salt, passphrase);
          } catch {
            console.error(chalk.red('Decryption failed. Wrong passphrase?'));
            process.exit(1);
          }
        } else {
          sessionJson = Buffer.from(exported.data, 'base64').toString('utf8');
        }

        // Verify checksum
        const checksum = computeChecksum(sessionJson);
        if (checksum !== exported.checksum) {
          console.error(chalk.red('Session data integrity check failed.'));
          process.exit(1);
        }

        // Parse session
        let session: SessionCredentials;
        try {
          session = JSON.parse(sessionJson);
        } catch {
          console.error(chalk.red('Invalid session data.'));
          process.exit(1);
        }

        // Check for existing session
        const existingSession = await SessionManager.loadSession();
        if (existingSession && !options.force) {
          const answer = await prompt('A session already exists. Overwrite? [y/N] ');
          if (answer.toLowerCase() !== 'y') {
            console.log(chalk.yellow('Import cancelled.'));
            process.exit(0);
          }
        }

        // Save session
        await SessionManager.saveSession(session);

        console.log(chalk.green('✓ Session imported successfully'));
        console.log(chalk.dim(`  User: ${session.username || 'unknown'}`));
        console.log(chalk.dim(`  Session ID: ${session.sessionId.substring(0, 20)}...`));

        // Suggest verification
        console.log(chalk.cyan('\nRun to verify:'));
        console.log(chalk.bold('  proton-drive session verify'));

        process.exit(0);
      } catch (error) {
        handleError(error, process.env.DEBUG === 'true');
        process.exit(1);
      }
    });

  return command;
}

/**
 * Verify imported session works
 */
function createVerifyCommand(): Command {
  const command = new Command('verify');

  command
    .description('Verify the current session is valid and can access Proton Drive')
    .action(async () => {
      try {
        const session = await SessionManager.loadSession();

        if (!session) {
          console.error(chalk.red('No session found.'));
          process.exit(1);
        }

        console.log(chalk.cyan('Verifying session...'));
        console.log(chalk.dim(`  User: ${session.username || 'unknown'}`));
        console.log(chalk.dim(`  Session ID: ${session.sessionId.substring(0, 20)}...`));

        const spinner = ora('Testing API access...').start();

        try {
          // Test API access by listing volumes
          const driveApi = new DriveApiClient();
          const volumes = await driveApi.listVolumes();

          spinner.succeed(chalk.green('Session is valid!'));
          console.log(chalk.dim(`  Found ${volumes.length} volume(s)`));

          // Show token age
          if (session.tokenRefreshedAt) {
            const age = Math.floor(Date.now() / 1000) - session.tokenRefreshedAt;
            const ageHours = Math.floor(age / 3600);
            const ageMinutes = Math.floor((age % 3600) / 60);
            console.log(chalk.dim(`  Token age: ${ageHours}h ${ageMinutes}m`));

            if (ageHours >= 20) {
              console.log(chalk.yellow('\n⚠ Token is getting old. It may need refresh soon.'));
              console.log(chalk.dim('  If you get "insufficient scope" errors, re-sync the session.'));
            }
          }

          console.log(chalk.green('\n✓ Ready for unattended operations!'));

          process.exit(0);
        } catch (error: any) {
          spinner.fail();

          if (error.code === 'INSUFFICIENT_SCOPE' || error.message?.includes('9101')) {
            console.error(chalk.red('\n✗ Session has insufficient scope (Drive access revoked)'));
            console.error(chalk.dim('  The session token was refreshed and lost Drive permissions.'));
            console.error(chalk.cyan('\nTo fix: Re-sync session from a machine with valid login'));
          } else if (error.message?.includes('401')) {
            console.error(chalk.red('\n✗ Session is expired or invalid'));
            console.error(chalk.cyan('\nTo fix: Login again and re-sync the session'));
          } else {
            throw error;
          }

          process.exit(1);
        }
      } catch (error) {
        handleError(error, process.env.DEBUG === 'true');
        process.exit(1);
      }
    });

  return command;
}
