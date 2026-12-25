"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getMcpConfig = exports.getGeminiSpec = exports.getChatGptSpec = exports.toolSearchProducts = exports.toolMonthlyStockClosingReport = exports.toolStockBalanceReport = exports.toolInventoryStatus = exports.toolCreateOrderBill = exports.toolAnalyzeSales = exports.executeToolDirect = exports.getMcpTools = exports.handleMessages = exports.handleSse = exports.handleJsonRpc = exports.handleStreamableGet = exports.getMcpResourceMetadata = void 0;
exports.resolveMcpOutletContext = resolveMcpOutletContext;
const crypto_1 = require("crypto");
/**
 * FAMALTH LYNX - MCP & AI Gateway Controller
 * Handles JSON-RPC 2.0, SSE Transport, ChatGPT OpenAPI specs, and Gemini Tool calls
 * with strict particular outlet & linked outlet cluster security.
 */
const mcpService = require('../services/mcp.service');
const defaultDb = require('../db/models');
const MCP_PATH = '/api/v1/developer/mcp';
const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';
class McpAuthenticationError extends Error {
}
function getDb(req) {
    return req.propertyDb || defaultDb;
}
/**
 * Resolves caller identity, primary outlet ID, and the authorized linked outlets cluster.
 * Ensures an AI model can ONLY access its designated outlet and linked branches, NEVER all outlets.
 */
async function resolveMcpOutletContext(db, req) {
    const rawDb = db?.query ? db : defaultDb;
    let outletId;
    let authMethod;
    let keyName;
    const apiKey = req.headers?.['x-api-key'] || req.query?.api_key;
    if (apiKey) {
        const [[key]] = await rawDb.query('SELECT outlet_id, key_name FROM developer_api_keys WHERE api_key = $1 AND is_active = TRUE', { bind: [String(apiKey).trim()] });
        if (!key)
            throw new McpAuthenticationError('Valid MCP credentials are required.');
        outletId = Number(key.outlet_id);
        keyName = key.key_name;
        authMethod = 'API_KEY';
    }
    else {
        const authorization = req.headers?.authorization;
        const token = typeof authorization === 'string' ? /^Bearer\s+(\S+)$/i.exec(authorization)?.[1] : undefined;
        if (!token)
            throw new McpAuthenticationError('Valid MCP credentials are required.');
        let decoded;
        try {
            decoded = require('../utils/jwt.util').verify(token);
        }
        catch {
            throw new McpAuthenticationError('Valid MCP credentials are required.');
        }
        if (!decoded || typeof decoded !== 'object' || decoded.type === 'refresh_token' || decoded.is_control_plane ||
            decoded.customer_id || decoded.driver_id || decoded.supplier_id || decoded.rider_id) {
            throw new McpAuthenticationError('Valid MCP credentials are required.');
        }
        outletId = Number(decoded.outlet_id || decoded.outletId);
        // Earlier releases tagged signed access tokens with the OAuth grant name.
        if (['oauth_access', 'authorization_code', 'client_credentials'].includes(decoded.type)) {
            if (typeof decoded.sub !== 'string' || !Array.isArray(decoded.scopes) || !Number.isSafeInteger(outletId) || outletId <= 0) {
                throw new McpAuthenticationError('Valid MCP credentials are required.');
            }
            const [[client]] = await rawDb.query('SELECT key_name FROM developer_api_keys WHERE client_id = $1 AND outlet_id = $2 AND is_active = TRUE', { bind: [decoded.sub, outletId] });
            if (!client)
                throw new McpAuthenticationError('Valid MCP credentials are required.');
            keyName = client.key_name;
        }
        authMethod = 'BEARER_TOKEN';
    }
    if (!Number.isSafeInteger(outletId) || outletId <= 0) {
        throw new McpAuthenticationError('MCP credentials must be assigned to an outlet.');
    }
    const [[outlet]] = await rawDb.query('SELECT id, outlet_code, outlet_name, is_master, outlet_role FROM outlets WHERE id = $1 AND is_active = TRUE', { bind: [outletId] });
    if (!outlet)
        throw new McpAuthenticationError('The MCP outlet is unavailable.');
    return {
        primaryOutletId: outletId,
        primaryOutletName: outlet.outlet_name,
        isMaster: Boolean(outlet.is_master),
        allowedOutletIds: [outletId],
        linkedOutlets: [{ id: outletId, code: outlet.outlet_code, name: outlet.outlet_name, role: outlet.outlet_role }],
        authMethod,
        keyName,
    };
}
function resourcePath(req) {
    const path = `${req.baseUrl || ''}${req.path || ''}`;
    if (path.endsWith('/sse'))
        return `${MCP_PATH}/sse`;
    if (path.endsWith('/chat'))
        return `${MCP_PATH}/chat`;
    return MCP_PATH;
}
const getMcpResourceMetadata = (req, res) => {
    const origin = getBaseUrl(req);
    return res.json({
        resource: `${origin}${resourcePath(req)}`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
    });
};
exports.getMcpResourceMetadata = getMcpResourceMetadata;
function mcpUnauthorized(req, res) {
    const resource = req.path?.endsWith('/messages') ? `${MCP_PATH}/sse` : resourcePath(req);
    res.set('WWW-Authenticate', `Bearer resource_metadata="${getBaseUrl(req)}${RESOURCE_METADATA_PATH}${resource}"`);
    return res.status(401).json({ success: false, message: 'Valid MCP credentials are required.' });
}
const handleStreamableGet = async (req, res) => {
    try {
        await resolveMcpOutletContext(getDb(req), req);
        return res.set('Allow', 'POST').status(405).end();
    }
    catch (error) {
        if (error instanceof McpAuthenticationError)
            return mcpUnauthorized(req, res);
        return res.status(500).json({ success: false, message: 'Could not open the MCP endpoint.' });
    }
};
exports.handleStreamableGet = handleStreamableGet;
function getBaseUrl(req) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers['x-forwarded-host'] || req.headers['host'] || 'localhost:3000';
    return `${proto}://${host}`;
}
/**
 * POST /api/v1/developer/mcp
 * Standard MCP JSON-RPC 2.0 endpoint (initialize, tools/list, tools/call, etc.)
 */
