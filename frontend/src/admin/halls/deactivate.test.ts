import { describe, expect, it } from 'vitest';
import { deactivateWarning } from './deactivate';

describe('deactivateWarning', () => {
  it('uses Russian plural forms and says the bookings are kept', () => {
    expect(deactivateWarning(1)).toMatch(/^В зале 1 предстоящее бронирование .* — оно сохранится/);
    expect(deactivateWarning(3)).toMatch(/^В зале 3 предстоящих бронирования .* — они сохранятся/);
    expect(deactivateWarning(5)).toMatch(/^В зале 5 предстоящих бронирований/);
    expect(deactivateWarning(21)).toMatch(/21 предстоящее бронирование .* оно сохранится/);
  });
  it('a failed check still warns that clients will no longer see the hall', () => {
    expect(deactivateWarning(null)).toMatch(/Не удалось проверить.*клиенты перестанут видеть зал/);
  });
});
