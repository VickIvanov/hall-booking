import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../../test/render';
import { makeSlots, TZ } from '../test-utils';
import { SlotGrid } from './SlotGrid';
import { applySlotClick, selectionRange, type Selection, type SlotRules } from './slots';

const RULES: SlotRules = { stepMin: 30, minDurationMin: 60 };
const SLOTS = makeSlots('09:00', '13:00', { unavailable: ['11:00'] });

/** SlotGrid wired to the real selection reducer, exposing the chosen range as text. */
function Harness() {
  const [sel, setSel] = useState<Selection | null>(null);
  const range = selectionRange(SLOTS, sel, RULES);
  return (
    <>
      <SlotGrid
        slots={SLOTS}
        busy={SLOTS.filter((s) => !s.available)}
        rules={RULES}
        selection={sel}
        timezone={TZ}
        onSlotClick={(i) => setSel((cur) => applySlotClick(SLOTS, cur, i, RULES))}
      />
      <output data-testid="range">{range ? `${range.starts_at}|${range.minutes}` : 'none'}</output>
    </>
  );
}

const slot = (hm: string) => screen.getByTestId(`slot-${hm}`);
const range = () => screen.getByTestId('range').textContent;

describe('SlotGrid', () => {
  it('renders local times grouped by part of day, with hourly prices', () => {
    renderWithProviders(<Harness />);
    expect(screen.getByText('Утро')).toBeInTheDocument();
    expect(screen.getByText('День')).toBeInTheDocument();
    expect(screen.queryByText('Вечер')).not.toBeInTheDocument();
    expect(slot('09:00')).toHaveTextContent('09:00');
    expect(slot('09:00')).toHaveAccessibleName(/09:00, свободно, 1\s500\s₽ в час/);
  });

  it('busy slots are disabled and labelled «занято»', async () => {
    renderWithProviders(<Harness />);
    expect(slot('11:00')).toBeDisabled();
    expect(slot('11:00')).toHaveTextContent('занято');
    await userEvent.click(slot('11:00'));
    expect(range()).toBe('none');
  });

  it('tap start selects the minimum duration, tap later extends, tap start again clears', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Harness />);

    await user.click(slot('09:00'));
    expect(range()).toBe(`${SLOTS[0]!.starts_at}|60`);
    expect(slot('09:00')).toHaveAttribute('aria-pressed', 'true');
    expect(slot('09:30')).toHaveAttribute('aria-pressed', 'true');
    expect(slot('10:00')).toHaveAttribute('aria-pressed', 'false');

    await user.click(slot('10:30'));
    expect(range()).toBe(`${SLOTS[0]!.starts_at}|120`);
    expect(slot('10:30')).toHaveAttribute('data-state', 'selected');

    await user.click(slot('09:00'));
    expect(range()).toBe('none');
  });

  it('a slot right before busy time cannot start a booking but can end one', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Harness />);
    expect(slot('10:30')).toHaveAttribute('data-state', 'tail');
    expect(slot('10:30')).toHaveAccessibleName(/только как окончание/);

    await user.click(slot('10:30'));
    expect(range()).toBe('none');
    // The ignored tap is explained, and the style has its own legend entry.
    expect(screen.getByTestId('slot-notice')).toHaveTextContent(
      'С 10:30 нельзя начать — минимум 1 ч, а с 11:00 уже занято.',
    );
    expect(screen.getByText('Только окончание')).toBeInTheDocument();
    await user.click(slot('12:30'));
    expect(screen.getByTestId('slot-notice')).toHaveTextContent('а зал закрывается в 13:00');

    await user.click(slot('10:00'));
    expect(screen.queryByTestId('slot-notice')).not.toBeInTheDocument();
    await user.click(slot('10:30'));
    expect(range()).toBe(`${SLOTS[2]!.starts_at}|60`);
  });

  it('cannot extend across busy time: tapping after it starts a new selection', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Harness />);
    await user.click(slot('09:00'));
    await user.click(slot('12:00'));
    expect(range()).toBe(`${SLOTS[6]!.starts_at}|60`);
    expect(slot('09:00')).toHaveAttribute('aria-pressed', 'false');
  });

  it('past/closed slots without a booking read «недоступно»', () => {
    const slots = makeSlots('09:00', '10:00', { unavailable: ['09:00'] });
    renderWithProviders(
      <SlotGrid
        slots={slots}
        busy={[]}
        rules={RULES}
        selection={null}
        timezone={TZ}
        onSlotClick={() => {}}
      />,
    );
    expect(slot('09:00')).toHaveTextContent('недоступно');
  });
});
