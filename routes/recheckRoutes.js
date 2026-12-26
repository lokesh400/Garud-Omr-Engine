const express = require('express');
const router = express.Router();
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { getEnvUrl } = require('../ordinary_checking/googleSheetService');

function getSheetUrl() {
    return getEnvUrl();
}

// Submit a new OMR Question Report directly to Google Sheets (zero DB storage)
router.post('/recheck-requests', requireAuth, async (req, res) => {
    try {
        const sheetUrl = getSheetUrl();
        if (!sheetUrl || !sheetUrl.includes('script.google.com/macros/s/')) {
            return res.status(503).json({ success: false, error: 'Google Sheet URL is not configured.' });
        }
        const user = req.user || (req.session && req.session.user) || {};
        const paperId = String((req.body && req.body.paperId) || '').trim();
        const paperTitle = String((req.body && req.body.paperTitle) || '').trim();
        const rollNumber = String((user.role === 'student' ? (user.rollnumber || user.username) : (req.body && req.body.rollNumber)) || '').trim();
        const studentName = String(user.fullName || user.username || (req.body && req.body.studentName) || '').trim();
        const questionNumber = Number(req.body && req.body.questionNumber);
        const claimedAnswer = String((req.body && req.body.claimedAnswer) || '').trim().toUpperCase();

        if (!paperId || !rollNumber || !Number.isInteger(questionNumber) || questionNumber < 1 || !['A', 'B', 'C', 'D', 'BONUS'].includes(claimedAnswer)) {
            return res.status(400).json({ success: false, error: 'Valid paper, question number, and one option (A, B, C, D, or BONUS) are required.' });
        }

        const response = await fetch(sheetUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                action: 'saveReport',
                paperId,
                paperTitle,
                rollNumber,
                studentName,
                questionNumber,
                claimedAnswer
            }),
            signal: AbortSignal.timeout(15000)
        });
        const data = await response.json();
        if (!response.ok || !data || !data.success) {
            throw new Error((data && data.error) || 'Google Sheet did not accept the report.');
        }

        return res.json({ success: true, message: 'Report submitted successfully.' });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message || 'Could not submit report.' });
    }
});

// Admin Review Queue page (loaded directly from Google Sheets)
router.get('/recheck-requests', requireAdmin, async (req, res) => {
    try {
        const statusFilter = String(req.query.status || 'all').toLowerCase();
        const sheetUrl = getSheetUrl();
        let allReports = [];
        if (sheetUrl && sheetUrl.includes('script.google.com/macros/s/')) {
            const sep = sheetUrl.includes('?') ? '&' : '?';
            const response = await fetch(`${sheetUrl}${sep}action=getReports`, {
                headers: { 'User-Agent': 'OMR-Checker/1.0' },
                signal: AbortSignal.timeout(12000)
            });
            const data = await response.json();
            if (data && data.success && Array.isArray(data.reports)) {
                allReports = data.reports.reverse();
            }
        }
        const counts = {
            all: allReports.length,
            pending: allReports.filter(r => r.status === 'pending').length,
            approved: allReports.filter(r => r.status === 'approved').length,
            rejected: allReports.filter(r => r.status === 'rejected').length
        };
        const requests = ['pending', 'approved', 'rejected'].includes(statusFilter)
            ? allReports.filter(r => r.status === statusFilter)
            : allReports;

        res.render('recheck_requests', { requests, counts, statusFilter });
    } catch (err) {
        res.status(500).send('Error loading reports from Google Sheets: ' + err.message);
    }
});

// Resolve a report directly in Google Sheets by rowIndex
router.post('/recheck-requests/:rowIndex/resolve', requireAdmin, async (req, res) => {
    try {
        const rowIndex = Number(req.params.rowIndex);
        if (!Number.isInteger(rowIndex) || rowIndex < 2) {
            return res.status(400).json({ success: false, error: 'Invalid sheet row index.' });
        }
        const status = String((req.body && req.body.status) || '').trim().toLowerCase();
        if (!['approved', 'rejected'].includes(status)) {
            return res.status(400).json({ success: false, error: 'Status must be approved or rejected.' });
        }
        const adminNote = String((req.body && req.body.adminNote) || '').trim();
        const sheetUrl = getSheetUrl();
        const response = await fetch(sheetUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'resolveReport', rowIndex, status, adminNote }),
            signal: AbortSignal.timeout(15000)
        });
        const data = await response.json();
        if (!response.ok || !data || !data.success) {
            throw new Error((data && data.error) || 'Could not update report in Google Sheets.');
        }
        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message || 'Could not update report.' });
    }
});

