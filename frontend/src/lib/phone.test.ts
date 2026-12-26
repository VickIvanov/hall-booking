import { describe, expect, it } from 'vitest';
import { displayPhone, formatPhone, phoneError } from './phone';

describe('phone helpers', () => {
  it('formats Russian E.164 numbers for display', () => {
    expect(formatPhone('+79993685397')).toBe('+7 999 368-53-97');
    expect(formatPhone('+4930123456')).toBe('+4930123456');
  });

  it('shows any accepted input in the same normalized form as the account', () => {
    expect(displayPhone('9993685397')).toBe('+7 999 368-53-97');
    expect(displayPhone('8 (999) 368-53-97')).toBe('+7 999 368-53-97');
    expect(displayPhone('+7 999 368 53 97')).toBe('+7 999 368-53-97');
    expect(phoneError('9993685397')).toBeNull();
  });
});
