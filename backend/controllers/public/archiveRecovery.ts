import { createHash, randomBytes, randomInt } from 'node:crypto';
import { TenantBackupService } from '../../services/tenantBackup.service';
import { sendEmail } from '../../modules/emailService';
import { sendToGoogleScript } from '../../modules/driveService';

const sysConfig = require('../../utils/configManager');
const { isCloudEnvironment } = require('../../utils/backupTracker');
const ttl = 10 * 60 * 1000;
const pending = new Map<string, {
    outlet: string; digest: string; otp: string; expires: number;
    sentAt: number; attempts: number; verified: boolean;
}>();

function parseArchive(body: any): Buffer {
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

function digest(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
}

async function registeredEmail(db: any, code: string): Promise<string> {
    const [rows] = await db.query(
        'SELECT contact_email FROM outlets WHERE UPPER(outlet_code) = $1 AND is_active = true',
        { bind: [code] }
    );
    if (rows[0]?.contact_email) return String(rows[0].contact_email).trim().toLowerCase();
    if (!sysConfig.scriptUrl || !sysConfig.sheetId) return '';
    const cloud = await sendToGoogleScript({
        action: 'verify_and_get_client', outletCode: code,
        rootFolderId: sysConfig.rootFolderId, sheetId: sysConfig.sheetId
    });
    if (String(cloud?.client?.outlet_code || '').trim().toUpperCase() !== code) return '';
    return String(cloud.client.contact_email || '').trim().toLowerCase();
}

export async function requestArchiveOtp(req: any, res: any) {
    if (isCloudEnvironment()) return res.status(403).json({ success: false, message: 'Use Local Server for setup recovery.' });
    try {
        const bytes = parseArchive(req.body);
        const manifest = await TenantBackupService.inspectBackupManifest(bytes);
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
            if (request.expires <= now) pending.delete(id);
            else if (request.outlet === outlet && now - request.sentAt < 60_000) {
                return res.status(429).json({ success: false, message: 'Wait one minute before requesting another code.' });
            }
        }
        const id = randomBytes(32).toString('hex');
        const otp = String(randomInt(100000, 1000000));
        pending.set(id, { outlet, otp, digest: digest(bytes), attempts: 0, sentAt: now, expires: now + ttl, verified: false });
        try {
            if (await sendEmail(email, 'Famalth Lynx backup restore code',
                '<p>Your backup restore code is <strong>' + otp + '</strong>. It expires in ten minutes.</p>') !== true) {
                throw new Error('Mail delivery failed.');
            }
        } catch {
            pending.delete(id);
            throw new Error('Unable to send the restore code to the registered email.');
        }
        return res.json({ success: true, challenge: id, message: 'Code sent to the registered email.' });
    } catch (error: any) {
        return res.status(400).json({ success: false, message: error.message || 'Backup verification failed.' });
    }
}

export function verifyArchiveOtp(req: any, res: any) {
    const challenge = String(req.body?.challenge || '');
    const record = pending.get(challenge);
    if (!record || record.verified || record.expires <= Date.now()) {
        return res.status(403).json({ success: false, message: 'Request a new restore code.' });
    }
    if (String(req.body?.otp || '').trim() !== record.otp) {
        if (++record.attempts >= 5) pending.delete(challenge);
        return res.status(403).json({ success: false, message: 'Wrong or expired restore code.' });
    }
    record.verified = true;
    record.otp = '';
    return res.json({ success: true });
}

export async function restoreAuthorizedArchive(req: any, res: any) {
    if (isCloudEnvironment()) return res.status(403).json({ success: false, message: 'Use Local Server for setup recovery.' });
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
        const result = await TenantBackupService.restoreFambakBackup(req.propertyDb, bytes, {
            scope: 'OUTLET', selectedOutletCode: record.outlet,
            targetOutletCode: record.outlet, overwriteExisting: true
        });
        return res.json({ success: true, outlet_code: result.restoredOutletCode || record.outlet, details: result });
    } catch (error: any) {
        return res.status(400).json({ success: false, message: error.message || 'Backup restore failed.' });
    }
}
