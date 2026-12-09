const crypto = require('crypto');
const Paper = require('../models/Paper');
const Submission = require('../models/Submission');
const Folder = require('../models/Folder');
const User = require('../models/User');
const brevoMailPool = require('../utils/brevoMailPool');
const { isApiRequest } = require('./auth');
const { isValidId, isValidMongoId } = require('../utils/security');
const { getPaperById: getOrdinaryPaperById } = require('../ordinary_checking/googleSheetService');

const ALLOWED_ACTION_TYPES = new Set(['paper', 'submission', 'folder', 'user', 'ordinary_paper']);

function maskEmail(email) {
    if (!email || typeof email !== 'string' || !email.includes('@')) return 'admin@email';
    const [local, domain] = email.trim().split('@');
    if (!local) return `***@${domain}`;
    if (local.length <= 2) {
        return `${local[0]}*@${domain}`;
    }
    return `${local[0]}${'*'.repeat(Math.min(5, Math.max(2, local.length - 2)))}${local.slice(-1)}@${domain}`;
}

async function resolveDeleteTarget(req, actionType, rawTargetId) {
    const idStr = String(rawTargetId || '').trim();
    if (!idStr) {
        return { errorStatus: 400, errorMessage: 'Missing target identifier for deletion.' };
    }

    if (actionType === 'paper') {
        let decoded = idStr;
        try { decoded = decodeURIComponent(idStr); } catch (e) { }
        if (!isValidId(idStr) && !isValidId(decoded)) {
            return { errorStatus: 400, errorMessage: 'Invalid paper identifier.' };
        }
        const paper = await Paper.findById(idStr) || await Paper.findOne({ _id: decoded });
        if (!paper) {
            return { errorStatus: 404, errorMessage: 'Paper not found.' };
        }
        const pIdStr = String(paper._id);
        const subCount = await Submission.countDocuments({
            $or: [
                { paper_id: pIdStr },
                { paper_id: paper._id },
                { paperId: pIdStr },
                { paperId: paper._id }
            ]
        });
        return {
            dbId: pIdStr,
            actionLabel: 'Delete Exam Paper & All Results',
            targetLabel: paper.title || pIdStr,
            impactSummary: `Permanently deletes "${paper.title}", ${subCount} student submission(s), and all Cloudinary OMR images.`
        };
    }

    if (actionType === 'submission') {
        if (!isValidId(idStr)) {
            return { errorStatus: 400, errorMessage: 'Invalid submission identifier.' };
        }
        const sub = await Submission.findById(idStr);
        if (!sub) {
            return { errorStatus: 404, errorMessage: 'Submission not found.' };
        }
        const roll = String(sub.rollnumber || sub.rollNumber || 'UNKNOWN').trim();
        const namePart = (sub.studentName && sub.studentName.trim()) ? ` (${sub.studentName.trim()})` : '';
        return {
            dbId: String(sub._id),
            actionLabel: 'Delete Student OMR Submission',
            targetLabel: `Roll ${roll}${namePart}`,
            impactSummary: `Permanently deletes the graded OMR copy and Cloudinary scan image for Roll ${roll}${namePart}.`
        };
    }

    if (actionType === 'folder') {
        let decoded = idStr;
        try { decoded = decodeURIComponent(idStr); } catch (e) { }
        const folder = await Folder.findById(idStr).catch(() => null)
            || await Folder.findOne({ _id: decoded }).catch(() => null)
            || await Folder.findOne({ name: decoded });
        if (!folder) {
            return { errorStatus: 404, errorMessage: 'Folder not found.' };
        }
        return {
            dbId: String(folder._id),
            actionLabel: 'Delete Folder / Batch',
            targetLabel: folder.name || String(folder._id),
            impactSummary: `Permanently deletes the folder "${folder.name}" from the portal.`
        };
    }

    if (actionType === 'user') {
        if (!isValidMongoId(idStr)) {
            return { errorStatus: 400, errorMessage: 'Invalid user identifier.' };
        }
        const targetUser = await User.findById(idStr);
        if (!targetUser) {
            return { errorStatus: 404, errorMessage: 'User account not found.' };
        }
        if (req.user && String(targetUser._id) === String(req.user._id)) {
            return { errorStatus: 400, errorMessage: 'You cannot delete your own signed-in account.' };
        }
        if (targetUser.role === 'admin') {
            const adminCount = await User.countDocuments({ role: 'admin' });
            if (adminCount <= 1) {
                return { errorStatus: 400, errorMessage: 'Cannot delete the last remaining Admin account.' };
            }
        }
        const namePart = (targetUser.fullName && targetUser.fullName.trim()) ? ` (${targetUser.fullName.trim()})` : '';
        return {
            dbId: String(targetUser._id),
            actionLabel: 'Delete User Account',
            targetLabel: `@${targetUser.username}${namePart}`,
            impactSummary: `Permanently deletes the ${targetUser.role} account @${targetUser.username}.`
        };
    }

    if (actionType === 'ordinary_paper') {
        const ordPaper = getOrdinaryPaperById(idStr);
        if (!ordPaper) {
            return { errorStatus: 404, errorMessage: 'Ordinary paper not found.' };
        }
        return {
            dbId: String(ordPaper.id || idStr),
            actionLabel: 'Delete Ordinary Portal Paper',
            targetLabel: ordPaper.title || idStr,
            impactSummary: `Removes paper "${ordPaper.title || idStr}" from the Ordinary OMR portal list.`
        };
    }

    return { errorStatus: 400, errorMessage: 'Unsupported deletion type.' };
}

