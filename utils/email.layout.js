// One branded layout for every KOLski email, rendered both as HTML and as plain text
// from the same list of content blocks, so the two versions cannot drift apart.
//
// Every value is HTML-escaped when it is placed into the HTML version (names, messages,
// codes, URLs), so nothing a user typed can inject markup into an email.

const BRAND = 'KOLski';
const TAGLINE = 'Paper trading with real market data';
const DEFAULT_CLIENT_BASE_URL = 'http://localhost:3000';

const COLORS = {
  page: '#0b1220',
  card: '#111a2b',
  border: '#24324a',
  text: '#e2e8f0',
  muted: '#a5b4c8',
  accent: '#38bdf8',
  button: '#2563eb',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getClientBaseUrl() {
  return (process.env.CLIENT_BASE_URL || DEFAULT_CLIENT_BASE_URL).replace(/\/$/, '');
}

// Only http(s) links are ever rendered as links.
function safeUrl(url) {
  const value = String(url || '');
  return /^https?:\/\//i.test(value) ? value : '';
}

const fontStack = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

function renderBlockHtml(block) {
  switch (block.type) {
    case 'code':
      return `<p style="margin:16px 0;font-size:28px;font-weight:700;letter-spacing:6px;color:${COLORS.text};font-family:'Courier New',monospace;">${escapeHtml(block.text)}</p>`;
    case 'button': {
      const url = safeUrl(block.url);
      if (!url) return '';
      return `<p style="margin:20px 0;"><a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 20px;border-radius:8px;background:${COLORS.button};color:#ffffff;font-weight:600;text-decoration:none;">${escapeHtml(block.label)}</a></p>`;
    }
    case 'link': {
      const url = safeUrl(block.url);
      if (!url) return '';
      return `<p style="margin:12px 0;font-size:13px;color:${COLORS.muted};">${escapeHtml(block.label)}<br><a href="${escapeHtml(url)}" style="color:${COLORS.accent};word-break:break-all;">${escapeHtml(url)}</a></p>`;
    }
    case 'note':
      return `<p style="margin:12px 0;font-size:13px;line-height:1.5;color:${COLORS.muted};">${escapeHtml(block.text)}</p>`;
    case 'paragraph':
    default:
      return `<p style="margin:12px 0;font-size:15px;line-height:1.6;color:${COLORS.text};">${escapeHtml(block.text)}</p>`;
  }
}

function renderBlockText(block) {
  if (block.htmlOnly) return '';
  switch (block.type) {
    case 'code':
      return String(block.text ?? '');
    case 'button':
    case 'link': {
      const url = safeUrl(block.url);
      return url ? `${block.label}: ${url}` : '';
    }
    default:
      return String(block.text ?? '');
  }
}

// heading: the title inside the email; greetingName: the recipient's name ("Hi <name>,");
// blocks: [{ type: 'paragraph' | 'note' | 'code' | 'button' | 'link', text | label, url }].
// A block with htmlOnly: true is left out of the plain-text version (for example the
// "if the button does not work" link, which plain text already shows as a URL).
function renderEmail({ heading, greetingName, blocks = [] }) {
  const clientBaseUrl = safeUrl(getClientBaseUrl());
  const greeting = `Hi ${greetingName || 'there'},`;
  const allBlocks = [{ type: 'paragraph', text: greeting }, ...blocks];

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)}</title>
</head>
<body style="margin:0;padding:0;background:${COLORS.page};font-family:${fontStack};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${COLORS.page};padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:${COLORS.card};border:1px solid ${COLORS.border};border-radius:14px;">
<tr><td style="padding:20px 28px;border-bottom:1px solid ${COLORS.border};">
<span style="font-size:20px;font-weight:700;color:${COLORS.text};">${BRAND}</span><br>
<span style="font-size:12px;color:${COLORS.muted};">${TAGLINE}</span>
</td></tr>
<tr><td style="padding:24px 28px;">
<h1 style="margin:0 0 8px;font-size:20px;line-height:1.3;color:${COLORS.text};">${escapeHtml(heading)}</h1>
${allBlocks.map(renderBlockHtml).filter(Boolean).join('\n')}
<p style="margin:20px 0 0;font-size:15px;color:${COLORS.text};">The ${BRAND} Team</p>
</td></tr>
<tr><td style="padding:16px 28px;border-top:1px solid ${COLORS.border};font-size:12px;line-height:1.5;color:${COLORS.muted};">
${BRAND} is a paper-trading demo: every balance is virtual and nothing here is financial advice.<br>
${clientBaseUrl ? `<a href="${escapeHtml(clientBaseUrl)}" style="color:${COLORS.accent};">${escapeHtml(clientBaseUrl.replace(/^https?:\/\//i, ''))}</a>` : ''}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    `${BRAND} — ${TAGLINE}`,
    '',
    heading,
    '',
    ...allBlocks.map(renderBlockText).filter(Boolean).flatMap((line) => [line, '']),
    `The ${BRAND} Team`,
    '',
    '--',
    `${BRAND} is a paper-trading demo: every balance is virtual and nothing here is financial advice.`,
    clientBaseUrl,
  ].join('\n').trim() + '\n';

  return { html, text };
}

module.exports = {
  BRAND,
  escapeHtml,
  getClientBaseUrl,
  renderEmail,
};
