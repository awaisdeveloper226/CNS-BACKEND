// backend/controllers/auth.controller.js
const asyncHandler = require('express-async-handler');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const User = require('../models/User');
const { sendOTPEmail, sendDeleteAccountOTPEmail } = require('../utils/emailService');

const generateToken = (id) =>
  jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '30d' });

const OTP_LIMIT        = 3;           // max requests per window
const OTP_WINDOW_MS    = 60 * 60 * 1000; // 1 hour in ms

// =====================================================
// @desc    Register new user
// @route   POST /api/auth/register
// @access  Public
// =====================================================
const registerUser = asyncHandler(async (req, res) => {
  const { name, email, password } = req.body;

  if (!name || !email || !password) {
    res.status(400);
    throw new Error('All fields are required');
  }

  const normalizedEmail = email.toLowerCase();
  const userExists = await User.findOne({ email: normalizedEmail });

  if (userExists) {
    res.status(409);
    throw new Error('User already exists');
  }

  const user = await User.create({
    name: name.trim(),
    email: normalizedEmail,
    password,
  });

  res.status(201).json({ token: generateToken(user._id) });
});

// =====================================================
// @desc    Authenticate user
// @route   POST /api/auth/login
// @access  Public
// =====================================================
const loginUser = asyncHandler(async (req, res) => {
  const { email, password, deviceId, userAgent, platform } = req.body;

  if (!email || !password) {
    res.status(400);
    throw new Error('Email and password are required');
  }

  const normalizedEmail = email.toLowerCase();
  const user = await User.findOne({ email: normalizedEmail }).select('+password');

  if (!user || !(await user.matchPassword(password))) {
    res.status(401);
    throw new Error('Invalid email or password');
  }

  // ── Device tracking ────────────────────────────────────────────────────
  // Every distinct deviceId (persisted client-side) either refreshes its
  // lastLoginAt or gets added as a new entry. isActive marks it as
  // currently "logged in" (not "online" — just not yet logged out).
  // totalDevices / activeDevices are kept in sync as simple denormalized
  // counts for easy display.
  if (deviceId) {
    const existingDevice = user.devices.find((d) => d.deviceId === deviceId);
    const now = new Date();

    if (existingDevice) {
      existingDevice.lastLoginAt = now;
      if (userAgent) existingDevice.userAgent = userAgent;
      if (platform)  existingDevice.platform  = platform;
      if (!existingDevice.isActive) {
        existingDevice.isActive = true;
        user.activeDevices += 1;
      }
    } else {
      user.devices.push({
        deviceId,
        userAgent: userAgent || 'unknown',
        platform:  platform  || 'unknown',
        firstSeenAt: now,
        lastLoginAt: now,
        isActive: true,
      });
      user.activeDevices += 1;
    }
    user.totalDevices = user.devices.length;
    await user.save();
  }
  // ───────────────────────────────────────────────────────────────────────

  res.json({ token: generateToken(user._id) });
});

// =====================================================
// @desc    Log out a device
// @route   POST /api/auth/logout
// @access  Private
// =====================================================
const logoutUser = asyncHandler(async (req, res) => {
  const { deviceId } = req.body;
  const user = req.user; // populated by the protect middleware

  if (deviceId) {
    const device = user.devices.find((d) => d.deviceId === deviceId);
    if (device && device.isActive) {
      device.isActive = false;
      user.activeDevices = Math.max(0, user.activeDevices - 1);
      await user.save();
    }
  }

  res.status(200).json({ message: 'Logged out' });
});

// =====================================================
// @desc    Get logged-in user
// @route   GET /api/auth/me
// @access  Private
// =====================================================
const getMe = asyncHandler(async (req, res) => {
  res.status(200).json(req.user);
});

