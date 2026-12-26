import { Stack, Text, Title } from '@mantine/core';

/** Temporary page body used by the scaffold; replace with the real page. */
export function PagePlaceholder({ title, description }: { title: string; description?: string }) {
  return (
    <Stack gap="xs">
      <Title order={2}>{title}</Title>
      {description && <Text c="dimmed">{description}</Text>}
    </Stack>
  );
}
