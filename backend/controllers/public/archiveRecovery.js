"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.requestArchiveOtp = requestArchiveOtp;
exports.verifyArchiveOtp = verifyArchiveOtp;
exports.restoreAuthorizedArchive = restoreAuthorizedArchive;
const node_crypto_1 = require("node:crypto");
const tenantBackup_service_1 = require("../../services/tenantBackup.service");
const emailService_1 = require("../../modules/emailService");
const driveService_1 = require("../../modules/driveService");
const sysConfig = require('../../utils/configManager');
const { isCloudEnvironment } = require('../../utils/backupTracker');
const ttl = 10 * 60 * 1000;
const pending = new Map();
function parseArchive(body) {
    if (typeof body?.filename !== 'string' || !/\.fambak$/i.test(body.filename) ||
        typeof body.base64 !== 'string' || !body.base64) {
        throw new Error('Select a .fambak backup archive.');
    }
    const bytes = Buffer.from(body.base64, 'base64');
    if (!bytes.subarray(0, 18).equals(Buffer.from('FAMBAK_SECURED_V3\n'))) {
        throw new Error('The selected file is not a secured .fambak archive.');
    }
    return bytes;
}
function digest(bytes) {
    return (0, node_crypto_1.createHash)('sha256').update(bytes).digest('hex');
}
async function registeredEmail(db, code) {
    const [rows] = await db.query('SELECT contact_email FROM outlets WHERE UPPER(outlet_code) = $1 AND is_active = true', { bind: [code] });
    if (rows[0]?.contact_email)
        return String(rows[0].contact_email).trim().toLowerCase();
    if (!sysConfig.scriptUrl || !sysConfig.sheetId)
        return '';
    const cloud = await (0, driveService_1.sendToGoogleScript)({
        action: 'verify_and_get_client', outletCode: code,
        rootFolderId: sysConfig.rootFolderId, sheetId: sysConfig.sheetId
    });
    if (String(cloud?.client?.outlet_code || '').trim().toUpperCase() !== code)
        return '';
    return String(cloud.client.contact_email || '').trim().toLowerCase();
}
async function requestArchiveOtp(req, res) {
    if (isCloudEnvironment())
        return res.status(403).json({ success: false, message: 'Use Local Server for setup recovery.' });
    try {
        const bytes = parseArchive(req.body);
        const manifest = await tenantBackup_service_1.TenantBackupService.inspectBackupManifest(bytes);
        if (manifest.scope !== 'OUTLET' || manifest.outlets.length !== 1) {
            return res.status(400).json({ success: false, message: 'Select a single-outlet .fambak backup.' });
        }
        const outlet = String(manifest.outlets[0].code || '').trim().toUpperCase();
        const email = await registeredEmail(req.propertyDb, outlet);
        if (!email || typeof req.body.email !== 'string' || email !== req.body.email.trim().toLowerCase()) {
            return res.status(403).json({ success: false, message: 'Wrong email. Enter the registered admin email for this outlet.' });
        }
        const now = Date.now();
        for (const [id, request] of pending) {
            if (request.expires <= now)
                pending.delete(id);
            else if (request.outlet === outlet && now - request.sentAt < 60_000) {
                return res.status(429).json({ success: false, message: 'Wait one minute before requesting another code.' });
            }
        }
        const id = (0, node_crypto_1.randomBytes)(32).toString('hex');
        const otp = String((0, node_crypto_1.randomInt)(100000, 1000000));
        pending.set(id, { outlet, otp, digest: digest(bytes), attempts: 0, sentAt: now, expires: now + ttl, verified: false });
        try {
            if (await (0, emailService_1.sendEmail)(email, 'Famalth Lynx backup restore code', '<p>Your backup restore code is <strong>' + otp + '</strong>. It expires in ten minutes.</p>') !== true) {
                throw new Error('Mail delivery failed.');
            }
        }
        catch {
            pending.delete(id);
            throw new Error('Unable to send the restore code to the registered email.');
        }
        return res.json({ success: true, challenge: id, message: 'Code sent to the registered email.' });
    }
    catch (error) {
        return res.status(400).json({ success: false, message: error.message || 'Backup verification failed.' });
    }
}
function verifyArchiveOtp(req, res) {
    const challenge = String(req.body?.challenge || '');
    const record = pending.get(challenge);
    if (!record || record.verified || record.expires <= Date.now()) {
        return res.status(403).json({ success: false, message: 'Request a new restore code.' });
    }
    if (String(req.body?.otp || '').trim() !== record.otp) {
        if (++record.attempts >= 5)
            pending.delete(challenge);
        return res.status(403).json({ success: false, message: 'Wrong or expired restore code.' });
    }
    record.verified = true;
    record.otp = '';
    return res.json({ success: true });
}
async function restoreAuthorizedArchive(req, res) {
    if (isCloudEnvironment())
        return res.status(403).json({ success: false, message: 'Use Local Server for setup recovery.' });
    const challenge = String(req.body?.challenge || '');
    const record = pending.get(challenge);
    if (!record?.verified || record.expires <= Date.now()) {
        return res.status(403).json({ success: false, message: 'Verify the registered admin email before restoring.' });
    }
    try {
        const bytes = parseArchive(req.body);
        if (record.digest !== digest(bytes)) {
            return res.status(403).json({ success: false, message: 'The selected backup changed. Verify the email again.' });
        }
        pending.delete(challenge);
        const result = await tenantBackup_service_1.TenantBackupService.restoreFambakBackup(req.propertyDb, bytes, {
            scope: 'OUTLET', selectedOutletCode: record.outlet,
            targetOutletCode: record.outlet, overwriteExisting: true
        });
        return res.json({ success: true, outlet_code: result.restoredOutletCode || record.outlet, details: result });
    }
    catch (error) {
        return res.status(400).json({ success: false, message: error.message || 'Backup restore failed.' });
    }
}
