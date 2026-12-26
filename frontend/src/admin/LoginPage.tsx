import { Center, Paper, Stack, Text, Title } from '@mantine/core';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { PhoneLoginForm } from '../components/PhoneLoginForm';

export function LoginPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  return (
    <Center mih="100vh" p="md">
      <Paper withBorder shadow="sm" p="xl" w="100%" maw={400}>
        <Stack>
          <Title order={2}>Вход для администратора</Title>
          <Text c="dimmed" size="sm">
            Войдите или зарегистрируйтесь по номеру телефона
          </Text>
          <PhoneLoginForm onSuccess={() => navigate(params.get('next') ?? '/admin', { replace: true })} />
        </Stack>
      </Paper>
    </Center>
  );
}