// =====================================================
// @desc    Step 1 of 2 — email a confirmation code to the account's
//          email address before deleting it. Nothing is deleted here.
// @route   POST /api/auth/request-delete-otp
// @access  Private
// =====================================================
const requestDeleteOtp = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id).select(
    '+deleteAccountOTP +deleteAccountOTPExpiry +deleteOtpRequestCount +deleteOtpWindowStart +deleteOtpAttempts'
  );

  if (!user) {
    res.status(404);
    throw new Error('User not found');
  }

  // ── Rate limit (own counters, separate from password reset) ──────────────
  const now = Date.now();
  const windowStart = user.deleteOtpWindowStart ? user.deleteOtpWindowStart.getTime() : 0;
  const windowExpiry = windowStart + OTP_WINDOW_MS;
  const inWindow = now < windowExpiry;

  if (inWindow && user.deleteOtpRequestCount >= OTP_LIMIT) {
    const minutesLeft = Math.ceil((windowExpiry - now) / 60000);
    res.status(429);
    throw new Error(
      `Too many code requests. Please try again in ${minutesLeft} minute${minutesLeft === 1 ? '' : 's'}.`
    );
  }

  if (!inWindow) {
    user.deleteOtpWindowStart = new Date(now);
    user.deleteOtpRequestCount = 1;
  } else {
    user.deleteOtpRequestCount += 1;
  }
  // ─────────────────────────────────────────────────────────────────────────

  const otp = crypto.randomInt(100000, 999999).toString();
  user.deleteAccountOTP = otp;
  user.deleteAccountOTPExpiry = new Date(now + 10 * 60 * 1000); // 10 min
  user.deleteOtpAttempts = 0;
  await user.save();

  try {
    await sendDeleteAccountOTPEmail(user.email, otp, user.name);
    console.log(`✅ Delete-account OTP sent to ${user.email} (${user.deleteOtpRequestCount}/${OTP_LIMIT} this hour)`);
    res.status(200).json({ message: 'A confirmation code has been sent to your email' });
  } catch (err) {
    console.error('❌ Delete-account OTP email failed:', err.message);
    user.deleteOtpRequestCount = Math.max(0, user.deleteOtpRequestCount - 1);
    user.deleteAccountOTP = null;
    user.deleteAccountOTPExpiry = null;
    await user.save();
    res.status(500);
    throw new Error('Failed to send confirmation email. Please try again.');
  }
});

// =====================================================
// @desc    Step 2 of 2 — verify the emailed code, cancel the Stripe
//          subscription immediately, then permanently delete the account.
// @route   DELETE /api/auth/me
// @access  Private
// =====================================================
const DELETE_OTP_MAX_ATTEMPTS = 5;

const deleteAccount = asyncHandler(async (req, res) => {
  const { otp } = req.body;

  if (!otp) {
    res.status(400);
    throw new Error('Confirmation code is required');
  }

  const user = await User.findById(req.user._id).select(
    '+deleteAccountOTP +deleteAccountOTPExpiry +deleteOtpAttempts +stripeSubscriptionId'
  );

  if (!user || !user.deleteAccountOTP || !user.deleteAccountOTPExpiry) {
    res.status(400);
    throw new Error('Invalid or expired code. Please request a new one.');
  }

  if (new Date() > user.deleteAccountOTPExpiry) {
    user.deleteAccountOTP = null;
    user.deleteAccountOTPExpiry = null;
    await user.save();
    res.status(400);
    throw new Error('Code has expired. Please request a new one.');
  }

  if ((user.deleteOtpAttempts || 0) >= DELETE_OTP_MAX_ATTEMPTS) {
    user.deleteAccountOTP = null;
    user.deleteAccountOTPExpiry = null;
    await user.save();
    res.status(400);
    throw new Error('Too many incorrect attempts. Please request a new code.');
  }

  if (user.deleteAccountOTP !== String(otp).trim()) {
    user.deleteOtpAttempts = (user.deleteOtpAttempts || 0) + 1;
    await user.save();
    res.status(400);
    throw new Error('Invalid code. Please check and try again.');
  }

  // 1) Stop billing immediately. If this fails for any reason other than
  //    "already gone", abort so we never delete a user who is still being charged.
  if (user.stripeSubscriptionId) {
    try {
      await stripe.subscriptions.cancel(user.stripeSubscriptionId);
    } catch (err) {
      const alreadyGone =
        err.code === 'resource_missing' ||
        /already.*cancel/i.test(err.message || '');
      if (!alreadyGone) {
        console.error('❌ Delete account: Stripe cancel failed:', err.message);
        res.status(500);
        throw new Error('Could not cancel your subscription. Please try again or contact support.');
      }
    }
  }

  // 2) Delete the account itself
  await User.deleteOne({ _id: user._id });

  console.log(`🗑️ Account deleted by user request: ${user.email}`);
  res.status(200).json({ message: 'Account deleted' });
});

