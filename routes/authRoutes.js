const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const passport = require('passport');
const User = require('../models/User');
const brevoMailPool = require('../utils/brevoMailPool');
const { postSignedToWhatsAppServer } = require('../services/whatsappResultsService');
const {
    loginLimiter,
    forgotPasswordLimiter,
    resetPasswordLimiter,
    twoFactorLimiter,
    passwordChangeLimiter,
    isValidEmail
} = require('../utils/security');
const {
    SESSION_COOKIE_NAME,
    getSafeReturnTo,
    requireAuth
} = require('../middleware/auth');

function maskEmail(email) {
    if (!email || typeof email !== 'string') return '';
    const parts = email.trim().toLowerCase().split('@');
    const local = parts[0] || '';
    const domain = parts[1] || '';
    let masked = local;
    if (local.length > 2) {
        masked = local[0] + '*'.repeat(Math.max(2, local.length - 2)) + local[local.length - 1];
    } else {
        masked = local + '**';
    }
    return `${masked}@${domain}`;
}

function maskPhone(phone) {
    if (!phone || typeof phone !== 'string') return '';
    const digits = phone.replace(/\D/g, '');
    if (!digits) return '';
    const last4 = digits.slice(-4);
    if (digits.length >= 10) {
        return `+91 ••••••${last4}`;
    }
    return `••••••${last4}`;
}

function sanitizeIndianPhone(phone) {
    if (!phone || typeof phone !== 'string') return '';
    let digits = phone.replace(/\D/g, '');
    if (digits.startsWith('91') && digits.length === 12) {
        digits = digits.slice(2);
    }
    if (digits.length === 10) {
        return digits;
    }
    return '';
}

// Public Cloud Uptime & Health Check Endpoints (Bypasses auth/session)
router.get('/healthz', (req, res) => res.status(200).send('OK'));
router.get('/health', (req, res) => res.status(200).send('OK'));
router.get('/ping', (req, res) => res.status(200).json({ status: 'ok', uptime: Math.floor(process.uptime()), timestamp: Date.now() }));

// Authentication Routes (passport-local + passport-local-mongoose)
router.get('/login', (req, res) => {
    if (req.isAuthenticated && req.isAuthenticated() && req.user) {
        return res.redirect((req.user.role === 'admin' || req.user.role === 'teacher') ? '/' : '/student');
    }
    const msgMap = {
        signed_out: 'You have been signed out.'
    };
    res.render('login', {
        error: null,
        message: msgMap[req.query.message] || null,
        username: ''
    });
});

router.post('/login', loginLimiter.middleware((req) => {
    const rawUsername = String((req.body && req.body.username) || '').trim().toLowerCase();
    const ip = req.ip || req.connection.remoteAddress || 'unknown';
    return `${ip}:${rawUsername}`;
}), (req, res, next) => {
    const returnTo = req.session ? getSafeReturnTo(req.session.returnTo) : null;
    const rawUsername = String((req.body && req.body.username) || '').trim().toLowerCase();

    passport.authenticate('local', async (err, user, info) => {
        if (err) return next(err);
        if (!user) {
            return res.status(401).render('login', {
                error: (info && info.message) || 'Invalid username or password.',
                message: null,
                username: rawUsername
            });
        }

        // Reset rate limiter on successful credentials check
        const ip = req.ip || req.connection.remoteAddress || 'unknown';
        loginLimiter.reset(`${ip}:${rawUsername}`);

        const savedReturnTo = returnTo;

        // Two-Factor Authentication (2FA) for Admin and Teacher
        const isStaff = (user.role === 'admin' || user.role === 'teacher');
        if (isStaff) {
            const targetEmail = (user.email && user.email.trim()) || (user.role === 'admin' ? (process.env.ADMIN_EMAIL || '') : '');
            const backendPhone = sanitizeIndianPhone(user.phone) || sanitizeIndianPhone(user.parentPhone) || (user.role === 'admin' ? sanitizeIndianPhone(process.env.ADMIN_PHONE) : '');

            // Store pending 2FA state in session (user is NOT authenticated yet)
            // Mobile numbers are strictly read from the backend database/env - NEVER user input!
            req.session.pending2FA = {
                userId: user._id.toString(),
                username: user.username,
                fullName: user.fullName || user.username,
                role: user.role,
                email: targetEmail,
                phone: backendPhone,
                hasPhone: Boolean(backendPhone),
                hasEmail: Boolean(targetEmail),
                channel: backendPhone ? 'whatsapp' : 'email',
                otpSent: false,
                returnTo: savedReturnTo
            };

            return res.redirect('/login/2fa');
        }

        // Students bypass 2FA - standard login flow
        req.session.regenerate((regenErr) => {
            if (regenErr) return next(regenErr);
            req.logIn(user, (loginErr) => {
                if (loginErr) return next(loginErr);
                return res.redirect('/student');
            });
        });
    })(req, res, next);
});

// ============================================================
// TWO-FACTOR AUTHENTICATION (2FA) ROUTES (ADMIN & TEACHER)
// ============================================================

