import { useState, type FormEvent } from 'react';
import {
  ActionIcon,
  Badge,
  Button,
  Grid,
  Group,
  Modal,
  NumberInput,
  Paper,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { IconCheck, IconPencil, IconPlus, IconTrash, IconX } from '@tabler/icons-react';
import { Slug, type BusinessDto, type LocationDto } from '@hb/shared';
import { useQuery } from '@tanstack/react-query';
import { errorMessage, isApiError } from '../api/client';
import {
  checkSlug,
  useBusiness,
  useLocationMutations,
  useLocations,
  useUpdateBusiness,
} from './api/business';
import { adminKeys } from './api/keys';
import { ConfirmButton } from './components/ConfirmButton';
import { CopyField } from './components/CopyField';
import { notifyError, notifySuccess } from './components/notify';
import { PageHeader } from './components/PageHeader';
import { EmptyState, QueryState } from './components/QueryState';
import { publicLink } from './lib/publicLink';
import { timezoneOptions } from './onboarding/model';
import { useBid } from './useBid';

export function SettingsPage() {
  const bid = useBid();
  const business = useBusiness(bid);
  return (
    <>
      <PageHeader
        title="Настройки"
        description="Профиль бизнеса, публичная ссылка, правила отмены и локации"
      />
      <QueryState
        isPending={business.isPending}
        error={business.error}
        onRetry={() => void business.refetch()}
      >
        {business.data && (
          <Grid gutter="lg">
            <Grid.Col span={{ base: 12, md: 6 }}>
              <BusinessForm key={business.data.id} business={business.data} />
            </Grid.Col>
            <Grid.Col span={{ base: 12, md: 6 }}>
              <Locations bid={bid} />
            </Grid.Col>
          </Grid>
        )}
      </QueryState>
    </>
  );
}

function BusinessForm({ business }: { business: BusinessDto }) {
  const update = useUpdateBusiness(business.id);
  const [name, setName] = useState(business.name);
  const [slug, setSlug] = useState(business.slug);
  const [timezone, setTimezone] = useState(business.timezone);
  const [policy, setPolicy] = useState<number | string>(business.cancel_policy_hours);
  const [slugError, setSlugError] = useState<string | null>(null);
  const [nameTouched, setNameTouched] = useState(false);

  const [debouncedSlug] = useDebouncedValue(slug.trim().toLowerCase(), 400);
  const slugChanged = debouncedSlug !== business.slug;
  const slugValid = Slug.safeParse(debouncedSlug).success;
  const slugCheck = useQuery({
    queryKey: adminKeys.slugCheck(debouncedSlug),
    queryFn: () => checkSlug(debouncedSlug),
    enabled: slugChanged && slugValid,
    staleTime: 10_000,
  });
  const slugFormatError =
    slug.trim() && !Slug.safeParse(slug).success ? 'Латиница, цифры и дефис, от 3 символов' : null;
  const slugTaken =
    slugChanged && slugCheck.data && !slugCheck.data.available ? 'Этот адрес уже занят' : null;

  const dirty =
    name.trim() !== business.name ||
    slug.trim().toLowerCase() !== business.slug ||
    timezone !== business.timezone ||
    Number(policy) !== business.cancel_policy_hours;

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) setNameTouched(true);
    if (!name.trim() || slugFormatError || slugTaken) return;
    update.mutate(
      {
        name: name.trim(),
        slug: slug.trim().toLowerCase(),
        timezone,
        cancel_policy_hours: Number(policy) || 0,
      },
      {
        onSuccess: () => notifySuccess('Настройки сохранены'),
        onError: (err) => {
          if (isApiError(err, 'SLUG_TAKEN')) setSlugError('Этот адрес уже занят');
        },
      },
    );
  };

  return (
    <Paper withBorder p="md">
      <form onSubmit={save} noValidate>
        <Stack>
          <Title order={4}>Бизнес</Title>
          <TextInput
            label="Название"
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
            onBlur={() => setNameTouched(true)}
            error={nameTouched && !name.trim() && 'Укажите название'}
            required
          />
          <TextInput
            label="Адрес публичной ссылки"
            description="Старая ссылка продолжит работать и откроет эту же страницу"
            leftSection={
              <Text size="xs" c="dimmed">
                /b/
              </Text>
            }
            leftSectionWidth={36}
            value={slug}
            onChange={(e) => {
              setSlug(e.currentTarget.value.toLowerCase());
              setSlugError(null);
            }}
            error={slugFormatError ?? slugTaken ?? slugError}
            rightSection={
              slugChanged && slugValid && slugCheck.data ? (
                slugCheck.data.available ? (
                  <IconCheck size={16} color="var(--mantine-color-teal-6)" aria-label="Адрес свободен" />
                ) : (
                  <IconX size={16} color="var(--mantine-color-red-6)" />
                )
              ) : null
            }
          />
          <CopyField label="Публичная ссылка для клиентов" value={publicLink(business.slug)} />
          <Select
            label="Часовой пояс"
            description="Часы работы, тарифы и календарь показываются в этом поясе"
            data={timezoneOptions(business.timezone)}
            value={timezone}
            onChange={(v) => v && setTimezone(v)}
            searchable
            allowDeselect={false}
          />
          <NumberInput
            label="Отмена клиентом не позднее чем за, часов"
            description="0 — клиент может отменить бронирование в любой момент до начала"
            min={0}
            max={720}
            allowDecimal={false}
            value={policy}
            onChange={setPolicy}
          />
          <Group justify="flex-end">
            <Button type="submit" loading={update.isPending} disabled={!dirty}>
              Сохранить
            </Button>
          </Group>
        </Stack>
      </form>
    </Paper>
  );
}