// =====================================================
// @desc    Send OTP for password reset
// @route   POST /api/auth/forgot-password
// @access  Public
// =====================================================
const forgotPassword = asyncHandler(async (req, res) => {
  const { email } = req.body;

  if (!email) {
    res.status(400);
    throw new Error('Email is required');
  }

  const user = await User.findOne({ email: email.toLowerCase().trim() })
    .select('+resetPasswordOTP +resetPasswordOTPExpiry +otpRequestCount +otpWindowStart');

  if (!user) {
    res.status(404);
    throw new Error('No account found with this email address');
  }

  // ── Rate limit check ──────────────────────────────────────────────────────
  const now = Date.now();
  const windowStart = user.otpWindowStart ? user.otpWindowStart.getTime() : 0;
  const windowExpiry = windowStart + OTP_WINDOW_MS;
  const inWindow = now < windowExpiry;

  if (inWindow && user.otpRequestCount >= OTP_LIMIT) {
    // Tell the user exactly how many minutes are left
    const minutesLeft = Math.ceil((windowExpiry - now) / 60000);
    res.status(429);
    throw new Error(
      `Too many code requests. Please try again in ${minutesLeft} minute${minutesLeft === 1 ? '' : 's'}.`
    );
  }

  // Reset window if it has expired, otherwise increment
  if (!inWindow) {
    user.otpWindowStart  = new Date(now);
    user.otpRequestCount = 1;
  } else {
    user.otpRequestCount += 1;
  }
  // ─────────────────────────────────────────────────────────────────────────

  // Generate 6-digit OTP
  const otp = crypto.randomInt(100000, 999999).toString();
  user.resetPasswordOTP       = otp;
  user.resetPasswordOTPExpiry = new Date(now + 10 * 60 * 1000); // 10 min
  await user.save();

  try {
    await sendOTPEmail(user.email, otp, user.name);
    console.log(`✅ OTP sent to ${user.email} (${user.otpRequestCount}/${OTP_LIMIT} this hour)`);
    res.status(200).json({ message: 'OTP sent to your email' });
  } catch (err) {
    console.error('❌ Email send failed:', err.message);
    // Roll back count so a send failure doesn't eat one of their attempts
    user.otpRequestCount = Math.max(0, user.otpRequestCount - 1);
    user.resetPasswordOTP       = null;
    user.resetPasswordOTPExpiry = null;
    await user.save();
    res.status(500);
    throw new Error('Failed to send email. Please try again.');
  }
});

// =====================================================
// @desc    Reset password using OTP
// @route   POST /api/auth/reset-password
// @access  Public
// =====================================================
const resetPassword = asyncHandler(async (req, res) => {
  const { email, otp, newPassword } = req.body;

  if (!email || !otp || !newPassword) {
    res.status(400);
    throw new Error('Email, OTP, and new password are required');
  }

  if (newPassword.length < 6) {
    res.status(400);
    throw new Error('Password must be at least 6 characters');
  }

  const user = await User.findOne({ email: email.toLowerCase().trim() })
    .select('+password +resetPasswordOTP +resetPasswordOTPExpiry');

  if (!user || !user.resetPasswordOTP || !user.resetPasswordOTPExpiry) {
    res.status(400);
    throw new Error('Invalid or expired OTP. Please request a new one.');
  }

  if (new Date() > user.resetPasswordOTPExpiry) {
    user.resetPasswordOTP       = null;
    user.resetPasswordOTPExpiry = null;
    await user.save();
    res.status(400);
    throw new Error('OTP has expired. Please request a new one.');
  }

  if (user.resetPasswordOTP !== otp.trim()) {
    res.status(400);
    throw new Error('Invalid OTP. Please check the code and try again.');
  }

  // Reject if new password is the same as the current one
  const isSamePassword = await user.matchPassword(newPassword);
  if (isSamePassword) {
    res.status(400);
    throw new Error('New password must be different from your current password.');
  }

  user.password               = newPassword;
  user.resetPasswordOTP       = null;
  user.resetPasswordOTPExpiry = null;
  // ✅ Clear rate limit on successful reset so they start fresh next time
  user.otpRequestCount = 0;
  user.otpWindowStart  = null;
  await user.save();

  console.log(`✅ Password reset for ${user.email}`);
  res.status(200).json({ message: 'Password reset successfully' });
});

module.exports = {
  registerUser,
  loginUser,
  logoutUser,
  getMe,
  requestDeleteOtp,
  deleteAccount,
  forgotPassword,
  resetPassword,
};
