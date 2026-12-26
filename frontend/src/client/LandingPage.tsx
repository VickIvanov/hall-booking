import { Alert, Button, Card, Code, SimpleGrid, Stack, Text, Title } from '@mantine/core';
import { IconInfoCircle } from '@tabler/icons-react';
import { Link } from 'react-router-dom';

/** Slug of the seeded demo business (`npm run seed` / docker compose first start). */
export const DEMO_SLUG = 'ipanema-demo';

export function LandingPage() {
  return (
    <Stack>
      <Title order={1}>Онлайн-бронирование залов</Title>
      <SimpleGrid cols={{ base: 1, sm: 3 }}>
        <Card withBorder padding="lg">
          <Stack justify="space-between" h="100%">
            <Stack gap="xs">
              <Title order={3}>Попробовать как клиент</Title>
              <Text c="dimmed">Страница бронирования демо-студии: выберите зал, дату и время</Text>
            </Stack>
            <Button component={Link} to={`/b/${DEMO_SLUG}`}>
              Студия Ипанема (демо)
            </Button>
          </Stack>
        </Card>
        <Card withBorder padding="lg">
          <Stack justify="space-between" h="100%">
            <Stack gap="xs">
              <Title order={3}>Для бизнеса</Title>
              <Text c="dimmed">Залы, календарь, тарифы, интеграции с CRM</Text>
            </Stack>
            <Button component={Link} to="/admin" variant="light">
              Кабинет администратора
            </Button>
          </Stack>
        </Card>
        <Card withBorder padding="lg">
          <Stack justify="space-between" h="100%">
            <Stack gap="xs">
              <Title order={3}>Для клиентов</Title>
              <Text c="dimmed">Ваши бронирования во всех студиях</Text>
            </Stack>
            <Button component={Link} to="/me" variant="light">
              Мои бронирования
            </Button>
          </Stack>
        </Card>
      </SimpleGrid>
      <Alert color="gray" icon={<IconInfoCircle size={18} />} data-testid="demo-credentials">
        <Text size="sm">
          Демо-доступ: администратор демо-студии — телефон <Code>+7 999 000-00-00</Code>, код из СМС{' '}
          <Code>0000</Code>. Любой другой номер с кодом <Code>0000</Code> — новый пользователь (клиент или
          владелец нового бизнеса).
        </Text>
      </Alert>
    </Stack>
  );
}