// Public JSON API for Garud Classes Parents App: fetch a student's question reports by roll number
router.get('/api/public/reports/:roll', async (req, res) => {
    try {
        const roll = String(req.params.roll || '').trim().toLowerCase();
        if (!roll) {
            return res.status(400).json({ success: false, error: 'Roll number is required.' });
        }
        const sheetUrl = getSheetUrl();
        let reports = [];
        if (sheetUrl && sheetUrl.includes('script.google.com/macros/s/')) {
            const sep = sheetUrl.includes('?') ? '&' : '?';
            const response = await fetch(`${sheetUrl}${sep}action=getReports`, {
                headers: { 'User-Agent': 'OMR-Checker/1.0' },
                signal: AbortSignal.timeout(12000)
            });
            const data = await response.json();
            if (data && data.success && Array.isArray(data.reports)) {
                reports = data.reports
                    .filter(r => String(r.rollNumber || '').trim().toLowerCase() === roll)
                    .reverse();
            }
        }
        return res.json({ success: true, reports });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message || 'Could not load reports.' });
    }
});

// Public JSON API for Garud Classes Parents App: fetch a student's evaluated OMR results by roll number
router.get('/api/public/results/:roll', async (req, res) => {
    try {
        const roll = String(req.params.roll || '').trim();
        if (!roll) {
            return res.status(400).json({ success: false, error: 'Roll number is required.' });
        }
        const Submission = require('../models/Submission');
        const Paper = require('../models/Paper');
        const escaped = roll.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const subs = await Submission.find({
            $or: [
                { rollnumber: new RegExp(`^${escaped}$`, 'i') },
                { rollNumber: new RegExp(`^${escaped}$`, 'i') }
            ]
        }).sort({ createdAt: -1 }).lean();

        const paperIds = [...new Set(subs.map(s => String(s.paper_id || s.paperId || '')).filter(Boolean))];
        const papers = await Paper.find({ _id: { $in: paperIds } }).select('title max_marks total_questions sections answer_key').lean();
        const paperMap = {};
        papers.forEach(p => { paperMap[String(p._id)] = p; });

        const results = subs.map(s => {
            const p = paperMap[String(s.paper_id || s.paperId || '')] || {};
            const sec = s.section_scores || s.sectionScores || {};
            return {
                _id: String(s._id),
                paperId: String(s.paper_id || s.paperId || ''),
                testName: p.title || s.paperTitle || 'OMR Test',
                date: s.submitted_at || s.scannedAt || s.createdAt || null,
                totalMarks: Number(s.total_marks !== undefined ? s.total_marks : (s.score || 0)),
                maxMarks: Number(s.max_marks || p.max_marks || (p.total_questions ? p.total_questions * 4 : 720)),
                percentage: Number(s.percentage || 0),
                omrImageUrl: s.cloudinary_image_url || s.omrImageUrl || '',
                sections: sec,
                correctCount: Number(s.correct_count !== undefined ? s.correct_count : (s.correct || 0)),
                wrongCount: Number(s.wrong_count !== undefined ? s.wrong_count : (s.wrong || 0)),
                blankCount: Number(s.unattempted_count !== undefined ? s.unattempted_count : (s.unattempted || 0)),
                answerKey: p.answer_key || [],
                responses: s.answers || s.responses || s.student_answers || {}
            };
        });

        return res.json({ success: true, results });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message || 'Could not load results.' });
    }
});

// Public JSON API for Garud Classes Parents App: submit a question report directly to Google Sheets
router.post('/api/public/reports', async (req, res) => {
    try {
        const sheetUrl = getSheetUrl();
        if (!sheetUrl || !sheetUrl.includes('script.google.com/macros/s/')) {
            return res.status(503).json({ success: false, error: 'Report service is not configured.' });
        }
        const paperId = String((req.body && req.body.paperId) || '').trim();
        const paperTitle = String((req.body && req.body.paperTitle) || '').trim();
        const rollNumber = String((req.body && req.body.rollNumber) || '').trim();
        const studentName = String((req.body && req.body.studentName) || rollNumber).trim();
        const questionNumber = Number(req.body && req.body.questionNumber);
        const claimedAnswer = String((req.body && req.body.claimedAnswer) || '').trim().toUpperCase();

        if (!paperId || !rollNumber || !Number.isInteger(questionNumber) || questionNumber < 1 || !['A', 'B', 'C', 'D', 'BONUS'].includes(claimedAnswer)) {
            return res.status(400).json({ success: false, error: 'Valid paper, roll number, question number, and option (A, B, C, D, or BONUS) are required.' });
        }

        const response = await fetch(sheetUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                action: 'saveReport',
                paperId,
                paperTitle,
                rollNumber,
                studentName,
                questionNumber,
                claimedAnswer
            }),
            signal: AbortSignal.timeout(15000)
        });
        const data = await response.json();
        if (!response.ok || !data || !data.success) {
            throw new Error((data && data.error) || 'Could not submit report.');
        }
        return res.json({ success: true, message: 'Report submitted successfully.' });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message || 'Could not submit report.' });
    }
});

module.exports = router;
