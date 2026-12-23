/**
 * The text of every message the gateway sends. Plain text only, short, and each says why the person got it. No tracking links:
 * the sender turns Mailgun's click and open tracking off, because a rewritten reset link is both unreliable and a leak.
 * Never put content from a workspace (prompts, files, model output) in a message.
 */
const SIGN_OFF = '\n--\nFramewrite Workspace';

export function resetEmail({ link, minutes }) {
  return {
    subject: 'Reset your Framewrite Workspace password',
    text: `Someone asked to reset the password for this email address.\n\nTo choose a new password, open this link within ${minutes} minutes. It works once:\n\n${link}\n\nIf this was not you, ignore this message: your password has not changed and nobody can use the link without this email.${SIGN_OFF}\n`,
  };
}

export function passwordChangedEmail({ loginUrl }) {
  return {
    subject: 'Your Framewrite Workspace password was changed',
    text: `The password for this account was just changed, and every signed-in session was ended.\n\nIf you did this, you can ignore this message. If you did not, reset your password now (${loginUrl}) and tell whoever runs this service.${SIGN_OFF}\n`,
  };
}

export function inviteEmail({ link, days }) {
  const expiry = days > 0 ? ` The invitation is valid for ${days} day${days === 1 ? '' : 's'}.` : '';
  return {
    subject: 'You are invited to Framewrite Workspace',
    text: `You have been invited to Framewrite Workspace, a private workspace where an AI agent can work for you.\n\nOpen this link to create your account. It works once:\n\n${link}\n${expiry}\n\nIf you were not expecting this, you can ignore it.${SIGN_OFF}\n`,
  };
}

export function taskFinishedEmail({ openUrl, stopUrl }) {
  return {
    subject: 'Your Framewrite Workspace workspace finished working',
    text: `Your agent stopped working while you were away, and the workspace has paused. Your files and sessions are kept.\n\nOpen it again: ${openUrl}\n\nYou get at most one of these every few hours. To stop them: ${stopUrl}${SIGN_OFF}\n`,
  };
}

const SCAN_ENDING = { done: 'finished', stopped: 'stopped before it was done', failed: 'did not complete' };

/**
 * The note that a scan is over. It carries the host (the person's own verified domain), the counts and a link, and nothing the scan found: finding text
 * is written by the scanned site and a model, and an email is not the place for it.
 */
export function scanFinishedEmail({ domain, status, counts, url, stopUrl }) {
  const found = counts ? `Found: ${counts.critical} critical, ${counts.high} high, ${counts.medium} medium, ${counts.low} low.` : 'No results were recorded.';
  return {
    subject: `Your Framewrite scan of ${domain} ${SCAN_ENDING[status] ?? 'ended'}`,
    text: `Your security scan of ${domain} ${SCAN_ENDING[status] ?? 'ended'}.\n\n${found}\n\nRead the results: ${url}\n\nYou asked to be told when this scan ended. To stop these emails: ${stopUrl}${SIGN_OFF}\n`,
  };
}

export function waitlistConfirmEmail({ link }) {
  return {
    subject: 'Confirm your place on the Framewrite Workspace waitlist',
    text: `Someone asked to put this email address on the waitlist for Framewrite Workspace, a private workspace where an AI agent can work for you.\n\nTo stay on the list, confirm that the address is yours:\n\n${link}\n\nIf this was not you, ignore this message: nothing happens and you will not be contacted.${SIGN_OFF}\n`,
  };
}

export function testEmail() {
  return {
    subject: 'Framewrite Workspace mail test',
    text: `This is a test message from the Framewrite Workspace gateway. If you can read it, outgoing mail works.${SIGN_OFF}\n`,
  };
}
