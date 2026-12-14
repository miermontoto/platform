// la redacción de la telemetría: un segmento con pinta de token se tapa aunque lo declare un parámetro con nombre
// inocente (el `:id` del consent pendiente de oauth-as), los parámetros sensibles por nombre siempre, y la query de una
// url del rum (`request` incluido: la pantalla de consent lo lleva).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Hono, type Context } from 'hono';
import { loggablePath } from '../src/http-telemetry.js';
import { REDACTED, redactUrl } from '../src/redact.js';

// el id de un consent pendiente de oauth-as: 32 bytes en base64url.
const CONSENT_ID_BYTES = 32;

test('loggablePath: tapa el token de un :id y los parámetros sensibles; deja ids cortos y uuid', async () => {
  const echo = (c: Context) => c.text(loggablePath(c));
  const app = new Hono().get('/oauth/authorize/requests/:id', echo).get('/api/items/:id', echo).get('/share/:token', echo);
  app.notFound(echo);
  const logged = async (path: string) => (await app.request(path)).text();
  const consent = randomBytes(CONSENT_ID_BYTES).toString('base64url');
  const uuid = randomUUID();
  assert.equal(await logged(`/oauth/authorize/requests/${consent}`), `/oauth/authorize/requests/${REDACTED}`);
  assert.equal(await logged('/api/items/42'), '/api/items/42');
  assert.equal(await logged(`/api/items/${uuid}`), `/api/items/${uuid}`);
  assert.equal(await logged('/share/abc'), `/share/${REDACTED}`, 'por su nombre, aunque sea corto');
  assert.equal(await logged(`/sin/ruta/${consent}`), `/sin/ruta/${REDACTED}`);
});

test('redactUrl: tapa request, code y los demás valores sensibles de la query, segmentos con pinta de token y el fragmento', () => {
  const consent = randomBytes(CONSENT_ID_BYTES).toString('base64url');
  const out = new URL(redactUrl(`https://app.test/oauth/consent?request=${consent}&code=oac_1&tab=2#access_token=x`)!);
  assert.equal(out.searchParams.get('request'), REDACTED);
  assert.equal(out.searchParams.get('code'), REDACTED);
  assert.equal(out.searchParams.get('tab'), '2');
  assert.equal(out.hash, '');
  assert.equal(redactUrl(`https://app.test/s/${consent}`), `https://app.test/s/${REDACTED}`);
  assert.equal(redactUrl('no es una url'), undefined);
});
