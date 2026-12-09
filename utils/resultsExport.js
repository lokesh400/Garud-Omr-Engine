const PDFDocument = require('pdfkit');

function escapeCsvText(value) {
    let str = (value === null || value === undefined) ? '' : String(value);
    // Guard against spreadsheet formula injection for untrusted strings
    if (/^[=+\-@\t\r]/.test(str)) {
        str = "'" + str;
    }
    return '"' + str.replace(/"/g, '""') + '"';
}

function escapeCsvNumber(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '0';
    return String(num);
}

function formatScoreValue(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '0';
    if (Number.isInteger(num)) return String(num);
    return String(Number(num.toFixed(2)));
}

function fitTextToWidth(doc, text, maxWidth) {
    const str = String(text || '');
    if (!str || maxWidth <= 8) return '';
    if (doc.widthOfString(str) <= maxWidth) return str;
    const ell = '...';
    const ellW = doc.widthOfString(ell);
    if (maxWidth <= ellW) return '';
    let low = 0;
    let high = str.length;
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (doc.widthOfString(str.slice(0, mid)) + ellW <= maxWidth) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    return str.slice(0, low).trimEnd() + ell;
}

function toPdfSafeText(value, fallback = '') {
    if (value === null || value === undefined) return fallback;
    let str = String(value);
    // Normalize common typographic symbols not in basic ASCII/WinAnsi cleanly
    str = str
        .replace(/[\u2022\u25CF]/g, '-')
        .replace(/[\u2192]/g, '->')
        .replace(/[\u2190]/g, '<-')
        .replace(/[\u2014]/g, '-')
        .replace(/[\u2013]/g, '-')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/[\r\n\t]+/g, ' ')
        // Strip astral emojis / pictographs unsupported by standard PDF Type1 fonts
        .replace(/[^\x20-\x7E\xA0-\xFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return str || fallback;
}

function summarizeSections(sectionWise, fallbackTotals = {}) {
    const sections = Array.isArray(sectionWise) ? sectionWise : [];

    if (sections.length === 0) {
        const totalQ = Number(fallbackTotals.totalQuestions) || 0;
        const blank = Number(fallbackTotals.blankCount) || 0;
        const attempted = Math.max(0, totalQ - blank);
        const correct = Number(fallbackTotals.correctCount) || 0;
        const wrong = Number(fallbackTotals.wrongCount) || 0;
        const totalMarks = Number(fallbackTotals.maxMarks) || (totalQ * 4);
        const obtainedMarks = fallbackTotals.aggregateMarks !== undefined
            ? Number(fallbackTotals.aggregateMarks) || 0
            : Math.max(0, (correct * 4) - wrong);

        return {
            normalizedSections: [],
            totals: {
                totalMarks,
                obtainedMarks,
                totalQuestions: totalQ,
                attemptedQuestions: attempted,
                unattemptedQuestions: blank,
                correctCount: correct,
                wrongCount: wrong
            }
        };
    }

    let sumTotalMarks = 0;
    let sumObtainedMarks = 0;
    let sumTotalQuestions = 0;
    let sumAttempted = 0;
    let sumUnattempted = 0;
    let sumCorrect = 0;
    let sumWrong = 0;

    const normalizedSections = sections.map(s => {
        const correct = Number(s.correct) || 0;
        const wrong = Number(s.wrong) || 0;
        const unattempted = s.unattempted !== undefined ? (Number(s.unattempted) || 0) : (Number(s.blank) || 0);
        const totalQuestions = s.totalQuestions !== undefined
            ? (Number(s.totalQuestions) || 0)
            : (s.attempted !== undefined ? ((Number(s.attempted) || 0) + unattempted) : (correct + wrong + unattempted));
        const attempted = s.attempted !== undefined
            ? (Number(s.attempted) || 0)
            : Math.max(0, totalQuestions - unattempted);
        const totalMarks = Number(s.maxMarks) || (totalQuestions * 4);
        const obtainedMarks = Number(s.marks) || 0;

        sumTotalMarks += totalMarks;
        sumObtainedMarks += obtainedMarks;
        sumTotalQuestions += totalQuestions;
        sumAttempted += attempted;
        sumUnattempted += unattempted;
        sumCorrect += correct;
        sumWrong += wrong;

        return {
            sectionName: String(s.sectionName || 'Section'),
            range: String(s.range || ''),
            totalMarks,
            obtainedMarks,
            totalQuestions,
            attemptedQuestions: attempted,
            unattemptedQuestions: unattempted,
            correctCount: correct,
            wrongCount: wrong
        };
    });

    return {
        normalizedSections,
        totals: {
            totalMarks: sumTotalMarks,
            obtainedMarks: sumObtainedMarks,
            totalQuestions: sumTotalQuestions,
            attemptedQuestions: sumAttempted,
            unattemptedQuestions: sumUnattempted,
            correctCount: sumCorrect,
            wrongCount: sumWrong
        }
    };
}

function resolvePaperCanonicalSections(paper, results = []) {
    const list = Array.isArray(results) ? results : [];
    const totalQ = (paper && (paper.total_questions || paper.numQuestions)) || 50;

    if (list.length > 0 && Array.isArray(list[0].sectionWise) && list[0].sectionWise.length > 0) {
        return list[0].sectionWise.map((s, idx) => {
            const unatt = s.unattempted !== undefined ? (Number(s.unattempted) || 0) : (Number(s.blank) || 0);
            const qCount = s.totalQuestions !== undefined
                ? (Number(s.totalQuestions) || 0)
                : ((Number(s.correct) || 0) + (Number(s.wrong) || 0) + unatt);
            const maxM = (s.maxMarks !== undefined && s.maxMarks !== null && Number(s.maxMarks) > 0)
                ? Number(s.maxMarks)
                : (qCount * 4);
            return {
                index: idx,
                sectionName: String(s.sectionName || `Section ${idx + 1}`),
                range: String(s.range || ''),
                maxMarks: maxM,
                totalQuestions: qCount
            };
        });
    }

    if (paper && Array.isArray(paper.sections) && paper.sections.length > 0) {
        return paper.sections.map((s, idx) => {
            const fromQ = Number(s.from_question) || 0;
            const toQ = Number(s.to_question) || 0;
            const qCount = (toQ >= fromQ && fromQ > 0) ? (toQ - fromQ + 1) : 0;
            const maxM = (s.max_marks !== undefined && s.max_marks !== null && Number(s.max_marks) > 0)
                ? Number(s.max_marks)
                : (qCount * 4);
            return {
                index: idx,
                sectionName: String(s.name || `Section ${idx + 1}`),
                range: (fromQ > 0 && toQ >= fromQ) ? `Q${fromQ}-Q${toQ}` : '',
                maxMarks: maxM,
                totalQuestions: qCount
            };
        });
    }

    const qPerSec = Math.ceil(totalQ / 4);
    const defs = [
        { sectionName: 'Physics', fromQ: 1, toQ: qPerSec },
        { sectionName: 'Chemistry', fromQ: qPerSec + 1, toQ: qPerSec * 2 },
        { sectionName: 'Botany / Math', fromQ: (qPerSec * 2) + 1, toQ: qPerSec * 3 },
        { sectionName: 'Zoology / Aptitude', fromQ: (qPerSec * 3) + 1, toQ: totalQ }
    ].filter(d => d.toQ >= d.fromQ);

    return defs.map((d, idx) => {
        const qCount = d.toQ - d.fromQ + 1;
        return {
            index: idx,
            sectionName: d.sectionName,
            range: `Q${d.fromQ}-Q${d.toQ}`,
            maxMarks: qCount * 4,
            totalQuestions: qCount
        };
    });
}

function prepareCustomExportData({ paper, results, studentNameByRoll = {}, options = {} }) {
    const list = Array.isArray(results) ? results : [];
    const totalQ = (paper && (paper.total_questions || paper.numQuestions)) || 50;
    const canonicalSections = resolvePaperCanonicalSections(paper, list);

    const includeRank = options.includeRank !== undefined ? Boolean(options.includeRank) : true;
    const includeRoll = options.includeRoll !== undefined ? Boolean(options.includeRoll) : true;
    const includeName = options.includeName !== undefined ? Boolean(options.includeName) : true;
    const includeTotal = options.includeTotal !== undefined ? Boolean(options.includeTotal) : true;
    const includeAccuracy = Boolean(options.includeAccuracy);
    const includeStats = Boolean(options.includeStats);
    const sortBy = (options.sortBy === 'overall') ? 'overall' : 'selected';
    const orientation = ['auto', 'portrait', 'landscape'].includes(options.orientation) ? options.orientation : 'auto';

    // Determine which section indices are selected
    let selectedSections;
    if (Array.isArray(options.selectedSectionIndices)) {
        const idxSet = new Set(options.selectedSectionIndices.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < canonicalSections.length));
        selectedSections = canonicalSections.filter(sec => idxSet.has(sec.index));
    } else {
        selectedSections = [...canonicalSections];
    }

    const totalSelectedMaxMarks = selectedSections.length > 0
        ? selectedSections.reduce((acc, s) => acc + (Number(s.maxMarks) || 0), 0)
        : (Number(paper && paper.max_marks) || (totalQ * 4));

    const preparedRows = list.map((item, idx) => {
        const roll = String(item.rollnumber || item.rollNumber || 'UNKNOWN').trim();
        const studentName = String(studentNameByRoll[roll.toLowerCase()] || item.studentName || '').trim();

        const { normalizedSections, totals } = summarizeSections(item.sectionWise, {
            totalQuestions: item.totalQuestions || totalQ,
            correctCount: item.correctCount,
            wrongCount: item.wrongCount,
            blankCount: item.blankCount,
            maxMarks: item.maxMarks,
            aggregateMarks: item.aggregateMarks
        });

        let selectedObtainedMarks = 0;
        let selectedCorrect = 0;
        let selectedWrong = 0;
        let selectedUnattempted = 0;
        let selectedAttempted = 0;
        let selectedTotalQ = 0;

        const sectionMarks = selectedSections.map(selSec => {
            const matchedByIdx = normalizedSections[selSec.index];
            const matched = (matchedByIdx && matchedByIdx.sectionName === selSec.sectionName)
                ? matchedByIdx
                : (matchedByIdx || normalizedSections.find(ns => ns.sectionName === selSec.sectionName) || {
                    sectionName: selSec.sectionName,
                    range: selSec.range,
                    totalMarks: selSec.maxMarks,
                    obtainedMarks: 0,
                    totalQuestions: selSec.totalQuestions || 0,
                    attemptedQuestions: 0,
                    unattemptedQuestions: 0,
                    correctCount: 0,
                    wrongCount: 0
                });

            const marksVal = Number(matched.obtainedMarks) || 0;
            selectedObtainedMarks += marksVal;
            selectedCorrect += Number(matched.correctCount) || 0;
            selectedWrong += Number(matched.wrongCount) || 0;
            selectedUnattempted += Number(matched.unattemptedQuestions) || 0;
            selectedAttempted += Number(matched.attemptedQuestions) || 0;
            selectedTotalQ += Number(matched.totalQuestions) || 0;

            return {
                sectionName: selSec.sectionName,
                maxMarks: selSec.maxMarks,
                obtainedMarks: marksVal,
                correct: Number(matched.correctCount) || 0,
                wrong: Number(matched.wrongCount) || 0,
                unattempted: Number(matched.unattemptedQuestions) || 0
            };
        });

        if (selectedSections.length === 0) {
            selectedObtainedMarks = totals.obtainedMarks;
            selectedCorrect = totals.correctCount;
            selectedWrong = totals.wrongCount;
            selectedUnattempted = totals.unattemptedQuestions;
            selectedAttempted = totals.attemptedQuestions;
            selectedTotalQ = totals.totalQuestions;
        }

        const isAllSectionsSelected = selectedSections.length === canonicalSections.length || selectedSections.length === 0;
        const accuracyPct = (isAllSectionsSelected || sortBy === 'overall')
            ? (item.percentage !== undefined ? Number(item.percentage) || 0 : 0)
            : (totalSelectedMaxMarks > 0 ? Math.round((Math.max(0, selectedObtainedMarks) / totalSelectedMaxMarks) * 100) : 0);

        const sortTimestamp = new Date(item.submitted_at || item.scannedAt || 0).getTime();

        return {
            origIndex: idx,
            overallRank: item.rank || (idx + 1),
            overallObtainedMarks: totals.obtainedMarks,
            rollNumber: roll,
            studentName,
            sectionMarks,
            selectedObtainedMarks,
            selectedMaxMarks: totalSelectedMaxMarks,
            accuracyPct,
            correctCount: selectedCorrect,
            wrongCount: selectedWrong,
            unattemptedCount: selectedUnattempted,
            attemptedCount: selectedAttempted,
            totalQuestions: selectedTotalQ,
            sortTimestamp
        };
    });

    // Strictly arrange rankwise highest to lowest
    preparedRows.sort((a, b) => {
        const primaryA = (sortBy === 'overall') ? a.overallObtainedMarks : a.selectedObtainedMarks;
        const primaryB = (sortBy === 'overall') ? b.overallObtainedMarks : b.selectedObtainedMarks;
        if (primaryB !== primaryA) return primaryB - primaryA;
        if (b.overallObtainedMarks !== a.overallObtainedMarks) return b.overallObtainedMarks - a.overallObtainedMarks;
        if (b.accuracyPct !== a.accuracyPct) return b.accuracyPct - a.accuracyPct;
        return a.rollNumber.localeCompare(b.rollNumber, undefined, { numeric: true });
    });

    // Assign dense competition rank (1, 2, 2, 4) based on the active sort score
    let currentRank = 1;
    for (let i = 0; i < preparedRows.length; i++) {
        if (i > 0) {
            const prevScore = (sortBy === 'overall') ? preparedRows[i - 1].overallObtainedMarks : preparedRows[i - 1].selectedObtainedMarks;
            const currScore = (sortBy === 'overall') ? preparedRows[i].overallObtainedMarks : preparedRows[i].selectedObtainedMarks;
            if (currScore < prevScore) {
                currentRank = i + 1;
            }
        }
        preparedRows[i].rank = currentRank;
    }

    let highestScore = 0;
    let lowestScore = 0;
    let totalScoreSum = 0;
    if (preparedRows.length > 0) {
        highestScore = preparedRows[0].selectedObtainedMarks;
        lowestScore = preparedRows[preparedRows.length - 1].selectedObtainedMarks;
        totalScoreSum = preparedRows.reduce((acc, r) => acc + r.selectedObtainedMarks, 0);
    }

    const averageScore = preparedRows.length > 0
        ? Number((totalScoreSum / preparedRows.length).toFixed(1))
        : 0;

    return {
        paperTitle: String((paper && paper.title) || 'Exam Paper'),
        paperSubject: String((paper && paper.subject) || 'General'),
        paperCategory: String((paper && (paper.category || paper.batch)) || ''),
        examType: String((paper && (paper.exam_type || paper.examType)) || 'standard'),
        options: {
            includeRank,
            includeRoll,
            includeName,
            includeTotal,
            includeAccuracy,
            includeStats,
            sortBy,
            orientation
        },
        selectedSections,
        totalSelectedMaxMarks,
        rows: preparedRows,
        summary: {
            totalCandidates: preparedRows.length,
            highestScore,
            lowestScore,
            averageScore
        }
    };
}

function buildCustomResultsCsv(prepared) {
    const {
        options,
        selectedSections,
        totalSelectedMaxMarks,
        rows
    } = prepared;

    const showTotal = options.includeTotal && selectedSections.length > 0;
    const hasScoreColumns = selectedSections.length > 0 || showTotal;

    const row1 = [];
    const row2 = [];
    const row3 = [];

    if (options.includeRank) {
        row1.push('Rank');
        row2.push('');
        row3.push('');
    }
    if (options.includeRoll) {
        row1.push('Roll Number');
        row2.push('');
        row3.push('');
    }
    if (options.includeName) {
        row1.push('Student Name');
        row2.push('');
        row3.push('');
    }

    selectedSections.forEach(sec => {
        row1.push(sec.sectionName);
        row2.push(`Max Marks: ${formatScoreValue(sec.maxMarks)}`);
        row3.push('Obtained Marks');
    });

    if (showTotal) {
        row1.push('Total');
        row2.push(`Max Marks: ${formatScoreValue(totalSelectedMaxMarks)}`);
        row3.push('Obtained Marks');
    }

    if (options.includeAccuracy) {
        row1.push('Accuracy (%)');
        row2.push('');
        row3.push('');
    }

    if (options.includeStats) {
        row1.push('Correct', 'Wrong', 'Unattempted');
        row2.push('', '', '');
        row3.push('', '', '');
    }

    const lines = [row1.map(c => escapeCsvText(c)).join(',')];
    if (hasScoreColumns) {
        lines.push(row2.map(c => escapeCsvText(c)).join(','));
        lines.push(row3.map(c => escapeCsvText(c)).join(','));
    }

    rows.forEach(r => {
        const cells = [];
        if (options.includeRank) cells.push(escapeCsvNumber(r.rank));
        if (options.includeRoll) cells.push(escapeCsvText(r.rollNumber));
        if (options.includeName) cells.push(escapeCsvText(r.studentName));

        r.sectionMarks.forEach(sm => {
            cells.push(escapeCsvNumber(sm.obtainedMarks));
        });

        if (showTotal) {
            cells.push(escapeCsvNumber(r.selectedObtainedMarks));
        }

        if (options.includeAccuracy) {
            cells.push(escapeCsvNumber(r.accuracyPct));
        }

        if (options.includeStats) {
            cells.push(
                escapeCsvNumber(r.correctCount),
                escapeCsvNumber(r.wrongCount),
                escapeCsvNumber(r.unattemptedCount)
            );
        }

        lines.push(cells.join(','));
    });

    return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function buildCustomResultsPdf(prepared) {
    return new Promise((resolve, reject) => {
        try {
            const {
                paperTitle,
                paperSubject,
                paperCategory,
                options,
                selectedSections,
                totalSelectedMaxMarks,
                rows,
                summary
            } = prepared;

            const showTotal = options.includeTotal && selectedSections.length > 0;

            // Define ordered columns
            const columns = [];
            if (options.includeRank) {
                columns.push({ key: 'rank', type: 'meta', label: 'Rank', minW: 40, baseW: 44, align: 'center' });
            }
            if (options.includeRoll) {
                columns.push({ key: 'roll', type: 'meta', label: 'Roll No.', minW: 72, baseW: 84, align: 'left' });
            }
            if (options.includeName) {
                columns.push({ key: 'name', type: 'meta', label: 'Student Name', minW: 112, baseW: 155, align: 'left', flex: true });
            }

            selectedSections.forEach((sec, idx) => {
                columns.push({
                    key: `sec_${idx}`,
                    type: 'section',
                    label: toPdfSafeText(sec.sectionName, `Section ${idx + 1}`),
                    maxMarks: sec.maxMarks,
                    sectionIdx: idx,
                    minW: 66,
                    baseW: 84,
                    align: 'center'
                });
            });

            if (showTotal) {
                columns.push({
                    key: 'total',
                    type: 'total',
                    label: 'Total',
                    maxMarks: totalSelectedMaxMarks,
                    minW: 72,
                    baseW: 90,
                    align: 'center'
                });
            }

            if (options.includeAccuracy) {
                columns.push({ key: 'accuracy', type: 'meta', label: 'Accuracy', minW: 52, baseW: 58, align: 'center' });
            }

            if (options.includeStats) {
                columns.push({ key: 'stats', type: 'meta', label: 'C / W / U', minW: 64, baseW: 74, align: 'center' });
            }

            // Fallback safety if user disabled everything
            if (columns.length === 0) {
                columns.push({ key: 'rank', type: 'meta', label: 'Rank', minW: 44, baseW: 50, align: 'center' });
                columns.push({ key: 'roll', type: 'meta', label: 'Roll No.', minW: 90, baseW: 110, align: 'left' });
            }

            const portraitUsableW = 595.28 - 64; // A4 portrait width minus 32pt left/right margins
            const minTotal = columns.reduce((acc, c) => acc + c.minW, 0);
            const totalBaseW = columns.reduce((acc, c) => acc + c.baseW, 0);

            let layout = options.orientation;
            if (layout === 'auto') {
                layout = (columns.length >= 7 || minTotal > portraitUsableW) ? 'landscape' : 'portrait';
            }

            const doc = new PDFDocument({
                size: 'A4',
                layout,
                margins: { top: 28, bottom: 28, left: 32, right: 32 },
                bufferPages: true,
                info: {
                    Title: `${toPdfSafeText(paperTitle, 'Exam Results')} - Rankwise Results`,
                    Author: 'Garud Classes OMR Portal'
                }
            });

            const chunks = [];
            doc.on('data', chunk => chunks.push(chunk));
            doc.on('end', () => resolve(Buffer.concat(chunks)));
            doc.on('error', err => reject(err));

            const pageWidth = doc.page.width;
            const pageHeight = doc.page.height;
            const marginLeft = 32;
            const marginRight = 32;
            const usableWidth = pageWidth - marginLeft - marginRight;
            const maxContentY = pageHeight - 38;

            // Compute fitted widths summing strictly to usableWidth
            if (minTotal >= usableWidth) {
                const factor = usableWidth / minTotal;
                columns.forEach(c => { c.width = c.minW * factor; });
            } else if (totalBaseW >= usableWidth) {
                // Squeeze proportional to excess above minW so minimum widths stay respected
                const excessAvailable = usableWidth - minTotal;
                const excessRequested = columns.reduce((acc, c) => acc + Math.max(0, c.baseW - c.minW), 0);
                columns.forEach(c => {
                    const add = excessRequested > 0
                        ? ((c.baseW - c.minW) / excessRequested) * excessAvailable
                        : (excessAvailable / columns.length);
                    c.width = c.minW + add;
                });
            } else {
                // Distribute leftover space cleanly: favor flex columns (Name), otherwise spread evenly
                const leftover = usableWidth - totalBaseW;
                const flexCols = columns.filter(c => c.flex);
                columns.forEach(c => { c.width = c.baseW; });
                if (flexCols.length > 0) {
                    const perFlex = leftover / flexCols.length;
                    flexCols.forEach(c => { c.width += perFlex; });
                } else {
                    const perCol = leftover / columns.length;
                    columns.forEach(c => { c.width += perCol; });
                }
            }

            // Assign x offsets
            let curX = marginLeft;
            columns.forEach(c => {
                c.x = curX;
                curX += c.width;
            });

            // Draw Page 1 Report Header Banner
            let y = 26;

            // Accent top stripe
            doc.rect(marginLeft, y, usableWidth, 3).fill('#2563EB');
            y += 9;

            // Top Brand Row
            const generatedStr = new Date().toLocaleDateString('en-IN', {
                day: '2-digit',
                month: 'short',
                year: 'numeric'
            });

            doc.font('Helvetica-Bold').fontSize(8).fillColor('#2563EB')
                .text('GARUD CLASSES  |  RANKWISE EXAM RESULT SHEET', marginLeft, y, { lineBreak: false });

            doc.font('Helvetica').fontSize(8).fillColor('#64748B')
                .text(`Generated: ${generatedStr}`, marginLeft, y, { width: usableWidth, align: 'right', lineBreak: false });

            y += 13;

            // Paper Title
            const safeTitle = toPdfSafeText(paperTitle, 'Exam Paper');
            doc.font('Helvetica-Bold').fontSize(14).fillColor('#0F172A');
            doc.text(fitTextToWidth(doc, safeTitle, usableWidth), marginLeft, y, { lineBreak: false });
            y += 19;

            // Subtitle & Meta info
            const metaParts = [];
            if (paperSubject) metaParts.push(`Subject: ${toPdfSafeText(paperSubject)}`);
            if (paperCategory) metaParts.push(`Batch: ${toPdfSafeText(paperCategory)}`);
            metaParts.push('Order: Rankwise (Highest to Lowest)');
            if (selectedSections.length > 0) {
                metaParts.push(`Sections: ${selectedSections.map(s => toPdfSafeText(s.sectionName)).join(', ')}`);
            }
            doc.font('Helvetica').fontSize(8.2).fillColor('#475569');
            doc.text(fitTextToWidth(doc, metaParts.join('   |   '), usableWidth), marginLeft, y, { lineBreak: false });
            y += 14;

            // Summary KPI Bar
            const kpiBarHeight = 24;
            doc.roundedRect(marginLeft, y, usableWidth, kpiBarHeight, 4).fillAndStroke('#F8FAFC', '#E2E8F0');
            const summaryItems = [
                `Total Students: ${summary.totalCandidates}`,
                `Selected Max Marks: ${formatScoreValue(totalSelectedMaxMarks)}`,
                `Highest Obtained: ${formatScoreValue(summary.highestScore)}`,
                `Class Average: ${formatScoreValue(summary.averageScore)}`
            ];
            const kpiColW = usableWidth / summaryItems.length;
            summaryItems.forEach((txt, idx) => {
                doc.font('Helvetica-Bold').fontSize(8.2).fillColor('#1E293B')
                    .text(txt, marginLeft + (idx * kpiColW) + 8, y + 7.5, {
                        width: kpiColW - 16,
                        align: idx === 0 ? 'left' : (idx === summaryItems.length - 1 ? 'right' : 'center'),
                        lineBreak: false
                    });
            });
            y += kpiBarHeight + 10;

            const hasTieredHeaders = columns.some(c => c.type === 'section' || c.type === 'total');
            const headerHeight = hasTieredHeaders ? 52 : 26;
            const tier1H = 18;
            const tier2H = 17;
            const tier3H = 17;

            function drawTableHeader(startY) {
                // Base header fill
                doc.rect(marginLeft, startY, usableWidth, headerHeight).fill('#F1F5F9');

                columns.forEach(col => {
                    if (col.type === 'section') {
                        // Top band: Section Name
                        doc.rect(col.x, startY, col.width, tier1H).fill('#E2E8F0');
                        doc.font('Helvetica-Bold').fontSize(8.2).fillColor('#0F172A');
                        doc.text(fitTextToWidth(doc, col.label, col.width - 8), col.x + 4, startY + 5, {
                            width: col.width - 8,
                            align: 'center',
                            lineBreak: false
                        });

                        // Middle band: Max Marks
                        doc.rect(col.x, startY + tier1H, col.width, tier2H).fill('#EFF6FF');
                        doc.font('Helvetica-Bold').fontSize(7.6).fillColor('#1D4ED8');
                        doc.text(fitTextToWidth(doc, `Max Marks: ${formatScoreValue(col.maxMarks)}`, col.width - 6), col.x + 3, startY + tier1H + 4.5, {
                            width: col.width - 6,
                            align: 'center',
                            lineBreak: false
                        });

                        // Bottom band: Obtained Marks
                        doc.rect(col.x, startY + tier1H + tier2H, col.width, tier3H).fill('#F8FAFC');
                        doc.font('Helvetica-Bold').fontSize(7.3).fillColor('#475569');
                        doc.text(fitTextToWidth(doc, 'Obtained Marks', col.width - 6), col.x + 3, startY + tier1H + tier2H + 4.5, {
                            width: col.width - 6,
                            align: 'center',
                            lineBreak: false
                        });

                        // Internal horizontal dividers
                        doc.moveTo(col.x, startY + tier1H).lineTo(col.x + col.width, startY + tier1H).lineWidth(0.5).strokeColor('#CBD5E1').stroke();
                        doc.moveTo(col.x, startY + tier1H + tier2H).lineTo(col.x + col.width, startY + tier1H + tier2H).lineWidth(0.5).strokeColor('#CBD5E1').stroke();
                    } else if (col.type === 'total') {
                        // Top band: Total
                        doc.rect(col.x, startY, col.width, tier1H).fill('#DBEAFE');
                        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1E3A8A')
                            .text('Total', col.x + 3, startY + 5, {
                                width: col.width - 6,
                                align: 'center',
                                lineBreak: false
                            });

                        // Middle band: Max Marks
                        doc.rect(col.x, startY + tier1H, col.width, tier2H).fill('#EFF6FF');
                        doc.font('Helvetica-Bold').fontSize(7.6).fillColor('#1E40AF');
                        doc.text(fitTextToWidth(doc, `Max Marks: ${formatScoreValue(col.maxMarks)}`, col.width - 6), col.x + 3, startY + tier1H + 4.5, {
                            width: col.width - 6,
                            align: 'center',
                            lineBreak: false
                        });

                        // Bottom band: Obtained Marks
                        doc.rect(col.x, startY + tier1H + tier2H, col.width, tier3H).fill('#F0F9FF');
                        doc.font('Helvetica-Bold').fontSize(7.3).fillColor('#1E3A8A');
                        doc.text(fitTextToWidth(doc, 'Obtained Marks', col.width - 6), col.x + 3, startY + tier1H + tier2H + 4.5, {
                            width: col.width - 6,
                            align: 'center',
                            lineBreak: false
                        });

                        doc.moveTo(col.x, startY + tier1H).lineTo(col.x + col.width, startY + tier1H).lineWidth(0.5).strokeColor('#93C5FD').stroke();
                        doc.moveTo(col.x, startY + tier1H + tier2H).lineTo(col.x + col.width, startY + tier1H + tier2H).lineWidth(0.5).strokeColor('#93C5FD').stroke();
                    } else {
                        // Identity / meta column vertically centered
                        const textY = startY + (headerHeight / 2) - 4;
                        doc.font('Helvetica-Bold').fontSize(8.2).fillColor('#0F172A');
                        doc.text(fitTextToWidth(doc, col.label, col.width - 10), col.x + 5, textY, {
                            width: col.width - 10,
                            align: col.align,
                            lineBreak: false
                        });
                    }
                });

                // Vertical column grid lines & outer border
                columns.forEach((col, i) => {
                    if (i > 0) {
                        doc.moveTo(col.x, startY).lineTo(col.x, startY + headerHeight).lineWidth(0.6).strokeColor('#94A3B8').stroke();
                    }
                });
                doc.rect(marginLeft, startY, usableWidth, headerHeight).lineWidth(1).strokeColor('#64748B').stroke();

                return startY + headerHeight;
            }

            y = drawTableHeader(y);

            if (rows.length === 0) {
                const emptyH = 36;
                doc.rect(marginLeft, y, usableWidth, emptyH).fillAndStroke('#FFFFFF', '#CBD5E1');
                doc.font('Helvetica').fontSize(9).fillColor('#64748B')
                    .text('No evaluated student results available for export.', marginLeft, y + 13, {
                        width: usableWidth,
                        align: 'center',
                        lineBreak: false
                    });
            } else {
                const rowHeight = 22;

                rows.forEach((r, rowIdx) => {
                    if (y + rowHeight > maxContentY) {
                        doc.addPage();
                        y = 28;
                        y = drawTableHeader(y);
                    }

                    const isEven = rowIdx % 2 === 1;
                    const baseRowBg = isEven ? '#F8FAFC' : '#FFFFFF';
                    doc.rect(marginLeft, y, usableWidth, rowHeight).fill(baseRowBg);

                    columns.forEach(col => {
                        if (col.type === 'total') {
                            doc.rect(col.x, y, col.width, rowHeight).fill(isEven ? '#E0F2FE' : '#EFF6FF');
                        }

                        let cellText = '';
                        let fontName = 'Helvetica';
                        let fontSize = 8.4;
                        let textColor = '#1E293B';

                        if (col.key === 'rank') {
                            cellText = String(r.rank);
                            fontName = 'Helvetica-Bold';
                            textColor = r.rank <= 3 ? '#1D4ED8' : '#0F172A';
                        } else if (col.key === 'roll') {
                            cellText = toPdfSafeText(r.rollNumber, 'UNKNOWN');
                            fontName = 'Helvetica-Bold';
                            fontSize = 8.1;
                        } else if (col.key === 'name') {
                            cellText = toPdfSafeText(r.studentName, '-');
                            textColor = r.studentName ? '#0F172A' : '#94A3B8';
                        } else if (col.type === 'section') {
                            const secItem = r.sectionMarks[col.sectionIdx];
                            cellText = secItem ? formatScoreValue(secItem.obtainedMarks) : '0';
                            fontName = 'Helvetica-Bold';
                        } else if (col.key === 'total') {
                            cellText = formatScoreValue(r.selectedObtainedMarks);
                            fontName = 'Helvetica-Bold';
                            fontSize = 8.8;
                            textColor = '#0F172A';
                        } else if (col.key === 'accuracy') {
                            cellText = `${r.accuracyPct}%`;
                            fontName = 'Helvetica-Bold';
                            fontSize = 8.1;
                        } else if (col.key === 'stats') {
                            cellText = `${r.correctCount} / ${r.wrongCount} / ${r.unattemptedCount}`;
                            fontSize = 7.8;
                            textColor = '#475569';
                        }

                        doc.font(fontName).fontSize(fontSize).fillColor(textColor);
                        const fittedCellText = fitTextToWidth(doc, cellText, col.width - 10);
                        doc.text(fittedCellText, col.x + 5, y + 6.8, {
                            width: col.width - 10,
                            align: col.align,
                            lineBreak: false
                        });
                    });

                    // Row vertical & bottom borders
                    columns.forEach((col, i) => {
                        if (i > 0) {
                            doc.moveTo(col.x, y).lineTo(col.x, y + rowHeight).lineWidth(0.45).strokeColor('#CBD5E1').stroke();
                        }
                    });
                    doc.rect(marginLeft, y, usableWidth, rowHeight).lineWidth(0.55).strokeColor('#CBD5E1').stroke();

                    y += rowHeight;
                });
            }

            // Stamp consistent footer on every page (temporarily disable bottom margin so PDFKit never triggers an extra blank page)
            const range = doc.bufferedPageRange();
            for (let p = 0; p < range.count; p++) {
                doc.switchToPage(range.start + p);
                const prevBottomMargin = doc.page.margins.bottom;
                doc.page.margins.bottom = 0;

                const footerY = doc.page.height - 22;
                doc.moveTo(marginLeft, footerY - 5).lineTo(pageWidth - marginRight, footerY - 5)
                    .lineWidth(0.5).strokeColor('#E2E8F0').stroke();
                doc.font('Helvetica').fontSize(7.5).fillColor('#64748B');
                doc.text(fitTextToWidth(doc, `${safeTitle}  |  Garud Classes OMR Portal`, usableWidth * 0.72), marginLeft, footerY, {
                    lineBreak: false
                });
                doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#475569')
                    .text(`Page ${p + 1} of ${range.count}`, marginLeft, footerY, {
                        width: usableWidth,
                        align: 'right',
                        lineBreak: false
                    });

                doc.page.margins.bottom = prevBottomMargin;
            }

            doc.end();
        } catch (err) {
            reject(err);
        }
    });
}

function buildDetailedResultsCsv({ paper, results, studentNameByRoll = {} }) {
    const list = Array.isArray(results) ? results : [];
    const totalQ = (paper && (paper.total_questions || paper.numQuestions)) || 50;

    let headerSections = [];
    if (paper && Array.isArray(paper.sections) && paper.sections.length > 0) {
        headerSections = paper.sections.map(s => ({
            sectionName: s.name || 'Section',
            range: (s.from_question && s.to_question) ? `Q${s.from_question}-Q${s.to_question}` : ''
        }));
    } else if (list.length > 0 && Array.isArray(list[0].sectionWise) && list[0].sectionWise.length > 0) {
        headerSections = list[0].sectionWise.map(s => ({
            sectionName: s.sectionName || 'Section',
            range: s.range || ''
        }));
    } else {
        const qPerSec = Math.ceil(totalQ / 4);
        const defs = [
            { sectionName: 'Physics', fromQ: 1, toQ: qPerSec },
            { sectionName: 'Chemistry', fromQ: qPerSec + 1, toQ: qPerSec * 2 },
            { sectionName: 'Botany / Math', fromQ: (qPerSec * 2) + 1, toQ: qPerSec * 3 },
            { sectionName: 'Zoology / Aptitude', fromQ: (qPerSec * 3) + 1, toQ: totalQ }
        ].filter(d => d.toQ >= d.fromQ);
        headerSections = defs.map(d => ({
            sectionName: d.sectionName,
            range: `Q${d.fromQ}-Q${d.toQ}`
        }));
    }

    const headers = ['Rank', 'Roll Number', 'Student Name'];

    headerSections.forEach(sec => {
        const prefix = sec.range ? `${sec.sectionName} (${sec.range})` : sec.sectionName;
        headers.push(
            `${prefix} Total Marks`,
            `${prefix} Obtained Marks`,
            `${prefix} Total Questions`,
            `${prefix} Attempted Questions`,
            `${prefix} Unattempted Questions`,
            `${prefix} Correct`,
            `${prefix} Wrong`
        );
    });

    headers.push(
        'All Sections Total Marks',
        'All Sections Obtained Marks',
        'All Sections Total Questions',
        'All Sections Attempted Questions',
        'All Sections Unattempted Questions',
        'All Sections Correct',
        'All Sections Wrong',
        'Overall Accuracy (%)',
        'Scanned At'
    );

    const lines = [headers.map(h => escapeCsvText(h)).join(',')];

    list.forEach((item, idx) => {
        const roll = String(item.rollnumber || item.rollNumber || 'UNKNOWN').trim();
        const studentName = studentNameByRoll[roll.toLowerCase()] || '';
        const { normalizedSections, totals } = summarizeSections(item.sectionWise, {
            totalQuestions: item.totalQuestions || totalQ,
            correctCount: item.correctCount,
            wrongCount: item.wrongCount,
            blankCount: item.blankCount,
            maxMarks: item.maxMarks,
            aggregateMarks: item.aggregateMarks
        });

        const scannedDate = item.submitted_at || item.scannedAt;
        const formattedDate = scannedDate ? new Date(scannedDate).toLocaleString('en-IN') : '';

        const rowCells = [
            escapeCsvNumber(item.rank || (idx + 1)),
            escapeCsvText(roll),
            escapeCsvText(studentName)
        ];

        headerSections.forEach((hdrSec, sIdx) => {
            const matched = normalizedSections[sIdx] || {
                totalMarks: 0,
                obtainedMarks: 0,
                totalQuestions: 0,
                attemptedQuestions: 0,
                unattemptedQuestions: 0,
                correctCount: 0,
                wrongCount: 0
            };

            rowCells.push(
                escapeCsvNumber(matched.totalMarks),
                escapeCsvNumber(matched.obtainedMarks),
                escapeCsvNumber(matched.totalQuestions),
                escapeCsvNumber(matched.attemptedQuestions),
                escapeCsvNumber(matched.unattemptedQuestions),
                escapeCsvNumber(matched.correctCount),
                escapeCsvNumber(matched.wrongCount)
            );
        });

        rowCells.push(
            escapeCsvNumber(totals.totalMarks),
            escapeCsvNumber(totals.obtainedMarks),
            escapeCsvNumber(totals.totalQuestions),
            escapeCsvNumber(totals.attemptedQuestions),
            escapeCsvNumber(totals.unattemptedQuestions),
            escapeCsvNumber(totals.correctCount),
            escapeCsvNumber(totals.wrongCount),
            escapeCsvNumber(item.percentage !== undefined ? item.percentage : 0),
            escapeCsvText(formattedDate)
        );

        lines.push(rowCells.join(','));
    });

    return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

module.exports = {
    summarizeSections,
    resolvePaperCanonicalSections,
    prepareCustomExportData,
    buildCustomResultsCsv,
    buildCustomResultsPdf,
    buildDetailedResultsCsv
};
