/**
 * =========================================================================
 * GARUD OMR — DEDICATED GOOGLE SHEET WHATSAPP QUEUE SERVICE
 * =========================================================================
 * Handles asynchronous, non-blocking result dispatch:
 * 1. Formats student exam scorecards
 * 2. Saves pending records to dedicated Google Sheet (WhatsApp_Queue tab)
 * 3. Triggers background processing on the WhatsApp Server via HMAC
 * 4. Never blocks the admin on the OMR portal
 * =========================================================================
 */

const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { URL } = require('url');

const Paper = require('../models/Paper');
const Submission = require('../models/Submission');
const User = require('../models/User');
const { getSortedGradedPaperResults, buildStudentNameMap } = require('./paperService');
const { formatStudentWhatsAppMessage } = require('./whatsappResultsService');

function getQueueSheetUrl() {
    return (
        process.env.WHATSAPP_QUEUE_SHEET_URL ||
        process.env.QUEUE_SHEET_URL ||
        ''
    ).trim();
}

/**
 * Sends a cryptographically signed HMAC-SHA256 request to WhatsApp Server
 */
async function postSignedToWhatsAppServer(endpoint, payload) {
    const serverUrl = process.env.WHATSAPP_SERVER_URL;
    const apiKey = process.env.WHATSAPP_API_KEY || '';
    const hmacSecret = process.env.WHATSAPP_HMAC_SECRET || '';

    const parsedUrl = new URL(endpoint, serverUrl);
    const postData = JSON.stringify(payload || {});
    const timestamp = Date.now().toString();

    const signature = crypto
        .createHmac('sha256', hmacSecret)
        .update(`${timestamp}.${postData}`)
        .digest('hex');

    const headers = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
        'x-api-key': apiKey,
        'x-timestamp': timestamp,
        'x-signature': signature
    };

    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;

    return new Promise((resolve, reject) => {
        const req = transport.request(parsedUrl, {
            method: 'POST',
            headers,
            timeout: 15000
        }, (res) => {
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                let parsed;
                try {
                    parsed = JSON.parse(body);
                } catch (_) {
                    parsed = { raw: body };
                }

                if (res.statusCode >= 200 && res.statusCode < 300) {
                    return resolve(parsed);
                }
                const errMsg = parsed.message || parsed.error || `HTTP ${res.statusCode}`;
                reject(new Error(errMsg));
            });
        });

        req.on('timeout', () => {
            req.destroy();
            reject(new Error('WhatsApp server connection timed out (15s).'));
        });

        req.on('error', (err) => {
            reject(new Error(`WhatsApp server network error: ${err.message}`));
        });

        req.write(postData);
        req.end();
    });
}

/**
 * Queries the dedicated Google Sheet for remaining pending students for a paper
 */
async function getRemainingFromSheet(paperId) {
    const sheetUrl = getQueueSheetUrl();
    if (!sheetUrl) {
        return { count: 0, rows: [], configured: false };
    }

    try {
        const fetchUrl = sheetUrl + (sheetUrl.includes('?') ? '&' : '?') +
            `action=getQueue&paperId=${encodeURIComponent(paperId)}`;

        const res = await fetch(fetchUrl, {
            headers: { 'User-Agent': 'Garud-OMR-Checker/1.0' },
            redirect: 'follow',
            signal: AbortSignal.timeout(15000)
        });

        if (!res.ok) {
            throw new Error(`Google Sheet returned HTTP ${res.status}`);
        }

        const data = await res.json();
        return {
            count: (data.queue && data.queue.length) || 0,
            rows: data.queue || [],
            configured: true
        };
    } catch (err) {
        console.warn(`[Queue Service Warning] Could not fetch remaining from Google Sheet: ${err.message}`);
        return { count: 0, rows: [], error: err.message, configured: true };
    }
}

/**
 * Clears queue rows in the dedicated Google Sheet for a specific paper
 */
