import readline from 'node:readline';
import { GameBridge } from './game-bridge.js';

// Standard input is a private pipe inherited from the launcher. The token is
// deliberately not passed in command-line arguments or environment variables.
console.log = (...args) => console.error(...args);
let bridge;
let chain = Promise.resolve();
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function reply(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }
lines.on('line', line => {
  chain = chain.then(async () => {
    let request;
    try {
      if (line.length > 8192) throw new Error('Request too large');
      request = JSON.parse(line);
      if (request.action === 'init' && !bridge) {
        bridge = new GameBridge({ apiUrl: request.apiUrl, token: request.token });
        reply({ id: request.id, ok: true });
      } else if (!bridge) throw new Error('Bridge is not initialized');
      else if (request.action === 'world') {
        await bridge.setWorld(request.world || null);
        reply({ id: request.id, ok: true });
      } else if (request.action === 'refresh') {
        reply({ id: request.id, ok: true, servers: await bridge.refresh() });
      } else throw new Error('Unknown action');
    } catch (error) { reply({ id: request?.id, ok: false,
      error: error instanceof SyntaxError ? 'Invalid JSON' : error.message }); }
  });
});
lines.on('close', () => { void chain.then(() => bridge?.close()); });
