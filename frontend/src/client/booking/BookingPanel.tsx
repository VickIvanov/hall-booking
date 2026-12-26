import { useState } from 'react';
import {
  ActionIcon,
  Alert,
  Button,
  Center,
  Divider,
  Group,
  Loader,
  Paper,
  Skeleton,
  Stack,
  Text,
  TextInput,
  Textarea,
  Title,
} from '@mantine/core';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconAlertCircle, IconMinus, IconPlus } from '@tabler/icons-react';
import type { MyBookingDto, PublicBusinessDto, PublicHallDto, QuoteBody, QuoteResponse } from '@hb/shared';
import { errorMessage, isApiError } from '../../api/client';
import { useAuth } from '../../auth/useAuth';
import { PhoneLoginForm } from '../../components/PhoneLoginForm';
import { formatDate, formatRub, formatTime } from '../../lib/format';
import { formatPhone } from '../../lib/phone';
import { clientApi, clientKeys } from '../api';
import { CancelPolicyText, NoOnlineCancelText } from '../CancelPolicyText';
import { cancelDeadlinePassed, capitalize } from '../text';
import { formatDuration, type SelectionRange } from './slots';

interface BookingPanelProps {
  business: PublicBusinessDto;
  hall: PublicHallDto;
  range: SelectionRange;
  /** Client-side price estimate, shown until the server quote arrives. */
  estimate: number | null;
  canDecrease: boolean;
  canIncrease: boolean;
  onDecrease(): void;
  onIncrease(): void;
  onBooked(booking: MyBookingDto): void;
  /** The slot was taken by someone else meanwhile (409 SLOT_TAKEN). */
  onSlotTaken(): void;
}

