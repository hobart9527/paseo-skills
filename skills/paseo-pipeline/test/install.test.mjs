import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const install = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'install.sh');

test('install.sh writes PIPELINE_HOME, links paseo-tier2 schema, and self-tests the 2 hard hooks', (context) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'install-'));
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [{ hooks: [{ command: `node ${path.dirname(install)}/hooks/tool-guard-hook.mjs` }] }],
      PostToolUse: [{ hooks: [{ command: `node ${path.dirname(install)}/hooks/tool-output-hook.mjs` }] }],
    },
  }));
  const first = spawnSync('bash', [install], { env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  assert.match(fs.readFileSync(path.join(home, '.zshenv'), 'utf8'), /export PIPELINE_HOME=/);
  const dataHome = path.join(home, '.local', 'share');
  const schema = path.join(dataHome, 'openspec', 'schemas', 'paseo-tier2');
  assert.equal(fs.readlinkSync(schema), path.join(path.dirname(install), 'openspec-schema-tier2'));

  const wrongSchema = fs.readFileSync(path.join(schema, 'schema.yaml'), 'utf8') + '\n';
  fs.rmSync(schema);
  fs.mkdirSync(schema, { recursive: true });
  fs.writeFileSync(path.join(schema, 'schema.yaml'), wrongSchema);
  assert.equal(spawnSync('bash', [install], { env: { ...env, XDG_DATA_HOME: dataHome }, encoding: 'utf8' }).status, 1);

  fs.rmSync(schema, { recursive: true, force: true });
  fs.symlinkSync(path.resolve(path.dirname(install), 'openspec-schema-tier2'), schema);
  const before = fs.statSync(path.join(home, '.zshenv')).mtimeMs;
  assert.equal(spawnSync('bash', [install], { env, encoding: 'utf8' }).status, 0);
  assert.equal(fs.statSync(path.join(home, '.zshenv')).mtimeMs, before);
  const cli = path.join(home, 'paseo');
  env.PATH = `${home}:${env.PATH}`;
  env.PASEO_HOME = path.join(home, '.paseo');
  delete env.PIPELINE_PLUGIN_BYPASS;
  fs.writeFileSync(cli, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const degraded = spawnSync('bash', [install, '--check'], { env, encoding: 'utf8' });
  assert.notEqual(degraded.status, 0);
  assert.match(degraded.stderr, /DEGRADED/);
  const plugin = { id: 'paseo-pipeline-control', enabled: true, status: 'running', path: path.join(path.dirname(install), 'plugin') };
  fs.writeFileSync(cli, `#!/bin/sh\nprintf '%s' '${JSON.stringify([plugin])}'\n`);
  const telFile = path.join(home, 'install-metrics.jsonl');
  const check = spawnSync('bash', [install, '--check'], { env: { ...env, PIPELINE_TELEMETRY_FILE: telFile }, encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(fs.existsSync(telFile), false, 'install.sh --check selftest must not emit telemetry events');

  fs.writeFileSync(path.join(home, '.claude/settings.json'), '{}');
  assert.equal(spawnSync('bash', [install, '--check'], { env, encoding: 'utf8' }).status, 1);
});