// 1. GET 2FA View: Either delivery method selection or 6-digit OTP verification
router.get('/login/2fa', (req, res) => {
    if (req.isAuthenticated && req.isAuthenticated() && req.user) {
        return res.redirect((req.user.role === 'admin' || req.user.role === 'teacher') ? '/' : '/student');
    }
    const pending = req.session && req.session.pending2FA;
    if (!pending) {
        return res.redirect('/login');
    }

    const changeMethod = req.query.changeMethod === '1';
    if (changeMethod) {
        pending.otpSent = false;
    }
    const isStepSelect = !pending.otpSent;
    const hasPhone = Boolean(pending.phone);
    const hasEmail = Boolean(pending.email);

    res.render('two_factor', {
        step: isStepSelect ? 'select' : 'verify',
        error: req.query.error || null,
        message: req.query.message || null,
        maskedEmail: maskEmail(pending.email),
        email: pending.email || '',
        hasEmail,
        maskedPhone: maskPhone(pending.phone),
        phone: pending.phone || '',
        hasPhone,
        channel: pending.channel || (hasPhone ? 'whatsapp' : 'email'),
        role: pending.role,
        username: pending.username,
        fullName: pending.fullName || pending.username
    });
});

// 2. POST 2FA Send: Staff selects delivery channel (Gmail or WhatsApp) and triggers OTP
router.post('/login/2fa/send', twoFactorLimiter.middleware((req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown'), async (req, res) => {
    try {
        const pending = req.session && req.session.pending2FA;
        if (!pending || !pending.userId) {
            return res.redirect('/login?message=' + encodeURIComponent('Your verification session has expired. Please sign in again.'));
        }

        const channel = String(req.body.channel || '').trim().toLowerCase();
        if (channel !== 'email' && channel !== 'whatsapp') {
            return res.redirect('/login/2fa?error=' + encodeURIComponent('Please select a valid delivery method (Gmail or WhatsApp).'));
        }

        const user = await User.findById(pending.userId);
        if (!user) {
            delete req.session.pending2FA;
            return res.redirect('/login');
        }

        // 60-second cooldown check
        if (user.twoFactorLastRequestedAt && (Date.now() - new Date(user.twoFactorLastRequestedAt).getTime()) < 60 * 1000) {
            const waitSec = Math.ceil((60 * 1000 - (Date.now() - new Date(user.twoFactorLastRequestedAt).getTime())) / 1000);
            return res.redirect('/login/2fa?error=' + encodeURIComponent(`Please wait ${waitSec} second(s) before requesting another code.`));
        }

        // STRICT SECURITY: Phone numbers are exclusively read from the backend database/env.
        // User inputs are NEVER accepted for phone numbers during 2FA login.
        const targetPhone = sanitizeIndianPhone(user.phone) || sanitizeIndianPhone(user.parentPhone) || (user.role === 'admin' ? sanitizeIndianPhone(process.env.ADMIN_PHONE) : '');

        if (channel === 'whatsapp') {
            if (!targetPhone) {
                return res.redirect('/login/2fa?error=' + encodeURIComponent('No verified mobile number is registered in the backend for this account. You must select Gmail to receive your verification code.'));
            }
            pending.phone = targetPhone;
            pending.hasPhone = true;
        }

        const targetEmail = (user.email && user.email.trim()) || pending.email || (user.role === 'admin' ? (process.env.ADMIN_EMAIL || '') : '');
        if (channel === 'email' && !targetEmail) {
            return res.redirect('/login/2fa?error=' + encodeURIComponent('No registered email address found for your account. Please contact the administrator.'));
        }

        // Generate secure 6-digit OTP
        const otp = crypto.randomInt(100000, 999999).toString();
        user.twoFactorOtp = otp;
        user.twoFactorOtpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
        user.twoFactorOtpAttempts = 0;
        user.twoFactorLastRequestedAt = new Date();
        await user.save();

        if (channel === 'email') {
            try {
                await brevoMailPool.sendTwoFactorOtpEmail({
                    toEmail: targetEmail,
                    toName: user.fullName || user.username,
                    otp,
                    role: user.role,
                    expiresMinutes: 10
                });
            } catch (mailErr) {
                console.warn(`[2FA Notice] Brevo email send failed: ${mailErr.message}`);
                console.log(`[2FA DEV FALLBACK] Generated OTP for @${user.username} (${targetEmail}): ${otp}`);
            }
            pending.email = targetEmail;
        } else if (channel === 'whatsapp') {
            const roleLabel = user.role === 'admin' ? 'Administrator' : 'Teacher';
            const waText = `🦅 *Garud Classes • Staff 2FA Verification*\n\nHello *${user.fullName || user.username}*,\n\nYour 2-Factor Authentication code for the OMR Portal is:\n\n🔐 *${otp}*\n\n⏱️ Valid for: *10 minutes*\n🛡️ Role: *${roleLabel}*\n\n⚠️ *DO NOT share this code with anyone.* If you did not initiate this login, please secure your account immediately.`;

            try {
                await postSignedToWhatsAppServer('/send', {
                    to: targetPhone,
                    message: waText
                });
            } catch (waErr) {
                console.error(`[2FA Error] WhatsApp dispatch failed: ${waErr.message}`);
                return res.redirect('/login/2fa?error=' + encodeURIComponent(`Could not send WhatsApp message: ${waErr.message}. You can try sending to your Gmail instead.`));
            }
        }

        pending.otpSent = true;
        pending.channel = channel;

        const sentNotice = channel === 'whatsapp'
            ? `Verification code sent to registered WhatsApp (${maskPhone(targetPhone)}).`
            : `Verification code sent to registered Gmail (${maskEmail(targetEmail)}).`;

        return res.redirect('/login/2fa?message=' + encodeURIComponent(sentNotice));

    } catch (err) {
        console.error('Error initiating 2FA channel send:', err);
        return res.redirect('/login/2fa?error=' + encodeURIComponent('Could not send verification code: ' + err.message));
    }
});

// 3. POST 2FA Verify: Validates the 6-digit OTP and authenticates session
router.post('/login/2fa', twoFactorLimiter.middleware((req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown', (req, res, msg) => {
    const pending = req.session && req.session.pending2FA;
    return res.status(429).render('two_factor', {
        step: 'verify',
        error: msg,
        message: null,
        maskedEmail: pending ? maskEmail(pending.email) : '',
        email: pending ? pending.email : '',
        maskedPhone: pending ? maskPhone(pending.phone) : '',
        phone: pending ? pending.phone : '',
        channel: pending ? pending.channel : 'whatsapp',
        role: pending ? pending.role : '',
        username: pending ? pending.username : '',
        fullName: pending ? pending.fullName : ''
    });
}), async (req, res, next) => {
    try {
        const pending = req.session && req.session.pending2FA;
        if (!pending || !pending.userId) {
            return res.redirect('/login?message=' + encodeURIComponent('Your verification session has expired. Please sign in again.'));
        }

        const otp = String((req.body && req.body.otp) || '').trim();
        if (!otp || otp.length !== 6) {
            return res.render('two_factor', {
                step: 'verify',
                error: 'Please enter the complete 6-digit verification code.',
                message: null,
                maskedEmail: maskEmail(pending.email),
                email: pending.email || '',
                maskedPhone: maskPhone(pending.phone),
                phone: pending.phone || '',
                channel: pending.channel || 'whatsapp',
                role: pending.role,
                username: pending.username,
                fullName: pending.fullName || pending.username
            });
        }

        const user = await User.findById(pending.userId);
        if (!user || !user.twoFactorOtp) {
            return res.render('two_factor', {
                step: 'verify',
                error: 'No active verification code found. Please request a new code.',
                message: null,
                maskedEmail: maskEmail(pending.email),
                email: pending.email || '',
                maskedPhone: maskPhone(pending.phone),
                phone: pending.phone || '',
                channel: pending.channel || 'whatsapp',
                role: pending.role,
                username: pending.username,
                fullName: pending.fullName || pending.username
            });
        }

        if (!user.twoFactorOtpExpires || new Date() > user.twoFactorOtpExpires) {
            user.twoFactorOtp = null;
            user.twoFactorOtpExpires = null;
            user.twoFactorOtpAttempts = 0;
            await user.save();
            return res.render('two_factor', {
                step: 'verify',
                error: 'Verification code has expired. Please click "Resend Code" to receive a fresh one.',
                message: null,
                maskedEmail: maskEmail(pending.email),
                email: pending.email || '',
                maskedPhone: maskPhone(pending.phone),
                phone: pending.phone || '',
                channel: pending.channel || 'whatsapp',
                role: pending.role,
                username: pending.username,
                fullName: pending.fullName || pending.username
            });
        }

        // Timing-safe comparison to prevent timing side-channel attacks
        const expectedOtp = String(user.twoFactorOtp || '').trim();
        const providedOtp = String(otp).trim();
        const isMatch = (expectedOtp.length === 6 && providedOtp.length === 6 &&
            crypto.timingSafeEqual(Buffer.from(expectedOtp), Buffer.from(providedOtp)));

        if (!isMatch) {
            user.twoFactorOtpAttempts = (user.twoFactorOtpAttempts || 0) + 1;
            const remaining = Math.max(0, 5 - user.twoFactorOtpAttempts);
            if (remaining === 0) {
                user.twoFactorOtp = null;
                user.twoFactorOtpExpires = null;
                user.twoFactorOtpAttempts = 0;
                await user.save();
                delete req.session.pending2FA;
                return res.status(401).render('login', {
                    error: 'Too many incorrect verification attempts. For your security, please sign in again.',
                    message: null,
                    username: pending.username
                });
            }
            await user.save();
            return res.render('two_factor', {
                step: 'verify',
                error: `Incorrect verification code. ${remaining} attempt(s) remaining.`,
                message: null,
                maskedEmail: maskEmail(pending.email),
                email: pending.email || '',
                maskedPhone: maskPhone(pending.phone),
                phone: pending.phone || '',
                channel: pending.channel || 'whatsapp',
                role: pending.role,
                username: pending.username,
                fullName: pending.fullName || pending.username
            });
        }

        // OTP Verified successfully! Clear 2FA credentials
        user.twoFactorOtp = null;
        user.twoFactorOtpExpires = null;
        user.twoFactorOtpAttempts = 0;
        await user.save();

        const savedReturnTo = pending.returnTo;
        delete req.session.pending2FA;

        // Regenerate session to protect against session fixation upon 2FA success
        req.session.regenerate((regenErr) => {
            if (regenErr) return next(regenErr);
            req.logIn(user, (loginErr) => {
                if (loginErr) return next(loginErr);
                const isStaff = user.role === 'admin' || user.role === 'teacher';
                const dest = isStaff ? (savedReturnTo || '/') : '/student';
                return res.redirect(dest);
            });
        });

    } catch (err) {
        console.error('Error during 2FA verification:', err);
        return res.render('two_factor', {
            step: 'verify',
            error: 'An unexpected error occurred during verification: ' + err.message,
            message: null,
            maskedEmail: req.session && req.session.pending2FA ? maskEmail(req.session.pending2FA.email) : '',
            email: req.session && req.session.pending2FA ? req.session.pending2FA.email : '',
            maskedPhone: req.session && req.session.pending2FA ? maskPhone(req.session.pending2FA.phone) : '',
            phone: req.session && req.session.pending2FA ? req.session.pending2FA.phone : '',
            channel: req.session && req.session.pending2FA ? req.session.pending2FA.channel : 'whatsapp',
            role: req.session && req.session.pending2FA ? req.session.pending2FA.role : '',
            username: req.session && req.session.pending2FA ? req.session.pending2FA.username : '',
            fullName: req.session && req.session.pending2FA ? req.session.pending2FA.fullName : ''
        });
    }
});

// 4. POST 2FA Resend: Re-generates OTP and sends to the currently active channel
router.post('/login/2fa/resend', twoFactorLimiter.middleware((req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown'), async (req, res) => {
    try {
        const pending = req.session && req.session.pending2FA;
        if (!pending || !pending.userId) {
            return res.redirect('/login');
        }

        if (!pending.channel) {
            return res.redirect('/login/2fa');
        }

        const user = await User.findById(pending.userId);
        if (!user) {
            delete req.session.pending2FA;
            return res.redirect('/login');
        }

        // 60-second cooldown check
        if (user.twoFactorLastRequestedAt && (Date.now() - new Date(user.twoFactorLastRequestedAt).getTime()) < 60 * 1000) {
            const waitSec = Math.ceil((60 * 1000 - (Date.now() - new Date(user.twoFactorLastRequestedAt).getTime())) / 1000);
            return res.redirect('/login/2fa?error=' + encodeURIComponent(`Please wait ${waitSec} second(s) before requesting another code.`));
        }

        // Generate fresh 6-digit OTP
        const otp = crypto.randomInt(100000, 999999).toString();
        user.twoFactorOtp = otp;
        user.twoFactorOtpExpires = new Date(Date.now() + 10 * 60 * 1000);
        user.twoFactorOtpAttempts = 0;
        user.twoFactorLastRequestedAt = new Date();
        await user.save();

        if (pending.channel === 'whatsapp') {
            const targetPhone = sanitizeIndianPhone(pending.phone) || sanitizeIndianPhone(user.phone) || sanitizeIndianPhone(user.parentPhone);
            if (!targetPhone) {
                return res.redirect('/login/2fa?error=' + encodeURIComponent('No valid WhatsApp phone number found. Please select Gmail or update number.'));
            }
            const roleLabel = user.role === 'admin' ? 'Administrator' : 'Teacher';
            const waText = `🦅 *Garud Classes • Staff 2FA Verification (Resend)*\n\nHello *${user.fullName || user.username}*,\n\nYour new 2-Factor Authentication code is:\n\n🔐 *${otp}*\n\n⏱️ Valid for: *10 minutes*\n🛡️ Role: *${roleLabel}*\n\n⚠️ *DO NOT share this code with anyone.*`;
            try {
                await postSignedToWhatsAppServer('/send', {
                    to: targetPhone,
                    message: waText
                });
            } catch (waErr) {
                console.error(`[2FA Resend Error] WhatsApp dispatch failed: ${waErr.message}`);
                return res.redirect('/login/2fa?error=' + encodeURIComponent(`Failed to resend WhatsApp code: ${waErr.message}`));
            }
            return res.redirect('/login/2fa?message=' + encodeURIComponent(`A fresh code has been sent to WhatsApp (${maskPhone(targetPhone)}).`));
        } else {
            const targetEmail = (user.email && user.email.trim()) || pending.email || (user.role === 'admin' ? (process.env.ADMIN_EMAIL || '') : '');
            try {
                await brevoMailPool.sendTwoFactorOtpEmail({
                    toEmail: targetEmail,
                    toName: user.fullName || user.username,
                    otp,
                    role: user.role,
                    expiresMinutes: 10
                });
            } catch (mailErr) {
                console.warn(`[2FA Resend Notice] Brevo email send failed: ${mailErr.message}`);
                console.log(`[2FA Resend DEV FALLBACK] Generated OTP for @${user.username}: ${otp}`);
            }
            return res.redirect('/login/2fa?message=' + encodeURIComponent(`A fresh code has been sent to your Gmail (${maskEmail(targetEmail)}).`));
        }

    } catch (err) {
        console.error('Error resending 2FA code:', err);
        return res.redirect('/login/2fa?error=' + encodeURIComponent('Failed to resend code: ' + err.message));
    }
});

// 5. Cancel 2FA & Return to Sign In
router.get('/login/2fa/cancel', (req, res) => {
    if (req.session && req.session.pending2FA) {
        delete req.session.pending2FA;
    }
    res.redirect('/login');
});

// Registration is disabled (accounts are created by Admins in /users)
router.get('/register', (req, res) => {
    res.redirect('/login');
});

// ============================================================
// FORGOT & RESET PASSWORD VIA BREVO MAIL OR WHATSAPP OTP
// (WhatsApp delivery is exclusively supported for Admin & Teacher)
// ============================================================
router.get('/forgot-password', (req, res) => {
    if (req.isAuthenticated && req.isAuthenticated() && req.user) {
        return res.redirect((req.user.role === 'admin' || req.user.role === 'teacher') ? '/' : '/student');
    }
    res.render('forgot_password', {
        step: 1,
        error: req.query.error || null,
        message: req.query.message || null,
        identifier: req.query.identifier || '',
        channel: req.query.channel || 'email'
    });
});

router.post('/forgot-password/check', forgotPasswordLimiter.middleware((req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown', (req, res, msg) => {
    return res.status(429).json({ success: false, error: msg });
}), async (req, res) => {
    try {
        const identifier = String((req.body && req.body.identifier) || '').trim();
        if (!identifier) {
            return res.status(400).json({ success: false, error: 'Please enter your student roll number or username.' });
        }

        const user = await User.findOne({
            $or: [
                { rollnumber: identifier },
                { rollnumber: identifier.toUpperCase() },
                { username: identifier.toLowerCase() },
                { email: identifier.toLowerCase() }
            ]
        });

        if (!user) {
            return res.status(404).json({
                success: false,
                error: 'No account found matching this roll number or username. Please check and try again.'
            });
        }

        const isStaff = (user.role === 'admin' || user.role === 'teacher');
        if (!isStaff) {
            return res.json({
                success: true,
                isStaff: false,
                role: user.role || 'student',
                username: user.username
            });
        }

        const targetEmail = (user.email && user.email.trim()) || (user.role === 'admin' ? (process.env.ADMIN_EMAIL || '') : '');
        const targetPhone = sanitizeIndianPhone(user.phone) || sanitizeIndianPhone(user.parentPhone) || (user.role === 'admin' ? sanitizeIndianPhone(process.env.ADMIN_PHONE) : '');

        return res.json({
            success: true,
            isStaff: true,
            role: user.role,
            username: user.username,
            hasEmail: !!targetEmail,
            maskedEmail: targetEmail ? maskEmail(targetEmail) : '',
            hasPhone: !!targetPhone,
            maskedPhone: targetPhone ? maskPhone(targetPhone) : ''
        });
    } catch (err) {
        console.error('Error checking account for password reset:', err);
        return res.status(500).json({
            success: false,
            error: 'Unable to check account. Please try again later.'
        });
    }
});

router.post('/forgot-password', forgotPasswordLimiter.middleware((req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown', (req, res, msg) => {
    const isResend = !!(req.body && req.body.isResend);
    if (isResend) {
        return res.status(429).render('reset_password', {
            error: msg,
            identifier: req.body && req.body.identifier ? String(req.body.identifier) : '',
            channel: req.body && req.body.channel ? String(req.body.channel) : 'email',
            maskedEmail: '',
            maskedPhone: ''
        });
    }
    return res.status(429).render('forgot_password', {
        step: 1,
        error: msg,
        identifier: req.body && req.body.identifier ? String(req.body.identifier) : '',
        channel: req.body && req.body.channel ? String(req.body.channel) : 'email'
    });
}), async (req, res) => {
    try {
        const identifier = String((req.body && req.body.identifier) || '').trim();
        const rawChannel = req.body && req.body.channel ? String(req.body.channel).trim().toLowerCase() : '';
        const isResend = !!(req.body && req.body.isResend);

        if (!identifier) {
            return res.render('forgot_password', {
                step: 1,
                error: 'Please enter your student roll number or username.',
                identifier: '',
                channel: 'email'
            });
        }

        const user = await User.findOne({
            $or: [
                { rollnumber: identifier },
                { rollnumber: identifier.toUpperCase() },
                { username: identifier.toLowerCase() },
                { email: identifier.toLowerCase() }
            ]
        });

        if (!user) {
            return res.render('forgot_password', {
                step: 1,
                error: 'No account found matching this roll number or username. Please check and try again.',
                identifier,
                channel: 'email'
            });
        }

        const isStaff = (user.role === 'admin' || user.role === 'teacher');
        const targetEmail = (user.email && user.email.trim()) || (user.role === 'admin' ? (process.env.ADMIN_EMAIL || '') : '');
        const targetPhone = sanitizeIndianPhone(user.phone) || sanitizeIndianPhone(user.parentPhone) || (user.role === 'admin' ? sanitizeIndianPhone(process.env.ADMIN_PHONE) : '');

        // If staff and no channel selected yet (e.g. non-JS / SSR fallback on Step 1)
        if (isStaff && !rawChannel) {
            return res.render('forgot_password', {
                step: 2,
                role: user.role,
                identifier: user.username,
                channel: targetPhone ? 'whatsapp' : 'email',
                maskedEmail: targetEmail ? maskEmail(targetEmail) : '',
                maskedPhone: targetPhone ? maskPhone(targetPhone) : '',
                error: null,
                message: null
            });
        }

        // Determine effective channel
        let channel = rawChannel || 'email';

        // WhatsApp Password Reset OTP is strictly restricted to Staff (Admin or Teacher)
        if (channel === 'whatsapp') {
            if (!isStaff) {
                return res.render('forgot_password', {
                    step: 1,
                    error: 'WhatsApp OTP delivery is restricted to Staff (Admin & Teacher) accounts only. Students must use Registered Email.',
                    identifier,
                    channel: 'email'
                });
            }

            // Backend registered phone check
            if (!targetPhone) {
                return res.render('forgot_password', {
                    step: 2,
                    role: user.role,
                    error: 'No mobile number is registered in the backend for this staff account. Please select Registered Email or contact an administrator.',
                    identifier: user.username,
                    channel: 'email',
                    maskedEmail: targetEmail ? maskEmail(targetEmail) : '',
                    maskedPhone: ''
                });
            }
        } else {
            // Email delivery validation
            channel = 'email';
            if (!targetEmail) {
                if (isStaff) {
                    return res.render('forgot_password', {
                        step: 2,
                        role: user.role,
                        error: 'No registered email address found on your account. Please select WhatsApp or contact an administrator.',
                        identifier: user.username,
                        channel: targetPhone ? 'whatsapp' : 'email',
                        maskedEmail: '',
                        maskedPhone: targetPhone ? maskPhone(targetPhone) : ''
                    });
                }
                return res.render('forgot_password', {
                    step: 1,
                    error: 'No registered email address found on your account. Please ask your administrator to link an email.',
                    identifier,
                    channel: 'email'
                });
            }
        }

        // Account-level cooldown: 60 seconds between OTP generation requests
        if (user.resetPasswordLastRequestedAt && (Date.now() - new Date(user.resetPasswordLastRequestedAt).getTime()) < 60 * 1000) {
            const waitSec = Math.ceil((60 * 1000 - (Date.now() - new Date(user.resetPasswordLastRequestedAt).getTime())) / 1000);
            if (isResend) {
                return res.render('reset_password', {
                    identifier: user.username,
                    channel,
                    maskedEmail: targetEmail ? maskEmail(targetEmail) : '',
                    maskedPhone: targetPhone ? maskPhone(targetPhone) : '',
                    error: `An OTP was recently generated. Please wait ${waitSec} second(s) before requesting another.`
                });
            }
            if (isStaff) {
                return res.render('forgot_password', {
                    step: 2,
                    role: user.role,
                    identifier: user.username,
                    channel,
                    maskedEmail: targetEmail ? maskEmail(targetEmail) : '',
                    maskedPhone: targetPhone ? maskPhone(targetPhone) : '',
                    error: `An OTP was recently generated. Please wait ${waitSec} second(s) before requesting another.`
                });
            }
            return res.render('forgot_password', {
                step: 1,
                error: `An OTP was recently generated. Please wait ${waitSec} second(s) before requesting another.`,
                identifier,
                channel
            });
        }

        // Generate secure 6-digit OTP
        const otp = crypto.randomInt(100000, 999999).toString();
        user.resetPasswordOtp = otp;
        user.resetPasswordOtpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
        user.resetPasswordOtpAttempts = 0;
        user.resetPasswordLastRequestedAt = new Date();
        await user.save();

        if (channel === 'whatsapp') {
            const roleLabel = user.role === 'admin' ? 'Administrator' : 'Teacher';
            const waText = `🦅 *Garud Classes • Password Reset*\n\nHello *${user.fullName || user.username}*,\n\nYour password reset verification code for the OMR Portal is:\n\n🔐 *${otp}*\n\n⏱️ Valid for: *10 minutes*\n🛡️ Role: *${roleLabel}*\n\n⚠️ *DO NOT share this code with anyone.* If you did not request this, please secure your account immediately.`;

            try {
                await postSignedToWhatsAppServer('/send', {
                    to: targetPhone,
                    message: waText
                });
            } catch (waErr) {
                console.error(`[Forgot Password] WhatsApp dispatch failed: ${waErr.message}`);
                return res.render('forgot_password', {
                    step: 2,
                    role: user.role,
                    error: `Could not send WhatsApp message: ${waErr.message}. Please try selecting Registered Email instead.`,
                    identifier: user.username,
                    channel: 'email',
                    maskedEmail: targetEmail ? maskEmail(targetEmail) : '',
                    maskedPhone: maskPhone(targetPhone)
                });
            }

            return res.render('reset_password', {
                identifier: user.username,
                channel: 'whatsapp',
                maskedPhone: maskPhone(targetPhone),
                maskedEmail: targetEmail ? maskEmail(targetEmail) : '',
                error: null,
                message: `OTP sent successfully to your registered WhatsApp (${maskPhone(targetPhone)}). Please enter it below.`
            });
        } else {
            try {
                await brevoMailPool.sendOtpEmail({
                    toEmail: targetEmail,
                    toName: user.fullName || user.username,
                    otp,
                    expiresMinutes: 10
                });
            } catch (mailErr) {
                console.warn(`[Forgot Password] Brevo mail pool notice: ${mailErr.message}`);
                console.log(`[AUTH OTP DEV FALLBACK] Generated OTP for @${user.username} (${targetEmail}): ${otp}`);
            }

            return res.render('reset_password', {
                identifier: user.username,
                channel: 'email',
                maskedEmail: maskEmail(targetEmail),
                maskedPhone: targetPhone ? maskPhone(targetPhone) : '',
                error: null,
                message: `OTP sent successfully to your registered email (${maskEmail(targetEmail)}). Please check your inbox or spam folder.`
            });
        }

    } catch (err) {
        console.error('Error initiating password reset:', err);
        return res.render('forgot_password', {
            step: 1,
            error: 'An error occurred while processing your request: ' + err.message,
            identifier: req.body ? req.body.identifier : '',
            channel: req.body ? req.body.channel : 'email'
        });
    }
});

router.get('/reset-password', (req, res) => {
    const identifier = req.query.identifier || '';
    const channel = req.query.channel || 'email';
    res.render('reset_password', {
        identifier,
        channel,
        maskedEmail: req.query.email || '',
        maskedPhone: req.query.phone || '',
        error: req.query.error || null,
        message: req.query.message || null
    });
});

router.post('/reset-password', resetPasswordLimiter.middleware((req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown', (req, res, msg) => {
    return res.status(429).render('reset_password', {
        error: msg,
        identifier: req.body && req.body.identifier ? String(req.body.identifier) : '',
        channel: req.body && req.body.channel ? String(req.body.channel) : 'email',
        maskedEmail: req.body && req.body.maskedEmail ? String(req.body.maskedEmail) : '',
        maskedPhone: req.body && req.body.maskedPhone ? String(req.body.maskedPhone) : ''
    });
}), async (req, res) => {
    try {
        const identifier = String((req.body && req.body.identifier) || '').trim();
        const channel = String((req.body && req.body.channel) || 'email').trim().toLowerCase();
        const otp = String((req.body && req.body.otp) || '').trim();
        const password = String((req.body && req.body.password) || '');
        const confirmPassword = String((req.body && req.body.confirmPassword) || '');
        const maskedEmail = String((req.body && req.body.maskedEmail) || '');
        const maskedPhone = String((req.body && req.body.maskedPhone) || '');

        if (!identifier) {
            return res.render('reset_password', {
                error: 'Missing account identifier. Please request a new OTP.',
                identifier,
                channel,
                maskedEmail,
                maskedPhone
            });
        }
        if (!otp || otp.length !== 6) {
            return res.render('reset_password', {
                error: 'Please enter a valid 6-digit OTP code.',
                identifier,
                channel,
                maskedEmail,
                maskedPhone
            });
        }
        if (!password || password.length < 6) {
            return res.render('reset_password', {
                error: 'New password must be at least 6 characters long.',
                identifier,
                channel,
                maskedEmail,
                maskedPhone
            });
        }
        if (password !== confirmPassword) {
            return res.render('reset_password', {
                error: 'Passwords do not match. Please re-enter both fields.',
                identifier,
                channel,
                maskedEmail,
                maskedPhone
            });
        }

        const user = await User.findOne({
            $or: [
                { rollnumber: identifier },
                { rollnumber: identifier.toUpperCase() },
                { username: identifier.toLowerCase() },
                { email: identifier.toLowerCase() }
            ]
        });

        if (!user || !user.resetPasswordOtp) {
            return res.render('reset_password', {
                error: 'No active password reset request found. Please request a new OTP.',
                identifier,
                channel,
                maskedEmail,
                maskedPhone
            });
        }

        if (!user.resetPasswordOtpExpires || new Date() > user.resetPasswordOtpExpires) {
            user.resetPasswordOtp = null;
            user.resetPasswordOtpExpires = null;
            user.resetPasswordOtpAttempts = 0;
            await user.save();
            return res.render('reset_password', {
                error: 'The OTP code has expired. Please request a new OTP.',
                identifier,
                channel,
                maskedEmail,
                maskedPhone
            });
        }

        // Timing-safe comparison to prevent side-channel timing analysis attacks
        const expectedOtp = String(user.resetPasswordOtp || '').trim();
        const providedOtp = String(otp).trim();
        const isMatch = (expectedOtp.length === 6 && providedOtp.length === 6 &&
            crypto.timingSafeEqual(Buffer.from(expectedOtp), Buffer.from(providedOtp)));

        if (!isMatch) {
            user.resetPasswordOtpAttempts = (user.resetPasswordOtpAttempts || 0) + 1;
            const remaining = Math.max(0, 5 - user.resetPasswordOtpAttempts);
            if (remaining === 0) {
                user.resetPasswordOtp = null;
                user.resetPasswordOtpExpires = null;
                user.resetPasswordOtpAttempts = 0;
                await user.save();
                return res.render('reset_password', {
                    error: 'Too many incorrect OTP attempts. For your security, this OTP has been invalidated. Please request a new OTP.',
                    identifier,
                    channel,
                    maskedEmail,
                    maskedPhone
                });
            }
            await user.save();
            return res.render('reset_password', {
                error: `Invalid OTP code. ${remaining} attempt(s) remaining. Please check your verification message and try again.`,
                identifier,
                channel,
                maskedEmail,
                maskedPhone
            });
        }

        // Valid OTP! Reset password and invalidate OTP
        await user.setPassword(password);
        user.resetPasswordOtp = null;
        user.resetPasswordOtpExpires = null;
        user.resetPasswordOtpAttempts = 0;
        await user.save();

        console.log(`[Auth] Password reset successfully via OTP (${channel}) for user @${user.username}.`);
        return res.redirect('/login?message=' + encodeURIComponent('Your password has been reset successfully! Please sign in with your new password.'));
    } catch (err) {
        console.error('Error verifying OTP and resetting password:', err);
        return res.render('reset_password', {
            error: 'Could not reset password: ' + err.message,
            identifier: req.body ? req.body.identifier : '',
            channel: req.body ? req.body.channel : 'email',
            maskedEmail: req.body ? req.body.maskedEmail : '',
            maskedPhone: req.body ? req.body.maskedPhone : ''
        });
    }
});

router.post('/logout', (req, res, next) => {
    req.logout((err) => {
        if (err) return next(err);
        if (req.session) {
            req.session.destroy(() => {
                res.clearCookie(SESSION_COOKIE_NAME);
                res.redirect('/login?message=signed_out');
            });
        } else {
            res.clearCookie(SESSION_COOKIE_NAME);
            res.redirect('/login?message=signed_out');
        }
    });
});

router.get('/account', requireAuth, (req, res) => {
    const msgMap = {
        password_updated: 'Password updated successfully.'
    };
    res.render('account', {
        error: req.query.error || null,
        message: msgMap[req.query.message] || null
    });
});

router.post('/account/password', requireAuth, passwordChangeLimiter.middleware(), async (req, res) => {
    try {
        const currentPassword = String((req.body && req.body.currentPassword) || '');
        const newPassword = String((req.body && req.body.newPassword) || '');
        const confirmPassword = String((req.body && req.body.confirmPassword) || '');

        if (!currentPassword || !newPassword) {
            return res.status(400).render('account', {
                error: 'Current password and new password are required.',
                message: null
            });
        }
        if (newPassword.length < 6) {
            return res.status(400).render('account', {
                error: 'New password must be at least 6 characters long.',
                message: null
            });
        }
        if (newPassword !== confirmPassword) {
            return res.status(400).render('account', {
                error: 'New password and confirmation do not match.',
                message: null
            });
        }

        await req.user.changePassword(currentPassword, newPassword);
        return res.redirect('/account?message=password_updated');
    } catch (err) {
        const errMsg = (err && (err.name === 'IncorrectPasswordError' || err.name === 'IncorrectUsernameError'))
            ? 'Current password is incorrect.'
            : (err.message || 'Could not update password.');
        return res.status(400).render('account', {
            error: errMsg,
            message: null
        });
    }
});

router.post('/account/email', requireAuth, async (req, res) => {
    try {
        const email = String((req.body && req.body.email) || '').trim().toLowerCase();
        if (email && !isValidEmail(email)) {
            return res.redirect('/account?error=' + encodeURIComponent('Please enter a valid email address (e.g. name@example.com).'));
        }
        const targetUser = await User.findById(req.user._id);
        if (!targetUser) return res.redirect('/login');
        targetUser.email = email;
        await targetUser.save();
        return res.redirect('/account?message=' + encodeURIComponent('Email address updated successfully.'));
    } catch (err) {
        return res.redirect('/account?error=' + encodeURIComponent(err.message || 'Could not update email.'));
    }
});

module.exports = router;
