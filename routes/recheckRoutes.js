const express = require('express');
const router = express.Router();
const RecheckRequest = require('../models/RecheckRequest');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { isValidMongoId } = require('../utils/security');

// Submit a new OMR recheck / doubt request (student or staff)
router.post('/recheck-requests', requireAuth, async (req, res) => {
    try {
        const user = req.user || (req.session && req.session.user) || {};
        const paperId = String((req.body && req.body.paperId) || '').trim();
        const paperTitle = String((req.body && req.body.paperTitle) || '').trim();
        const submissionId = String((req.body && req.body.submissionId) || '').trim();
        const rollNumber = String((user.role === 'student' ? (user.rollnumber || user.username) : (req.body && req.body.rollNumber)) || '').trim();
        const studentName = String(user.fullName || user.username || (req.body && req.body.studentName) || '').trim();
        const questionNumber = Number(req.body && req.body.questionNumber);
        const claimedAnswer = String((req.body && req.body.claimedAnswer) || '').trim();
        const reason = String((req.body && req.body.reason) || '').trim();

        if (!paperId || !rollNumber || !Number.isInteger(questionNumber) || questionNumber < 1 || !reason) {
            return res.status(400).json({ success: false, error: 'Paper, roll number, valid question number, and reason are required.' });
        }

        const doc = await RecheckRequest.create({
            paperId,
            paperTitle,
            submissionId,
            rollNumber,
            studentName,
            questionNumber,
            claimedAnswer,
            reason
        });

        return res.json({ success: true, request: doc });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message || 'Could not submit recheck request.' });
    }
});

// Admin Review Queue page
router.get('/recheck-requests', requireAdmin, async (req, res) => {
    try {
        const statusFilter = String(req.query.status || 'all').toLowerCase();
        const query = ['pending', 'approved', 'rejected'].includes(statusFilter) ? { status: statusFilter } : {};
        const requests = await RecheckRequest.find(query).sort({ status: 1, createdAt: -1 }).lean();
        const counts = {
            all: await RecheckRequest.countDocuments(),
            pending: await RecheckRequest.countDocuments({ status: 'pending' }),
            approved: await RecheckRequest.countDocuments({ status: 'approved' }),
            rejected: await RecheckRequest.countDocuments({ status: 'rejected' })
        };
        res.render('recheck_requests', { requests, counts, statusFilter });
    } catch (err) {
        res.status(500).send('Error loading recheck requests: ' + err.message);
    }
});

// Resolve a recheck request (approve or reject)
router.post('/recheck-requests/:id/resolve', requireAdmin, async (req, res) => {
    try {
        if (!isValidMongoId(req.params.id)) {
            return res.status(400).json({ success: false, error: 'Invalid request ID.' });
        }
        const status = String((req.body && req.body.status) || '').trim().toLowerCase();
        if (!['approved', 'rejected'].includes(status)) {
            return res.status(400).json({ success: false, error: 'Status must be approved or rejected.' });
        }
        const adminNote = String((req.body && req.body.adminNote) || '').trim();
        const user = req.user || (req.session && req.session.user) || {};
        const updated = await RecheckRequest.findByIdAndUpdate(
            req.params.id,
            {
                status,
                adminNote,
                resolvedBy: user.fullName || user.username || 'admin',
                resolvedAt: new Date()
            },
            { new: true }
        );
        if (!updated) {
            return res.status(404).json({ success: false, error: 'Recheck request not found.' });
        }
        return res.json({ success: true, request: updated });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message || 'Could not update request.' });
    }
});

module.exports = router;
