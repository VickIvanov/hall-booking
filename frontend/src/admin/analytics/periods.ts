import { dayjs } from '../../lib/dayjs';

export interface Period {
  label: string;
  range: { from: string; to: string };
}

/** Quick period presets relative to `today` (local date in the business timezone). Inclusive ranges. */
export function periodPresets(today: string): Period[] {
  const d = dayjs(today);
  const fmt = (x: dayjs.Dayjs) => x.format('YYYY-MM-DD');
  return [
    { label: '7 дней', range: { from: fmt(d.subtract(6, 'day')), to: today } },
    { label: '30 дней', range: { from: fmt(d.subtract(29, 'day')), to: today } },
    { label: 'Этот месяц', range: { from: fmt(d.startOf('month')), to: fmt(d.endOf('month')) } },
    {
      label: 'Прошлый месяц',
      range: {
        from: fmt(d.subtract(1, 'month').startOf('month')),
        to: fmt(d.subtract(1, 'month').endOf('month')),
      },
    },
    { label: 'Следующие 7 дней', range: { from: today, to: fmt(d.add(6, 'day')) } },
  ];
}
