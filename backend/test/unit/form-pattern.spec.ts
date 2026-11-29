import { checkFieldDefs, isSafePattern, validateAnswers } from '../../src/forms/form-fields';
import type { FormField } from '../../src/db/entities';

describe('organiser-written form patterns', () => {
  it('accepts ordinary formats', () => {
    const ok = [
      '^[A-Z]{2}\\d{6}$', '^[\\w-]{3,100}$', '^(\\d{4}-){2}\\d{4}$', '^[A-Za-z0-9-]{3,100}$', '^\\+?\\d{10}$',
      '^(?:GJ|MH)\\d{2}[A-Z]{1,2}\\d{4}$', '^[a-z]+@[a-z]+\\.[a-z]{2,}$', '^\\(\\d{3}\\) \\d{7}$',
    ];
    for (const p of ok) expect([p, isSafePattern(p)]).toEqual([p, true]);
  });

  it('refuses patterns that can take forever to match', () => {
    const bad = [
      '^(a+)+$', '^(a|a)*$', '^(\\w+\\s?)*$', '(a?){30}a{30}', '^(a+){10}$', '(?=a+)a', '(a)\\1+', 'a*a*a*a*b', '(((a+)))+',
      'a?a?a?a?a?a?a?aaaaaaa', '[', 'x'.repeat(201),
    ];
    for (const p of bad) expect([p, isSafePattern(p)]).toEqual([p, false]);
  });

  it('a refused pattern cannot be saved, and one already saved is never run', () => {
    const f = { key: 'pan', label: 'PAN', type: 'text', pattern: '^(a+)+$' } as FormField;
    expect(checkFieldDefs([f])).toMatch(/too complex/);
    const started = Date.now();
    const v = validateAnswers([f], { pan: 'a'.repeat(60) + '!' });
    expect(Date.now() - started).toBeLessThan(500);
    expect(v.errors).toEqual({});
  });

  it('a safe pattern is enforced, and over-long answers never reach the matcher', () => {
    const f = { key: 'pan', label: 'PAN', type: 'text', pattern: '^[A-Z]{5}\\d{4}[A-Z]$', patternMessage: 'Enter a PAN' } as FormField;
    expect(checkFieldDefs([f])).toBeNull();
    expect(validateAnswers([f], { pan: 'ABCDE1234F' }).errors).toEqual({});
    expect(validateAnswers([f], { pan: 'nope' }).errors).toEqual({ pan: 'Enter a PAN' });
    expect(validateAnswers([f], { pan: 'A'.repeat(300) }).errors).toEqual({ pan: 'Enter a PAN' });
  });
});
