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
      expect(strip.style.width).toBe('18px');
      expect(strip.style.right).not.toBe('');
      expect(strip.style.left).toBe(''); // never stretched over the cell
    }
    // Only active bookings are full blocks; a cancelled one does not take half the column from them.
    const blocks = within(col).getAllByTestId('booking-block');
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toHaveAccessibleName(/Мария/);
    expect(blocks[0]!.style.width).toMatch(/1 \* \(100% - 22px\)|\(100% - 22px\) \/ 1/); // one lane, strip space kept
    // free cells keep their «+ 20:00» clear of the strips
    const free = within(col).getByRole('button', { name: 'Забронировать Большой зал в 20:00' });
    expect(free.style.paddingRight).toBe('22px');

    const user = userEvent.setup();
    await user.click(within(col).getByRole('button', { name: 'Забронировать Большой зал в 20:00' }));
    expect(onCreate).toHaveBeenCalledWith(HALL_A, 20 * 60);

    await user.click(within(col).getByRole('button', { name: /Отменено: Отменивший, 20:00–21:00/ }));
    expect(onOpen).toHaveBeenCalledWith(freed);
  });
});

describe('DayGrid start cells follow the same rule as the create form and the client grid', () => {
  // «Зал А2»: 09:00–13:00 and 14:00–24:00, min 60, step 30 (2030-01-07 is a Monday).
  const a2 = hall({
    name: 'Зал А2',
    working_hours: [
      { weekday: 1, opens_at: '09:00', closes_at: '13:00' },
      { weekday: 1, opens_at: '14:00', closes_at: '24:00' },
    ],
  });

  function renderA2(h = a2) {
    const onCreate = vi.fn();
    renderWithProviders(
      <DayGrid
        date={DATE}
        tz={MSK}
        halls={[h]}
        bookings={[]}
        now={new Date('2029-01-01T00:00:00Z')}
        onCreate={onCreate}
        onOpen={vi.fn()}
      />,
    );
    return { onCreate, col: screen.getByTestId(`hall-col-${HALL_A}`) };
  }

  it('cells before a break or closing that cannot fit the minimum duration are end-only, not clickable', () => {
    const { col } = renderA2();
    expect(within(col).getByRole('button', { name: 'Забронировать Зал А2 в 12:00' })).toBeInTheDocument();
    expect(within(col).queryByRole('button', { name: 'Забронировать Зал А2 в 12:30' })).toBeNull();
    expect(within(col).queryByRole('button', { name: 'Забронировать Зал А2 в 23:30' })).toBeNull();
    const endOnly = [...col.querySelectorAll('[data-state="end-only"]')] as HTMLElement[];
    expect(endOnly).toHaveLength(2);
    expect(endOnly[0]!.title).toMatch(/Только окончание/);
    expect(within(col).getByRole('button', { name: 'Забронировать Зал А2 в 23:00' })).toBeInTheDocument();
  });

  it('with a coarser hall step the cell opens the form at the hall-grid start, never off-grid', async () => {
    // Grid rows are 30 min (another hall), this hall books on the hour only.
    const other = hall({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Другой', slot_step_min: 30 });
    const hourly = { ...a2, slot_step_min: 60 };
    const onCreate = vi.fn();
    renderWithProviders(
      <DayGrid
        date={DATE}
        tz={MSK}
        halls={[hourly, other]}
        bookings={[]}
        now={new Date('2029-01-01T00:00:00Z')}
        onCreate={onCreate}
        onOpen={vi.fn()}
      />,
    );
    const col = screen.getByTestId(`hall-col-${HALL_A}`);
    expect(within(col).queryByRole('button', { name: 'Забронировать Зал А2 в 09:30' })).toBeNull();
    await userEvent.setup().click(within(col).getByRole('button', { name: 'Забронировать Зал А2 в 10:00' }));
    expect(onCreate).toHaveBeenCalledWith(HALL_A, 600);
  });

  it('an inactive hall column says so in its header and has no clickable cells', () => {
    const { col } = renderA2({ ...a2, is_active: false });
    expect(screen.getByTestId('hall-inactive')).toHaveTextContent('неактивен');
    expect(within(col).queryAllByRole('button', { name: /Забронировать/ })).toHaveLength(0);
  });
});
