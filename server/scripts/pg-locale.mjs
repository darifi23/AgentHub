// embedded-postgres forces --lc-messages=en_US.UTF-8, which fails on
// minimal Linux images without that locale (initdb: invalid locale name).
// When en_US.UTF-8 is missing but C.utf8 exists, override via initdbFlags
// (appended after the library's own flags, so they win). No-op elsewhere.
import { execFileSync } from 'node:child_process';

export function embeddedPgInitdbFlags() {
  try {
    const locales = execFileSync('locale', ['-a'], { encoding: 'utf8' })
      .toLowerCase().replace(/-/g, '');
    if (!locales.includes('en_us.utf8') && locales.includes('c.utf8')) {
      return ['--lc-messages=C.utf8', '--locale=C.utf8'];
    }
  } catch { /* locale command unavailable — use library defaults */ }
  return [];
}
