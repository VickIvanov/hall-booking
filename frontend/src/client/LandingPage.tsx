import { Button, Card, SimpleGrid, Stack, Text, Title } from '@mantine/core';
import { Link } from 'react-router-dom';

export function LandingPage() {
  return (
    <Stack>
      <Title order={1}>Онлайн-бронирование залов</Title>
      <SimpleGrid cols={{ base: 1, sm: 2 }}>
        <Card withBorder padding="lg">
          <Stack>
            <Title order={3}>Для бизнеса</Title>
            <Text c="dimmed">Залы, календарь, тарифы, интеграции с CRM</Text>
            <Button component={Link} to="/admin">
              Кабинет администратора
            </Button>
          </Stack>
        </Card>
        <Card withBorder padding="lg">
          <Stack>
            <Title order={3}>Для клиентов</Title>
            <Text c="dimmed">Ваши бронирования во всех студиях</Text>
            <Button component={Link} to="/me" variant="light">
              Мои бронирования
            </Button>
          </Stack>
        </Card>
      </SimpleGrid>
    </Stack>
  );
}
