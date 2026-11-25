// HTTP access to the ecoNET-300 controller, shared by the server and scripts/capture.js.

const http = require('http');

function createDevice({ host, user, pass, timeoutMs = 30000 }) {
  const auth = Buffer.from(`${user}:${pass}`).toString('base64');

  // Resolves with { status, body } without judging the answer; capture.js records everything.
  function request(endpoint) {
    return new Promise((resolve, reject) => {
      const req = http.get({
        host,
        path: `/econet/${endpoint}`,
        headers: { Authorization: `Basic ${auth}` },
        timeout: timeoutMs,
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('timeout', () => req.destroy(new Error(`${endpoint}: device did not answer within ${timeoutMs / 1000} s`)));
      req.on('error', reject);
    });
  }

  // Resolves with the parsed JSON of a 200 answer, rejects otherwise.
  async function fetchJson(endpoint) {
    const { status, body } = await request(endpoint);
    if (status === 401) throw new Error('Device rejected the login (401). Check ECONET_USER / ECONET_PASS.');
    if (status !== 200) throw new Error(`${endpoint}: HTTP ${status}`);
    let json;
    try { json = JSON.parse(body); } catch { throw new Error(`${endpoint}: invalid JSON`); }
    if (json && json.error) throw new Error(`${endpoint}: ${json.error}`);
    return json;
  }

  return { request, fetchJson };
}

module.exports = { createDevice };