async function clearPaperFromSheet(paperId) {
    const sheetUrl = getQueueSheetUrl();
    if (!sheetUrl) return { cleared: false, reason: 'Sheet URL not configured' };

    try {
        const payload = {
            action: 'clearQueue',
            paperId: String(paperId)
        };

        const res = await fetch(sheetUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(payload),
            redirect: 'follow',
            signal: AbortSignal.timeout(20000)
        });

        if (!res.ok) throw new Error(`Google Sheet returned HTTP ${res.status}`);
        return await res.json();
    } catch (err) {
        console.warn(`[Queue Service Warning] Clear paper from sheet failed: ${err.message}`);
        return { cleared: false, error: err.message };
    }
}

/**
 * Enqueues an array of student scorecard objects directly to the dedicated Google Sheet
 */
async function enqueueToSheet(paperId, paperTitle, students) {
    const sheetUrl = getQueueSheetUrl();
    if (!sheetUrl) {
        throw new Error('WHATSAPP_QUEUE_SHEET_URL is not set in environment variables.');
    }

    const payload = {
        action: 'enqueue',
        paperId: String(paperId),
        paperTitle: String(paperTitle || ''),
        students: students
    };

    const res = await fetch(sheetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'follow',
        signal: AbortSignal.timeout(30000)
    });

    if (!res.ok) {
        throw new Error(`Google Sheet returned HTTP ${res.status}: ${res.statusText}`);
    }

    const data = await res.json();
    if (!data || data.success === false) {
        throw new Error((data && data.error) || 'Failed to save student records to Google Sheet.');
    }

    return data;
}

/**
 * Prepares and formats student scorecard records ready for Google Sheet & WhatsApp
 */
async function prepareStudentRecords(paper) {
    const results = await getSortedGradedPaperResults(paper);
    if (!results || results.length === 0) {
        return [];
    }

    const studentNameByRoll = await buildStudentNameMap(results);
    results.forEach(r => {
        const roll = String(r.rollnumber || r.rollNumber || '').trim().toLowerCase();
        r.studentName = studentNameByRoll[roll] || r.studentName || '';
    });

    // Fetch parent phone numbers from User collection
    const rollVariants = [];
    results.forEach(r => {
        const roll = String(r.rollnumber || r.rollNumber || '').trim();
        if (roll) {
            rollVariants.push(roll, roll.toUpperCase(), roll.toLowerCase());
        }
    });

    const uniqueRolls = [...new Set(rollVariants.filter(Boolean))];
    const userDocs = await User.find({
        $or: [
            { rollnumber: { $in: uniqueRolls } },
            { username: { $in: uniqueRolls.map(r => r.toLowerCase()) } }
        ]
    }, 'username rollnumber fullName parentPhone').lean();

    const parentContactMap = {};
    userDocs.forEach(u => {
        const p = u.parentPhone ? String(u.parentPhone).trim() : '';
        if (u.rollnumber) parentContactMap[String(u.rollnumber).trim().toLowerCase()] = p;
        if (u.username) parentContactMap[String(u.username).trim().toLowerCase()] = p;
    });

    const totalStudents = results.length;
    const preparedList = [];

    for (let i = 0; i < results.length; i++) {
        const r = results[i];
        const rank = i + 1;
        const roll = String(r.rollnumber || r.rollNumber || '').trim();
        const lowRoll = roll.toLowerCase();
        const name = r.studentName || `Roll ${roll}`;

        let phone = r.parentPhone || parentContactMap[lowRoll] || '';
        phone = String(phone).replace(/\D/g, '');

        const score = r.allSectionsSummary
            ? r.allSectionsSummary.obtainedMarks
            : (r.aggregateMarks !== undefined ? r.aggregateMarks : r.score);

        const maxMarks = r.maxMarks || (paper.max_marks || (paper.numQuestions * 4));
        const messageText = formatStudentWhatsAppMessage(r, paper, rank, totalStudents);

        preparedList.push({
            id: `q_${paper._id}_${roll}`,
            paperId: String(paper._id),
            paperTitle: paper.title,
            studentName: name,
            rollNumber: roll,
            parentPhone: phone,
            score: score !== undefined ? score : '',
            maxMarks: maxMarks !== undefined ? maxMarks : '',
            rank: rank,
            totalStudents: totalStudents,
            message: messageText
        });
    }

    return preparedList;
}

