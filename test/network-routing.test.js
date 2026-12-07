import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { once } from 'node:events';
import { startJoin } from '../src/join-agent.js';

const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};

test('ICE wins while a published TCP route is stuck waiting for READY', { timeout: 10000 }, async () => {
  let directClosed = false;
  let relayConnections = 0;
  const sockets = new Set();
  const remember = socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  };
  const direct = net.createServer(socket => {
    remember(socket);
    socket.on('data', () => {});
    socket.once('close', () => { directClosed = true; });
  });
  const game = net.createServer(socket => { remember(socket); socket.pipe(socket); });
  const relay = net.createServer(socket => { relayConnections++; remember(socket); socket.destroy(); });
  const directPort = await listen(direct);
  const gamePort = await listen(game);
  const relayPort = await listen(relay);
  const api = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/servers') res.end(JSON.stringify({ servers: [{
      owner: 'host', owner_id: 1, direct_ticketed: true, p2p: { version: 1, route_commit: 1, host_id: 'a'.repeat(32) },
      direct: { address: '127.0.0.1', port: directPort },
      relay: { address: '127.0.0.1', port: relayPort }
    }] }));
    else if (req.url.endsWith('/join-ticket')) res.end(JSON.stringify({ ticket: 'test-ticket' }));
    else { res.statusCode = 404; res.end('{}'); }
  });
  const apiPort = await listen(api);
  let bridge, player;
  try {
    bridge = await startJoin({ apiUrl: 'http://127.0.0.1:' + apiPort, token: 'b'.repeat(64), owner: 'host',
      localPort: 0, p2pConnect: async () => {
        const stream = net.connect(gamePort, '127.0.0.1');
        remember(stream);
        await once(stream, 'connect');
        return { stream, close: () => stream.destroy() };
      } });
    player = net.connect(bridge.address().port, '127.0.0.1');
    remember(player);
    await once(player, 'connect');
    const payload = Buffer.from([0xfe, 1, 2, 3]);
    const received = once(player, 'data');
    player.write(payload);
    assert.deepEqual((await received)[0], payload);
    assert.equal(relayConnections, 0);
    for (let i = 0; i < 100 && !directClosed; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(directClosed, true);
  } finally {
    for (const socket of sockets) socket.destroy();
    if (bridge) bridge.stop();
    for (const server of [api, direct, game, relay]) { server.closeAllConnections?.(); server.close(); }
  }
});