/** Selected time summary → live quote → (inline phone login) → confirm. */
export function BookingPanel(props: BookingPanelProps) {
  const { business, hall, range } = props;
  const auth = useAuth();
  const queryClient = useQueryClient();
  const [promoInput, setPromoInput] = useState('');
  const [promo, setPromo] = useState<string | undefined>(undefined);
  const [comment, setComment] = useState('');
  const [name, setName] = useState('');
  const tz = business.timezone;

  const quoteBody: QuoteBody = {
    hall_id: hall.id,
    starts_at: range.starts_at,
    ends_at: range.ends_at,
    ...(promo ? { promo_code: promo } : {}),
  };
  const quote = useQuery({
    queryKey: clientKeys.quote(business.slug, quoteBody),
    queryFn: () => clientApi.quote(business.slug, quoteBody),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  // Ignore a stale placeholder quote that belongs to a different time range.
  const currentQuote = quote.data && isSameRange(quote.data, range) ? quote.data : undefined;

  const needsName = auth.isAuthenticated && !auth.user?.name;
  const create = useMutation({
    mutationFn: () =>
      clientApi.createBooking(business.slug, {
        hall_id: hall.id,
        starts_at: range.starts_at,
        ends_at: range.ends_at,
        comment: comment.trim() || null,
        ...(promo ? { promo_code: promo } : {}),
        ...(needsName ? { client_name: name.trim() } : {}),
      }),
    meta: { silent: true },
    onSuccess: async (booking) => {
      void queryClient.invalidateQueries({ queryKey: clientKeys.business(business.slug) });
      void queryClient.invalidateQueries({ queryKey: clientKeys.myBookings() });
      if (needsName) void auth.refresh();
      props.onBooked(booking);
    },
    onError: (err) => {
      if (isApiError(err, 'SLOT_TAKEN')) props.onSlotTaken();
      if (isApiError(err, 'PROMO_INVALID')) setPromo(undefined);
    },
  });

  const total = currentQuote?.total ?? props.estimate;
  const noOnlineCancel = cancelDeadlinePassed(range.starts_at, business.cancel_policy_hours);
  const promoError = currentQuote?.promo_error ?? null;

  return (
    <Stack gap="sm">
      <div>
        <Title order={4}>{hall.name}</Title>
        <Text size="sm" c="dimmed">
          {capitalize(formatDate(range.starts_at, tz))}, {formatTime(range.starts_at, tz)}–
          {formatTime(range.ends_at, tz)}
        </Text>
      </div>

      <Group justify="space-between" wrap="nowrap">
        <Text size="sm">Длительность</Text>
        <Group gap="xs" wrap="nowrap">
          <ActionIcon
            variant="default"
            size="lg"
            onClick={props.onDecrease}
            disabled={!props.canDecrease}
            aria-label="Уменьшить длительность"
          >
            <IconMinus size={16} />
          </ActionIcon>
          <Text fw={600} miw={92} ta="center" data-testid="duration">
            {formatDuration(range.minutes)}
          </Text>
          <ActionIcon
            variant="default"
            size="lg"
            onClick={props.onIncrease}
            disabled={!props.canIncrease}
            aria-label="Увеличить длительность"
          >
            <IconPlus size={16} />
          </ActionIcon>
        </Group>
      </Group>
      {!props.canIncrease && (
        <Text size="xs" c="dimmed">
          Дальше занято или зал закрывается — продлить нельзя
        </Text>
      )}

      <Divider />
      <PriceDetails quote={currentQuote} loading={quote.isFetching && !currentQuote} tz={tz} />
      {quote.isError && !currentQuote && (
        <Text size="sm" c="red">
          Не удалось рассчитать стоимость: {errorMessage(quote.error)}
        </Text>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setPromo(promoInput.trim().toUpperCase() || undefined);
        }}
      >
        <Group gap="xs" align="flex-start" wrap="nowrap">
          <TextInput
            placeholder="Промокод"
            aria-label="Промокод"
            value={promoInput}
            onChange={(e) => setPromoInput(e.currentTarget.value)}
            error={promoError}
            style={{ flex: 1 }}
            size="sm"
          />
          <Button type="submit" variant="default" size="sm" disabled={!promoInput.trim()}>
            Применить
          </Button>
        </Group>
      </form>

      <Group justify="space-between" align="baseline">
        <Text fw={600}>Итого</Text>
        <Text fw={700} size="xl" data-testid="total">
          {total == null ? '—' : `${currentQuote ? '' : '≈ '}${formatRub(total)}`}
        </Text>
      </Group>

      {noOnlineCancel && (
        <Alert color="orange" icon={<IconAlertCircle size={18} />} p="xs" data-testid="no-online-cancel">
          <NoOnlineCancelText hours={business.cancel_policy_hours} />
        </Alert>
      )}

      <Divider />
      {auth.isLoading ? (
        <Center py="md">
          <Loader size="sm" />
        </Center>
      ) : !auth.isAuthenticated ? (
        <Paper withBorder p="md" bg="gray.0">
          <Stack gap="xs">
            <Text fw={600}>Войдите, чтобы забронировать</Text>
            <Text size="xs" c="dimmed">
              По номеру телефона — без пароля. Выбранное время сохранится.
            </Text>
            <PhoneLoginForm />
          </Stack>
        </Paper>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <Stack gap="sm">
            {needsName && (
              <TextInput
                label="Ваше имя"
                placeholder="Как к вам обращаться"
                value={name}
                onChange={(e) => setName(e.currentTarget.value)}
                required
                maxLength={100}
              />
            )}
            <Textarea
              label="Комментарий"
              placeholder="Например, нужна колонка"
              value={comment}
              onChange={(e) => setComment(e.currentTarget.value)}
              autosize
              minRows={1}
              maxRows={4}
              maxLength={1000}
            />
            {create.isError && (
              <Alert color="red" icon={<IconAlertCircle size={18} />}>
                {isApiError(create.error, 'SLOT_TAKEN')
                  ? 'Это время только что заняли. Выберите другое время.'
                  : errorMessage(create.error)}
              </Alert>
            )}
            <Button type="submit" size="md" loading={create.isPending} disabled={needsName && !name.trim()}>
              Забронировать{total != null && currentQuote ? ` за ${formatRub(total)}` : ''}
            </Button>
            <Text size="xs" c="dimmed" ta="center">
              Вы бронируете как {auth.user ? formatPhone(auth.user.phone) : ''}.{' '}
              {!noOnlineCancel && <CancelPolicyText hours={business.cancel_policy_hours} />}
            </Text>
          </Stack>
        </form>
      )}
    </Stack>
  );
}

function PriceDetails({ quote, loading, tz }: { quote?: QuoteResponse; loading: boolean; tz: string }) {
  if (!quote) {
    return loading ? <Skeleton h={40} /> : null;
  }
  const { breakdown } = quote;
  return (
    <Stack gap={4} data-testid="price-breakdown">
      {breakdown.lines.map((line) => (
        <Group key={line.starts_at} justify="space-between" wrap="nowrap" gap="xs">
          <Text size="sm" c="dimmed">
            {formatTime(line.starts_at, tz)}–{formatTime(line.ends_at, tz)} · {formatRub(line.price_per_hour)}
            /ч
            {line.rule_name ? ` · ${line.rule_name}` : ''}
          </Text>
          <Text size="sm">{formatRub(line.amount)}</Text>
        </Group>
      ))}
      {breakdown.duration_discount && (
        <Group justify="space-between" wrap="nowrap">
          <Text size="sm" c="green.7">
            Скидка за длительность {breakdown.duration_discount.percent}%
          </Text>
          <Text size="sm" c="green.7">
            −{formatRub(breakdown.duration_discount.amount)}
          </Text>
        </Group>
      )}
      {breakdown.promo && (
        <Group justify="space-between" wrap="nowrap">
          <Text size="sm" c="green.7">
            Промокод {breakdown.promo.code}
            {breakdown.promo.percent ? ` (${breakdown.promo.percent}%)` : ''}
          </Text>
          <Text size="sm" c="green.7">
            −{formatRub(breakdown.promo.amount)}
          </Text>
        </Group>
      )}
    </Stack>
  );
}

function isSameRange(q: QuoteResponse, r: SelectionRange) {
  return (
    Date.parse(q.starts_at) === Date.parse(r.starts_at) && Date.parse(q.ends_at) === Date.parse(r.ends_at)
  );
}
