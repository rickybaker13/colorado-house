// Practice run: the site's payment code against Square's test system ("sandbox").
//   npm install
//   npm run practice:square
// It asks for your Square SANDBOX access token. No real cards or money, and it
// never touches the live database or Telegram. The token isn't saved or printed.
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { inspect } from 'node:util';
import { square } from '../tests/fake-services';

function askHidden(question: string): Promise<string> {
  process.stdout.write(question);
  const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_c, _e, done) => done() }), terminal: process.stdin.isTTY });
  return new Promise((resolve) => {
    let answer = '';
    rl.on('SIGINT', () => process.exit(130));
    rl.on('close', () => resolve(answer));
    rl.question('', (text) => {
      answer = text.trim();
      rl.close();
      process.stdout.write('\n');
    });
  });
}

async function main() {
  const token = await askHidden('Paste your Square SANDBOX access token and press Enter (nothing will show): ');
  if (!token) throw new Error('No token entered.');

  delete process.env.SQUARE_ENVIRONMENT; // anything but "production" means sandbox
  process.env.SQUARE_ACCESS_TOKEN = token;
  square.sandbox = true;

  // Loaded only now, because the Square client reads the token as it loads.
  const { squareClient } = await import('../lib/payments/square');
  const location = await squareClient.locations.list().then(({ locations }) => locations?.find((l) => l.status === 'ACTIVE' && l.currency === 'USD')).catch(
    (err: { statusCode?: number }) => {
      throw new Error(err.statusCode === 401
        ? "Square didn't accept that token. In Square's developer dashboard, switch the app to Sandbox and copy the access token shown there."
        : `Couldn't reach Square's test system (${err.statusCode ?? 'no answer'}). Try again in a few minutes.`);
    },
  );
  if (!location?.id) throw new Error('This Square test account has no active US dollar location.');
  process.env.SQUARE_LOCATION_ID = location.id;

  // Keep the site's own error logs out of the way; show them only for a failure.
  const show = console.log;
  let logs: string[] = [];
  const keep = (...parts: unknown[]) => void logs.push(parts.map((p) => (p instanceof Error ? p.message : typeof p === 'string' ? p : inspect(p))).join(' '));
  console.error = console.warn = console.log = keep;

  show("\nRunning against Square's test system. This takes a minute or two.\n");
  let failed = 0;
  const { practice } = await import('../tests/practice-cases');
  await practice((name, error) => {
    show(`${error ? 'FAIL' : 'PASS'}  ${name}`);
    if (error) {
      failed++;
      const details = [error instanceof Error ? error.message : String(error), ...logs].join('\n').replaceAll(token, '[token]');
      show(details.replace(/^/gm, '        '));
    }
    logs = [];
  }, 10_000);
  show(failed ? `\n${failed} failed. Copy everything from "Running against" down and send it to Claude.` : '\nAll passed.');
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  process.stdout.write(`\n${err.message}\n`);
  process.exitCode = 1;
});
