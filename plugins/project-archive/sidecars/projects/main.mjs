import { readFileSync } from 'node:fs';
import { SidecarApp } from 'sidecar_sdk';
import catalog from '../../catalog.cjs';

const app = new SidecarApp();
app.page('/', () => readFileSync(new URL('./index.html', import.meta.url), 'utf8'));
app.api('/api/projects', () => catalog.list(), 'GET');
await app.run();
