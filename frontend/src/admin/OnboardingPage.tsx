import { useState } from 'react';
import {
  ActionIcon,
  Alert,
  Anchor,
  Box,
  Button,
  Center,
  Collapse,
  Group,
  Paper,
  Radio,
  Select,
  SimpleGrid,
  Stack,
  Stepper,
  Text,
  TextInput,
  ThemeIcon,
  Title,
} from '@mantine/core';
import { IconCheck, IconExternalLink, IconPlus, IconTrash } from '@tabler/icons-react';
import { useNavigate, Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { apiPaths, type BusinessDto, type HallDto } from '@hb/shared';
import { api, errorMessage, isApiError } from '../api/client';
import { checkSlug } from './api/business';
import { useAuth } from '../auth/useAuth';
import { CopyField } from './components/CopyField';
import { publicLink } from './lib/publicLink';
import { MoneyInput } from './components/MoneyInput';
import { WorkingHoursEditor } from './halls/WorkingHoursEditor';
import {
  presetSchedule,
  SCHEDULE_PRESETS,
  scheduleHasErrors,
  type SchedulePresetId,
  type WeekSchedule,
} from './lib/workingHours';
import {
  hallBodies,
  timezoneOptions,
  validateBusinessStep,
  hallsStepValid,
  validateHallsStep,
  type DraftHall,
} from './onboarding/model';

type ScheduleChoice = SchedulePresetId | 'custom';

/**
 * New business wizard: name → halls (name + price) → working hours preset → done (public link).
 * Everything is created at the last step; a retry after a partial failure continues where it stopped.
 */
export function OnboardingPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [step, setStep] = useState(0);

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [showSlug, setShowSlug] = useState(false);
  const [timezone, setTimezone] = useState('Europe/Moscow');
  const [bizErrors, setBizErrors] = useState<{ name?: string; slug?: string }>({});

  const [halls, setHalls] = useState<DraftHall[]>([{ name: 'Зал 1', price: 150_000 }]);
  // Errors appear after the first «Далее» and then follow the inputs live (fixed → gone, rows added/removed → kept in place).
  const [hallsSubmitted, setHallsSubmitted] = useState(false);
  const hallErrors = hallsSubmitted ? validateHallsStep(halls) : [];

  const [choice, setChoice] = useState<ScheduleChoice>('daily-9-23');
  const [schedule, setSchedule] = useState<WeekSchedule>(presetSchedule('daily-9-23'));

  const [business, setBusiness] = useState<BusinessDto | null>(null);
  const [createdHalls, setCreatedHalls] = useState<HallDto[]>([]);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [checkingSlug, setCheckingSlug] = useState(false);
  const slugTakenError = (value: string) => `Адрес /b/${value} уже занят — выберите другой`;

  const nextFromBusiness = async () => {
    const errors = validateBusinessStep(name, slug);
    setBizErrors(errors);
    if (errors.slug) setShowSlug(true);
    if (errors.name || errors.slug) return;
    const custom = slug.trim().toLowerCase();
    if (custom && !business) {
      // A taken custom address must be reported here, not after the last step.
      setCheckingSlug(true);
      try {
        const res = await checkSlug(custom);
        if (!res.available) {
          setBizErrors({ slug: slugTakenError(custom) });
          setShowSlug(true);
          return;
        }
      } catch {
        /* check unavailable — the server re-validates on create (409 SLUG_TAKEN brings the user back here) */
      } finally {
        setCheckingSlug(false);
      }
    }
    setStep(1);
  };
  const nextFromHalls = () => {
    setHallsSubmitted(true);
    if (hallsStepValid(validateHallsStep(halls))) setStep(2);
  };

  const create = async () => {
    if (scheduleHasErrors(schedule)) {
      setCreateError('Исправьте ошибки в часах работы');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      let biz = business;
      if (!biz) {
        biz = await api.post<BusinessDto>(apiPaths.businesses, {
          name: name.trim(),
          timezone,
          ...(slug.trim() ? { slug: slug.trim().toLowerCase() } : {}),
        });
        setBusiness(biz);
      }
      const bodies = hallBodies(halls, schedule);
      const done = [...createdHalls];
      for (let i = done.length; i < bodies.length; i++) {
        done.push(await api.post<HallDto>(apiPaths.halls(biz.id), bodies[i]));
        setCreatedHalls([...done]);
      }
      await auth.refresh();
      await qc.invalidateQueries({ queryKey: ['businesses'] });
      setStep(3);
    } catch (err) {
      if (isApiError(err, 'SLUG_TAKEN')) {
        // The custom address was grabbed meanwhile: back to step 1 with the error on the address field.
        setBizErrors({ slug: slugTakenError(slug.trim().toLowerCase()) });
        setShowSlug(true);
        setStep(0);
        return;
      }
      setCreateError(errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Center mih="100vh" p="md" bg="gray.0">
      <Paper withBorder shadow="sm" p={{ base: 'md', sm: 'xl' }} w="100%" maw={760}>
        <Stack gap="lg">
          <Group justify="space-between">
            <div>
              <Title order={2}>Создание бизнеса</Title>
              <Text c="dimmed" size="sm">
                Три коротких шага — и у вас будет ссылка для онлайн-бронирования
              </Text>
            </div>
            {auth.memberships.length > 0 && step < 3 && (
              <Anchor component={Link} to="/admin" size="sm">
                Отмена
              </Anchor>
            )}
          </Group>

          <Stepper
            active={step}
            size="sm"
            allowNextStepsSelect={false}
            onStepClick={(s) => !business && setStep(s)}
          >
            <Stepper.Step label="Бизнес" description="Название">
              <Stack mt="md">
                <TextInput
                  label="Название студии или бизнеса"
                  placeholder="Например, Студия танца «Пируэт»"
                  value={name}
                  onChange={(e) => {
                    setName(e.currentTarget.value);
                    // The error is about the value the user is now fixing — clear it as they type (re-checked on «Далее»).
                    if (bizErrors.name) setBizErrors((prev) => ({ ...prev, name: undefined }));
                  }}
                  error={bizErrors.name}
                  data-autofocus
                  required
                  disabled={!!business}
                  onKeyDown={(e) => e.key === 'Enter' && void nextFromBusiness()}
                />
                <Select
                  label="Часовой пояс"
                  description="В нём задаются часы работы и тарифы"
                  data={timezoneOptions()}
                  value={timezone}
                  onChange={(v) => v && setTimezone(v)}
                  searchable
                  allowDeselect={false}
                  disabled={!!business}
                />
                <Box>
                  <Anchor component="button" type="button" size="sm" onClick={() => setShowSlug((v) => !v)}>
                    {showSlug ? 'Скрыть' : 'Задать адрес публичной ссылки вручную'}
                  </Anchor>
                  <Collapse in={showSlug}>
                    <TextInput
                      mt="xs"
                      label="Адрес ссылки"
                      description="Латиница, цифры и дефис. Если оставить пустым — сформируем из названия."
                      leftSection={
                        <Text size="xs" c="dimmed">
                          /b/
                        </Text>
                      }
                      leftSectionWidth={36}
                      placeholder="my-studio"
                      value={slug}
                      onChange={(e) => {
                        setSlug(e.currentTarget.value.toLowerCase());
                        if (bizErrors.slug) setBizErrors((prev) => ({ ...prev, slug: undefined }));
                      }}
                      error={bizErrors.slug}
                      disabled={!!business}
                    />
                  </Collapse>
                </Box>
                <Group justify="flex-end">
                  <Button onClick={() => void nextFromBusiness()} loading={checkingSlug}>
                    Далее
                  </Button>
                </Group>
              </Stack>
            </Stepper.Step>

            <Stepper.Step label="Залы" description="Названия и цены">
              <Stack mt="md">
                <Text size="sm" c="dimmed">
                  Цена за час — базовая. Тарифы по дням и времени суток, скидки и промокоды можно настроить
                  позже в разделе «Тарифы».
                </Text>
                {halls.map((h, i) => (
                  <Stack key={i} gap={2}>
                    <Group align="flex-start" wrap="nowrap">
                      <TextInput
                        label={i === 0 ? 'Название зала' : undefined}
                        aria-label={`Название зала ${i + 1}`}
                        value={h.name}
                        onChange={(e) => {
                          const value = e.currentTarget.value;
                          setHalls((list) => list.map((x, j) => (j === i ? { ...x, name: value } : x)));
                        }}
                        style={{ flex: 1 }}
                        disabled={i < createdHalls.length}
                        error={hallErrors[i]?.name}
                      />
                      <MoneyInput
                        label={i === 0 ? 'Цена за час' : undefined}
                        aria-label={`Цена зала ${i + 1}`}
                        value={h.price}
                        onChange={(price) =>
                          setHalls((list) => list.map((x, j) => (j === i ? { ...x, price } : x)))
                        }
                        w={160}
                        disabled={i < createdHalls.length}
                        error={hallErrors[i]?.price}
                      />
                      <ActionIcon
                        variant="subtle"
                        color="gray"
                        size="lg"
                        // Inputs are top-aligned (errors grow below them); skip the first row's label height.
                        mt={i === 0 ? 23 : 1}
                        aria-label={`Удалить зал ${i + 1}`}
                        disabled={halls.length === 1 || i < createdHalls.length}
                        onClick={() => setHalls((list) => list.filter((_, j) => j !== i))}
                      >
                        <IconTrash size={16} />
                      </ActionIcon>
                    </Group>
                  </Stack>
                ))}
                <Group justify="space-between">
                  <Button
                    variant="light"
                    leftSection={<IconPlus size={16} />}
                    onClick={() =>
                      setHalls((list) => [
                        ...list,
                        { name: `Зал ${list.length + 1}`, price: list.at(-1)?.price ?? 150_000 },
                      ])
                    }
                  >
                    Ещё зал
                  </Button>
                  <Group>
                    <Button variant="default" onClick={() => setStep(0)}>
                      Назад
                    </Button>
                    <Button onClick={nextFromHalls}>Далее</Button>
                  </Group>
                </Group>
              </Stack>
            </Stepper.Step>

            <Stepper.Step label="Часы работы" description="Когда можно бронировать">
              <Stack mt="md">
                <Radio.Group
                  value={choice}
                  onChange={(v) => {
                    const c = v as ScheduleChoice;
                    setChoice(c);
                    if (c !== 'custom') setSchedule(presetSchedule(c));
                  }}
                >
                  <SimpleGrid cols={{ base: 1, sm: 2 }}>
                    {[
                      ...SCHEDULE_PRESETS,
                      {
                        id: 'custom' as const,
                        label: 'Настроить вручную',
                        description: 'По дням недели, с перерывами',
                      },
                    ].map((p) => (
                      <Paper
                        key={p.id}
                        withBorder
                        p="sm"
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          setChoice(p.id);
                          if (p.id !== 'custom') setSchedule(presetSchedule(p.id));
                        }}
                      >
                        <Radio value={p.id} label={p.label} description={p.description} />
                      </Paper>
                    ))}
                  </SimpleGrid>
                </Radio.Group>
                <Collapse in={choice === 'custom'}>
                  <WorkingHoursEditor value={schedule} onChange={setSchedule} showPresets={false} />
                </Collapse>
                <Text size="xs" c="dimmed">
                  Расписание применится ко всем залам; позже его можно изменить для каждого зала отдельно.
                </Text>
                {createError && (
                  <Alert color="red" title="Не удалось завершить настройку">
                    {createError}
                    {business && ' Бизнес уже создан — нажмите «Создать» ещё раз, чтобы продолжить.'}
                  </Alert>
                )}
                <Group justify="flex-end">
                  <Button variant="default" onClick={() => setStep(1)} disabled={creating}>
                    Назад
                  </Button>
                  <Button onClick={() => void create()} loading={creating}>
                    Создать
                  </Button>
                </Group>
              </Stack>
            </Stepper.Step>

            <Stepper.Completed>
              {business && (
                <Stack mt="md" align="stretch">
                  <Group>
                    <ThemeIcon color="teal" radius="xl" size="lg">
                      <IconCheck size={20} />
                    </ThemeIcon>
                    <div>
                      <Text fw={600}>Готово! «{business.name}» принимает бронирования</Text>
                      <Text size="sm" c="dimmed">
                        Залов создано: {createdHalls.length}. Отправьте клиентам ссылку:
                      </Text>
                    </div>
                  </Group>
                  <CopyField label="Публичная ссылка для клиентов" value={publicLink(business.slug)} />
                  <Group justify="flex-end">
                    <Button
                      variant="default"
                      component="a"
                      href={publicLink(business.slug)}
                      target="_blank"
                      rel="noreferrer"
                      rightSection={<IconExternalLink size={16} />}
                    >
                      Открыть страницу
                    </Button>
                    <Button onClick={() => navigate(`/admin/${business.id}/calendar`, { replace: true })}>
                      Перейти в календарь
                    </Button>
                  </Group>
                </Stack>
              )}
            </Stepper.Completed>
          </Stepper>
        </Stack>
      </Paper>
    </Center>
  );
}
