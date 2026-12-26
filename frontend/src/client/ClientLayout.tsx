import { Anchor, Box, Button, Container, Group, Text } from '@mantine/core';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/useAuth';

/** Mobile-first shell for the public/client part. */
export function ClientLayout() {
  const auth = useAuth();
  const location = useLocation();
  return (
    <Box mih="100vh" bg="gray.0">
      <Box component="header" bg="white" style={{ borderBottom: '1px solid var(--mantine-color-gray-3)' }}>
        <Container size="md" py="sm">
          <Group justify="space-between" wrap="nowrap">
            <Anchor
              component={Link}
              to="/"
              fw={700}
              c="dark"
              underline="never"
              style={{ whiteSpace: 'nowrap' }}
            >
              Бронирование
            </Anchor>
            <Group gap="xs" wrap="nowrap">
              {auth.isAuthenticated ? (
                <>
                  <Button component={Link} to="/me" variant="light" size="xs">
                    Мои брони
                  </Button>
                  <Button variant="subtle" size="xs" onClick={() => void auth.logout()}>
                    Выйти
                  </Button>
                </>
              ) : (
                <Button
                  component={Link}
                  to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`}
                  size="xs"
                >
                  Войти
                </Button>
              )}
            </Group>
          </Group>
        </Container>
      </Box>
      <Container size="md" py="md" px="sm">
        <Outlet />
      </Container>
      <Container size="md" pb="lg">
        <Text size="xs" c="dimmed" ta="center">
          Прототип системы бронирования
        </Text>
      </Container>
    </Box>
  );
}
