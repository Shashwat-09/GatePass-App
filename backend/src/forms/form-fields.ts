import type { FormField } from '../db/entities';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE = /^\+?\d{7,15}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_TEXT = 2000;
/** Answers longer than this never match an organiser's pattern (keeps matching time bounded). */
const MAX_PATTERN_TEXT = 200;

/**
 * Whether an organiser-written pattern is safe to run on the request thread.
 * JavaScript regexes backtrack: `^(a+)+$` against forty letters blocks the
 * whole server for hours. A pattern is accepted only when matching time stays
 * small for any answer up to MAX_PATTERN_TEXT characters:
 *  - no back-references or look-arounds;
 *  - a repeated group may not itself contain a variable repeat or an alternation;
 *  - at most three variable repeats (`*`, `+`, `{n,}`, `{n,m}`) and six optional
 *    parts (`?`) in the whole pattern.
 * Ordinary formats (`^[A-Z]{2}\d{6}$`, `^[\w-]{3,100}$`, `^(\d{4}-){2}\d{4}$`) pass.
 */
export function isSafePattern(src: string): boolean {
  if (typeof src !== 'string' || src.length > 200) return false;
  try { new RegExp(src); } catch { return false; }
  if (/\(\?[=!<]/.test(src) || /\\[1-9k]/.test(src)) return false;
  const EXACT = /^\{\d+\}/;
  const RANGE = /^\{\d+,\d*\}/;
  const groups: { risky: boolean }[] = [{ risky: false }];
  const top = () => groups[groups.length - 1];
  let variable = 0;
  let optional = 0;
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const rest = src.slice(i);
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') {
      groups.push({ risky: false });
      if (src[i + 1] === '?') i += 2; // (?: … ) — group syntax, not an optional part
      continue;
    }
    if (ch === '|') { top().risky = true; continue; }
    if (ch === ')') {
      const g = groups.length > 1 ? groups.pop()! : { risky: false };
      const next = src.slice(i + 1);
      const repeated = next[0] === '*' || next[0] === '+' || EXACT.test(next) || RANGE.test(next);
      if (repeated && g.risky) return false;
      // What made the group risky also makes its parent risky to repeat.
      if (g.risky) top().risky = true;
      continue;
    }
    if (ch === '*' || ch === '+' || RANGE.test(rest)) {
      variable++;
      top().risky = true;
    } else if (ch === '?') {
      optional++;
      top().risky = true;
    }
  }
  return variable <= 3 && optional <= 6;
}

export type Answers = Record<string, unknown>;

function asText(v: unknown): string {
  if (v == null) return '';
  return typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
}

/** A conditional field is shown only when its controlling answer matches. */
export function isVisible(f: FormField, answers: Answers): boolean {
  if (!f.conditional) return true;
  const v = answers[f.conditional.dependsOnKey];
  return Array.isArray(v) ? v.map(String).includes(f.conditional.equals) : asText(v) === f.conditional.equals;
}

/**
 * Validates answers against the fields. Hidden (conditional) and unknown keys
 * are dropped. Returns the cleaned answers, per-field errors, and the file ids
 * referenced (the caller checks the user owns them).
 */
export function validateAnswers(fields: FormField[], raw: Answers) {
  const answers: Answers = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clean: Answers = {};
  const errors: Record<string, string> = {};
  const files: { key: string; id: string; field: FormField }[] = [];
  for (const f of fields) {
    if (!isVisible(f, answers)) continue;
    const v = answers[f.key];
    const empty = v == null || (Array.isArray(v) ? v.length === 0 : asText(v) === '' && v !== false);
    if (empty || (f.type === 'checkbox' && !f.options?.length && v === false)) {
      if (f.required) errors[f.key] = 'This field is required';
      else if (f.type === 'checkbox' && !f.options?.length && v === false) clean[f.key] = false;
      continue;
    }
    const s = asText(v);
    switch (f.type) {
      case 'select':
      case 'radio':
        if (!f.options?.some((o) => o.value === s)) errors[f.key] = 'Choose one of the options';
        else clean[f.key] = s;
        break;
      case 'checkbox':
        if (f.options?.length) {
          const list = (Array.isArray(v) ? v : [v]).map(String);
          if (!list.every((x) => f.options!.some((o) => o.value === x))) errors[f.key] = 'Choose from the options';
          else clean[f.key] = [...new Set(list)];
        } else {
          clean[f.key] = v === true || s === 'true';
        }
        break;
      case 'number':
        if (!/^-?\d+(\.\d+)?$/.test(s)) errors[f.key] = 'Enter a number';
        else clean[f.key] = Number(s);
        break;
      case 'date':
        if (!DATE.test(s) || Number.isNaN(Date.parse(s))) errors[f.key] = 'Enter a valid date';
        else clean[f.key] = s;
        break;
      case 'time':
        if (!TIME.test(s)) errors[f.key] = 'Enter a valid time';
        else clean[f.key] = s;
        break;
      case 'file':
        if (!/^[0-9a-f-]{36}$/.test(s)) errors[f.key] = 'Upload a file';
        else {
          files.push({ key: f.key, id: s, field: f });
          clean[f.key] = s;
        }
        break;
      default: {
        if (s.length > MAX_TEXT) { errors[f.key] = 'Too long'; break; }
        if (f.type === 'email' && !EMAIL.test(s)) { errors[f.key] = 'Enter a valid email'; break; }
        if (f.type === 'phone' && !PHONE.test(s.replace(/[\s-]/g, ''))) { errors[f.key] = 'Enter a valid phone number'; break; }
        if (f.minLength && s.length < f.minLength) { errors[f.key] = `At least ${f.minLength} characters`; break; }
        if (f.maxLength && s.length > f.maxLength) { errors[f.key] = `At most ${f.maxLength} characters`; break; }
        // Patterns saved before the safety check existed are skipped, not run.
        if (f.pattern && isSafePattern(f.pattern)) {
          if (s.length > MAX_PATTERN_TEXT || !new RegExp(f.pattern).test(s)) { errors[f.key] = f.patternMessage || 'Invalid format'; break; }
        }
        clean[f.key] = s;
      }
    }
  }
  return { clean, errors, files };
}

/** Sanity checks for organiser-defined fields. */
export function checkFieldDefs(fields: FormField[]): string | null {
  const keys = new Set<string>();
  for (const f of fields) {
    if (!/^[a-zA-Z][\w]{0,39}$/.test(f.key ?? '')) return `Invalid field key "${f.key}"`;
    if (keys.has(f.key)) return `Duplicate field key "${f.key}"`;
    keys.add(f.key);
    if (['select', 'radio'].includes(f.type) && !f.options?.length) return `"${f.key}" needs options`;
    if (f.pattern != null && f.pattern !== '') {
      if (typeof f.pattern !== 'string' || f.pattern.length > 200) return `"${f.key}" pattern is too long`;
      try { new RegExp(f.pattern); } catch { return `"${f.key}" pattern is invalid`; }
      if (!isSafePattern(f.pattern)) return `"${f.key}" pattern is too complex. Use a simple format such as ^[A-Z]{2}\\d{6}$`;
    }
    if (f.conditional && !keys.has(f.conditional.dependsOnKey)) return `"${f.key}" depends on an earlier field`;
  }
  return null;
}
