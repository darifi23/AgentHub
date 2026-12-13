import http from 'node:http';
import { createApp } from './app.js';
import { attachRealtime } from './lib/realtime.js';
import { assertEncryptionConfigured } from './lib/crypto.js';
import { assertJwtConfigured } from './middleware/auth.js';
import { startWorkflowScheduler } from './lib/workflows.js';

// Phase 2: in production, refuse to start without a valid ENCRYPTION_KEY
// rather than failing on the first provider connect.
try { assertEncryptionConfigured(); assertJwtConfigured(); } catch (err) { console.error(err.message); process.exit(1); }

const app = createApp();
const server = http.createServer(app);
// Phase 4: Socket.IO authenticated org rooms emit real agent:status
// transitions (chat/playground/archive/restore/create) and an
// office:snapshot resync on every (re)connect. No fake activity.
attachRealtime(server);
// Phase 7: in-process workflow scheduler (scheduled triggers +
// approval timeouts). Schedules fire only while the server runs.
startWorkflowScheduler({});
const port = Number(process.env.PORT || 4000);
server.listen(port, () => console.log(`AgentHub API listening on http://localhost:${port}`));
