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
    getAllFolders,
    addFolder,
    renameFolder,
    removeFolder,
    movePaperToFolder,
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
    const folders = getAllFolders();
    const activePaper = getActiveConfig();
    res.render(path.join(__dirname, 'views', 'index.ejs'), {
        config: activePaper,
        papers: papers,
        folders: folders,
        envUrl: getEnvUrl(),
        message: req.query.message || null,
        error: req.query.error || null,
        appsScriptCode
    });
});

// Folder Management APIs for Ordinary Portal
router.post('/folders', (req, res) => {
    const name = String((req.body && req.body.name) || '').trim();
    if (!name) return res.status(400).json({ success: false, error: 'Folder name is required.' });
    addFolder(name);
    return res.json({ success: true, folders: getAllFolders() });
});

router.put('/folders', (req, res) => {
    const oldName = String((req.body && req.body.oldName) || '').trim();
    const newName = String((req.body && req.body.newName) || '').trim();
    if (!oldName || !newName) return res.status(400).json({ success: false, error: 'Both old and new folder names are required.' });
    renameFolder(oldName, newName);
    return res.json({ success: true, folders: getAllFolders() });
});

router.delete('/folders', (req, res) => {
    const name = String((req.body && req.body.name) || '').trim();
    if (!name) return res.status(400).json({ success: false, error: 'Folder name is required.' });
    removeFolder(name);
    return res.json({ success: true, folders: getAllFolders() });
});

