import { strict as assert } from 'node:assert';
import test from 'node:test';
import { checkRelease } from '../scripts/check-release.mjs';

const main = 'refs/heads/main';
const selected = '2.0.0';
const available = async () => Response.json({ versions: { '1.0.0': {} } });

test('checks the release ref and an explicit stable version', async () => {
  for (const ref of ['refs/heads/topic', 'refs/tags/other', 'refs/tags/v2.1.0']) {
    await assert.rejects(checkRelease(ref, selected, available), /[Pp]ublish/);
  }
  for (const version of ['', 'v2.0.0', '2.0.0-rc.0', '02.0.0', '2.0.0\nextra']) {
    await assert.rejects(checkRelease(main, version, available), /explicit stable/);
  }
  await checkRelease(main, selected, available);
  await assert.rejects(checkRelease('refs/tags/v2.0.0', selected, available), /main/);
  await assert.rejects(checkRelease(main, '1.1.0', available), /2.0.0/);
});

test('refuses an existing main or platform version and fails closed on unavailable or malformed metadata', async () => {
  for (const occupied of [selected, selected + '-linux-x64', selected + '-win32-arm64']) {
    await assert.rejects(checkRelease(main, selected, async () => Response.json({ versions: { [occupied]: {} } })), /already exists/);
  }
  for (const status of [401, 404, 429, 503]) {
    await assert.rejects(checkRelease(main, selected, async () => new Response(null, { status })), /lookup failed/);
  }
  await assert.rejects(checkRelease(main, selected, async () => Response.json({})), /metadata/);
});
