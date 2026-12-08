import test from 'node:test';
import assert from 'node:assert/strict';
import { templatePath, endpointKey, inScope, normalizeDomain, probeVerdict, passiveVerdict, graphMetrics, redactHeaders, carriesSession, toHar } from '../ext/lib/model.js';

test('path templating collapses ids', () => {
  assert.equal(templatePath('/api/orders/8812/items'), '/api/orders/:id/items');
  assert.equal(templatePath('/u/3f2b6c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f'), '/u/:uuid');
  assert.equal(templatePath('/c/9f86d081884c7d659a2feaa0c55ad015'), '/c/:hash');
  assert.equal(templatePath('/r/2026-12-08'), '/r/:date');
  assert.equal(templatePath('/user/a%40b.com'), '/user/:email');
  assert.equal(templatePath('/products/shoes'), '/products/shoes');
  assert.equal(endpointKey('GET', 'https://a.x.com/p/12?q=1'), 'GET a.x.com/p/:id');
});

test('scope and domain input', () => {
  assert.ok(inScope('https://api.example.com/x', 'example.com'));
  assert.ok(inScope('https://example.com/', 'example.com'));
  assert.ok(!inScope('https://notexample.com/', 'example.com'));
  assert.equal(normalizeDomain(' https://www.Example.com/path '), 'example.com');
  assert.equal(normalizeDomain('localhost'), 'localhost');
  assert.equal(normalizeDomain(''), '');
});

const r = (status, hash = 'h', len = 100) => ({ status, hash, len });
test('probe verdicts', () => {
  assert.equal(probeVerdict(r(200), r(200), r(401), true).verdict, 'enforced');
  assert.equal(probeVerdict(r(200), r(200), r('redirect'), true).verdict, 'enforced');
  assert.equal(probeVerdict(r(200, 'a'), r(200, 'a'), r(200, 'a'), true).verdict, 'open');
  assert.equal(probeVerdict(r(200, 'a'), r(200, 'a'), r(200, 'b'), true).verdict, 'varies');
  assert.equal(probeVerdict(r(200, 'a', 1000), r(200, 'c', 1000), r(200, 'b', 1010), true).verdict, 'open');
  assert.equal(probeVerdict(r(200, 'a', 1000), r(200, 'c', 1000), r(200, 'b', 300), true).verdict, 'varies');
  assert.equal(probeVerdict(r(401), r(401), r(401), false).verdict, 'enforced');
  assert.equal(probeVerdict(r(200), r(200), r('error'), true).verdict, 'unknown');
});

test('passive verdicts', () => {
  assert.equal(passiveVerdict({ auth: { okWithout: 1 }, statuses: {} }).verdict, 'open');
  assert.equal(passiveVerdict({ auth: { denied: 1 }, statuses: { 401: 1 } }).verdict, 'enforced');
  assert.equal(passiveVerdict({ auth: { withSession: 3 }, statuses: { 200: 3 } }).verdict, 'unknown');
});

test('density and hubs', () => {
  const m = graphMetrics(['a', 'b', 'c'], [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }, { from: 'b', to: 'x' }]);
  assert.equal(m.edges, 2);
  assert.equal(m.density, 2 / 6);
  assert.equal(m.hubs[0].key, 'a');
});

test('credential headers without an x- prefix still count as a session', () => {
  for (const name of ['auth-token', 'api-key', 'apikey', 'session-id', 'access-token', 'X-JWT', 'Authorization', 'Cookie'])
    assert.ok(carriesSession([{ name, value: 'v' }]), name);
  for (const name of ['accept', 'x-requested-with', 'content-type', 'sec-fetch-mode'])
    assert.ok(!carriesSession([{ name, value: 'v' }]), name);
});

test('HAR export redacts', () => {
  const har = toHar([{ ts: 0, url: 'https://a.com/x?q=1', method: 'GET', status: 200, key: 'GET a.com/x', type: 'xmlhttprequest', tabId: 1,
    reqHeaders: [{ name: 'Authorization', value: 'Bearer abc' }], resHeaders: [{ name: 'Content-Type', value: 'application/json' }] }], true);
  const e = har.log.entries[0];
  assert.equal(e.request.headers[0].value, '<redacted>');
  assert.equal(e.request.queryString[0].name, 'q');
  assert.equal(e.response.content.mimeType, 'application/json');
});

test('redaction keeps names, hides values', () => {
  const h = redactHeaders([{ name: 'Cookie', value: 'sid=1' }, { name: 'Accept', value: '*/*' }, { name: 'X-Auth-Token', value: 't' }]);
  assert.deepEqual(h.map((x) => x.value), ['<redacted>', '*/*', '<redacted>']);
});

import { parseDomains, mergeConfig, detectSensitive, localDecision } from '../ext/lib/model.js';

test('domain lists and scope', () => {
  assert.deepEqual(parseDomains('a.com, https://www.b.com/x\nc.com a.com'), ['a.com', 'b.com', 'c.com']);
  assert.ok(inScope('https://api.b.com/', ['a.com', 'b.com']));
  assert.ok(!inScope('https://evil.com/', ['a.com', 'b.com']));
});

test('admin policy overrides and locks local settings', () => {
  const c = mergeConfig({ allowedDomains: ['corp.com'], autoRecord: true }, { domains: ['mine.com'], decisionsUrl: 'https://d' });
  assert.deepEqual(c.domains, ['corp.com']);
  assert.equal(c.autoRecord, true);
  assert.equal(c.decisionsUrl, 'https://d');
  assert.deepEqual(c.locked.sort(), ['autoRecord', 'domains']);
  assert.deepEqual(mergeConfig({}, {}).locked, []);
});

test('local detector finds valuable data and ignores harmless data', () => {
  assert.ok(localDecision('{"card":"4242 4242 4242 4242"}').valuable);
  assert.ok(!localDecision('{"id":"1234567812345678"}').valuable, 'non-Luhn digits are not a card');
  assert.ok(localDecision('{"user":"a@b.com","phone":"+91 9876543210"}').valuable, 'two kinds of PII');
  assert.ok(!localDecision('{"email":"a@b.com"}').valuable, 'one email alone is not enough');
  assert.ok(localDecision('{"password":"hunter2"}').valuable);
  assert.ok(localDecision('aadhaar: 2345 6789 0123').valuable);
  assert.ok(localDecision('{"pan":"ABCPE1234F"}').valuable);
  assert.ok(!localDecision('{"products":{"101":"Brass lamp"}}').valuable);
  assert.ok(!JSON.stringify(localDecision('{"card":"4242424242424242"}')).includes('4242'), 'reason never echoes values');
  assert.deepEqual(Object.keys(detectSensitive('Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N')), ['token or key']);
});
