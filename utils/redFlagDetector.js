/**
 * Red Flag Content Filter & Detection Engine
 * Detects attempts to share personal contact info or take transactions off-platform.
 */

const CATEGORY_LABELS = {
  off_platform_payment: 'Off-Platform Payment',
  phone: 'Phone Number',
  email: 'Email Address',
  url: 'External Link',
  social_handle: 'Social / Off-Platform Contact',
};

const WHITELISTED_DOMAINS = ['ultrahealers.com'];

const isWhitelistedHost = (value) => {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return false;

  // Email format: check domain strictly after '@'
  if (raw.includes('@') && !raw.includes('://')) {
    const emailDomain = raw.split('@').pop()?.trim() || '';
    return WHITELISTED_DOMAINS.some(
      (domain) => emailDomain === domain || emailDomain.endsWith(`.${domain}`)
    );
  }

  // URL / bare domain format: parse actual hostname via URL
  try {
    const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const hostname = new URL(candidate).hostname.toLowerCase();
    return WHITELISTED_DOMAINS.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
    );
  } catch {
    return false;
  }
};

// Matches ISO dates (2026-11-26) or slash dates (11/26/2026) so they aren't misread as phone numbers
const DATE_LIKE_REGEX = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})$/;

// Context tokens immediately preceding a 10-15 digit ID that indicate an order/booking/Zoom ID rather than a phone
const ID_CONTEXT_BEFORE_REGEX = /(?:order|ref|reference|booking|meeting|zoom|ticket|invoice|confirmation|tracking|id)\s*[:#-]?\s*$/i;

const RULES = [
  {
    category: 'off_platform_payment',
    patterns: [
      // Global & regional P2P wallets, remittance services, and crypto (supports spaces or hyphens)
      /\b(?:venmo|zelle|cash[\s-]*app|cashapp|pay[\s-]*pal|paypal|apple[\s-]*pay|google[\s-]*pay|gpay|revolut|transferwise|remitly|xoom|worldremit|payoneer|skrill|neteller|airtm|western[\s-]*union|moneygram|ria\s*money|monzo|starling\s*bank|chime\s*bank|interac|e[\s-]?transfer|sepa|bacs|chaps|faster\s*payments|bizum|twint|mb\s*way|swish|vipps|mobilepay|blik|sofort|giropay|satispay|payid|osko|bpay|paynow|paylah|duitnow|grabpay|touch\s*'?\s*n\s*go|paytm|phonepe|bhim|upi\s*(?:id|pay|transfer)?|imps|neft|rtgs|alipay|wechat\s*pay|paypay|kakaopay|gopay|promptpay|zalopay|gcash|paymaya|gotyme|instapay|pesonet|mercado\s*pago|nequi|daviplata|yape|spei|m-?pesa|flutterwave|paystack|stc\s*pay|binance\s*pay|coinbase|metamask|bitcoin|usdt|usdc|ethereum|crypto\s*(?:wallet|transfer|pay)?)\b/gi,
      // Cash App $cashtag (e.g., $johnhealer)
      /(?<!\w)\$[a-z][a-z0-9_]{2,20}\b/gi,
      // Contextual Wise / Pix / Maya (avoiding false positives on common English words)
      /\b(?:wise\s*(?:transfer|account|pay|app|link)|(?:via|through|on|using|by)\s+wise|pix\s*(?:key|transfer|pay)|(?:via|through|with|by)\s+pix|maya\s*(?:pay|account|number|wallet))\b/gi,
      // International banking identifiers & wire/transfer terms
      /\b(?:iban|swift\s*(?:code|bic)?|bic\s*code|routing\s*(?:number|#|no\.?)|aba\s*(?:number|routing)|sort\s*code|bsb\s*(?:code|number)?|ifsc\s*(?:code)?|transit\s*(?:number|code)|clabe|wire\s*transfer|bank\s*transfer|bank\s*deposit|direct\s*deposit|direct\s*transfer|ach\s*transfer|money\s*transfer|international\s*(?:wire|transfer|bank)|overseas\s*(?:transfer|bank|payment)|remittance|bank\s*account(?:\s*(?:number|#|no\.?|details|info))?|account\s*(?:number|#|no\.?)\s*[:#]?\s*\d{5,}|wallet\s+address)\b/gi,
      // Actual IBAN format restricted to valid ISO-13616 country codes (avoids UH booking refs like UH2612345678)
      /\b(?:AD|AE|AL|AT|AZ|BA|BE|BG|BH|BR|CH|CR|CY|CZ|DE|DK|DO|EE|EG|ES|FI|FO|FR|GB|GE|GI|GL|GR|GT|HR|HU|IE|IL|IQ|IS|IT|JO|KW|KZ|LB|LC|LI|LT|LU|LV|MC|MD|ME|MK|MR|MT|MU|NL|NO|PK|PL|PS|PT|QA|RO|RS|SA|SC|SE|SI|SK|SM|ST|SV|TL|TN|TR|UA|VA|VG|XK)\d{2}(?:[\s-]?[A-Z0-9]{4}){2,7}(?:[\s-]?[A-Z0-9]{1,4})?\b/gi,
      // Major international / overseas bank names
      /\b(?:hsbc|barclays|lloyds\s*bank|natwest|santander|wells\s*fargo|bank\s*of\s*america|bofa|citibank|scotiabank|commbank|commonwealth\s*bank|westpac|deutsche\s*bank|bnp\s*paribas|maybank|icici\s*bank|hdfc\s*bank|unionbank|metrobank|landbank|bdo\s*unibank)\b/gi,
      // Shorter bank names requiring banking/payment context
      /\b(?:send|pay|transfer|deposit|wire|my|bank)\s+(?:to\s+)?(?:my\s+)?(?:chase|citi|td\s*bank|rbc|bmo|cibc|dbs|ocbc|uob|cimb|anz|nab|ing|bbva|icici|hdfc|sbi|bdo|bpi)\b/gi,
      // Off-platform circumvention phrases
      /\b(?:pay\s+(?:me\s+|us\s+)?(?:in\s+)?cash|pay\s+(?:me\s+|us\s+)?directly|pay\s+(?:me\s+|us\s+)?outside|send\s+(?:money|funds|payment)\s+(?:directly|to\s+my|via|through)|book\s+directly|transact\s+outside|avoid\s+(?:the\s+)?(?:platform\s+)?fees?|skip\s+(?:the\s+)?(?:platform\s+)?fees?|save\s+on\s+(?:the\s+)?fees?|off[- ]?platform|outside\s+(?:the\s+)?(?:app|platform|site|website))\b/gi,
    ],
  },
  {
    category: 'email',
    patterns: [
      /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi,
      /\b[a-z0-9._%+-]+\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\bat\b)\s*(?:gmail|yahoo|outlook|hotmail|icloud|protonmail|live|aol|[a-z0-9-]+)\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\bdot\b|\.)\s*(?:com|net|org|io|co|me|edu|gov)\b/gi,
    ],
  },
  {
    category: 'phone',
    patterns: [
      // Standard formatted phone numbers: +1 (555) 123-4567, (555) 123-4567, 555-123-4567, 555.123.4567
      /(?<!\d)(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{3}[\s.-])\d{3,4}[\s.-]\d{4}(?!\d)/g,
      // International phone formats: +44 7911 123456, +91 98765 43210, +33 6 12 34 56 78, 0412 345 678
      /(?<!\d)\+\d{1,3}[\s.-]\d{1,5}[\s.-]\d{2,6}(?:[\s.-]\d{2,6}){0,3}(?!\d)/g,
      /(?<!\d)0\d{3}[\s.-]\d{3}[\s.-]\d{3}(?!\d)/g,
      // Contiguous 10-15 digit phone numbers (not attached to letters like UH2612345678)
      /(?<![A-Za-z0-9#])\+?\d{10,15}(?!\d)/g,
      // Heavily spaced digits (7+ single digits separated by spaces/dashes/dots)
      /(?<!\d)(?:\d[\s._-]){6,14}\d(?!\d)/g,
      // Written-out number words (7+ consecutive number words, allowing trailing punctuation)
      /\b(?:(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)(?:[\s,-]+|(?=[.!?;:]|$))){7,}/gi,
    ],
  },
  {
    category: 'url',
    patterns: [
      /\bhttps?:\/\/[^\s<>()]+/gi,
      /\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>()]*)?/gi,
      /\b[a-z0-9-]+\.(?:com|net|org|io|co|me|app|site|link|ee|ly|calendly\.com)(?:\/[^\s<>()]*)?/gi,
    ],
  },
  {
    category: 'social_handle',
    patterns: [
      /\b(?:whatsapp|whats[\s-]*app|telegram|snapchat|instagram|facebook|messenger|wechat|viber|skype|discord)\b/gi,
      /\b(?:ig|fb|sc|wa|insta)\s*[:@]\s*[a-z0-9._-]{2,30}\b/gi,
      /\b(?:dm\s+me|hit\s+me\s+up\s+on|find\s+me\s+on|message\s+me\s+on)\b/gi,
      /(?<![a-z0-9._%+-])@[a-z0-9._]{3,30}\b/gi,
    ],
  },
];

const buildWarningMessage = (categories) => {
  if (!categories.length) return null;
  if (categories.includes('off_platform_payment')) {
    return 'For your safety and payment protection, please keep all bookings and payments on UltraHealers. Off-platform transactions are not covered by our refund or dispute policies.';
  }
  return 'For your safety and privacy, please keep communication on UltraHealers. Sharing personal contact info or external links may be flagged for review.';
};

/**
 * Analyze a chat message for red-flag patterns.
 * @param {string} rawText
 * @returns {{
 *   flagged: boolean,
 *   severity: 'low' | 'medium' | 'high' | null,
 *   categories: string[],
 *   matches: Array<{ category: string, label: string, match: string }>,
 *   warningMessage: string | null
 * }}
 */
function detectRedFlags(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return {
      flagged: false,
      severity: null,
      categories: [],
      matches: [],
      warningMessage: null,
    };
  }

  const text = rawText.trim();
  const seen = new Set();
  const matches = [];
  const categorySet = new Set();

  for (const rule of RULES) {
    for (const pattern of rule.patterns) {
      pattern.lastIndex = 0;
      let m;
      while ((m = pattern.exec(text)) !== null) {
        const matchedText = String(m[0] || '').trim();
        if (!matchedText) continue;

        // Skip whitelisted UltraHealers URLs / emails
        if ((rule.category === 'url' || rule.category === 'email') && isWhitelistedHost(matchedText)) {
          continue;
        }

        // Skip date-like strings or order/booking/Zoom IDs misread as phones
        if (rule.category === 'phone') {
          if (DATE_LIKE_REGEX.test(matchedText)) continue;
          const prefixSlice = text.slice(Math.max(0, m.index - 24), m.index);
          if (/^\d{10,15}$/.test(matchedText) && ID_CONTEXT_BEFORE_REGEX.test(prefixSlice)) {
            continue;
          }
        }

        // Avoid double-counting an email domain as a bare URL
        if (rule.category === 'url') {
          const charBefore = m.index > 0 ? text[m.index - 1] : '';
          if (charBefore === '@') continue;
        }

        const dedupeKey = `${rule.category}:${matchedText.toLowerCase()}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          categorySet.add(rule.category);
          matches.push({
            category: rule.category,
            label: CATEGORY_LABELS[rule.category] || rule.category,
            match: matchedText,
          });
        }
      }
    }
  }

  const categories = Array.from(categorySet);
  if (categories.length === 0) {
    return {
      flagged: false,
      severity: null,
      categories: [],
      matches: [],
      warningMessage: null,
    };
  }

  let severity = 'low';
  if (categories.includes('off_platform_payment') || categories.length >= 2) {
    severity = 'high';
  } else if (categories.some((c) => ['phone', 'email', 'url'].includes(c))) {
    severity = 'medium';
  }

  return {
    flagged: true,
    severity,
    categories,
    matches,
    warningMessage: buildWarningMessage(categories),
  };
}

module.exports = {
  detectRedFlags,
  CATEGORY_LABELS,
};
