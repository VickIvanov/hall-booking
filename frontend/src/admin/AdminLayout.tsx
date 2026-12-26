import {
  Alert,
  AppShell,
  Burger,
  Button,
  Center,
  Divider,
  Group,
  Loader,
  Menu,
  NavLink,
  ScrollArea,
  Stack,
  Text,
  UnstyledButton,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import {
  IconBuildingWarehouse,
  IconCalendar,
  IconChartBar,
  IconCheck,
  IconChevronDown,
  IconCurrencyRubel,
  IconExternalLink,
  IconLogout,
  IconPlugConnected,
  IconPlus,
  IconSettings,
} from '@tabler/icons-react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { isApiError } from '../api/client';
import { useAuth } from '../auth/useAuth';
import { useBusiness } from './api/business';
import { formatPhone } from '../lib/phone';
import { publicLink } from './lib/publicLink';
import { useBid } from './useBid';

const NAV = [
  { to: 'calendar', label: 'Календарь', icon: IconCalendar },
  { to: 'halls', label: 'Залы', icon: IconBuildingWarehouse },
  { to: 'pricing', label: 'Тарифы', icon: IconCurrencyRubel },
  { to: 'integrations', label: 'Интеграции', icon: IconPlugConnected },
  { to: 'analytics', label: 'Аналитика', icon: IconChartBar },
  { to: 'settings', label: 'Настройки', icon: IconSettings },
] as const;

/** Admin shell for /admin/:bid/* — sidebar navigation + business switcher. */
export function AdminLayout() {
  const bid = useBid();
  const auth = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [opened, { toggle, close }] = useDisclosure();
  const business = useBusiness(bid);
  const current = auth.memberships.find((m) => m.business_id === bid);
  const title = business.data?.name ?? current?.name ?? 'Бизнес';
  const slug = business.data?.slug ?? current?.slug;
  const isCalendarIndex = location.pathname.replace(/\/$/, '') === `/admin/${bid}`;

  return (
    <AppShell
      header={{ height: 56 }}
      navbar={{ width: 240, breakpoint: 'sm', collapsed: { mobile: !opened } }}
      padding="md"
    >
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between" wrap="nowrap">
          <Group wrap="nowrap" gap="sm">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Меню" />
            <Text fw={700} visibleFrom="xs">
              Бронирование залов
            </Text>
            <Menu position="bottom-start" width={260} shadow="md">
              <Menu.Target>
                <UnstyledButton aria-label="Сменить бизнес">
                  <Group gap={4} wrap="nowrap">
                    <Text fw={600} c="indigo" truncate maw={220}>
                      {title}
                    </Text>
                    <IconChevronDown size={14} />
                  </Group>
                </UnstyledButton>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Label>Мои бизнесы</Menu.Label>
                {auth.memberships.map((m) => (
                  <Menu.Item
                    key={m.business_id}
                    onClick={() => navigate(`/admin/${m.business_id}/calendar`)}
                    rightSection={m.business_id === bid ? <IconCheck size={14} /> : null}
                  >
                    {m.name}
                  </Menu.Item>
                ))}
                <Menu.Divider />
                <Menu.Item leftSection={<IconPlus size={14} />} onClick={() => navigate('/admin/onboarding')}>
                  Новый бизнес
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          </Group>
          <Group wrap="nowrap" gap="sm">
            {slug && (
              <Button
                size="xs"
                variant="light"
                component="a"
                href={publicLink(slug)}
                target="_blank"
                rel="noreferrer"
                rightSection={<IconExternalLink size={14} />}
                visibleFrom="sm"
              >
                Страница бронирования
              </Button>
            )}
            <Text size="sm" c="dimmed" visibleFrom="md">
              {auth.user ? formatPhone(auth.user.phone) : null}
            </Text>
            <Button
              size="xs"
              variant="subtle"
              leftSection={<IconLogout size={14} />}
              onClick={async () => {
                await auth.logout();
                navigate('/admin/login');
              }}
            >
              Выйти
            </Button>
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="xs">
        <ScrollArea>
          {NAV.map((item) => {
            const href = `/admin/${bid}/${item.to}`;
            return (
              <NavLink
                key={item.to}
                component={Link}
                to={href}
                label={item.label}
                leftSection={<item.icon size={18} stroke={1.6} />}
                active={location.pathname.startsWith(href) || (item.to === 'calendar' && isCalendarIndex)}
                onClick={close}
              />
            );
          })}
          {slug && (
            <>
              <Divider my="sm" />
              <NavLink
                component="a"
                href={publicLink(slug)}
                target="_blank"
                rel="noreferrer"
                label="Страница бронирования"
                description={`/b/${slug}`}
                leftSection={<IconExternalLink size={18} stroke={1.6} />}
              />
            </>
          )}
        </ScrollArea>
      </AppShell.Navbar>
      <AppShell.Main>
        {business.isPending ? (
          <Center py="xl">
            <Loader />
          </Center>
        ) : business.error ? (
          <Alert
            color={isApiError(business.error) && business.error.status === 404 ? 'yellow' : 'red'}
            title={
              isApiError(business.error) && business.error.status === 404
                ? 'Бизнес не найден или у вас нет к нему доступа'
                : 'Не удалось загрузить бизнес'
            }
          >
            <Stack gap="xs" align="flex-start">
              <Text size="sm">Выберите бизнес из списка или создайте новый.</Text>
              <Button size="xs" component={Link} to="/admin">
                К моим бизнесам
              </Button>
            </Stack>
          </Alert>
        ) : (
          <Outlet />
        )}
      </AppShell.Main>
    </AppShell>
  );
}
