const mongoose = require('mongoose');

const recheckRequestSchema = new mongoose.Schema({
    paperId: { type: String, required: true, trim: true },
    paperTitle: { type: String, default: '', trim: true },
    submissionId: { type: String, default: '', trim: true },
    rollNumber: { type: String, required: true, trim: true },
    studentName: { type: String, default: '', trim: true },
    questionNumber: { type: Number, required: true, min: 1 },
    claimedAnswer: { type: String, default: '', trim: true },
    reason: { type: String, required: true, trim: true },
    status: {
        type: String,
        enum: ['pending', 'approved', 'rejected'],
        default: 'pending'
    },
    adminNote: { type: String, default: '', trim: true },
    resolvedBy: { type: String, default: '', trim: true },
    resolvedAt: { type: Date, default: null }
}, { timestamps: true });

module.exports = mongoose.model('RecheckRequest', recheckRequestSchema);
