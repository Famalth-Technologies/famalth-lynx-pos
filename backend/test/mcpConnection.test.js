'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { test } = require('node:test');
const express = require('express');

// The fixture uses synthetic credentials and never loads the deployment database.
process.env.JWT_SECRET = randomBytes(32).toString('hex');
const modelPath = require.resolve('../db/models');
require.cache[modelPath] = { id: modelPath, loaded: true, exports: {} };
const mcp = require('../controllers/mcp.controller');
const { sign } = require('../utils/jwt.util');

test('interactive OAuth authorizes MCP tool discovery and outlet-scoped sales', async t => {
    const key = {
        id: 'demo-credential', outlet_id: 7, key_name: 'Demo', api_key: 'fixture-api-key',
        client_id: 'fixture-client', client_secret: 'fixture-client-secret',
        scopes: ['reports:read'], is_active: true, created_at: new Date(),
    };
    const db = {
        async query(sql, options = {}) {
            const bind = options.bind ?? [];
            if (sql.includes('FROM developer_api_keys')) {
                if (sql.includes('WHERE client_id')) {
                    return [key.is_active && bind[0] === key.client_id && bind[1] === key.outlet_id ? [key] : []];
                }
                if (sql.includes('WHERE api_key')) {
                    return [key.is_active && bind[0] === key.api_key ? [key] : []];
                }
                return [[key]];
            }
            if (sql.includes('FROM outlets WHERE id = $1')) {
                assert.deepEqual(bind, [7]);
                return [[{ id: 7, outlet_code: 'DEMO', outlet_name: 'Demo Outlet' }]];
            }
            if (sql.includes('FROM sales_headers') || sql.includes('JOIN sales_headers')) {
                assert.match(sql, /outlet_id IN \(7\)/);
                return [sql.includes('as total_revenue') ? [{ total_revenue: 740, total_orders: 2 }] : []];
            }
            return [[]];
        },
    };
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    app.use((req, _res, next) => { req.propertyDb = db; next(); });
    app.use('/api/v1/developer', require('../routes/developer.routes'));
    app.get('/.well-known/oauth-protected-resource/api/v1/developer/mcp', mcp.getMcpResourceMetadata);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const prefix = `${base}/api/v1/developer`;
    const endpoint = `${prefix}/mcp`;
    async function rpc(method, params, token) {
        return fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
                ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
    }
    const unauthenticated = await rpc('initialize', {});
    assert.equal(unauthenticated.status, 401);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(unauthenticated.headers.get('www-authenticate'))[1];
    const metadata = await (await fetch(metadataUrl)).json();
    assert.equal(metadata.resource, endpoint);
    assert.deepEqual(metadata.authorization_servers, [base]);
    assert.equal((await fetch(`${endpoint}/sse`)).status, 401);

    const redirectUri = 'https://example.test/oauth/callback';
    const verifier = randomBytes(32).toString('base64url');
    const request = new URLSearchParams({
        client_id: key.client_id, redirect_uri: redirectUri, response_type: 'code', state: 'fixture-state',
        scope: 'reports:read', code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    const authorize = await fetch(`${prefix}/oauth/authorize?${request}`, { redirect: 'manual' });
    assert.equal(authorize.status, 302);
    const callback = new URL(authorize.headers.get('location'));
    assert.equal(callback.origin + callback.pathname, redirectUri);
    assert.equal(callback.searchParams.get('state'), 'fixture-state');
    const code = callback.searchParams.get('code');
    function exchange(redirect) {
        return fetch(`${prefix}/oauth/token`, {
            method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${key.client_id}:${key.client_secret}`).toString('base64')}` },
            body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier }),
        });
    }
    assert.equal((await exchange('https://example.test/other')).status, 401);
    const response = await exchange(redirectUri);
    assert.equal(response.status, 200);
    const { access_token: token, refresh_token: refreshToken } = await response.json();
    assert.equal((await exchange(redirectUri)).status, 401);
    assert.equal((await rpc('tools/list', {}, refreshToken)).status, 401);
    const initialized = await rpc('initialize', { protocolVersion: '2025-06-18' }, token);
    assert.equal(initialized.status, 200);
    assert.equal((await initialized.json()).result.protocolVersion, '2025-06-18');
    assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' } })).status, 405);
    const tools = await (await rpc('tools/list', {}, token)).json();
    assert.ok(tools.result.tools.some(tool => tool.name === 'analyze_sales'));
    const sales = await (await rpc('tools/call', { name: 'analyze_sales', arguments: { timeframe: 'this_month' } }, token)).json();
    assert.equal(sales.result.isError, undefined);
    assert.match(sales.result.content[0].text, /740/);

    const refreshed = await fetch(`${prefix}/oauth/token`, {
        method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    });
    assert.equal(refreshed.status, 200);
    assert.equal((await rpc('tools/list', {}, (await refreshed.json()).access_token)).status, 200);
    const apiKeyTools = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': key.api_key },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(apiKeyTools.status, 200);
    assert.ok((await apiKeyTools.json()).result.tools.some(tool => tool.name === 'analyze_sales'));

    const legacyToken = sign({ sub: key.client_id, outlet_id: 7, scopes: key.scopes, type: 'authorization_code' });
    assert.equal((await rpc('tools/list', {}, legacyToken)).status, 200);
    key.is_active = false;
    assert.equal((await rpc('tools/list', {}, token)).status, 401);
});
