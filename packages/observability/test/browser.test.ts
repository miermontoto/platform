// la configuración del init del rum (rumInitConfiguration), sin navegador: storage cookie es la de siempre, memory
// solo añade lo que deja la sesión en memoria sin id anónimo, y none o un valor desconocido no arrancan (null).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BROWSER_STORAGE, rumInitConfiguration, type BrowserStorage } from '../src/browser/index.js';
import { RUM_PROXY_PATH } from '../src/wire.js';

const API = 'https://api.app.test';
const isApi = (url: string) => url.startsWith(API);
const OPTIONS = { service: 'app-web', version: '1.2.3' };

// el init de antes de storage, tal cual
const BEFORE = {
  applicationId: 'app-web',
  clientToken: 'proxy',
  proxy: `${API}${RUM_PROXY_PATH}`,
  service: 'app-web',
  env: 'production',
  version: '1.2.3',
  sessionSampleRate: 100,
  sessionReplaySampleRate: 0,
  trackViewsManually: true,
  trackResources: true,
  trackLongTasks: true,
  trackUserInteractions: true,
  enablePrivacyForActionName: true,
  defaultPrivacyLevel: 'mask-user-input',
  allowedTracingUrls: [{ match: isApi, propagatorTypes: ['tracecontext'] }],
  traceSampleRate: 100,
  excludedActivityUrls: [/\/_app\//],
};

test('storage cookie, o sin storage: el init de siempre, con la persistencia y el id anónimo por defecto del sdk', () => {
  assert.deepEqual(rumInitConfiguration(OPTIONS, API, isApi), BEFORE);
  assert.deepEqual(rumInitConfiguration({ ...OPTIONS, storage: BROWSER_STORAGE.cookie }, API, isApi), BEFORE);
  assert.deepEqual(rumInitConfiguration({ ...OPTIONS, env: 'staging' }, API, isApi), { ...BEFORE, env: 'staging' });
});

test('storage memory: la sesión en memoria y sin id anónimo; lo demás igual', () => {
  const memory = rumInitConfiguration({ ...OPTIONS, storage: BROWSER_STORAGE.memory }, API, isApi);
  assert.deepEqual(memory, { ...BEFORE, sessionPersistence: 'memory', trackAnonymousUser: false });
});

test('storage none, o un valor que no es ninguno de los tres: falla cerrado, sin init (null)', () => {
  for (const storage of [BROWSER_STORAGE.none, 'Memory', 'localStorage', 'constructor', '__proto__', '' as string]) {
    assert.equal(rumInitConfiguration({ ...OPTIONS, storage: storage as BrowserStorage }, API, isApi), null, storage);
  }
});
