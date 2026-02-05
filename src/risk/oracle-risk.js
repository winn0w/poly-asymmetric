/**
 * Oracle Risk Assessment
 * 
 * Evaluates the likelihood of resolution disputes for a market.
 * High oracle risk = avoid trading (unclear how it will resolve).
 */

const AMBIGUOUS_TERMS = [
  'effectively', 'significantly', 'major', 'approximately', 'around',
  'could be considered', 'substantial', 'largely', 'primarily',
  'meaningful', 'notable', 'considerable', 'roughly', 'about',
];

const HIGH_RISK_PATTERNS = [
  /\bif\s+.*?\bthen\b/i,           // Conditional resolution
  /\bsubject\s+to\b/i,             // Subject to interpretation
  /\bdepending\s+on\b/i,           // Depends on something
  /\bto\s+be\s+determined\b/i,     // TBD
  /\bat\s+discretion\b/i,          // Discretionary
];

/**
 * Assess oracle/resolution risk for an event
 * @param {Object} event - Event with title, description, resolutionSource
 * @returns {number} Risk score 0-1 (higher = more risky)
 */
export function assessOracleRisk(event) {
  let score = 0;
  const text = `${event.title || ''} ${event.description || ''} ${event.rulesDescription || ''}`.toLowerCase();

  // 1. Ambiguous term detection (+0.1 each, max 0.3)
  let ambiguousCount = 0;
  for (const term of AMBIGUOUS_TERMS) {
    if (text.includes(term)) ambiguousCount++;
  }
  score += Math.min(ambiguousCount * 0.1, 0.3);

  // 2. High-risk pattern detection (+0.15 each, max 0.3)
  let patternCount = 0;
  for (const pattern of HIGH_RISK_PATTERNS) {
    if (pattern.test(text)) patternCount++;
  }
  score += Math.min(patternCount * 0.15, 0.3);

  // 3. Category-based risk
  const category = (event.category || '').toLowerCase();
  if (category === 'crypto') score += 0.15;        // Crypto has had resolution issues
  if (category === 'social') score += 0.1;         // Social/meme often subjective
  if (category === 'entertainment') score += 0.05; // Some subjectivity

  // 4. No clear resolution source
  if (!event.resolutionSource || event.resolutionSource === 'multiple') {
    score += 0.15;
  }

  // 5. Self-referential (Polymarket about itself = conflict of interest)
  if (text.includes('polymarket')) {
    score += 0.25;
  }

  // 6. Long/complex description = more room for interpretation
  const descLength = (event.description || '').length;
  if (descLength > 2000) score += 0.1;
  if (descLength > 5000) score += 0.1;

  // 7. Multiple conditions in title
  const andOr = (text.match(/\b(and|or)\b/gi) || []).length;
  if (andOr >= 3) score += 0.1;

  return Math.min(1.0, score);
}

/**
 * Check if oracle risk is acceptable for trading
 */
export function isOracleRiskAcceptable(event, maxRisk = 0.7) {
  const risk = assessOracleRisk(event);
  return risk < maxRisk;
}

/**
 * Get position adjustment factor based on oracle risk
 * High risk = reduce position size
 */
export function getOracleRiskAdjustment(event) {
  const risk = assessOracleRisk(event);
  if (risk >= 0.7) return 0;       // Don't trade
  if (risk >= 0.5) return 0.5;     // Half position
  if (risk >= 0.3) return 0.75;    // 75% position
  return 1.0;                      // Full position
}
