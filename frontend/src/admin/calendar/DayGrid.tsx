import { useMemo, type KeyboardEvent } from 'react';
import { Group, Text, Tooltip } from '@mantine/core';
import { IconCash, IconPlugConnected, IconRepeat, IconWorld } from '@tabler/icons-react';
import { minutesToHm, type BookingDto, type HallDto } from '@hb/shared';
import { formatRub, formatTime } from '../../lib/format';
import { nowMinutesFor } from './slotOptions';
import {
  buildRows,
  cellState,
  dayWindow,
  gridStep,
  isoToLocalMinutes,
  layoutBookings,
  openRangesFor,
  type MinuteRange,
} from './layout';
import classes from './calendar.module.css';

const ROW_HEIGHT = 28;
const HALL_COL_WIDTH = 168;
const TIME_COL_WIDTH = 56;

/** Day view: one column per hall, rows every grid step; free cells clickable, bookings positioned absolutely. */
export function DayGrid({
  date,
  tz,
  halls,
  bookings,
  now,
  onCreate,
  onOpen,
}: {
  date: string;
  tz: string;
  halls: readonly HallDto[];
  bookings: readonly BookingDto[];
  now: Date;
  onCreate: (hallId: string, start: number) => void;
  onOpen: (booking: BookingDto) => void;
}) {
  const step = gridStep(halls);
  const pxPerMin = ROW_HEIGHT / step;

  const model = useMemo(() => {
    const byHall = new Map<string, BookingDto[]>();
    for (const b of bookings) byHall.set(b.hall_id, [...(byHall.get(b.hall_id) ?? []), b]);
    const ranges = (list: readonly BookingDto[]): MinuteRange[] =>
      list.map((b) => ({
        start: isoToLocalMinutes(b.starts_at, date, tz),
        end: isoToLocalMinutes(b.ends_at, date, tz),
      }));
    const window = dayWindow(halls, date, ranges(bookings));
    const rows = buildRows(window, step);
    const columns = halls.map((hall) => {
      const list = byHall.get(hall.id) ?? [];
      const active = list.filter((b) => b.status !== 'cancelled');
      return {
        hall,
        open: openRangesFor(hall, date),
        busy: ranges(active),
        blocks: layoutBookings(list, date, tz, window, pxPerMin),
      };
    });
    return { window, rows, columns };
  }, [bookings, halls, date, tz, step, pxPerMin]);

  const nowMin = nowMinutesFor(date, tz, now);
  const height = model.rows.length * ROW_HEIGHT;
  const showNow =
    nowMin !== null && Number.isFinite(nowMin) && nowMin >= model.window.start && nowMin <= model.window.end;

  return (
    <div className={classes.scroller} data-testid="day-grid">
      <div
        className={classes.grid}
        style={{
          gridTemplateColumns: `${TIME_COL_WIDTH}px repeat(${halls.length}, minmax(${HALL_COL_WIDTH}px, 1fr))`,
        }}
      >
        <div className={classes.corner} />
        {model.columns.map(({ hall, open }) => (
          <div key={hall.id} className={classes.hallHeader}>
            <Text size="sm" fw={600} truncate title={hall.name}>
              {hall.name}
            </Text>
            <Text size="xs" c="dimmed" truncate>
              {open.length === 0
                ? 'Закрыт'
                : open.map((o) => `${minutesToHm(o.start)}–${minutesToHm(o.end)}`).join(', ')}
            </Text>
          </div>
        ))}

        <div className={classes.timeCol} style={{ height }}>
          {model.rows.map((m, i) =>
            m % 60 === 0 && i > 0 ? (
              <span key={m} className={classes.timeLabel} style={{ top: i * ROW_HEIGHT }}>
                {minutesToHm(m)}
              </span>
            ) : null,
          )}
          <span className={classes.timeLabel} style={{ top: 8 }}>
            {minutesToHm(model.window.start)}
          </span>
        </div>

        {model.columns.map(({ hall, open, busy, blocks }) => (
          <div
            key={hall.id}
            className={classes.column}
            style={{ height }}
            data-testid={`hall-col-${hall.id}`}
          >
            {model.rows.map((m, i) => {
              const state = cellState(m, step, open, busy, nowMin);
              const isFree = state === 'free' && hall.is_active;
              const cls = [
                classes.cell,
                classes[state === 'free' && !hall.is_active ? 'closed' : state],
                m % 60 === 0 && i > 0 ? classes.cellHour : '',
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <div
                  key={m}
                  className={cls}
                  style={{ top: i * ROW_HEIGHT, height: ROW_HEIGHT }}
                  data-state={isFree ? 'free' : state}
                  {...(isFree
                    ? {
                        role: 'button',
                        tabIndex: 0,
                        'aria-label': `Забронировать ${hall.name} в ${minutesToHm(m)}`,
                        onClick: () => onCreate(hall.id, m),
                        onKeyDown: (e: KeyboardEvent) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onCreate(hall.id, m);
                          }
                        },
                      }
                    : {})}
                >
                  {isFree ? `+ ${minutesToHm(m)}` : ''}
                </div>
              );
            })}
            {blocks.map((b) => {
              const width = 100 / b.lanes;
              const bk = b.booking;
              const compact = b.height < 40;
              return (
                <button
                  type="button"
                  key={bk.id}
                  className={`${classes.booking} ${classes[bk.status]}`}
                  style={{
                    top: b.top + 1,
                    height: b.height - 2,
                    left: `calc(${b.lane * width}% + 3px)`,
                    width: `calc(${width}% - 6px)`,
                  }}
                  onClick={() => onOpen(bk)}
                  aria-label={`${bk.client_name}, ${formatTime(bk.starts_at, tz)}–${formatTime(bk.ends_at, tz)}`}
                  data-testid="booking-block"
                >
                  <Group gap={4} wrap="nowrap" justify="space-between">
                    <Text size="xs" fw={600} truncate inherit>
                      {formatTime(bk.starts_at, tz)}–{formatTime(bk.ends_at, tz)}
                      {compact && ` · ${bk.client_name}`}
                    </Text>
                    <Group gap={2} wrap="nowrap" style={{ flexShrink: 0 }}>
                      {bk.series_id && <IconRepeat size={12} />}
                      {bk.source === 'client' && (
                        <Tooltip label="Онлайн-бронирование клиента">
                          <IconWorld size={12} />
                        </Tooltip>
                      )}
                      {bk.source === 'external' && (
                        <Tooltip label="Из внешней системы">
                          <IconPlugConnected size={12} />
                        </Tooltip>
                      )}
                      {bk.payment_status === 'paid' && (
                        <Tooltip label="Оплачено">
                          <IconCash size={12} color="var(--mantine-color-teal-7)" />
                        </Tooltip>
                      )}
                    </Group>
                  </Group>
                  {!compact && (
                    <>
                      <Text size="xs" truncate inherit>
                        {bk.client_name}
                      </Text>
                      {b.height > 64 && (
                        <Text size="xs" truncate inherit style={{ opacity: 0.8 }}>
                          {formatRub(bk.total_price)}
                          {bk.status === 'pending' ? ' · ожидает' : ''}
                        </Text>
                      )}
                    </>
                  )}
                </button>
              );
            })}
            {showNow && (
              <div className={classes.nowLine} style={{ top: (nowMin! - model.window.start) * pxPerMin }} />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