const handleJsonRpc = async (req, res) => {
    try {
        const db = getDb(req);
        const outletContext = await resolveMcpOutletContext(db, req);
        const response = await mcpService.handleJsonRpc(db, outletContext, req.body);
        if (response === null || response === undefined) {
            return res.status(202).end();
        }
        return res.json(response);
    }
    catch (err) {
        if (err instanceof McpAuthenticationError)
            return mcpUnauthorized(req, res);
        console.error('[MCP JSON-RPC ERROR]:', err.message);
        return res.status(500).json({
            jsonrpc: '2.0',
            id: req.body?.id || null,
            error: {
                code: -32603,
                message: `Internal server error: ${err.message}`
            }
        });
    }
};
exports.handleJsonRpc = handleJsonRpc;
/**
 * GET /api/v1/developer/mcp/sse
 * MCP Server-Sent Events (SSE) Transport for remote MCP clients
 */
const sseClients = new Map();
const handleSse = async (req, res) => {
    let outletId;
    try {
        outletId = (await resolveMcpOutletContext(getDb(req), req)).primaryOutletId;
    }
    catch (err) {
        if (err instanceof McpAuthenticationError)
            return mcpUnauthorized(req, res);
        return res.status(500).json({ success: false, message: 'Could not open the MCP endpoint.' });
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.flushHeaders?.();
    const sessionId = (0, crypto_1.randomUUID)();
    sseClients.set(sessionId, { response: res, outletId });
    const baseUrl = getBaseUrl(req);
    res.write(`event: endpoint\ndata: ${baseUrl}/api/v1/developer/mcp/messages?sessionId=${sessionId}\n\n`);
    req.on('close', () => {
        sseClients.delete(sessionId);
    });
};
exports.handleSse = handleSse;
/**
 * POST /api/v1/developer/mcp/messages
 * Post endpoint for SSE session messages
 */
const handleMessages = async (req, res) => {
    const sessionId = req.query.sessionId;
    const clientRes = sseClients.get(sessionId);
    const db = getDb(req);
    try {
        const outletContext = await resolveMcpOutletContext(db, req);
        if (!clientRes || clientRes.outletId !== outletContext.primaryOutletId) {
            return res.status(404).json({ success: false, message: 'MCP session unavailable.' });
        }
        const response = await mcpService.handleJsonRpc(db, outletContext, req.body);
        if (clientRes && response !== null && response !== undefined) {
            clientRes.response.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
        }
        return res.status(202).json({ success: true, delivered: Boolean(clientRes) });
    }
    catch (err) {
        if (err instanceof McpAuthenticationError)
            return mcpUnauthorized(req, res);
        return res.status(500).json({ success: false, error: err.message });
    }
};
exports.handleMessages = handleMessages;
/**
 * GET /api/v1/developer/mcp/tools
 * List all available AI MCP tools
 */
const getMcpTools = (req, res) => {
    return res.json({
        success: true,
        count: mcpService.MCP_TOOLS.length,
        tools: mcpService.MCP_TOOLS,
        resources: mcpService.MCP_RESOURCES,
        prompts: mcpService.MCP_PROMPTS
    });
};
exports.getMcpTools = getMcpTools;
/**
 * POST /api/v1/developer/mcp/tools/execute
 * Direct tool execution endpoint (used by ChatGPT Actions, Gemini scripts, or UI tester)
 */
const executeToolDirect = async (req, res) => {
    try {
        const db = getDb(req);
        const outletContext = await resolveMcpOutletContext(db, req);
        const { tool, arguments: args = {} } = req.body;
        if (!tool) {
            return res.status(400).json({
                success: false,
                message: "Missing 'tool' parameter in request body."
            });
        }
        const result = await mcpService.executeTool(db, outletContext, tool, args);
        return res.json({
            success: true,
            tool,
            outletContext: {
                primaryOutletId: outletContext.primaryOutletId,
                primaryOutletName: outletContext.primaryOutletName,
                allowedOutletIds: outletContext.allowedOutletIds,
                securityPolicy: 'SINGLE_AUTHENTICATED_OUTLET'
            },
            result
        });
    }
    catch (err) {
        console.error('[MCP EXECUTE TOOL ERROR]:', err.message);
        return res.status(500).json({
            success: false,
            message: err.message
        });
    }
};
exports.executeToolDirect = executeToolDirect;
/**
 * Dedicated individual endpoints for ChatGPT OpenAPI Action mappings
 */
const toolAnalyzeSales = async (req, res) => {
    try {
        const db = getDb(req);
        const outletContext = await resolveMcpOutletContext(db, req);
        const result = await mcpService.toolAnalyzeSales(db, outletContext, req.body || {});
        return res.json({ success: true, data: result });
    }
    catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};
exports.toolAnalyzeSales = toolAnalyzeSales;
const toolCreateOrderBill = async (req, res) => {
    try {
        const db = getDb(req);
        const outletContext = await resolveMcpOutletContext(db, req);
        const result = await mcpService.toolCreateOrderBill(db, outletContext, req.body || {});
        return res.status(201).json({ success: true, data: result });
    }
    catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};
exports.toolCreateOrderBill = toolCreateOrderBill;
const toolInventoryStatus = async (req, res) => {
    try {
        const db = getDb(req);
        const outletContext = await resolveMcpOutletContext(db, req);
        const result = await mcpService.toolGetInventoryStatus(db, outletContext, req.body || {});
        return res.json({ success: true, data: result });
    }
    catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};
exports.toolInventoryStatus = toolInventoryStatus;
const toolStockBalanceReport = async (req, res) => {
    try {
        const db = getDb(req);
        const outletContext = await resolveMcpOutletContext(db, req);
        const result = await mcpService.toolGetStockBalanceReport(db, outletContext, req.body || req.query || {});
        return res.json({ success: true, data: result });
    }
    catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};
exports.toolStockBalanceReport = toolStockBalanceReport;
const toolMonthlyStockClosingReport = async (req, res) => {
    try {
        const db = getDb(req);
        const outletContext = await resolveMcpOutletContext(db, req);
        const result = await mcpService.toolGetMonthlyStockClosingReport(db, outletContext, req.body || req.query || {});
        return res.json({ success: true, data: result });
    }
    catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};
exports.toolMonthlyStockClosingReport = toolMonthlyStockClosingReport;
const toolSearchProducts = async (req, res) => {
    try {
        const db = getDb(req);
        const outletContext = await resolveMcpOutletContext(db, req);
        const result = await mcpService.toolSearchProducts(db, outletContext, req.body || {});
        return res.json({ success: true, data: result });
    }
    catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};
exports.toolSearchProducts = toolSearchProducts;
/**
 * GET /api/v1/developer/mcp/chatgpt-openapi.json
 * Dynamic OpenAPI 3.0.1 spec for direct import in ChatGPT Custom GPT Action
 */
const getChatGptSpec = (req, res) => {
    const baseUrl = getBaseUrl(req);
    const spec = mcpService.getChatGptOpenApiSpec(baseUrl);
    return res.json(spec);
};
exports.getChatGptSpec = getChatGptSpec;
/**
 * GET /api/v1/developer/mcp/gemini-tools.json
 * Ready-to-use function declarations spec for Google Gemini API
 */
const getGeminiSpec = (req, res) => {
    const spec = mcpService.getGeminiToolsSpec();
    return res.json(spec);
};
exports.getGeminiSpec = getGeminiSpec;
/**
 * GET /api/v1/developer/mcp/config
 * Returns all connection details, ready configurations, and active outlet security context
 */
const getMcpConfig = async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const db = getDb(req);
    let outletContext;
    try {
        outletContext = await resolveMcpOutletContext(db, req);
    }
    catch {
        return res.status(401).json({ success: false, message: 'Valid MCP credentials are required.' });
    }
    return res.json({
        success: true,
        data: {
            serverName: 'FAMALTH LYNX Model Context Protocol (MCP) Server',
            version: '2.0.0-ENTERPRISE',
            status: 'ONLINE',
            securityPolicy: 'SINGLE_AUTHENTICATED_OUTLET',
            activeOutlet: {
                primaryId: outletContext.primaryOutletId,
                primaryName: outletContext.primaryOutletName,
                isMaster: outletContext.isMaster,
                allowedOutletIds: outletContext.allowedOutletIds,
                linkedOutlets: outletContext.linkedOutlets
            },
            endpoints: {
                mcpJsonRpc: `${baseUrl}/api/v1/developer/mcp`,
                mcpSse: `${baseUrl}/api/v1/developer/mcp/sse`,
                mcpMessages: `${baseUrl}/api/v1/developer/mcp/messages`,
                toolExecute: `${baseUrl}/api/v1/developer/mcp/tools/execute`,
                chatGptOpenApiSpec: `${baseUrl}/api/v1/developer/mcp/chatgpt-openapi.json`,
                geminiToolsSpec: `${baseUrl}/api/v1/developer/mcp/gemini-tools.json`,
            },
            claudeConfig: mcpService.getClaudeConfigSnippet(baseUrl, 'YOUR_API_KEY_HERE'),
            toolsCount: mcpService.MCP_TOOLS.length,
            tools: mcpService.MCP_TOOLS,
            prompts: mcpService.MCP_PROMPTS
        }
    });
};
exports.getMcpConfig = getMcpConfig;
module.exports = {
    resolveMcpOutletContext,
    getMcpResourceMetadata: exports.getMcpResourceMetadata,
    handleStreamableGet: exports.handleStreamableGet,
    handleJsonRpc: exports.handleJsonRpc,
    handleSse: exports.handleSse,
    handleMessages: exports.handleMessages,
    getMcpTools: exports.getMcpTools,
    executeToolDirect: exports.executeToolDirect,
    toolAnalyzeSales: exports.toolAnalyzeSales,
    toolCreateOrderBill: exports.toolCreateOrderBill,
    toolInventoryStatus: exports.toolInventoryStatus,
    toolStockBalanceReport: exports.toolStockBalanceReport,
    toolMonthlyStockClosingReport: exports.toolMonthlyStockClosingReport,
    toolSearchProducts: exports.toolSearchProducts,
    getChatGptSpec: exports.getChatGptSpec,
    getGeminiSpec: exports.getGeminiSpec,
    getMcpConfig: exports.getMcpConfig
};
exports.default = module.exports;
