import { useEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import { Badge, Group, Text, Tooltip } from '@mantine/core';
import { IconBan, IconCash, IconPlugConnected, IconRepeat, IconWorld } from '@tabler/icons-react';
import { minutesToHm, type BookingDto, type HallDto } from '@hb/shared';
import { formatRub, formatTime } from '../../lib/format';
import { nowMinutesFor } from './slotOptions';
import {
  buildRows,
  cellState,
  dayWindow,
  durationOptions,
  formatDuration,
  gridStep,
  isoToLocalMinutes,
  layoutBookings,
  openRangesAcrossMidnight,
  openRangesFor,
  startOptions,
  type MinuteRange,
} from './layout';
import classes from './calendar.module.css';

const ROW_HEIGHT = 28;
const HALL_COL_WIDTH = 168;
const TIME_COL_WIDTH = 56;
/**
 * Cancelled bookings are strips at the right edge of the column so the freed cells stay clickable: wide enough to hit
 * and to carry an icon, never shorter than MIN_STRIP_HEIGHT; free cells keep their «+ 10:00» clear of them.
 */
const CANCELLED_STRIP_WIDTH = 18;
const CANCELLED_STRIP_GAP = 2;
const MIN_STRIP_HEIGHT = 18;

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
      const cancelled = list.filter((b) => b.status === 'cancelled');
      const busy = ranges(active);
      // Same rule as the create form and the client grid: a booking can start only on the hall's grid and only
      // where at least min_duration of contiguous free open time follows (possibly past midnight).
      const openAcross = openRangesAcrossMidnight(hall, date);
      const starts = startOptions(openAcross, hall.slot_step_min).filter(
        (s) => s < 1440 && durationOptions(hall, s, openAcross, busy).length > 0,
      );
      return {
        hall,
        open: openRangesFor(hall, date),
        busy,
        starts,
        // Active bookings get the full width; cancelled ones never take a lane from them (they are strips).
        blocks: layoutBookings(active, date, tz, window, pxPerMin),
        cancelledBlocks: layoutBookings(cancelled, date, tz, window, pxPerMin),
      };
    });
    return { window, rows, columns };
  }, [bookings, halls, date, tz, step, pxPerMin]);

  const nowMin = nowMinutesFor(date, tz, now);
  const height = model.rows.length * ROW_HEIGHT;
  const showNow =
    nowMin !== null && Number.isFinite(nowMin) && nowMin >= model.window.start && nowMin <= model.window.end;

  // Open at the current time (today) or at the typical opening hour, not at the top of a 24h window
  const scrollerRef = useRef<HTMLDivElement>(null);
  const firstOpenings = model.columns
    .map((c) => c.open[0]?.start)
    .filter((m): m is number => m !== undefined && m > 0);
  const typicalOpening = firstOpenings.length ? Math.min(...firstOpenings) : model.window.start;
  const focusMin = nowMin !== null && Number.isFinite(nowMin) ? nowMin - 60 : typicalOpening;
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || typeof el.scrollTo !== 'function') return;
    el.scrollTo({
      top: Math.max(0, (Math.max(focusMin, model.window.start) - model.window.start) * pxPerMin),
    });
    // only when the day or its shape changes, not on every clock tick
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, model.window.start, typicalOpening]);

  return (
    <div className={classes.scroller} data-testid="day-grid" ref={scrollerRef}>
      <div
        className={classes.grid}
        style={{
          gridTemplateColumns: `${TIME_COL_WIDTH}px repeat(${halls.length}, minmax(${HALL_COL_WIDTH}px, 1fr))`,
        }}
      >
        <div className={classes.corner} />
        {model.columns.map(({ hall, open }) => (
          <div key={hall.id} className={classes.hallHeader}>
            <Group gap={4} wrap="nowrap">
              <Text size="sm" fw={600} truncate title={hall.name}>
                {hall.name}
              </Text>
              {!hall.is_active && (
                <Tooltip label="Зал выключен: клиенты его не видят, новые бронирования недоступны">
                  <Badge
                    size="xs"
                    color="gray"
                    variant="light"
                    style={{ flexShrink: 0 }}
                    data-testid="hall-inactive"
                  >
                    неактивен
                  </Badge>
                </Tooltip>
              )}
            </Group>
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

        {model.columns.map(({ hall, open, busy, starts, blocks, cancelledBlocks }) => {
          const stripLanes = cancelledBlocks.reduce((n, b) => Math.max(n, b.lane + 1), 0);
          const stripReserve =
            stripLanes * (CANCELLED_STRIP_WIDTH + CANCELLED_STRIP_GAP) + CANCELLED_STRIP_GAP;
          return (
            <div
              key={hall.id}
              className={classes.column}
              style={{ height }}
              data-testid={`hall-col-${hall.id}`}
            >
              {model.rows.map((m, i) => {
                const state = cellState(m, step, open, busy, nowMin);
                // First valid start inside this cell (the grid step may be finer or coarser than the hall's).
                const start =
                  state === 'free' && hall.is_active ? starts.find((s) => s >= m && s < m + step) : undefined;
                const isFree = start !== undefined;
                // Free but no booking of minimum length fits from here (before a break, closing or next booking).
                const endOnly = state === 'free' && hall.is_active && !isFree;
                const cls = [
                  classes.cell,
                  endOnly ? classes.endOnly : classes[state === 'free' && !hall.is_active ? 'closed' : state],
                  m % 60 === 0 && i > 0 ? classes.cellHour : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                return (
                  <div
                    key={m}
                    className={cls}
                    style={{
                      top: i * ROW_HEIGHT,
                      height: ROW_HEIGHT,
                      ...(stripLanes > 0 && { paddingRight: stripReserve }),
                    }}
                    data-state={isFree ? 'free' : endOnly ? 'end-only' : state}
                    title={
                      endOnly
                        ? `Только окончание: отсюда не помещается бронирование от ${formatDuration(hall.min_duration_min)}`
                        : undefined
                    }
                    {...(isFree
                      ? {
                          role: 'button',
                          tabIndex: 0,
                          'aria-label': `Забронировать ${hall.name} в ${minutesToHm(start)}`,
                          onClick: () => onCreate(hall.id, start),
                          onKeyDown: (e: KeyboardEvent) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              onCreate(hall.id, start);
                            }
                          },
                        }
                      : {})}
                  >
                    {isFree ? `+ ${minutesToHm(start)}` : ''}
                  </div>
                );
              })}
              {cancelledBlocks.map((b) => {
                const bk = b.booking;
                const label = `Отменено: ${bk.client_name}, ${formatTime(bk.starts_at, tz)}–${formatTime(bk.ends_at, tz)}`;
                return (
                  <Tooltip key={bk.id} label={label} withArrow position="left">
                    <button
                      type="button"
                      className={classes.cancelledStrip}
                      style={{
                        top: b.top + 1,
                        height: Math.max(b.height - 2, MIN_STRIP_HEIGHT),
                        right: CANCELLED_STRIP_GAP + b.lane * (CANCELLED_STRIP_WIDTH + CANCELLED_STRIP_GAP),
                        width: CANCELLED_STRIP_WIDTH,
                      }}
                      onClick={() => onOpen(bk)}
                      aria-label={label}
                      data-testid="cancelled-block"
                    >
                      <IconBan size={12} aria-hidden />
                    </button>
                  </Tooltip>
                );
              })}
              {blocks.map((b) => {
                // Keep the cancelled strips visible next to active bookings that reuse the freed time.
                const reserve = stripLanes > 0 ? stripReserve : 0;
                const lane = `(100% - ${reserve}px) / ${b.lanes}`;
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
                      left: `calc(${lane} * ${b.lane} + 3px)`,
                      width: `calc(${lane} - 6px)`,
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
          );
        })}
      </div>
    </div>
  );
}