router.post('/paper/:id/move-folder', (req, res) => {
    const folder = String((req.body && req.body.folder) || 'General').trim() || 'General';
    const moved = movePaperToFolder(req.params.id, folder);
    if (!moved) return res.status(404).json({ success: false, error: 'Paper not found.' });
    return res.json({ success: true, paper: moved, folders: getAllFolders() });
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

// Helper to fetch and normalize ordinary paper results
async function loadNormalizedOrdinaryResults(paperId) {
    const paper = getPaperById(paperId);
    const resultData = await fetchResultsFromSheet(paper.title || paperId);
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
    return { paper, headers, rows: normalizedRows, source: resultData.source || 'sheet' };
}

function getRankwiseRows(rows) {
    const sorted = [...rows].sort((a, b) => (Number(b['Total Marks']) || 0) - (Number(a['Total Marks']) || 0));
    let lastScore = null;
    let lastRank = 0;
    return sorted.map((r, idx) => {
        const score = Number(r['Total Marks']) || 0;
        const rank = (lastScore !== null && score === lastScore) ? lastRank : (idx + 1);
        lastScore = score;
        lastRank = rank;
        return { Rank: rank, ...r };
    });
}

function escapeCsvCell(val) {
    const str = (val === undefined || val === null) ? '' : String(val);
    if (/[",\r\n]/.test(str)) {
        return '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
}

// 5. View Results directly on Ordinary Portal frontend
router.get('/paper/:id/results', async (req, res) => {
    try {
        const { paper, headers, rows, source } = await loadNormalizedOrdinaryResults(req.params.id);
        res.render(path.join(__dirname, 'views', 'results.ejs'), {
            paper,
            headers,
            rows,
            source,
            message: req.query.message || null,
            error: req.query.error || null
        });
    } catch (err) {
        console.error('[Ordinary Checker Results Error]:', err);
        res.redirect('/ordinary?error=' + encodeURIComponent('Could not load results: ' + err.message));
    }
});

// 5B. Export Ordinary Results as CSV (Excel)
router.get('/paper/:id/results/export-csv', async (req, res) => {
    try {
        const { paper, headers, rows } = await loadNormalizedOrdinaryResults(req.params.id);
        const exportHeaders = ['Rank', ...headers.filter(h => h !== 'Timestamp')];
        const rankedRows = getRankwiseRows(rows);
        const lines = [exportHeaders.map(escapeCsvCell).join(',')];
        rankedRows.forEach(r => {
            lines.push(exportHeaders.map(h => escapeCsvCell(r[h])).join(','));
        });
        const safeName = String(paper.title || 'results').replace(/[^a-zA-Z0-9_-]+/g, '_');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}_Results.csv"`);
        res.send('\uFEFF' + lines.join('\r\n'));
    } catch (err) {
        console.error('[Ordinary Checker CSV Export Error]:', err);
        res.status(500).send('Failed to export CSV: ' + err.message);
    }
});

// 5C. Export Ordinary Results as PDF
router.get('/paper/:id/results/export-pdf', async (req, res) => {
    try {
        const PDFDocument = require('pdfkit');
        const { paper, headers, rows } = await loadNormalizedOrdinaryResults(req.params.id);
        const exportHeaders = ['Rank', ...headers.filter(h => h !== 'Timestamp')];
        const rankedRows = getRankwiseRows(rows);
        const safeName = String(paper.title || 'results').replace(/[^a-zA-Z0-9_-]+/g, '_');

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}_Results.pdf"`);

        const doc = new PDFDocument({ size: 'A4', layout: exportHeaders.length > 6 ? 'landscape' : 'portrait', margin: 32, bufferPages: true });
        doc.pipe(res);

        // Paper title only at top
        doc.font('Helvetica-Bold').fontSize(15).fillColor('#0F172A').text(String(paper.title || 'Exam Results'), { align: 'center' });
        doc.moveDown(0.75);

        const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
        const colCount = Math.max(1, exportHeaders.length);
        const colW = usableWidth / colCount;
        const rowH = 22;

        function drawHeader(yPos) {
            doc.save();
            doc.rect(doc.page.margins.left, yPos, usableWidth, rowH).fill('#1E293B');
            doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(8.5);
            exportHeaders.forEach((h, i) => {
                doc.text(String(h), doc.page.margins.left + i * colW + 4, yPos + 7, { width: colW - 8, align: i === 1 ? 'left' : 'center', ellipsis: true, lineBreak: false });
            });
            doc.restore();
            return yPos + rowH;
        }

        let y = drawHeader(doc.y);
        doc.font('Helvetica').fontSize(8.5);

        rankedRows.forEach((r, idx) => {
            if (y + rowH > doc.page.height - doc.page.margins.bottom - 20) {
                doc.addPage();
                y = drawHeader(doc.page.margins.top);
            }
            if (idx % 2 === 1) {
                doc.save();
                doc.rect(doc.page.margins.left, y, usableWidth, rowH).fill('#F8FAFC');
                doc.restore();
            }
            doc.save();
            doc.strokeColor('#CBD5E1').lineWidth(0.5).rect(doc.page.margins.left, y, usableWidth, rowH).stroke();
            doc.fillColor('#0F172A').font('Helvetica').fontSize(8.5);
            exportHeaders.forEach((h, i) => {
                const v = (r[h] !== undefined && r[h] !== null && r[h] !== '') ? String(r[h]) : '-';
                doc.text(v, doc.page.margins.left + i * colW + 4, y + 7, { width: colW - 8, align: i === 1 ? 'left' : 'center', ellipsis: true, lineBreak: false });
            });
            doc.restore();
            y += rowH;
        });

        const range = doc.bufferedPageRange();
        for (let p = 0; p < range.count; p++) {
            doc.switchToPage(range.start + p);
            const prevBottom = doc.page.margins.bottom;
            doc.page.margins.bottom = 0;
            doc.font('Helvetica').fontSize(8).fillColor('#64748B')
                .text(`Page ${p + 1} of ${range.count}`, doc.page.margins.left, doc.page.height - 20, { width: usableWidth, align: 'center', lineBreak: false });
            doc.page.margins.bottom = prevBottom;
        }

        doc.end();
    } catch (err) {
        console.error('[Ordinary Checker PDF Export Error]:', err);
        res.status(500).send('Failed to export PDF: ' + err.message);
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
