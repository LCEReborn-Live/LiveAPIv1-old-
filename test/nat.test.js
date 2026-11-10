import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicIPv4, parseDescription, mapTcpPort } from '../src/nat.js';

test('UPnP gateway description and TCP mapping', async () => {
  const description = `<root><serviceList><service>
    <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
    <controlURL>/upnp/control/WANIPConn1</controlURL>
    </service></serviceList></root>`;
  const service = parseDescription(description, 'http://192.168.1.1:5000/root.xml');
  assert.equal(service.controlUrl, 'http://192.168.1.1:5000/upnp/control/WANIPConn1');
  const calls = [];
  const request = async (_url, options) => {
    calls.push(options);
    if (options.headers.SOAPAction.includes('GetExternalIPAddress')) {
      return new Response('<NewExternalIPAddress>203.0.113.24</NewExternalIPAddress>', { status: 200 });
    }
    return new Response('<ok/>', { status: 200 });
  };
  const mapping = await mapTcpPort(service, '192.168.1.20', 25570, request);
  assert.equal(mapping.address, '203.0.113.24');
  assert.match(calls[0].body, /<NewInternalClient>192\.168\.1\.20<\/NewInternalClient>/);
  assert.match(calls[0].body, /<NewExternalPort>25570<\/NewExternalPort>/);
  await mapping.remove();
  assert.match(calls.at(-1).headers.SOAPAction, /DeletePortMapping/);
  assert.equal(isPublicIPv4('192.168.1.1'), false);
  assert.equal(isPublicIPv4('100.64.1.1'), false);
});
