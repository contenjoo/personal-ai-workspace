import http from 'node:http';
import net from 'node:net';
import {lookup} from 'node:dns/promises';
import {randomBytes} from 'node:crypto';
import ipaddr from 'ipaddr.js';
import {InputError} from './store.mjs';

const blocked = () => new InputError('작업실 브라우저는 인터넷에 공개된 HTTP·HTTPS 주소만 열 수 있습니다.');
const unbracket = host => host.replace(/^\[|\]$/g,'');

export function publicAddress(address) {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.process(address);
  if (ip.range() !== 'unicast') return false;
  if (ip.kind() === 'ipv6') {
    return ip.match(ipaddr.parse('2000::'),3) && !ip.match(ipaddr.parse('2001::'),23) &&
      !ip.match(ipaddr.parse('2002::'),16) && !ip.match(ipaddr.parse('3fff::'),20);
  }
  return !ip.match(ipaddr.parse('192.88.99.0'),24);
}

export function publicUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 4000) throw blocked();
  let url;
  try { url = new URL(value); } catch { throw blocked(); }
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.port) throw blocked();
  const host = unbracket(url.hostname).toLowerCase().replace(/\.$/,'');
  if (net.isIP(host)) {
    if (!publicAddress(host)) throw blocked();
  } else if (!host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|home\.arpa|onion|test|invalid)$/.test(host)) {
    throw blocked();
  }
  return url;
}

export async function publicDestination(host, resolve = lookup) {
  host = unbracket(host);
  const addresses = net.isIP(host) ? [{address:host}] : await resolve(host,{all:true,verbatim:false});
  if (!addresses.length || addresses.some(row=>!publicAddress(row.address))) throw blocked();
  // Dial this exact address. A second DNS resolution at connect time could yield another host.
  return addresses.find(row=>net.isIP(row.address) === 4)?.address || addresses[0].address;
}

function stripProxyHeaders(headers) {
  const copy = {...headers};
  for (const name of ['proxy-connection','proxy-authorization','proxy-authenticate','connection','upgrade','keep-alive','te','trailer','transfer-encoding']) delete copy[name];
  return copy;
}

export async function createPublicProxy() {
  const username='workspace', password=randomBytes(24).toString('hex');
  const credential = 'Basic ' + Buffer.from(username+':'+password).toString('base64');
  const sockets=new Set();
  const server=http.createServer(async (req,res)=>{
    if (req.headers['proxy-authorization'] !== credential) {
      res.writeHead(407,{'Proxy-Authenticate':'Basic realm="workspace"'}).end();
      return;
    }
    let upstream;
    try {
      const url=publicUrl(req.url);
      if(url.protocol !== 'http:') throw blocked();
      const address=await publicDestination(url.hostname);
      if(req.destroyed || res.destroyed) return;
      const headers=stripProxyHeaders(req.headers);
      headers.host=url.host;
      upstream=http.request({hostname:address, port:80, method:req.method, path:url.pathname+url.search, headers,
        agent:false,timeout:20000},reply=>{
        res.writeHead(reply.statusCode,stripProxyHeaders(reply.headers));
        reply.pipe(res);
      });
      upstream.on('timeout',()=>upstream.destroy());
      upstream.on('error',()=>{if (!res.headersSent) res.writeHead(502); res.end();});
      res.on('close',()=>upstream.destroy());
      req.pipe(upstream);
    } catch { if (!res.headersSent) res.writeHead(403); res.end(); upstream?.destroy(); }
  });
  server.on('connection',socket=>{
    sockets.add(socket);
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>sockets.delete(socket));
  });
  server.on('connect',async(req,client,head)=>{
    if (req.headers['proxy-authorization'] !== credential) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="workspace"\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    let upstream;
    try {
      if (!/^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+):443$/i.test(req.url)) throw blocked();
      const destination=publicUrl('https://'+req.url);
      const address=await publicDestination(destination.hostname);
      if (client.destroyed) return;
      upstream=net.connect({host:address,port:443});
      client.once('close',()=>upstream.destroy());
      upstream.once('error',()=>client.destroy());
      upstream.once('close',()=>client.destroy());
      upstream.setTimeout(60000,()=>upstream.destroy());
      upstream.once('connect',()=>{
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if(head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
    } catch { client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); upstream?.destroy(); }
  });
  await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
  return {proxy:{server:'http://127.0.0.1:'+server.address().port,username,password,bypass:'<-loopback>'},
    async close(){ for(const socket of sockets) socket.destroy(); await new Promise(ok=>server.close(ok)); }};
}
