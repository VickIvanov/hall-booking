import { AppShell, Burger, Group, NavLink, Select, Text, Button, ScrollArea } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import {
  IconCalendar,
  IconBuildingWarehouse,
  IconCurrencyRubel,
  IconPlugConnected,
  IconChartBar,
  IconSettings,
} from '@tabler/icons-react';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/useAuth';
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

  return (
    <AppShell
      header={{ height: 56 }}
      navbar={{ width: 240, breakpoint: 'sm', collapsed: { mobile: !opened } }}
      padding="md"
    >
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between" wrap="nowrap">
          <Group wrap="nowrap">
            <Burger opened={opened} onClick={toggle} hiddenFrom="sm" size="sm" aria-label="Меню" />
            <Text fw={700}>Бронирование залов</Text>
          </Group>
          <Group wrap="nowrap" gap="sm">
            {auth.memberships.length > 1 && (
              <Select
                aria-label="Бизнес"
                size="xs"
                data={auth.memberships.map((m) => ({ value: m.business_id, label: m.name }))}
                value={bid}
                onChange={(value) => value && navigate(`/admin/${value}/calendar`)}
                allowDeselect={false}
              />
            )}
            <Text size="sm" c="dimmed" visibleFrom="sm">
              {auth.user?.phone}
            </Text>
            <Button
              size="xs"
              variant="subtle"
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
                active={location.pathname.startsWith(href)}
                onClick={close}
              />
            );
          })}
        </ScrollArea>
      </AppShell.Navbar>
      <AppShell.Main>
        <Outlet />
      </AppShell.Main>
    </AppShell>
  );
}
