// AI chat moderation service using the Gemini API with:
//   - Hard request timeout (AbortController) so slow AI calls never stall live chat.
//   - Safe keyword fallback whenever GEMINI_API_KEY is absent, times out, or errors.
//
// Moderation only blocks abusive, hateful, harassing, or threatening content.
// Normal cricket banter ("what a shot!", "terrible bowling", "drop him!") is allowed.

const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';

// Conservative word-boundary regexes for the offline/fallback moderation filter.
// Designed to catch clear abuse, hate speech, harassment, and threats without false-positiving
// on common cricket words like "hit", "shot", "out", "attack", or "smash".
const BLOCKED_PATTERNS = [
  /\b(idiot|moron|stupid\s+fuck|bastard|asshole|dickhead|bitch|slut|whore|cunt|motherfucker|fucker|fuck\s+you|stfu)\b/i,
  /\b(kill\s+yourself|kys|i\s+will\s+kill\s+you|hope\s+you\s+die|go\s+die|murder\s+you)\b/i,
  /\b(nigger|nigga|faggot|fag|retard|chink|spic|kike|paki)\b/i,
  /\b(hate\s+all\s+\w+|subhuman|scum\s+of\s+the\s+earth)\b/i,
];

/**
 * Normalizes simple obfuscation (repeated symbols / zero-width chars / leetspeak digits)
 * before checking fallback keyword patterns.
 */
function normalizeForCheck(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[@]/g, 'a')
    .replace(/[0]/g, 'o')
    .replace(/[1!]/g, 'i')
    .replace(/[3]/g, 'e')
    .replace(/[$5]/g, 's')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Offline keyword fallback used when Gemini is unavailable or unconfigured.
 */
function fallbackModerate(text) {
  const normalized = normalizeForCheck(text);
  const raw = String(text || '').toLowerCase();

  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(raw) || pattern.test(normalized)) {
      return {
        blocked: true,
        reason: 'Flagged by fallback keyword filter',
        source: 'fallback',
      };
    }
  }

  return {
    blocked: false,
    reason: 'Passed fallback keyword filter',
    source: 'fallback',
  };
}

/**
 * Extracts a JSON verdict { blocked, reason } from Gemini's text response.
 */
function parseGeminiVerdict(rawText) {
  if (!rawText) return null;

  // Strip optional markdown code fences if the model wraps JSON in ```json ... ```.
  const cleaned = rawText
    .replace(/```json\s*/gi, '')
    .replace(/```/g, '')
    .trim();

  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;

  try {
    const parsed = JSON.parse(match[0]);
    if (typeof parsed.blocked === 'boolean') {
      return {
        blocked: parsed.blocked,
        reason: typeof parsed.reason === 'string' ? parsed.reason : 'Moderated by Gemini',
        source: 'gemini',
      };
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Moderates a live cricket chat message via Gemini API (with timeout + fallback).
 * Always resolves to { blocked: boolean, reason: string, source: 'gemini' | 'fallback' }.
 */
async function moderateMessage(text, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const isPlaceholder = !apiKey || apiKey === 'replace_with_gemini_key';

  if (isPlaceholder) {
    return fallbackModerate(text);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const endpoint =
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(DEFAULT_GEMINI_MODEL)}` +
      `:generateContent?key=${encodeURIComponent(apiKey)}`;

    const prompt = [
      'You are a strict content moderator for a live cricket fan chat.',
      'Decide if the following message contains abusive language, hate speech, harassment, slurs, or threats.',
      'Allow normal cricket banter, excitement, and mild sports criticism.',
      'Respond ONLY with valid JSON: {"blocked": true|false, "reason": "short reason"}',
      '',
      `Message: ${JSON.stringify(String(text))}`,
    ].join('\n');

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 80,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!response.ok) {
      console.warn(`Gemini moderation returned HTTP ${response.status}; using fallback filter.`);
      return fallbackModerate(text);
    }

    const data = await response.json();

    // If Gemini itself refused the prompt for safety reasons, block the message.
    if (data?.promptFeedback?.blockReason) {
      return {
        blocked: true,
        reason: `Gemini safety block: ${data.promptFeedback.blockReason}`,
        source: 'gemini',
      };
    }

    const candidate = data?.candidates?.[0];
    if (candidate?.finishReason === 'SAFETY') {
      return {
        blocked: true,
        reason: 'Gemini safety filter triggered',
        source: 'gemini',
      };
    }

    const responseText = candidate?.content?.parts?.[0]?.text;
    const verdict = parseGeminiVerdict(responseText);

    if (verdict) {
      return verdict;
    }

    console.warn('Gemini moderation response was unparseable; using fallback filter.');
    return fallbackModerate(text);
  } catch (err) {
    if (err.name === 'AbortError') {
      console.warn(`Gemini moderation timed out after ${timeoutMs}ms; using fallback filter.`);
    } else {
      console.warn('Gemini moderation request failed; using fallback filter:', err.message);
    }
    return fallbackModerate(text);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  moderateMessage,
  fallbackModerate,
};
