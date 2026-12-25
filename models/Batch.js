const mongoose = require('mongoose');

const batchSchema = new mongoose.Schema({
    prefix: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        match: [/^\d{5}$/, 'Roll prefix must be exactly 5 digits']
    },
    name: {
        type: String,
        required: true,
        trim: true
    }
}, { timestamps: true });

module.exports = mongoose.model('Batch', batchSchema);
