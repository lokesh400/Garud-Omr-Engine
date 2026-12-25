const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { deleteVerifyLimiter } = require('../utils/security');
const {
    issueDeleteVerificationOtp,
    requireDeleteEmailVerification
} = require('../middleware/deleteVerification');
const {
    getEnvUrl,
    syncPapersFromSheet,
    getAllPapers,
    getPaperById,
    getActiveConfig,
    setActivePaper,
    deletePaper,
    deletePaperFromSheet,
    createOrUpdatePaper,
    fetchPaperFromSheet,
    saveResultToSheet,
    fetchResultsFromSheet
} = require('./googleSheetService');

const appsScriptPath = path.join(__dirname, 'GoogleAppsScript.gs');
let appsScriptCode = '';
try {
    appsScriptCode = fs.readFileSync(appsScriptPath, 'utf8');
} catch (e) {
    appsScriptCode = '// GoogleAppsScript.gs not found';
}

// 1. Dashboard: List all papers and show active paper (syncs live from Google Sheet)
router.get('/', async (req, res) => {
    try {
        await syncPapersFromSheet();
    } catch (e) {
        console.warn('[Ordinary Checker] Notice syncing on index load:', e.message);
    }
    const papers = getAllPapers();
    const activePaper = getActiveConfig();
    res.render(path.join(__dirname, 'views', 'index.ejs'), {
        config: activePaper,
        papers: papers,
        envUrl: getEnvUrl(),
        message: req.query.message || null,
        error: req.query.error || null,
        appsScriptCode
    });
});

// 2. Create Paper Form
router.get('/paper/new', (req, res) => {
    res.render(path.join(__dirname, 'views', 'create_paper.ejs'), {
        paper: null,
        isNew: true
    });
});

// 3. Edit Paper Form
router.get('/paper/:id/edit', (req, res) => {
    const paper = getPaperById(req.params.id);
    res.render(path.join(__dirname, 'views', 'create_paper.ejs'), {
        paper: paper,
        isNew: false
    });
});

// 4. Process Paper Creation / Update (saves locally and creates dedicated tabs in Google Sheet)
router.post('/paper/new', async (req, res) => {
    try {
        const paperId = String((req.body && req.body.paperId) || '').trim();
        const title = String((req.body && req.body.title) || 'Ordinary Assessment').trim();
        const subject = String((req.body && req.body.subject) || 'General').trim();
        const totalQuestions = Number((req.body && req.body.totalQuestions) || 180);

        let sections = [];
        const rawSections = req.body && req.body.sectionsJson;
        if (typeof rawSections === 'string' && rawSections.trim() !== '') {
            try {
                sections = JSON.parse(rawSections);
            } catch (e) {
                console.warn('[Ordinary Checker] Invalid sections JSON:', e.message);
            }
        }

        let answerKey = {};
        const rawKey = req.body && req.body.answerKeyJson;
        if (typeof rawKey === 'string' && rawKey.trim() !== '') {
            try {
                answerKey = JSON.parse(rawKey);
            } catch (e) {
                console.warn('[Ordinary Checker] Invalid answerKey JSON:', e.message);
            }
        }

        const outcome = await createOrUpdatePaper({
            id: paperId || undefined,
            title,
            subject,
            totalQuestions,
            sections,
            answerKey
        });

        const syncMsg = outcome.cloudSynced
            ? `Paper "${outcome.paper.title}" saved! Created sheet tabs: "Key - ${outcome.paper.title}" and "Results - ${outcome.paper.title}".`
            : `Paper "${outcome.paper.title}" saved locally. (Ready for scanning)`;

        res.redirect('/ordinary?message=' + encodeURIComponent(syncMsg));
    } catch (err) {
        console.error('[Ordinary Checker Create Paper Error]:', err);
        res.redirect('/ordinary?error=' + encodeURIComponent(err.message));
    }
});

// 5. View Results directly on Ordinary Portal frontend
router.get('/paper/:id/results', async (req, res) => {
    try {
        const paper = getPaperById(req.params.id);
        const resultData = await fetchResultsFromSheet(paper.title || req.params.id);
        const rows = Array.isArray(resultData.rows) ? resultData.rows : [];
        let headers = Array.isArray(resultData.headers) ? resultData.headers : [];
        if (headers.length === 0 && rows.length > 0) {
            const first = rows[0];
            if (first.sectionMarks && typeof first.sectionMarks === 'object') {
                headers = ['Timestamp', 'Student Name', 'Roll Number', ...Object.keys(first.sectionMarks), 'Total Marks', 'Max Marks', 'Percentage'];
            } else {
                headers = Object.keys(first);
            }
        }
        const normalizedRows = rows.map(r => {
            if (r && r.sectionMarks && typeof r.sectionMarks === 'object' && !r['Student Name']) {
                return {
                    'Timestamp': r.timestamp || '-',
                    'Student Name': r.studentName || '-',
                    'Roll Number': r.rollNumber || '-',
                    ...r.sectionMarks,
                    'Total Marks': r.totalMarks !== undefined ? r.totalMarks : 0,
                    'Max Marks': r.maxMarks !== undefined ? r.maxMarks : 0,
                    'Percentage': r.percentage || '0%'
                };
            }
            return r || {};
        });
        res.render(path.join(__dirname, 'views', 'results.ejs'), {
            paper,
            headers,
            rows: normalizedRows,
            source: resultData.source || 'sheet',
            message: req.query.message || null,
            error: req.query.error || null
        });
    } catch (err) {
        console.error('[Ordinary Checker Results Error]:', err);
        res.redirect('/ordinary?error=' + encodeURIComponent('Could not load results: ' + err.message));
    }
});

