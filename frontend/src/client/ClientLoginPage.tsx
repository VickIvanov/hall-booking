import { Paper, Stack, Text, Title } from '@mantine/core';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { PhoneLoginForm } from '../components/PhoneLoginForm';

export function ClientLoginPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  return (
    <Paper withBorder p="lg" maw={420} mx="auto">
      <Stack>
        <Title order={2}>Вход</Title>
        <Text c="dimmed" size="sm">
          Войдите по номеру телефона, чтобы бронировать и видеть свои бронирования
        </Text>
        <PhoneLoginForm onSuccess={() => navigate(params.get('next') ?? '/me', { replace: true })} />
      </Stack>
    </Paper>
  );
}