/**
 * Primary dispatch entrypoint:
 * - If mode === 'all': clears paper from sheet, pushes all students
 * - If mode === 'remaining': checks sheet; if sheet has rows, triggers processing; if empty, pushes all
 * - Triggers WhatsApp Server background worker
 * - Returns immediately (non-blocking)
 */
async function enqueueAndTriggerDispatch({ paperId, mode = 'all', initiatorUser }) {
    const paper = await Paper.findById(paperId) || await Paper.findOne({ _id: decodeURIComponent(paperId) });
    if (!paper) {
        throw new Error('Paper not found.');
    }

    const sheetUrl = getQueueSheetUrl();
    if (!sheetUrl) {
        throw new Error('WHATSAPP_QUEUE_SHEET_URL is not configured. Please set up the dedicated Google Sheet.');
    }

    let enqueuedCount = 0;
    let totalRemaining = 0;

    if (mode === 'all') {
        // Fresh mass dispatch: clear any existing rows for this paper in the sheet first
        await clearPaperFromSheet(paper._id);

        const allStudents = await prepareStudentRecords(paper);
        if (allStudents.length === 0) {
            throw new Error('No evaluated student copies found to enqueue.');
        }

        const enqResult = await enqueueToSheet(paper._id, paper.title, allStudents);
        enqueuedCount = allStudents.length;
        totalRemaining = enqResult.totalRemaining || enqueuedCount;
    } else {
        // Mode: Remaining Students Only
        const sheetStatus = await getRemainingFromSheet(paper._id);

        if (sheetStatus.count > 0) {
            // Already has pending rows in the sheet, simply keep them and trigger processing!
            enqueuedCount = sheetStatus.count;
            totalRemaining = sheetStatus.count;
        } else {
            // No rows currently in sheet for this paper: enqueue all evaluated students
            const allStudents = await prepareStudentRecords(paper);
            if (allStudents.length === 0) {
                throw new Error('No evaluated student copies found to enqueue.');
            }

            const enqResult = await enqueueToSheet(paper._id, paper.title, allStudents);
            enqueuedCount = allStudents.length;
            totalRemaining = enqResult.totalRemaining || enqueuedCount;
        }
    }

    // Send cryptographic trigger acknowledgment to WhatsApp Server
    let triggerSuccess = false;
    let triggerError = null;
    try {
        await postSignedToWhatsAppServer('/api/queue/process', {
            paperId: String(paper._id)
        });
        triggerSuccess = true;
    } catch (trigErr) {
        console.warn(`[Queue Service] WhatsApp server trigger notice: ${trigErr.message}`);
        triggerError = trigErr.message;
    }

    return {
        success: true,
        mode,
        paperId: String(paper._id),
        paperTitle: paper.title,
        enqueuedCount,
        totalRemaining,
        triggerSuccess,
        triggerError,
        message: `Successfully queued ${enqueuedCount} student(s) in Google Sheet. WhatsApp server background worker activated.`
    };
}

/**
 * Gets paper queue status for the results view modal
 */
async function getPaperQueueStatus(paperId) {
    const paper = await Paper.findById(paperId) || await Paper.findOne({ _id: decodeURIComponent(paperId) });
    if (!paper) {
        throw new Error('Paper not found.');
    }

    const totalEvaluated = await Submission.countDocuments({
        $or: [
            { paper_id: String(paper._id) },
            { paper_id: paper._id }
        ]
    });

    const sheetStatus = await getRemainingFromSheet(paper._id);

    return {
        success: true,
        paperId: String(paper._id),
        paperTitle: paper.title,
        totalEvaluated,
        inQueueCount: sheetStatus.count || 0,
        sheetConfigured: Boolean(getQueueSheetUrl())
    };
}

module.exports = {
    getQueueSheetUrl,
    getRemainingFromSheet,
    clearPaperFromSheet,
    enqueueToSheet,
    prepareStudentRecords,
    enqueueAndTriggerDispatch,
    getPaperQueueStatus,
    postSignedToWhatsAppServer
};
