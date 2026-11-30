import test from 'node:test';
import assert from 'node:assert/strict';
import { ORCA_AGENT_COMMANDS, orcaProcessesBusy } from '../aionui.mjs';

test('Orca busy detection counts Claude/Codex descendants but not an idle orcad', () => {
  const cli = { pid: '10', ppid: '1', args: '/opt/orca/runtimes/node-hash/bin/node /opt/orca/orcad/out/cli/index.js serve --bind 127.0.0.1' };
  const server = { pid: '11', ppid: '10', args: '/opt/orca/runtimes/node-hash/bin/node /opt/orca/orcad/orcad-server.js --bind 127.0.0.1' };
  const daemon = { pid: '12', ppid: '11', args: '/opt/orca/runtimes/node-hash/bin/node /opt/orca/orcad/daemon-entry.js --socket /tmp/orca.sock' };
  assert.equal(orcaProcessesBusy([cli, server, daemon]), false);
  assert.equal(orcaProcessesBusy([cli, server, daemon, { pid: '13', ppid: '12', args: 'claude --resume abc' }]), true);
  assert.equal(orcaProcessesBusy([cli, server, daemon, { pid: '13', ppid: '12', args: 'codex --json' }]), true);
  assert.equal(orcaProcessesBusy([cli, server, daemon, { pid: '13', ppid: '12', args: 'node worker.js' }, { pid: '14', ppid: '13', args: 'codex' }]), true);
  assert.equal(orcaProcessesBusy([cli, server, daemon, { pid: '13', ppid: '1', args: 'codex' }]), false);
  // A daemon adopted by PID 1 is still an Orca root; an unrelated node tree is not.
  const adopted = { pid: '20', ppid: '1', args: '/opt/orca/orcad/daemon-entry.js --socket /tmp/orca.sock' };
  assert.equal(orcaProcessesBusy([adopted, { pid: '21', ppid: '20', args: 'claude-code --resume abc' }]), true);
  assert.equal(orcaProcessesBusy([{ pid: '22', ppid: '1', args: 'sh -c /opt/orca/bin/orca-ide serve' }, { pid: '23', ppid: '22', args: 'codex' }]), true);
  assert.equal(orcaProcessesBusy([{ pid: '24', ppid: '1', args: '/opt/orca/runtimes/node-hash/bin/node /opt/orca/orcad/orcad.js --port 6768' }, { pid: '25', ppid: '24', args: 'gemini' }]), true);
  assert.equal(orcaProcessesBusy([{ pid: '30', ppid: '1', args: '/usr/bin/node unrelated-worker.js' }, { pid: '31', ppid: '30', args: 'claude' }]), false);
  assert.ok(ORCA_AGENT_COMMANDS.includes('codex'));
});
