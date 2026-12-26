import { Alert, Anchor, Center, Paper, Stack, Text, Title } from '@mantine/core';
import { IconInfoCircle } from '@tabler/icons-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { PhoneLoginForm } from '../components/PhoneLoginForm';
import { safeAdminNext } from './lib/safeNext';

export function LoginPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeAdminNext(params.get('next'));
  return (
    <Center mih="100vh" p="md" bg="gray.0">
      <Paper withBorder shadow="sm" p="xl" w="100%" maw={400}>
        <Stack>
          <div>
            <Title order={2}>Вход для администратора</Title>
            <Text c="dimmed" size="sm">
              Войдите или зарегистрируйтесь по номеру телефона — новый аккаунт создаётся автоматически
            </Text>
          </div>
          <Alert variant="light" color="blue" icon={<IconInfoCircle size={18} />} p="xs">
            <Text size="sm">Демо-режим: SMS не отправляются, код подтверждения — 0000</Text>
          </Alert>
          <PhoneLoginForm
            onSuccess={(session) =>
              navigate(session.is_new_user ? '/admin/onboarding' : (next ?? '/admin'), { replace: true })
            }
          />
          <Text size="xs" c="dimmed" ta="center">
            Ищете бронирование как клиент?{' '}
            <Anchor component={Link} to="/" size="xs">
              На главную
            </Anchor>
          </Text>
        </Stack>
      </Paper>
    </Center>
  );
}
