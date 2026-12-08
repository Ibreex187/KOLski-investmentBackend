const crypto = require("crypto");
const otpGenerator = require("otp-generator");
const OtpModel = require("../models/otp.model");
const { sendOtpEmail } = require("../utils/mailer.js");
const { logEmailFailure } = require("../utils/email.log.js");
const UserModel = require("../models/user.model.js");

const OTP_EXPIRY_MINUTES = Number(process.env.OTP_EXPIRY_MINUTES || 10);
const OTP_REQUEST_WINDOW_MINUTES = Number(process.env.OTP_REQUEST_WINDOW_MINUTES || 15);
const OTP_MAX_REQUESTS_PER_WINDOW = Number(process.env.OTP_MAX_REQUESTS_PER_WINDOW || 3);
const OTP_MIN_RESEND_SECONDS = Number(process.env.OTP_MIN_RESEND_SECONDS || 60);

const generateOtpCode = () => {
    return otpGenerator.generate(6, {
        upperCaseAlphabets: false,
        lowerCaseAlphabets: false,
        specialChars: false,
        digits: true
    });
};

const hashOtp = (otp) => {
    return crypto.createHash("sha256").update(String(otp)).digest("hex");
};

const issueOtp = async ({ userId, email, purpose }) => {
    const normalizedEmail = String(email).trim().toLowerCase();

    const scope = userId ? { userId } : { email: normalizedEmail };
    const now = new Date();
    const windowStart = new Date(now.getTime() - OTP_REQUEST_WINDOW_MINUTES * 60 * 1000);

    const [requestsInWindow, latestOtp] = await Promise.all([
        OtpModel.countDocuments({
            purpose,
            ...scope,
            createdAt: { $gte: windowStart }
        }),
        OtpModel.findOne({ purpose, ...scope }).sort({ createdAt: -1 })
    ]);

    if (requestsInWindow >= OTP_MAX_REQUESTS_PER_WINDOW) {
        const error = new Error(`Too many OTP requests. Try again in ${OTP_REQUEST_WINDOW_MINUTES} minutes`);
        error.statusCode = 429;
        throw error;
    }

    if (latestOtp) {
        const secondsSinceLastOtp = (now.getTime() - new Date(latestOtp.createdAt).getTime()) / 1000;
        if (secondsSinceLastOtp < OTP_MIN_RESEND_SECONDS) {
            const secondsLeft = Math.ceil(OTP_MIN_RESEND_SECONDS - secondsSinceLastOtp);
            const error = new Error(`Please wait ${secondsLeft} seconds before requesting another OTP`);
            error.statusCode = 429;
            throw error;
        }
    }

    await OtpModel.updateMany(
        {
            purpose,
            consumed: false,
            ...scope
        },
        { $set: { consumed: true } }
    );

    const otpCode = generateOtpCode();
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

    const otpRecord = await OtpModel.create({
        userId,
        email: normalizedEmail,
        purpose,
        otpHash: hashOtp(otpCode),
        expiresAt
    });

    // Fetch user's name if userId is provided
    let userName = '';
    if (userId) {
        const user = await UserModel.findById(userId);
        if (user) userName = user.name;
    }

    // Awaited on purpose: on Vercel a function can be frozen as soon as it responds, so an
    // un-awaited send may never go out, or go out late on a later request after a newer
    // code has already replaced it. A failed send is logged, and its code is removed so it
    // neither counts against the resend limits nor stays valid for an email nobody got.
    try {
        await sendOtpEmail(normalizedEmail, userName, otpCode, purpose);
    } catch (err) {
        logEmailFailure(err);
        await OtpModel.deleteOne({ _id: otpRecord._id }).catch(() => null);
        return { emailSent: false };
    }

    return { emailSent: true };
};

// Why a verification failed, for the server log only; the client always gets one generic
// message. Never includes the submitted code.
const OTP_FAILURE = {
    NOT_FOUND: "not_found",
    ALREADY_USED_OR_REPLACED: "already_used_or_replaced",
    EXPIRED: "expired",
    TOO_MANY_ATTEMPTS: "too_many_attempts",
    WRONG_CODE: "wrong_code",
    EMAIL_MISMATCH: "email_mismatch",
};

const verifyOtp = async ({ userId, email, purpose, otp }) => {
    const now = new Date();
    const normalizedEmail = String(email).trim().toLowerCase();

    // The newest code for this user/purpose is the only one that can be valid: issuing a
    // new code marks every older one consumed. Looking at the newest regardless of state
    // (rather than only active ones) lets a failure say why.
    const otpRecord = await OtpModel.findOne({
        purpose,
        ...(userId ? { userId } : { email: normalizedEmail })
    }).sort({ createdAt: -1 });

    if (!otpRecord) {
        return { valid: false, reason: OTP_FAILURE.NOT_FOUND, message: "OTP is invalid or expired" };
    }

    if (otpRecord.consumed) {
        const reason = otpRecord.attempts >= otpRecord.maxAttempts
            ? OTP_FAILURE.TOO_MANY_ATTEMPTS
            : OTP_FAILURE.ALREADY_USED_OR_REPLACED;
        return { valid: false, reason, message: "OTP is invalid or expired" };
    }

    if (!otpRecord.expiresAt || otpRecord.expiresAt <= now) {
        return { valid: false, reason: OTP_FAILURE.EXPIRED, message: "OTP is invalid or expired" };
    }

    if (otpRecord.email !== normalizedEmail) {
        return { valid: false, reason: OTP_FAILURE.EMAIL_MISMATCH, message: "OTP is invalid or expired" };
    }

    if (otpRecord.attempts >= otpRecord.maxAttempts) {
        otpRecord.consumed = true;
        await otpRecord.save();
        return { valid: false, reason: OTP_FAILURE.TOO_MANY_ATTEMPTS, message: "OTP attempt limit exceeded. Request a new OTP" };
    }

    const hashedInput = hashOtp(otp);
    if (hashedInput !== otpRecord.otpHash) {
        otpRecord.attempts += 1;
        if (otpRecord.attempts >= otpRecord.maxAttempts) {
            otpRecord.consumed = true;
        }
        await otpRecord.save();
        return {
            valid: false,
            reason: OTP_FAILURE.WRONG_CODE,
            attempts: otpRecord.attempts,
            maxAttempts: otpRecord.maxAttempts,
            message: "Invalid OTP"
        };
    }

    otpRecord.consumed = true;
    await otpRecord.save();

    return { valid: true };
};

module.exports = {
    issueOtp,
    verifyOtp,
    OTP_FAILURE,
    OTP_EXPIRY_MINUTES,
    OTP_REQUEST_WINDOW_MINUTES,
    OTP_MAX_REQUESTS_PER_WINDOW,
    OTP_MIN_RESEND_SECONDS
};