function Locations({ bid }: { bid: string }) {
  const locations = useLocations(bid);
  const m = useLocationMutations(bid);
  // `touched`: the name was left (blur) or the form submitted — only then an empty name is an error.
  const [editing, setEditing] = useState<{
    id: string | null;
    name: string;
    address: string;
    touched?: boolean;
  } | null>(null);
  const items = locations.data ?? [];

  const remove = (l: LocationDto) =>
    m.remove.mutate(l.id, {
      onSuccess: () => notifySuccess('Локация удалена'),
      onError: (err) =>
        notifyError(
          isApiError(err, 'HAS_DEPENDENTS')
            ? 'В локации есть залы (или это последняя локация) — сначала перенесите залы'
            : errorMessage(err),
        ),
    });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    if (!editing.name.trim()) {
      setEditing({ ...editing, touched: true });
      return;
    }
    const body = { name: editing.name.trim(), address: editing.address.trim() || null };
    const onSuccess = () => {
      notifySuccess('Локация сохранена');
      setEditing(null);
    };
    if (editing.id) m.update.mutate({ id: editing.id, ...body }, { onSuccess });
    else m.create.mutate(body, { onSuccess });
  };

  return (
    <Paper withBorder p="md">
      <Stack>
        <Group justify="space-between">
          <div>
            <Title order={4}>Локации</Title>
            <Text size="sm" c="dimmed">
              Адреса, где находятся залы. Клиенты видят их на странице бронирования.
            </Text>
          </div>
          <Button
            size="xs"
            variant="light"
            leftSection={<IconPlus size={14} />}
            onClick={() => setEditing({ id: null, name: '', address: '' })}
          >
            Добавить
          </Button>
        </Group>
        <QueryState
          isPending={locations.isPending}
          error={locations.error}
          onRetry={() => void locations.refetch()}
        >
          {items.length === 0 ? (
            <EmptyState title="Локаций нет" />
          ) : (
            <Table verticalSpacing="xs" fz="sm">
              <Table.Tbody>
                {items.map((l) => (
                  <Table.Tr key={l.id}>
                    <Table.Td>
                      <Text size="sm" fw={500}>
                        {l.name}
                      </Text>
                      {l.address && (
                        <Text size="xs" c="dimmed">
                          {l.address}
                        </Text>
                      )}
                    </Table.Td>
                    <Table.Td>
                      <Badge variant="light" color="gray" size="sm">
                        залов: {l.halls_count}
                      </Badge>
                    </Table.Td>
                    <Table.Td>
                      <Group gap={4} justify="flex-end" wrap="nowrap">
                        <ActionIcon
                          variant="subtle"
                          aria-label="Изменить локацию"
                          onClick={() => setEditing({ id: l.id, name: l.name, address: l.address ?? '' })}
                        >
                          <IconPencil size={16} />
                        </ActionIcon>
                        <ConfirmButton
                          variant="subtle"
                          color="red"
                          size="compact-sm"
                          px={6}
                          aria-label="Удалить локацию"
                          disabled={l.halls_count > 0 || items.length === 1}
                          title={`Удалить «${l.name}»?`}
                          confirmLabel="Удалить"
                          onConfirm={() => remove(l)}
                        >
                          <IconTrash size={16} />
                        </ConfirmButton>
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </QueryState>
        {items.length > 0 && (
          <Text size="xs" c="dimmed">
            Удалить можно только пустую локацию; залы переносятся между локациями на странице зала.
          </Text>
        )}
      </Stack>
      <Modal
        opened={editing !== null}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Изменить локацию' : 'Новая локация'}
        centered
      >
        {editing && (
          <form onSubmit={submit} noValidate>
            <Stack>
              <TextInput
                label="Название"
                value={editing.name}
                onChange={(e) => {
                  const name = e.currentTarget.value;
                  setEditing((s) => s && { ...s, name });
                }}
                onBlur={() => setEditing((s) => s && { ...s, touched: true })}
                error={editing.touched && !editing.name.trim() && 'Укажите название'}
                data-autofocus
                required
              />
              <TextInput
                label="Адрес"
                placeholder="ул. Ленина, 1"
                value={editing.address}
                onChange={(e) => {
                  const address = e.currentTarget.value;
                  setEditing((s) => s && { ...s, address });
                }}
              />
              <Group justify="flex-end">
                <Button variant="default" onClick={() => setEditing(null)}>
                  Отмена
                </Button>
                <Button type="submit" loading={m.create.isPending || m.update.isPending}>
                  Сохранить
                </Button>
              </Group>
            </Stack>
          </form>
        )}
      </Modal>
    </Paper>
  );
}
