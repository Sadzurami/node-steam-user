// Tests for the DNS leak patches on this fork. See docs/agents.md.

const assert = require('node:assert/strict');
const dns = require('node:dns');
const http = require('node:http');
const net = require('node:net');
const {after, afterEach, before, beforeEach, describe, it, mock} = require('node:test');

const SteamUser = require('../index.js');

// `.invalid` never resolves, so any local lookup also makes the request fail.
const HOST = 'cdn.leak.invalid';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));

// Target server that every proxy tunnels to, regardless of the requested destination.
const targetRequests = [];
const target = http.createServer((req, res) => {
	targetRequests.push({url: req.url, host: req.headers.host});
	// CDN tests only check where the request went, so fail it before any manifest or chunk parsing.
	res.writeHead(req.url.startsWith('/depot/') ? 404 : 200).end('ok');
});
let targetPort;

const tunnel = (socket, head) => {
	// Hold back client data until the upstream connection is piped, otherwise it can be dropped.
	socket.pause();
	const upstream = net.connect(targetPort, '127.0.0.1', () => {
		if (head?.length) {
			upstream.write(head);
		}
		socket.pipe(upstream).pipe(socket);
	});
	upstream.on('error', () => socket.destroy());
	socket.on('error', () => upstream.destroy());
};

// Minimal SOCKS4/4a and SOCKS5 (no auth) proxy that records each requested destination.
const socksDestinations = [];
const socksProxy = net.createServer((socket) => {
	socket.once('data', (greeting) => {
		if (greeting[0] == 4) {
			const port = greeting.readUInt16BE(2);
			const ip = [...greeting.subarray(4, 8)].join('.');
			const userEnd = greeting.indexOf(0, 8);
			const domain = ip.startsWith('0.0.0.') ? greeting.subarray(userEnd + 1, greeting.indexOf(0, userEnd + 1)).toString() : null;
			socksDestinations.push(domain ? {domain, port} : {ip, port});
			socket.write(Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]));
			tunnel(socket);
			return;
		}

		socket.write(Buffer.from([5, 0]));
		socket.once('data', (request) => {
			const type = request[3];
			let destination;
			if (type == 3) {
				const length = request[4];
				destination = {domain: request.subarray(5, 5 + length).toString(), port: request.readUInt16BE(5 + length)};
			} else {
				destination = {ip: [...request.subarray(4, 8)].join('.'), port: request.readUInt16BE(8)};
			}
			socksDestinations.push(destination);
			socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
			tunnel(socket);
		});
	});
	socket.on('error', () => {});
});
let socksPort;

// HTTP CONNECT proxy that records each requested destination.
const connectDestinations = [];
const httpProxy = http.createServer((req, res) => res.writeHead(405).end());
httpProxy.on('connect', (req, socket, head) => {
	connectDestinations.push(req.url);
	socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
	tunnel(socket, head);
});
let httpProxyPort;

before(async () => {
	[targetPort, socksPort, httpProxyPort] = await Promise.all([listen(target), listen(socksProxy), listen(httpProxy)]);
});

after(() => Promise.all([close(target), close(socksProxy), close(httpProxy)]));

let lookups;

beforeEach(() => {
	targetRequests.length = 0;
	socksDestinations.length = 0;
	connectDestinations.length = 0;
	lookups = [];
	const lookup = dns.lookup;
	mock.method(dns, 'lookup', function(hostname, ...args) {
		lookups.push(hostname);
		return lookup.call(this, hostname, ...args);
	});
});

afterEach(() => mock.restoreAll());

const get = (url, agent) => new Promise((resolve, reject) => {
	http.get(url, {agent}, (res) => {
		let body = '';
		res.setEncoding('utf8');
		res.on('data', (chunk) => body += chunk);
		res.on('end', () => resolve(body));
	}).on('error', reject);
});

describe('socks proxy DNS resolution', () => {
	for (const scheme of ['socks5', 'SOCKS5', 'socks5h', 'socks4', 'socks4a']) {
		it(`lets the proxy resolve hostnames with ${scheme}://`, async () => {
			const client = {options: {socksProxy: `${scheme}://127.0.0.1:${socksPort}`}};
			const agent = SteamUser.prototype._getProxyAgent.call(client);

			assert.equal(await get(`http://${HOST}/path`, agent), 'ok');

			assert.deepEqual(lookups, []);
			assert.deepEqual(socksDestinations, [{domain: HOST, port: 80}]);
		});
	}
});

describe('CDN downloads', () => {
	const proxies = [
		{name: 'socks proxy', options: () => ({socksProxy: `socks5://127.0.0.1:${socksPort}`})},
		{name: 'http proxy', options: () => ({httpProxy: `http://127.0.0.1:${httpProxyPort}`})}
	];

	const createClient = (options) => Object.assign(Object.create(SteamUser.prototype), {
		options,
		emit: () => {},
		_warn: () => {},
		getContentServers: async () => ({servers: [server]}),
		getManifestRequestCode: async () => ({requestCode: '123'}),
		getDepotDecryptionKey: async () => ({key: Buffer.alloc(32)})
	});

	let server;

	// download() never clears its 10s idle timer, which would keep the test process alive.
	beforeEach(() => mock.timers.enable({apis: ['setTimeout']}));
	afterEach(() => mock.timers.reset());

	const proxyDestinations = (name) => name == 'socks proxy'
		? socksDestinations.map(({domain, port}) => `${domain}:${port}`)
		: connectDestinations;

	for (const {name, options} of proxies) {
		for (const {method, download, path} of [
			{
				method: 'getRawManifest',
				download: (client) => client.getRawManifest(1, 2, '3', 'public'),
				path: '/depot/2/manifest/3/5/123'
			},
			{
				method: 'downloadChunk',
				download: (client) => client.downloadChunk(1, 2, 'ABCDEF', server),
				path: '/depot/2/chunk/abcdef'
			}
		]) {
			it(`${method} sends http requests through the ${name}`, async () => {
				server = {Host: HOST, vhost: 'vhost.leak.invalid', https_support: 'optional'};

				await assert.rejects(download(createClient(options())), {message: 'HTTP error 404'});

				assert.deepEqual(lookups, []);
				assert.deepEqual(proxyDestinations(name), [`${HOST}:80`]);
				assert.deepEqual(targetRequests, [{url: path, host: 'vhost.leak.invalid'}]);
			});

			it(`${method} sends https requests through the ${name}`, async () => {
				server = {Host: HOST, https_support: 'mandatory'};

				// The target doesn't speak TLS, so the handshake fails after the proxy opened the tunnel.
				await assert.rejects(download(createClient(options())));

				assert.deepEqual(lookups, []);
				assert.deepEqual(proxyDestinations(name), [`${HOST}:443`]);
			});
		}
	}
});
