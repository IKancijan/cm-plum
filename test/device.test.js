// The controller stopped the heat pump when it was sent requests outside the endpoints the
// dashboard normally polls. These tests keep every controller request inside that list.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { createDevice, ALLOWED_ENDPOINTS } = require('../lib/device');

const ROOT = path.join(__dirname, '..');

test('the allowed list is exactly what the dashboard polls, plus newParam for writes', () => {
  assert.deepEqual([...ALLOWED_ENDPOINTS].sort(), ['editParams', 'newParam', 'regParams', 'sysParams']);
});

test('any other endpoint is refused before a connection is opened', async () => {
  let connections = 0;
  const server = net.createServer((s) => { connections++; s.destroy(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const device = createDevice({ host: '127.0.0.1', port, user: 'u', pass: 'p', timeoutMs: 1000 });
  for (const ep of ['regParamsData', 'rmParamsNames', 'rmCurrentDataParams?uid=x&lang=en', 'rmStructure', '../regParams', 'regParams/../rmLangs']) {
    await assert.rejects(device.fetchJson(ep), /Refusing to call controller endpoint/, ep);
  }
  await new Promise((r) => server.close(r));
  assert.equal(connections, 0);
});

test('no code outside lib/device.js names a controller endpoint that is not allowed', () => {
  const files = ['server.js', ...['scripts', 'lib', 'public'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`))]
    .filter((f) => f !== 'lib/device.js');
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const named = [...src.matchAll(/\b(rm[A-Z]\w+|regParamsData)\b/g)].map((m) => m[1]);
    assert.deepEqual(named, [], `${f} names ${named.join(', ')}`);
    for (const m of src.matchAll(/fetchDevice\(\s*[`'"]([A-Za-z]+)/g)) assert.ok(ALLOWED_ENDPOINTS.includes(m[1]), `${f} calls ${m[1]}`);
  }
});

test('scripts never talk to the controller', () => {
  for (const f of fs.readdirSync(path.join(ROOT, 'scripts'))) {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
    assert.ok(!/require\(['"]\.\.\/lib\/device['"]\)/.test(src), `scripts/${f} loads lib/device.js`);
    assert.ok(!/ECONET_HOST|\/econet\//.test(src), `scripts/${f} addresses the controller`);
  }
});