async function issueDeleteVerificationOtp(req, actionType, rawTargetId) {
    if (!ALLOWED_ACTION_TYPES.has(actionType)) {
        return { status: 400, error: 'Unsupported deletion action type.' };
    }
    if (!req.session) {
        return { status: 500, error: 'Session unavailable. Please refresh the page and sign in again.' };
    }

    const resolved = await resolveDeleteTarget(req, actionType, rawTargetId);
    if (resolved.errorStatus) {
        return { status: resolved.errorStatus, error: resolved.errorMessage };
    }

    const destEmail =
        (req.user && req.user.email && req.user.email.trim()) ||
        (process.env.ADMIN_EMAIL && process.env.ADMIN_EMAIL.trim()) ||
        '';

    if (!destEmail) {
        return {
            status: 400,
            error: 'No administrator email address is configured to send deletion verification codes.'
        };
    }

    // Prevent accidental duplicate mail bursts for the exact same target within 30 seconds
    const existing = req.session.pendingDeleteVerification;
    if (
        existing &&
        existing.actionType === actionType &&
        (existing.targetId === String(rawTargetId) || existing.resolvedDbId === resolved.dbId) &&
        existing.createdAt &&
        (Date.now() - existing.createdAt) < 30 * 1000
    ) {
        const waitSec = Math.ceil((30 * 1000 - (Date.now() - existing.createdAt)) / 1000);
        return {
            status: 429,
            error: `Verification email was just sent. Please wait ${waitSec} second(s) before requesting another.`
        };
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');

    const requestedBy = req.user
        ? `${req.user.fullName || req.user.username} (@${req.user.username})`
        : 'Portal Operator';

    await brevoMailPool.sendDeleteVerificationOtpEmail({
        toEmail: destEmail,
        toName: (req.user && (req.user.fullName || req.user.username)) || 'Administrator',
        otp,
        actionLabel: resolved.actionLabel,
        targetLabel: resolved.targetLabel,
        impactSummary: resolved.impactSummary,
        requestedBy,
        expiresMinutes: 10
    });

    req.session.pendingDeleteVerification = {
        otpHash,
        actionType,
        targetId: String(rawTargetId),
        resolvedDbId: resolved.dbId,
        targetLabel: resolved.targetLabel,
        destEmail,
        expiresAt: Date.now() + 10 * 60 * 1000,
        attempts: 0,
        createdAt: Date.now()
    };

    if (typeof req.session.save === 'function') {
        await new Promise((resolve, reject) => {
            req.session.save(err => (err ? reject(err) : resolve()));
        });
    }

    return {
        status: 200,
        data: {
            success: true,
            emailHint: maskEmail(destEmail),
            actionLabel: resolved.actionLabel,
            targetLabel: resolved.targetLabel,
            impactSummary: resolved.impactSummary
        }
    };
}

function requireDeleteEmailVerification(actionType) {
    return (req, res, next) => {
        const wantsJson = isApiRequest(req) ||
            (req.headers.accept && req.headers.accept.includes('application/json')) ||
            req.method === 'DELETE';

        const sendFail = (status, code, msg) => {
            if (wantsJson) {
                return res.status(status).json({ success: false, error: msg, code });
            }
            if (actionType === 'user') {
                return res.redirect('/users?error=' + encodeURIComponent(msg));
            }
            if (actionType === 'ordinary_paper') {
                return res.redirect('/ordinary?error=' + encodeURIComponent(msg));
            }
            return res.status(status).render('error', { message: msg });
        };

        if (!req.session) {
            return sendFail(403, 'DELETE_EMAIL_VERIFICATION_REQUIRED', 'Session required for email-verified deletion.');
        }

        const providedOtp = String(
            req.headers['x-delete-otp'] ||
            (req.body && req.body.deleteOtp) ||
            (req.query && req.query.deleteOtp) ||
            ''
        ).trim();

        if (!providedOtp) {
            return sendFail(
                403,
                'DELETE_EMAIL_VERIFICATION_REQUIRED',
                'Email verification OTP is required before deleting this item.'
            );
        }

        if (!/^\d{6}$/.test(providedOtp)) {
            return sendFail(
                400,
                'DELETE_OTP_INVALID_FORMAT',
                'Please enter a valid 6-digit verification code from your email.'
            );
        }

        const sessionRecord = req.session.pendingDeleteVerification;
        if (!sessionRecord || sessionRecord.actionType !== actionType) {
            return sendFail(
                403,
                'DELETE_OTP_MISSING',
                'No active email verification session found for this deletion. Please request a verification email first.'
            );
        }

        const reqParamId = String(req.params.id || '').trim();
        let decodedParamId = reqParamId;
        try { decodedParamId = decodeURIComponent(reqParamId); } catch (e) { }

        const matchesTarget = (
            reqParamId === sessionRecord.targetId ||
            decodedParamId === sessionRecord.targetId ||
            reqParamId === sessionRecord.resolvedDbId ||
            decodedParamId === sessionRecord.resolvedDbId
        );

        if (!matchesTarget) {
            return sendFail(
                403,
                'DELETE_OTP_MISMATCH',
                'This verification code was issued for a different item. Please request a fresh verification email.'
            );
        }

        if (Date.now() > Number(sessionRecord.expiresAt || 0)) {
            delete req.session.pendingDeleteVerification;
            return sendFail(
                400,
                'DELETE_OTP_EXPIRED',
                'The verification code has expired. Please request a new verification email.'
            );
        }

        const providedHash = crypto.createHash('sha256').update(providedOtp).digest('hex');
        let isValid = false;
        try {
            const expectedBuf = Buffer.from(String(sessionRecord.otpHash || ''), 'hex');
            const providedBuf = Buffer.from(providedHash, 'hex');
            isValid = (expectedBuf.length === 32 && providedBuf.length === 32 && crypto.timingSafeEqual(expectedBuf, providedBuf));
        } catch (e) {
            isValid = false;
        }

        if (!isValid) {
            sessionRecord.attempts = (Number(sessionRecord.attempts) || 0) + 1;
            const remaining = Math.max(0, 5 - sessionRecord.attempts);
            if (remaining === 0) {
                delete req.session.pendingDeleteVerification;
                return sendFail(
                    400,
                    'DELETE_OTP_EXHAUSTED',
                    'Too many incorrect verification attempts. The code has been invalidated; please request a new verification email.'
                );
            }
            return sendFail(
                400,
                'DELETE_OTP_INVALID',
                `Invalid verification code. ${remaining} attempt(s) remaining.`
            );
        }

        // Valid one-time verification: consume immediately and proceed with deletion
        delete req.session.pendingDeleteVerification;
        return next();
    };
}

module.exports = {
    ALLOWED_ACTION_TYPES,
    issueDeleteVerificationOtp,
    requireDeleteEmailVerification
};
