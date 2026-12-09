const express = require('express');
const router = express.Router();
const { requireAdmin } = require('../middleware/auth');
const { deleteVerifyLimiter } = require('../utils/security');
const { issueDeleteVerificationOtp } = require('../middleware/deleteVerification');

// Request Email OTP before performing any deletion
router.post('/api/delete-verify/request', requireAdmin, deleteVerifyLimiter.middleware((req) => {
    return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}, (req, res, msg) => {
    return res.status(429).json({ success: false, error: msg });
}), async (req, res) => {
    try {
        const actionType = String((req.body && req.body.actionType) || '').trim();
        const targetId = String((req.body && req.body.targetId) || '').trim();

        const outcome = await issueDeleteVerificationOtp(req, actionType, targetId);
        if (outcome.status !== 200) {
            return res.status(outcome.status).json({ success: false, error: outcome.error });
        }
        return res.json(outcome.data);
    } catch (err) {
        console.error('[Delete Verification Request Error]:', err);
        return res.status(500).json({
            success: false,
            error: err.message || 'Could not send deletion verification email.'
        });
    }
});

module.exports = router;
