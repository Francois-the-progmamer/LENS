import { escapeHtml, sanitizeExternalUrl, stripHeaderNewlines } from './config.mjs';

export function isEmailConfigured() {
  return Boolean(
    process.env.LENS_EMAIL_WEB_APP_URL?.trim()
    && process.env.LENS_EMAIL_SECRET?.trim(),
  );
}

export async function sendMail({ to, subject, text, html }) {
  if (!isEmailConfigured()) {
    const err = new Error('Google Apps Script email delivery is not configured.');
    err.code = 'email_not_configured';
    throw err;
  }

  const response = await fetch(process.env.LENS_EMAIL_WEB_APP_URL.trim(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      secret: process.env.LENS_EMAIL_SECRET,
      to: stripHeaderNewlines(to),
      subject: stripHeaderNewlines(subject),
      text,
      html,
    }),
  });

  const result = await response.json();

  if (!response.ok || result.success !== true) {
    throw new Error(result.message || 'Google Apps Script email delivery failed.');
  }

  return result;
}
export function verificationEmailTemplate({ displayName, verifyUrl }) {
  const cleanName = String(displayName || '').trim().slice(0, 80);
  const greetingText = cleanName ? `Hi ${cleanName},` : 'Hello,';
  const greetingHtml = escapeHtml(greetingText);
  const safeUrl = sanitizeExternalUrl(verifyUrl);
  if (!safeUrl) {
    throw new Error('Verification link must use http or https.');
  }
  const escapedUrl = escapeHtml(safeUrl);
  return {
    subject: 'Verify your LENS email address',
    text: `${greetingText}\n\nConfirm your email address to activate contributions and account features on LENS:\n\n${safeUrl}\n\nThis link expires in 24 hours. If you did not create a LENS account, you can ignore this email.\n`,
    html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#263746;line-height:1.6;">
      <h2 style="color:#263d53;">Verify your email address</h2>
      <p>${greetingHtml}</p>
      <p>Confirm your email address to activate contributions and account features on LENS.</p>
      <p style="margin:24px 0;"><a href="${escapedUrl}" style="display:inline-block;padding:12px 22px;background:#263d53;color:#ffffff;text-decoration:none;font-weight:700;">Verify email address</a></p>
      <p style="font-size:12px;color:#71808b;">This link expires in 24 hours. If you did not request this, you can safely ignore this email.</p>
    </div>`,
  };
}

export function passwordResetEmailTemplate({ resetUrl }) {
  const safeUrl = sanitizeExternalUrl(resetUrl);
  if (!safeUrl) {
    throw new Error('Password reset link must use http or https.');
  }
  const escapedUrl = escapeHtml(safeUrl);
  return {
    subject: 'Reset your LENS password',
    text: `We received a request to reset your LENS password.\n\nUse this single-use link to choose a new password:\n\n${safeUrl}\n\nThis link expires in 30 minutes. If you did not request a password reset, you can ignore this email.\n`,
    html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#263746;line-height:1.6;">
      <h2 style="color:#263d53;">Reset your password</h2>
      <p>We received a request to reset the password for your LENS account.</p>
      <p style="margin:24px 0;"><a href="${escapedUrl}" style="display:inline-block;padding:12px 22px;background:#263d53;color:#ffffff;text-decoration:none;font-weight:700;">Choose a new password</a></p>
      <p style="font-size:12px;color:#71808b;">This link expires in 30 minutes. If you did not request a password reset, you can safely ignore this email.</p>
    </div>`,
  };
}

export function reauthCodeEmailTemplate({ code }) {
  const cleanCode = String(code || '').trim();
  const escapedCode = escapeHtml(cleanCode);
  return {
    subject: 'Your LENS security verification code',
    text: `Use this one-time security code to confirm your password change on LENS:\n\n${cleanCode}\n\nThis code expires in 10 minutes.\n`,
    html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#263746;line-height:1.6;">
      <h2 style="color:#263d53;">Security verification code</h2>
      <p>Enter this one-time code on LENS to confirm your password change:</p>
      <p style="font-size:28px;font-weight:800;letter-spacing:6px;color:#263d53;margin:20px 0;">${escapedCode}</p>
      <p style="font-size:12px;color:#71808b;">This code expires in 10 minutes. Never share this code with anyone.</p>
    </div>`,
  };
}

export function notificationEmailTemplate({ title, body, targetUrl, ctaLabel = 'Open LENS' }) {
  const safeTitle = String(title || 'New update on LENS').trim().slice(0, 140);
  const safeBody = String(body || '').trim().slice(0, 1000);
  const safeUrl = sanitizeExternalUrl(targetUrl);
  const escapedTitle = escapeHtml(safeTitle);
  const escapedBody = escapeHtml(safeBody);
  const escapedCta = escapeHtml(String(ctaLabel || 'Open LENS').slice(0, 40));
  const actionHtml = safeUrl
    ? `<p style="margin:24px 0;"><a href="${escapeHtml(safeUrl)}" style="display:inline-block;padding:12px 22px;background:#263d53;color:#ffffff;text-decoration:none;font-weight:700;">${escapedCta}</a></p>`
    : '';
  const actionText = safeUrl ? `\n\n${ctaLabel}: ${safeUrl}` : '';
  return {
    subject: `LENS: ${safeTitle}`,
    text: `${safeTitle}\n\n${safeBody}${actionText}\n\nYou can manage your notification preferences anytime in your LENS account settings.\n`,
    html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#263746;line-height:1.6;">
      <h2 style="color:#263d53;">${escapedTitle}</h2>
      <p>${escapedBody}</p>
      ${actionHtml}
      <p style="font-size:12px;color:#71808b;">You can manage your notification preferences anytime in your LENS account settings.</p>
    </div>`,
  };
}

