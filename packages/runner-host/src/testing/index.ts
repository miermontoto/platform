// barrel de @platform/runner-host/testing: el host falso en memoria (ver types.ts: lo que hace y lo que no) y la
// conformidad de un host de verdad (conformance.ts).
export { createFakeHost } from './fake-host.js';
export { FAKE_CLAUDE_HELP_FLAGS, runConformance, type ConformanceCase, type ConformanceDaemon, type ConformanceDriver, type ConformanceOptions, type ConformanceReport, type ConformanceUser } from './conformance.js';
export type * from './types.js';
