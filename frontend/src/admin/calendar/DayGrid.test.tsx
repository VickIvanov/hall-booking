import { describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../test/render';
import { booking, hall, HALL_A } from '../test/fixtures';
import { DayGrid } from './DayGrid';

const DATE = '2030-01-07';
const MSK = 'Europe/Moscow';

describe('DayGrid with cancelled bookings shown', () => {
  // Active 10:00–12:00; cancelled 20:00–21:00 (freed) and 10:00–11:00 (time re-booked by the active one).
  const active = booking({ client_name: 'Мария' });
  const freed = booking({
    client_name: 'Отменивший',
    starts_at: '2030-01-07T17:00:00Z',
    ends_at: '2030-01-07T18:00:00Z',
    status: 'cancelled',
  });
  const overlapped = booking({
    client_name: 'Старый',
    starts_at: '2030-01-07T07:00:00Z',
    ends_at: '2030-01-07T08:00:00Z',
    status: 'cancelled',
  });

  function renderGrid() {
    const onCreate = vi.fn();
    const onOpen = vi.fn();
    renderWithProviders(
      <DayGrid
        date={DATE}
        tz={MSK}
        halls={[hall()]}
        bookings={[active, freed, overlapped]}
        now={new Date('2029-01-01T00:00:00Z')}
        onCreate={onCreate}
        onOpen={onOpen}
      />,
    );
    return { onCreate, onOpen };
  }

  it('renders cancelled bookings as thin side strips, so the freed cells stay clickable', async () => {
    const { onCreate, onOpen } = renderGrid();
    const col = screen.getByTestId(`hall-col-${HALL_A}`);
    const strips = within(col).getAllByTestId('cancelled-block');
    expect(strips).toHaveLength(2);
    for (const strip of strips) {
      expect(strip.style.width).toBe('12px');
      expect(strip.style.right).not.toBe('');
      expect(strip.style.left).toBe(''); // never stretched over the cell
    }
    // Only active bookings are full blocks; a cancelled one does not take half the column from them.
    const blocks = within(col).getAllByTestId('booking-block');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toHaveAccessibleName(/Мария/);
    expect(blocks[0]!.style.width).toMatch(/1 \* \(100% - 16px\)|\(100% - 16px\) \/ 1/); // one lane, strip space kept

    const user = userEvent.setup();
    await user.click(within(col).getByRole('button', { name: 'Забронировать Большой зал в 20:00' }));
    expect(onCreate).toHaveBeenCalledWith(HALL_A, 20 * 60);

    await user.click(within(col).getByRole('button', { name: /Отменено: Отменивший, 20:00–21:00/ }));
    expect(onOpen).toHaveBeenCalledWith(freed);
  });
});
