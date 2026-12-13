import { taskTerms } from './recall-query.js';

/** Show the matching passage, retaining an explicit full-message read path elsewhere. */
export function memoryExcerpt(content: string, query: string, maxChars: number): string {
  const budget = Math.max(0, Math.floor(maxChars));
  if (content.length <= budget) return content;
  if (budget < 5) return content.slice(0, budget);
  const lower = content.toLowerCase();
  const terms = taskTerms(query);
  const positions = terms.map(term => ({ ...term, at: lower.indexOf(term.text) })).filter(term => term.at >= 0);
  // Prefer specific identifiers and subjects over generic words such as 'memory'.
  positions.sort((a, b) => b.weight - a.weight || a.at - b.at);
  const anchor = positions[0]?.at ?? 0;
  if (anchor < budget - 4) return content.slice(0, budget - 1) + '…';
  const start = Math.max(0, anchor - Math.floor(budget / 4));
  const prefix = start > 0 ? '…' : '';
  const available = budget - prefix.length - 1;
  const body = content.slice(start, start + available);
  return prefix + body + (start + body.length < content.length ? '…' : '');
}
