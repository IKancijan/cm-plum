// HTTP access to the ecoNET-300 controller. Used by server.js only.
//
// The controller is fragile: requests to endpoints the dashboard doesn't normally use (the rm*
// family, regParamsData) brought the heat pump to a complete stop. So only the endpoints below can
// be requested, and anything else is refused before a connection is opened. Don't add to this
// list without checking the endpoint on the controller first.

const http = require('http');

const ALLOWED_ENDPOINTS = Object.freeze([
  'regParams',  // live readings, polled every 5 s
  'sysParams',  // device info and alarms, polled every 60 s
  'editParams', // settings and unnamed live values, polled every 15 s
  'newParam',   // writes one setting; only from POST /api/param after the range/step checks
]);

function endpointName(endpoint) {
  return String(endpoint).split('?')[0];
}

function assertAllowed(endpoint) {
  const name = endpointName(endpoint);
  if (!ALLOWED_ENDPOINTS.includes(name)) {
    throw new Error(`Refusing to call controller endpoint "${name}": only ${ALLOWED_ENDPOINTS.join(', ')} are allowed.`);
  }
}

function createDevice({ host, port = 80, user, pass, timeoutMs = 30000 }) {
  const auth = Buffer.from(`${user}:${pass}`).toString('base64');

  // Resolves with the parsed JSON of a 200 answer, rejects otherwise.
  function fetchJson(endpoint) {
    try {
      assertAllowed(endpoint);
    } catch (e) {
      return Promise.reject(e);
    }
    return new Promise((resolve, reject) => {
      const req = http.get({
        host,
        port,
        path: `/econet/${endpoint}`,
        headers: { Authorization: `Basic ${auth}` },
        timeout: timeoutMs,
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode === 401) return reject(new Error('Device rejected the login (401). Check ECONET_USER / ECONET_PASS.'));
          if (res.statusCode !== 200) return reject(new Error(`${endpoint}: HTTP ${res.statusCode}`));
          let json;
          try { json = JSON.parse(body); } catch { return reject(new Error(`${endpoint}: invalid JSON`)); }
          if (json && json.error) return reject(new Error(`${endpoint}: ${json.error}`));
          resolve(json);
        });
      });
      req.on('timeout', () => req.destroy(new Error(`${endpoint}: device did not answer within ${timeoutMs / 1000} s`)));
      req.on('error', reject);
    });
  }

  return { fetchJson };
}

module.exports = { createDevice, ALLOWED_ENDPOINTS, assertAllowed };