// 6. Request Email Verification OTP for Ordinary Paper Deletion
router.post('/delete-verify/request', deleteVerifyLimiter.middleware((req) => {
    return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}, (req, res, msg) => res.status(429).json({ success: false, error: msg })), async (req, res) => {
    try {
        if (!req.session) {
            return res.status(400).json({ success: false, error: 'Session required for email verification.' });
        }
        if (req.user && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, error: 'Administrator access required.' });
        }
        const targetId = String((req.body && req.body.targetId) || '').trim();
        const outcome = await issueDeleteVerificationOtp(req, 'ordinary_paper', targetId);
        if (outcome.status !== 200) {
            return res.status(outcome.status).json({ success: false, error: outcome.error });
        }
        return res.json(outcome.data);
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message || 'Could not send deletion verification email.' });
    }
});

// 7. Delete Paper (Email OTP verified when session active)
router.post('/paper/:id/delete', (req, res, next) => {
    if (!req.session) return next();
    if (req.user && req.user.role !== 'admin') {
        const wantsJson = req.headers.accept && req.headers.accept.includes('application/json');
        if (wantsJson) return res.status(403).json({ success: false, error: 'Administrator access required.' });
        return res.redirect('/ordinary?error=' + encodeURIComponent('Administrator access required.'));
    }
    return requireDeleteEmailVerification('ordinary_paper')(req, res, next);
}, async (req, res) => {
    const deleted = deletePaper(req.params.id);
    const titleToDelete = deleted ? deleted.title : req.params.id;
    let sheetMsg = '';
    try {
        const sheetOutcome = await deletePaperFromSheet(titleToDelete);
        if (sheetOutcome && sheetOutcome.success) {
            sheetMsg = ' and its Google Sheet results tab';
        }
    } catch (e) {
        console.warn('[Ordinary Checker] Sheet delete warning:', e.message);
    }
    const msg = `Paper "${titleToDelete}"${sheetMsg} removed.`;
    const wantsJson = req.headers.accept && req.headers.accept.includes('application/json');
    if (wantsJson) {
        return res.json({ success: true, message: msg });
    }
    res.redirect('/ordinary?message=' + encodeURIComponent(msg));
});

// 7. Force Sync / Refresh from Google Sheet
router.post('/sync-sheet', async (req, res) => {
    try {
        const papers = await syncPapersFromSheet(true);
        res.redirect('/ordinary?message=' + encodeURIComponent(`Refreshed directly from Google Sheet tabs (${papers.length} paper(s) found).`));
    } catch (err) {
        res.redirect('/ordinary?error=' + encodeURIComponent('Could not sync: ' + err.message));
    }
});

// Helper to prepare scanner/evaluator render data
function preparePaperRenderData(targetId, queryImage = '') {
    const targetPaper = getPaperById(targetId);
    const allPapers = getAllPapers();
    const paper = {
        ...targetPaper,
        _id: targetPaper.id || 'ordinary',
        numQuestions: targetPaper.totalQuestions || 180
    };
    return {
        config: paper,
        paper: paper,
        allPapers: allPapers,
        imagePath: queryImage,
        answerKey: JSON.stringify(paper.answerKey || {}).replace(/</g, '\\u003c')
    };
}

// 8. Live Camera Scanner Views
router.get('/scanner', (req, res) => {
    const data = preparePaperRenderData(req.query.paperId);
    res.render(path.join(__dirname, 'views', 'scanner.ejs'), data);
});

router.get('/paper/:id/scanner', (req, res) => {
    const data = preparePaperRenderData(req.params.id);
    res.render(path.join(__dirname, 'views', 'scanner.ejs'), data);
});

// 9. File Upload / Image Evaluator Views
router.get('/evaluator', (req, res) => {
    const data = preparePaperRenderData(req.query.paperId, req.query.image || '');
    res.render(path.join(__dirname, 'views', 'evaluator.ejs'), data);
});

router.get('/paper/:id/evaluator', (req, res) => {
    const data = preparePaperRenderData(req.params.id, req.query.image || '');
    res.render(path.join(__dirname, 'views', 'evaluator.ejs'), data);
});

// 10. API endpoint to save result to Google Sheet under that paper's results tab
router.post('/api/save-result', async (req, res) => {
    try {
        if (!req.body) {
            return res.status(400).json({ error: 'Missing request body' });
        }

        const { studentName, rollNumber, totalMarks, maxMarks, sectionMarks, paperId, paperTitle } = req.body;
        if (!studentName || !String(studentName).trim()) {
            return res.status(400).json({ error: 'Student name is required' });
        }

        console.log(`[Ordinary Checker] Saving result for student "${studentName}" (Marks: ${totalMarks}) under paper "${paperTitle || paperId || 'Active'}" to Google Sheet...`);

        const saveOutcome = await saveResultToSheet({
            paperId,
            paperTitle,
            studentName: String(studentName).trim(),
            rollNumber: String(rollNumber || '-').trim(),
            totalMarks: totalMarks,
            maxMarks: maxMarks,
            sectionMarks: sectionMarks || {}
        });

        res.json({
            success: true,
            message: saveOutcome.message,
            studentName: saveOutcome.studentName,
            totalMarks: saveOutcome.totalMarks,
            paperTitle: saveOutcome.paperTitle
        });
    } catch (err) {
        console.error('[Ordinary Checker Save Error]:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// 11. API endpoints to retrieve paper(s)
router.get('/api/paper', (req, res) => {
    const paper = getPaperById(req.query.paperId);
    res.json({ success: true, paper });
});

router.get('/api/papers', (req, res) => {
    const papers = getAllPapers();
    res.json({ success: true, papers });
});

module.exports = router;
