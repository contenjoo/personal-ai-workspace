import assert from 'node:assert/strict';
import { createGoogleConnector } from '../google-connect.mjs';
import { serveGoogleMcp } from '../google-mcp-server.mjs';

// The web server writes a synthetic OAuth grant to this temporary store.
// The fixture stubs only Google's HTTPS response, leaving MCP and token lookup intact.
const [service, home] = process.argv.slice(2);
assert.ok(home && ['drive','calendar'].includes(service));
const google = createGoogleConnector({home, env:{}, fetchImpl:async (address, options) => {
  const url = new URL(address);
  assert.equal(url.hostname, 'www.googleapis.com');
  assert.equal(options.headers.Authorization, 'Bearer test-access-token');
  if (service === 'calendar') {
    assert.equal(url.pathname, '/calendar/v3/calendars/primary/events');
    return Response.json({items:[{
      summary:'합성 일정', start:{date:'2026-12-03'}, end:{date:'2026-12-04'},
      htmlLink:'https://calendar.google.com/calendar/event?eid=example',
    }]});
  }
  assert.equal(url.pathname, '/drive/v3/files');
  return Response.json({files:[{
    id:'test', name:'제안서', mimeType:'application/pdf', webViewLink:'https://drive.google.com/open?id=test',
  }]});
}});
await serveGoogleMcp(service, google);
