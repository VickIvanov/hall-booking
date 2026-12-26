import { Button, Center, Stack, Text, Title } from '@mantine/core';
import { Link } from 'react-router-dom';

export function NotFoundPage() {
  return (
    <Center h="70vh">
      <Stack align="center">
        <Title order={1}>404</Title>
        <Text c="dimmed">Страница не найдена</Text>
        <Button component={Link} to="/">
          На главную
        </Button>
      </Stack>
    </Center>
  );
}
