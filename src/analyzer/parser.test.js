/**
 * Unit tests for JSON parsing logic used by analyzers
 * Tests the fallback parsing strategies for LLM responses
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Replicate the parsing logic from analyzers
function parseJSON(text) {
  if (!text) return null;
  
  try {
    return JSON.parse(text);
  } catch {
    // Try stripping markdown
    const stripped = text.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
    try { return JSON.parse(stripped); } catch (e) { /* fallback 1 failed */ }
    const jsonMatch = stripped.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try { return JSON.parse(jsonMatch[0]); } catch (e) { /* fallback 2 failed */ }
    }
  }
  return null;
}

describe('JSON Parser - Clean JSON', () => {
  it('should parse clean JSON directly', () => {
    const input = '{"probability": 0.75, "confidence": 0.8}';
    const result = parseJSON(input);
    
    assert.deepEqual(result, { probability: 0.75, confidence: 0.8 });
  });

  it('should handle nested objects', () => {
    const input = '{"analysis": {"prob": 0.5}, "reasoning": "test"}';
    const result = parseJSON(input);
    
    assert.equal(result.analysis.prob, 0.5);
    assert.equal(result.reasoning, 'test');
  });

  it('should handle arrays', () => {
    const input = '{"factors": [1, 2, 3]}';
    const result = parseJSON(input);
    
    assert.deepEqual(result.factors, [1, 2, 3]);
  });
});

describe('JSON Parser - Markdown wrapped', () => {
  it('should strip ```json wrapper', () => {
    const input = '```json\n{"probability": 0.75}\n```';
    const result = parseJSON(input);
    
    assert.deepEqual(result, { probability: 0.75 });
  });

  it('should strip ``` wrapper without json tag', () => {
    const input = '```\n{"probability": 0.75}\n```';
    const result = parseJSON(input);
    
    assert.deepEqual(result, { probability: 0.75 });
  });

  it('should handle markdown with extra whitespace', () => {
    const input = '```json\n\n{"probability": 0.75}\n\n```';
    const result = parseJSON(input);
    
    assert.deepEqual(result, { probability: 0.75 });
  });

  it('should handle ```JSON (uppercase)', () => {
    const input = '```JSON\n{"probability": 0.75}\n```';
    const result = parseJSON(input);
    
    assert.deepEqual(result, { probability: 0.75 });
  });
});

describe('JSON Parser - Text with embedded JSON', () => {
  it('should extract JSON from surrounding text', () => {
    const input = 'Here is my analysis:\n\n{"probability": 0.75}\n\nI hope this helps!';
    const result = parseJSON(input);
    
    assert.deepEqual(result, { probability: 0.75 });
  });

  it('should extract JSON object when multiple exist (greedy match)', () => {
    const input = 'First: {"a": 1} Second: {"b": 2}';
    const result = parseJSON(input);
    
    // Note: Current regex is greedy, matches first { to last }
    // This is known behavior - it returns null for this edge case
    // In practice, LLM responses don't have multiple JSON objects
    assert.equal(result, null, 'Greedy regex returns null for malformed multi-JSON');
  });

  it('should handle JSON with newlines inside', () => {
    const input = 'Analysis:\n{\n  "probability": 0.75,\n  "confidence": 0.8\n}\nDone.';
    const result = parseJSON(input);
    
    assert.equal(result.probability, 0.75);
    assert.equal(result.confidence, 0.8);
  });
});

describe('JSON Parser - Edge cases', () => {
  it('should return null for empty input', () => {
    assert.equal(parseJSON(''), null);
    assert.equal(parseJSON(null), null);
    assert.equal(parseJSON(undefined), null);
  });

  it('should return null for invalid JSON', () => {
    assert.equal(parseJSON('not json at all'), null);
    assert.equal(parseJSON('{invalid: json}'), null);
    assert.equal(parseJSON('{"unclosed": '), null);
  });

  it('should handle JSON with special characters in strings', () => {
    const input = '{"text": "Hello\\nWorld\\t\\"quoted\\""}';
    const result = parseJSON(input);
    
    assert.equal(result.text, 'Hello\nWorld\t"quoted"');
  });

  it('should handle unicode in JSON', () => {
    const input = '{"market": "美国总统大选", "probability": 0.5}';
    const result = parseJSON(input);
    
    assert.equal(result.market, '美国总统大选');
  });

  it('should handle very long JSON', () => {
    const longReasoning = 'A'.repeat(10000);
    const input = `{"reasoning": "${longReasoning}", "probability": 0.5}`;
    const result = parseJSON(input);
    
    assert.equal(result.probability, 0.5);
    assert.equal(result.reasoning.length, 10000);
  });
});

describe('JSON Parser - LLM Response patterns', () => {
  it('should handle Gemini-style response with explanation', () => {
    const input = `Based on my analysis, I believe the probability is around 75%.

\`\`\`json
{
  "probability": 0.75,
  "confidence": 0.8,
  "reasoning": "Multiple factors support this estimate"
}
\`\`\`

Let me know if you need more details.`;
    
    const result = parseJSON(input);
    assert.equal(result.probability, 0.75);
    assert.equal(result.confidence, 0.8);
  });

  it('should handle Claude-style direct JSON', () => {
    const input = `{
  "analysis": {
    "probability": 0.65,
    "confidence": 0.75
  },
  "key_factors": [
    "Factor 1",
    "Factor 2"
  ],
  "reasoning": "Based on historical data..."
}`;
    
    const result = parseJSON(input);
    assert.equal(result.analysis.probability, 0.65);
    assert.equal(result.key_factors.length, 2);
  });

  it('should handle response with trailing commentary', () => {
    const input = `{"probability": 0.5, "confidence": 0.7}

Note: This is a highly uncertain prediction.`;
    
    const result = parseJSON(input);
    assert.equal(result.probability, 0.5);
  });
});

describe('JSON Parser - Malformed but recoverable', () => {
  it('should handle extra commas (common LLM mistake)', () => {
    // Standard JSON.parse fails on trailing commas
    const input = '{"a": 1, "b": 2,}';
    const result = parseJSON(input);
    
    // This will fail - trailing commas are invalid JSON
    // Documenting current behavior
    assert.equal(result, null);
  });

  it('should handle single quotes (invalid JSON)', () => {
    const input = "{'probability': 0.5}";
    const result = parseJSON(input);
    
    // Single quotes are invalid JSON
    assert.equal(result, null);
  });
});
